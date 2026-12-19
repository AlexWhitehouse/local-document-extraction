import { runUnclaimedScheduledItem, type RunScheduledItem } from "./scheduledTaskItem";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { sourceFileExtension } from "../../shared/sourceFileTypes";
import { installationStagingPrefix, isInstallationStagingKey } from "./installationSourceKeys";
import { writeBoundedSourceStream } from "./sourceFileStreams";
import { materializePdfPages, validatePdfPageSelection } from "./lib/pdfPageOperations";
import type { S3SourceStorageConfiguration } from "./localConfiguration";
import { createS3SourceObjectStore, SourceObjectExistsError, SourceObjectMissingError } from "./s3SourceObjectStore";
import { createSourceScratchCache, SOURCE_ACTIVE_DIRECTORY } from "./sourceScratchCache";
import type { EraseWorkspaceSource, LocalSourceFileStore, ScratchSourceFile } from "./sourceFileStore";

const ID = /^[a-zA-Z0-9_-]+$/;

const WORKING_KEY = /^workspaces\/[a-zA-Z0-9_-]+\/working\/jobs\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/source\.[a-z]+$/;

const LEGACY_STAGING_KEY = /^workspaces\/[a-zA-Z0-9_-]+\/staging\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/;

export function createInstallationSourceFiles({
  configuration,
  namespace,
  stateDirectory,
  protectDelete = async (_key, remove) => await remove(),
  queueDeletes,
  useLegacyStaging = () => false,
  protectPublication = async (_workspaceId, _key, put) => await put(),
  cacheBytes = 512 * 1024 * 1024,
}: {
  configuration: S3SourceStorageConfiguration;
  namespace: string;
  stateDirectory: string;
  cacheBytes?: number;
  protectDelete?: (key: string, remove: () => Promise<void>) => Promise<void>;
  queueDeletes?: (keys: string[]) => Promise<void>;
  useLegacyStaging?: () => boolean;
  protectPublication?: (workspaceId: string, key: string, put: () => Promise<void>) => Promise<void>;
}): LocalSourceFileStore & {
  objects: ReturnType<typeof createS3SourceObjectStore>;
  clearCache(): Promise<void>;
  eraseWorkspaceCache(workspaceId: string): Promise<void>;
  sweepStaging(runItem?: RunScheduledItem, signal?: AbortSignal): Promise<void>;
} {
  const storage = createS3SourceObjectStore(configuration, { writeOnce: true });
  const objects = { ...storage, delete: (key: string) => protectDelete(key, () => storage.delete(key)) };
  const prefix = `${configuration.prefix}${identifier(namespace)}/`;
  const cache = createSourceScratchCache(stateDirectory, cacheBytes);
  const active = join(stateDirectory, SOURCE_ACTIVE_DIRECTORY);

  const qualified = (key: string) => {
    if (!WORKING_KEY.test(key) && !LEGACY_STAGING_KEY.test(key) && !isInstallationStagingKey(key)) throw new Error("Invalid installation Source key");

    return prefix + key;
  };

  const cacheEntry = (key: string) => ({ key: qualified(key), scope: `${prefix}workspaces/${key.split("/")[1]}/` });

  const workspaceScope = (workspaceId: string) => `workspaces/${identifier(workspaceId)}/`;

  const stagingScope = (workspaceId: string) => installationStagingPrefix + identifier(workspaceId) + "/";

  const assertWorkspaceKey = (key: string, workspaceId: string) => {
    if (!key.startsWith(workspaceScope(workspaceId)) && !key.startsWith(stagingScope(workspaceId))) throw new SourceObjectMissingError();
    qualified(key);
  };

  const eraseWorkspaceCache = (workspaceId: string) => cache.eraseScope(prefix + workspaceScope(workspaceId));

  const bytes = async (key: string) => {
    try {
      return await objects.bytes(qualified(key));
    } catch (error) {
      if (error instanceof SourceObjectMissingError) return null;
      throw error;
    }
  };

  const remove = async (key: string, workspaceId: string, defer = false) => {
    assertWorkspaceKey(key, workspaceId);
    const keys = key.endsWith("/source.view") ? [key, backingKey(key)] : [key];
    const objectsToDelete = keys.filter((item) => !item.endsWith("/source.retained")).map(qualified);

    if (objectsToDelete.length) {
      if (defer && queueDeletes) await queueDeletes(objectsToDelete);
      else for (const object of objectsToDelete) await objects.delete(object);
    }

    await Promise.all(keys.map((item) => cache.remove(cacheEntry(item))));
  };

  const writeSource = async (key: string, file: Blob, mimeType: string, localPath?: string, publication?: { id: string; objectKey: string }) => {
    const object = qualified(key);
    const cacheRevision = cache.revision;

    const workspaceId = key.split("/")[1]!;

    const put = async () => {
      try {
        await objects.put({ key: object, file, mimeType });
      } catch (error) {
        if (!(error instanceof SourceObjectExistsError)) await objects.delete(object).catch(() => {});
        throw error;
      }

      if (localPath) await cache.remember(cacheEntry(key), localPath, file.size, cacheRevision).catch(() => {});
    };

    if (!publication) return protectPublication(workspaceId, object, put);

    if (publication.objectKey !== object) throw new Error("Source upload does not match its reservation");
    await put();
  };

  const fileFor = async (key: string, path: string, cacheRevision: number): Promise<boolean> => {
    const entry = cacheEntry(key);

    if (await cache.pin(entry, path)) return true;
    const directory = dirname(path);
    const created = await mkdir(directory, { recursive: true, mode: 0o700 });

    if (created && await cache.pin(entry, path)) return true;

    if (key.endsWith("/source.retained")) return false;

    try {
      const object = await objects.open(entry.key);
      const size = await writeBoundedSourceStream(object.stream(), path, object.size);

      if (size !== object.size) throw new Error("Source size changed while downloading");
      await cache.remember(entry, path, size, cacheRevision).catch(() => {});
    } catch (error) {
      await rm(path, { force: true });

      if (error instanceof SourceObjectMissingError) return false;
      throw error;
    }

    return true;
  };

  const resolveProcessingSource = async (
    key: string, directory: string, workspaceId: string, cacheRevision = cache.revision,
  ): ReturnType<LocalSourceFileStore["resolveProcessingSource"]> => {
    assertWorkspaceKey(key, workspaceId);
    const path = join(directory, `source-${crypto.randomUUID()}`);

    if (key.endsWith("/source.pdfview")) {
      const packedPath = `${path}.pdfview`;

      try {
        if (!await fileFor(key, packedPath, cacheRevision)) return { path, identity: key };
        const packed = Bun.file(packedPath);
        const header = await readPackedViewHeader(packed);
        const size = packed.size - header.offset;

        try {
          await writeBoundedSourceStream(packed.slice(header.offset).stream(), path, size);
        } catch (error) {
          await rm(path, { force: true });
          throw error;
        }

        return { path, ...header.view };
      } finally {
        await rm(packedPath, { force: true });
      }
    }

    const view = await readLegacyView(key);
    await fileFor(view ? backingKey(key) : key, path, cacheRevision);

    return view ? { path, ...view } : { path, identity: key };
  };

  const readLegacyView = async (key: string) => {
    if (!key.endsWith("/source.view")) return null;
    const value = await bytes(key);

    return value && readView(value);
  };

  async function pinForRead(load: (directory: string) => Promise<string | null>): Promise<ScratchSourceFile | null> {
    await mkdir(active, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(active, "read-"));

    const release = () => {
      void rm(directory, { recursive: true, force: true }).catch((error) => console.warn("Could not release a scratch Source read", error));
    };

    try {
      const path = await load(directory);

      if (path) return { path, file: Bun.file(path), release };
      release();

      return null;
    } catch (error) {
      release();
      throw error;
    }
  }

  const open = async (key: string, workspaceId: string): Promise<Blob | null> => {
    assertWorkspaceKey(key, workspaceId);

    if (!key.endsWith("/source.view") && !key.endsWith("/source.pdfview")) {
      const value = await bytes(key);

      return value && new Blob([value]);
    }

    const cacheRevision = cache.revision;
    await mkdir(active, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(active, "view-"));

    try {
      const source = await resolveProcessingSource(key, directory, workspaceId, cacheRevision);

      if (!source.pages || !await Bun.file(source.path).exists()) return null;

      return new Blob([Uint8Array.from(await materializePdfPages(source.path, source.pages))], { type: "application/pdf" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  const newJobKey = ({ workspaceId, jobId, extension }: { workspaceId: string; jobId: string; extension: string }) =>
    `workspaces/${identifier(workspaceId)}/working/jobs/${identifier(jobId)}/${crypto.randomUUID()}/source.${identifier(extension)}`;

  async function erasePrefix(relative: string, run: EraseWorkspaceSource) {
    for await (const item of objects.list(prefix + relative)) {
      await run(() => objects.delete(item.key));
    }
  }

  return {
    objects,
    clearCache: cache.clear,
    eraseWorkspaceCache,
    newJobKey,
    workingObjectKey: qualified,
    async referenceRetainedOriginal({ workspaceId, jobId, temporaryPath, size }) {
      const key = newJobKey({ workspaceId, jobId, extension: "retained" });

      await cache.remember(cacheEntry(key), temporaryPath, size).catch(() => {});

      return key;
    },
    staging: {
      put: async ({ workspaceId, purpose, file, mimeType }) => {
        const scope = useLegacyStaging() ? workspaceScope(workspaceId) + "staging/" : stagingScope(workspaceId);
        const key = `${scope}${identifier(purpose)}/${crypto.randomUUID()}`;
        await writeSource(key, file, mimeType);

        return key;
      },
      open,
      delete: remove,
    },
    async sweepStaging(runItem = runUnclaimedScheduledItem, signal) {
      const cutoff = Date.now() - 24 * 60 * 60_000;

      async function sweep(relative: string) {
        for await (const item of objects.list(prefix + relative)) {
          signal?.throwIfAborted();
          const key = item.key.slice(prefix.length);

          if ((isInstallationStagingKey(key) || LEGACY_STAGING_KEY.test(key)) && Date.parse(item.lastModified ?? "") < cutoff) {
            const workspaceId = key.split("/")[1]!;
            await runItem(key, () => remove(key, workspaceId));
          }
        }
      }

      await sweep(installationStagingPrefix);

      const workspaces = prefix + "workspaces/";

      for await (const scope of objects.listPrefixes(workspaces)) {
        signal?.throwIfAborted();
        const workspaceId = scope.slice(workspaces.length, -1);

        if (ID.test(workspaceId)) await sweep(workspaceScope(workspaceId) + "staging/");
      }
    },
    resolveProcessingSource,
    openForRead(key, workspaceId) {
      return pinForRead(async (directory) => {
        const source = await resolveProcessingSource(key, directory, workspaceId);
        const file = Bun.file(source.path);

        if (!await file.exists()) return null;

        if (source.pages) {
          const path = join(directory, "view.pdf");

          await writeFile(path, await materializePdfPages(source.path, source.pages), { mode: 0o600 });

          return path;
        }

        return source.path;
      });
    },
    async cachedFile({ workspaceId, identity, load }) {
      const entry = { key: identity, scope: prefix + workspaceScope(workspaceId) };
      const revision = cache.revision;

      const read = await pinForRead(async (directory) => {
        const path = join(directory, "file");

        if (!await cache.pin(entry, path)) {
          await load(path);
          await cache.remember(entry, path, Bun.file(path).size, revision).catch(() => {});
        }

        return path;
      });

      if (!read) throw new Error("Scratch loader did not create a file");

      return read;
    },
    delete: remove,
    completionCleanup(key, workspaceId) {
      // Legacy views need a second delete for their backing object.
      if (!queueDeletes || key.endsWith("/source.view")) return null;
      assertWorkspaceKey(key, workspaceId);

      return {
        object: key.endsWith("/source.retained") ? null : qualified(key),
        evict: () => cache.remove(cacheEntry(key)),
      };
    },
    deferDelete: (key, workspaceId) => remove(key, workspaceId, true),
    async eraseWorkspace(workspaceId, run = (erase) => erase()) {
      const workspace = workspaceScope(workspaceId);
      await erasePrefix(workspace + "working/", run);
      await erasePrefix(workspace + "staging/", run);
      await erasePrefix(stagingScope(workspaceId), run);
      await run(() => eraseWorkspaceCache(workspaceId));
    },
    open,
    async promoteTemporary({ workspaceId, jobId, mimeType, temporaryPath, destinationKey, publication }) {
      const key = destinationKey ?? newJobKey({ workspaceId, jobId, extension: extensionFor(mimeType) });
      assertWorkspaceKey(key, workspaceId);
      await writeSource(key, Bun.file(temporaryPath), mimeType, temporaryPath, publication);
      await rm(temporaryPath, { force: true });

      return key;
    },
    async read(key, workspaceId) {
      const file = await open(key, workspaceId);

      return file && new Uint8Array(await file.arrayBuffer());
    },
    async write({ workspaceId, jobId, mimeType, bytes, destinationKey }) {
      const key = destinationKey ?? newJobKey({ workspaceId, jobId, extension: extensionFor(mimeType) });
      assertWorkspaceKey(key, workspaceId);
      await writeSource(key, new Blob([bytes instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes)]), mimeType);

      return key;
    },
  };
}

function identifier(value: string): string {
  if (!ID.test(value)) throw new Error("Invalid installation Source identifier");

  return value;
}

function extensionFor(mimeType: string): string {
  const extension = sourceFileExtension(mimeType);

  if (!extension) throw new Error("Unsupported Source file MIME type");

  return extension;
}

function backingKey(viewKey: string): string {
  return viewKey.replace(/source\.view$/, "source.backing");
}

function readView(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) {
  const value = parseJson(new TextDecoder().decode(bytes));

  if (!isJsonObject(value) || value.version !== 1 || !isString(value.identity)) throw new Error("Invalid PDF Source view");

  return { identity: value.identity, pages: validatePdfPageSelection(value.pages, 10_000) };
}

async function readPackedViewHeader(file: Bun.BunFile) {
  // Up to 10,000 page numbers and an opaque Source identity fit in 128 KiB.
  const header = new Uint8Array(await file.slice(0, 128 * 1024).arrayBuffer());
  const end = header.indexOf(0x0a);

  if (end < 0 || end === file.size - 1) throw new Error("Invalid packed PDF Source view");

  return { view: readView(header.subarray(0, end)), offset: end + 1 };
}
