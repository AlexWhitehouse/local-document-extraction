import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { createSetupTerminal, renderInstallerConfiguration, setupQuestions, type SetupPrompt } from "./installerConfiguration";
import { parseInstallation, writePrivateFile } from "./manageInstallation";

export async function collectSourceRetentionSetting(prompt: SetupPrompt, current = false) {
  return {
    SOURCE_ORIGINAL_RETENTION_ENABLED: String(await setupQuestions(prompt).yesNo("Keep original documents?", current)),
  };
}

/** Reads values written by the installer's dotenv serializer (quoted or bare, with escaped dollars). */
export function parseConfigurationValues(contents: string) {
  const values: Record<string, string> = {};

  for (const line of contents.split("\n")) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);

    if (!match) continue;
    let value = match[2]!;
    const quote = value[0];

    if (quote && ["'", "`", '"'].includes(quote) && value.endsWith(quote) && value.length >= 2)
      value = value.slice(1, -1);
    values[match[1]!] = value.replace(/\\\$/g, "$");
  }

  return values;
}

export async function configureSourceStorage(configFile: string, prompt: SetupPrompt) {
  const contents = await readFile(configFile, "utf8");
  const current = parseConfigurationValues(contents).SOURCE_ORIGINAL_RETENTION_ENABLED === "true";
  const settings = await collectSourceRetentionSetting(prompt, current);
  await writePrivateFile(configFile, renderInstallerConfiguration(contents, settings));
  prompt.say("Original document retention saved. Start the application to apply it: document-extraction start");
}

if (import.meta.main) {
  try {
    const [rootArgument] = process.argv.slice(2);

    if (!rootArgument) throw new Error("Use: document-extraction storage configure");
    const installation = parseInstallation(await readFile(join(resolve(rootArgument), "installation.json"), "utf8"));
    const terminal = createSetupTerminal();

    try {
      await configureSourceStorage(installation.configFile, terminal);
    } finally {
      terminal.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
