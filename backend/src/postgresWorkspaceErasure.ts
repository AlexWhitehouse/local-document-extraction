import {
  postgresIdentifier, vacuumPostgresWorkspaceTables, withPostgresMaintenanceDatabase, withPostgresMaintenanceTransaction,
  workerIdleTransactionTimeoutMillis, postgresDatabase, type PostgresDatabase,
} from "./postgresConnection";

/** Maintenance enumerates scopes, then each store works through the restricted app pool. */
export function listPostgresSourceCleanupWorkspaces(ownerUrl: URL) {
  return withPostgresMaintenanceDatabase(ownerUrl, {}, async (db) => {
    const rows = await db.all<{ workspace_id: string }>(
      `SELECT workspace_id FROM source_file_deletion_intents
       UNION SELECT workspace_id FROM source_files WHERE deleted_at IS NULL AND (retained = 0 OR retained_key IS NOT NULL)
       ORDER BY workspace_id`,
    );

    return rows.map((row) => row.workspace_id);
  });
}

/** Only maintenance can discover Evaluation cleanup work across Workspaces. */
export function listEvaluationCleanupWorkspaces(ownerUrl: URL): Promise<string[]> {
  return withPostgresMaintenanceDatabase(ownerUrl, {}, async (db) => {
    const rows = await db.all<{ workspace_id: string }>(
      "SELECT DISTINCT workspace_id FROM evaluation_document_deletion_intents ORDER BY workspace_id",
    );

    return rows.map((row) => row.workspace_id);
  });
}

export type PostgresWorkspaceDeletionLease = { claimToken: string; signal?: AbortSignal };

export type PostgresWorkspaceCleanupPhase = "prepare" | "retained_objects" | "working_objects" | "database";

/** Call inside the transaction that will use the deletion lease. */
export async function lockPostgresWorkspaceDeletionLease(
  db: PostgresDatabase, workspaceId: string, lease: PostgresWorkspaceDeletionLease, { erasesSources = false } = {},
) {
  lease.signal?.throwIfAborted();
  // Let PostgreSQL release the guard even if the worker dies during a blocked
  // query. Bound the server statement below the client query timeout as well.
  await db.run("SET LOCAL client_connection_check_interval = '100ms'; SET LOCAL statement_timeout = '5s'");

  // Fenced Workspace erasure still holds this row while it deletes each Source.
  if (erasesSources) await db.run("SET LOCAL idle_in_transaction_session_timeout = '75s'");

  const locked = await db.get<{ cleanup_phase: PostgresWorkspaceCleanupPhase }>(
    `WITH locked AS MATERIALIZED (
      SELECT cleanup_phase, lease_expires_at FROM workspace_deletion_intents
      WHERE workspace_id = $1 AND claim_token = $2 FOR UPDATE
    )
    SELECT cleanup_phase FROM locked WHERE lease_expires_at > clock_timestamp()`,
    workspaceId, lease.claimToken,
  );

  if (!locked) throw new Error("Workspace deletion lease expired or was transferred");
  lease.signal?.throwIfAborted();

  return locked.cleanup_phase;
}

/** Removes a deleted Workspace's MCP grants and their OAuth provider references atomically. */
export async function erasePostgresWorkspaceMcpGrants(ownerUrl: URL, workspaceId: string, lease?: PostgresWorkspaceDeletionLease) {
  const idleTransactionTimeoutMillis = lease ? workerIdleTransactionTimeoutMillis : undefined;

  await withPostgresMaintenanceTransaction(ownerUrl, { idleTransactionTimeoutMillis }, async (client) => {
    if (lease) await lockPostgresWorkspaceDeletionLease(postgresDatabase(client), workspaceId, lease);

    // Delete the provider's grant references before deleting the IDs they use.
    for (const table of ['"oauthRefreshToken"', '"oauthAccessToken"', '"oauthConsent"']) {
      await client.query(`DELETE FROM ${table}
        WHERE "referenceId" IN (SELECT id FROM mcp_grants WHERE workspace_id = $1)
      `, [workspaceId]);
    }

    await client.query("DELETE FROM mcp_grants WHERE workspace_id = $1", [workspaceId]);
  });
}

/** Tables are supplied in dependent-first order by the migrations that own them. */
export async function erasePostgresWorkspaceRows(ownerUrl: URL, workspaceId: string, tables: readonly string[], lease?: PostgresWorkspaceDeletionLease) {
  const idleTransactionTimeoutMillis = lease ? workerIdleTransactionTimeoutMillis : undefined;
  const batchSize = 1000;

  await withPostgresMaintenanceDatabase(ownerUrl, { idleTransactionTimeoutMillis }, async (db) => {
    function withLease<T>(work: (db: PostgresDatabase) => Promise<T>) {
      if (!lease) return work(db);

      return db.transaction(async (tx) => {
        await lockPostgresWorkspaceDeletionLease(tx, workspaceId, lease);
        // The progress pool can reconnect while the separate VACUUM session runs.
        await tx.run("SET LOCAL synchronous_commit = on");

        return work(tx);
      });
    }

    if (!lease) await db.run("SET synchronous_commit = on");

    const progress = lease ? await withLease(async (tx) => {
      const state = await tx.get<{ database_rows_erased: boolean; pending_vacuum_tables: string[] }>(
        "SELECT database_rows_erased, pending_vacuum_tables FROM workspace_deletion_intents WHERE workspace_id = $1", workspaceId,
      );

      if (!state) throw new Error("Workspace deletion progress is missing");

      return state;
    }) : null;

    const affected = new Set(progress?.pending_vacuum_tables);

    if (!progress?.database_rows_erased) {
      for (const table of tables) {
        const name = postgresIdentifier(table);
        let deleted: number;

        do {
          deleted = await withLease(async (tx) => {
            const rows = await tx.run(`
              WITH batch AS (SELECT ctid FROM ${name} WHERE workspace_id = $1 LIMIT $2 FOR UPDATE)
              DELETE FROM ${name} WHERE ctid IN (SELECT ctid FROM batch)
            `, workspaceId, batchSize);

            if (lease && rows > 0 && !affected.has(table)) {
              await tx.run(`UPDATE workspace_deletion_intents SET pending_vacuum_tables = array_append(pending_vacuum_tables, $2)
                WHERE workspace_id = $1`, workspaceId, table);
            }

            return rows;
          });

          if (deleted > 0) affected.add(table);
        } while (deleted === batchSize);
      }

      if (lease) {
        await withLease((tx) => tx.run(
          "UPDATE workspace_deletion_intents SET database_rows_erased = true WHERE workspace_id = $1", workspaceId,
        ));
      }
    }

    await vacuumPostgresWorkspaceTables(ownerUrl, affected, lease?.signal, lease ? (table) => withLease((tx) => tx.run(
      `UPDATE workspace_deletion_intents SET pending_vacuum_tables = array_remove(pending_vacuum_tables, $2)
        WHERE workspace_id = $1`, workspaceId, table,
    )) : undefined);
  });
}
