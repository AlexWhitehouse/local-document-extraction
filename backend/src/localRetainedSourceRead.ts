import type { LocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import type { LocalSourceFileStore } from "./sourceFileStore";
import { SourceObjectMissingError } from "./s3SourceObjectStore";

type RetainedSourceReference = { source_file_key: string | null; retained_object_key: string | null };

type RetainedSourceRead =
  | {
      ok: true;
      size: number;
      stream(): ReadableStream<Uint8Array>;
      release(): void;
      /** Local consumers can use the original Blob directly. */
      file: Blob | null;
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
    sourceFileStore: Pick<LocalSourceFileStore, "open">;
  },
  { missingLocalOpen = "unavailable", workspaceId }: { missingLocalOpen?: "missing" | "unavailable"; workspaceId: string },
): Promise<RetainedSourceRead> {
  if (source.retained_object_key) {
    if (!sourceObjects) return { ok: false, reason: "unavailable" };
    let release: (() => void) | null = null;

    try {
      release = await sourceObjects.acquireRead(source.retained_object_key, workspaceId);

      if (!release) return { ok: false, reason: "unavailable" };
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
