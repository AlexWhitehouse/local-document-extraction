import { resolve } from "node:path";
import { isJsonObject, isString } from "../shared/json";
import { dataConfigurationValues } from "../backend/src/localConfigurationFile";
import { machineConfigurationEnvironment, readLocalConfiguration, requireInstallationSecrets } from "../backend/src/localConfiguration";
import { type PostgresDatabase } from "../backend/src/postgresConnection";
import { readInstallationArchive, writeInstallationArchive } from "./installationArchive";
import { parseInstallationArchiveJson, readArchiveText } from "./installationExport";
import type { SetupPrompt } from "./installerConfiguration";

const entryName = "installation-recovery.json";

export async function askArchivePassphrase(prompt: SetupPrompt, confirm = false) {
  const passphrase = await prompt.ask("Archive passphrase (hidden)", true);

  if (!passphrase) throw new Error("Enter an archive passphrase.");

  if (confirm && passphrase !== await prompt.ask("Repeat the passphrase (hidden)", true)) {
    throw new Error("The passphrases differ.");
  }

  return passphrase;
}

function readKitValues(raw: string) {
  const value = parseInstallationArchiveJson(raw);

  if (!isJsonObject(value) || value.version !== 1 || !isJsonObject(value.data) ||
      !isString(value.authSecret) || !isString(value.modelCredentialKey)) {
    throw new Error("Invalid installation recovery kit.");
  }

  const data: Record<string, string> = {};

  for (const [name, setting] of Object.entries(value.data)) {
    if (!isString(setting)) throw new Error("Invalid recovery kit connection settings.");

    data[name] = setting;
  }

  const settings = dataConfigurationValues(data);

  if (data.DOCUMENT_EXTRACTION_MACHINE_ADDRESS) settings.DOCUMENT_EXTRACTION_MACHINE_ADDRESS = data.DOCUMENT_EXTRACTION_MACHINE_ADDRESS;

  return {
    ...settings,
    BETTER_AUTH_SECRET: value.authSecret,
    MODEL_CREDENTIAL_KEY: value.modelCredentialKey,
  };
}

export async function readInstallationRecoveryKit(path: string, passphrase: string) {
  let settings: ReturnType<typeof readKitValues> | undefined;

  await readInstallationArchive(path, passphrase, async (name, content) => {
    if (name !== entryName) throw new Error("This archive is not an installation recovery kit.");

    settings = readKitValues(await readArchiveText(content));
  });

  if (!settings) throw new Error("The installation recovery kit is empty.");
  const configuration = readLocalConfiguration({ environment: settings });

  requireInstallationSecrets(configuration);

  if (!configuration.postgresUrl || !configuration.objectStorage) {
    throw new Error("The recovery kit is missing connection settings.");
  }

  return settings;
}

export async function writeInstallationRecoveryKit({
  db, prompt, defaultPath, environment = machineConfigurationEnvironment(), optional = false,
}: {
  db: PostgresDatabase;
  prompt: SetupPrompt;
  defaultPath: string;
  environment?: NodeJS.ProcessEnv;
  optional?: boolean;
}) {
  const command = optional ? "Recovery kit output path (Enter to skip)" : `Recovery kit output path (Enter for ${defaultPath})`;
  const answer = (await prompt.ask(command)).trim();

  if (optional && !answer) return;
  const path = resolve(answer || defaultPath);
  const passphrase = await askArchivePassphrase(prompt, true);
  const configuration = readLocalConfiguration({ environment });

  requireInstallationSecrets(configuration);

  if (!configuration.postgresUrl || !configuration.objectStorage) {
    throw new Error("PostgreSQL and object storage must be configured.");
  }

  const data = dataConfigurationValues({
    ...environment,
    DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: configuration.managedServices.length ? configuration.serviceStateDirectory : undefined,
  });

  if (configuration.managedServices.length && configuration.machineAddress) {
    data.DOCUMENT_EXTRACTION_MACHINE_ADDRESS = configuration.machineAddress;
  }

  const record = {
    version: 1,
    data,
    authSecret: configuration.auth.secret,
    modelCredentialKey: configuration.modelCredentialKey.toString("hex"),
  };

  await writeInstallationArchive(path, passphrase, [{ name: entryName, content: [Buffer.from(JSON.stringify(record))] }]);
  await db.run("INSERT INTO installation_security_log (action) VALUES ('recovery_kit_written')");
  prompt.say(`Recovery kit saved to ${path}. Store it and its passphrase securely.`);
}
