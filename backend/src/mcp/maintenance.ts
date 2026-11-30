import type { PostgresDatabase } from "../postgresConnection";
import type { McpAuthorization } from "./authorization";
import type { McpUploadStore } from "./uploads";

/** Removes up to 200 dynamically registered clients older than a day that nothing references.
 * A client with any grant row (even revoked), token or consent is kept. The cutoff applies to the provider timestamp. */
export async function pruneUnusedMcpClients(database: PostgresDatabase, now = Date.now()): Promise<void> {
  await database.run(`DELETE FROM "oauthClient" WHERE id IN (SELECT c.id FROM "oauthClient" c
    WHERE c."createdAt" < $1
      AND NOT EXISTS (SELECT 1 FROM mcp_grants g WHERE g.client_id = c."clientId")
      AND NOT EXISTS (SELECT 1 FROM "oauthAccessToken" t WHERE t."clientId" = c."clientId")
      AND NOT EXISTS (SELECT 1 FROM "oauthRefreshToken" t WHERE t."clientId" = c."clientId")
      AND NOT EXISTS (SELECT 1 FROM "oauthConsent" t WHERE t."clientId" = c."clientId")
    ORDER BY c."createdAt" LIMIT 200)`, new Date(now - 86400_000).toISOString());
}

/** One bounded sweep for the runtime scheduler. */
export function createMcpMaintenance(authorization: McpAuthorization, uploads: McpUploadStore) {
  let running: Promise<void> | null = null;

  return async () => {
    if (running) return running;

    running = (async () => {
      const { database, grants } = authorization;
      const now = new Date().toISOString();

      for (const grant of await database.all<{ id: string; user_id: string }>("SELECT id,user_id FROM mcp_grants WHERE revoked_at IS NULL AND expires_at <= $1 LIMIT 100", now)) await grants.revoke(grant.id, grant.user_id);
      await uploads.sweep();
      const cutoff = new Date(Date.now() - 90 * 86400_000).toISOString();
      await database.transaction(async (database) => {
        await database.run("DELETE FROM mcp_security_activity WHERE created_at < $1", cutoff);
        await database.run("DELETE FROM mcp_operations WHERE created_at < $1 OR grant_id NOT IN (SELECT id FROM mcp_grants)", cutoff);
        await database.run("DELETE FROM mcp_grants WHERE expires_at < $1", cutoff);
        // Expired provider tokens cannot authorize access.
        await database.run("DELETE FROM \"oauthAccessToken\" WHERE \"expiresAt\" < $1", now);
        await database.run("DELETE FROM \"oauthRefreshToken\" WHERE \"expiresAt\" < $1", now);
        await pruneUnusedMcpClients(database);
      });
    })();

    try { await running; } finally { running = null; }
  };
}
