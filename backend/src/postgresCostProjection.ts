import { createHash } from "node:crypto";
import { isJsonArray, isJsonObject, isNumber, parseJson } from "../../shared/json";
import { allocateCost, COST_STAGE_IDS, costAmount, sumCosts, totalStageCost, type ProcessingCosts, type ProcessingCostStage } from "../../shared/processingCosts";
import { fullyCosted, type CostDocument, type CostMetrics, type CostUpload } from "../../shared/workspaceCosts";
import { finishedPacketStatus } from "./documentPacketCompletion";
import { HttpError } from "./lib/http";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { lockScheduledItem, type RunScheduledItem } from "./scheduledTaskItem";
import { addMetrics, emptyCosts, emptyMetrics } from "./workspaceCostProjection";

type EncodedData = { data: string };

type Slot = { job_id: string; pages: string; state: string };

export function decodeCost<T extends CostUpload | CostDocument | CostMetrics>(row: EncodedData): T {
  // SAFETY: the projection writes each data column from its corresponding Cost type.
  return JSON.parse(row.data) as T;
}

export async function readPostgresCostUpload(db: PostgresDatabase, id: string) {
  const row = await db.get<EncodedData>("SELECT data FROM cost_uploads WHERE id = $1", id);

  return row ? decodeCost<CostUpload>(row) : null;
}

export async function readPostgresCostDocuments(db: PostgresDatabase, id: string) {
  const rows = await db.all<EncodedData>("SELECT data FROM cost_documents WHERE upload_id = $1 ORDER BY id", id);

  return rows.map(decodeCost<CostDocument>);
}

type Job = {
  id: string;
  source_name: string | null;
  source_mime_type: string;
  created_at: string;
  status: string;
  template_id: string | null;
  template_name: string | null;
  page_count: number | null;
  source_pages: string | null;
  parent_packet_id: string | null;
  current_attempt: number;
};

type Packet = {
  id: string;
  source_name: string | null;
  created_at: string;
  status: string;
  selected_pages: string;
  exclusions_json: string;
  template_id: string | null;
};

const JOB = `SELECT j.id,j.source_name,j.source_mime_type,j.created_at,j.status,j.template_id,j.current_attempt,
  t.name AS template_name,s.page_count,r.source_pages,r.parent_packet_id FROM jobs j
  LEFT JOIN templates t ON (t.workspace_id,t.id)=(j.workspace_id,j.template_id) LEFT JOIN source_files s ON (s.workspace_id,s.job_id)=(j.workspace_id,j.id)
  LEFT JOIN document_routing r ON (r.workspace_id,r.job_id)=(j.workspace_id,j.id)`;


const costLockKey = "hashtextextended(current_setting('app.workspace_id'), 11402)";

async function lockCostProjection(db: PostgresDatabase) {
  await db.run(`SELECT pg_advisory_xact_lock(${costLockKey})`);
}

async function refresh(db: PostgresDatabase, id: string) {
  const old = await db.get<EncodedData & { metrics: string }>("SELECT data, metrics FROM cost_uploads WHERE id = $1", id);
  const previous = old && decodeCost<CostUpload>(old);

  const packet = await db.get<Packet>(
    "SELECT id, source_name, created_at, status, selected_pages, exclusions_json, template_id FROM document_packets WHERE id = $1",
    id,
  );

  const job = packet ? null : await db.get<Job>(`${JOB} WHERE j.id = $1`, id);

  // The routing trigger also enqueues the parent when creating a child.
  if (job?.parent_packet_id || (!packet && !job && !previous)) return;
  const kind = packet || previous?.kind === "packet" ? "packet" : "document";
  const storedDocuments = await readPostgresCostDocuments(db, id);
  const prior = new Map(storedDocuments.map((document) => [document.id, document]));

  const receipts = await db.all<{
    owner_id: string; stage: ProcessingCostStage; amount: number; reported: number; unreported: number;
  }>(
    `SELECT owner_id, stage, COALESCE(SUM(amount), 0) AS amount,
     COUNT(amount)::integer AS reported, (COUNT(*) - COUNT(amount))::integer AS unreported
     FROM model_call_costs WHERE ${kind === "packet" ? "packet_id" : "owner_id"} = $1 GROUP BY owner_id, stage`,
    id,
  );

  const owners = new Map<string, ProcessingCosts>();

  for (const receipt of receipts) {
    const costs = owners.get(receipt.owner_id) ?? emptyCosts();
    costs[receipt.stage] = costAmount(receipt.amount, receipt.reported, receipt.unreported);
    owners.set(receipt.owner_id, costs);
  }

  const jobs = packet
    ? await db.all<Job>(`${JOB} WHERE j.id IN (SELECT job_id FROM document_packet_children WHERE packet_id = $1)`, id)
    : job ? [job] : [];

  const packetChildren = packet ? await db.all<Slot>(
    "SELECT job_id, pages, state FROM document_packet_children WHERE packet_id = $1 ORDER BY position", id,
  ) : [];

  const created_at = new Date(packet?.created_at ?? job?.created_at ?? previous!.created_at).toISOString();

  const pageNumbers: number[] = packet
    ? JSON.parse(packet.selected_pages)
    : job
      ? job.source_pages
        ? JSON.parse(job.source_pages)
        : Array.from(
            { length: job.page_count ?? (job.source_mime_type.startsWith("image/") ? 1 : 0) },
            (_, i) => i + 1,
          )
      : previous!.pageNumbers;

  const excludedPageNumbers: number[] = packet
    ? readExcludedPages(packet.exclusions_json)
    : (previous?.excludedPageNumbers ?? []);

  const upload: CostUpload = {
    id,
    kind,
    name: (packet?.source_name ?? job?.source_name ?? previous?.name ?? id).slice(0, 1000),
    created_at,
    status: packet?.status ?? job?.status ?? previous!.status,
    pages: pageNumbers.length,
    pageNumbers,
    excludedPages: excludedPageNumbers.length,
    excludedPageNumbers,
    deleted: previous?.deleted ?? false,
    documentCount: 0,
    costs: emptyCosts(),
  };

  const current = new Map(jobs.map((item) => [item.id, item]));

  const slots = packet ? packetChildren : kind === "packet"
    ? storedDocuments.map((document) => ({
        job_id: document.id,
        pages: JSON.stringify(document.pageNumbers),
        state: "deleted",
      }))
    : [{ job_id: id, pages: JSON.stringify(pageNumbers), state: upload.deleted ? "deleted" : "materialized" }];

  const packetTemplate = packet?.template_id
    ? await db.get<{ name: string }>("SELECT name FROM templates WHERE id = $1", packet.template_id)
    : null;

  const documents: CostDocument[] = slots.map((slot) => {
    const live = current.get(slot.job_id),
      before = prior.get(slot.job_id);

    const pages: number[] = JSON.parse(slot.pages);
    const costs = owners.get(slot.job_id) ?? emptyCosts();

    if (kind === "packet") {
      costs.split = allocateCost((owners.get(id) ?? emptyCosts()).split, pages.length, upload.pages || 1);
      costs.split_allocation = { document_pages: pages.length, packet_pages: upload.pages };
    }

    costs.total = totalStageCost(costs);

    const templateId = live?.template_id ?? before?.templateId ?? packet?.template_id ?? null;

    // Keep resolved historical names, but replace placeholders captured before a child job existed.
    const template =
      before && before.templateId === templateId && before.template !== "Unassigned"
        ? before.template
        : (live?.template_name ?? (templateId === packet?.template_id ? packetTemplate?.name : null) ?? "Unassigned");

    return {
      id: slot.job_id,
      kind: "document",
      name: (live?.source_name ?? before?.name ?? upload.name).slice(0, 1000),
      templateId,
      template: template.slice(0, 1000),
      pages: pages.length,
      pageNumbers: pages,
      created_at,
      status: live?.status ?? before?.status ?? "pending",
      deleted: upload.deleted || slot.state === "deleted" || before?.deleted || false,
      retried:
        (live?.current_attempt ?? 0) > 1 ||
        before?.retried ||
        costs.extraction.reported_calls + costs.extraction.unreported_calls > 1,
      costs,
    };
  });

  if (kind === "packet") {
    for (const stage of COST_STAGE_IDS)
      upload.costs[stage] = sumCosts([...owners.values()].map((costs) => costs[stage]));
    // Allocated shares above must not be counted a second time in the packet.
    upload.costs.split = (owners.get(id) ?? emptyCosts()).split;
    upload.costs.excluded_pages_cost = allocateCost(
      upload.costs.split,
      excludedPageNumbers.length,
      upload.pages || 1,
    );
  } else upload.costs = documents[0]!.costs;
  upload.costs.total = totalStageCost(upload.costs);
  upload.documentCount = documents.length;

  // The packet row persists completion when its last child finishes; this covers a projection
  // refreshed from retained documents. Children are matched by the same rule as the packet.
  if (upload.status === "processing_children") upload.status = finishedPacketStatus(documents) ?? upload.status;

  const metrics = emptyMetrics();
  metrics.costs = upload.costs;

  const projected = documents.map((document) => {
    metrics.documents += 1;
    metrics.pages += document.pages;
    const eligible = fullyCosted(document);

    if (eligible) {
      metrics.fullyCostedDocuments += 1;
      metrics.fullyCostedPages += document.pages;
      metrics.fullyCostedAmount += document.costs.total.amount ?? 0;
    }

    return {
      id: document.id, eligible: Number(eligible),
      sample_key: createHash("sha256").update(document.id).digest("hex").slice(0, 16),
      data: JSON.stringify(document),
    };
  });

  if (projected.length) {
    await db.run(
      `INSERT INTO cost_documents(id, upload_id, day, created_at, eligible, sample_key, data)
       SELECT id, $1, $2, $3, eligible, sample_key, data
       FROM jsonb_to_recordset($4::jsonb) AS document(id text, eligible integer, sample_key text, data text)
       ON CONFLICT (workspace_id, id) DO UPDATE SET
         day = excluded.day, created_at = excluded.created_at, eligible = excluded.eligible, data = excluded.data`,
      id, created_at.slice(0, 10), created_at, JSON.stringify(projected),
    );
  }

  for (const bucket of [created_at.slice(0, 10), created_at.slice(0, 13)]) {
    const row = await db.get<EncodedData>("SELECT data FROM cost_buckets WHERE bucket = $1", bucket);
    const stored = row ? decodeCost<CostMetrics>(row) : emptyMetrics();
    const next = addMetrics(old ? addMetrics(stored, decodeCost<CostMetrics>({ data: old.metrics }), -1) : stored, metrics);

    await db.run(
      `INSERT INTO cost_buckets (bucket, data) VALUES ($1, $2)
       ON CONFLICT (workspace_id, bucket) DO UPDATE SET data = excluded.data`,
      bucket, JSON.stringify(next),
    );
  }

  await db.run(
    `INSERT INTO cost_uploads (id, day, created_at, is_multi, total_sort, page_sort, data, metrics, search_text)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (workspace_id, id) DO UPDATE SET is_multi = excluded.is_multi, total_sort = excluded.total_sort,
     page_sort = excluded.page_sort, data = excluded.data, metrics = excluded.metrics, search_text = excluded.search_text`,
    id, created_at.slice(0, 10), created_at, Number(documents.length > 1),
    upload.costs.total.amount ?? -1,
    upload.costs.total.amount === null || !upload.pages ? -1 : upload.costs.total.amount / upload.pages,
    JSON.stringify(upload), JSON.stringify(metrics),
    [upload.name, ...documents.map((document) => `${document.name} ${document.template}`)].join(" ").toLowerCase(),
  );
}

async function markDeleted(db: PostgresDatabase, table: "cost_uploads" | "cost_documents", id: string) {
  await db.run(`UPDATE ${table} SET data = jsonb_set(data::jsonb, '{deleted}', 'true')::text WHERE id = $1`, id);
}

/** Called before deleting product rows, inside the same transaction. */
export async function retainDeletedPostgresCostDocument(db: PostgresDatabase, jobId: string) {
  await lockCostProjection(db);
  const route = await db.get<{ parent_packet_id: string | null }>("SELECT parent_packet_id FROM document_routing WHERE job_id = $1", jobId);
  const uploadId = route?.parent_packet_id ?? jobId;

  await refresh(db, uploadId);
  await markDeleted(db, "cost_documents", jobId);

  if (uploadId === jobId) await markDeleted(db, "cost_uploads", uploadId);
}

export async function retainDeletedPostgresCostPacket(db: PostgresDatabase, packetId: string) {
  await lockCostProjection(db);
  await refresh(db, packetId);
  await markDeleted(db, "cost_uploads", packetId);
  await db.run("UPDATE cost_documents SET data = jsonb_set(data::jsonb, '{deleted}', 'true')::text WHERE upload_id = $1", packetId);
}

export async function processPostgresCostUpdates(db: PostgresDatabase, maximum = 50, budgetMs = 8) {
  const locked = await db.get<{ acquired: boolean }>(`SELECT pg_try_advisory_xact_lock(${costLockKey}) AS acquired`);

  if (!locked?.acquired) return true;
  const deadline = performance.now() + budgetMs;
  const rows = await db.all<{ id: string; generation: string }>("SELECT id, generation FROM cost_dirty ORDER BY id LIMIT $1", maximum);

  for (const { id, generation } of rows) {
    await refresh(db, id);
    await db.run("DELETE FROM cost_dirty WHERE id = $1 AND generation = $2", id, generation);

    if (performance.now() >= deadline) break;
  }

  return Boolean(await db.get("SELECT 1 FROM cost_dirty LIMIT 1"));
}

export async function sweepPostgresCostUpdates(
  installation: PostgresDatabase,
  workspaceFor: (id: string) => ReturnType<typeof bindPostgresWorkspace>,
  runItem: RunScheduledItem,
  signal: AbortSignal,
) {
  const workspaces = await installation.all<{ workspace_id: string }>(`
    SELECT DISTINCT d.workspace_id FROM cost_dirty d JOIN workspaces w ON w.id = d.workspace_id
    WHERE NOT EXISTS (SELECT 1 FROM workspace_deletion_intents deleting WHERE deleting.workspace_id = d.workspace_id)
    ORDER BY d.workspace_id`);

  for (const { workspace_id: id } of workspaces) {
    signal.throwIfAborted();

    try {
      await runItem(id, (claim) => workspaceFor(id).transaction(async (client) => {
        const db = postgresDatabase(client);

        if (!await lockScheduledItem(db, id, claim)) return;
        await processPostgresCostUpdates(db, 50, 250);
        signal.throwIfAborted();
      }));
    } catch (error) {
      if (!(error instanceof HttpError) || (error.code !== "workspace_deleting" && error.code !== "not_found")) throw error;
    }
  }
}

function readExcludedPages(encoded: string): number[] {
  const exclusions = parseJson(encoded);

  if (!isJsonArray(exclusions)) throw new Error("Stored packet exclusions are invalid");

  return exclusions.map((item) => {
    if (!isJsonObject(item) || !isNumber(item.page)) throw new Error("Stored packet exclusion has no page");

    return item.page;
  });
}
