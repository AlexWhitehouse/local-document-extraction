import type { InstallationReleaseTarget } from "./installationRelease";
import type { RollingPostgresMigration } from "./postgresMigrationCompatibility";
import { postgresJoinMigration } from "./postgresJoinMigration";
import { postgresServiceCaRotationMigration } from "./postgresServiceCaRotationMigration";
import { postgresScheduledExportMigration } from "./postgresScheduledExportMigration";
import { postgresEventsMigration } from "./postgresEventsMigration";
import { installationReleaseTarget } from "./localConfiguration";
import { postgresDataOperationsMigration, postgresMachineRegistrationMigration, postgresMachineNetworkMigration, postgresProcessingInterruptionsMigration, postgresRelocationPreflightMigration, postgresRetiredInstallationMigration, postgresRuntimeMigration, postgresScheduledItemFenceMigration, postgresScheduledItemsMigration, postgresWorkspaceErasureMigration } from "./postgresRuntimeMigration";
import { postgresControlMigration, postgresInvitationEmailQuotaMigration, postgresWorkspaceControlIsolationMigration } from "./postgresControlMigration";
import { installationPublicUrlMigration, installationSettingsMigration, migrateInstallationProviderSettings } from "./localInstallationSettings";
import { postgresTelemetryMigration } from "./localPostgresTelemetry";
import { postgresRollingMigrations } from "./postgresRollingMigrations";
import type { PostgresDatabase } from "./postgresConnection";
import { restrictPostgresInstallationSettings, runPostgresMigrations, type PostgresMigration } from "./postgresMigrationRunner";
import { postgresCostGenerationMigration, postgresSourceLifecycleMigration, postgresWorkspaceProductMigration } from "./postgresWorkspaceProductMigration";

export function migratePostgresInstallation(
  url: URL,
  installationSecret: string,
  environment: NodeJS.ProcessEnv,
  { target = installationReleaseTarget(environment), extraMigrations = [], afterMigrate, restoreArchive }: {
    target?: InstallationReleaseTarget;
    extraMigrations?: readonly RollingPostgresMigration[];
    afterMigrate?: (db: PostgresDatabase) => Promise<void>;
    restoreArchive?: string;
  } = {},
) {
  return runPostgresMigrations(url, installationSecret, [
    ...installationPostgresMigrations(environment),
    ...extraMigrations,
  ], target, async (db, fresh) => {
    await migrateInstallationProviderSettings(db, environment, fresh);
    await restrictPostgresInstallationSettings(db, url, installationSecret);

    await afterMigrate?.(db);
  }, restoreArchive);
}

export function installationPostgresMigrations(environment: NodeJS.ProcessEnv): readonly (PostgresMigration | RollingPostgresMigration)[] {
  return [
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
    ...postgresRollingMigrations(environment),
  ];
}
