import { fileURLToPath } from "node:url";
import { isJsonObject, isString, parseJson, type JsonObject } from "../../../shared/json";
import contract from "../../../backend-go/internal/pdfwire/contract.json";

/** Framing values shared with the Go worker; backend-go/internal/pdfwire/contract.json owns them. */
export const PDF_WORKER_WIRE = Object.freeze(contract);

export type PdfProcessWorker = {
  child: Bun.Subprocess<"pipe", "pipe", "ignore">;
  reader: ReturnType<typeof createPdfFrameReader>;
  idleTimer?: ReturnType<typeof setTimeout>;
};

export type PdfWorkerLimits = {
  /** Operations before a worker retires. */
  documents: number;
  /** Sampled peak RSS that retires a worker after its current operation. */
  recycleRssBytes: number;
  /** Peak RSS that ends a worker during an operation. */
  hardRssBytes: number;
};

/** Workers receive only their own settings, never the API's environment. */
type PdfWorkerEnvironment = {
  GO_PDF_WORKER_DOCUMENTS: string;
  GO_PDF_WORKER_RECYCLE_RSS_MIB: string;
  GO_PDF_WORKER_HARD_RSS_MIB: string;
  PDFIUM_LIBRARY?: string;
};

/** The PDFium worker the Go processor uses; GO_PDF_WORKER_BINARY overrides it for both. */
function pdfWorkerBinary(): string {
  return process.env.GO_PDF_WORKER_BINARY || fileURLToPath(new URL("../../../backend-go/bin/document-extraction-pdf", import.meta.url));
}

/** A negative status frame from the worker: 22 is a limit, 24 an invalid selection. */
class PdfWorkerFailure extends Error {
  constructor(readonly status: number) {
    super(`PDF worker rejected the operation (${status})`);
  }
}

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

export class PdfSourceFileCapacityError extends Error {
  code = "pdf_validation_capacity_unavailable" as const;
  constructor() {
    super("PDF validation capacity is temporarily full");
  }
}

/** Each pool admits bounded work before taking a process and reaps retired workers before returning permits. */
export function createPdfProcessPool(
  idleMs: number,
  limits: PdfWorkerLimits,
  {
    maxConcurrent,
    maxQueued,
    queueTimeoutMs,
    maxReservedBytes = Infinity,
    cancellationMessage,
  }: {
    maxConcurrent: number;
    maxQueued: number;
    queueTimeoutMs: number;
    maxReservedBytes?: number;
    cancellationMessage: string;
  },
) {
  const idle: PdfProcessWorker[] = [];
  const waiting: Array<() => void> = [];
  const drained = Promise.withResolvers<void>();
  let closing: Promise<void> | undefined;
  let accepting = true;
  let active = 0;
  let reservedBytes = 0;
  let spawned = 0;

  const env: PdfWorkerEnvironment = {
    GO_PDF_WORKER_DOCUMENTS: String(limits.documents),
    GO_PDF_WORKER_RECYCLE_RSS_MIB: String(Math.ceil(limits.recycleRssBytes / 2 ** 20)),
    GO_PDF_WORKER_HARD_RSS_MIB: String(Math.ceil(limits.hardRssBytes / 2 ** 20)),
  };

  if (process.env.PDFIUM_LIBRARY) env.PDFIUM_LIBRARY = process.env.PDFIUM_LIBRARY;

  const stop = async (worker: PdfProcessWorker) => {
    clearTimeout(worker.idleTimer);
    worker.child.kill("SIGKILL");
    await worker.child.exited;
    await worker.reader.close();
  };

  const put = (worker: PdfProcessWorker) => {
    worker.child.unref();
    idle.push(worker);
    worker.idleTimer = setTimeout(() => {
      const index = idle.indexOf(worker);

      if (index < 0) return;
      idle.splice(index, 1);
      void stop(worker);
    }, idleMs);
    worker.idleTimer.unref();
  };

  const release = async (bytes: number, worker: PdfProcessWorker | undefined, reusable: boolean) => {
    if (worker) {
      if (reusable && accepting) put(worker);
      else await stop(worker);
    }

    reservedBytes -= bytes;
    const next = waiting.shift();

    if (next) next();
    else active--;

    if (!accepting && !active) drained.resolve();
  };

  const close = async () => {
    accepting = false;
    await Promise.all(idle.splice(0).map(stop));

    if (active) await drained.promise;
  };

  const acquire = async (bytes: number, signal?: AbortSignal) => {
    signal?.throwIfAborted();

    if (!accepting || reservedBytes + bytes > maxReservedBytes || (active >= maxConcurrent && waiting.length >= maxQueued))
      throw new PdfSourceFileCapacityError();
    reservedBytes += bytes;

    if (active < maxConcurrent) active++;
    else {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        };

        const ready = () => {
          cleanup();
          resolve();
        };

        const fail = (error: Error) => {
          const index = waiting.indexOf(ready);

          if (index < 0) return;
          waiting.splice(index, 1);
          reservedBytes -= bytes;
          cleanup();
          reject(error);
        };

        const abort = () => fail(new DOMException(cancellationMessage, "AbortError"));
        const timer = setTimeout(() => fail(new PdfSourceFileCapacityError()), queueTimeoutMs);
        waiting.push(ready);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }

    return (worker: PdfProcessWorker | undefined, reusable: boolean) => release(bytes, worker, reusable);
  };

  const take = async (): Promise<PdfProcessWorker> => {
    for (;;) {
      const worker = idle.pop();

      if (!worker) break;
      clearTimeout(worker.idleTimer);

      if (worker.child.exitCode !== null) {
        await stop(worker);
        continue;
      }

      worker.child.ref();

      return worker;
    }

    const child = Bun.spawn([pdfWorkerBinary(), "serve"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env });

    spawned++;

    return { child, reader: createPdfFrameReader(child.stdout) };
  };

  return {
    diagnostics: () => ({ active, queued: waiting.length, reservedBytes, idle: idle.length, spawned }),
    close: () => closing ??= close(),
    acquire,
    take,
    /**
     * One admitted exchange under a deadline. The source is read only after admission. Worker
     * limits and the deadline become PdfSourceFileLimitError; `rejection` may name other
     * worker statuses, and anything else is an unreadable PDF. With `rawSetupErrors`, failures
     * before the exchange (cancellation, reading the source, starting a worker) propagate
     * unchanged, so an unavailable worker is not reported as a bad document.
     */
    async run<T>({ bytes, signal, timeoutMs, request, source, bounds, accept, rejection, rawSetupErrors = false }: {
      bytes: number;
      signal?: AbortSignal;
      timeoutMs: number;
      request: JsonObject;
      source: () => Uint8Array | string | Promise<Uint8Array | string>;
      bounds: { maxArtifacts: number; artifactBytes: number; totalBytes: number };
      accept: (artifacts: Uint8Array[]) => T;
      rejection?: (status: number) => Error | undefined;
      rawSetupErrors?: boolean;
    }): Promise<T> {
      const releaseWorker = await acquire(bytes, signal);
      let worker: PdfProcessWorker | undefined;
      let reusable = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const terminate = () => {
        worker?.child.kill("SIGKILL");
      };

      let settingUp = true;

      try {
        signal?.throwIfAborted();
        const input = await source();
        signal?.throwIfAborted();
        worker = await take();
        settingUp = false;
        timer = setTimeout(() => {
          timedOut = true;
          terminate();
        }, timeoutMs);
        signal?.addEventListener("abort", terminate, { once: true });
        signal?.throwIfAborted();
        const result = await exchangePdfWorker(worker, request, input, bounds);
        signal?.throwIfAborted();

        if (timedOut) throw new PdfSourceFileLimitError();
        const value = accept(result.artifacts);
        reusable = result.reusable;

        return value;
      } catch (error) {
        if (settingUp && rawSetupErrors) throw error;

        if (signal?.aborted) throw new DOMException(cancellationMessage, "AbortError");

        if (timedOut || (error instanceof PdfWorkerFailure && error.status === PDF_WORKER_WIRE.limitStatus)) throw new PdfSourceFileLimitError();
        const rejected = error instanceof PdfWorkerFailure ? rejection?.(error.status) : undefined;

        if (rejected) throw rejected;

        if (error instanceof InvalidPdfSourceFileError || error instanceof PdfSourceFileLimitError) throw error;
        throw new InvalidPdfSourceFileError();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", terminate);
        await releaseWorker(worker, reusable && !signal?.aborted);
      }
    },
  };
}

/**
 * One request: a metadata frame, then the source as inline bytes or, with an
 * empty frame, as a private path. Artifacts follow until a zero frame and its
 * retirement flag. Throws PdfWorkerFailure for a status frame, or for a memory
 * ceiling breach as status 22; other protocol failures are plain errors.
 */
export async function exchangePdfWorker(
  worker: PdfProcessWorker,
  request: JsonObject,
  source: Uint8Array | string,
  bounds: { maxArtifacts: number; artifactBytes: number; totalBytes: number },
): Promise<{ artifacts: Uint8Array[]; reusable: boolean }> {
  const metadata = new TextEncoder().encode(JSON.stringify(isString(source) ? { ...request, source_path: source } : request));
  const header = new Uint8Array(PDF_WORKER_WIRE.headerBytes);
  const view = new DataView(header.buffer);
  const { child, reader } = worker;

  view.setUint32(0, metadata.byteLength);
  child.stdin.write(header);
  child.stdin.write(metadata);
  view.setUint32(0, isString(source) ? 0 : source.byteLength);
  child.stdin.write(header);

  if (!isString(source)) child.stdin.write(source);
  await child.stdin.flush();
  const artifacts: Uint8Array[] = [];
  let size = 0;

  const read = async (length: number) => {
    const bytes = await reader.read(length);

    if (bytes) return bytes;

    if ((await child.exited) === PDF_WORKER_WIRE.memoryCeilingExit) throw new PdfWorkerFailure(PDF_WORKER_WIRE.limitStatus);
    throw new Error("PDF worker ended unexpectedly");
  };

  for (;;) {
    const length = new DataView((await read(PDF_WORKER_WIRE.headerBytes)).buffer).getInt32(0);

    // Renderer phase metrics are diagnostics for the Go processor.
    if (length === PDF_WORKER_WIRE.metricsMarker) {
      const metricsLength = new DataView((await read(PDF_WORKER_WIRE.headerBytes)).buffer).getUint32(0);

      if (metricsLength > PDF_WORKER_WIRE.metricsBytes || !isJsonObject(parseJson(new TextDecoder().decode(await read(metricsLength)))))
        throw new Error("Invalid PDF worker metrics");
      continue;
    }

    if (length < 0) throw new PdfWorkerFailure(-length);

    if (length === 0) {
      const retire = await read(1);

      if (retire[0] !== PDF_WORKER_WIRE.keepAlive && retire[0] !== PDF_WORKER_WIRE.retire) throw new Error("Invalid PDF worker retirement flag");

      return { artifacts, reusable: retire[0] === PDF_WORKER_WIRE.keepAlive };
    }

    size += length;

    if (length > bounds.artifactBytes || size > bounds.totalBytes || artifacts.length >= bounds.maxArtifacts)
      throw new PdfWorkerFailure(PDF_WORKER_WIRE.limitStatus);
    artifacts.push(await read(length));
  }
}

/** Exact framing across arbitrary pipe chunk boundaries, with no accumulating input history. */
export function createPdfFrameReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let pending: Uint8Array = new Uint8Array(0);

  return {
    async read(length: number): Promise<Uint8Array<ArrayBuffer> | null> {
      const output = new Uint8Array(length);
      let offset = 0;

      while (offset < length) {
        if (!pending.byteLength) {
          const next = await reader.read();

          if (next.done) {
            if (!offset) return null;
            throw new Error("Incomplete PDF frame");
          }

          pending = next.value;
        }

        const count = Math.min(pending.byteLength, length - offset);
        output.set(pending.subarray(0, count), offset);
        pending = pending.subarray(count);
        offset += count;
      }

      if (!pending.byteLength) pending = new Uint8Array(0);

      return output;
    },
    async close() {
      pending = new Uint8Array(0);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    },
  };
}
