import { stat } from "node:fs/promises";
import { isString, isNumber, isJsonObject, parseJson } from "../../../shared/json";
import { createPdfProcessPool, exchangePdfWorker, PdfWorkerFailure, type PdfProcessWorker } from "./pdfProcessPool";
import { PDF_INSPECTION_LIMITS as limits } from "./pdfInspectionLimits";
import { PDF_WORKER_WIRE } from "./pdfWorkerWire";

export class InvalidPdfSourceFileError extends Error {
  code = "invalid_pdf_source_file" as const;
  constructor() {
    super("PDF Source file could not be read");
  }
}

export class PdfSourceFileLimitError extends Error {
  code = "pdf_source_file_limit_exceeded" as const;
  constructor() {
    super("PDF Source file exceeds safe processing limits");
  }
}

export { PdfSourceFileCapacityError } from "./pdfProcessPool";

/** Isolated, recycled PDFium workers keep hostile uploads outside the API process. */
export function createPdfSourceFilePageCounter({
  maxConcurrent = limits.concurrent,
  maxQueued = limits.queued,
  timeoutMs = limits.wallTimeMs,
  queueTimeoutMs = limits.wallTimeMs,
}: { maxConcurrent?: number; maxQueued?: number; timeoutMs?: number; queueTimeoutMs?: number } = {}) {
  if (
    !Number.isSafeInteger(maxConcurrent) ||
    maxConcurrent < 1 ||
    !Number.isSafeInteger(maxQueued) ||
    maxQueued < 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    !Number.isSafeInteger(queueTimeoutMs) ||
    queueTimeoutMs < 1
  )
    throw new Error("Invalid PDF inspection capacity");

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
    snapshot: pool.snapshot,
    diagnostics: pool.diagnostics,
    close: pool.close,
    async count(sourceBytes: ArrayBuffer | Uint8Array | string, signal?: AbortSignal): Promise<number> {
      signal?.throwIfAborted();

      const sourceSize = isString(sourceBytes) ? (await stat(sourceBytes)).size : sourceBytes.byteLength;

      if (sourceSize > limits.sourceBytes) throw new PdfSourceFileLimitError();

      if (isString(sourceBytes) && new TextEncoder().encode(sourceBytes).byteLength > 4096) throw new InvalidPdfSourceFileError();
      const release = await pool.acquire(sourceSize, signal);
      let worker: PdfProcessWorker | undefined;
      let reusable = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const terminate = () => {
        worker?.child.kill("SIGKILL");
      };

      try {
        signal?.throwIfAborted();
        worker = await pool.take();
        timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);
        signal?.addEventListener("abort", terminate, { once: true });
        signal?.throwIfAborted();
        const source = isString(sourceBytes) ? sourceBytes : sourceBytes instanceof Uint8Array ? sourceBytes : new Uint8Array(sourceBytes);
        const result = await exchangePdfWorker(worker, { operation: "inspect" }, source, { maxArtifacts: 1, artifactBytes: 256, totalBytes: 256 });

        if (timedOut) throw new PdfSourceFileLimitError();
        signal?.throwIfAborted();
        const output = result.artifacts[0] ? parseJson(new TextDecoder().decode(result.artifacts[0])) : null;
        const pages = isJsonObject(output) ? output.pages : null;

        if (!isNumber(pages) || !Number.isSafeInteger(pages) || pages < 1 || pages > limits.pages) throw new InvalidPdfSourceFileError();
        reusable = result.reusable;

        return pages;
      } catch (error) {
        if (signal?.aborted) throw new DOMException("PDF inspection cancelled", "AbortError");

        if (timedOut || (error instanceof PdfWorkerFailure && error.status === PDF_WORKER_WIRE.limitStatus)) throw new PdfSourceFileLimitError();

        if (error instanceof InvalidPdfSourceFileError || error instanceof PdfSourceFileLimitError) throw error;
        throw new InvalidPdfSourceFileError();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", terminate);

        await release(worker, reusable && !signal?.aborted);
      }
    },
  };
}

const pdfSourceFilePageCounter = createPdfSourceFilePageCounter();

export const countPdfSourceFilePages = pdfSourceFilePageCounter.count;

export const getPdfInspectionSnapshot = pdfSourceFilePageCounter.diagnostics;

export const closePdfInspection = pdfSourceFilePageCounter.close;
