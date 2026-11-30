import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { readLocalConfiguration } from "../localConfiguration";
import { developmentServicePaths } from "../../../scripts/developmentConfiguration";

export function testServiceConfigurationFile() {
  return process.env.BACKEND_TEST_SERVICES_CONFIG_FILE ?? developmentServicePaths().configFile;
}

export function testObjectStorage() {
  const path = testServiceConfigurationFile();
  const { objectStorage } = readLocalConfiguration({ environment: parseEnv(readFileSync(path, "utf8")) });

  if (!objectStorage) throw new Error("Start RustFS with bun run services before running integration tests.");

  return objectStorage;
}
