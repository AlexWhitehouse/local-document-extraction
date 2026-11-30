import { postgresJoinMigration } from "./postgresJoinMigration";
import { postgresServiceCaRotationMigration } from "./postgresServiceCaRotationMigration";
import { postgresScheduledExportMigration } from "./postgresScheduledExportMigration";
import { postgresEventsMigration } from "./postgresEventsMigration";
import { installationRelease } from "./localConfiguration";
import { postgresDataOperationsMigration, postgresMachineRegistrationMigration, postgresMachineNetworkMigration, postgresProcessingInterruptionsMigration, postgresRelocationPreflightMigration, postgresRetiredInstallationMigration, postgresRuntimeMigration, postgresScheduledItemFenceMigration, postgresScheduledItemsMigration, postgresWorkspaceErasureMigration } from "./postgresRuntimeMigration";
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
    postgresDataOperationsMigration,
    postgresRetiredInstallationMigration,
    postgresRelocationPreflightMigration,
    postgresScheduledItemFenceMigration,
    postgresWorkspaceErasureMigration,
    postgresMachineNetworkMigration,
    postgresProcessingInterruptionsMigration,
    postgresServiceCaRotationMigration,
    postgresMachineRegistrationMigration,
    postgresScheduledExportMigration,
  ], installationRelease(environment));
}
