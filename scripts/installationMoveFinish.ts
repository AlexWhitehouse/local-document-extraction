import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isJsonObject, isString } from "../shared/json";
import { readLocalConfiguration, requireInstallationSecrets, type LocalConfiguration } from "../backend/src/localConfiguration";
import { withPostgresDataOperation, createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { sourceObjectDestination } from "../backend/src/s3SourceObjectStore";
import { parseInstallationArchiveJson } from "./installationExport";
import type { SetupPrompt } from "./installerConfiguration";
import { installationDataBinaries } from "./installationDataBinaries";
import { installationMoveHistoryVault, retirementObjectKey } from "./installationMove";
import { verifyDistinctObjectStores } from "./installationMoveObjects";
import { installationObjectStore } from "./installationObjects";
import { eraseRetiredInstallationDatabase, parseInstallationDatabaseInventory, retirementWasPublished, verifyRetiredInstallationDatabase } from "./installationPostgres";
import { stopManagedServices } from "./managedServiceProcesses";
import { startManagedServices } from "./managedServices";
import type { Installation } from "./manageInstallation";
import { writePrivateFile } from "../backend/src/localConfigurationFile";
import { hasFilesystemErrorCode } from "../backend/src/localStatePaths";

function retainedManagedData(state: string, service: string) {
  return lstat(join(state, "services", service, "data")).catch((error) => {
    if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;

    return undefined;
  });
}

async function verifyRetirementBucket(
  oldBucket: ReturnType<typeof installationObjectStore>, currentBucket: ReturnType<typeof installationObjectStore>, key: string, id: string,
) {
  const marker = await oldBucket.open(key).catch((error) => {
    throw new Error("Could not verify the retirement marker in the previous bucket. Data was retained.", { cause: error });
  });

  if (marker.size !== id.length || await new Response(marker.stream()).text() !== id) {
    throw new Error("The previous bucket's retirement marker changed. Data was retained.");
  }

  await verifyDistinctObjectStores(currentBucket, key);
}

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

  return {
    installation: value.installation, nextPostgresUrl: value.nextPostgresUrl, previous,
    inventory: parseInstallationDatabaseInventory(value.inventory),
    erased: value.erased === true, confirmed: value.confirmed === true,
  };
}

async function installationMoveRetirements(configFile: string, vault: ReturnType<typeof installationMoveHistoryVault>) {
  const folder = dirname(configFile);
  const prefix = basename(configFile) + ".retired-";
  const records = [];

  for (const file of await readdir(folder)) {
    if (!file.startsWith(prefix)) continue;
    const id = file.slice(prefix.length);

    // An interrupted atomic write can leave a temporary file beside the record.
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) continue;
    const path = join(folder, file);
    const record = parseRetirement(vault.decrypt(id, await readFile(path, "utf8")));

    records.push({ id, path, record });
  }

  return records;
}

export async function finishInstallationMove(
  installation: Installation, current: LocalConfiguration, prompt: SetupPrompt, signal: AbortSignal,
) {
  requireInstallationSecrets(current);

  if (!current.objectStorage) throw new Error("Current object storage must be configured.");

  const records = [];
  const vault = installationMoveHistoryVault(current.modelCredentialKey);
  const currentBucket = installationObjectStore(current.objectStorage);

  for (const { id, record, path } of await installationMoveRetirements(installation.configFile, vault)) {
    const config = readLocalConfiguration({ environment: { DOCUMENT_EXTRACTION_STATE_DIR: installation.state, ...record.previous } });
    const { postgresUrl, objectStorage } = config;

    if (!postgresUrl || !objectStorage) throw new Error("The old service record is incomplete.");

    if (!record.erased && !record.confirmed) {
      if (config.managedServices.length) {
        await startManagedServices(config, await installationDataBinaries(installation, config.managedServices));
      }

      if (!await withPostgresDataOperation(postgresUrl, (db) => retirementWasPublished(db, id, record))) {
        await rm(path);
        prompt.say(`Discarded unpublished retirement record ${id}.`);
        continue;
      }
    }

    if (postgresUrl.href === current.postgresUrl?.href || sourceObjectDestination(objectStorage) === sourceObjectDestination(current.objectStorage)) {
      throw new Error("The old service record points at current services. Data was retained.");
    }

    if (!record.erased && !record.confirmed) {
      const next = createPostgresMaintenanceDatabase(new URL(record.nextPostgresUrl));

      try {
        const receipt = await next.db.get<{ complete: boolean }>(`
          SELECT count(*) > 0 AND bool_and(confirmed_at IS NOT NULL OR retired_at IS NOT NULL) AS complete
          FROM installation_relocation_receipts WHERE relocation_id = $1`,
        id);

        if (!receipt?.complete) throw new Error("A data move is still waiting for machines to switch.");
      } finally {
        await next.close();
      }
    }

    records.push({ id, record, path, config, postgresUrl, objectStorage, bucket: installationObjectStore(objectStorage) });
  }

  if (!records.length) {
    prompt.say("No previous services are recorded on this machine.");

    return;
  }

  prompt.say(`This permanently deletes the installation's data from ${records.length} previous service set(s).`);

  if (records.some(({ config }) => config.managedServices.length)) {
    prompt.say("For every retired managed service, this removes the whole data directory.");
  }

  if ((await prompt.ask("Delete the previous data? [y/N]")).trim().toLowerCase() !== "y") return;

  for (const { id, record, config, postgresUrl, objectStorage, bucket } of records) {
    if (record.erased) continue;
    signal.throwIfAborted();

    if (config.managedServices.length) {
      await startManagedServices(config, await installationDataBinaries(installation, config.managedServices));
    }

    await withPostgresDataOperation(postgresUrl, async (db) => {
      await verifyRetiredInstallationDatabase(db, id, record);
      await verifyRetirementBucket(bucket, currentBucket, retirementObjectKey(objectStorage.prefix, id), id);
    });
  }

  // Persist every verified receipt before erasing anything. One old database
  // may hold the receipt needed to retire another previous service set.
  for (const { id, record, path } of records) {
    record.confirmed = true;
    await writePrivateFile(path, vault.encrypt(id, JSON.stringify(record)));
  }

  for (const { id, record, path, config, postgresUrl, objectStorage, bucket } of records) {
    signal.throwIfAborted();
    const { managedServices, serviceStateDirectory } = config;
    const marker = retirementObjectKey(objectStorage.prefix, id);

    if (!record.erased) {
      await withPostgresDataOperation(postgresUrl, async (db) => {
        await verifyRetirementBucket(bucket, currentBucket, marker, id);
        await eraseRetiredInstallationDatabase(db, id, record);

        for await (const { key } of bucket.list(objectStorage.prefix + record.installation + "/")) {
          signal.throwIfAborted();

          await bucket.delete(key);
        }

        await writePrivateFile(path, vault.encrypt(id, JSON.stringify({ ...record, erased: true })));
      });
    }

    if (managedServices.length) {
      if (record.erased && managedServices.includes("objects")) {
        if (await retainedManagedData(serviceStateDirectory, "objects")) {
          await startManagedServices({ ...config, managedServices: ["objects"] }, await installationDataBinaries(installation, ["objects"]));
          await verifyRetirementBucket(bucket, currentBucket, marker, id);
        } else {
          for (const service of managedServices) {
            if (await retainedManagedData(serviceStateDirectory, service)) {
              throw new Error("The previous managed bucket is unavailable and managed data remains. Data was retained.");
            }
          }

          await rm(path);
          continue;
        }
      } else if (record.erased) {
        await verifyRetirementBucket(bucket, currentBucket, marker, id);
      }

      await stopManagedServices(serviceStateDirectory, managedServices);

      for (const service of managedServices) {
        await rm(join(serviceStateDirectory, "services", service, "data"), { recursive: true, force: true });
      }
    }

    await rm(path);

    if (!managedServices.includes("objects")) await bucket.delete(marker);
  }

  prompt.say("Previous installation data deleted.");
}
