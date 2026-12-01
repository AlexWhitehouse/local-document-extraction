import { runUnclaimedScheduledItem } from "../scheduledTaskItem";
import type { PostgresDatabase } from "../postgresConnection";
import type { McpAuthorization } from "./authorization";
import type { McpUploadStore } from "./uploads";

/** Removes up to 200 dynamically registered clients older than a day that nothing references.
 * A client with any grant row (even revoked), token or consent is kept. The cutoff applies to the provider timestamp. */
export async function pruneUnusedMcpClients(database: PostgresDatabase, now = Date.now()): Promise<void> {
  await database.run("SELECT prune_unused_mcp_clients($1)", new Date(now - 86400_000));
}

/** One bounded sweep for the runtime scheduler. */
export function createMcpMaintenance(authorization: McpAuthorization, uploads: McpUploadStore, recoverInterrupted: () => Promise<void>) {
  let running: Promise<void> | null = null;

  return async (runItem = runUnclaimedScheduledItem, signal?: AbortSignal) => {
    if (running) return running;

    running = (async () => {
      const { database, grants } = authorization;
      const now = new Date().toISOString();

      for (const grant of await database.all<{ id: string; user_id: string }>("SELECT * FROM list_expired_mcp_grants($1)", now)) {
        await runItem(`grant/${grant.id}`, async () => { await grants.revoke(grant.id, grant.user_id); });
      }

      signal?.throwIfAborted();
      await recoverInterrupted();
      signal?.throwIfAborted();
      await uploads.sweep(runItem);
      signal?.throwIfAborted();
      const cutoff = new Date(Date.now() - 90 * 86400_000).toISOString();
      await database.transaction(async (database) => {
        await database.run("SELECT prune_mcp_control_history($1)", cutoff);

        // Expired provider tokens cannot authorize access.
        for (const table of ['"oauthAccessToken"', '"oauthRefreshToken"']) {
          signal?.throwIfAborted();
          await database.run(
            `WITH expired AS (SELECT ctid FROM ${table} WHERE "expiresAt" < $1 LIMIT 1000 FOR UPDATE SKIP LOCKED)
             DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM expired)`, now,
          );
        }

        signal?.throwIfAborted();
        await pruneUnusedMcpClients(database);
      });
    })();

    try { await running; } finally { running = null; }
  };
}
