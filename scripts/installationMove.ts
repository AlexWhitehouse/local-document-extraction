import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { postgresEventPublisher } from "../backend/src/installationEvents";
import { addressWithPort } from "../backend/src/machineAddresses";
import { requireFinishedServicesCaRotation } from "../backend/src/managedServiceCaRotation";
import { servicesCaFile } from "../backend/src/managedServiceTrustPath";
import { reconcileManagedPostgresAccess } from "../backend/src/managedPostgresAccess";
import { reloadManagedPostgres } from "../backend/src/localManagedServiceResources";
import { pendingRelocationMachines, stageInstallationRelocation, readInstallationMachineId } from "../backend/src/installationRelocation";
import { machineConfigurationEnvironment, readLocalConfiguration, requireInstallationSecrets, type LocalConfiguration } from "../backend/src/localConfiguration";
import { dataConfigurationValues, parseConfigurationValues, renderInstallerConfiguration, writePrivateFile } from "../backend/src/localConfigurationFile";
import { migratePostgresInstallation } from "../backend/src/localPostgresMigrations";
import { openPostgresExportSnapshot, withPostgresDataOperation, type PostgresDatabase } from "../backend/src/postgresConnection";
import { sourceObjectDestination } from "../backend/src/s3SourceObjectStore";
import { createS3MoveObjectAccess } from "../backend/src/s3Client";
import { createWorkspaceCredentialVault } from "../backend/src/workspaceModelConfiguration";
import { collectDataConfiguration, type SetupPrompt } from "./installerConfiguration";
import { installationDataBinaries } from "./installationDataBinaries";
import { copyInstallationObjects, installationObjectInventory, measureInstallationObjectCopy, reconcileInstallationObjects } from "./installationMoveObjects";
import { installationObjectNamespace, installationObjectStore } from "./installationObjects";
import {
  captureInstallationDatabaseInventory, claimMovePostgresDestination, dumpInstallationPostgres, initializeMovePostgresDestination,
  inspectMovePostgresDestination, installationTableCounts, recordMovePostgresChanges, restoreInstallationPostgres, verifyInstallationTableCounts,
} from "./installationPostgres";
import { writeInstallationRecoveryKit } from "./installationRecovery";
import { checkServiceConnections, startManagedServices } from "./managedServices";
import { stopManagedServices } from "./managedServiceProcesses";
import { managedPostgresNetworkUrl } from "./machineJoinBundle";
import type { Installation } from "./manageInstallation";

const title = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;

export function installationMoveHistoryPath(configFile: string, id: string) {
  return `${configFile}.retired-${id}`;
}

export function installationMoveHistoryVault(key: Buffer) {
  return createWorkspaceCredentialVault({
    key, purpose: "installation-data-retirement", unavailable: () => new Error("Could not authenticate the old service record."),
  });
}

export function retirementObjectKey(prefix: string, id: string) {
  return `${prefix}retired-${id}`;
}

async function discardMoveCopies(db: PostgresDatabase, installation: Installation, source: LocalConfiguration, signal: AbortSignal) {
  requireInstallationSecrets(source);

  const journal = await db.get<{ relocation_id: string; destination: string }>(`
    SELECT relocation_id, destination FROM installation_move_copies
    WHERE EXISTS (SELECT 1 FROM installation_runtime WHERE singleton AND retired_at IS NULL)
  `);

  if (!journal) return;
  const { relocation_id: id, destination } = journal;
  const data = parseConfigurationValues(installationMoveHistoryVault(source.modelCredentialKey).decrypt(id, destination));
  const config = readLocalConfiguration({ environment: data });
  const { objectStorage } = config;
  const identity = data.MOVE_OBJECT_IDENTITY;

  if (!objectStorage || !source.objectStorage || !identity || sourceObjectDestination(objectStorage) === sourceObjectDestination(source.objectStorage)) {
    throw new Error("The abandoned move destination is invalid. Workspace erasure remains pending.");
  }

  const managed = config.managedServices.filter((service) => service === "objects");

  if (managed.length) {
    await startManagedServices({ ...config, managedServices: managed }, await installationDataBinaries(installation, managed));
  }

  const store = installationObjectStore(objectStorage);
  const owned = createS3MoveObjectAccess(objectStorage, identity);
  const namespace = await installationObjectNamespace(db);

  try {
    for await (const { key } of store.list(objectStorage.prefix + namespace + "/")) {
      signal.throwIfAborted();
      await owned.deleteOwned(key);
    }
  } finally {
    if (managed.length) await stopManagedServices(config.serviceStateDirectory, managed);
  }

  // Keep managed data until the journal is cleared. A retry can still reach the bucket.
  await db.transaction(async (tx) => {
    await tx.run("DELETE FROM installation_move_copies WHERE relocation_id = $1", id);
    await tx.run("DELETE FROM installation_relocations WHERE NOT published");
    await tx.run("UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL WHERE maintenance_id = $1 AND retired_at IS NULL", id);
  });
}

export async function cleanupInstallationMove(installation: Installation, configuration: LocalConfiguration, signal: AbortSignal) {
  if (!configuration.postgresUrl) throw new Error("PostgreSQL must be configured.");
  await withPostgresDataOperation(configuration.postgresUrl, (db) => discardMoveCopies(db, installation, configuration, signal));
}

async function maintenanceBarrier(db: PostgresDatabase, id: string, issuer: string) {
  return await db.transaction(async (tx) => {
    const started = await tx.run("UPDATE installation_runtime SET maintenance = true, maintenance_id = $1 WHERE singleton AND NOT maintenance", id);

    if (!started) throw new Error("The installation is already in maintenance mode.");

    const machines = await tx.all<{ id: string; reachable: boolean | null }>(
      "SELECT m.id, r.reachable FROM machines m LEFT JOIN installation_relocations r ON r.machine_id = m.id ORDER BY m.id",
    );

    if (!machines.some((machine) => machine.id === issuer)) throw new Error("Start this installation before moving its data.");

    if (machines.some((machine) => !machine.reachable)) throw new Error("The registered machines changed while preparing the move.");

    await tx.run("DELETE FROM installation_relocations WHERE NOT published AND machine_id NOT IN (SELECT id FROM machines)");

    for (const machine of machines) await postgresEventPublisher(tx)({ kind: "relocation", machineId: machine.id });

    return machines;
  });
}

async function awaitMaintenance(
  db: PostgresDatabase, id: string, machines: { id: string }[], signal: AbortSignal,
) {
  const deadline = Date.now() + 10 * 60_000;
  const ids = machines.map((machine) => machine.id);

  while (Date.now() < deadline) {
    signal.throwIfAborted();

    const active = await db.get<{ busy: boolean }>(`
      SELECT
        (SELECT count(*) FROM machines WHERE id = ANY($1::uuid[]) AND maintenance_ack = $2) <> cardinality($1::uuid[])
        OR EXISTS (SELECT 1 FROM jobs WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM document_packets WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM workspace_deletion_intents WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM document_deletion_jobs WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE claim_expires_at > clock_timestamp()) AS busy`,
    ids, id);

    if (active && !active.busy) return;

    await wait(250, undefined, { signal });
  }

  throw new Error("The registered machines did not finish their active work within ten minutes.");
}

async function verifyDestinationReachability(db: PostgresDatabase, signal: AbortSignal) {
  const deadline = Date.now() + 45_000;

  while (Date.now() < deadline) {
    const status = await db.get<{ failures: boolean; pending: boolean }>(
      `SELECT COALESCE(bool_or(reachable = false), false) AS failures,
              COALESCE(bool_or(reachable IS NULL), false) AS pending FROM installation_relocations WHERE NOT published`,
    );

    if (status?.failures) throw new Error("At least one machine cannot reach the destination services.");

    if (status && !status.pending) return;

    await wait(250, undefined, { signal });
  }

  throw new Error("Not every registered machine checked the destination services.");
}

export async function moveInstallationData(
  installation: Installation, sourceConfiguration: LocalConfiguration, prompt: SetupPrompt, signal: AbortSignal,
  id: string = crypto.randomUUID(),
  checkpoint?: (phase: "copies-recorded" | "objects-copied" | "retirement-recorded" | "published") => Promise<void>,
) {
  requireInstallationSecrets(sourceConfiguration);

  const { objectStorage: sourceObjects, postgresUrl: sourceUrl, auth, modelCredentialKey } = sourceConfiguration;

  if (!sourceObjects || !sourceUrl) throw new Error("PostgreSQL and object storage must be configured.");
  const machine = sourceConfiguration.machineId ?? await readInstallationMachineId(installation.configFile);
  const serviceState = join(installation.state, "data-services", id);
  const settings = await collectDataConfiguration({ state: serviceState, environment: {}, prompt, prefix: sourceObjects.prefix });

  const services = settings.DOCUMENT_EXTRACTION_MANAGED_SERVICES?.split(",").filter(Boolean) ?? [];
  const machineAddress = services.length ? sourceConfiguration.machineAddress : undefined;
  const networkObjects = Boolean(machineAddress && services.includes("objects"));
  const networkPostgres = Boolean(machineAddress && services.includes("postgres"));
  const serviceCaFile = machineAddress ? servicesCaFile(serviceState) : undefined;

  if (machineAddress && networkObjects) {
    const endpoint = new URL(settings.DOCUMENT_EXTRACTION_S3_ENDPOINT ?? "");
    settings.DOCUMENT_EXTRACTION_S3_ENDPOINT = `https://${addressWithPort(machineAddress, endpoint.port)}`;
  }

  if (serviceCaFile) settings.DOCUMENT_EXTRACTION_SERVICE_CA_FILE = serviceCaFile;

  const targetConfig = readLocalConfiguration({ environment: {
    ...settings,
    DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: serviceState,
    DOCUMENT_EXTRACTION_STATE_DIR: installation.state,
    DOCUMENT_EXTRACTION_MACHINE_ADDRESS: machineAddress,
    HOST: sourceConfiguration.host,
  } });

  const { objectStorage: targetObjects, postgresUrl: targetUrl, managedServices } = targetConfig;

  if (!targetObjects || !targetUrl) throw new Error("The destination needs PostgreSQL and object storage.");

  if (sourceUrl.href === targetUrl.href || sourceObjectDestination(sourceObjects) === sourceObjectDestination(targetObjects)) {
    throw new Error("Choose a different PostgreSQL database and object bucket.");
  }

  const binaries = await installationDataBinaries(installation, [...new Set(["postgres" as const, ...managedServices])]);
  const directory = await mkdtemp(join(tmpdir(), "document-extraction-move-"));
  const sourceStore = installationObjectStore(sourceObjects);
  const history = installationMoveHistoryPath(installation.configFile, id);
  let switched = false;
  let copiesPending = false;

  try {
    const serviceCa = serviceCaFile ? await readFile(serviceCaFile, "utf8") : undefined;
    await startManagedServices(targetConfig, binaries);
    await checkServiceConnections(targetConfig);
    await withPostgresDataOperation(sourceUrl, async (original) => {
      await requireFinishedServicesCaRotation(original);

      if (!await original.get("SELECT 1 FROM installation_runtime WHERE singleton AND retired_at IS NULL")) {
        throw new Error("The source installation already moved.");
      }

      await discardMoveCopies(original, installation, sourceConfiguration, signal);

      await withPostgresDataOperation(targetUrl, async (destination) => {
        const namespace = await installationObjectNamespace(original);
        const prefix = sourceObjects.prefix + namespace + "/";

        const identity = createHmac("sha256", modelCredentialKey).update(JSON.stringify([
          "installation-data-move", namespace, sourceObjectDestination(sourceObjects),
          managedServices.includes("objects") ? "managed" : sourceObjectDestination(targetObjects),
        ])).digest("hex");

        const targetStore = {
          ...installationObjectStore(targetObjects, identity),
          ...createS3MoveObjectAccess(targetObjects, identity),
        };

        const preparation = await inspectMovePostgresDestination(destination, identity);

        for await (const { key } of targetStore.list(prefix)) {
          await targetStore.verifyOwnership(key);
        }

        const inventory = await installationObjectInventory(sourceStore, prefix);
        const database = await original.get<{ bytes: string }>("SELECT pg_database_size(current_database())::text AS bytes");
        const bytes = Number(database?.bytes ?? 0);
        let objectBytes = 0;

        for (const object of inventory.values()) objectBytes += object.size;
        const rate = await measureInstallationObjectCopy(sourceStore, targetStore, prefix, directory, signal);
        const seconds = Math.max(1, Math.ceil(bytes / rate));

        prompt.say(`PostgreSQL ${title(bytes)}. Object storage ${inventory.size} objects, ${title(objectBytes)}.`);
        prompt.say(`Measured transfer rate ${title(rate)}/s. Estimated maintenance starts at ${seconds} seconds for PostgreSQL, plus active work and changed objects.`);

        if ((await prompt.ask("Move installation data? [y/N]")).trim().toLowerCase() !== "y") return;
        signal.throwIfAborted();

        let maintenance = false;

        try {
          if (preparation === "empty") await claimMovePostgresDestination(destination, identity);

          if (preparation !== "ready") {
            await migratePostgresInstallation(targetUrl, auth.secret, machineConfigurationEnvironment(), {
              afterMigrate: initializeMovePostgresDestination,
            });
          }

          const peers = new Map<string, string>();
          const peerUrl = machineAddress && networkPostgres ? managedPostgresNetworkUrl(targetUrl, machineAddress) : undefined;

          await original.transaction(async (tx) => {
            // Serialize the preflight roster with stale-machine cleanup.
            await tx.get("SELECT 1 FROM installation_runtime WHERE singleton FOR UPDATE");

            const registered = await tx.all<{ id: string; address: string | null }>(`
              SELECT m.id, host(COALESCE(m.machine_address, j.peer)) AS address FROM machines m
              LEFT JOIN machine_joins j ON j.id = m.id ORDER BY m.id
            `);

            if (!registered.some((entry) => entry.id === machine)) throw new Error("Start this installation before moving its data.");

            if (peerUrl) {
              for (const entry of registered) {
                if (entry.id === machine) continue;

                if (!entry.address) throw new Error(`Configure a machine-to-machine address on machine ${entry.id} before moving data.`);
                peers.set(entry.id, entry.address);
              }

              await reconcileManagedPostgresAccess(destination, serviceState, () => reloadManagedPostgres(serviceState), [...peers.values()]);
            }

            await tx.run("DELETE FROM installation_relocations WHERE NOT published");

            for (const entry of registered) {
              const owner = entry.id === machine;
              const data = { ...settings };

              data.DOCUMENT_EXTRACTION_MANAGED_SERVICES = owner ? managedServices.join(",") : "";

              if (owner && managedServices.length) data.DOCUMENT_EXTRACTION_SERVICE_STATE_DIR = serviceState;

              if (!owner) {
                delete data.DOCUMENT_EXTRACTION_SERVICE_CA_FILE;

                if (peerUrl) data.DOCUMENT_EXTRACTION_POSTGRES_URL = peerUrl.href;

                data.DOCUMENT_EXTRACTION_JOINED_MANAGED_POSTGRES = String(networkPostgres);
                data.DOCUMENT_EXTRACTION_JOINED_MANAGED_OBJECTS = String(networkObjects);
              }

              await stageInstallationRelocation(tx, entry.id, {
                id, oldPostgresUrl: sourceUrl.href, data, serviceCa: owner ? undefined : serviceCa,
              }, modelCredentialKey);
            }
          });
          await verifyDestinationReachability(original, signal);
          const vault = installationMoveHistoryVault(modelCredentialKey);

          const destinationSettings = {
            ...dataConfigurationValues(settings), DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: serviceState, MOVE_OBJECT_IDENTITY: identity,
          };

          if (machineAddress) Object.assign(destinationSettings, { DOCUMENT_EXTRACTION_MACHINE_ADDRESS: machineAddress });
          const destinationRecord = vault.encrypt(id, renderInstallerConfiguration("", destinationSettings));

          copiesPending = true;
          await original.transaction(async (tx) => {
            await tx.get("SELECT 1 FROM installation_runtime WHERE singleton FOR UPDATE");
            await tx.run("INSERT INTO installation_move_copies (singleton, relocation_id, destination) VALUES (true, $1, $2)", id, destinationRecord);
          });
          await checkpoint?.("copies-recorded");
          prompt.say("Copying objects while the installation stays online…");

          const copied = await copyInstallationObjects(sourceStore, targetStore, inventory, directory, signal);
          await checkpoint?.("objects-copied");
          const machines = await maintenanceBarrier(original, id, machine);

          maintenance = true;
          prompt.say("Maintenance started. Waiting for registered machines and active work…");
          await awaitMaintenance(original, id, machines, signal);

          const databaseInventory = await (async () => {
            await using exported = await openPostgresExportSnapshot(sourceUrl);
            const rows = await installationTableCounts(exported.db);

            await restoreInstallationPostgres(binaries, targetUrl, destination,
              dumpInstallationPostgres(join(binaries, "postgres/bin"), sourceUrl, exported.snapshot, signal), signal, true);
            verifyInstallationTableCounts(rows, await installationTableCounts(destination));

            return await captureInstallationDatabaseInventory(exported.db, destination);
          })();

          prompt.say("PostgreSQL copied. Verifying objects…");
          await reconcileInstallationObjects(sourceStore, targetStore, prefix, copied, directory, signal);
          await destination.transaction(async (tx) => {
            await tx.run("UPDATE source_storage_installation SET destination = $1 WHERE singleton = 1", sourceObjectDestination(targetObjects));
            await tx.run("DELETE FROM installation_relocations");
            await tx.run("DELETE FROM installation_relocation_receipts");
            await tx.run("DELETE FROM installation_move_copies");
            await tx.run("DELETE FROM installation_retirement_attempts");
            // Rotation receipts and trust belong to the old service endpoints.
            await tx.run("DELETE FROM service_ca_confirmations");
            await tx.run("DELETE FROM service_ca_rotation");
            await tx.run("DELETE FROM relocated_postgres_peers WHERE revoked_at IS NULL");
            await tx.run("UPDATE machines SET managed_postgres_peer = NULL WHERE managed_postgres_peer IS NOT NULL");

            for (const [id, peer] of peers) {
              await tx.run("INSERT INTO relocated_postgres_peers (machine_id, peer, admitted) VALUES ($1, $2, true)", id, peer);
              await tx.run("UPDATE machines SET managed_postgres_peer = $2 WHERE id = $1", id, peer);
            }

            await tx.run(`INSERT INTO installation_relocation_receipts (machine_id, relocation_id)
              SELECT id, $1 FROM machines WHERE id = ANY($2::uuid[])`, id, machines.map((entry) => entry.id));
            await recordMovePostgresChanges(tx);
          });

          if (networkPostgres) {
            await reconcileManagedPostgresAccess(destination, serviceState, () => reloadManagedPostgres(serviceState));
          }

          const previous = dataConfigurationValues({
            ...parseConfigurationValues(await readFile(installation.configFile, "utf8")),
            DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: sourceConfiguration.serviceStateDirectory,
          });

          if (sourceConfiguration.machineAddress) {
            previous.DOCUMENT_EXTRACTION_MACHINE_ADDRESS = sourceConfiguration.machineAddress;

            if (sourceConfiguration.managedServices.length) {
              previous.DOCUMENT_EXTRACTION_SERVICE_CA_FILE = sourceConfiguration.serviceCaFile;
            }
          }

          const record = { installation: namespace, inventory: databaseInventory, previous, nextPostgresUrl: targetUrl.href };
          await sourceStore.put({
            key: retirementObjectKey(sourceObjects.prefix, id), file: new Blob([id]), mimeType: "text/plain",
          });
          await original.run("INSERT INTO installation_retirement_attempts (relocation_id) VALUES ($1)", id);
          await writePrivateFile(history, vault.encrypt(id, JSON.stringify(record)));
          await checkpoint?.("retirement-recorded");
          signal.throwIfAborted();
          // If COMMIT loses its response, leave both sides intact unless the
          // source confirms that the switch never committed.
          switched = true;

          try {
            await original.transaction(async (tx) => {
              await tx.run("UPDATE installation_runtime SET retired_at = clock_timestamp() WHERE maintenance_id = $1", id);
              await tx.run("UPDATE installation_relocations SET published = true WHERE reachable");
              await tx.run("UPDATE installation_retirement_attempts SET published_at = clock_timestamp() WHERE relocation_id = $1", id);
              await tx.run("DELETE FROM installation_move_copies WHERE relocation_id = $1", id);

              for (const entry of machines) await postgresEventPublisher(tx)({ kind: "relocation", machineId: entry.id });
            });
          } catch (error) {
            switched = Boolean(await original.get("SELECT 1 FROM installation_runtime WHERE maintenance_id = $1 AND retired_at IS NOT NULL", id));
            throw error;
          }

          await checkpoint?.("published");
          const deadline = Date.now() + 10 * 60_000;
          let reported = "";

          while (await destination.get("SELECT 1 FROM installation_runtime WHERE singleton AND maintenance_id = $1", id)) {
            const pending = (await pendingRelocationMachines(destination, id)).map(({ machine_id }) => machine_id).join(", ");

            if (pending && pending !== reported) {
              prompt.say(`Switch published. Waiting for machines: ${pending}`);
              prompt.say("Redeploy environment-configured machines. For a lost machine, fence its access to both service sets and run remove-machine <id> --confirm-access-revoked on the destination.");
            }

            reported = pending;

            if (Date.now() >= deadline) throw new Error("The switch remains published. Reconnect or retire the pending machines on the destination.");
            await wait(500, undefined, { signal });
          }

          await original.run("DELETE FROM installation_relocations");
          prompt.say("Maintenance ended. All machine receipts were settled.");
          prompt.say("The previous services were retained. Use document-extraction move-data --finish to delete their data.");

          const environment = {
            DOCUMENT_EXTRACTION_STATE_DIR: installation.state, DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: serviceState,
            ...settings, DOCUMENT_EXTRACTION_MACHINE_ADDRESS: machineAddress, BETTER_AUTH_SECRET: auth.secret, MODEL_CREDENTIAL_KEY: modelCredentialKey.toString("hex"),
          };

          await writeInstallationRecoveryKit({
            db: destination, prompt, defaultPath: "", environment, optional: true,
          });
        } finally {
          if (!switched) {
            if (copiesPending) {
              await discardMoveCopies(original, installation, sourceConfiguration, new AbortController().signal);
              copiesPending = false;
            }

            await original.transaction(async (tx) => {
              await tx.run("DELETE FROM installation_relocations WHERE NOT published");

              if (maintenance) {
                await tx.run("UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL WHERE maintenance_id = $1 AND retired_at IS NULL", id);
              }
            });
            await rm(history, { force: true });
            await original.run("DELETE FROM installation_retirement_attempts WHERE relocation_id = $1", id);
            await sourceStore.delete(retirementObjectKey(sourceObjects.prefix, id));
          }
        }
      });
    });
  } finally {
    if (!switched && !copiesPending && managedServices.length) {
      await stopManagedServices(serviceState, managedServices);
      await rm(serviceState, { recursive: true, force: true });
    }

    await rm(directory, { recursive: true, force: true });
  }
}
