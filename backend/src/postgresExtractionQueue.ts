import type { NormalizedModelField } from "./consumer/modelResultNormalizer";
import { replacePostgresJobFieldValues } from "./jobFieldValueIndex";
import type { DeletedLocalWorkspaceExtractionJob, DocumentProcessingJobs } from "./documentProcessingJobs";
import { insertPostgresSubmittedSourceFile, upsertPostgresSourceDeletionIntent } from "./localSourceFileRecord";
import { finishedPacketStatus } from "./documentPacketCompletion";
import type { LocalClaimedExtractionJob, LocalScheduledExtractionJob } from "./localWorkspaceProductStore";
import { postgresDatabase, postgresUtcTimestamp, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";

type RecoveryJob = {
  id: string;
  template_id: string | null;
  template_version: number | null;
  current_attempt: number;
  next_retry_at: string | null;
  updated_at: string;
};

type PacketLock = { id: string; status: string };

type RecoveryInput = {
  limit?: number;
  maxAttempts: number;
  recoveredAt: string;
  staleProcessingBefore: string;
  isJobActive?: (jobId: string) => boolean;
};

function schedule(job: RecoveryJob, notBefore?: string | null): LocalScheduledExtractionJob {
  const scheduled: LocalScheduledExtractionJob = {
    job_id: job.id,
    template_id: job.template_id,
    template_version: job.template_version,
    attempt: job.current_attempt + 1,
  };

  if (notBefore) scheduled.not_before = notBefore;

  return scheduled;
}

function lockParent(db: PostgresDatabase, jobId: string) {
  // Lock the packet before its child job. Packet materialization and deletion
  // also start with the packet, so both sides observe the last committed child.
  return db.get<PacketLock>(
    `SELECT p.id, p.status FROM document_packet_children c
     JOIN document_packets p ON (p.workspace_id, p.id) = (c.workspace_id, c.packet_id)
     WHERE c.job_id = $1 FOR NO KEY UPDATE OF p`,
    jobId,
  );
}

export async function settlePostgresDocumentPacket(db: PostgresDatabase, packetId: string, updatedAt: string) {

  const outcomes = await db.all<{ status: string; deleted: boolean }>(
    `SELECT DISTINCT COALESCE(j.status, '') AS status, (c.state = 'deleted' OR j.id IS NULL) AS deleted
     FROM document_packet_children c LEFT JOIN jobs j ON (j.workspace_id, j.id) = (c.workspace_id, c.job_id)
     WHERE c.packet_id = $1`,
    packetId,
  );

  const status = finishedPacketStatus(outcomes);

  if (status) await db.run("UPDATE document_packets SET status = $2, updated_at = $3 WHERE id = $1 AND status = 'processing_children'", packetId, status, updatedAt);
}

async function settleParent(db: PostgresDatabase, parent: PacketLock | null | undefined, updatedAt: string) {
  if (parent?.status === "processing_children") await settlePostgresDocumentPacket(db, parent.id, updatedAt);
}

async function exhaustRetries(db: PostgresDatabase, job: RecoveryJob, parent: PacketLock | undefined, status: "queued" | "processing", now: string) {

  const exhausted = await db.run(
    `UPDATE jobs SET status = 'failed', error_code = 'retry_exhausted',
       error_message = 'Extraction retry limit reached', updated_at = $5, last_failed_attempt = current_attempt
     WHERE id = $1 AND status = $2 AND current_attempt = $3 AND updated_at = $4`,
    job.id, status, job.current_attempt, job.updated_at, now,
  );

  if (exhausted) await settleParent(db, parent, now);
}

export async function createPostgresQueuedExtractionJob(
  db: PostgresDatabase,
  input: Parameters<DocumentProcessingJobs["createQueuedExtractionJob"]>[0],
): Promise<ReturnType<DocumentProcessingJobs["createQueuedExtractionJob"]>> {
  await insertPostgresSubmittedSourceFile(db, input.jobId, input);
  await db.run(
    `INSERT INTO jobs (id, template_id, template_version, status, source_file_key, source_mime_type, source_name, created_at, updated_at)
     VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7, $7)`,
    input.jobId, input.templateId, input.templateVersion, input.sourceFileKey, input.sourceMimeType, input.sourceName, input.submittedAt,
  );

  if (!input.templateId || input.templateTags !== undefined || input.parentPacketId || input.sourcePages) {
    await db.run(
      `INSERT INTO document_routing (job_id, template_tags, selection_mode, routing_status, parent_packet_id, source_pages)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      input.jobId, JSON.stringify(input.templateTags ?? []), input.templateId ? "explicit" : "automatic",
      input.templateId ? "resolved" : "pending", input.parentPacketId ?? null,
      input.sourcePages ? JSON.stringify(input.sourcePages) : null,
    );
  }

  return {
    job_id: input.jobId,
    status: "queued",
    source_name: input.sourceName,
    template_id: input.templateId,
    template_version: input.templateVersion,
  };
}

export async function deletePostgresExtractionJob(
  db: PostgresDatabase,
  input: Parameters<DocumentProcessingJobs["deleteExtractionJob"]>[0],
  retainCosts?: (db: PostgresDatabase, jobId: string) => Promise<void>,
): Promise<DeletedLocalWorkspaceExtractionJob | null> {
  const parent = input.settlePacket === false ? null : await lockParent(db, input.jobId);

  const job = await db.get<Omit<DeletedLocalWorkspaceExtractionJob, "retained_object_key">>(
    "SELECT id AS job_id, status, source_file_key FROM jobs WHERE id = $1 FOR NO KEY UPDATE",
    input.jobId,
  );

  if (!job) return null;

  const source = await db.get<{ retained_object_key: string | null }>(
    "SELECT retained_key AS retained_object_key FROM source_files WHERE job_id = $1",
    job.job_id,
  );

  const deleted = { ...job, retained_object_key: source?.retained_object_key ?? null };
  await retainCosts?.(db, job.job_id);
  await upsertPostgresSourceDeletionIntent(db, deleted);
  await db.run("UPDATE document_packet_children SET state = 'deleted' WHERE job_id = $1", job.job_id);
  // Results, routing and the field-value index cascade from the job.
  await db.run("DELETE FROM jobs WHERE id = $1", job.job_id);
  await db.run("DELETE FROM source_files WHERE job_id = $1", job.job_id);
  await settleParent(db, parent, new Date().toISOString());

  return deleted;
}

export function createPostgresExtractionQueueStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function transaction<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.transaction((client) => work(postgresDatabase(client)));
  }

  return {
    processingRoundPending: (jobId: string, packet: boolean) =>
      workspace.read(async (client) => Boolean(await postgresDatabase(client).get(packet
        ? "SELECT 1 FROM document_packets WHERE id = $1 AND round_pending"
        : "SELECT 1 FROM document_routing WHERE job_id = $1 AND round_pending", jobId))),
    lockProcessingLease: (input: { jobId: string; packet: boolean; token: string }) =>
      transaction(async (db) => {
        if (!input.packet) await lockParent(db, input.jobId);
        const table = input.packet ? "document_packets" : "jobs";

        const locked = await db.get(
          `SELECT 1 FROM ${table} WHERE id = $1 AND claim_token = $2 FOR NO KEY UPDATE`, input.jobId, input.token,
        );

        if (!locked) return false;

        return Boolean(await db.get(
          `SELECT 1 FROM ${table} WHERE id = $1 AND NOT deletion_requested AND lease_expires_at > clock_timestamp()`, input.jobId,
        ));
      }),
    createQueuedExtractionJob: (input: Parameters<DocumentProcessingJobs["createQueuedExtractionJob"]>[0]) =>
      transaction((db) => createPostgresQueuedExtractionJob(db, input)),
    claimExtractionJobForProcessing: (input: {
      jobId: string;
      attempt: number;
      claimedAt: string;
      claimToken?: string;
      model?: { modelName: string; route: string; configurationRevision: number };
    }) =>
      transaction((db) => db.get<LocalClaimedExtractionJob>(
        `WITH claimed AS (
           UPDATE jobs j SET status = 'processing', updated_at = $3, error_code = NULL, error_message = NULL,
             next_retry_at = NULL, current_attempt = $2, model_name = $4, model_gateway_route = $5,
             model_configuration_revision = $6
           FROM source_files s
           WHERE (s.workspace_id, s.job_id) = (j.workspace_id, j.id)
             AND j.id = $1 AND j.template_id IS NOT NULL AND j.template_version IS NOT NULL
             AND ((j.status = 'queued' AND j.current_attempt < $2)
               OR (j.status = 'processing' AND j.current_attempt = $2 AND j.claim_token = $7))
             AND (j.next_retry_at IS NULL OR j.next_retry_at <= ${postgresUtcTimestamp("statement_timestamp()")})
           RETURNING j.workspace_id, j.id AS job_id, j.template_id, j.template_version, j.source_file_key,
             j.source_mime_type, s.retained = 1 AS source_retained, s.retained_key IS NOT NULL AS source_retained_remotely
         )
         SELECT c.job_id, c.template_id, c.template_version, c.source_file_key, c.source_mime_type,
           c.source_retained, c.source_retained_remotely, COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'id', f.field_id, 'name', f.name, 'description', f.description, 'data_type', f.data_type
             ) ORDER BY f.position)
             FROM template_fields f
             WHERE (f.workspace_id, f.template_id, f.version) = (c.workspace_id, c.template_id, c.template_version)
           ), '[]'::jsonb) AS fields
         FROM claimed c`,
        input.jobId, input.attempt, input.claimedAt, input.model?.modelName ?? null,
        input.model?.route ?? null, input.model?.configurationRevision ?? null, input.claimToken ?? null,
      )),
    recordExtractionJobModel: (input: {
      jobId: string;
      attempt: number;
      modelName: string;
      route: string;
      configurationRevision?: number;
    }) =>
      transaction(async (db) => await db.run(
        `UPDATE jobs SET model_name = $3, model_gateway_route = $4, model_configuration_revision = $5
         WHERE id = $1 AND status = 'processing' AND current_attempt = $2`,
        input.jobId, input.attempt, input.modelName, input.route, input.configurationRevision ?? null,
      ) > 0),
    completeExtractionJob: (input: {
      jobId: string;
      attempt: number;
      completedAt: string;
      modelName: string;
      route: string;
      results: NormalizedModelField[];
    }) =>
      transaction(async (db) => {
        const parent = await lockParent(db, input.jobId);

        const byField = new Map(input.results.map((field) => [field.field_id, field]));

        const rows = Array.from(byField.values(), (field) => ({
          field_id: field.field_id, status: field.status, answer_json: JSON.stringify(field.answer),
          normalized_value: field.normalized_value, confidence: field.confidence, evidence_text: field.evidence,
        }));

        const result = await db.get<{ completed: boolean }>(
          `WITH completed AS (
             UPDATE jobs SET status = 'completed', completed_at = $3, updated_at = $3, completed_attempt = $2,
               model_name = $4, model_gateway_route = $5 WHERE id = $1 AND status = 'processing' AND current_attempt = $2
             RETURNING id
           ), saved AS (
             INSERT INTO job_results (
               job_id, field_id, status, answer_json, normalized_value, confidence, evidence_text, created_at, updated_at
             )
             SELECT completed.id, field_id, status, answer_json, normalized_value, confidence, evidence_text, $3, $3
             FROM completed CROSS JOIN jsonb_to_recordset($6::jsonb) AS results(
               field_id text, status text, answer_json text, normalized_value text, confidence double precision, evidence_text text
             )
             ON CONFLICT (workspace_id, job_id, field_id) DO UPDATE SET status = excluded.status,
               answer_json = excluded.answer_json, normalized_value = excluded.normalized_value, confidence = excluded.confidence,
               evidence_text = excluded.evidence_text, updated_at = excluded.updated_at
           )
           SELECT EXISTS (SELECT 1 FROM completed) AS completed`,
          input.jobId, input.attempt, input.completedAt, input.modelName, input.route, JSON.stringify(rows),
        );

        if (!result?.completed) return false;
        await replacePostgresJobFieldValues(db, input.jobId);
        await settleParent(db, parent, input.completedAt);

        return true;
      }),
    failQueuedExtractionJob: (input: {
      jobId: string;
      failedAt: string;
      errorCode: string;
      errorMessage: string;
    }) =>
      transaction(async (db) => {
        const parent = await lockParent(db, input.jobId);

        const failed = await db.run(
          `UPDATE jobs SET status = 'failed', error_code = $2, error_message = $3, updated_at = $4, last_failed_attempt = 1
           WHERE id = $1 AND status = 'queued'`,
          input.jobId, input.errorCode, input.errorMessage.slice(0, 2000), input.failedAt,
        );

        if (failed) await settleParent(db, parent, input.failedAt);

        return failed > 0;
      }),
    failExtractionJob: (input: {
      jobId: string;
      attempt: number;
      failedAt: string;
      errorCode: string;
      errorMessage: string;
      modelName?: string | null;
      route?: string | null;
    }) =>
      transaction(async (db) => {
        const parent = await lockParent(db, input.jobId);

        const failed = await db.run(
          `UPDATE jobs SET status = 'failed', error_code = $3, error_message = $4, updated_at = $5, last_failed_attempt = $2,
             model_name = COALESCE($6, model_name), model_gateway_route = COALESCE($7, model_gateway_route)
           WHERE id = $1 AND status = 'processing' AND current_attempt = $2`,
          input.jobId, input.attempt, input.errorCode, input.errorMessage.slice(0, 2000),
          input.failedAt, input.modelName ?? null, input.route ?? null,
        );

        if (failed) await settleParent(db, parent, input.failedAt);

        return failed > 0;
      }),
    requeueExtractionJob: (input: {
      jobId: string;
      attempt: number;
      requeuedAt: string;
      errorCode: string;
      errorMessage: string;
      modelName?: string | null;
      route?: string | null;
      retryDelayMs: number;
    }) =>
      transaction(async (db) => {
        const requeued = await db.get<{ next_retry_at: string }>(
          `UPDATE jobs SET status = 'queued', error_code = $3, error_message = $4, updated_at = $5,
             next_retry_at = ${postgresUtcTimestamp("statement_timestamp() + $6 * interval '1 millisecond'")}, last_failed_attempt = $2,
             model_name = COALESCE($7, model_name), model_gateway_route = COALESCE($8, model_gateway_route)
           WHERE id = $1 AND status = 'processing' AND current_attempt = $2 RETURNING next_retry_at`,
          input.jobId, input.attempt, input.errorCode, input.errorMessage.slice(0, 2000),
          input.requeuedAt, input.retryDelayMs, input.modelName ?? null, input.route ?? null,
        );

        return requeued?.next_retry_at ?? null;
      }),
    recoverExtractionJobs: (input: RecoveryInput) => transaction(async (db) => {
      const limit = input.limit ?? 1_000;
      const scheduled: LocalScheduledExtractionJob[] = [];

      const queued = await db.all<RecoveryJob>(
        `SELECT id, template_id, template_version, current_attempt, next_retry_at, updated_at FROM jobs
         WHERE status = 'queued' ORDER BY COALESCE(next_retry_at, updated_at), id LIMIT $1`,
        limit,
      );

      const stale = await db.all<RecoveryJob>(
        `SELECT id, template_id, template_version, current_attempt, next_retry_at, updated_at FROM jobs
         WHERE status = 'processing' AND updated_at <= $1 ORDER BY updated_at, id LIMIT $2`,
        input.staleProcessingBefore, limit,
      );

      const inactive = stale.filter((job) => !input.isJobActive?.(job.id));
      const exhaustedIds = [...queued, ...inactive].flatMap((job) => job.current_attempt >= input.maxAttempts ? [job.id] : []);
      const parents = new Map<string, PacketLock>();

      if (exhaustedIds.length) {
        // Take every parent lock before a status update takes Workspace count locks.
        const rows = await db.all<PacketLock & { job_id: string }>(
          `SELECT p.id, p.status, c.job_id FROM document_packet_children c
           JOIN document_packets p ON (p.workspace_id, p.id) = (c.workspace_id, c.packet_id)
           WHERE c.job_id = ANY($1) ORDER BY p.id, c.job_id FOR NO KEY UPDATE OF p`,
          exhaustedIds,
        );

        for (const row of rows) parents.set(row.job_id, row);
      }

      for (const job of queued) {
        if (job.current_attempt >= input.maxAttempts) await exhaustRetries(db, job, parents.get(job.id), "queued", input.recoveredAt);
        else scheduled.push(schedule(job, job.next_retry_at));
      }

      for (const job of inactive) {
        if (job.current_attempt >= input.maxAttempts) {
          await exhaustRetries(db, job, parents.get(job.id), "processing", input.recoveredAt);
          continue;
        }

        const changed = await db.run(
          `UPDATE jobs SET status = 'queued', error_code = 'stale_processing', error_message = 'Recovered stale processing job',
             updated_at = $4, next_retry_at = NULL, last_failed_attempt = current_attempt
           WHERE id = $1 AND status = 'processing' AND current_attempt = $2 AND updated_at = $3`,
          job.id, job.current_attempt, job.updated_at, input.recoveredAt,
        );

        if (changed) scheduled.push(schedule(job));
      }

      return scheduled;
    }),
    deferSourceStorageRetry: (input: { ownerId: string; packet: boolean; attempt: number; claimed: boolean; retryDelayMs: number }) =>
      transaction(async (db) => {
        if (input.packet) {
          await db.run(
            `UPDATE document_packets SET next_retry_at = GREATEST(next_retry_at,
               ${postgresUtcTimestamp("statement_timestamp() + $2 * interval '1 millisecond'")})
             WHERE id = $1 AND status IN ('queued', 'processing', 'materializing')`,
            input.ownerId, input.retryDelayMs,
          );

          return;
        }

        await db.run(
          `UPDATE jobs SET status = 'queued', current_attempt = $2, next_retry_at = GREATEST(next_retry_at,
             ${postgresUtcTimestamp("statement_timestamp() + $3 * interval '1 millisecond'")})
           WHERE id = $1 AND status = $4 AND current_attempt = $5`,
          input.ownerId, input.attempt - 1, input.retryDelayMs, input.claimed ? "processing" : "queued", input.claimed ? input.attempt : input.attempt - 1,
        );
      }),
    recoverDocumentPackets: (input: { limit: number; staleProcessingBefore: string; isJobActive?: (id: string) => boolean }) =>
      transaction(async (db) => {
        const rows = await db.all<Pick<LocalScheduledExtractionJob, "job_id" | "template_id" | "template_version"> & { next_retry_at: string | null }>(
          `SELECT id AS job_id, template_id, template_version, next_retry_at FROM document_packets
           WHERE status IN ('queued', 'materializing') OR (status = 'processing' AND updated_at <= $1)
           ORDER BY COALESCE(next_retry_at, created_at), id LIMIT $2`,
          input.staleProcessingBefore, input.limit,
        );

        return rows.flatMap(({ next_retry_at, ...row }) => {
          if (input.isJobActive?.(row.job_id)) return [];
          const job = { ...row, kind: "packet" as const, attempt: 1 };

          return [next_retry_at ? { ...job, not_before: next_retry_at } : job];
        });
      }),
  };
}
