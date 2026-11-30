import { readFile, writeFile, rm } from "node:fs/promises";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { postgresEventPublisher } from "./installationEvents";
import { dataConfigurationValues, renderDataConfiguration, writePrivateFile } from "./localConfigurationFile";
import { machineConfigurationEnvironment } from "./localConfiguration";
import { createPostgresMaintenanceDatabase, type PostgresDatabase } from "./postgresConnection";
import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";

type Services = Record<string, string>;

type Relocation = { id: string; oldPostgresUrl: string; data: Services };

const journal = (configFile: string) => configFile + ".relocation";

const machineIdentity = (configFile: string) => configFile + ".machine-id";

export async function readInstallationMachineId(configFile: string) {
  const id = (await readFile(machineIdentity(configFile), "utf8")).trim();

  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("The installation machine ID is invalid.");

  return id;
}

export async function installationMachineId(configFile?: string) {
  const id = crypto.randomUUID();

  if (!configFile) return id;

  try {
    await writeFile(machineIdentity(configFile), id + "\n", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }

  return await readInstallationMachineId(configFile);
}

function relocationVault(key: Buffer) {
  return createWorkspaceCredentialVault({
    key, purpose: "installation-relocation", unavailable: () => new Error("Could not authenticate the relocation record."),
  });
}

function parseRelocation(raw: string): Relocation {
  const value = parseJson(raw);

  if (!isJsonObject(value) || !isString(value.id) || !isString(value.oldPostgresUrl) || !isJsonObject(value.data)) {
    throw new Error("The relocation record is invalid.");
  }

  const settings: Services = {};

  for (const [name, setting] of Object.entries(value.data)) {
    if (!isString(setting)) throw new Error("The relocation settings are invalid.");

    settings[name] = setting;
  }

  return { id: value.id, oldPostgresUrl: value.oldPostgresUrl, data: dataConfigurationValues(settings) };
}

export async function publishInstallationRelocation(db: PostgresDatabase, machineId: string, relocation: Relocation, key: Buffer) {
  const payload = relocationVault(key).encrypt(machineId, JSON.stringify(relocation));

  await db.run("INSERT INTO installation_relocations (machine_id, payload) VALUES ($1, $2)", machineId, payload);
  await postgresEventPublisher(db)({ kind: "relocation", machineId });
}

export async function prepareMachineRelocation({
  db, machineId, configFile, key,
}: { db: PostgresDatabase; machineId: string; configFile: string; key: Buffer }) {
  const row = await db.get<{ payload: string }>("SELECT payload FROM installation_relocations WHERE machine_id = $1", machineId);

  if (!row) return false;

  const relocation = parseRelocation(relocationVault(key).decrypt(machineId, row.payload));
  const contents = await readFile(configFile, "utf8");

  // Persist the handoff before changing config. Startup can confirm after an
  // interruption between the config write and process replacement.
  await writePrivateFile(journal(configFile), row.payload);
  await writePrivateFile(configFile, renderDataConfiguration(contents, relocation.data));

  return true;
}

export function restartRelocatedMachine(configFile: string, entry: string, port: number) {
  if (!process.execve) throw new Error("This runtime cannot restart in place.");
  const environment: NodeJS.ProcessEnv = { ...machineConfigurationEnvironment(), PORT: String(port) };

  for (const key of Object.keys(dataConfigurationValues(environment))) delete environment[key];

  process.execve(process.execPath, [process.execPath, "--no-env-file", `--env-file=${configFile}`, entry], environment);
}

export async function confirmMachineRelocation({
  db, machineId, configFile, key, postgresUrl,
}: { db: PostgresDatabase; machineId: string; configFile: string; key: Buffer; postgresUrl: URL }) {
  let payload: string;

  try {
    payload = await readFile(journal(configFile), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;

    throw error;
  }

  const relocation = parseRelocation(relocationVault(key).decrypt(machineId, payload));
  const destination = relocation.data.DOCUMENT_EXTRACTION_POSTGRES_URL;

  if (!destination || new URL(destination).href !== postgresUrl.href) return;

  const complete = await db.transaction(async (tx) => {
    const runtime = await tx.get<{ maintenance_id: string | null }>("SELECT maintenance_id FROM installation_runtime WHERE singleton FOR UPDATE");

    if (!runtime) throw new Error("The destination installation runtime is missing.");

    await tx.run(`UPDATE installation_relocation_receipts SET confirmed_at = COALESCE(confirmed_at, clock_timestamp())
      WHERE machine_id = $1 AND relocation_id = $2`, machineId, relocation.id);

    if (await tx.get("SELECT 1 FROM installation_relocation_receipts WHERE relocation_id = $1 AND confirmed_at IS NULL LIMIT 1", relocation.id)) {
      return false;
    }

    if (runtime.maintenance_id === relocation.id) {
      await tx.run("UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL WHERE singleton");
    }

    return true;
  });

  if (!complete) return;
  const old = createPostgresMaintenanceDatabase(new URL(relocation.oldPostgresUrl));

  try {
    await old.db.run(`DELETE FROM installation_relocations
      WHERE EXISTS (SELECT 1 FROM installation_runtime WHERE singleton AND maintenance_id = $1)`, relocation.id);
    await rm(journal(configFile), { force: true });
  } finally {
    await old.close();
  }
}
