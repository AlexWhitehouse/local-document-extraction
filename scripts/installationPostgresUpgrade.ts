import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { postgresEventPublisher } from "../backend/src/installationEvents";
import { type LocalConfiguration, readLocalConfiguration } from "../backend/src/localConfiguration";
import { postgresAdminUser } from "../backend/src/managedPostgresAccess";
import { createPostgresMaintenanceDatabase, withPostgresDataOperation, type PostgresDatabase } from "../backend/src/postgresConnection";
import { isJsonObject, isNumber, isString, parseJson } from "../shared/json";
import { exportInstallationDataUnderLock } from "./installationExport";
import { askArchivePassphrase } from "./installationRecovery";
import { createSetupTerminal, setupQuestions } from "./installerConfiguration";
import {
  hasSystemErrorCode, parseInstallation, POSTGRES_UPGRADE_INCOMPLETE_FILE, runApplicationCommand,
  UPGRADE_INCOMPLETE_FILE, writePrivateFile, type Installation,
} from "./manageInstallation";
import { installManagedBinaries, MANAGED_POSTGRES_MAJOR, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import { stopManagedServices } from "./managedServiceProcesses";
import { initializeManagedPostgresCluster, startManagedServices } from "./managedServices";

const retainedFile = "postgres-upgrade-retained.json";

function upgradePaths(root: string, state: string) {
  const directory = join(state, "services/postgres");
  const binaries = join(root, "service-binaries");

  return {
    directory, binaries,
    data: join(directory, "data"),
    postgres: join(binaries, "postgres"),
    oldData: join(directory, "data-before-upgrade"),
    oldPostgres: join(binaries, "postgres-before-upgrade"),
    inProgress: join(root, POSTGRES_UPGRADE_INCOMPLETE_FILE),
    retained: join(root, retainedFile),
  };
}

async function entry(path: string) {
  return await lstat(path).catch((error) => {
    if (!hasSystemErrorCode(error, "ENOENT")) throw error;

    return undefined;
  });
}

async function clusterMajor(data: string) {
  const info = await entry(data);

  if (!info) return undefined;
  const version = await entry(join(data, "PG_VERSION"));

  if (!info.isDirectory() || !version?.isFile()) throw new Error(`Invalid managed PostgreSQL cluster at ${data}.`);
  const value = (await readFile(join(data, "PG_VERSION"), "utf8")).trim();
  const major = Number(value);

  if (!/^\d+$/.test(value) || !Number.isSafeInteger(major)) throw new Error(`Invalid PG_VERSION at ${data}.`);

  return major;
}

export async function postgresMajorToUpgrade(installation: Installation, configuration: LocalConfiguration, metadata: string) {
  const release = await entry(metadata) ? parseJson(await readFile(metadata, "utf8")) : undefined;
  const major = isJsonObject(release) ? release.postgresMajor : undefined;

  if (major !== undefined && major !== MANAGED_POSTGRES_MAJOR) {
    throw new Error("Release metadata does not match the bundled PostgreSQL major.");
  }

  if (!configuration.managedServices.includes("postgres")) {
    if (configuration.joinedManagedPostgres && configuration.postgresUrl) {
      const connection = createPostgresMaintenanceDatabase(configuration.postgresUrl);

      try {
        const state = await connection.db.get<{ maintenance: boolean; major: number }>(
          "SELECT maintenance, current_setting('server_version_num')::int / 10000 AS major FROM installation_runtime WHERE singleton",
        );

        if (!state || state.maintenance || state.major !== MANAGED_POSTGRES_MAJOR) {
          throw new Error("Update PostgreSQL on the managed services host to this release before updating this machine.");
        }
      } finally {
        await connection.close();
      }
    }

    return undefined;
  }

  const current = await clusterMajor(upgradePaths(installation.root, configuration.serviceStateDirectory).data);

  if (current !== undefined && current > MANAGED_POSTGRES_MAJOR) {
    throw new Error(`Managed PostgreSQL ${current} is newer than the release's PostgreSQL ${MANAGED_POSTGRES_MAJOR}. Downgrades require a compatible export and restore.`);
  }

  return current === MANAGED_POSTGRES_MAJOR ? undefined : current;
}

async function preUpgradeExportPassphrase() {
  const prompt = createSetupTerminal();

  try {
    prompt.say("Choose a passphrase for the encrypted export required before upgrading PostgreSQL.");

    return await askArchivePassphrase(prompt, true);
  } finally {
    prompt.close();
  }
}

async function enterMaintenance(db: PostgresDatabase, id: string) {
  await db.transaction(async (tx) => {
    const changed = await tx.run(`
      UPDATE installation_runtime SET maintenance = true, maintenance_id = $1
      WHERE singleton AND NOT maintenance AND retired_at IS NULL
    `, id);

    if (!changed) throw new Error("The installation is already in maintenance or has retired services.");
    const machines = await tx.all<{ id: string }>("SELECT id FROM machines WHERE NOT draining");

    for (const { id: machineId } of machines) await postgresEventPublisher(tx)({ kind: "relocation", machineId });
  });

  const deadline = Date.now() + 10 * 60_000;

  while (Date.now() < deadline) {
    const status = await db.get<{ busy: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM machines WHERE NOT draining AND last_seen_at >= clock_timestamp() - interval '45 seconds'
          AND maintenance_ack IS DISTINCT FROM $1
      )
        OR EXISTS (SELECT 1 FROM jobs WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM document_packets WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM workspace_deletion_intents WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM document_deletion_jobs WHERE lease_expires_at > clock_timestamp())
        OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE claim_expires_at > clock_timestamp()) AS busy
    `, id);

    if (status && !status.busy) return;
    await Bun.sleep(250);
  }

  throw new Error("The registered machines did not finish their active work within ten minutes.");
}

async function endMaintenance(postgresUrl: URL, id: string) {
  await withPostgresDataOperation(postgresUrl, (db) => db.run(
    "UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL WHERE maintenance_id = $1 AND retired_at IS NULL",
    id,
  ));
}

async function copyCluster(inputs: {
  workspace: string; oldData: string; newData: string; oldBin: string; newBin: string; checksums: boolean;
}) {
  const { workspace, oldData, newData, oldBin, newBin, checksums } = inputs;
  const configured = (await readFile(join(oldData, "postgresql.conf"), "utf8")).match(/^port = (\d+)$/gm)?.at(-1);
  await initializeManagedPostgresCluster(newData, newBin, configured ? Number(configured.slice(7)) : 5432, checksums);
  const socket = await mkdtemp("/tmp/de-pg-upgrade-");

  try {
    const result = spawnSync(join(newBin, "pg_upgrade"), [
      "--copy", "--old-datadir", oldData, "--new-datadir", newData, "--old-bindir", oldBin, "--new-bindir", newBin,
      "--socketdir", socket, "--username", postgresAdminUser(),
      "--old-options", "-c listen_addresses='' -c ssl=off", "--new-options", "-c listen_addresses='' -c ssl=off",
    ], { cwd: workspace, env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: "inherit" });

    if (result.status !== 0) {
      const log = join(inputs.newData, "pg_upgrade_output.d");
      const diagnostics = join(workspace, "..", `upgrade-diagnostics-${crypto.randomUUID()}`);

      if (await entry(log)) {
        await rename(log, diagnostics);
        console.error(`PostgreSQL upgrade logs: ${diagnostics}`);
      }

      throw new Error("pg_upgrade failed.", { cause: result.error });
    }
  } finally {
    await rm(socket, { recursive: true, force: true });
  }

  for (const file of ["pg_hba.conf", "pg_ident.conf"]) await copyFile(join(oldData, file), join(newData, file));
}

export async function upgradeManagedPostgres({
  installation, configuration, previousMajor, assetsDirectory, releaseUrl,
}: {
  installation: Installation; configuration: LocalConfiguration; previousMajor: number; assetsDirectory?: string; releaseUrl?: string;
}) {
  const { postgresUrl, serviceStateDirectory: state } = configuration;

  if (!postgresUrl) throw new Error("Managed PostgreSQL requires a connection URL.");
  const paths = upgradePaths(installation.root, state);

  for (const path of [paths.oldData, paths.oldPostgres, paths.retained]) {
    if (await entry(path)) throw new Error("Run document-extraction update --finish-postgres-upgrade before another major upgrade.");
  }

  if (!(await entry(paths.postgres))?.isDirectory()) throw new Error("Previous managed PostgreSQL binaries are missing.");
  const passphrase = await preUpgradeExportPassphrase();
  const id = crypto.randomUUID();
  const output = join(installation.state, `before-postgres-${previousMajor}-to-${MANAGED_POSTGRES_MAJOR}-${id}.dxa`);
  const localOnly = { ...configuration, machineAddress: undefined, managedServices: ["postgres" as const] };
  const upgradeMarker = join(installation.root, UPGRADE_INCOMPLETE_FILE);
  let stage: string | undefined;
  let binaryStage: string | undefined;
  let upgradeRecorded = false;

  try {
    await startManagedServices(configuration, paths.binaries);

    const checksums = await withPostgresDataOperation(postgresUrl, async (db) => {
      await exportInstallationDataUnderLock(db, configuration, join(paths.binaries, "postgres/bin"), output, passphrase);
      console.log(`Pre-upgrade export: ${output}`);

      binaryStage = await mkdtemp(join(paths.binaries, ".postgres-upgrade-"));
      await installManagedBinaries(["postgres"], binaryStage, {
        manifest: join(installation.release, SERVICE_ASSET_MANIFEST), assetsDirectory, releaseUrl,
      });

      const settings = await db.get<{ data_checksums: string }>("SHOW data_checksums");

      if (settings?.data_checksums !== "on" && settings?.data_checksums !== "off") {
        throw new Error("Could not read PostgreSQL's data checksum setting.");
      }

      await writePrivateFile(paths.inProgress, `${JSON.stringify({ state, output, previousMajor, id })}\n`);
      upgradeRecorded = true;
      // The previous release's launcher also checks the general update marker.
      await writePrivateFile(upgradeMarker, `${JSON.stringify({ release: installation.release, backup: output, state })}\n`);
      console.log("Waiting for machines to drain for the PostgreSQL upgrade.");
      await enterMaintenance(db, id);

      return settings.data_checksums === "on";
    }, () => stopManagedServices(state, ["postgres"]));

    if (!binaryStage) throw new Error("PostgreSQL upgrade binaries were not staged.");
    stage = await mkdtemp(join(paths.directory, "upgrade-"));
    const newData = join(stage, "data");
    await mkdir(newData, { mode: 0o700 });
    const newPostgres = join(binaryStage, "postgres");

    await copyCluster({
      workspace: stage, oldData: paths.data, newData, oldBin: join(paths.postgres, "bin"), newBin: join(newPostgres, "bin"), checksums,
    });

    await rename(paths.data, paths.oldData);
    await rename(newData, paths.data);
    await rename(paths.postgres, paths.oldPostgres);
    await rename(newPostgres, paths.postgres);
    // Keep the new cluster private until the new schema release and maintenance state are both committed.
    await startManagedServices(localOnly, paths.binaries);
    runApplicationCommand(installation, "backend/src/migrate.ts");
    await endMaintenance(postgresUrl, id);
    await stopManagedServices(state, configuration.managedServices);
    await rename(paths.inProgress, paths.retained);
  } catch (error) {
    if (upgradeRecorded) {
      try {
        await stopManagedServices(state, ["postgres"]);

        if (await entry(paths.oldData)) {
          await rm(paths.data, { recursive: true, force: true });
          await rename(paths.oldData, paths.data);
        }

        if (await entry(paths.oldPostgres)) {
          await rm(paths.postgres, { recursive: true, force: true });
          await rename(paths.oldPostgres, paths.postgres);
        }

        await startManagedServices(localOnly, paths.binaries);
        await endMaintenance(postgresUrl, id);
        await stopManagedServices(state, configuration.managedServices);
        await rm(paths.inProgress, { force: true });
        await rm(upgradeMarker, { force: true });
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError], `PostgreSQL upgrade and rollback failed. Restore the pre-upgrade export at ${output}. ${String(rollbackError)}`,
          { cause: rollbackError },
        );
      }

      console.error("The previous PostgreSQL cluster, binaries and application release are ready to start.");
    }

    throw error;
  } finally {
    await stopManagedServices(state, configuration.managedServices).catch((error) => {
      console.error("Could not stop managed services after the PostgreSQL upgrade.", error);
    });

    for (const directory of [stage, binaryStage]) {
      if (directory) await rm(directory, { recursive: true, force: true }).catch((error) => {
        console.error(`Could not remove the PostgreSQL upgrade staging directory ${directory}.`, error);
      });
    }
  }

  console.log(`Previous PostgreSQL cluster retained at ${paths.oldData}. Run document-extraction update --finish-postgres-upgrade to delete it.`);
}

async function finishPostgresUpgrade(installation: Installation) {
  const record = join(installation.root, retainedFile);

  if (await entry(join(installation.root, UPGRADE_INCOMPLETE_FILE)) || await entry(join(installation.root, POSTGRES_UPGRADE_INCOMPLETE_FILE))) {
    throw new Error("Complete the installation update before deleting previous PostgreSQL data.");
  }

  if (!await entry(record)) {
    console.log("No previous PostgreSQL upgrade data is recorded.");

    return;
  }

  const value = parseJson(await readFile(record, "utf8"));

  if (!isJsonObject(value) || !isString(value.state) || !isString(value.output) ||
      !isNumber(value.previousMajor) || value.previousMajor >= MANAGED_POSTGRES_MAJOR) {
    throw new Error("The previous PostgreSQL upgrade record is invalid.");
  }

  const { oldData, oldPostgres } = upgradePaths(installation.root, value.state);
  const prompt = createSetupTerminal();

  try {
    prompt.say(`Delete the retained PostgreSQL ${value.previousMajor} data and binaries at ${oldData} and ${oldPostgres}? The export at ${value.output} will be kept.`);

    if (!await setupQuestions(prompt).yesNo("Permanently delete previous PostgreSQL data?")) return;

    await rm(oldData, { recursive: true, force: true });
    await rm(oldPostgres, { recursive: true, force: true });
    await rm(record);
    prompt.say("Previous PostgreSQL data and binaries deleted.");
  } finally {
    prompt.close();
  }
}

if (import.meta.main) {
  try {
    const config = readLocalConfiguration();
    const path = process.argv[2];

    if (!path || !config.postgresUrl) throw new Error("Use document-extraction update --finish-postgres-upgrade.");
    await finishPostgresUpgrade(parseInstallation(await readFile(path, "utf8")));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
