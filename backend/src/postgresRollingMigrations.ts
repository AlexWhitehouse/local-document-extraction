import { firstRollingMigrationVersion, type RollingPostgresMigration } from "./postgresMigrationCompatibility";

export const postgresRollingMigrations: readonly RollingPostgresMigration[] = [{
  version: firstRollingMigrationVersion,
  kind: "expand",
  statements: ["ALTER TABLE installation_runtime ADD COLUMN oldest_supported_release text"],
}];
