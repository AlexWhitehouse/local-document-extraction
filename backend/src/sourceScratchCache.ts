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

/** Published files are immutable. A job pins one with a hard link in its own active directory. */
export function createSourceScratchCache(stateDirectory: string, maxBytes: number) {
  const root = join(stateDirectory, SOURCE_CACHE_DIRECTORY);
  let mutations = Promise.resolve();
  let revision = 0;

  const names = () => readdir(root).catch((error) => {
    if (hasFilesystemErrorCode(error, "ENOENT")) return [];
    throw error;
  });

  const cachePath = ({ scope, key }: CacheEntry) => join(root, `${fingerprint(scope)}-${fingerprint(key)}`);

  function mutate(work: () => Promise<void>) {
    const next = mutations.then(work);
    mutations = next.catch(() => {});

    return next;
  }

  async function evict() {
    const inventory = await names();
    const files: { path: string; size: number; accessedAt: number }[] = [];
    let bytes = 0;

    for (let start = 0; start < inventory.length; start += 64) {
      await Promise.all(inventory.slice(start, start + 64).map(async (name) => {
        if (!ENTRY_NAME.test(name)) return;
        const path = join(root, name);

        const info = await stat(path).catch((error) => {
          if (hasFilesystemErrorCode(error, "ENOENT")) return null;
          throw error;
        });

        if (!info?.isFile()) return;
        files.push({ path, size: info.size, accessedAt: info.atimeMs });
        bytes += info.size;
      }));
    }

    if (bytes <= maxBytes) return;

    for (const { path, size } of files.sort((a, b) => a.accessedAt - b.accessedAt)) {
      await rm(path, { force: true });
      bytes -= size;

      if (bytes <= maxBytes) break;
    }
  }

  async function touch(path: string) {
    const info = await stat(path);

    await utimes(path, Date.now() / 1000, info.mtimeMs / 1000);
  }

  return {
    get revision() {
      return revision;
    },
    async pin(key: CacheEntry, path: string): Promise<boolean> {
      await mutations;

      try {
        await link(cachePath(key), path);
        await touch(path);

        return true;
      } catch (error) {
        if (hasFilesystemErrorCode(error, "ENOENT")) return false;
        throw error;
      }
    },
    async remember(key: CacheEntry, path: string, size: number, startedAt = revision) {
      if (size > maxBytes) return;
      const cached = cachePath(key);

      await mutate(async () => {
        // A download or upload already in progress can outlast cache erasure.
        if (startedAt !== revision) return;

        try {
          await mkdir(root, { recursive: true, mode: 0o700 });
          await link(path, cached).catch((error) => {
            if (!hasFilesystemErrorCode(error, "EEXIST")) throw error;
          });
          await touch(cached);
        } catch (error) {
          if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
        }

        // A hard link publishes a complete file atomically. Every publisher inventories
        // after linking, so the last concurrent publisher accounts for all surviving entries.
        await evict();
      });
    },
    async remove(key: CacheEntry) {
      await mutate(() => rm(cachePath(key), { force: true }));
    },
    async eraseScope(scope: string) {
      revision++;
      const prefix = fingerprint(scope) + "-";

      await mutate(async () => {
        for (const name of await names()) {
          if (name.startsWith(prefix)) await rm(join(root, name), { force: true });
        }
      });
    },
    async clear() {
      revision++;
      await mutate(() => rm(root, { recursive: true, force: true }));
    },
  };
}
