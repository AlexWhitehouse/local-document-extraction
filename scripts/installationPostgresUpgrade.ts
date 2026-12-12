import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { postgresEventPublisher } from "../backend/src/installationEvents";
import { type LocalConfiguration, readLocalConfiguration } from "../backend/src/localConfiguration";
import { writePrivateFile } from "../backend/src/localConfigurationFile";
import { hasFilesystemErrorCode } from "../backend/src/localStatePaths";
import { postgresAdminUser } from "../backend/src/managedPostgresAccess";
import { createPostgresMaintenanceDatabase, withPostgresDataOperation, type PostgresDatabase } from "../backend/src/postgresConnection";
import { isJsonObject, isNumber, isString, parseJson } from "../shared/json";
import { exportInstallationDataUnderLock } from "./installationExport";
import { askArchivePassphrase } from "./installationRecovery";
import { createSetupTerminal, setupQuestions } from "./installerConfiguration";
import {
  parseInstallation, POSTGRES_UPGRADE_INCOMPLETE_FILE, runApplicationCommand, UPGRADE_INCOMPLETE_FILE, type Installation,
} from "./manageInstallation";
import { installManagedBinaries, MANAGED_POSTGRES_MAJOR, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import { stopManagedServices } from "./managedServiceProcesses";
import { initializeManagedPostgresCluster, startManagedServices } from "./managedServices";
import { rollBackPostgresUpgradeSwitch, switchPostgresUpgrade } from "./postgresUpgradeSwitch";

const retainedFile = "postgres-upgrade-retained.json";

type UpgradeJournal = {
  state: string; output: string; previousMajor: number; id: string; releaseSha: string; phase: "preparing" | "switching" | "committed"; renamed: number;
};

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
    if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;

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

  const paths = upgradePaths(installation.root, configuration.serviceStateDirectory);
  const pending = await readUpgradeJournal(paths.inProgress, installation, configuration.serviceStateDirectory);

  if (pending) return pending.previousMajor;
  const current = await clusterMajor(paths.data);

  if (current !== undefined && current > MANAGED_POSTGRES_MAJOR) {
    throw new Error(`Managed PostgreSQL ${current} is newer than the release's PostgreSQL ${MANAGED_POSTGRES_MAJOR}. Downgrades require a compatible export and restore.`);
  }

  return current === MANAGED_POSTGRES_MAJOR ? undefined : current;
}

async function readUpgradeJournal(path: string, installation: Installation, state: string): Promise<UpgradeJournal | undefined> {
  if (!await entry(path)) return undefined;
  const value = parseJson(await readFile(path, "utf8"));

  if (!isJsonObject(value) || value.state !== state || !isString(value.output) ||
    !isNumber(value.previousMajor) || value.previousMajor >= MANAGED_POSTGRES_MAJOR ||
    !isString(value.id) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.id) ||
    !isNumber(value.renamed) || (value.phase !== "preparing" && value.phase !== "switching" && value.phase !== "committed")) {
    throw new Error(`The PostgreSQL upgrade recovery record is invalid or from an older installer. See ${path} for the fallback export.`);
  }

  if (value.releaseSha !== installation.sha256) throw new Error("Rerun the installer for the same release to resume the PostgreSQL upgrade.");

  return {
    state, output: value.output, previousMajor: value.previousMajor, id: value.id,
    releaseSha: installation.sha256, phase: value.phase, renamed: value.renamed,
  };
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
    // A receipt with the operation ID in both fields keeps old releases from
    // automatically clearing the write barrier if the installer exits.
    await tx.run("INSERT INTO installation_relocation_receipts (machine_id, relocation_id, confirmed_at) VALUES ($1, $1, clock_timestamp())", id);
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
  await withPostgresDataOperation(postgresUrl, (db) => db.transaction(async (tx) => {
    await tx.run("UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL WHERE maintenance_id = $1 AND retired_at IS NULL", id);
    await tx.run("DELETE FROM installation_relocation_receipts WHERE machine_id = $1 AND relocation_id = $1", id);
  }));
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

function upgradeStage(paths: ReturnType<typeof upgradePaths>, id: string) {
  return { stage: join(paths.directory, `upgrade-${id}`), binaryStage: join(paths.binaries, `.postgres-upgrade-${id}`) };
}

async function clearUpgradeStage(paths: ReturnType<typeof upgradePaths>, id: string) {
  for (const directory of Object.values(upgradeStage(paths, id))) await rm(directory, { recursive: true, force: true });
}

async function recoverUpgrade(
  installation: Installation, configuration: LocalConfiguration, paths: ReturnType<typeof upgradePaths>, journal: UpgradeJournal, postgresUrl: URL,
) {
  await stopManagedServices(journal.state, configuration.managedServices);

  if (journal.phase !== "committed") await rollBackPostgresUpgradeSwitch(paths);
  const expected = journal.phase === "committed" ? MANAGED_POSTGRES_MAJOR : journal.previousMajor;

  if (await clusterMajor(paths.data) !== expected) {
    throw new Error(`The retained PostgreSQL cluster is incomplete. The recovery record names the export at ${journal.output}.`);
  }

  const localOnly = { ...configuration, machineAddress: undefined, managedServices: ["postgres" as const] };

  await startManagedServices(localOnly, paths.binaries);
  await endMaintenance(postgresUrl, journal.id);
  await stopManagedServices(journal.state, configuration.managedServices);
  await clearUpgradeStage(paths, journal.id);

  if (journal.phase === "committed") {
    await rename(paths.inProgress, paths.retained);
  } else {
    await rm(paths.inProgress, { force: true });
    await rm(join(installation.root, UPGRADE_INCOMPLETE_FILE), { force: true });
    console.error("The previous PostgreSQL cluster, binaries and application release are ready to start.");
  }
}

export async function upgradeManagedPostgres({
  installation, configuration, previousMajor, assetsDirectory, releaseUrl,
}: {
  installation: Installation; configuration: LocalConfiguration; previousMajor: number; assetsDirectory?: string; releaseUrl?: string;
}) {
  const { postgresUrl, serviceStateDirectory: state } = configuration;

  if (!postgresUrl) throw new Error("Managed PostgreSQL requires a connection URL.");
  const paths = upgradePaths(installation.root, state);
  const interrupted = await readUpgradeJournal(paths.inProgress, installation, state);

  if (interrupted) {
    await recoverUpgrade(installation, configuration, paths, interrupted, postgresUrl);

    if (interrupted.phase === "committed") return;
  }

  for (const path of [paths.oldData, paths.oldPostgres, paths.retained]) {
    if (await entry(path)) throw new Error("Run document-extraction update --finish-postgres-upgrade before another major upgrade.");
  }

  if (!(await entry(paths.postgres))?.isDirectory()) throw new Error("Previous managed PostgreSQL binaries are missing.");
  const passphrase = await preUpgradeExportPassphrase();
  const id = crypto.randomUUID();
  const output = join(installation.state, `before-postgres-${previousMajor}-to-${MANAGED_POSTGRES_MAJOR}-${id}.dxa`);
  const localOnly = { ...configuration, machineAddress: undefined, managedServices: ["postgres" as const] };
  const upgradeMarker = join(installation.root, UPGRADE_INCOMPLETE_FILE);
  const { stage, binaryStage } = upgradeStage(paths, id);
  const journal: UpgradeJournal = { state, output, previousMajor, id, releaseSha: installation.sha256, phase: "preparing", renamed: 0 };
  const saveJournal = () => writePrivateFile(paths.inProgress, `${JSON.stringify(journal)}\n`);

  try {
    await saveJournal();
    // The previous release's launcher also checks the general update marker.
    await writePrivateFile(upgradeMarker, `${JSON.stringify({ release: installation.release, backup: output, state })}\n`);
    await startManagedServices(configuration, paths.binaries);

    const checksums = await withPostgresDataOperation(postgresUrl, async (db) => {
      await mkdir(binaryStage, { mode: 0o700 });
      await installManagedBinaries(["postgres"], binaryStage, {
        manifest: join(installation.release, SERVICE_ASSET_MANIFEST), assetsDirectory, releaseUrl,
      });

      const settings = await db.get<{ data_checksums: string }>("SHOW data_checksums");

      if (settings?.data_checksums !== "on" && settings?.data_checksums !== "off") {
        throw new Error("Could not read PostgreSQL's data checksum setting.");
      }

      console.log("Waiting for machines to drain for the PostgreSQL upgrade.");
      await enterMaintenance(db, id);
      await exportInstallationDataUnderLock(db, configuration, join(paths.binaries, "postgres/bin"), output, passphrase);
      console.log(`Pre-upgrade export: ${output}`);

      return settings.data_checksums === "on";
    }, () => stopManagedServices(state, ["postgres"]));

    await mkdir(stage, { mode: 0o700 });
    const newData = join(stage, "data");
    await mkdir(newData, { mode: 0o700 });
    const newPostgres = join(binaryStage, "postgres");

    await copyCluster({
      workspace: stage, oldData: paths.data, newData, oldBin: join(paths.postgres, "bin"), newBin: join(newPostgres, "bin"), checksums,
    });

    journal.phase = "switching";
    await saveJournal();
    await switchPostgresUpgrade(paths, newData, newPostgres, async (renamed) => {
      journal.renamed = renamed;
      await saveJournal();
    });
    // Keep the new cluster private until the new schema release and maintenance state are both committed.
    await startManagedServices(localOnly, paths.binaries);
    runApplicationCommand(installation, "backend/src/migrate.ts");
    journal.phase = "committed";
    await saveJournal();
    await endMaintenance(postgresUrl, id);
    await stopManagedServices(state, configuration.managedServices);
    await clearUpgradeStage(paths, id);
    await rename(paths.inProgress, paths.retained);
  } catch (error) {
    if (await entry(paths.inProgress)) {
      try {
        const persisted = await readUpgradeJournal(paths.inProgress, installation, state);

        if (persisted) await recoverUpgrade(installation, configuration, paths, persisted, postgresUrl);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError], `PostgreSQL upgrade recovery could not finish. Rerun the same update. See ${paths.inProgress} for the fallback export. ${String(rollbackError)}`,
          { cause: rollbackError },
        );
      }
    }

    throw error;
  } finally {
    await stopManagedServices(state, configuration.managedServices).catch((error) => {
      console.error("Could not stop managed services after the PostgreSQL upgrade.", error);
    });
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
