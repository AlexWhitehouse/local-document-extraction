import { readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isJsonObject, isString } from "../shared/json";
import { readLocalConfiguration, requireInstallationSecrets, type LocalConfiguration } from "../backend/src/localConfiguration";
import { withPostgresDataOperation, createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { sourceObjectDestination } from "../backend/src/s3SourceObjectStore";
import { parseInstallationArchiveJson } from "./installationExport";
import type { SetupPrompt } from "./installerConfiguration";
import { installationDataBinaries } from "./installationDataBinaries";
import { installationMoveHistoryVault } from "./installationMove";
import { installationObjectStore } from "./installationObjects";
import { eraseRetiredInstallationDatabase } from "./installationPostgres";
import { stopManagedServices } from "./managedServiceProcesses";
import { startManagedServices } from "./managedServices";
import type { Installation } from "./manageInstallation";
import { writePrivateFile } from "../backend/src/localConfigurationFile";

function parseRetirement(raw: string) {
  const value = parseInstallationArchiveJson(raw);

  if (!isJsonObject(value) || !isString(value.installation) || !/^[a-zA-Z0-9_-]+$/.test(value.installation) ||
      !isString(value.nextPostgresUrl) || !isJsonObject(value.previous)) {
    throw new Error("The old service record is invalid.");
  }

  const previous: Record<string, string> = {};

  for (const [name, setting] of Object.entries(value.previous)) {
    if (!isString(setting)) throw new Error("The old service settings are invalid.");

    previous[name] = setting;
  }

  return { installation: value.installation, nextPostgresUrl: value.nextPostgresUrl, previous, erased: value.erased === true, confirmed: value.confirmed === true };
}

async function installationMoveRetirements(configFile: string, vault: ReturnType<typeof installationMoveHistoryVault>) {
  const folder = dirname(configFile);
  const prefix = basename(configFile) + ".retired-";
  const records = [];

  for (const file of await readdir(folder)) {
    if (!file.startsWith(prefix)) continue;
    const id = file.slice(prefix.length);
    const path = join(folder, file);
    const record = parseRetirement(vault.decrypt(id, await readFile(path, "utf8")));

    records.push({ id, path, record });
  }

  return records;
}

export async function retiredServiceCaFiles(configFile: string, current: LocalConfiguration) {
  requireInstallationSecrets(current);
  const records = await installationMoveRetirements(configFile, installationMoveHistoryVault(current.modelCredentialKey));

  return records.flatMap(({ record }) => {
    const path = record.previous.DOCUMENT_EXTRACTION_SERVICE_CA_FILE;

    return path && !record.erased ? [path] : [];
  });
}

export async function finishInstallationMove(
  installation: Installation, current: LocalConfiguration, prompt: SetupPrompt, signal: AbortSignal,
) {
  requireInstallationSecrets(current);

  const records = [];
  const vault = installationMoveHistoryVault(current.modelCredentialKey);

  for (const { id, record, path } of await installationMoveRetirements(installation.configFile, vault)) {
    const config = readLocalConfiguration({ environment: { DOCUMENT_EXTRACTION_STATE_DIR: installation.state, ...record.previous } });
    const { postgresUrl, objectStorage } = config;

    if (!postgresUrl || !objectStorage || !current.objectStorage) throw new Error("The old service record is incomplete.");

    if (postgresUrl.href === current.postgresUrl?.href || sourceObjectDestination(objectStorage) === sourceObjectDestination(current.objectStorage)) {
      throw new Error("The old service record points at current services. Data was retained.");
    }

    if (!record.erased && !record.confirmed) {
      const next = createPostgresMaintenanceDatabase(new URL(record.nextPostgresUrl));

      try {
        const receipt = await next.db.get<{ complete: boolean }>(`
          SELECT count(*) > 0 AND bool_and(confirmed_at IS NOT NULL) AS complete
          FROM installation_relocation_receipts WHERE relocation_id = $1`,
        id);

        if (!receipt?.complete) throw new Error("A data move is still waiting for machines to switch.");
      } finally {
        await next.close();
      }
    }

    records.push({ id, record, path, config, postgresUrl, objectStorage });
  }

  if (!records.length) {
    prompt.say("No previous services are recorded on this machine.");

    return;
  }

  prompt.say(`This permanently deletes the installation's data from ${records.length} previous service set(s).`);

  if ((await prompt.ask("Delete the previous data? [y/N]")).trim().toLowerCase() !== "y") return;

  // Persist every verified receipt before erasing anything. One old database
  // may hold the receipt needed to retire another previous service set.
  for (const { id, record, path } of records) {
    record.confirmed = true;
    await writePrivateFile(path, vault.encrypt(id, JSON.stringify(record)));
  }

  for (const { id, record, path, config, postgresUrl, objectStorage } of records) {
    signal.throwIfAborted();
    const { managedServices, serviceStateDirectory } = config;

    if (!record.erased) {
      if (managedServices.length) {
        await startManagedServices(config, await installationDataBinaries(installation, managedServices));
      }

      await withPostgresDataOperation(postgresUrl, async (db) => {
        const identity = await db.get<{ namespace: string; maintenance_id: string }>(`
          SELECT s.namespace, r.maintenance_id
          FROM source_storage_installation s CROSS JOIN installation_runtime r
          WHERE s.singleton = 1 AND r.singleton
        `);

        if (identity && (identity.namespace !== record.installation || identity.maintenance_id !== id)) {
          throw new Error("Previous services no longer match the finished move. Data was retained.");
        }

        const store = installationObjectStore(objectStorage);

        for await (const { key } of store.list(objectStorage.prefix + record.installation + "/")) {
          signal.throwIfAborted();
          await store.delete(key);
        }

        // A missing runtime and namespace can occur after an interrupted
        // finish already truncated the old database.
        if (identity) await eraseRetiredInstallationDatabase(db);
        await writePrivateFile(path, vault.encrypt(id, JSON.stringify({ ...record, erased: true })));
      });
    }

    if (managedServices.length) {
      await stopManagedServices(serviceStateDirectory, managedServices);

      for (const service of managedServices) {
        await rm(join(serviceStateDirectory, "services", service, "data"), { recursive: true, force: true });
      }
    }

    await rm(path);
  }

  prompt.say("Previous installation data deleted.");
}
