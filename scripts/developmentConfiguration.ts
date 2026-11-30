import { join, resolve } from "node:path";
import { readLocalConfiguration } from "../backend/src/localConfiguration";

export function developmentServicePaths() {
  const repository = resolve(import.meta.dir, "..");

  const { stateDirectory: state } = readLocalConfiguration({
    repositoryRoot: repository,
    environment: { DOCUMENT_EXTRACTION_STATE_DIR: process.env.DOCUMENT_EXTRACTION_STATE_DIR },
  });

  const directory = join(state, "services");

  return {
    repository,
    state,
    directory,
    configFile: join(directory, "config.env"),
  };
}

if (import.meta.main) console.log(developmentServicePaths().configFile);
