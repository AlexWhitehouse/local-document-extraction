import { createLocalAuthRuntime } from "./localAuthRuntime";
import { localBrowserOrigin, readLocalConfiguration, requireInstallationSecrets } from "./localConfiguration";
import { retireGlobalModelConfiguration } from "./retireGlobalModelConfiguration";

const configuration = readLocalConfiguration();

requireInstallationSecrets(configuration);

const { stateDirectory } = configuration;

const runtime = await createLocalAuthRuntime({
  ...configuration.auth,
  // Migration does not bind a listener; ephemeral ports resolve at server startup.
  baseURL: configuration.auth.baseURL || localBrowserOrigin(configuration.host, configuration.port),
  email: configuration.email,
  stateDirectory,
});

runtime.close();

await retireGlobalModelConfiguration(stateDirectory);

console.info(`Local state is initialized at ${stateDirectory}`);
