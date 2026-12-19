import { isInstallationStagingKey } from "../backend/src/installationSourceKeys";
import { createHash } from "node:crypto";
import { once } from "node:events";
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

/**
 * The Sources a backup must hold. A Workspace with a deletion intent contributes nothing: its working
 * objects and retained originals may already be gone. A 'deleting' manifest entry is never eligible
 * either, because cleanup keeps it through the late-write grace after deleting the object, while product
 * rows may still reference the key.
 */
export async function snapshotObjectReferences(db: PostgresDatabase, prefix: string) {
  const working = await db.all<{ key: string }>(`
    SELECT key FROM source_files f WHERE deleted_at IS NULL AND retained_key IS NULL
      AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = f.workspace_id)
    UNION SELECT source_file_key FROM evaluation_documents e WHERE source_file_key IS NOT NULL AND retained_object_key IS NULL
      AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = e.workspace_id)
    UNION SELECT u.object_key FROM mcp_uploads u WHERE u.object_key IS NOT NULL AND u.expires_at::timestamptz > transaction_timestamp()
      AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = u.workspace_id)
      AND (u.status = 'uploaded' OR (u.status = 'consumed' AND EXISTS (
        SELECT 1 FROM mcp_operations o WHERE o.id = u.operation_id AND o.status IN ('pending', 'executing')
      )))
  `);

  const retained = await db.all<{ key: string }>(`
    SELECT object_key AS key FROM source_object_manifest m
    WHERE destination_id = 'installation' AND phase != 'deleting'
      AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = m.workspace_id)
      AND (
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

type TransferDigest = { size: number; checksum: string };

class TransferMismatchError extends Error {}

/**
 * The one pass every export, move and restore makes over an object's bytes. It counts and hashes each
 * chunk in order, stops when cancelled, and fails as soon as the stream passes the recorded size. A
 * stream that ends anywhere short of that size fails too: a clean early EOF is never a smaller object.
 * The digest is complete only once the bytes have been consumed without error.
 */
function checkedTransfer(
  content: AsyncIterable<Uint8Array>, expected: { size?: number; checksum?: string }, signal?: AbortSignal,
) {
  const digest: TransferDigest = { size: 0, checksum: "" };

  async function* bytes() {
    const hash = createHash("sha256");

    for await (const part of content) {
      signal?.throwIfAborted();
      digest.size += part.length;

      if (expected.size !== undefined && digest.size > expected.size) {
        throw new TransferMismatchError("An installation object is larger than its recorded size.");
      }

      hash.update(part);
      yield part;
    }

    signal?.throwIfAborted();

    if (expected.size !== undefined && digest.size !== expected.size) {
      throw new TransferMismatchError("An installation object ended before its recorded size.");
    }

    const checksum = hash.digest("hex");

    if (expected.checksum !== undefined && checksum !== expected.checksum) {
      throw new TransferMismatchError("An installation object's checksum differs.");
    }

    digest.checksum = checksum;
  }

  return { bytes: bytes(), digest };
}

export async function writeTransferObject(
  path: string, content: AsyncIterable<Uint8Array>, expected: { size?: number }, signal?: AbortSignal,
) {
  const transfer = checkedTransfer(content, expected, signal);
  const output = createWriteStream(path, { flags: "wx", mode: 0o600 });

  // A write stream opens its file lazily. Without these waits, a source that fails
  // early lets the file appear after the caller has already removed it.
  await once(output, "ready");

  try {
    await pipeline(transfer.bytes, output, { signal });
  } catch (error) {
    if (!output.closed) await once(output, "close");

    throw error;
  }

  return transfer.digest;
}

export async function verifyTransferObject(
  store: InstallationObjectStore, key: string, expected: TransferDigest, signal?: AbortSignal,
) {
  const object = await store.open(key);

  try {
    if (object.size !== expected.size) throw new TransferMismatchError("The destination reports a different object size.");

    for await (const _part of checkedTransfer(object.stream(), expected, signal).bytes);
  } catch (error) {
    if (error instanceof TransferMismatchError) {
      throw new Error("An installation object's size or checksum differs at the destination.", { cause: error });
    }

    throw error;
  }
}

export async function uploadTransferObject(
  store: InstallationObjectStore, key: string, path: string,
  expected: TransferDigest, mimeType: string, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  await store.put({ key, file: Bun.file(path), mimeType });
  await verifyTransferObject(store, key, expected, signal);
}

/** A snapshot object's bytes, checked against the size object storage reports for it. */
export async function openSnapshotObject(store: InstallationObjectStore, key: string, signal?: AbortSignal) {
  let object: Awaited<ReturnType<InstallationObjectStore["open"]>>;

  try {
    object = await store.open(key);
  } catch (error) {
    if (error instanceof SourceObjectMissingError) throw new Error("A Source referenced by the snapshot is missing.", { cause: error });

    throw error;
  }

  return checkedTransfer(object.stream(), { size: object.size }, signal).bytes;
}
