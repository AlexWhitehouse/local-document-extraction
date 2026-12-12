import { postgresEventPublisher } from "./installationEvents";
import type { Pool } from "pg";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { machineConfigurationEnvironment, readLocalConfiguration, readModelCredentialKey, readPostgresConfiguration } from "./localConfiguration";
import { createApplicationPostgresPool, postgresDatabase, withPostgresInstallationSettingsWrite, type PostgresDatabase } from "./postgresConnection";
import type { PostgresMigration } from "./postgresMigrationRunner";
import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";

const providerSecretNames = ["GOOGLE_CLIENT_SECRET", "CLOUDFLARE_EMAIL_API_TOKEN"];

function installationSettingsVault(environment: NodeJS.ProcessEnv) {
  return createWorkspaceCredentialVault({
    key: readModelCredentialKey(environment) ?? null,
    purpose: "installation-provider-secret",
    unavailable: () => new Error("Installation provider credentials are unavailable. Check MODEL_CREDENTIAL_KEY."),
  });
}

const liveSettings = new Set([
  "FAILED_SOURCE_RETENTION_MS",
  "SOURCE_ORIGINAL_RETENTION_ENABLED",
  "SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED",
]);

const names = new Set([
  "AUTH_EMAIL_PASSWORD_ENABLED",
  "AUTH_GOOGLE_ENABLED",
  "AUTH_REQUIRE_EMAIL_VERIFICATION",
  "AUTH_SIGNUP_ENABLED",
  "AUTH_TRUSTED_ORIGINS",
  "BETTER_AUTH_URL",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_EMAIL_API_TOKEN",
  "DOCUMENT_EXTRACTION_ADMIN_EMAILS",
  "EMAIL_FROM_ADDRESS",
  "EMAIL_FROM_NAME",
  "EMAIL_PROVIDER",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "LOCAL_ANALYTICS_ENABLED",
  "MAX_JSON_REQUEST_BYTES",
  "MAX_SOURCE_FILE_BYTES",
  "MCP_ENABLED",
  "MCP_SENSITIVE_ACTIONS_ENABLED",
  ...liveSettings,
]);

export function isInstallationSetting(name: string) {
  return names.has(name);
}

function settingsFromEnvironment(environment: NodeJS.ProcessEnv) {
  const settings: Record<string, string> = {};

  for (const name of names) {
    if (providerSecretNames.includes(name)) continue;
    const value = environment[name];

    if (value !== undefined) settings[name] = value;
  }

  return settings;
}

export function installationSettingsMigration(environment: NodeJS.ProcessEnv): PostgresMigration {
  const settings = settingsFromEnvironment(environment);

  return {
    version: 1,
    async up(client, { grantApplicationAccess }) {
      await client.query(`
        CREATE TABLE installation_settings (
          id integer PRIMARY KEY CHECK (id = 1),
          settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object')
        )
      `);
      await client.query("INSERT INTO installation_settings (id, settings) VALUES (1, $1)", [JSON.stringify(settings)]);
      await grantApplicationAccess("installation_settings", ["SELECT", "UPDATE"]);
    },
  };
}

export function installationPublicUrlMigration(environment: NodeJS.ProcessEnv): PostgresMigration {
  return {
    version: 13,
    async up(client) {
      const url = environment.BETTER_AUTH_URL;

      if (!url) return;
      await client.query(`
        UPDATE installation_settings SET settings = settings || jsonb_build_object('BETTER_AUTH_URL', $1::text)
        WHERE id = 1 AND NOT settings ? 'BETTER_AUTH_URL'
      `, [url]);
    },
  };
}

async function readSettings(database: PostgresDatabase, lock = false) {
  const row = await database.get<{ settings: string; ciphertext: string }>(
    `SELECT settings::text, provider_secrets_ciphertext::text AS ciphertext
     FROM installation_settings WHERE id = 1${lock ? " FOR UPDATE" : ""}`,
  );

  const stored = row && parseJson(row.settings);
  const ciphertext = row && parseJson(row.ciphertext);

  if (!isJsonObject(stored) || !isJsonObject(ciphertext)) throw new Error("Installation settings are missing. Run the migrations before starting the app.");

  return { stored, ciphertext };
}

function knownSettings({ stored, ciphertext }: Awaited<ReturnType<typeof readSettings>>, environment: NodeJS.ProcessEnv) {
  const settings: Record<string, string> = {};

  for (const [name, value] of Object.entries(stored)) {
    if (!names.has(name)) continue;

    if (!isString(value)) throw new Error("Installation settings contain an invalid value.");
    settings[name] = value;
  }

  const vault = installationSettingsVault(environment);

  for (const name of providerSecretNames) {
    const encrypted = ciphertext[name];

    // Accept plaintext settings from installations created before provider encryption.
    if (settings[name] !== undefined || encrypted === undefined) continue;

    if (!isString(encrypted)) throw new Error("Installation settings contain an invalid value.");
    settings[name] = vault.decrypt(name, encrypted);
  }

  return settings;
}

function sealProviderSettings(
  { stored, ciphertext }: Awaited<ReturnType<typeof readSettings>>,
  environment: NodeJS.ProcessEnv,
) {
  const vault = installationSettingsVault(environment);

  for (const name of providerSecretNames) {
    const credential = stored[name];

    if (credential === undefined) continue;

    if (!isString(credential)) throw new Error("Installation settings contain an invalid value.");

    if (credential.trim()) ciphertext[name] = vault.encrypt(name, credential);
    else delete ciphertext[name];

    delete stored[name];
  }
}

function updateSettings(database: PostgresDatabase, { stored, ciphertext }: Awaited<ReturnType<typeof readSettings>>) {
  return database.run(`UPDATE installation_settings SET settings = $1, provider_secrets_ciphertext = $2
    WHERE id = 1 AND (settings, provider_secrets_ciphertext) IS DISTINCT FROM ($1::jsonb, $2::jsonb)`,
  JSON.stringify(stored), JSON.stringify(ciphertext));
}

export async function migrateInstallationProviderSettings(database: PostgresDatabase, environment: NodeJS.ProcessEnv, fresh: boolean) {
  const settings = await readSettings(database, true);

  if (fresh) {
    for (const name of providerSecretNames) {
      const credential = environment[name];

      if (credential !== undefined) settings.stored[name] = credential;
    }
  }

  sealProviderSettings(settings, environment);
  await updateSettings(database, settings);

}

function installationEnvironment(machineEnvironment: NodeJS.ProcessEnv, settings: Record<string, string>) {
  const environment = { ...machineEnvironment };

  for (const name of names) {
    if (name !== "BETTER_AUTH_URL" || settings[name] !== undefined) delete environment[name];
  }

  return { ...environment, ...settings };
}

export async function loadInstallationConfiguration(database: Pool, machineEnvironment = machineConfigurationEnvironment()) {
  const settings = await readSettings(postgresDatabase(database));

  return readLocalConfiguration({ environment: installationEnvironment(machineEnvironment, knownSettings(settings, machineEnvironment)) });
}

export async function readInstallationConfiguration(machineEnvironment = machineConfigurationEnvironment()) {
  const { postgresUrl, authSecret } = readPostgresConfiguration(machineEnvironment);

  if (!postgresUrl || !authSecret) return readLocalConfiguration({ environment: machineEnvironment });
  const database = createApplicationPostgresPool(postgresUrl, authSecret, 1);

  try {
    return await loadInstallationConfiguration(database, machineEnvironment);
  } finally {
    await database.end();
  }
}

export async function setInstallationSettings(assignments: readonly string[], machineEnvironment = machineConfigurationEnvironment()) {
  const changes: Record<string, string> = {};

  for (const assignment of assignments) {
    const separator = assignment.indexOf("=");
    const name = assignment.slice(0, separator);

    if (separator < 0 || !isInstallationSetting(name))
      throw new Error("Supply installation settings as NAME=value.");
    changes[name] = assignment.slice(separator + 1);
  }

  if (!assignments.length) throw new Error("Usage: document-extraction config set NAME=value [NAME=value ...]");
  const { postgresUrl, authSecret } = readPostgresConfiguration(machineEnvironment);

  if (!postgresUrl || !authSecret) throw new Error("Set the PostgreSQL URL and installation secret first.");
  await withPostgresInstallationSettingsWrite(postgresUrl, async (db) => {
    const settings = await readSettings(db, true);
    Object.assign(settings.stored, changes);
    readLocalConfiguration({ environment: installationEnvironment(machineEnvironment, knownSettings(settings, machineEnvironment)) });
    sealProviderSettings(settings, machineEnvironment);
    await updateSettings(db, settings);
    await postgresEventPublisher(db)({ kind: "settings", installationId: "1" });
  });

  return { restartRequired: Object.keys(changes).some((name) => !liveSettings.has(name)) };
}
