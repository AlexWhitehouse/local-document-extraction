import { stat } from "node:fs/promises";
import { isString, isNumber, isJsonObject, parseJson } from "../../../shared/json";
import { createPdfProcessPool, InvalidPdfSourceFileError, PdfSourceFileLimitError } from "./pdfProcessPool";
import { PDF_INSPECTION_LIMITS as limits } from "./pdfInspectionLimits";

export { InvalidPdfSourceFileError, PdfSourceFileCapacityError, PdfSourceFileLimitError } from "./pdfProcessPool";

/** Isolated, recycled PDFium workers keep hostile uploads outside the API process. */
export function createPdfSourceFilePageCounter({
  maxConcurrent = limits.concurrent,
  maxQueued = limits.queued,
  timeoutMs = limits.wallTimeMs,
  queueTimeoutMs = limits.wallTimeMs,
}: { maxConcurrent?: number; maxQueued?: number; timeoutMs?: number; queueTimeoutMs?: number } = {}) {
  const pool = createPdfProcessPool(
    limits.workerIdleMs,
    {
      documents: limits.workerDocuments,
      recycleRssBytes: limits.workerRssBytes,
      hardRssBytes: limits.workerHardRssBytes,
    },
    {
      maxConcurrent,
      maxQueued,
      queueTimeoutMs,
      maxReservedBytes: limits.reservedSourceBytes,
      cancellationMessage: "PDF inspection cancelled",
    },
  );

  return {
    diagnostics: pool.diagnostics,
    close: pool.close,
    async count(sourceBytes: ArrayBuffer | Uint8Array | string, signal?: AbortSignal): Promise<number> {
      signal?.throwIfAborted();

      const sourceSize = isString(sourceBytes) ? (await stat(sourceBytes)).size : sourceBytes.byteLength;

      if (sourceSize > limits.sourceBytes) throw new PdfSourceFileLimitError();

      if (isString(sourceBytes) && new TextEncoder().encode(sourceBytes).byteLength > 4096) throw new InvalidPdfSourceFileError();

      return pool.run({
        bytes: sourceSize,
        signal,
        timeoutMs,
        request: { operation: "inspect" },
        source: () => isString(sourceBytes) || sourceBytes instanceof Uint8Array ? sourceBytes : new Uint8Array(sourceBytes),
        bounds: { maxArtifacts: 1, artifactBytes: 256, totalBytes: 256 },
        accept: ([artifact]) => {
          const output = artifact ? parseJson(new TextDecoder().decode(artifact)) : null;
          const pages = isJsonObject(output) ? output.pages : null;

          if (!isNumber(pages) || !Number.isSafeInteger(pages) || pages < 1 || pages > limits.pages) throw new InvalidPdfSourceFileError();

          return pages;
        },
      });
    },
  };
}

const pdfSourceFilePageCounter = createPdfSourceFilePageCounter();

export const countPdfSourceFilePages = pdfSourceFilePageCounter.count;

export const getPdfInspectionSnapshot = pdfSourceFilePageCounter.diagnostics;

export const closePdfInspection = pdfSourceFilePageCounter.close;
