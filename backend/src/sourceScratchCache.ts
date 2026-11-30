import { link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { hasFilesystemErrorCode } from "./localStatePaths";

export const SOURCE_CACHE_DIRECTORY = "scratch/source-cache";

export const SOURCE_ACTIVE_DIRECTORY = "scratch/active";

type CacheEntry = { scope: string; key: string };

function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** Published files are immutable. A job pins one with a hard link in its own active directory. */
export function createSourceScratchCache(stateDirectory: string, maxBytes: number) {
  const root = join(stateDirectory, SOURCE_CACHE_DIRECTORY);
  const entries = new Map<string, number>();
  let bytes = 0;
  let mutations = Promise.resolve();

  const forget = (path: string) => {
    bytes -= entries.get(path) ?? 0;
    entries.delete(path);
  };

  const update = <T>(work: () => Promise<T>) => {
    const result = mutations.then(work);
    mutations = result.then(() => {}, () => {});

    return result;
  };

  // A previous process's entries count toward the limit, including files it never read again.
  const ready = update(async () => {
    const names = await readdir(root).catch((error) => {
      if (hasFilesystemErrorCode(error, "ENOENT")) return [];
      throw error;
    });

    const existing = await Promise.all(names.map(async (name) => {
      const path = join(root, name);

      if (name.startsWith("pending-")) await rm(path, { force: true });
      const info = await stat(path).catch(() => null);

      return { path, info };
    }));

    for (const { path, info } of existing.sort((a, b) => (a.info?.mtimeMs ?? 0) - (b.info?.mtimeMs ?? 0))) {
      if (!info?.isFile()) continue;
      entries.set(path, info.size);
      bytes += info.size;
    }

    await evict();
  });

  async function evict() {
    for (const path of entries.keys()) {
      if (bytes <= maxBytes) break;
      await rm(path, { force: true });
      forget(path);
    }
  }

  const cachePath = ({ scope, key }: CacheEntry) => join(root, `${fingerprint(scope)}-${fingerprint(key)}`);

  async function pin(key: CacheEntry, path: string): Promise<boolean> {
    await ready;
    const cached = cachePath(key);

    return update(async () => {
      const pinned = await link(cached, path).then(() => true, (error) => {
        if (hasFilesystemErrorCode(error, "ENOENT")) return false;
        throw error;
      });

      const size = entries.get(cached);
      forget(cached);

      if (pinned && size !== undefined) {
        entries.set(cached, size);
        bytes += size;
      }

      return pinned;
    });
  }

  async function remember(key: CacheEntry, path: string, size: number) {
    await ready;

    if (size > maxBytes) return;
    const cached = cachePath(key);

    await update(async () => {
      const pending = join(root, `pending-${crypto.randomUUID()}`);

      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
        await link(path, pending);
        await rename(pending, cached);
        forget(cached);
        entries.set(cached, size);
        bytes += size;
        await evict();
      } catch (error) {
        // A concurrent cache removal cannot invalidate the caller's active link.
        if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
      } finally {
        await rm(pending, { force: true });
      }
    });
  }

  return {
    pin,
    remember,
    async remove(key: CacheEntry) {
      await ready;

      await update(async () => {
        const path = cachePath(key);
        await rm(path, { force: true });
        forget(path);
      });
    },
    async eraseScope(scope: string) {
      await ready;
      const prefix = join(root, fingerprint(scope) + "-");

      await update(async () => {
        for (const path of entries.keys()) {
          if (!path.startsWith(prefix)) continue;
          await rm(path, { force: true });
          forget(path);
        }
      });
    },
  };
}
