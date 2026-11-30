import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { sourceFileExtension } from "../../shared/sourceFileTypes";
import { materializePdfPages, validatePdfPageSelection } from "./lib/pdfPageOperations";
import type { S3SourceStorageConfiguration } from "./localConfiguration";
import { createS3SourceObjectStore, SourceObjectExistsError, SourceObjectMissingError } from "./s3SourceObjectStore";
import { createSourceScratchCache, SOURCE_ACTIVE_DIRECTORY } from "./sourceScratchCache";
import type { LocalSourceFileStore, SourceStaging } from "./sourceFileStore";

const ID = /^[a-zA-Z0-9_-]+$/;

const WORKING_KEY = /^workspaces\/[a-zA-Z0-9_-]+\/working\/jobs\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/source\.[a-z]+$/;

const STAGING_KEY = /^workspaces\/[a-zA-Z0-9_-]+\/staging\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/;

export function createInstallationSourceFiles({
  configuration,
  namespace,
  stateDirectory,
  cacheBytes = 512 * 1024 * 1024,
}: {
  configuration: S3SourceStorageConfiguration;
  namespace: string;
  stateDirectory: string;
  cacheBytes?: number;
}): LocalSourceFileStore & {
  objects: ReturnType<typeof createS3SourceObjectStore>;
  staging: SourceStaging;
  createPdfView: NonNullable<LocalSourceFileStore["createPdfView"]>;
  resolveProcessingSource: NonNullable<LocalSourceFileStore["resolveProcessingSource"]>;
  sweepStaging(): Promise<void>;
} {
  const objects = createS3SourceObjectStore(configuration, { writeOnce: true });
  const prefix = `${configuration.prefix}${identifier(namespace)}/`;
  const cache = createSourceScratchCache(stateDirectory, cacheBytes);
  const active = join(stateDirectory, SOURCE_ACTIVE_DIRECTORY);

  const qualified = (key: string) => {
    if (!WORKING_KEY.test(key) && !STAGING_KEY.test(key)) throw new Error("Invalid installation Source key");

    return prefix + key;
  };

  const cacheEntry = (key: string) => ({ key: qualified(key), scope: `${prefix}workspaces/${key.split("/")[1]}/` });

  const bytes = async (key: string) => {
    try {
      return await objects.bytes(qualified(key));
    } catch (error) {
      if (error instanceof SourceObjectMissingError) return null;
      throw error;
    }
  };

  const remove = async (key: string) => {
    const object = qualified(key);

    if (!key.endsWith("/source.retained")) await objects.delete(object);
    await cache.remove(cacheEntry(key));

    if (key.endsWith("/source.view")) {
      const backing = backingKey(key);
      await objects.delete(prefix + backing);
      await cache.remove(cacheEntry(backing));
    }
  };

  const deleteBatch = async (keys: string[]) => {
    if (keys.length < 2) return Promise.allSettled(keys.map(remove));
    const objectsToDelete: string[] = [];

    try {
      for (const key of keys) {
        if (key.endsWith("/source.retained")) continue;
        objectsToDelete.push(qualified(key));

        if (key.endsWith("/source.view")) objectsToDelete.push(qualified(backingKey(key)));
      }
    } catch {
      return Promise.allSettled(keys.map(remove));
    }

    const removed = await objects.deleteMany(objectsToDelete).catch(() => false);

    if (!removed) return Promise.allSettled(keys.map(remove));

    return Promise.allSettled(keys.map(async (key) => {
      await cache.remove(cacheEntry(key));

      if (key.endsWith("/source.view")) await cache.remove(cacheEntry(backingKey(key)));
    }));
  };

  const writeSource = async (key: string, file: Blob, mimeType: string, localPath?: string) => {
    const object = qualified(key);

    try {
      await objects.put({ key: object, file, mimeType });
    } catch (error) {
      if (!(error instanceof SourceObjectExistsError)) await objects.delete(object).catch(() => {});
      throw error;
    }

    if (localPath) await cache.remember(cacheEntry(key), localPath, file.size).catch(() => {});
  };

  const fileFor = async (key: string, path: string): Promise<boolean> => {
    const entry = cacheEntry(key);

    if (await cache.pin(entry, path)) return true;

    if (key.endsWith("/source.retained")) return false;
    const value = await bytes(key);

    if (!value) return false;
    await writeFile(path, new Uint8Array(value), { mode: 0o600 });
    await cache.remember(entry, path, value.byteLength).catch(() => {});

    return true;
  };

  const resolveProcessingSource: NonNullable<LocalSourceFileStore["resolveProcessingSource"]> = async (key, directory) => {
    const path = join(directory, `source-${crypto.randomUUID()}`);

    if (key.endsWith("/source.pdfview")) {
      const packed = unpackPdfView(await bytes(key));

      if (!packed) return { path, identity: key };
      await writeFile(path, packed.pdf, { mode: 0o600 });

      return { path, ...packed.view };
    }

    const view = await readLegacyView(key);
    await fileFor(view ? backingKey(key) : key, path);

    return view ? { path, ...view } : { path, identity: key };
  };

  const readLegacyView = async (key: string) => {
    if (!key.endsWith("/source.view")) return null;
    const value = await bytes(key);

    return value && readView(value);
  };

  const open = async (key: string): Promise<Blob | null> => {
    if (!key.endsWith("/source.view") && !key.endsWith("/source.pdfview")) {
      const value = await bytes(key);

      return value && new Blob([value]);
    }

    await mkdir(active, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(active, "view-"));

    try {
      const source = await resolveProcessingSource(key, directory);

      if (!source.pages || !await Bun.file(source.path).exists()) return null;

      return new Blob([Uint8Array.from(await materializePdfPages(Bun.file(source.path), source.pages))], { type: "application/pdf" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  const newJobKey = ({ workspaceId, jobId, extension }: { workspaceId: string; jobId: string; extension: string }) =>
    `workspaces/${identifier(workspaceId)}/working/jobs/${identifier(jobId)}/${crypto.randomUUID()}/source.${identifier(extension === "view" ? "pdfview" : extension)}`;

  async function erasePrefix(relative: string) {
    for await (const item of objects.list(prefix + relative)) {
      await objects.delete(item.key);
    }
  }

  return {
    objects,
    newJobKey,
    async referenceRetainedOriginal({ workspaceId, jobId, temporaryPath, size }) {
      const key = newJobKey({ workspaceId, jobId, extension: "retained" });

      if (temporaryPath) await cache.remember(cacheEntry(key), temporaryPath, size).catch(() => {});

      return key;
    },
    staging: {
      put: async ({ workspaceId, purpose, file, mimeType }) => {
        const key = `workspaces/${identifier(workspaceId)}/staging/${identifier(purpose)}/${crypto.randomUUID()}`;
        await writeSource(key, file, mimeType);

        return key;
      },
      open,
      delete: remove,
    },
    async sweepStaging() {
      const cutoff = Date.now() - 24 * 60 * 60_000;

      for await (const item of objects.list(prefix + "workspaces/")) {
        const key = item.key.slice(prefix.length);

        if (STAGING_KEY.test(key) && Date.parse(item.lastModified ?? "") < cutoff) await remove(key);
      }
    },
    resolveProcessingSource,
    async createPdfView({ workspaceId, jobId, sourceFileKey, pages, destinationKey }) {
      if (!sourceFileKey.startsWith(`workspaces/${workspaceId}/`)) throw new Error("Source view must stay within its Workspace");
      const key = destinationKey ?? newJobKey({ workspaceId, jobId, extension: "view" });

      if (!key.endsWith("/source.pdfview")) throw new Error("A new PDF view requires a packed Source key");
      const packed = sourceFileKey.endsWith("/source.pdfview") ? unpackPdfView(await bytes(sourceFileKey)) : null;
      const legacy = await readLegacyView(sourceFileKey);
      const previous = packed?.view ?? legacy;
      const selected = validatePdfPageSelection(pages, previous?.pages.length ?? 10_000);
      const backing = packed?.pdf ?? await bytes(legacy ? backingKey(sourceFileKey) : sourceFileKey);

      if (!backing) throw new Error("Source view backing PDF is missing");

      const manifest = {
        version: 1,
        identity: previous?.identity ?? sourceFileKey,
        pages: previous ? selected.map((page) => previous.pages[page - 1]!) : selected,
      };

      await writeSource(key, new Blob([JSON.stringify(manifest), "\n", backing]), "application/octet-stream");

      return key;
    },
    delete: remove,
    deleteBatch,
    async eraseWorkspace(workspaceId) {
      const workspace = `workspaces/${identifier(workspaceId)}/`;
      await erasePrefix(workspace + "working/");
      await erasePrefix(workspace + "staging/");
      await cache.eraseScope(prefix + workspace);
    },
    open,
    async promoteTemporary({ workspaceId, jobId, mimeType, temporaryPath, destinationKey }) {
      const key = destinationKey ?? newJobKey({ workspaceId, jobId, extension: extensionFor(mimeType) });
      await writeSource(key, Bun.file(temporaryPath), mimeType, temporaryPath);
      await rm(temporaryPath, { force: true });

      return key;
    },
    async read(key) {
      const file = await open(key);

      return file && new Uint8Array(await file.arrayBuffer());
    },
    async write({ workspaceId, jobId, mimeType, bytes, destinationKey }) {
      const key = destinationKey ?? newJobKey({ workspaceId, jobId, extension: extensionFor(mimeType) });
      const file = new Blob([bytes instanceof ArrayBuffer ? bytes : Uint8Array.from(bytes)]);
      await writeSource(key, file, mimeType);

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

function unpackPdfView(bytes: ArrayBuffer | null) {
  if (!bytes) return null;
  const file = new Uint8Array(bytes);
  // Up to 10,000 page numbers and an opaque Source identity fit in 128 KiB.
  const end = file.subarray(0, 128 * 1024).indexOf(0x0a);

  if (end < 0 || end === file.length - 1) throw new Error("Invalid packed PDF Source view");

  return { view: readView(file.subarray(0, end)), pdf: file.subarray(end + 1) };
}
