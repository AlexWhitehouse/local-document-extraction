import { erasePostgresWorkspaceMcpGrants, erasePostgresWorkspaceRows, type PostgresWorkspaceDeletionLease } from "./postgresWorkspaceErasure";
import { installationPostgresMigrations } from "./localPostgresMigrations";

const tables = installationPostgresMigrations({}).flatMap(({ workspaceTables }) => {
  return workspaceTables?.flatMap(({ table, erase }) => erase === "rows" ? [table] : []) ?? [];
});

/** Call after access is revoked and all Source objects have been removed. The caller owns the deletion intent. */
export async function erasePostgresWorkspaceData(ownerUrl: URL, workspaceId: string, lease?: PostgresWorkspaceDeletionLease) {
  await erasePostgresWorkspaceMcpGrants(ownerUrl, workspaceId, lease);
  await erasePostgresWorkspaceRows(ownerUrl, workspaceId, tables, lease);
}
