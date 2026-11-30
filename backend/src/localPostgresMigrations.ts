import type { InstallationReleaseTarget } from "./installationRelease";
import type { RollingPostgresMigration } from "./postgresMigrationCompatibility";
import { postgresJoinMigration } from "./postgresJoinMigration";
import { postgresServiceCaRotationMigration } from "./postgresServiceCaRotationMigration";
import { postgresScheduledExportMigration } from "./postgresScheduledExportMigration";
import { postgresEventsMigration } from "./postgresEventsMigration";
import { installationReleaseTarget } from "./localConfiguration";
import { postgresDataOperationsMigration, postgresMachineRegistrationMigration, postgresMachineNetworkMigration, postgresProcessingInterruptionsMigration, postgresRelocationPreflightMigration, postgresRetiredInstallationMigration, postgresRuntimeMigration, postgresScheduledItemFenceMigration, postgresScheduledItemsMigration, postgresWorkspaceErasureMigration } from "./postgresRuntimeMigration";
import { postgresControlMigration, postgresInvitationEmailQuotaMigration, postgresWorkspaceControlIsolationMigration } from "./postgresControlMigration";
import { installationPublicUrlMigration, installationSettingsMigration } from "./localInstallationSettings";
import { postgresTelemetryMigration } from "./localPostgresTelemetry";
import { postgresReleaseCompatibilityMigration } from "./postgresReleaseCompatibilityMigration";
import { runPostgresMigrations } from "./postgresConnection";
import { postgresCostGenerationMigration, postgresSourceLifecycleMigration, postgresWorkspaceProductMigration } from "./postgresWorkspaceProductMigration";

export function migratePostgresInstallation(
  url: URL,
  installationSecret: string,
  environment: NodeJS.ProcessEnv,
  { target = installationReleaseTarget(environment), extraMigrations = [] }: {
    target?: InstallationReleaseTarget;
    extraMigrations?: readonly RollingPostgresMigration[];
  } = {},
) {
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
    postgresReleaseCompatibilityMigration,
    ...extraMigrations,
  ], target);
}
