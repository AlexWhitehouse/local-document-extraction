import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { readLocalConfiguration } from "../localConfiguration";
import { testServiceConfigurationFile } from "./testServicesConfigPath";

export function readTestServiceConfiguration() {
  const file = testServiceConfigurationFile();

  if (!existsSync(file)) {
    throw new Error(`Missing test services configuration at ${file}. Start PostgreSQL and RustFS with bun run services or set BACKEND_TEST_SERVICES_CONFIG_FILE.`);
  }

  return readLocalConfiguration({ environment: parseEnv(readFileSync(file, "utf8")) });
}

export function requireTestServices() {
  const configuration = readTestServiceConfiguration();
  const { postgresUrl, objectStorage, auth, modelCredentialKey } = configuration;

  if (!postgresUrl || !objectStorage || !auth.secret || !modelCredentialKey) {
    throw new Error("Test services configuration requires PostgreSQL, RustFS, BETTER_AUTH_SECRET and MODEL_CREDENTIAL_KEY. Start them with bun run services.");
  }

  return { ...configuration, postgresUrl, objectStorage, auth: { ...auth, secret: auth.secret }, modelCredentialKey };
}

export function testObjectStorage() {
  const { objectStorage } = readTestServiceConfiguration();

  if (!objectStorage) throw new Error("Start RustFS with bun run services before running integration tests.");

  return objectStorage;
}
