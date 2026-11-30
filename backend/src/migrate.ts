import { ensureLocalStateDirectories } from "./localRuntime";
import { machineConfigurationEnvironment, readLocalConfiguration, requireInstallationSecrets } from "./localConfiguration";
import { migratePostgresInstallation } from "./localPostgresMigrations";

const configuration = readLocalConfiguration();

requireInstallationSecrets(configuration);

const { postgresUrl, stateDirectory } = configuration;

if (!postgresUrl) throw new Error("PostgreSQL must be configured before migrating the installation.");

await ensureLocalStateDirectories(stateDirectory);

await migratePostgresInstallation(postgresUrl, configuration.auth.secret, machineConfigurationEnvironment());

console.info(`Local state is initialized at ${stateDirectory}`);
