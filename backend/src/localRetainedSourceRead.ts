import type { LocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import type { LocalSourceFileStore } from "./sourceFileStore";
import { SourceObjectMissingError } from "./s3SourceObjectStore";
import { writeBoundedSourceStream } from "./sourceFileStreams";

type RetainedSourceReference = { source_file_key: string | null; retained_object_key: string | null };

type RetainedSourceRead =
  | {
      ok: true;
      size: number;
      stream(): ReadableStream<Uint8Array>;
      release(): void;
      /** Local consumers can use the original Blob directly. */
      file: Blob | null;
      path?: string;
    }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "unavailable"; cause?: unknown };

/** Opens the selected original without starting a body read. A successful caller owns the read lease. */
export async function openRetainedSource(
  source: RetainedSourceReference,
  {
    sourceObjects,
    sourceFileStore,
  }: {
    sourceObjects?: Pick<LocalRetainedSourceObjects, "acquireRead" | "store">;
    sourceFileStore: Pick<LocalSourceFileStore, "open" | "openForRead" | "cachedFile">;
  },
  { missingLocalOpen = "unavailable", workspaceId, scratchSignal }: {
    missingLocalOpen?: "missing" | "unavailable"; workspaceId: string; scratchSignal?: AbortSignal;
  },
): Promise<RetainedSourceRead> {
  if (source.retained_object_key) {
    if (!sourceObjects) return { ok: false, reason: "unavailable" };
    let release: (() => void) | null = null;

    try {
      release = await sourceObjects.acquireRead(source.retained_object_key, workspaceId);

      if (!release) return { ok: false, reason: "unavailable" };
      const key = source.retained_object_key;

      if (scratchSignal && sourceFileStore.cachedFile) {
        const acquired = release;

        const pinned = await sourceFileStore.cachedFile({
          workspaceId, identity: key,
          async load(path) {
            const object = await sourceObjects.store.open(key, workspaceId);
            const size = await writeBoundedSourceStream(object.stream(), path, object.size, scratchSignal);

            if (size !== object.size) throw new Error("Retained Source size changed while downloading");
          },
        });

        return {
          ok: true, size: pinned.file.size, stream: () => pinned.file.stream(), file: null, path: pinned.path,
          release: () => { pinned.release(); acquired(); },
        };
      }

      const object = await sourceObjects.store.open(source.retained_object_key, workspaceId);

      return { ok: true, size: object.size, stream: () => object.stream(), release, file: null };
    } catch (error) {
      release?.();

      if (error instanceof SourceObjectMissingError) return { ok: false, reason: "missing" };
      console.warn("Retained original could not be read from object storage", error);

      return { ok: false, reason: "unavailable", cause: error };
    }
  }

  try {
    if (scratchSignal && sourceFileStore.openForRead && source.source_file_key) {
      const pinned = await sourceFileStore.openForRead(source.source_file_key, workspaceId);

      return pinned
        ? { ok: true, size: pinned.file.size, stream: () => pinned.file.stream(), release: pinned.release, file: null, path: pinned.path }
        : { ok: false, reason: "missing" };
    }

    if (!sourceFileStore.open) {
      if (missingLocalOpen === "missing") return { ok: false, reason: "missing" };
      throw new Error("Source file store cannot open retained originals");
    }

    if (source.source_file_key === null) throw new Error("Retained Source has no local file key");
    const file = await sourceFileStore.open(source.source_file_key, workspaceId);

    return file
      ? { ok: true, size: file.size, stream: () => file.stream(), release: () => {}, file }
      : { ok: false, reason: "missing" };
  } catch (error) {
    if (error instanceof SourceObjectMissingError) return { ok: false, reason: "missing" };
    console.warn("Retained Source file could not be opened", error);

    return { ok: false, reason: "unavailable", cause: error };
  }
}
