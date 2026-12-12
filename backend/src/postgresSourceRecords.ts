import type { DocumentProcessingStore, ProcessingSource } from "./localDocumentProcessingStore";
import { RETAINED_SOURCE_AVAILABLE_SQL } from "./localSourceFileRecord";
import { linkPreparedSourceObject } from "./localSourceObjectManifest";
import type {
  LocalRetainedOriginal, LocalRetainedSourceFile, LocalRetainedTerminalSourceFile,
} from "./localWorkspaceProductStore";
import { postgresDatabase, postgresUtcTimestamp, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";

const RETAINED_ORIGINALS = `SELECT CASE WHEN p.id IS NULL THEN 'job' ELSE 'packet' END AS owner_kind, s.job_id AS owner_id,
    s.retained_key AS retained_object_key,
    s.mime_type, s.name, COALESCE(j.status, p.status) IN ('completed', 'failed') AS settled
  FROM source_files s
  LEFT JOIN jobs j ON (j.workspace_id, j.id) = (s.workspace_id, s.job_id)
  LEFT JOIN document_packets p ON (p.workspace_id, p.id) = (s.workspace_id, s.job_id)
  WHERE s.retained = 1 AND s.retained_key IS NOT NULL AND (j.id IS NOT NULL OR p.id IS NOT NULL)`;

const SOURCE_CLEANUP_DUE = `COALESCE(publication_expires_at <= clock_timestamp(),
  not_before <= ${postgresUtcTimestamp("clock_timestamp()")}, true)`;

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
    listRetainedOriginals: ({ after, limit }: {
      after?: { kind: string; id: string } | null;
      limit: number;
    }) =>
      read((db) => db.all<LocalRetainedOriginal>(
        `SELECT * FROM (${RETAINED_ORIGINALS}) originals WHERE (owner_kind, owner_id) > ($1, $2)
         ORDER BY owner_kind, owner_id LIMIT $3`,
        after?.kind ?? "", after?.id ?? "", limit,
      )),
    getRetainedOriginal: ({ ownerKind, ownerId }: {
      ownerKind: Exclude<LocalRetainedOriginal["owner_kind"], "evaluation_document">;
      ownerId: string;
    }) =>
      read((db) => db.get<LocalRetainedOriginal>(
        `SELECT * FROM (${RETAINED_ORIGINALS}) originals WHERE owner_kind = $1 AND owner_id = $2`,
        ownerKind, ownerId,
      )),
    replaceRetainedOriginal: ({ ownerKind, ownerId, from, objectKey }: {
      ownerKind: Exclude<LocalRetainedOriginal["owner_kind"], "evaluation_document">;
      ownerId: string;
      from: { objectKey: string };
      objectKey: string;
    }) =>
      transaction(async (db) => {
        const owner = ownerKind === "packet" ? "document_packets" : "jobs";

        const settled = await db.get(
          `SELECT id FROM ${owner} WHERE id = $1 AND status IN ('completed', 'failed') FOR NO KEY UPDATE`,
          ownerId,
        );

        if (!settled) return false;

        const replaced = await db.run(
          `UPDATE source_files SET retained_key = $3 WHERE job_id = $1 AND retained = 1 AND retained_key = $2`,
          ownerId, from.objectKey, objectKey,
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
    prepareWorkingSourcePublication: (input: { jobId: string; sourceFileKey: string }) =>
      transaction(async (db) => {
        // Older sweepers only read not_before and cannot claim a new publication.
        await db.run(`INSERT INTO source_file_deletion_intents (job_id, source_file_key, not_before, publication_expires_at)
          VALUES ($1, $2, 'infinity', clock_timestamp() + interval '15 minutes')`, input.jobId, input.sourceFileKey);
      }),
    commitWorkingSourcePublication: (input: { jobId: string; sourceFileKey: string }) =>
      transaction(async (db) => await db.run(
        `DELETE FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2 AND NOT ${SOURCE_CLEANUP_DUE}
         AND EXISTS (SELECT 1 FROM source_files WHERE job_id = $1 AND key = $2)`,
        input.jobId, input.sourceFileKey,
      ) > 0),
    linkSubmittedSourceObject: (objectKey: string) => transaction((db) => linkPreparedSourceObject(db, objectKey)),
    /** `exclude` lets a sweep advance past Sources it already attempted or is backing off. */
    listRetainedTerminalSourceFiles: (input: {
      failedBefore: string; limit?: number; exclude?: ReadonlyArray<{ jobId: string; sourceFileKey: string }>;
    }) =>
      read(async (db) => {
        const limit = input.limit ?? 1_000;
        const exclude = input.exclude ?? [];
        const excludedJobs = exclude.map(({ jobId }) => jobId);
        const excludedKeys = exclude.map(({ sourceFileKey }) => sourceFileKey);

        const included = (job: string, key: string, first: number) => `NOT EXISTS (
          SELECT 1 FROM unnest($${first}::text[], $${first + 1}::text[]) AS excluded(job_id, source_file_key)
          WHERE excluded.job_id = ${job} AND excluded.source_file_key = ${key})`;

        const deleted = await db.all<LocalRetainedTerminalSourceFile>(
          `SELECT i.job_id, i.source_file_key, i.retained_key AS retained_object_key FROM source_file_deletion_intents i
           WHERE ${SOURCE_CLEANUP_DUE} AND ${included("i.job_id", "i.source_file_key", 2)}
           ORDER BY i.job_id, i.source_file_key LIMIT $1`,
          limit, excludedJobs, excludedKeys,
        );

        if (deleted.length === limit) return deleted;

        const terminal = await db.all<LocalRetainedTerminalSourceFile>(
          `SELECT j.id AS job_id, s.key AS source_file_key, NULL AS retained_object_key
           FROM source_files s JOIN jobs j ON (j.workspace_id, j.id) = (s.workspace_id, s.job_id)
           WHERE s.deleted_at IS NULL AND (
             (s.retained = 0 AND (j.status = 'completed' OR (j.status = 'failed' AND j.updated_at <= $1)))
             OR (s.retained_key IS NOT NULL AND j.status IN ('completed', 'failed'))
           ) AND ${included("j.id", "s.key", 3)} ORDER BY j.updated_at, j.id LIMIT $2`,
          input.failedBefore, limit - deleted.length, excludedJobs, excludedKeys,
        );

        const packets = await db.all<LocalRetainedTerminalSourceFile>(
          `SELECT p.id AS job_id, s.key AS source_file_key, NULL AS retained_object_key FROM source_files s
           JOIN document_packets p ON (p.workspace_id, p.id) = (s.workspace_id, s.job_id)
           WHERE s.deleted_at IS NULL AND p.status IN ('processing_children', 'completed', 'failed')
             AND ((s.retained = 0 AND (p.status <> 'failed' OR p.updated_at <= $1)) OR s.retained_key IS NOT NULL)
             AND ${included("p.id", "s.key", 3)}
           ORDER BY p.updated_at LIMIT $2`,
          input.failedBefore, limit - deleted.length - terminal.length, excludedJobs, excludedKeys,
        );

        return [...deleted, ...terminal, ...packets];
      }),
    markSourceFileCleaned: (input: {
      jobId: string;
      sourceFileKey: string;
      cleanedAt: string;
      retainedObjectKey: string | null;
    }) =>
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
    claimSourceFileCleanup: (input: { jobId: string; sourceFileKey: string; cleanedAt: string }) =>
      transaction(async (db) => {
        // Retry and cleanup must serialize on the job before reading or updating its Source record.
        const job = await db.get<{ status: string }>("SELECT status FROM jobs WHERE id = $1 FOR NO KEY UPDATE", input.jobId);
        const packet = job ? null : await db.get<{ status: string }>("SELECT status FROM document_packets WHERE id = $1 FOR NO KEY UPDATE", input.jobId);

        const intent = await db.get<{ deferred: boolean; due: boolean }>(
          `SELECT (not_before IS NOT NULL OR publication_expires_at IS NOT NULL) AS deferred, ${SOURCE_CLEANUP_DUE} AS due
           FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2 FOR UPDATE`,
          input.jobId, input.sourceFileKey,
        );

        if (intent?.deferred) {
          if (!intent.due) return false;

          // Older writers may have committed the owner without consuming the publication.
          if (await db.get("SELECT 1 FROM source_files WHERE job_id = $1 AND key = $2", input.jobId, input.sourceFileKey)) {
            await db.run("DELETE FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2", input.jobId, input.sourceFileKey);

            return false;
          }

          await db.run(`UPDATE source_file_deletion_intents SET not_before = NULL, publication_expires_at = NULL
            WHERE job_id = $1 AND source_file_key = $2`, input.jobId, input.sourceFileKey);

          return true;
        }

        const activeJob = job && job.status !== "completed" && job.status !== "failed";
        const activePacket = packet && packet.status !== "processing_children" && packet.status !== "completed" && packet.status !== "failed";

        if (activeJob || activePacket) {
          return Boolean(intent && !await db.get("SELECT 1 FROM source_files WHERE job_id = $1 AND key = $2", input.jobId, input.sourceFileKey));
        }

        if (!job && !packet) return Boolean(intent);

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

        return claimed > 0 || Boolean(intent);
      }),
    releaseSourceFileCleanup: (input: { jobId: string; sourceFileKey: string; cleanedAt: string }) =>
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
