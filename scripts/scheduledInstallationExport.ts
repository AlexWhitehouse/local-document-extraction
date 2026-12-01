import { createWriteStream } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isJsonObject, isString, parseJson } from "../shared/json";
import { type LocalConfiguration, type S3SourceStorageConfiguration, parseS3SourceStorageLocation } from "../backend/src/localConfiguration";
import { exportFolderAvailable, exportFolderMarker, installationExportTask } from "../backend/src/localScheduledExport";
import { InstallationDataOperationBusy, withPostgresDataOperation, type PostgresDatabase } from "../backend/src/postgresConnection";
import { postgresServerMajorSql, postgresTransferToolDirectory } from "../backend/src/postgresTransferTools";
import { uploadS3Archive } from "../backend/src/s3Client";
import { createS3SourceObjectStore, probeS3SourceStorage, SourceObjectMissingError } from "../backend/src/s3SourceObjectStore";
import { lockScheduledItem, type ScheduledItemClaim } from "../backend/src/scheduledTaskItem";
import { createWorkspaceCredentialVault } from "../backend/src/workspaceModelConfiguration";
import { readInstallationArchive } from "./installationArchive";
import { exportInstallationData } from "./installationExport";

type Target = { folder: string } | { bucket: S3SourceStorageConfiguration };

type Schedule = {
  destination_id: string;
  local_folder: string | null;
  encrypted_bucket: string | null;
  encrypted_passphrase: string;
  interval_seconds: number;
  daily_time: string | null;
  daily_time_zone: string | null;
  retain: number;
  next_run_at: Date;
};

function exportVault(key: Buffer | null | undefined, purpose: "passphrase" | "bucket") {
  return createWorkspaceCredentialVault({
    key: key ?? null,
    purpose: "installation-export-" + purpose,
    unavailable: () => new Error("Could not access the scheduled export credentials. Check MODEL_CREDENTIAL_KEY."),
  });
}

function parseBucket(raw: string) {
  const bucket = parseJson(raw);

  if (!isJsonObject(bucket) || !isString(bucket.bucket) || !isString(bucket.region) ||
      !isString(bucket.accessKeyId) || !isString(bucket.secretAccessKey)) {
    throw new Error("The scheduled export bucket configuration is invalid.");
  }

  const location = parseS3SourceStorageLocation({
    bucket: bucket.bucket, region: bucket.region, prefix: undefined,
    endpoint: isString(bucket.endpoint) ? bucket.endpoint : undefined, forcePathStyle: undefined,
  }, (field) => `Export bucket ${field}`);

  const result: S3SourceStorageConfiguration = {
    ...location, accessKeyId: bucket.accessKeyId, secretAccessKey: bucket.secretAccessKey,
  };

  if (isString(bucket.sessionToken)) result.sessionToken = bucket.sessionToken;

  return result;
}

function backupBucket(bucket: S3SourceStorageConfiguration, source: LocalConfiguration["objectStorage"], id: string) {
  if (bucket.bucket === source?.bucket) throw new Error("Choose a different bucket name from the installation bucket.");

  const result = { ...bucket, prefix: `document-extraction-exports/${id}/` };

  if (bucket.endpoint && bucket.endpoint === source?.endpoint && source.caFile) result.caFile = source.caFile;

  return result;
}

function readTarget(schedule: Schedule, configuration: LocalConfiguration): Target {
  if (schedule.local_folder) return { folder: schedule.local_folder };

  if (!schedule.encrypted_bucket) throw new Error("No export destination is configured.");

  const vault = exportVault(configuration.modelCredentialKey, "bucket");

  return { bucket: parseBucket(vault.decrypt(schedule.destination_id, schedule.encrypted_bucket)) };
}

async function probeFolder(folder: string, id: string) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(folder, ".export-probe-"));
  const marker = exportFolderMarker(folder, id);

  try {
    const probe = join(temporary, "write");
    await writeFile(probe, id, { flag: "wx", mode: 0o600 });
    await link(probe, join(temporary, "read"));

    if (await readFile(join(temporary, "read"), "utf8") !== id) throw new Error("Could not read back the test file.");

    if ((await readFile(marker, "utf8").catch(() => "")) !== id) {
      await writeFile(marker, id, { flag: "wx", mode: 0o600 });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

const selectSchedule = `
  SELECT s.*, t.next_run_at FROM installation_export_schedule s JOIN scheduled_tasks t ON t.name = s.task_name
`;

export async function saveExportSchedule(
  configuration: LocalConfiguration,
  { target, intervalSeconds, firstRun, retain, passphrase, dailyTime = null, dailyTimeZone = null }: {
    target: Target;
    intervalSeconds: number;
    firstRun: Date;
    retain: number;
    passphrase: string;
    dailyTime?: string | null;
    dailyTimeZone?: string | null;
  },
) {
  const { postgresUrl, modelCredentialKey, objectStorage } = configuration;

  if (!postgresUrl || !objectStorage) throw new Error("PostgreSQL and object storage must be configured.");

  await withPostgresDataOperation(postgresUrl, async (db) => {
    const current = await db.get<Schedule>(selectSchedule);
    const bucketVault = exportVault(modelCredentialKey, "bucket");
    let id: string = crypto.randomUUID();
    let bucket: string | null = null;

    if ("folder" in target) {
      if (current?.local_folder === target.folder && await exportFolderAvailable(target.folder, current.destination_id)) {
        id = current.destination_id;
      }

      await probeFolder(target.folder, id);
    } else {
      if (current?.encrypted_bucket) {
        const existing = parseBucket(bucketVault.decrypt(current.destination_id, current.encrypted_bucket));

        if (existing.endpoint === target.bucket.endpoint && existing.bucket === target.bucket.bucket) id = current.destination_id;
      }

      const destination = backupBucket(target.bucket, objectStorage, id);
      await probeS3SourceStorage(destination);

      // Retention needs ListBucket in addition to the installer's write/read/delete probe.
      await createS3SourceObjectStore(destination).list(destination.prefix).next();
      bucket = bucketVault.encrypt(id, JSON.stringify(target.bucket));
    }

    const passphraseCiphertext = exportVault(modelCredentialKey, "passphrase").encrypt(id, passphrase);

    await db.transaction(async (tx) => {
      await tx.run(`
        INSERT INTO scheduled_tasks (name, next_run_at) VALUES ($1, $2)
        ON CONFLICT (name) DO UPDATE SET next_run_at = EXCLUDED.next_run_at,
          claim_token = NULL, claimed_by = NULL, claim_expires_at = NULL
      `, installationExportTask, firstRun);
      await tx.run(`
        INSERT INTO installation_export_schedule
          (task_name, destination_id, local_folder, encrypted_bucket, encrypted_passphrase, interval_seconds, retain, daily_time, daily_time_zone)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (task_name) DO UPDATE SET
          destination_id = EXCLUDED.destination_id, local_folder = EXCLUDED.local_folder,
          encrypted_bucket = EXCLUDED.encrypted_bucket, encrypted_passphrase = EXCLUDED.encrypted_passphrase,
          interval_seconds = EXCLUDED.interval_seconds, retain = EXCLUDED.retain,
          daily_time = EXCLUDED.daily_time, daily_time_zone = EXCLUDED.daily_time_zone, configured_at = clock_timestamp(),
          last_success_at = CASE WHEN installation_export_schedule.destination_id = EXCLUDED.destination_id
            THEN installation_export_schedule.last_success_at END, last_run_failed = false
      `, installationExportTask, id, "folder" in target ? target.folder : null, bucket, passphraseCiphertext,
      intervalSeconds, retain, dailyTime, dailyTimeZone);
      await tx.run("DELETE FROM scheduled_task_items WHERE task_name = $1", installationExportTask);
    });
  });
}

export async function reportExportSchedule(db: PostgresDatabase, binaries: string) {
  const health = await db.get<{ last_success_at: Date | null; last_run_failed: boolean; overdue: boolean; major: number }>(`
    SELECT last_success_at, last_run_failed, ${postgresServerMajorSql} AS major,
      clock_timestamp() > COALESCE(last_success_at, configured_at) + 2.0 * interval_seconds * interval '1 second' AS overdue
    FROM installation_export_schedule
  `);

  if (!health) {
    console.log("Scheduled exports: disabled");

    return;
  }

  console.log(`Scheduled exports: ${health.last_success_at ? "last successful export " + health.last_success_at.toISOString() : "no successful export yet"}`);

  if (!postgresTransferToolDirectory(binaries, health.major)) {
    console.warn(`Warning: this machine cannot run scheduled exports without PostgreSQL ${health.major} client tools.`);
  }

  if (health.overdue) console.warn("Warning: the scheduled export is overdue (more than twice the configured interval).");

  if (health.last_run_failed) console.warn("Warning: the last scheduled export run failed. See the application log on the machine that ran it.");
}

async function finishRun(db: PostgresDatabase, claim: ScheduledItemClaim, schedule: Schedule, saved: boolean, failed: boolean) {
  await db.transaction(async (tx) => {
    if (!await lockScheduledItem(tx, "archive", claim)) return;

    await tx.run(`
      UPDATE installation_export_schedule SET
        last_success_at = CASE WHEN $2 THEN clock_timestamp() ELSE last_success_at END, last_run_failed = $3
      WHERE task_name = $1
    `, claim.taskName, saved, failed);
    await tx.run(`
      WITH daily AS (
        SELECT GREATEST((next_run_at AT TIME ZONE $6)::date + 1, (statement_timestamp() AT TIME ZONE $6)::date)
          + $5::time AS candidate
        FROM scheduled_tasks WHERE name = $1
      )
      UPDATE scheduled_tasks SET next_run_at = COALESCE(
        (candidate + CASE WHEN candidate AT TIME ZONE $6 <= statement_timestamp() THEN interval '1 day' ELSE interval '0' END) AT TIME ZONE $6,
        next_run_at + $2::double precision * interval '1 second' *
          GREATEST(1, 1 + floor(extract(epoch FROM statement_timestamp() - next_run_at) / $2::double precision))
      ),
        last_finished_at = CASE WHEN $3 THEN clock_timestamp() ELSE last_finished_at END
      FROM daily
      WHERE name = $1 AND claim_token = $4
    `, claim.taskName, schedule.interval_seconds, saved, claim.token, schedule.daily_time, schedule.daily_time_zone);
  });
}

function folderArchives(folder: string) {
  return {
    readExisting: async (name: string) => (await lstat(join(folder, name), { throwIfNoEntry: false }))?.isFile() ?? false,
    remove: async (name: string) => rm(join(folder, name), { force: true }),
    async *list() {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (entry.isFile()) yield entry.name;
      }
    },
  };
}

function bucketArchives(bucket: S3SourceStorageConfiguration) {
  const store = createS3SourceObjectStore(bucket);

  return {
    async readExisting(name: string, output: string, signal: AbortSignal) {
      let archive: Awaited<ReturnType<typeof store.open>>;

      try {
        archive = await store.open(bucket.prefix + name);
      } catch (error) {
        if (error instanceof SourceObjectMissingError) return false;
        throw error;
      }

      await pipeline(archive.stream(), createWriteStream(output, { flags: "wx", mode: 0o600 }), { signal });

      return true;
    },
    remove: (name: string) => store.delete(bucket.prefix + name),
    async *list() {
      for await (const item of store.list(bucket.prefix)) yield item.key.slice(bucket.prefix.length);
    },
  };
}

async function verifyExistingExport(path: string, passphrase: string, signal: AbortSignal) {
  const requiredEntries = new Set(["installation-export.json", "settings.json", "postgres.dump"]);

  await readInstallationArchive(path, passphrase, async (name, content) => {
    requiredEntries.delete(name);

    for await (const _ of content) signal.throwIfAborted();
  });
  signal.throwIfAborted();

  if (requiredEntries.size) throw new Error("The existing scheduled archive is missing installation data.");
}

async function pruneArchives(
  archives: Pick<ReturnType<typeof folderArchives>, "list" | "remove">, prefix: string, current: string, retain: number, signal: AbortSignal,
) {
  const names = [];
  const archiveName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.dxa$/;

  for await (const name of archives.list()) {
    signal.throwIfAborted();

    if (name.startsWith(prefix) && archiveName.test(name.slice(prefix.length))) names.push(name);
  }

  names.sort().reverse();

  const older = names.filter((name) => name !== current);

  for (const name of older.slice(retain - 1)) {
    signal.throwIfAborted();

    await archives.remove(name);
  }
}

export async function runScheduledExport(
  db: PostgresDatabase, configuration: LocalConfiguration, claim: ScheduledItemClaim, binaries: string,
) {
  const schedule = await db.get<Schedule>(selectSchedule + `
    WHERE t.name = $1 AND t.claim_token = $2 AND t.claim_expires_at > clock_timestamp()
  `, claim.taskName, claim.token);

  if (!schedule) return;

  const { destination_id: id } = schedule;
  const { signal } = claim;
  let temporary: string | undefined;
  let saved = false;
  let failed = false;

  try {
    const target = readTarget(schedule, configuration);
    const bucket = "bucket" in target ? backupBucket(target.bucket, configuration.objectStorage, id) : null;
    const prefix = `document-extraction-${id}-`;
    const name = prefix + schedule.next_run_at.toISOString().replaceAll(":", "-") + ".dxa";
    const folder = "folder" in target ? target.folder : null;

    if (!folder) temporary = await mkdtemp(join(tmpdir(), "scheduled-installation-export-"));

    const output = join(folder ?? temporary ?? tmpdir(), name);
    const passphrase = exportVault(configuration.modelCredentialKey, "passphrase").decrypt(id, schedule.encrypted_passphrase);

    await exportInstallationData(configuration, binaries, output, passphrase, signal, async (write, lockedDb) => {
      if (!await lockedDb.transaction((tx) => lockScheduledItem(tx, "archive", claim))) return;

      if (folder && !await exportFolderAvailable(folder, id)) return;

      try {
        const archives = bucket ? bucketArchives(bucket) : folderArchives(folder ?? "");

        if (await archives.readExisting(name, output, signal)) {
          await verifyExistingExport(output, passphrase, signal);
        } else {
          await write();

          if (bucket) await uploadS3Archive(bucket, bucket.prefix + name, Bun.file(output), signal);
        }

        saved = true;
        await pruneArchives(archives, prefix, name, schedule.retain, signal);
      } catch (error) {
        if (signal.aborted) return;

        if (folder && !saved && !await exportFolderAvailable(folder, id)) return;

        failed = true;
        console.warn(saved ? "Scheduled export retention failed." : "Scheduled installation export failed.", error);
      }

      await finishRun(lockedDb, claim, schedule, saved, failed);
    });
  } catch (error) {
    if (error instanceof InstallationDataOperationBusy || signal.aborted) return;

    console.warn("Scheduled installation export failed.", error);
    await finishRun(db, claim, schedule, saved, true);
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}
