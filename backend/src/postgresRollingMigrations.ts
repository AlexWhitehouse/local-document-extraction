import { firstRollingMigrationVersion, type RollingPostgresMigration } from "./postgresMigrationCompatibility";

export const postgresRollingMigrations: readonly RollingPostgresMigration[] = [{
  version: firstRollingMigrationVersion,
  kind: "expand",
  statements: ["ALTER TABLE installation_runtime ADD COLUMN oldest_supported_release text"],
}, {
  version: 35,
  kind: "expand",
  statements: [
    `CREATE TABLE relocated_postgres_peers AS
      SELECT id AS machine_id, managed_postgres_peer AS peer, NULL::timestamptz AS revoked_at, true AS admitted
      FROM machines WHERE managed_postgres_peer IS NOT NULL`,
    "CREATE INDEX relocated_postgres_peers_machine_id ON relocated_postgres_peers (machine_id)",
  ],
}, {
  version: 36,
  kind: "expand",
  statements: [
    "ALTER TABLE workspace_deletion_intents ADD COLUMN database_rows_erased boolean NOT NULL DEFAULT false",
    "ALTER TABLE workspace_deletion_intents ADD COLUMN pending_vacuum_tables text[] NOT NULL DEFAULT '{}'",
  ],
}];
