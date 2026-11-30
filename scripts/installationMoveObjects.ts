import { randomBytes } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SourceObjectExistsError, SourceObjectMissingError } from "../backend/src/s3SourceObjectStore";
import { type InstallationObjectStore, uploadTransferObject, verifyTransferObject, writeTransferObject } from "./installationObjects";

type InventoryItem = { size: number; eTag?: string };

type MoveObjectStore = InstallationObjectStore & {
  verifyOwnership(key: string): Promise<boolean>;
  deleteOwned(key: string): Promise<void>;
};

export async function installationObjectInventory(store: InstallationObjectStore, prefix: string) {
  const inventory = new Map<string, InventoryItem>();

  for await (const item of store.list(prefix)) {
    if (item.size === undefined) throw new Error("Object storage did not report an object size.");

    inventory.set(item.key, { size: item.size, eTag: item.eTag });
  }

  return inventory;
}

function copyPath(directory: string) {
  return join(directory, crypto.randomUUID());
}

async function copyObject(
  source: InstallationObjectStore, target: MoveObjectStore, oldKey: string, newKey: string, directory: string, signal: AbortSignal,
) {
  const object = await source.open(oldKey);
  const file = copyPath(directory);

  try {
    const metadata = await writeTransferObject(file, object.stream(), signal);

    if (metadata.size !== object.size) throw new Error("An object changed size during transfer.");

    try {
      await uploadTransferObject(target, newKey, file, metadata, object.mimeType || "application/octet-stream", signal);
    } catch (error) {
      if (!(error instanceof SourceObjectExistsError) || !await target.verifyOwnership(newKey)) {
        throw new Error("Could not verify the copied installation object.", { cause: error });
      }

      await verifyTransferObject(target, newKey, metadata, signal);
    }

    return metadata.size;
  } finally {
    await rm(file, { force: true });
  }
}

async function verifyDistinctObjectStores(source: InstallationObjectStore, probe: string) {
  try {
    await source.open(probe);
  } catch (error) {
    if (error instanceof SourceObjectMissingError) return;

    throw error;
  }

  throw new Error("The destination object bucket resolves to the current bucket.");
}

export async function measureInstallationObjectCopy(
  source: InstallationObjectStore, target: MoveObjectStore, prefix: string, inventory: Map<string, InventoryItem>,
  directory: string, signal: AbortSignal,
) {
  const key = `${prefix}transfer-probe-${crypto.randomUUID()}`;
  const candidate = [...inventory].find(([, item]) => item.size >= 256 * 1024 && item.size <= 4 * 1024 * 1024);
  const started = performance.now();

  try {
    if (candidate) {
      try {
        const size = await copyObject(source, target, candidate[0], key, directory, signal);

        const rate = Math.max(1, 1000 * size / Math.max(1, performance.now() - started));

        await verifyDistinctObjectStores(source, key);

        return rate;
      } catch (error) {
        if (!(error instanceof SourceObjectMissingError)) throw error;
      }
    }

    const file = copyPath(directory);
    const data = randomBytes(1024 * 1024);

    try {
      await writeFile(file, data, { mode: 0o600, flag: "wx" });
      await target.put({ key, file: Bun.file(file), mimeType: "application/octet-stream" });

      const object = await target.open(key);
      const copy = copyPath(directory);

      try {
        const verified = await writeTransferObject(copy, object.stream(), signal);

        const rate = Math.max(1, 1000 * verified.size / Math.max(1, performance.now() - started));

        await verifyDistinctObjectStores(source, key);

        return rate;
      } finally {
        await rm(copy, { force: true });
      }
    } finally {
      await rm(file, { force: true });
    }
  } finally {
    await target.deleteOwned(key);
  }
}

export async function copyInstallationObjects(
  source: InstallationObjectStore, target: MoveObjectStore, inventory: Map<string, InventoryItem>,
  directory: string, signal: AbortSignal,
) {
  const copied = new Map<string, InventoryItem>();
  const items = inventory.entries();
  const stopping = new AbortController();
  const copying = AbortSignal.any([signal, stopping.signal]);

  async function worker() {
    for (const [key, item] of items) {
      copying.throwIfAborted();

      try {
        const size = await copyObject(source, target, key, key, directory, copying);

        copied.set(key, { ...item, size });
      } catch (error) {
        if (!(error instanceof SourceObjectMissingError)) {
          stopping.abort(error);
          throw error;
        }
      }
    }
  }

  const results = await Promise.allSettled(Array.from({ length: 4 }, worker));

  for (const result of results) if (result.status === "rejected") throw result.reason;

  return copied;
}

export async function reconcileInstallationObjects(
  source: InstallationObjectStore, target: MoveObjectStore, prefix: string, copied: Map<string, InventoryItem>,
  directory: string, signal: AbortSignal,
) {
  const expected = await installationObjectInventory(source, prefix);
  const missing = new Map<string, InventoryItem>();

  for (const [key, item] of expected) {
    const first = copied.get(key);

    if (!first) missing.set(key, item);
    else if (first.size !== item.size || (first.eTag && item.eTag && first.eTag !== item.eTag)) {
      throw new Error("An installation object was overwritten during the move.");
    }
  }

  await copyInstallationObjects(source, target, missing, directory, signal);
  const actual = await installationObjectInventory(target, prefix);

  for (const key of actual.keys()) {
    signal.throwIfAborted();

    if (!expected.has(key)) {
      await target.deleteOwned(key);
      actual.delete(key);
    }
  }

  if (expected.size !== actual.size) throw new Error("The destination object count differs.");

  for (const [key, { size }] of expected) {
    if (actual.get(key)?.size !== size) throw new Error("The destination object inventory differs.");
  }
}
