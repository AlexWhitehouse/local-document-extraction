import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { servicesCaFile } from "./managedServiceTrustPath";
import { ensurePrivateStateDirectory, hasFilesystemErrorCode } from "./localStatePaths";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { postgresEventPublisher } from "./installationEvents";
import { dataConfigurationValues, renderDataConfiguration, writePrivateFile } from "./localConfigurationFile";
import { machineConfigurationEnvironment, readLocalConfiguration } from "./localConfiguration";
import { checkPostgres, createPostgresMaintenanceDatabase, type PostgresDatabase } from "./postgresConnection";
import { checkS3Bucket } from "./s3Client";
import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";

type Services = Record<string, string>;

type Relocation = { id: string; oldPostgresUrl: string; data: Services; serviceCa?: string };

const journal = (configFile: string) => configFile + ".relocation";

const machineIdentity = (configFile: string) => configFile + ".machine-id";

export async function readInstallationMachineId(configFile: string) {
  const id = (await readFile(machineIdentity(configFile), "utf8")).trim();

  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("The installation machine ID is invalid.");

  return id;
}

export async function installationMachineId(configFile?: string, configuredId?: string) {
  const id = configuredId ?? crypto.randomUUID();

  if (!configFile) return id;

  if (configuredId) {
    await writePrivateFile(machineIdentity(configFile), configuredId + "\n");

    return configuredId;
  }

  try {
    await writePrivateFile(machineIdentity(configFile), id + "\n", { replaceExisting: false });
  } catch (error) {
    if (!hasFilesystemErrorCode(error, "EEXIST")) throw error;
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

  if (!isJsonObject(value) || !isString(value.id) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.id) ||
      !isString(value.oldPostgresUrl) || !isJsonObject(value.data) || (value.serviceCa !== undefined && !isString(value.serviceCa))) {
    throw new Error("The relocation record is invalid.");
  }

  const settings: Services = {};

  for (const [name, setting] of Object.entries(value.data)) {
    if (!isString(setting)) throw new Error("The relocation settings are invalid.");

    settings[name] = setting;
  }

  return { id: value.id, oldPostgresUrl: value.oldPostgresUrl, data: dataConfigurationValues(settings), serviceCa: value.serviceCa };
}

export async function stageInstallationRelocation(db: PostgresDatabase, machineId: string, relocation: Relocation, key: Buffer) {
  const payload = relocationVault(key).encrypt(machineId, JSON.stringify(relocation));

  await db.run("INSERT INTO installation_relocations (machine_id, payload, published) VALUES ($1, $2, false)", machineId, payload);
  await postgresEventPublisher(db)({ kind: "relocation", machineId });
}

export async function prepareMachineRelocation({
  db, machineId, configFile, key, stateDirectory, postgresUrl,
}: { db: PostgresDatabase; machineId: string; configFile?: string; key: Buffer; stateDirectory: string; postgresUrl: URL }) {
  const row = await db.get<{ payload: string; published: boolean; reachable: boolean | null }>(
    "SELECT payload, published, reachable FROM installation_relocations WHERE machine_id = $1", machineId,
  );

  if (!row || (!row.published && row.reachable !== null)) return false;

  const vault = relocationVault(key);
  const relocation = parseRelocation(vault.decrypt(machineId, row.payload));
  const data = relocation.data;

  async function stageTrust() {
    if (!relocation.serviceCa) return;
    const path = servicesCaFile(stateDirectory, relocation.id);

    await ensurePrivateStateDirectory(dirname(path), { recursive: true });
    await writePrivateFile(path, relocation.serviceCa);
    data.DOCUMENT_EXTRACTION_SERVICE_CA_FILE = path;

    if (data.DOCUMENT_EXTRACTION_JOINED_MANAGED_POSTGRES === "true") {
      const url = new URL(data.DOCUMENT_EXTRACTION_POSTGRES_URL ?? "");
      url.searchParams.set("sslrootcert", path);
      data.DOCUMENT_EXTRACTION_POSTGRES_URL = url.href;
    }
  }

  if (!row.published) {
    const reachable = await (async () => {
      await stageTrust();
      const target = readLocalConfiguration({ environment: data });

      if (!target.postgresUrl || !target.objectStorage) return false;

      await Promise.all([checkPostgres(target.postgresUrl), checkS3Bucket(target.objectStorage)]);

      return true;
    })().catch(() => false);

    await db.run("UPDATE installation_relocations SET reachable = $1 WHERE machine_id = $2 AND payload = $3 AND NOT published",
      reachable, machineId, row.payload);

    return false;
  }

  if (!configFile) {
    console.info(`Data move ${relocation.id} was published. Redeploy this machine with the destination settings and the same machine ID.`);

    return true;
  }

  await stageTrust();
  const contents = await readFile(configFile, "utf8");
  const payload = vault.encrypt(machineId, JSON.stringify({ id: relocation.id, oldPostgresUrl: postgresUrl.href, data }));

  // Persist the handoff before changing config. Startup can confirm after an
  // interruption between the config write and process replacement.
  await writePrivateFile(journal(configFile), payload);
  await writePrivateFile(configFile, renderDataConfiguration(contents, data));

  return true;
}

export async function restartRelocatedMachine(configFile: string, entry: string, port: number) {
  if (!process.execve) throw new Error("This runtime cannot restart in place.");
  const environment: NodeJS.ProcessEnv = { ...machineConfigurationEnvironment(), PORT: String(port) };

  for (const key of Object.keys(dataConfigurationValues(environment))) delete environment[key];

  process.execve(process.execPath, [process.execPath, "--no-env-file", `--env-file=${configFile}`, entry], environment);
}

export function pendingRelocationMachines(db: PostgresDatabase, id: string) {
  return db.all<{ machine_id: string }>(`
    SELECT machine_id FROM installation_relocation_receipts
    WHERE relocation_id = $1 AND confirmed_at IS NULL AND retired_at IS NULL ORDER BY machine_id
  `, id);
}

export function settleMachineRelocation(db: PostgresDatabase, machineId: string, id?: string, retired = false) {
  return db.transaction(async (tx) => {
    const runtime = await tx.get<{ maintenance_id: string | null }>("SELECT maintenance_id FROM installation_runtime WHERE singleton FOR UPDATE");
    const relocationId = id ?? runtime?.maintenance_id;

    if (!relocationId) return false;

    const receipt = await tx.run(retired
      ? `UPDATE installation_relocation_receipts SET retired_at = COALESCE(retired_at, clock_timestamp())
         WHERE machine_id = $1 AND relocation_id = $2
           AND EXISTS (SELECT 1 FROM installation_machine_membership WHERE machine_id = $1 AND retired_at IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM machines WHERE id = $1)`
      : `UPDATE installation_relocation_receipts SET confirmed_at = COALESCE(confirmed_at, clock_timestamp())
         WHERE machine_id = $1 AND relocation_id = $2 AND retired_at IS NULL
           AND EXISTS (SELECT 1 FROM machines WHERE id = $1)`, machineId, relocationId);

    if (!receipt || (await pendingRelocationMachines(tx, relocationId)).length) return false;

    if (runtime?.maintenance_id === relocationId) {
      await tx.run("UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL WHERE singleton AND retired_at IS NULL");
    }

    return true;
  });
}

export async function confirmMachineRelocation({
  db, machineId, configFile, key, postgresUrl,
}: { db: PostgresDatabase; machineId: string; configFile?: string; key: Buffer; postgresUrl: URL }) {
  if (!configFile) {
    await settleMachineRelocation(db, machineId);

    return;
  }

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

  const complete = await settleMachineRelocation(db, machineId, relocation.id);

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
