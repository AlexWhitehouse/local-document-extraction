import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  collectDataConfiguration,
  collectInstallerConfiguration,
  createSetupTerminal,
  generateInstallationSecrets,
  renderInstallerConfiguration,
  shouldPromptForConfiguration,
} from "./installerConfiguration";
import { collectSourceStorageSettings, probeS3SourceStorage } from "./sourceStorageSetup";

try {
  const [configFile, state, mode] = process.argv.slice(2);

  if (!configFile || !state) throw new Error("The installer must supply setup paths.");

  const secrets = generateInstallationSecrets(process.env);
  const terminal = shouldPromptForConfiguration(mode) ? createSetupTerminal() : undefined;

  try {
    terminal?.say("\nFirst-time setup. Press Enter to use the defaults. Ctrl+C cancels without saving answers.");
    const data = await collectDataConfiguration({ state, environment: process.env, prompt: terminal });
    const answers = { ...data, ...secrets };

    if (terminal) {
      Object.assign(answers, await collectInstallerConfiguration(terminal, `http://127.0.0.1:${process.env.PORT || 8787}`));
      Object.assign(answers, await collectSourceStorageSettings(terminal, {
        probe: probeS3SourceStorage,
        installationStorage: data,
      }));
    }

    const example = await readFile(join(import.meta.dir, "../.env.example"), "utf8");
    await writeFile(configFile, renderInstallerConfiguration(example, answers), { mode: 0o600, flag: "wx" });
  } finally {
    terminal?.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
