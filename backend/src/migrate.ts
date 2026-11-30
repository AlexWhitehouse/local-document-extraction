import { machineConfigurationEnvironment, readLocalConfiguration, requireInstallationSecrets } from "./localConfiguration";
import { migratePostgresInstallation } from "./localPostgresMigrations";

const configuration = readLocalConfiguration();

requireInstallationSecrets(configuration);

const { postgresUrl } = configuration;

if (!postgresUrl) throw new Error("PostgreSQL must be configured before migrating the installation.");

await migratePostgresInstallation(postgresUrl, configuration.auth.secret, machineConfigurationEnvironment());

console.info("Installation database is up to date.");
