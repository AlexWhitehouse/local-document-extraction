import type { DocumentProcessingStore, ProcessingSource } from "./localDocumentProcessingStore";
import { RETAINED_SOURCE_AVAILABLE_SQL } from "./localSourceFileRecord";
import type {
  LocalRetainedOriginal, LocalRetainedSourceFile, LocalRetainedTerminalSourceFile, LocalWorkspaceProductStore,
} from "./localWorkspaceProductStore";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";

const RETAINED_ORIGINALS = `SELECT CASE WHEN p.id IS NULL THEN 'job' ELSE 'packet' END AS owner_kind, s.job_id AS owner_id,
    s.retained_key AS retained_object_key, CASE WHEN s.retained_key IS NULL THEN s.key END AS source_file_key,
    s.mime_type, s.name, COALESCE(j.status, p.status) IN ('completed', 'failed') AS settled
  FROM source_files s
  LEFT JOIN jobs j ON (j.workspace_id, j.id) = (s.workspace_id, s.job_id)
  LEFT JOIN document_packets p ON (p.workspace_id, p.id) = (s.workspace_id, s.job_id)
  WHERE ${RETAINED_SOURCE_AVAILABLE_SQL} AND (j.id IS NOT NULL OR p.id IS NOT NULL)`;

export function createPostgresSourceRecordStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function transaction<T>(work: (db: PostgresDatabase) => Promise<T>, options?: { joinWorkspaceTransaction?: boolean }) {
    return workspace.transaction((client) => work(postgresDatabase(client)), options);
  }

  const read = <T>(work: (db: PostgresDatabase) => Promise<T>) =>
    workspace.read((client) => work(postgresDatabase(client)));

  return {
    getProcessingSource: (jobId: Parameters<DocumentProcessingStore["getProcessingSource"]>[0]) =>
      read((db) => db.get<ProcessingSource>(
        `SELECT key AS source_file_key, retained_key AS retained_object_key, mime_type AS source_mime_type,
           name AS source_name, page_count AS source_file_page_count, retained = 1 AS source_retained,
           retained_key IS NOT NULL AS source_retained_remotely FROM source_files
         WHERE job_id = $1 AND (deleted_at IS NULL OR retained_key IS NOT NULL)`,
        jobId,
      )),
    getRetainedSourceFile: (jobId: string) => read((db) => db.get<LocalRetainedSourceFile>(
      `SELECT key AS source_file_key, retained_key AS retained_object_key, mime_type AS source_mime_type, name AS source_name
       FROM source_files s WHERE s.job_id = $1 AND ${RETAINED_SOURCE_AVAILABLE_SQL}`,
      jobId,
    )),
    listRetainedOriginals: ({ after, limit }: Parameters<LocalWorkspaceProductStore["listRetainedOriginals"]>[0]) =>
      read((db) => db.all<LocalRetainedOriginal>(
        `SELECT * FROM (${RETAINED_ORIGINALS}) originals WHERE (owner_kind, owner_id) > ($1, $2)
         ORDER BY owner_kind, owner_id LIMIT $3`,
        after?.kind ?? "", after?.id ?? "", limit,
      )),
    getRetainedOriginal: ({ ownerKind, ownerId }: Parameters<LocalWorkspaceProductStore["getRetainedOriginal"]>[0]) =>
      read((db) => db.get<LocalRetainedOriginal>(
        `SELECT * FROM (${RETAINED_ORIGINALS}) originals WHERE owner_kind = $1 AND owner_id = $2`,
        ownerKind, ownerId,
      )),
    countLocalRetainedOriginals: () => read(async (db) => {
      const row = await db.get<{ count: number }>(
        `SELECT COUNT(*)::integer AS count FROM (${RETAINED_ORIGINALS}) originals WHERE retained_object_key IS NULL`,
      );

      return row?.count ?? 0;
    }),
    replaceRetainedOriginal: ({ ownerKind, ownerId, from, objectKey }: Parameters<LocalWorkspaceProductStore["replaceRetainedOriginal"]>[0]) =>
      transaction(async (db) => {
        const owner = ownerKind === "packet" ? "document_packets" : "jobs";

        const settled = await db.get(
          `SELECT id FROM ${owner} WHERE id = $1 AND status IN ('completed', 'failed') FOR NO KEY UPDATE`,
          ownerId,
        );

        if (!settled) return false;

        const replaced = await db.run(
          `UPDATE source_files SET retained_key = $4 WHERE job_id = $1 AND retained = 1
           AND retained_key IS NOT DISTINCT FROM $2
           AND (retained_key IS NOT NULL OR (deleted_at IS NULL AND key IS NOT DISTINCT FROM $3))`,
          ownerId, from.objectKey, from.sourceFileKey, objectKey,
        );

        if (replaced) {
          await db.run(
            `UPDATE document_packet_children SET retained_object_key = $3
             WHERE job_id = $1 AND retained_object_key IS NOT DISTINCT FROM $2`,
            ownerId, from.objectKey, objectKey,
          );
        }

        return replaced > 0;
      }, { joinWorkspaceTransaction: true }),
    prepareWorkingSourcePublication: (input: { jobId: string; sourceFileKey: string; startedAt: string }) =>
      transaction(async (db) => {
        const expiresAt = new Date(Date.parse(input.startedAt) + 15 * 60_000).toISOString();

        await db.run("INSERT INTO source_file_deletion_intents (job_id, source_file_key, not_before) VALUES ($1, $2, $3)",
          input.jobId, input.sourceFileKey, expiresAt);
      }),
    commitWorkingSourcePublication: (input: { jobId: string; sourceFileKey: string; committedAt: string }) =>
      transaction(async (db) => await db.run(
        `DELETE FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2 AND not_before > $3
         AND EXISTS (SELECT 1 FROM source_files WHERE job_id = $1 AND key = $2)`,
        input.jobId, input.sourceFileKey, input.committedAt,
      ) > 0),
    listRetainedTerminalSourceFiles: (input: Parameters<LocalWorkspaceProductStore["listRetainedTerminalSourceFiles"]>[0]) =>
      read(async (db) => {
        const limit = input.limit ?? 1_000;

        const deleted = await db.all<LocalRetainedTerminalSourceFile>(
          `SELECT job_id, source_file_key, retained_key AS retained_object_key FROM source_file_deletion_intents
           WHERE not_before IS NULL OR not_before <= $2 ORDER BY job_id, source_file_key LIMIT $1`,
          limit, input.now ?? new Date().toISOString(),
        );

        if (deleted.length === limit) return deleted;

        const terminal = await db.all<LocalRetainedTerminalSourceFile>(
          `SELECT j.id AS job_id, s.key AS source_file_key, NULL AS retained_object_key
           FROM source_files s JOIN jobs j ON (j.workspace_id, j.id) = (s.workspace_id, s.job_id)
           WHERE s.deleted_at IS NULL AND (
             (s.retained = 0 AND (j.status = 'completed' OR (j.status = 'failed' AND j.updated_at <= $1)))
             OR (s.retained_key IS NOT NULL AND j.status IN ('completed', 'failed'))
           ) ORDER BY j.updated_at, j.id LIMIT $2`,
          input.failedBefore, limit - deleted.length,
        );

        const packets = await db.all<LocalRetainedTerminalSourceFile>(
          `SELECT p.id AS job_id, s.key AS source_file_key, NULL AS retained_object_key FROM source_files s
           JOIN document_packets p ON (p.workspace_id, p.id) = (s.workspace_id, s.job_id)
           WHERE s.deleted_at IS NULL AND p.status IN ('processing_children', 'completed', 'failed')
             AND ((s.retained = 0 AND (p.status <> 'failed' OR p.updated_at <= $1)) OR s.retained_key IS NOT NULL)
           ORDER BY p.updated_at LIMIT $2`,
          input.failedBefore, limit - deleted.length - terminal.length,
        );

        return [...deleted, ...terminal, ...packets];
      }),
    markSourceFileCleaned: (input: Parameters<LocalWorkspaceProductStore["markSourceFileCleaned"]>[0]) =>
      workspace.cleanupTransaction(async (client) => {
        const db = postgresDatabase(client);

        const source = await db.run(
          "UPDATE source_files SET deleted_at = COALESCE(deleted_at, $3) WHERE job_id = $1 AND key = $2",
          input.jobId, input.sourceFileKey, input.cleanedAt,
        );

        const intent = await db.run(
          `DELETE FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2
           AND retained_key IS NOT DISTINCT FROM $3`,
          input.jobId, input.sourceFileKey, input.retainedObjectKey,
        );

        return source > 0 || intent > 0;
      }),
    claimSourceFileCleanup: (input: Parameters<LocalWorkspaceProductStore["claimSourceFileCleanup"]>[0]) =>
      transaction(async (db) => {
        // Retry and cleanup must serialize on the job before reading or updating its Source record.
        const job = await db.get<{ status: string }>("SELECT status FROM jobs WHERE id = $1 FOR NO KEY UPDATE", input.jobId);

        const deferred = await db.get<{ not_before: string }>(
          `SELECT not_before FROM source_file_deletion_intents
           WHERE job_id = $1 AND source_file_key = $2 AND not_before IS NOT NULL FOR UPDATE`,
          input.jobId, input.sourceFileKey,
        );

        if (deferred) {
          if (deferred.not_before > input.cleanedAt) return false;

          if (!await db.get("SELECT 1 FROM source_files WHERE job_id = $1 AND key = $2", input.jobId, input.sourceFileKey)) return true;
          await db.run("DELETE FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2", input.jobId, input.sourceFileKey);

          return false;
        }

        if (job && job.status !== "completed" && job.status !== "failed") return false;

        const claimed = await db.run(
          "UPDATE source_files SET deleted_at = COALESCE(deleted_at, $3) WHERE job_id = $1 AND key = $2",
          input.jobId, input.sourceFileKey, input.cleanedAt,
        );

        if (claimed) {
          await db.run(
            `INSERT INTO source_file_deletion_intents (job_id, source_file_key) VALUES ($1, $2)
             ON CONFLICT (workspace_id, job_id, source_file_key) DO NOTHING`,
            input.jobId, input.sourceFileKey,
          );
        }

        return true;
      }),
    releaseSourceFileCleanup: (input: Parameters<LocalWorkspaceProductStore["releaseSourceFileCleanup"]>[0]) =>
      transaction(async (db) => {
        const released = await db.run(
          "UPDATE source_files SET deleted_at = NULL WHERE job_id = $1 AND key = $2 AND deleted_at = $3",
          input.jobId, input.sourceFileKey, input.cleanedAt,
        );

        if (released) {
          await db.run(
            "DELETE FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2 AND retained_key IS NULL",
            input.jobId, input.sourceFileKey,
          );
        }
      }),
  };
}
