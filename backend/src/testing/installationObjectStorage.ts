import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { readLocalConfiguration } from "../localConfiguration";
import { developmentServicePaths } from "../../../scripts/developmentConfiguration";

export function testServiceConfigurationFile() {
  return process.env.BACKEND_TEST_SERVICES_CONFIG_FILE ?? developmentServicePaths().configFile;
}

export function readTestServiceConfiguration() {
  return readLocalConfiguration({ environment: parseEnv(readFileSync(testServiceConfigurationFile(), "utf8")) });
}

export function testObjectStorage() {
  const { objectStorage } = readTestServiceConfiguration();

  if (!objectStorage) throw new Error("Start RustFS with bun run services before running integration tests.");

  return objectStorage;
}
