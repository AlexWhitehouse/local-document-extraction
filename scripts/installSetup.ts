import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { machineConfigurationEnvironment } from "../backend/src/localConfiguration";
import { renderInstallerConfiguration } from "../backend/src/localConfigurationFile";
import {
  collectDataConfiguration,
  collectInstallerConfiguration,
  createSetupTerminal,
  generateInstallationSecrets,
  shouldPromptForConfiguration,
} from "./installerConfiguration";
import { collectSourceRetentionSetting } from "./sourceStorageSetup";

try {
  const [configFile, state, mode, provisioning] = process.argv.slice(2);

  if (!configFile || !state) throw new Error("The installer must supply setup paths.");

  const environment = machineConfigurationEnvironment();
  const secrets = generateInstallationSecrets(environment);
  const terminal = shouldPromptForConfiguration(mode) ? createSetupTerminal() : undefined;

  try {
    terminal?.say("\nFirst-time setup. Press Enter to use the defaults. Ctrl+C cancels without saving answers.");
    const data = await collectDataConfiguration({ state, environment, prompt: terminal });
    const answers = { ...data, ...secrets };

    if (environment.HOST !== undefined) Object.assign(answers, { HOST: environment.HOST });

    if (environment.PORT !== undefined) Object.assign(answers, { PORT: environment.PORT });

    if (provisioning === "provisioned") {
      for (const name of [
        "BETTER_AUTH_URL", "DOCUMENT_EXTRACTION_LISTEN_ADDRESS", "DOCUMENT_EXTRACTION_MACHINE_ADDRESS",
        "DOCUMENT_EXTRACTION_MACHINE_ID", "DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS", "DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS",
        "DOCUMENT_EXTRACTION_METRICS_HOST", "DOCUMENT_EXTRACTION_METRICS_PORT", "DOCUMENT_EXTRACTION_METRICS_TOKEN",
      ]) {
        const value = environment[name];

        if (value !== undefined) Object.assign(answers, { [name]: value });
      }
    }

    if (terminal) {
      Object.assign(answers, await collectInstallerConfiguration(terminal, `http://127.0.0.1:${environment.PORT || 8787}`));
      Object.assign(answers, await collectSourceRetentionSetting(terminal));
    }

    const example = provisioning === "provisioned"
      ? "# Machine configuration for a remote installation."
      : await readFile(join(import.meta.dir, "../.env.example"), "utf8");

    await writeFile(configFile, renderInstallerConfiguration(example, answers), { mode: 0o600, flag: "wx" });
  } finally {
    terminal?.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
