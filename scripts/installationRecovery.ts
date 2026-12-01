import { createHash, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isJsonObject, isString, type JsonValue } from "../shared/json";
import { dataConfigurationValues, writePrivateFile } from "../backend/src/localConfigurationFile";
import { machineConfigurationEnvironment, readLocalConfiguration, requireInstallationSecrets } from "../backend/src/localConfiguration";
import { ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { servicesCaFile } from "../backend/src/managedServiceTrustPath";
import { type PostgresDatabase } from "../backend/src/postgresConnection";
import { readInstallationArchive, writeInstallationArchive } from "./installationArchive";
import { parseInstallationArchiveJson, readArchiveText } from "./installationExport";
import type { SetupPrompt } from "./installerConfiguration";

const entryName = "installation-recovery.json";

type PublicCa = { pem: string; sha256: string };

const caNames = ["postgres", "objects"] as const;

type RecoveryKit = { settings: Record<string, string>; anchors: Partial<Record<typeof caNames[number], PublicCa>> };

function publicCa(pem: string): PublicCa {
  const certificates = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);

  if (!certificates || pem.includes("PRIVATE KEY") ||
      pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, "").trim()) {
    throw new Error("Recovery kit CA bundles must contain only public certificates.");
  }

  for (const certificate of certificates) new X509Certificate(certificate);

  return { pem, sha256: createHash("sha256").update(pem).digest("hex") };
}

function parsePublicCa(entry: JsonValue | undefined) {
  if (entry === undefined) return undefined;

  if (!isJsonObject(entry) || !isString(entry.pem) || !isString(entry.sha256)) {
    throw new Error("Invalid recovery kit CA bundle.");
  }

  const ca = publicCa(entry.pem);

  if (ca.sha256 !== entry.sha256) throw new Error("Recovery kit CA fingerprint does not match its contents.");

  return ca;
}

export async function askArchivePassphrase(prompt: SetupPrompt, confirm = false) {
  const passphrase = await prompt.ask("Archive passphrase (hidden)", true);

  if (!passphrase) throw new Error("Enter an archive passphrase.");

  if (confirm && passphrase !== await prompt.ask("Repeat the passphrase (hidden)", true)) {
    throw new Error("The passphrases differ.");
  }

  return passphrase;
}

function readKitValues(raw: string): RecoveryKit {
  const value = parseInstallationArchiveJson(raw);

  if (!isJsonObject(value) || (value.version !== 1 && value.version !== 2) || !isJsonObject(value.data) ||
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

  const anchors: Partial<Record<typeof caNames[number], PublicCa>> = {};

  if (value.version === 2) {
    if (!isJsonObject(value.anchors)) throw new Error("Invalid recovery kit CA bundles.");

    for (const name of caNames) {
      const anchor = parsePublicCa(value.anchors[name]);

      if (anchor) anchors[name] = anchor;
    }
  }

  return {
    settings: { ...settings, BETTER_AUTH_SECRET: value.authSecret, MODEL_CREDENTIAL_KEY: value.modelCredentialKey },
    anchors,
  };
}

export async function readInstallationRecoveryKit(path: string, passphrase: string) {
  let settings: ReturnType<typeof readKitValues> | undefined;

  await readInstallationArchive(path, passphrase, async (name, content) => {
    if (name !== entryName) throw new Error("This archive is not an installation recovery kit.");

    settings = readKitValues(await readArchiveText(content));
  });

  if (!settings) throw new Error("The installation recovery kit is empty.");
  const configuration = readLocalConfiguration({ environment: settings.settings });

  requireInstallationSecrets(configuration);

  if (!configuration.postgresUrl || !configuration.objectStorage) {
    throw new Error("The recovery kit is missing connection settings.");
  }

  return settings;
}

export async function installRecoveryKitTrust(kit: Awaited<ReturnType<typeof readInstallationRecoveryKit>>, state: string) {
  const settings = { ...kit.settings };

  if (!kit.anchors.postgres && !kit.anchors.objects) return settings;
  const directory = join(state, "tls");
  await ensurePrivateStateDirectory(directory);
  const serviceCa = servicesCaFile(state);

  if (kit.anchors.objects) {
    await writePrivateFile(serviceCa, kit.anchors.objects.pem);
    settings.DOCUMENT_EXTRACTION_SERVICE_CA_FILE = serviceCa;
  }

  if (kit.anchors.postgres) {
    const shared = kit.anchors.postgres.sha256 === kit.anchors.objects?.sha256;
    const joinedManagedPostgres = readLocalConfiguration({ environment: settings }).joinedManagedPostgres;

    const postgresCa = shared || (joinedManagedPostgres && !kit.anchors.objects)
      ? serviceCa : join(directory, "recovery-postgres-ca.pem");

    if (!shared) await writePrivateFile(postgresCa, kit.anchors.postgres.pem);

    if (postgresCa === serviceCa) settings.DOCUMENT_EXTRACTION_SERVICE_CA_FILE = serviceCa;
    const url = new URL(settings.DOCUMENT_EXTRACTION_POSTGRES_URL!);
    url.searchParams.set("sslrootcert", postgresCa);
    settings.DOCUMENT_EXTRACTION_POSTGRES_URL = url.href;
  }

  return settings;
}

export async function writeInstallationRecoveryKit({
  db, prompt, defaultPath, environment = machineConfigurationEnvironment(), optional = false,
}: {
  db: Pick<PostgresDatabase, "run">;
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

  const url = new URL(configuration.postgresUrl);
  const postgresCaFile = url.searchParams.get("sslrootcert");
  const objectsCaFile = configuration.objectStorage.caFile;

  const anchors = {
    postgres: postgresCaFile && postgresCaFile !== "system" ? publicCa(await readFile(postgresCaFile, "utf8")) : undefined,
    objects: objectsCaFile ? publicCa(await readFile(objectsCaFile, "utf8")) : undefined,
  };

  if (anchors.postgres) url.searchParams.delete("sslrootcert");

  if (anchors.objects) delete data.DOCUMENT_EXTRACTION_SERVICE_CA_FILE;
  data.DOCUMENT_EXTRACTION_POSTGRES_URL = url.href;

  const record = {
    version: 2,
    data,
    anchors,
    authSecret: configuration.auth.secret,
    modelCredentialKey: configuration.modelCredentialKey.toString("hex"),
  };

  await writeInstallationArchive(path, passphrase, [{ name: entryName, content: [Buffer.from(JSON.stringify(record))] }]);
  await db.run("INSERT INTO installation_security_log (action) VALUES ('recovery_kit_written')");
  prompt.say(`Recovery kit saved to ${path}. Store it and its passphrase securely.`);
}
