import { createLocalApplication } from "../localApplication";
import { createTestSourceStorage } from "./installationSourceFilesFixture";

export function createTestLocalApplication(options: NonNullable<Parameters<typeof createLocalApplication>[0]> = {}) {
  if (options.stateDirectory && !options.sourceFileStore) {
    options = { ...options, sourceFileStore: createTestSourceStorage(options.stateDirectory).files };
  }

  return createLocalApplication(options);
}
