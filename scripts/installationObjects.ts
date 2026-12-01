import { isInstallationStagingKey } from "../backend/src/installationSourceKeys";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { S3SourceStorageConfiguration } from "../backend/src/localConfiguration";
import type { PostgresDatabase } from "../backend/src/postgresConnection";
import { createS3SourceObjectStore, SourceObjectMissingError } from "../backend/src/s3SourceObjectStore";

export function installationObjectStore(configuration: S3SourceStorageConfiguration, moveIdentity?: string) {
  return createS3SourceObjectStore(configuration, moveIdentity ? { writeOnce: true, moveIdentity } : { writeOnce: true });
}

export type InstallationObjectStore = ReturnType<typeof installationObjectStore>;

export async function installationObjectNamespace(db: PostgresDatabase) {
  const row = await db.get<{ namespace: string }>("SELECT namespace FROM source_storage_installation WHERE singleton = 1");

  if (!row || !/^[a-zA-Z0-9_-]+$/.test(row.namespace)) throw new Error("The installation's object namespace is missing.");

  return row.namespace;
}

export async function snapshotObjectReferences(db: PostgresDatabase, prefix: string) {
  const working = await db.all<{ key: string }>(`
    SELECT key FROM source_files WHERE deleted_at IS NULL AND retained_key IS NULL
      AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = source_files.workspace_id)
    UNION SELECT source_file_key FROM evaluation_documents WHERE source_file_key IS NOT NULL AND retained_object_key IS NULL
    UNION SELECT u.object_key FROM mcp_uploads u WHERE u.object_key IS NOT NULL AND u.expires_at::timestamptz > transaction_timestamp()
      AND (u.status = 'uploaded' OR (u.status = 'consumed' AND EXISTS (
        SELECT 1 FROM mcp_operations o WHERE o.id = u.operation_id AND o.status IN ('pending', 'executing')
      )))
  `);

  const retained = await db.all<{ key: string }>(`
    SELECT object_key AS key FROM source_object_manifest m
    WHERE destination_id = 'installation' AND (
      phase = 'linked'
      OR EXISTS (SELECT 1 FROM source_files WHERE retained_key = m.object_key)
      OR EXISTS (SELECT 1 FROM evaluation_documents WHERE retained_object_key = m.object_key)
      OR EXISTS (SELECT 1 FROM document_packet_children WHERE retained_object_key = m.object_key AND state = 'materialized')
    )
  `);

  const keys = new Set<string>();

  for (const { key } of working) {
    if (key.endsWith("/source.retained")) continue;

    if (!key.startsWith("workspaces/") && !isInstallationStagingKey(key)) throw new Error("Invalid working Source reference in the snapshot.");

    keys.add(prefix + key);

    if (key.endsWith("/source.view")) keys.add(prefix + key.replace(/source\.view$/, "source.backing"));
  }

  for (const { key } of retained) {
    if (!key.startsWith(prefix + "workspaces/")) throw new Error("Invalid retained Source reference in the snapshot.");

    keys.add(key);
  }

  return keys;
}

export async function writeTransferObject(path: string, content: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
  const hash = createHash("sha256");
  let bytes = 0;

  async function* measure() {
    for await (const part of content) {
      hash.update(part);
      bytes += part.length;
      yield part;
    }
  }

  await pipeline(measure(), createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });

  return { size: bytes, checksum: hash.digest("hex") };
}

export async function verifyTransferObject(
  store: InstallationObjectStore, key: string, expected: { size: number; checksum: string }, signal?: AbortSignal,
) {
  const object = await store.open(key);
  const hash = createHash("sha256");
  let bytes = 0;

  for await (const part of object.stream()) {
    signal?.throwIfAborted();
    hash.update(part);
    bytes += part.length;
  }

  if (bytes !== expected.size || object.size !== expected.size || hash.digest("hex") !== expected.checksum) {
    throw new Error("An installation object's size or checksum differs at the destination.");
  }
}

export async function uploadTransferObject(
  store: InstallationObjectStore, key: string, path: string,
  expected: { size: number; checksum: string }, mimeType: string, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await store.put({ key, file: Bun.file(path), mimeType });
  await verifyTransferObject(store, key, expected, signal);
}

export async function openSnapshotObject(store: InstallationObjectStore, key: string) {
  try {
    return await store.open(key);
  } catch (error) {
    if (error instanceof SourceObjectMissingError) throw new Error("A Source referenced by the snapshot is missing.", { cause: error });

    throw error;
  }
}
