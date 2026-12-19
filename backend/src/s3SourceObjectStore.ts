import { sourceFileExtension } from "../../shared/sourceFileTypes";
import { createManagedS3ObjectClient, createS3BatchDelete, createS3Client, createS3ObjectReader, createS3ObjectWriter } from "./s3Client";
import type { S3SourceStorageConfiguration, S3SourceStorageLocation } from "./localConfiguration";
import { isString } from "../../shared/json";

/** A retained original is confirmed absent; every other failure is treated as unavailable. */
export class SourceObjectMissingError extends Error {
  constructor() {
    super("The retained original is missing from storage");
  }
}

export class SourceObjectUnavailableError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
  }
}

export class SourceObjectExistsError extends Error {}

/** The storage service returned a definitive rejection of the PUT. */
export class SourceObjectPutRejectedError extends SourceObjectUnavailableError {}

export type SourceObjectStore = {
  /** Uploads a validated local file as one object (never multipart). */
  put(input: { key: string; file: Blob; mimeType: string }): Promise<void>;
  open(key: string): Promise<{ size: number; stream(): ReadableStream<Uint8Array> }>;
  /** Deletes an object; an already-absent object succeeds. */
  delete(key: string): Promise<void>;
};

function originalObjectKey(prefix: string, namespace: string, workspaceId: string, owner: string, ownerId: string, mimeType: string) {
  for (const value of [namespace, workspaceId, ownerId]) {
    if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("Retained object keys accept only opaque identifiers");
  }

  const extension = sourceFileExtension(mimeType);

  if (!extension) throw new Error("Unsupported Source file MIME type");

  return `${prefix}${namespace}/workspaces/${workspaceId}/${owner}/${ownerId}/${crypto.randomUUID()}.${extension}`;
}

/** Each upload attempt gets its own key, so a late-completing attempt never overwrites another. */
export function retainedObjectKey({ prefix, namespace, workspaceId, jobId, mimeType, ownerKind = "job" }: {
  prefix: string; namespace: string; workspaceId: string; jobId: string; mimeType: string; ownerKind?: "job" | "packet";
}): string {
  return originalObjectKey(prefix, namespace, workspaceId, ownerKind === "packet" ? "packets" : "jobs", jobId, mimeType);
}

/** Saved Evaluation document originals use their own namespace beside job originals. */
export function evaluationDocumentObjectKey({ prefix, namespace, workspaceId, documentId, mimeType }: {
  prefix: string; namespace: string; workspaceId: string; documentId: string; mimeType: string;
}): string {
  return originalObjectKey(prefix, namespace, workspaceId, "evaluation-documents", documentId, mimeType);
}

/**
 * Identifies where this installation's objects live. Credentials are not part of it: rotating them
 * keeps the destination, while a new endpoint, bucket, prefix or addressing style is a different one.
 */
export function sourceObjectDestination(configuration: S3SourceStorageLocation): string {
  return [
    "s3",
    configuration.endpoint ?? "aws",
    configuration.bucket,
    configuration.prefix,
    configuration.forcePathStyle ? "path" : "virtual-hosted",
  ].join("|");
}

const DEFAULT_WRITE_DEADLINE_MS = 60_000;

const DEFAULT_READ_DEADLINE_MS = 15_000;

/**
 * Bun's S3 client accepts no AbortSignal, so deadlines bound how long callers wait but cannot stop the
 * request. Callers therefore write each attempt under a unique key and treat a timed-out write as
 * possibly completing later.
 */
export function createS3SourceObjectStore(
  configuration: S3SourceStorageConfiguration,
  { writeDeadlineMs = DEFAULT_WRITE_DEADLINE_MS, readDeadlineMs = DEFAULT_READ_DEADLINE_MS, writeOnce = false, moveIdentity }: {
    writeDeadlineMs?: number; readDeadlineMs?: number; writeOnce?: boolean; moveIdentity?: string;
  } = {},
) {
  const client = configuration.caFile
    ? createManagedS3ObjectClient(configuration, readDeadlineMs, writeDeadlineMs)
    : createS3Client(configuration);

  const writeObject = writeOnce ? createS3ObjectWriter(configuration, moveIdentity) : null;
  const readObject = createS3ObjectReader(configuration, readDeadlineMs);
  const deleteBatch = createS3BatchDelete(configuration, writeDeadlineMs);

  async function remove(key: string) {
    try {
      await withDeadline("delete", client.delete(key), writeDeadlineMs);
    } catch (error) {
      if (!(error instanceof SourceObjectMissingError)) throw error;
    }
  }

  return {
    bytes: (key: string) => withDeadline("download", client.file(key).arrayBuffer(), readDeadlineMs),
    list: async function* (prefix: string) {
      let continuationToken: string | undefined;

      do {
        const page = await withDeadline("list", client.list({ prefix, continuationToken }), readDeadlineMs);

        yield* page.contents ?? [];
        continuationToken = page.nextContinuationToken;
      } while (continuationToken);
    },
    listPrefixes: async function* (prefix: string) {
      let continuationToken: string | undefined;

      do {
        const page = await withDeadline("list", client.list({ prefix, continuationToken, delimiter: "/" }), readDeadlineMs);

        for (const item of page.commonPrefixes ?? []) yield item.prefix;
        continuationToken = page.nextContinuationToken;
      } while (continuationToken);
    },
    put: async ({ key, file, mimeType }: Parameters<SourceObjectStore["put"]>[0]) => {
      if (writeObject) {
        const status = await withDeadline("upload", writeObject({ key, file, mimeType, deadlineMs: writeDeadlineMs }), writeDeadlineMs);

        if (status === 412 || status === 409) throw new SourceObjectExistsError("The Source key has already been used");

        if ([400, 401, 403, 404, 405, 411, 413, 415].includes(status)) {
          throw new SourceObjectPutRejectedError(`S3 upload returned HTTP ${status}`);
        }

        if (status !== 200) throw new SourceObjectUnavailableError(`S3 upload returned HTTP ${status}`);

        return;
      }

      // A part size above the file size keeps the upload to a single PUT, with no multipart state to recover.
      await withDeadline(
        "upload",
        client.write(key, file, { type: mimeType, partSize: Math.max(5 * 1024 * 1024, file.size + 1), retry: 0 }),
        writeDeadlineMs,
      );
    },
    open: async (key: string) => {
      // One GET gives the size and the body; a separate HEAD would only add a round trip.
      let object: Awaited<ReturnType<typeof readObject>>;

      try {
        object = await readObject(key);
      } catch (error) {
        throw classifyS3Error("download", error);
      }

      // A caller that never reads the body must not hold its connection open.
      const unread = setTimeout(() => void object.body.cancel().catch(() => {}), readDeadlineMs);
      unread.unref();

      return { size: object.size, mimeType: object.type, stream: () => {
        clearTimeout(unread);
        const reader = object.body.getReader();

        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await withDeadline("download", reader.read(), readDeadlineMs);

              if (chunk.done) controller.close();
              else controller.enqueue(chunk.value);
            } catch (error) {
              void reader.cancel().catch(() => {});
              throw error;
            }
          },
          cancel: (reason) => reader.cancel(reason),
        });
      } };
    },
    delete: remove,
    deleteMany: deleteBatch,
  };
}

async function withDeadline<T>(operation: string, work: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new SourceObjectUnavailableError(`S3 ${operation} exceeded ${deadlineMs}ms`)),
          deadlineMs,
        );
      }),
    ]);
  } catch (error) {
    throw classifyS3Error(operation, error);
  } finally {
    clearTimeout(timer);
  }
}

function classifyS3Error(operation: string, cause: unknown): Error {
  if (cause instanceof SourceObjectMissingError || cause instanceof SourceObjectUnavailableError) return cause;

  // Only a positive "no such key" is absence; access denied can hide a missing key and is not.
  if (cause instanceof Error && "code" in cause && (cause.code === "NoSuchKey" || cause.code === "NotFound")) return new SourceObjectMissingError();

  return new SourceObjectUnavailableError(`S3 ${operation} failed`, cause);
}

export type SourceStorageProbeStage = "write" | "read" | "delete";

export class SourceStorageProbeError extends Error {
  constructor(
    readonly stage: SourceStorageProbeStage,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Writes, reads back and deletes a small synthetic object under the configured prefix. */
export async function probeS3SourceStorage(
  configuration: S3SourceStorageConfiguration,
  { readDeadlineMs = DEFAULT_READ_DEADLINE_MS, writeOnce = false }: { readDeadlineMs?: number; writeOnce?: boolean } = {},
): Promise<void> {
  const store = createS3SourceObjectStore(configuration, { writeDeadlineMs: 15_000, readDeadlineMs: 15_000, writeOnce });
  const key = `${configuration.prefix}.setup-probe/${crypto.randomUUID()}.txt`;
  const body = `document-extraction storage check ${new Date().toISOString()}`;

  const run = async <T>(stage: SourceStorageProbeStage, label: string, work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof SourceStorageProbeError) throw error;
      const cause = error instanceof Error ? error.cause : null;
      const code = cause instanceof Error && "code" in cause && isString(cause.code) ? cause.code : undefined;
      throw new SourceStorageProbeError(stage, `could not ${label}${code ? ` (${code})` : ""}`, { cause: error });
    }
  };

  try {
    await run("write", "write a test object", () =>
      store.put({ key, file: new Blob([body], { type: "text/plain" }), mimeType: "text/plain" }),
    );
  } catch (error) {
    // A timed-out write cannot be cancelled and may still land, so try to remove it and name it.
    await store.delete(key).catch(() => undefined);
    throw new SourceStorageProbeError(
      "write",
      `${error instanceof Error ? error.message : "could not write a test object"}; if ${key} appears in the bucket later, delete it`,
      { cause: error },
    );
  }

  try {
    if (writeOnce) {
      await run("write", "verify that the bucket rejects duplicate writes", async () => {
        try {
          await store.put({ key, file: new Blob(["replacement"], { type: "text/plain" }), mimeType: "text/plain" });
        } catch (error) {
          if (error instanceof SourceObjectExistsError) return;
          throw error;
        }

        throw new SourceStorageProbeError("write", "the S3 bucket accepted an overwrite despite the conditional PUT");
      });
    }

    const object = await run("read", "read the test object back", () => store.open(key));

    const text = await run("read", "read the test object back", () =>
      readSmallText(object.stream(), Buffer.byteLength(body), readDeadlineMs),
    );

    if (text !== body) throw new SourceStorageProbeError("read", "the test object read back did not match");
  } finally {
    await run("delete", `delete the test object ${key}`, () => store.delete(key));
  }
}

/**
 * Reads a small text body under a deadline and a byte bound, cancelling the stream on either, so an
 * endpoint that stalls or streams far more than the expected bytes cannot hang the caller or fill memory.
 */
async function readSmallText(stream: ReadableStream<Uint8Array>, expectedBytes: number, deadlineMs: number) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SourceObjectUnavailableError(`S3 read exceeded ${deadlineMs}ms`)), deadlineMs);
  });

  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);

      if (done) break;
      received += value.byteLength;

      // One byte past the expected length is enough to know the body does not match.
      if (received > expectedBytes) return new TextDecoder().decode(Buffer.concat([...chunks, value]).subarray(0, expectedBytes + 1));
      chunks.push(value);
    }

    return new TextDecoder().decode(Buffer.concat(chunks));
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
}
