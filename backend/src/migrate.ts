import { machineConfigurationEnvironment, readLocalConfiguration, requireInstallationSecrets } from "./localConfiguration";
import { migratePostgresInstallation } from "./localPostgresMigrations";
import { readInstallationRestoreState } from "./installationRestoreState";

const configuration = readLocalConfiguration();

requireInstallationSecrets(configuration);

const { postgresUrl } = configuration;

if (!postgresUrl) throw new Error("PostgreSQL must be configured before migrating the installation.");

const [restoreArchive] = process.argv.slice(2);

const restore = await readInstallationRestoreState(configuration.stateDirectory);

if (restore?.phase === "pending" && restore.archive !== restoreArchive) {
  throw new Error("Installation restore is incomplete. Rerun the installer with the same --restore archive and directories.");
}

await migratePostgresInstallation(postgresUrl, configuration.auth.secret, machineConfigurationEnvironment(), { restoreArchive });

console.info("Installation database is up to date.");
