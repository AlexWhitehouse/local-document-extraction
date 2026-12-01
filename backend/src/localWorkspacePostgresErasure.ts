import { erasePostgresWorkspaceMcpGrants, erasePostgresWorkspaceRows, type PostgresWorkspaceDeletionLease } from "./postgresConnection";
import { postgresWorkspaceControlTables } from "./postgresControlMigration";
import { postgresWorkspaceTelemetryTables } from "./localPostgresTelemetry";
import { postgresWorkspaceProductTables } from "./postgresWorkspaceProductMigration";

const controlTables = postgresWorkspaceControlTables.filter((table) =>
  table !== "workspace_deletion_intents" && table !== "source_object_manifest" && table !== "mcp_grants",
);

/** Call after access is revoked and all Source objects have been removed. The caller owns the deletion intent. */
export async function erasePostgresWorkspaceData(ownerUrl: URL, workspaceId: string, lease?: PostgresWorkspaceDeletionLease) {
  await erasePostgresWorkspaceMcpGrants(ownerUrl, workspaceId, lease);
  await erasePostgresWorkspaceRows(ownerUrl, workspaceId, [
    ...postgresWorkspaceTelemetryTables,
    ...postgresWorkspaceProductTables,
    ...controlTables,
    "evaluation_action_runs",
    "evaluation_actions",
    "document_deletion_jobs",
    "workspace_processing_slots",
    "processing_attempt_interruptions",
  ], lease);
}
