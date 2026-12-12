import { readPostgresPacketCosts } from "./localModelCosts";
import { DocumentAssessmentValidationError, validateSplitPlan } from "./consumer/documentAssessmentContract";
import { newId } from "./lib/ids";
import {
  decodeColumn, isInteger, isModelSnapshot, isPageList, isStringList,
  type DocumentPacket, type DocumentProcessingStore, type PacketChildSlot, type PacketExclusion,
} from "./localDocumentProcessingStore";
import { insertPostgresSubmittedSourceFile, RETAINED_SOURCE_AVAILABLE_SQL, upsertPostgresSourceDeletionIntent } from "./localSourceFileRecord";
import { linkPreparedSourceObject, prepareSourceObject, INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import { postgresDatabase, postgresUtcTimestamp, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { createPostgresQueuedExtractionJob, deletePostgresExtractionJob, settlePostgresDocumentPacket } from "./postgresExtractionQueue";
import { readPostgresJobSummaries } from "./postgresExtractionReads";
import { emptyCosts } from "./workspaceCostProjection";
import type { DocumentProcessingJobs } from "./documentProcessingJobs";
import type { WorkspaceDocumentProcessingSettings } from "./workspaceDocumentProcessing";
import type { ProcessingCosts } from "../../shared/processingCosts";
import { isBoolean, isJsonArray, isJsonObject, isString, type JsonValue } from "../../shared/json";

type PacketRow = Pick<
  DocumentPacket,
  | "status"
  | "source_name"
  | "source_mime_type"
  | "source_file_page_count"
  | "source_file_key"
  | "template_id"
  | "template_version"
  | "plan_revision"
  | "reason"
  | "assessment_rounds"
  | "error_code"
  | "error_message"
  | "outcome"
  | "created_at"
  | "updated_at"
> & {
  id: string;
  template_tags: string;
  selected_pages: string;
  processing_policy: string;
  plan_accepted: number;
  groups_json: string;
  exclusions_json: string;
  evidence: string;
  configuration_snapshot: string | null;
};

function isPageGroups(value: JsonValue): value is number[][] {
  return isJsonArray(value) && value.every(isPageList);
}

function isProcessingPolicy(value: JsonValue): value is WorkspaceDocumentProcessingSettings {
  return isJsonObject(value) && isBoolean(value.enable_smart_splitting) && isBoolean(value.exclude_blank_pages);
}

function isPacketExclusions(value: JsonValue): value is PacketExclusion[] {
  return (
    isJsonArray(value) &&
    value.every(
      (exclusion) =>
        isJsonObject(exclusion) &&
        isInteger(exclusion.page) &&
        isString(exclusion.reason) &&
        (exclusion.verified_blank === undefined || isBoolean(exclusion.verified_blank)),
    )
  );
}

function decodePacket(
  row: PacketRow,
  slots: PacketChildSlot[],
  summaries: ReturnType<DocumentProcessingJobs["getExtractionJobSummaries"]>,
  retained: boolean,
  costs: ProcessingCosts,
): DocumentPacket {
  const status = row.status;

  return {
    packet_id: row.id,
    status,
    stage:
      status === "awaiting_review"
        ? "review"
        : status === "materializing"
          ? "materialization"
          : status === "processing_children"
            ? "extraction"
            : ["completed", "failed"].includes(status)
              ? "finished"
              : "analysis",
    source_file_key: row.source_file_key,
    source_name: row.source_name,
    source_mime_type: row.source_mime_type,
    source_file_page_count: row.source_file_page_count,
    source_retained: retained,
    template_id: row.template_id,
    template_version: row.template_version,
    template_tags: decodeColumn(row.template_tags, "document_packets.template_tags", isStringList),
    selected_pages: decodeColumn(row.selected_pages, "document_packets.selected_pages", isPageList),
    processing_policy: decodeColumn(row.processing_policy, "document_packets.processing_policy", isProcessingPolicy),
    plan_revision: row.plan_revision,
    plan_accepted: Boolean(row.plan_accepted),
    plan: {
      groups: decodeColumn(row.groups_json, "document_packets.groups_json", isPageGroups).map((pages) => ({ pages })),
      exclusions: decodeColumn(row.exclusions_json, "document_packets.exclusions_json", isPacketExclusions),
    },
    children: slots.flatMap((slot) => {
      const job = summaries.get(slot.job_id);

      return job ? [job] : [];
    }),
    child_slots: slots,
    costs,
    reason: row.reason,
    evidence: decodeColumn(row.evidence, "document_packets.evidence", isStringList),
    assessment_rounds: row.assessment_rounds,
    configuration_snapshot:
      row.configuration_snapshot === null
        ? null
        : decodeColumn(row.configuration_snapshot, "document_packets.configuration_snapshot", isModelSnapshot),
    error_code: row.error_code,
    error_message: row.error_message,
    outcome: row.outcome,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

type ChildRow = Omit<PacketChildSlot, "pages"> & { packet_id: string; pages: string };

async function readChild(db: PostgresDatabase, packetId: string, jobId: string) {
  const row = await db.get<
    Pick<PacketRow, "status" | "template_id" | "template_version" | "template_tags" | "source_name"> & Pick<ChildRow, "state" | "pages" | "source_file_key" | "retained_object_key">
  >(
    `SELECT p.status, p.template_id, p.template_version, p.template_tags, p.source_name, c.pages, c.state, c.source_file_key, c.retained_object_key
     FROM document_packets p JOIN document_packet_children c ON (c.workspace_id, c.packet_id) = (p.workspace_id, p.id)
     WHERE p.id = $1 AND c.job_id = $2`,
    packetId, jobId,
  );

  return row && {
    ...row, template_tags: decodeColumn(row.template_tags, "document_packets.template_tags", isStringList),
    pages: decodeColumn(row.pages, "document_packet_children.pages", isPageList),
  };
}

function lockPacket(db: PostgresDatabase, packetId: string) {
  return db.get<Pick<PacketRow, "id" | "status">>("SELECT id, status FROM document_packets WHERE id = $1 FOR NO KEY UPDATE", packetId);
}

export async function deletePostgresDocumentPacket(
  db: PostgresDatabase,
  packetId: string,
  retainCosts: (db: PostgresDatabase, packetId: string) => Promise<void>,
): Promise<ReturnType<DocumentProcessingStore["deleteDocumentPacket"]>> {
  if (!await lockPacket(db, packetId)) return null;
  await retainCosts(db, packetId);

  const slots = await db.all<Pick<ChildRow, "job_id" | "source_file_key" | "retained_object_key">>(
    `SELECT job_id, source_file_key, retained_object_key FROM document_packet_children
     WHERE packet_id = $1 ORDER BY position`,
    packetId,
  );

  const sources: { job_id: string; source_file_key: string; retained_object_key: string | null }[] = [];

  for (const slot of slots) {
    const deleted = await deletePostgresExtractionJob(db, { jobId: slot.job_id, settlePacket: false });

    if (deleted) sources.push(deleted);
    else if (slot.source_file_key) {
      const source = { ...slot, source_file_key: slot.source_file_key };
      await upsertPostgresSourceDeletionIntent(db, source);
      sources.push(source);
    }
  }

  const original = await db.get<(typeof sources)[number]>(
    "SELECT job_id, key AS source_file_key, retained_key AS retained_object_key FROM source_files WHERE job_id = $1",
    packetId,
  );

  if (original) {
    await upsertPostgresSourceDeletionIntent(db, original);
    sources.push(original);
  }

  await db.run("DELETE FROM document_packets WHERE id = $1", packetId);
  await db.run("DELETE FROM source_files WHERE job_id = $1", packetId);

  return { packet_id: packetId, sources };
}

export async function readPostgresDocumentPackets(db: PostgresDatabase, ids: readonly string[]) {
  const packets = new Map<string, DocumentPacket>();

  if (!ids.length) return packets;

  const rows = await db.all<PacketRow & { retained: boolean }>(
    `SELECT p.*, COALESCE(${RETAINED_SOURCE_AVAILABLE_SQL}, false) AS retained FROM document_packets p
     LEFT JOIN source_files s ON (s.workspace_id, s.key) = (p.workspace_id, p.source_file_key) WHERE p.id = ANY($1) AND NOT p.deletion_requested`,
    ids,
  );

  if (!rows.length) return packets;

  const children = await db.all<ChildRow>(
    `SELECT packet_id, job_id, pages, state, source_file_key, retained_object_key FROM document_packet_children
     WHERE packet_id = ANY($1) ORDER BY packet_id, position`,
    ids,
  );

  const slotsByPacket = new Map<string, PacketChildSlot[]>();

  for (const { packet_id, pages, ...slot } of children) {
    const slots = slotsByPacket.get(packet_id) ?? [];
    slots.push({ ...slot, pages: decodeColumn(pages, "document_packet_children.pages", isPageList) });
    slotsByPacket.set(packet_id, slots);
  }

  const childIds = children.map((child) => child.job_id);
  const summaries = await readPostgresJobSummaries(db, childIds);
  const costs = await readPostgresPacketCosts(db, ids);

  for (const row of rows) {
    packets.set(row.id, decodePacket(row, slotsByPacket.get(row.id) ?? [], summaries, row.retained, costs.get(row.id) ?? emptyCosts()));
  }

  return packets;
}

export function createPostgresDocumentPacketStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function transaction<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.transaction((client) => work(postgresDatabase(client)));
  }

  const read = <T>(work: (db: PostgresDatabase) => Promise<T>) =>
    workspace.read((client) => work(postgresDatabase(client)));

  async function readPacket(db: PostgresDatabase, id: string) {
    return (await readPostgresDocumentPackets(db, [id])).get(id) ?? null;
  }

  return {
    createDocumentPacket: (input: Parameters<DocumentProcessingStore["createDocumentPacket"]>[0]) =>
      transaction(async (db) => {
        await insertPostgresSubmittedSourceFile(db, input.packetId, input);
        await db.run(
          `INSERT INTO document_packets (
             id, status, source_file_key, source_mime_type, source_name, source_file_page_count, template_id,
             template_version, template_tags, selected_pages, processing_policy, created_at, updated_at
           ) VALUES ($1, 'queued', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
          input.packetId, input.sourceFileKey, input.sourceMimeType, input.sourceName, input.sourceFilePageCount,
          input.templateId, input.templateVersion, JSON.stringify(input.templateTags), JSON.stringify(input.selectedPages),
          JSON.stringify(input.processingPolicy), input.submittedAt,
        );
        const packet = await readPacket(db, input.packetId);

        if (!packet) throw new Error("The submitted packet is missing");

        return packet;
      }),
    getDocumentPacket: (id: string) => read((db) => readPacket(db, id)),
    getDocumentPackets: (ids: readonly string[]) => read((db) => readPostgresDocumentPackets(db, ids)),
    getDocumentPacketChild: (packetId: string, jobId: string) => read((db) => readChild(db, packetId, jobId)),
    listDocumentPackets: (input: Parameters<DocumentProcessingStore["listDocumentPackets"]>[0] = {}) =>
      transaction(async (db) => {
        const cursor = input.cursor;

        const rows = await db.all<{ id: string }>(
          `SELECT id FROM document_packets WHERE NOT deletion_requested AND ($2::text IS NULL OR (created_at, id) < ($2, $3))
           ORDER BY created_at DESC, id DESC LIMIT $1`,
          input.limit ?? 50, cursor?.createdAt ?? null, cursor?.packetId ?? null,
        );

        const packets = await readPostgresDocumentPackets(db, rows.map((row) => row.id));

        return rows.flatMap((row) => {
          const packet = packets.get(row.id);

          return packet ? [packet] : [];
        });
      }),
    claimPacketRound: (input: Parameters<DocumentProcessingStore["claimPacketRound"]>[0]) =>
      transaction(async (db) => {
        const changed = await db.run(
          `UPDATE document_packets SET status = 'processing',
             assessment_rounds = assessment_rounds + CASE WHEN $4 AND round_pending THEN 0 ELSE 1 END, round_pending = true,
             configuration_snapshot = $2, updated_at = $3, next_retry_at = NULL WHERE id = $1 AND status IN ('queued', 'processing')
             AND (assessment_rounds < 3 OR ($4 AND round_pending)) AND plan_accepted = 0
             AND (next_retry_at IS NULL OR next_retry_at <= ${postgresUtcTimestamp("statement_timestamp()")})`,
          input.packetId, JSON.stringify(input.configurationSnapshot), input.updatedAt, input.resume ?? false,
        );

        return changed ? readPacket(db, input.packetId) : null;
      }),
    recordPacketAssessment: (input: Parameters<DocumentProcessingStore["recordPacketAssessment"]>[0]) =>
      transaction(async (db) => await db.run(
        `UPDATE document_packets SET reason = $3, evidence = $4, round_pending = false, groups_json = COALESCE($5, groups_json),
           exclusions_json = COALESCE($6, exclusions_json), updated_at = $7
         WHERE id = $1 AND assessment_rounds = $2 AND status = 'processing'`,
        input.packetId, input.round, input.reason.slice(0, 2000), JSON.stringify(input.evidence),
        input.groups ? JSON.stringify(input.groups) : null, input.exclusions ? JSON.stringify(input.exclusions) : null, input.updatedAt,
      ) > 0),
    failDocumentPacket: (input: Parameters<DocumentProcessingStore["failDocumentPacket"]>[0]) =>
      transaction(async (db) => {
        const changed = await db.run(
          `UPDATE document_packets SET status = 'failed', error_code = $4, error_message = $2, updated_at = $3
           WHERE id = $1 AND status NOT IN ('completed', 'failed') AND ($5::text IS NULL OR status = $5)`,
          input.packetId, input.reason.slice(0, 2000), input.updatedAt, input.errorCode ?? 'packet_processing_failed', input.expectedStatus ?? null,
        );

        if (!changed) return false;
        await db.run(
          `INSERT INTO source_file_deletion_intents (job_id, source_file_key, retained_key)
           SELECT job_id, source_file_key, retained_object_key FROM document_packet_children
           WHERE packet_id = $1 AND state = 'reserved' AND source_file_key IS NOT NULL
           ON CONFLICT (workspace_id, job_id, source_file_key) DO UPDATE SET retained_key = excluded.retained_key`,
          input.packetId,
        );
        await db.run("UPDATE document_packet_children SET state = 'deleted' WHERE packet_id = $1 AND state = 'reserved'", input.packetId);

        return true;
      }),
    holdDocumentPacket: (input: Parameters<DocumentProcessingStore["holdDocumentPacket"]>[0]) =>
      transaction(async (db) => await db.run(
        `UPDATE document_packets SET status = 'awaiting_review', reason = $2, updated_at = $3
         WHERE id = $1 AND plan_accepted = 0 AND status IN ('queued', 'processing')`,
        input.packetId, input.reason.slice(0, 2000), input.updatedAt,
      ) > 0),
    acceptDocumentPacketPlan: (input: Parameters<DocumentProcessingStore["acceptDocumentPacketPlan"]>[0]) =>
      transaction(async (db) => {
        if (!await lockPacket(db, input.packetId)) return null;
        const packet = await readPacket(db, input.packetId);

        if (!packet || packet.plan_accepted || packet.plan_revision !== input.revision ||
          (input.manual ? packet.status !== "awaiting_review" : !["queued", "processing"].includes(packet.status))) return null;

        if (!input.manual && (input.expectedRound === undefined || input.expectedRound < 1 || packet.assessment_rounds !== input.expectedRound)) return null;

        const plan = validateSplitPlan(
          input.groups,
          input.exclusions.map((exclusion) => ({ ...exclusion, verified_blank: exclusion.verified_blank === true })),
          packet.selected_pages,
          packet.processing_policy.enable_smart_splitting && packet.processing_policy.exclude_blank_pages,
          input.manual,
        );

        const noDocuments = plan.groups.length === 0;

        if (noDocuments) {
          const verified = new Set(input.manual && input.verifiedBlankPages
            ? input.verifiedBlankPages
            : packet.plan.exclusions.flatMap((exclusion) => exclusion.verified_blank ? [exclusion.page] : []));

          if (plan.exclusions.some((exclusion) => !verified.has(exclusion.page))) {
            throw new DocumentAssessmentValidationError("Zero-document completion requires independently verified blank pages");
          }
        }

        await db.run(
          `UPDATE document_packets SET status = $2, groups_json = $3, exclusions_json = $4, plan_accepted = 1,
             plan_revision = plan_revision + 1, outcome = $5, updated_at = $6 WHERE id = $1`,
          input.packetId, noDocuments ? "completed" : "materializing", JSON.stringify(plan.groups), JSON.stringify(plan.exclusions),
          noDocuments ? "no_documents" : null, input.updatedAt,
        );
        const children = plan.groups.map((pages, position) => ({ id: newId("job"), position, pages: JSON.stringify(pages) }));
        await db.run(
          `INSERT INTO document_packet_children (packet_id, job_id, position, pages)
           SELECT $1, id, position, pages FROM jsonb_to_recordset($2::jsonb) AS children(id text, position integer, pages text)`,
          input.packetId, JSON.stringify(children),
        );

        return readPacket(db, input.packetId);
      }),
    reservePacketChildSource: (input: Parameters<DocumentProcessingStore["reservePacketChildSource"]>[0]) =>
      transaction(async (db) => {
        if ((await lockPacket(db, input.packetId))?.status !== "materializing") return false;
        const child = await readChild(db, input.packetId, input.jobId);

        if (child?.state !== "reserved" || child.source_file_key !== input.expectedSourceFileKey) return false;

        for (const upload of input.uploads ?? []) {
          await prepareSourceObject(db, { ...upload, ownerKind: "job", ownerId: input.jobId });
        }

        await db.run(
          `UPDATE document_packet_children SET source_file_key = $3, retained_object_key = $4 WHERE packet_id = $1 AND job_id = $2`,
          input.packetId, input.jobId, input.sourceFileKey, input.retainedObjectKey ?? null,
        );

        if (child.source_file_key && child.source_file_key !== input.sourceFileKey) {
          // A superseded PUT can still arrive after the reservation changes.
          await db.run(
            `INSERT INTO source_file_deletion_intents (job_id, source_file_key, retained_key, not_before)
             VALUES ($1, $2, $3, ${postgresUtcTimestamp("clock_timestamp() + interval '10 minutes'")})
             ON CONFLICT (workspace_id, job_id, source_file_key) DO NOTHING`,
            input.jobId, child.source_file_key, child.retained_object_key,
          );
        }

        return true;
      }),
    materializePacketChild: (input: Parameters<DocumentProcessingStore["materializePacketChild"]>[0]) =>
      transaction(async (db) => {
        if ((await lockPacket(db, input.packetId))?.status !== "materializing") return null;
        const child = await readChild(db, input.packetId, input.jobId);

        if (child?.state !== "reserved") return null;

        if (child.source_file_key !== null && (child.source_file_key !== input.sourceFileKey || child.retained_object_key !== (input.retainedObjectKey ?? null))) return null;

        if (input.sourceFilePageCount !== child.pages.length) {
          throw new DocumentAssessmentValidationError("Derived source page count does not match its committed group");
        }

        const objectKeys = [input.workingObjectKey, input.retainedObjectKey].filter((key) => key != null);

        if (objectKeys.length) {
          const preparations = await db.all(
            `SELECT object_key FROM source_object_manifest WHERE object_key = ANY($1::text[])
             AND owner_kind = 'job' AND owner_id = $2 AND phase = 'preparing' ORDER BY object_key FOR UPDATE`,
            objectKeys, input.jobId,
          );

          if (preparations.length !== objectKeys.length) return null;

          if (input.workingObjectKey) {
            // The normal working Source lifecycle takes over once this upload is committed.
            await db.run("DELETE FROM source_object_manifest WHERE object_key = $1 AND destination_id = $2", input.workingObjectKey, INSTALLATION_DESTINATION_ID);
          }

          if (input.retainedObjectKey && !await linkPreparedSourceObject(db, input.retainedObjectKey)) {
            throw new Error("The packet child's original publication could not be linked");
          }
        }

        const source = await db.get<{ retained: boolean }>(
          `SELECT (${RETAINED_SOURCE_AVAILABLE_SQL}) AS retained FROM source_files s WHERE s.job_id = $1`,
          input.packetId,
        );

        const queued = await createPostgresQueuedExtractionJob(db, {
          jobId: input.jobId, templateId: child.template_id, templateVersion: child.template_version,
          templateTags: child.template_tags, parentPacketId: input.packetId, sourcePages: child.pages,
          sourceFileKey: input.sourceFileKey, sourceMimeType: "application/pdf", sourceName: child.source_name,
          sourceFilePageCount: input.sourceFilePageCount, sourceRetained: source?.retained,
          retainedObjectKey: input.retainedObjectKey, submittedAt: input.updatedAt,
        });

        await db.run(
          `UPDATE document_packet_children SET state = 'materialized', source_file_key = $2, retained_object_key = $3 WHERE job_id = $1`,
          input.jobId, input.sourceFileKey, input.retainedObjectKey ?? null,
        );

        return queued;
      }),
    hasCommittedPacketChildSource: (input: { packetId: string; jobId: string; sourceFileKey: string }) =>
      workspace.cleanupTransaction(async (client) => {
        const db = postgresDatabase(client);
        // A lost COMMIT reply can leave the publisher's transaction in flight on its connection.
        await lockPacket(db, input.packetId);

        return Boolean(await db.get("SELECT 1 FROM source_files WHERE job_id = $1 AND key = $2", input.jobId, input.sourceFileKey));
      }),
    finishPacketMaterialization: (input: Parameters<DocumentProcessingStore["finishPacketMaterialization"]>[0]) =>
      transaction(async (db) => {
        if ((await lockPacket(db, input.packetId))?.status !== "materializing") return false;

        const changed = await db.run(
          `UPDATE document_packets SET status = 'processing_children', updated_at = $2 WHERE id = $1
           AND NOT EXISTS (SELECT 1 FROM document_packet_children WHERE packet_id = $1 AND state = 'reserved')`,
          input.packetId, input.updatedAt,
        );

        if (changed) await settlePostgresDocumentPacket(db, input.packetId, input.updatedAt);

        return changed > 0;
      }),
  };
}
