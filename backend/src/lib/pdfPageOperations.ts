import { isNumber, isJsonArray, isString, parseJson, type JsonValue } from "../../../shared/json";
import {
  createPdfProcessPool,
  InvalidPdfSourceFileError,
  PDF_WORKER_WIRE as wire,
  PdfSourceFileCapacityError,
  PdfSourceFileLimitError,
} from "./pdfProcessPool";
import { PDF_INSPECTION_LIMITS } from "./pdfInspectionLimits";

export const PDF_PAGE_OPERATION_LIMITS = Object.freeze({
  sourceBytes: wire.sourceBytes,
  artifactBytes: wire.artifactBytes,
  totalArtifactBytes: wire.totalArtifactBytes,
  previewBytes: 16 * 1024 * 1024,
  groups: 100,
  pages: PDF_INSPECTION_LIMITS.pages,
  wallTimeMs: 20_000,
  // Rendering a whole Document for a model call can take far longer than one page.
  renderWallTimeMs: 300_000,
  concurrent: 4,
  queued: 8,
  metadataBytes: wire.metadataBytes,
  workerDocuments: 128,
  workerRssBytes: 384 * 1024 * 1024,
  workerHardRssBytes: 1024 * 1024 * 1024,
  workerIdleMs: 5_000,
});

export class PdfPageSelectionError extends Error {
  code = "invalid_page_selection" as const;
}

/** Physical page numbers, preserved in original order. Never silently deduplicate. */
export function validatePdfPageSelection(value: JsonValue | undefined, pageCount: number): number[] {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > PDF_PAGE_OPERATION_LIMITS.pages)
    throw new PdfPageSelectionError("Invalid source page count");

  if (!isJsonArray(value) || !value.length || value.length > pageCount)
    throw new PdfPageSelectionError("Select at least one source page");
  const seen = new Set<number>();

  for (const page of value) {
    if (!isNumber(page) || !Number.isSafeInteger(page) || page < 1 || page > pageCount || seen.has(page))
      throw new PdfPageSelectionError("Page selection must contain unique, in-range physical page numbers");
    seen.add(page);
  }

  return [...seen].sort((a, b) => a - b);
}

/** A private file path is read by the worker directly, without copying bytes through the API. */
type PdfInput = string | Blob | Uint8Array | ArrayBuffer;

export type PdfPageOperation =
  | { operation: "materialize"; groups: number[][] }
  | { operation: "preview"; page: number }
  | { operation: "blank"; pages: number[] }
  | { operation: "render"; compression?: "best" };

/** Bounded, cancellable subprocess queue. Source bytes are read only after admission. */
export function createPdfPageOperations(
  options: { timeoutMs?: number; queueTimeoutMs?: number; maxConcurrent?: number; maxQueued?: number; workerHardRssBytes?: number } = {},
) {
  const timeoutMs = options.timeoutMs ?? PDF_PAGE_OPERATION_LIMITS.wallTimeMs;

  const pool = createPdfProcessPool(
    PDF_PAGE_OPERATION_LIMITS.workerIdleMs,
    {
      documents: PDF_PAGE_OPERATION_LIMITS.workerDocuments,
      recycleRssBytes: PDF_PAGE_OPERATION_LIMITS.workerRssBytes,
      hardRssBytes: options.workerHardRssBytes ?? PDF_PAGE_OPERATION_LIMITS.workerHardRssBytes,
    },
    {
      maxConcurrent: options.maxConcurrent ?? PDF_PAGE_OPERATION_LIMITS.concurrent,
      maxQueued: options.maxQueued ?? PDF_PAGE_OPERATION_LIMITS.queued,
      queueTimeoutMs: options.queueTimeoutMs ?? PDF_PAGE_OPERATION_LIMITS.wallTimeMs,
      cancellationMessage: "PDF operation cancelled",
    },
  );

  const run = async (source: PdfInput, operation: PdfPageOperation, signal?: AbortSignal): Promise<Uint8Array[]> => {
    const sourceSize = isString(source) ? Bun.file(source).size : source instanceof Blob ? source.size : source.byteLength;
    signal?.throwIfAborted();

    if (!sourceSize || sourceSize > PDF_PAGE_OPERATION_LIMITS.sourceBytes) throw new PdfSourceFileLimitError();

    if (operation.operation === "materialize") {
      if (!operation.groups.length || operation.groups.length > PDF_PAGE_OPERATION_LIMITS.groups)
        throw new PdfSourceFileLimitError();
      const seen = new Set<number>();
      operation = {
        operation: "materialize",
        groups: operation.groups.map((group) => {
          const pages = validatePdfPageSelection(group, PDF_PAGE_OPERATION_LIMITS.pages);

          for (const page of pages) {
            if (seen.has(page)) throw new PdfPageSelectionError("Page groups must not overlap");
            seen.add(page);
          }

          return pages;
        }),
      };
    } else if (operation.operation === "blank") {
      operation = {
        operation: "blank",
        pages: validatePdfPageSelection(operation.pages, PDF_PAGE_OPERATION_LIMITS.pages),
      };
    } else if (
      operation.operation === "preview" &&
      (!Number.isSafeInteger(operation.page) || operation.page < 1 || operation.page > PDF_PAGE_OPERATION_LIMITS.pages)
    )
      throw new PdfPageSelectionError("Invalid preview page");

    // This precheck measures the operation before the sender adds source_path.
    if (new TextEncoder().encode(JSON.stringify(operation)).byteLength > PDF_PAGE_OPERATION_LIMITS.metadataBytes)
      throw new PdfSourceFileLimitError();

    const bounds =
      operation.operation === "materialize"
        ? { maxArtifacts: operation.groups.length, totalBytes: PDF_PAGE_OPERATION_LIMITS.totalArtifactBytes }
        : operation.operation === "render"
          ? { maxArtifacts: wire.artifactFrames, totalBytes: PDF_PAGE_OPERATION_LIMITS.totalArtifactBytes }
          : operation.operation === "blank"
            ? { maxArtifacts: 1, totalBytes: 256 * 1024 }
            : { maxArtifacts: 1, totalBytes: PDF_PAGE_OPERATION_LIMITS.previewBytes };

    return pool.run({
      bytes: 0,
      signal,
      timeoutMs: operation.operation === "render" ? Math.max(timeoutMs, PDF_PAGE_OPERATION_LIMITS.renderWallTimeMs) : timeoutMs,
      request: operation,
      source: async () =>
        isString(source) || source instanceof Uint8Array
          ? source
          : new Uint8Array(source instanceof Blob ? await source.arrayBuffer() : source),
      bounds: { ...bounds, artifactBytes: PDF_PAGE_OPERATION_LIMITS.artifactBytes },
      accept: (artifacts) => {
        if (operation.operation !== "render" && artifacts.length !== bounds.maxArtifacts) throw new InvalidPdfSourceFileError();

        return artifacts;
      },
      rejection: (status) =>
        status === wire.selectionStatus
          ? new PdfPageSelectionError("Page selection must contain unique, in-range physical page numbers")
          : undefined,
      rawSetupErrors: true,
    });
  };

  return {
    diagnostics: () => {
      const { active, queued, idle, spawned } = pool.diagnostics();

      return { active, queued, idle, spawned };
    },
    close: pool.close,
    async blank(source: PdfInput, pages: number[], signal?: AbortSignal): Promise<number[]> {
      const [output] = await run(source, { operation: "blank", pages }, signal);
      const results = parseJson(new TextDecoder().decode(output));

      if (!isJsonArray(results) || !results.every((page): page is number => isNumber(page) && pages.includes(page)))
        throw new InvalidPdfSourceFileError();

      return results;
    },
    async materialize(source: PdfInput, groups: number[][], signal?: AbortSignal) {
      return run(source, { operation: "materialize", groups }, signal);
    },
    async preview(source: PdfInput, page: number, signal?: AbortSignal) {
      return (await run(source, { operation: "preview", page }, signal))[0]!;
    },
    /** Every page as lossless PNG, exactly as the Go processor sends rendered pages to models. */
    async render(source: PdfInput, signal?: AbortSignal) {
      try {
        return await run(source, { operation: "render" }, signal);
      } catch (error) {
        // Maximum DEFLATE effort keeps pages within the payload limit when fast compression alone does not.
        if (!(error instanceof PdfSourceFileLimitError) || signal?.aborted) throw error;

        return run(source, { operation: "render", compression: "best" }, signal);
      }
    },
  };
}

const operations = createPdfPageOperations();

export const materializePdfPageGroups = operations.materialize;

export const renderPdfPagePreview = operations.preview;

export const verifyPdfBlankPages = operations.blank;

export const renderPdfPages = operations.render;

export const getPdfPageOperationsSnapshot = operations.diagnostics;

export const closePdfPageOperations = operations.close;

export async function materializePdfPages(
  source: PdfInput,
  pages: number[],
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return (await materializePdfPageGroups(source, [pages], signal))[0]!;
}

/** Retry only local admission, before PDF work starts; never repeat a model decision. */
export async function withPdfOperationCapacity<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const deadline = performance.now() + PDF_PAGE_OPERATION_LIMITS.wallTimeMs * 3;

  for (;;) {
    signal.throwIfAborted();

    try {
      return await work();
    } catch (error) {
      signal.throwIfAborted();

      if (!(error instanceof PdfSourceFileCapacityError) || performance.now() >= deadline) throw error;
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };

        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, 100);

        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }
}
