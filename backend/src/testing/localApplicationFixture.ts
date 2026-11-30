import { createLocalApplication } from "../localApplication";
import { createLocalSourceFileStore } from "./localSourceFileStore";

export function createTestLocalApplication(options: NonNullable<Parameters<typeof createLocalApplication>[0]> = {}) {
  if (options.stateDirectory && !options.sourceFileStore) {
    options = { ...options, sourceFileStore: createLocalSourceFileStore({ stateDirectory: options.stateDirectory }) };
  }

  return createLocalApplication(options);
}
