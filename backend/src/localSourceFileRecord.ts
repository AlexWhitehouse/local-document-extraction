import type { PostgresDatabase } from "./postgresConnection";

export type SubmittedSourceFile = {
  sourceFileKey: string;
  sourceMimeType: string;
  sourceName: string | null;
  sourceFilePageCount: number | null;
  sourceRetained?: boolean;
  retainedObjectKey?: string | null;
  submittedAt: string;
};

/**
 * A retained Source is still available while its remote copy exists or its local copy has not been
 * deleted. Interpolate into queries that alias `source_files` as `s`. Working-file reads omit the
 * retention flag on purpose, and the move compare-and-swap proves the expected key instead.
 */
export const RETAINED_SOURCE_AVAILABLE_SQL = "s.retained = 1 AND (s.retained_key IS NOT NULL OR s.deleted_at IS NULL)";

/** Called inside the transaction that accepts the owning Document or packet. */
export function insertPostgresSubmittedSourceFile(db: PostgresDatabase, ownerId: string, source: SubmittedSourceFile) {
  return db.run(
    `INSERT INTO source_files (key, job_id, mime_type, name, page_count, created_at, retained, retained_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    source.sourceFileKey, ownerId, source.sourceMimeType, source.sourceName, source.sourceFilePageCount,
    source.submittedAt, Number(Boolean(source.sourceRetained || source.retainedObjectKey)), source.retainedObjectKey ?? null,
  );
}

export function upsertPostgresSourceDeletionIntent(
  db: PostgresDatabase,
  { job_id, source_file_key, retained_object_key }: { job_id: string; source_file_key: string; retained_object_key: string | null },
) {
  return db.run(
    `INSERT INTO source_file_deletion_intents (job_id, source_file_key, retained_key) VALUES ($1, $2, $3)
     ON CONFLICT (workspace_id, job_id, source_file_key) DO UPDATE SET retained_key = excluded.retained_key`,
    job_id, source_file_key, retained_object_key,
  );
}
