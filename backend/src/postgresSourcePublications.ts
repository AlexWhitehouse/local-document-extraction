import type { Pool } from "pg";
import { withWorkspaceCleanupTransaction, withWorkspaceTransaction } from "./postgresConnection";
import { SourceObjectExistsError, SourceObjectPutRejectedError } from "./s3SourceObjectStore";

/**
 * A reservation older than this cannot belong to a PUT that is still publishing: the write deadline is
 * 60 seconds and a stopped process closes its connection. Erasure settles such reservations, and its
 * prefix sweep then removes whatever the abandoned PUT wrote.
 */
export const ABANDONED_SOURCE_PUBLICATION_SECONDS = 15 * 60;

/** Commit the reservation before starting I/O, even when the caller has a product transaction. */
export async function protectInstallationSourcePublication(
  pool: Pool, workspaceId: string, objectKey: string, put: () => Promise<void>,
) {
  const id = crypto.randomUUID();
  await withWorkspaceTransaction(pool, workspaceId, async (client) => {
    await client.query("INSERT INTO source_object_publications (id, object_key) VALUES ($1, $2)", [id, objectKey]);
  });

  const acknowledge = () => withWorkspaceCleanupTransaction(pool, workspaceId, async (client) => {
    await client.query("DELETE FROM source_object_publications WHERE id = $1", [id]);
  });

  try {
    await put();
  } catch (error) {
    // A lost reply or a timeout cannot establish whether S3 may still publish the object.
    if (error instanceof SourceObjectExistsError || error instanceof SourceObjectPutRejectedError) await acknowledge();
    throw error;
  }

  await acknowledge();
}
