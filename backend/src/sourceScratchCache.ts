import { link, mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { hasFilesystemErrorCode } from "./localStatePaths";

export const SOURCE_CACHE_DIRECTORY = "scratch/source-cache";

export const SOURCE_ACTIVE_DIRECTORY = "scratch/active";

type CacheEntry = { scope: string; key: string };

const ENTRY_NAME = /^[a-f0-9]{64}-[a-f0-9]{64}$/;

function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function missingFile(error: NodeJS.ErrnoException) {
  if (hasFilesystemErrorCode(error, "ENOENT")) return null;
  throw error;
}

/** Published files are immutable. A job pins one with a hard link in its own active directory. */
export function createSourceScratchCache(stateDirectory: string, maxBytes: number) {
  const root = join(stateDirectory, SOURCE_CACHE_DIRECTORY);
  const entries = new Map<string, number>();
  let directoryVersion: string | null = null;
  let bytes = 0;
  let inventoryScans = 0;
  let mutations = Promise.resolve();
  let revision = 0;

  const nameOf = ({ scope, key }: CacheEntry) => `${fingerprint(scope)}-${fingerprint(key)}`;

  async function version() {
    const info = await stat(root, { bigint: true }).catch(missingFile);

    return info && `${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
  }

  function mutate<T>(work: () => Promise<T>): Promise<T> {
    const next = mutations.then(work);
    mutations = next.then(() => {}, () => {});

    return next;
  }

  function forget(name: string) {
    bytes -= entries.get(name) ?? 0;
    entries.delete(name);
  }

  async function syncInventory(force = false) {
    const current = await version();

    if (!force && current === directoryVersion) return;
    const names = await readdir(root).catch(missingFile);
    const files: { name: string; size: number; lastAccess: number }[] = [];
    inventoryScans += 1;

    for (const name of names ?? []) {
      if (!ENTRY_NAME.test(name)) continue;
      const info = await stat(join(root, name)).catch(missingFile);

      if (info?.isFile()) files.push({ name, size: info.size, lastAccess: info.atimeMs });
    }

    entries.clear();
    bytes = 0;

    for (const { name, size } of files.sort((a, b) => a.lastAccess - b.lastAccess)) {
      entries.set(name, size);
      bytes += size;
    }

    directoryVersion = current;
  }

  async function discard(name: string) {
    await rm(join(root, name), { force: true });
    forget(name);
  }

  async function refreshRecency(name: string, path: string) {
    const info = await stat(path);

    await utimes(path, Date.now() / 1000, info.mtimeMs / 1000);
    forget(name);
    entries.set(name, info.size);
    bytes += info.size;
  }

  return {
    get revision() {
      return revision;
    },
    get inventoryScans() {
      return inventoryScans;
    },
    pin(key: CacheEntry, path: string): Promise<boolean> {
      const name = nameOf(key);

      return mutate(async () => {
        try {
          await link(join(root, name), path);
          await refreshRecency(name, path);

          return true;
        } catch (error) {
          if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
          forget(name);

          return false;
        }
      });
    },
    async remember(key: CacheEntry, path: string, size: number, startedAt = revision) {
      if (size > maxBytes) return;
      const name = nameOf(key);
      const cached = join(root, name);

      await mutate(async () => {
        if (startedAt !== revision) return;
        await syncInventory();

        try {
          if (directoryVersion === null) await mkdir(root, { recursive: true, mode: 0o700 });
          await link(path, cached).catch((error) => {
            if (!hasFilesystemErrorCode(error, "EEXIST")) throw error;
          });
          await refreshRecency(name, cached);
        } catch (error) {
          if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
        }

        for (const oldest of entries.keys()) {
          if (bytes <= maxBytes) break;
          await discard(oldest);
        }

        directoryVersion = await version();
      });
    },
    remove(key: CacheEntry) {
      return mutate(async () => {
        await syncInventory();
        await discard(nameOf(key));
        directoryVersion = await version();
      });
    },
    async eraseScope(scope: string) {
      revision++;
      const prefix = fingerprint(scope) + "-";

      await mutate(async () => {
        await syncInventory(true);

        for (const name of entries.keys()) {
          if (name.startsWith(prefix)) await discard(name);
        }

        directoryVersion = await version();
      });
    },
    async clear() {
      revision++;
      await mutate(async () => {
        await rm(root, { recursive: true, force: true });
        directoryVersion = null;
        entries.clear();
        bytes = 0;
      });
    },
  };
}
