import { migrateInstallationProviderSettings } from "../backend/src/localInstallationSettings";
import { createReadStream, createWriteStream } from "node:fs";
import { isInstallationStagingKey } from "../backend/src/installationSourceKeys";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import { isJsonObject, isNumber, isString, parseJson } from "../shared/json";
import { readLocalConfiguration, requireInstallationSecrets, type LocalConfiguration } from "../backend/src/localConfiguration";
import { openPostgresExportSnapshot, type PostgresDatabase, withPostgresDataOperation } from "../backend/src/postgresConnection";
import { assertInstallationRestoreReady, lockInstallationMigration } from "../backend/src/postgresMigrationRunner";
import { holdInstallationObjectCleanup, installationObjectCleanupIsBusy } from "../backend/src/postgresInstallationObjects";
import { SourceObjectExistsError, SourceObjectMissingError, sourceObjectDestination } from "../backend/src/s3SourceObjectStore";
import { readInstallationArchive, writeInstallationArchive } from "./installationArchive";
import {
  installationObjectNamespace, installationObjectStore, openSnapshotObject, snapshotObjectReferences,
  uploadTransferObject, verifyTransferObject, writeTransferObject,
} from "./installationObjects";
import { dumpInstallationPostgres, installationTableCounts, requireEmptyInstallationDatabase, restoreInstallationPostgres, verifyInstallationTableCounts } from "./installationPostgres";

const metadataEntry = "installation-export.json";

const databaseEntry = "postgres.dump";

const objectDirectory = "objects/";

type ExportMetadata = {
  version: 1;
  namespace: string;
  prefix: string;
  authSecret: string;
  modelCredentialKey: string;
  objects: number;
  tables: Awaited<ReturnType<typeof installationTableCounts>>;
};

export async function readArchiveText(content: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  let length = 0;

  for await (const part of content) {
    length += part.length;

    if (length > 1024 * 1024) throw new Error("Installation archive metadata is too large.");

    parts.push(part);
  }

  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
}

export function parseInstallationArchiveJson(raw: string) {
  try {
    return parseJson(raw);
  } catch (error) {
    throw new Error("The installation archive metadata is invalid.", { cause: error });
  }
}

function parseExportMetadata(raw: string): ExportMetadata {
  const value = parseInstallationArchiveJson(raw);

  if (
    !isJsonObject(value) || value.version !== 1 || !isString(value.namespace) ||
    !/^[a-zA-Z0-9_-]+$/.test(value.namespace) || !isString(value.prefix) ||
    !isString(value.authSecret) || !isString(value.modelCredentialKey) ||
    !isNumber(value.objects) || !Number.isSafeInteger(value.objects) || value.objects < 0 ||
    !Array.isArray(value.tables)
  ) throw new Error("Invalid installation export metadata.");

  const tables: ExportMetadata["tables"] = [];

  for (const table of value.tables) {
    if (!isJsonObject(table) || !isString(table.name) || !isString(table.rows) || !/^\d+$/.test(table.rows)) {
      throw new Error("Invalid installation export table counts.");
    }

    tables.push({ name: table.name, rows: table.rows });
  }

  const configuration = readLocalConfiguration({
    environment: { BETTER_AUTH_SECRET: value.authSecret, MODEL_CREDENTIAL_KEY: value.modelCredentialKey },
  });

  requireInstallationSecrets(configuration);

  return {
    version: 1, prefix: value.prefix, namespace: value.namespace, authSecret: value.authSecret,
    modelCredentialKey: value.modelCredentialKey, objects: value.objects, tables,
  };
}

export async function exportInstallationData(
  configuration: LocalConfiguration, binaries: string, output: string, passphrase: string, signal?: AbortSignal,
  complete?: (write: () => Promise<void>, db: PostgresDatabase) => Promise<void>,
) {
  if (!configuration.postgresUrl) throw new Error("PostgreSQL and object storage must be configured.");

  await withPostgresDataOperation(configuration.postgresUrl, async (db) => {
    const write = () => exportInstallationDataUnderLock(db, configuration, binaries, output, passphrase, signal);

    if (complete) await complete(write, db);
    else await write();
  });
}

export async function exportInstallationDataUnderLock(
  db: PostgresDatabase, configuration: LocalConfiguration, binaries: string, output: string, passphrase: string, signal?: AbortSignal,
) {
  requireInstallationSecrets(configuration);

  const { postgresUrl, objectStorage, auth, modelCredentialKey } = configuration;

  if (!postgresUrl || !objectStorage) throw new Error("PostgreSQL and object storage must be configured.");

  const renewalFailure = new AbortController();
  const done = new AbortController();
  const cancellation = signal ? AbortSignal.any([signal, renewalFailure.signal]) : renewalFailure.signal;

  await holdInstallationObjectCleanup(db, true);

  const keepHold = (async () => {
    while (!done.signal.aborted) {
      await wait(15_000, undefined, { signal: done.signal });
      await holdInstallationObjectCleanup(db, true);
    }
  })().catch(() => {
    if (!done.signal.aborted) renewalFailure.abort(new Error("Could not renew the object cleanup hold."));
  });

  try {
    while (await installationObjectCleanupIsBusy(db)) await wait(200, undefined, { signal: cancellation });

    const store = installationObjectStore(objectStorage);
    const archivePrefix = objectStorage.prefix;
    const database = postgresUrl;

    async function* entries() {
      let keys: Awaited<ReturnType<typeof snapshotObjectReferences>>;

      {
        await using opened = await openPostgresExportSnapshot(database);
        const namespace = await installationObjectNamespace(opened.db);
        keys = await snapshotObjectReferences(opened.db, archivePrefix + namespace + "/");
        const tables = await installationTableCounts(opened.db);
        const settings = await opened.db.get<{ settings: string }>("SELECT settings::text AS settings FROM installation_settings WHERE id = 1");

        if (!settings) throw new Error("Installation settings are missing.");

        yield { name: metadataEntry, content: [Buffer.from(JSON.stringify({
          version: 1, prefix: archivePrefix, namespace, authSecret: auth.secret,
          modelCredentialKey: modelCredentialKey.toString("hex"), objects: keys.size, tables,
        }))] };
        yield { name: "settings.json", content: [Buffer.from(settings.settings)] };
        yield { name: databaseEntry, content: dumpInstallationPostgres(binaries, database, opened.snapshot, cancellation) };
      }

      // The archive has consumed pg_dump. Keep only the cleanup hold during S3 reads, one object at a time.
      // Each stream fails unless it delivers the stored size, so a short read never completes the archive.
      for (const key of keys) {
        cancellation.throwIfAborted();

        yield { name: objectDirectory + key, content: await openSnapshotObject(store, key, cancellation) };
      }
    }

    await writeInstallationArchive(output, passphrase, entries(), cancellation);
  } finally {
    done.abort();
    await keepHold;
    await holdInstallationObjectCleanup(db, false);
  }
}

type ObjectFile = Awaited<ReturnType<typeof writeTransferObject>> & { key: string; path: string };

export type PreparedInstallationExport = {
  identity: string;
  metadata: ExportMetadata;
  dump: string;
  objects: ObjectFile[];
};

export async function withPreparedInstallationExport<T>(
  path: string, passphrase: string, work: (prepared: PreparedInstallationExport) => Promise<T>,
) {
  let directory: string | undefined;
  let metadata: ExportMetadata | undefined;
  let dump: string | undefined;
  let settings: string | undefined;
  const objects: ObjectFile[] = [];

  try {
    await readInstallationArchive(path, passphrase, async (name, content) => {
      if (name === metadataEntry && !metadata) {
        metadata = parseExportMetadata(await readArchiveText(content));

        return;
      }

      if (!metadata) throw new Error("This archive is not an installation export.");

      if (name === "settings.json") {
        settings = await readArchiveText(content);

        if (!isJsonObject(parseInstallationArchiveJson(settings))) throw new Error("Invalid archived installation settings.");

        return;
      }

      directory ??= await mkdtemp(join(tmpdir(), "document-extraction-restore-"));

      if (name === databaseEntry) {
        dump = join(directory, databaseEntry);
        await pipeline(content, createWriteStream(dump, { flags: "wx", mode: 0o600 }));

        return;
      }

      const prefix = objectDirectory + metadata.prefix + metadata.namespace + "/";

      if (!name.startsWith(prefix)) throw new Error("Unknown installation export entry.");
      const key = name.slice(prefix.length);

      if (!key.startsWith("workspaces/") && !isInstallationStagingKey(key)) throw new Error("Unknown installation export entry.");

      const objectPath = join(directory, String(objects.length));
      const result = await writeTransferObject(objectPath, content, {});

      objects.push({ key: name.slice(objectDirectory.length), path: objectPath, ...result });
    });

    if (!metadata || !dump || !settings || metadata.objects !== objects.length) {
      throw new Error("The archive is missing installation data.");
    }

    const hash = createHash("sha256");

    hash.update(JSON.stringify([metadata, settings, objects.map(({ key, checksum }) => [key, checksum])]));

    for await (const bytes of createReadStream(dump)) hash.update(bytes);

    return await work({ identity: hash.digest("hex"), metadata, dump, objects });
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

export async function prepareInstallationRestore(
  archive: PreparedInstallationExport, configuration: LocalConfiguration, db: PostgresDatabase,
) {
  const { objectStorage } = configuration;

  if (!objectStorage || objectStorage.prefix !== archive.metadata.prefix) {
    throw new Error("The destination must preserve the archived Source object prefix.");
  }

  if (await db.get("SELECT 1 WHERE to_regclass('document_extraction_restore.pending') IS NOT NULL")) {
    await assertInstallationRestoreReady(db, archive.identity);

    if (await db.get("SELECT 1 FROM document_extraction_restore.pending WHERE migrations IS NOT NULL")) return "initialized";

    return "pending";
  }

  if (await db.get("SELECT 1 WHERE to_regclass('public.installation_runtime') IS NOT NULL") &&
      await db.get(`SELECT 1 FROM installation_runtime r JOIN source_storage_installation s ON s.singleton = 1
        WHERE r.singleton AND to_jsonb(r)->>'restored_archive' = $1 AND s.destination = $2`,
      archive.identity, sourceObjectDestination(objectStorage))) {
    return "verified";
  }

  const store = installationObjectStore(objectStorage);
  const prefix = archive.metadata.prefix + archive.metadata.namespace + "/";

  for await (const _object of store.list(prefix)) throw new Error("The destination already holds objects from this installation.");

  await db.transaction(async (tx) => {
    await lockInstallationMigration(tx);
    await requireEmptyInstallationDatabase(tx);
    await tx.run("CREATE SCHEMA document_extraction_restore");
    await tx.run(`CREATE TABLE document_extraction_restore.pending (
      archive text PRIMARY KEY, destination text NOT NULL, migrations jsonb, schema_release text, oldest_supported_release text
    )`);
    await tx.run("INSERT INTO document_extraction_restore.pending (archive, destination) VALUES ($1, $2)", archive.identity, sourceObjectDestination(objectStorage));
  });

  return "pending";
}

export async function restoreInstallationData(
  archive: PreparedInstallationExport, configuration: LocalConfiguration, binaries: string, db: PostgresDatabase,
  checkpoint?: (phase: "object-uploaded" | "database-copied" | "verified") => Promise<void>,
) {
  const { postgresUrl, objectStorage } = configuration;

  if (!postgresUrl || !objectStorage || objectStorage.prefix !== archive.metadata.prefix) {
    throw new Error("The destination must preserve the archived Source object prefix.");
  }

  const store = installationObjectStore(objectStorage);
  const prefix = archive.metadata.prefix + archive.metadata.namespace + "/";
  const identity = sourceObjectDestination(objectStorage);

  if (!await db.get("SELECT 1 FROM document_extraction_restore.pending WHERE archive = $1 AND destination = $2", archive.identity, identity)) {
    throw new Error("The destination changed during the installation restore.");
  }

  for (const object of archive.objects) {
    try {
      await verifyTransferObject(store, object.key, object);
      continue;
    } catch (error) {
      if (!(error instanceof SourceObjectMissingError)) throw error;
    }

    try {
      await uploadTransferObject(store, object.key, object.path, object, "application/octet-stream");
      await checkpoint?.("object-uploaded");
    } catch (error) {
      if (!(error instanceof SourceObjectExistsError)) throw error;
      await verifyTransferObject(store, object.key, object);
    }
  }

  let objects = 0;

  for await (const _object of store.list(prefix)) objects += 1;

  if (objects !== archive.metadata.objects) throw new Error("The restored object count differs from the archive.");

  // Preserve the destination's migration ledger before the archive replaces the public tables.
  await db.run(`UPDATE document_extraction_restore.pending SET schema_release = r.schema_release,
    oldest_supported_release = r.oldest_supported_release,
    migrations = (SELECT jsonb_agg(m) FROM installation_schema_migrations m)
    FROM installation_runtime r WHERE r.singleton AND migrations IS NULL`);

  const migrations = await db.all<{ version: number; applied_at: string }>(`
    SELECT m.version, m.applied_at FROM document_extraction_restore.pending p,
    jsonb_to_recordset(p.migrations) AS m(version int, applied_at text)
  `);

  const runtime = await db.get<{ schema_release: string; oldest_supported_release: string | null }>(
    "SELECT schema_release, oldest_supported_release FROM document_extraction_restore.pending WHERE migrations IS NOT NULL",
  );

  if (!runtime) throw new Error("Migrate the destination before restoring installation data.");
  await restoreInstallationPostgres(binaries, postgresUrl, db, createReadStream(archive.dump));
  await checkpoint?.("database-copied");
  const archivedTables = new Set(archive.metadata.tables.map(({ name }) => name));

  const laterTables = [
    "installation_machine_join_log", "machine_joins", "processing_attempt_interruptions", "service_ca_confirmations", "service_ca_rotation",
    "installation_export_schedule", "installation_retired_database_receipt", "relocated_postgres_peers", "installation_machine_membership",
    "installation_move_copies", "installation_retirement_attempts",
  ];

  const restoredTables = (await installationTableCounts(db)).filter(({ name, rows }) =>
    rows !== "0" || archivedTables.has(name) || !laterTables.includes(name),
  );

  verifyInstallationTableCounts(archive.metadata.tables, restoredTables);
  await db.transaction(async (tx) => {
    await tx.run("UPDATE source_storage_installation SET destination = $1 WHERE singleton = 1", identity);
    await migrateInstallationProviderSettings(tx, { MODEL_CREDENTIAL_KEY: configuration.modelCredentialKey?.toString("hex") }, false);

    for (const { version, applied_at: appliedAt } of migrations) {
      await tx.run("INSERT INTO installation_schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        version, appliedAt);
    }

    await tx.run("DELETE FROM machines");
    await tx.run("DELETE FROM machine_joins");
    await tx.run("DELETE FROM relocated_postgres_peers");
    await tx.run("DELETE FROM service_ca_rotation");
    await tx.run("DELETE FROM installation_relocations");
    await tx.run("DELETE FROM installation_relocation_receipts");
    await tx.run("DELETE FROM installation_machine_membership");
    await tx.run("DELETE FROM installation_move_copies");
    await tx.run("DELETE FROM installation_retirement_attempts");
    await tx.run("DELETE FROM scheduled_tasks WHERE name = 'installation-export'");
    await tx.run(`UPDATE installation_runtime
      SET maintenance = false, maintenance_id = NULL, retired_at = NULL, schema_release = $1, oldest_supported_release = $2, restored_archive = $3`,
      runtime.schema_release, runtime.oldest_supported_release, archive.identity);
    await tx.run("UPDATE scheduled_tasks SET export_hold_until = NULL, claimed_by = NULL, claim_token = NULL, claim_expires_at = NULL");
    await tx.run("DROP TABLE document_extraction_restore.pending");
    await tx.run("DROP SCHEMA document_extraction_restore");
  });
  await checkpoint?.("verified");
}
