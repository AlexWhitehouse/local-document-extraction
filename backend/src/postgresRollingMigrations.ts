import { readSourceStorageConfiguration } from "./localConfiguration";
import { firstRollingMigrationVersion, type RollingPostgresMigration } from "./postgresMigrationCompatibility";

export function postgresRollingMigrations(environment: NodeJS.ProcessEnv): readonly RollingPostgresMigration[] {
  return [{
    version: firstRollingMigrationVersion,
    kind: "expand",
    statements: ["ALTER TABLE installation_runtime ADD COLUMN oldest_supported_release text"],
  }, {
    version: 27,
    kind: "expand",
    get statements() {
      const { originalRetentionEnabled, workspaceOverridesEnabled } = readSourceStorageConfiguration(environment);

      // Only missing keys are seeded. Both interpolated values are validated booleans.
      return [`
        UPDATE installation_settings SET settings = jsonb_build_object(
          'SOURCE_ORIGINAL_RETENTION_ENABLED', '${originalRetentionEnabled}',
          'SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED', '${workspaceOverridesEnabled}'
        ) || settings WHERE id = 1
      `];
    },
  }, {
    version: 28,
    kind: "expand",
    statements: [`
      CREATE TABLE installation_retired_database_receipt (
        singleton boolean PRIMARY KEY CHECK (singleton),
        relocation_id uuid NOT NULL
      )
    `],
  }];
}
