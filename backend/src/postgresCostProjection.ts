import { createHash } from "node:crypto";
import { isJsonArray, isJsonObject, isNumber, parseJson } from "../../shared/json";
import { allocateCost, COST_STAGE_IDS, costAmount, sumCosts, totalStageCost, type ProcessingCosts, type ProcessingCostStage } from "../../shared/processingCosts";
import { fullyCosted, type CostDocument, type CostMetrics, type CostUpload } from "../../shared/workspaceCosts";
import { finishedPacketStatus } from "./documentPacketCompletion";
import { HttpError } from "./lib/http";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { createMaintenanceBackoff } from "./maintenanceBackoff";
import { lockScheduledItem, type RunScheduledItem, type ScheduledTaskOutcome } from "./scheduledTaskItem";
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

/** An upload's previous and new contributions to its hourly and daily buckets. */
type BucketDelta = { created_at: string; removed: CostMetrics | null; added: CostMetrics };

type BucketChange = { removed: CostMetrics; added: CostMetrics };

/**
 * Applies many uploads' deltas with one read and one upsert. Each bucket subtracts
 * every removed contribution and adds every new one, as applying them one at a time would.
 */
async function applyBucketDeltas(db: PostgresDatabase, deltas: readonly BucketDelta[]) {
  const changes = new Map<string, BucketChange>();

  for (const { created_at, removed, added } of deltas) {
    for (const bucket of [created_at.slice(0, 10), created_at.slice(0, 13)]) {
      const change = changes.get(bucket) ?? { removed: emptyMetrics(), added: emptyMetrics() };
      changes.set(bucket, { removed: removed ? addMetrics(change.removed, removed) : change.removed, added: addMetrics(change.added, added) });
    }
  }

  if (!changes.size) return;
  const rows = await db.all<EncodedData & { bucket: string }>("SELECT bucket, data FROM cost_buckets WHERE bucket = ANY($1)", [...changes.keys()]);
  const stored = new Map(rows.map((row) => [row.bucket, decodeCost<CostMetrics>(row)]));

  const next = [...changes].map(([bucket, { removed, added }]) => ({
    bucket, data: JSON.stringify(addMetrics(addMetrics(stored.get(bucket) ?? emptyMetrics(), removed, -1), added)),
  }));

  await db.run(
    `INSERT INTO cost_buckets (bucket, data) SELECT bucket, data FROM jsonb_to_recordset($1::jsonb) AS b(bucket text, data text)
     ON CONFLICT (workspace_id, bucket) DO UPDATE SET data = excluded.data`,
    JSON.stringify(next),
  );
}

async function refresh(db: PostgresDatabase, id: string): Promise<BucketDelta | null> {
  const old = await db.get<EncodedData & { metrics: string }>("SELECT data, metrics FROM cost_uploads WHERE id = $1", id);
  const previous = old && decodeCost<CostUpload>(old);

  const packet = await db.get<Packet>(
    "SELECT id, source_name, created_at, status, selected_pages, exclusions_json, template_id FROM document_packets WHERE id = $1",
    id,
  );

  const job = packet ? null : await db.get<Job>(`${JOB} WHERE j.id = $1`, id);

  // The routing trigger also enqueues the parent when creating a child.
  if (job?.parent_packet_id || (!packet && !job && !previous)) return null;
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

  return { created_at, removed: old ? decodeCost<CostMetrics>({ data: old.metrics }) : null, added: metrics };
}

/** Refreshes one upload and its buckets immediately. */
async function refreshWithBuckets(db: PostgresDatabase, id: string) {
  const delta = await refresh(db, id);

  if (delta) await applyBucketDeltas(db, [delta]);
}

async function markDeleted(db: PostgresDatabase, table: "cost_uploads" | "cost_documents", id: string) {
  await db.run(`UPDATE ${table} SET data = jsonb_set(data::jsonb, '{deleted}', 'true')::text WHERE id = $1`, id);
}

/** Called before deleting product rows, inside the same transaction. */
export async function retainDeletedPostgresCostDocument(db: PostgresDatabase, jobId: string) {
  await lockCostProjection(db);
  const route = await db.get<{ parent_packet_id: string | null }>("SELECT parent_packet_id FROM document_routing WHERE job_id = $1", jobId);
  const uploadId = route?.parent_packet_id ?? jobId;

  await refreshWithBuckets(db, uploadId);
  await markDeleted(db, "cost_documents", jobId);

  if (uploadId === jobId) await markDeleted(db, "cost_uploads", uploadId);
}

export async function retainDeletedPostgresCostPacket(db: PostgresDatabase, packetId: string) {
  await lockCostProjection(db);
  await refreshWithBuckets(db, packetId);
  await markDeleted(db, "cost_uploads", packetId);
  await db.run("UPDATE cost_documents SET data = jsonb_set(data::jsonb, '{deleted}', 'true')::text WHERE upload_id = $1", packetId);
}

type DirtyUpload = { id: string; generation: string };

type CostProjectionBatch = {
  /** Another transaction holds this Workspace's projection lock, so nothing was attempted. */
  contended: boolean;
  refreshed: string[];
  failed: Array<DirtyUpload & { error: unknown }>;
  /** Dirty uploads remain apart from those this caller skipped or that failed. */
  remaining: boolean;
};

/**
 * Refreshes each dirty upload under its own savepoint. A failing upload rolls back
 * its own documents, upload snapshot and dirty row together without undoing the others,
 * and contributes nothing to the buckets. The successful uploads' bucket deltas are
 * then combined and applied with two statements; if that fails, the whole batch rolls back.
 * `skip` passes over uploads at a dirty generation that already failed; a newer
 * generation is attempted again.
 */
async function projectPostgresCostUpdates(
  db: PostgresDatabase,
  { maximum, budgetMs, skip = [], signal }: { maximum: number; budgetMs: number; skip?: readonly DirtyUpload[]; signal?: AbortSignal },
): Promise<CostProjectionBatch> {
  const locked = await db.get<{ acquired: boolean }>(`SELECT pg_try_advisory_xact_lock(${costLockKey}) AS acquired`);

  if (!locked?.acquired) return { contended: true, refreshed: [], failed: [], remaining: true };
  const deadline = performance.now() + budgetMs;

  const pending = `FROM cost_dirty d WHERE NOT EXISTS (
    SELECT 1 FROM unnest($1::text[], $2::bigint[]) AS skipped(id, generation)
    WHERE skipped.id = d.id AND skipped.generation = d.generation)`;

  const excluded = (uploads: readonly DirtyUpload[]) => [uploads.map(({ id }) => id), uploads.map(({ generation }) => generation)];
  const rows = await db.all<DirtyUpload>(`SELECT d.id, d.generation ${pending} ORDER BY d.id LIMIT $3`, ...excluded(skip), maximum);
  const refreshed: string[] = [];
  const failed: CostProjectionBatch["failed"] = [];
  const deltas: BucketDelta[] = [];

  for (const row of rows) {
    signal?.throwIfAborted();
    await db.run("SAVEPOINT cost_refresh");

    try {
      const delta = await refresh(db, row.id);
      await db.run("DELETE FROM cost_dirty WHERE id = $1 AND generation = $2", row.id, row.generation);
      await db.run("RELEASE SAVEPOINT cost_refresh");
      refreshed.push(row.id);

      if (delta) deltas.push(delta);
    } catch (error) {
      await db.run("ROLLBACK TO SAVEPOINT cost_refresh; RELEASE SAVEPOINT cost_refresh");
      failed.push({ ...row, error });
    }

    if (performance.now() >= deadline) break;
  }

  await applyBucketDeltas(db, deltas);

  const remaining = await db.get(`SELECT 1 ${pending} LIMIT 1`, ...excluded([...skip, ...failed]));

  return { contended: false, refreshed, failed, remaining: Boolean(remaining) };
}

/** Refreshes a batch and reports whether work remains. Any failed upload fails the whole batch. */
export async function processPostgresCostUpdates(db: PostgresDatabase, maximum = 50, budgetMs = 8) {
  const batch = await projectPostgresCostUpdates(db, { maximum, budgetMs });
  const [failure] = batch.failed;

  if (failure) throw failure.error;

  return batch.remaining;
}

export type CostProjectionSweepSnapshot = {
  runs: number;
  refreshed: number;
  failures: number;
  /** Uploads and Workspaces skipped until their retry time after a failure. */
  backingOff: number;
  lastFailureAt: string | null;
};

/**
 * Each sweep gives every dirty Workspace one bounded batch. A failing upload or
 * Workspace is logged, counted and skipped with exponential backoff, so it cannot
 * stop later uploads or Workspaces. When some batch made progress and left work,
 * the sweep asks to run again promptly instead of waiting for its interval.
 */
export function createPostgresCostProjectionSweep({
  now = Date.now, batchSize = 50, batchBudgetMs = 250, retryBaseMs = 5_000, retryMaxMs = 5 * 60_000,
}: { now?: () => number; batchSize?: number; batchBudgetMs?: number; retryBaseMs?: number; retryMaxMs?: number } = {}) {
  const uploads = createMaintenanceBackoff<DirtyUpload>({ baseMs: retryBaseMs, maxMs: retryMaxMs, now });
  const workspaces = createMaintenanceBackoff<string>({ baseMs: retryBaseMs, maxMs: retryMaxMs, now });
  const counters: Omit<CostProjectionSweepSnapshot, "backingOff"> = { runs: 0, refreshed: 0, failures: 0, lastFailureAt: null };

  function countFailure() {
    counters.failures += 1;
    counters.lastFailureAt = new Date(now()).toISOString();
  }

  async function sweep(
    installation: PostgresDatabase,
    workspaceFor: (id: string) => ReturnType<typeof bindPostgresWorkspace>,
    runItem: RunScheduledItem,
    signal: AbortSignal,
  ): Promise<ScheduledTaskOutcome> {
    counters.runs += 1;

    const dirty = await installation.all<{ workspace_id: string }>(`
      SELECT DISTINCT d.workspace_id FROM cost_dirty d JOIN workspaces w ON w.id = d.workspace_id
      WHERE NOT EXISTS (SELECT 1 FROM workspace_deletion_intents deleting WHERE deleting.workspace_id = d.workspace_id)
      ORDER BY d.workspace_id`);

    const waiting = new Set(workspaces.waiting(""));
    let moreWork = false;

    for (const { workspace_id: id } of dirty) {
      signal.throwIfAborted();

      if (waiting.has(id)) continue;
      let batch: CostProjectionBatch | undefined;

      try {
        const ran = await runItem(id, (claim) => workspaceFor(id).transaction(async (client) => {
          const db = postgresDatabase(client);

          if (!await lockScheduledItem(db, id, claim)) return;
          batch = await projectPostgresCostUpdates(db, { maximum: batchSize, budgetMs: batchBudgetMs, skip: uploads.waiting(id), signal });
          signal.throwIfAborted();
        }));

        workspaces.succeeded("", id);

        // Contention for the item or projection lock is not progress.
        if (!ran || !batch || batch.contended) continue;
      } catch (error) {
        if (signal.aborted) throw error;

        if (error instanceof HttpError && (error.code === "workspace_deleting" || error.code === "not_found")) continue;
        workspaces.failed("", id, id);
        countFailure();
        console.warn(`Cost projection failed for Workspace ${id}`, error);
        continue;
      }

      counters.refreshed += batch.refreshed.length;

      for (const upload of batch.refreshed) uploads.succeeded(id, upload);

      for (const { error, ...upload } of batch.failed) {
        uploads.failed(id, upload.id, upload);
        countFailure();
        console.warn(`Cost projection could not refresh upload ${upload.id} in Workspace ${id}`, error);
      }

      if (batch.refreshed.length && batch.remaining) moreWork = true;
    }

    return { moreWork };
  }

  return {
    run: sweep,
    snapshot: (): CostProjectionSweepSnapshot => ({ ...counters, backingOff: uploads.waitingCount() + workspaces.waitingCount() }),
  };
}

function readExcludedPages(encoded: string): number[] {
  const exclusions = parseJson(encoded);

  if (!isJsonArray(exclusions)) throw new Error("Stored packet exclusions are invalid");

  return exclusions.map((item) => {
    if (!isJsonObject(item) || !isNumber(item.page)) throw new Error("Stored packet exclusion has no page");

    return item.page;
  });
}
