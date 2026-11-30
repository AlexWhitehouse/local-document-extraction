import { postgresJoinMigration } from "./postgresJoinMigration";
import { postgresServiceCaRotationMigration } from "./postgresServiceCaRotationMigration";
import { postgresEventsMigration } from "./postgresEventsMigration";
import { installationRelease } from "./localConfiguration";
import { postgresProcessingInterruptionsMigration, postgresRuntimeMigration, postgresScheduledItemFenceMigration, postgresScheduledItemsMigration, postgresWorkspaceErasureMigration } from "./postgresRuntimeMigration";
import { postgresControlMigration, postgresInvitationEmailQuotaMigration, postgresWorkspaceControlIsolationMigration } from "./postgresControlMigration";
import { installationPublicUrlMigration, installationSettingsMigration } from "./localInstallationSettings";
import { postgresTelemetryMigration } from "./localPostgresTelemetry";
import { runPostgresMigrations } from "./postgresConnection";
import { postgresCostGenerationMigration, postgresSourceLifecycleMigration, postgresWorkspaceProductMigration } from "./postgresWorkspaceProductMigration";

export function migratePostgresInstallation(url: URL, installationSecret: string, environment: NodeJS.ProcessEnv) {
  return runPostgresMigrations(url, installationSecret, [
    installationSettingsMigration(environment),
    postgresTelemetryMigration,
    postgresWorkspaceProductMigration,
    postgresControlMigration,
    postgresSourceLifecycleMigration,
    postgresCostGenerationMigration,
    postgresWorkspaceControlIsolationMigration,
    postgresInvitationEmailQuotaMigration,
    postgresRuntimeMigration,
    postgresScheduledItemsMigration,
    postgresEventsMigration,
    postgresJoinMigration,
    installationPublicUrlMigration(environment),
    postgresScheduledItemFenceMigration,
    postgresWorkspaceErasureMigration,
    postgresProcessingInterruptionsMigration,
    postgresServiceCaRotationMigration,
  ], installationRelease(environment));
}
