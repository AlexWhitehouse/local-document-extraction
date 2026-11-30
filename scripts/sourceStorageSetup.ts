import { machineConfigurationEnvironment } from "../backend/src/localConfiguration";
import { readInstallationConfiguration, setInstallationSettings } from "../backend/src/localInstallationSettings";
import { createSetupTerminal, setupQuestions, type SetupPrompt } from "./installerConfiguration";

export async function collectSourceRetentionSetting(prompt: SetupPrompt, current = false) {
  return {
    SOURCE_ORIGINAL_RETENTION_ENABLED: String(await setupQuestions(prompt).yesNo("Keep original documents?", current)),
  };
}

export async function configureSourceStorage(prompt: SetupPrompt, environment = machineConfigurationEnvironment()) {
  const { sourceStorage } = await readInstallationConfiguration(environment);
  const { SOURCE_ORIGINAL_RETENTION_ENABLED } = await collectSourceRetentionSetting(prompt, sourceStorage.originalRetentionEnabled);
  const overrides = await setupQuestions(prompt).yesNo("Allow Workspace buckets?", sourceStorage.workspaceOverridesEnabled);

  await setInstallationSettings([
    `SOURCE_ORIGINAL_RETENTION_ENABLED=${SOURCE_ORIGINAL_RETENTION_ENABLED}`,
    `SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED=${overrides}`,
  ], environment);
  prompt.say("Original document storage settings saved for this installation.");
}

if (import.meta.main) {
  try {
    const terminal = createSetupTerminal();

    try {
      await configureSourceStorage(terminal);
    } finally {
      terminal.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
