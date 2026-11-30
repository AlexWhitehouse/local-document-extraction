import { firstRollingMigrationVersion, type RollingPostgresMigration } from "./postgresMigrationCompatibility";

export const postgresRollingMigrations: readonly RollingPostgresMigration[] = [{
  version: firstRollingMigrationVersion,
  kind: "expand",
  statements: ["ALTER TABLE installation_runtime ADD COLUMN oldest_supported_release text"],
}, {
  version: 30,
  kind: "expand",
  statements: [
    "ALTER TABLE mcp_operations ADD COLUMN claimed_by uuid",
    "ALTER TABLE mcp_operations ADD COLUMN lease_expires_at timestamptz",
    "CREATE INDEX mcp_operations_executing ON mcp_operations (lease_expires_at) WHERE status = 'executing'",
  ],
  replaceOperation: {
    signature: "recover_interrupted_mcp_operations(text)",
    returns: "void",
    sql: `
      WITH abandoned AS (
        SELECT workspace_id, id FROM mcp_operations o WHERE status = 'executing'
          AND (lease_expires_at <= clock_timestamp()
            OR (claimed_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM machines WHERE id = o.claimed_by))
            OR (claimed_by IS NULL AND expires_at <= to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
        ORDER BY lease_expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
      )
      UPDATE mcp_operations o SET status = 'failed', result_json = $1, claimed_by = NULL, lease_expires_at = NULL
      FROM abandoned a WHERE (o.workspace_id, o.id) = (a.workspace_id, a.id)`,
  },
}];
