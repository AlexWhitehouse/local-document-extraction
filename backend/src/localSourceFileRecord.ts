import type { Database } from "bun:sqlite";

export type SubmittedSourceFile = {
  sourceFileKey: string;
  sourceMimeType: string;
  sourceName: string | null;
  sourceFilePageCount: number | null;
  sourceRetained?: boolean;
  retainedObjectKey?: string | null;
  submittedAt: string;
};

/** Called inside the transaction that accepts the owning Document or packet. */
export function insertSubmittedSourceFile(database: Database, ownerId: string, source: SubmittedSourceFile): void {
  database.query(
    `INSERT INTO source_files (key, job_id, mime_type, name, page_count, created_at, deleted_at, retained, retained_key)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    source.sourceFileKey,
    ownerId,
    source.sourceMimeType,
    source.sourceName,
    source.sourceFilePageCount,
    source.submittedAt,
    Number(Boolean(source.sourceRetained || source.retainedObjectKey)),
    source.retainedObjectKey ?? null,
  );
}
