import { errorResponse } from "./lib/http";

export function createLocalSubmissionAdmission({
  canReserve = () => true,
  maxConcurrent = 24,
  maxReservedBytes = 288 * 1024 * 1024,
  unknownRequestBytes = 11 * 1024 * 1024,
  retryAfterSeconds = 1,
}: {
  canReserve?: (input: { requestBytes: number; reservedBytes: number }) => boolean | Promise<boolean>;
  maxConcurrent?: number;
  maxReservedBytes?: number;
  unknownRequestBytes?: number;
  retryAfterSeconds?: number;
} = {}) {
  const normalizedMaxConcurrent = positiveInteger(maxConcurrent, 24);
  const normalizedMaxReservedBytes = positiveInteger(maxReservedBytes, 288 * 1024 * 1024);
  const normalizedUnknownRequestBytes = positiveInteger(unknownRequestBytes, 11 * 1024 * 1024);
  const normalizedRetryAfterSeconds = positiveInteger(retryAfterSeconds, 1);
  let active = 0;
  let uploads = 0;
  let accepting = true;
  const closeWaiters: Array<() => void> = [];
  let rejected = 0;
  let reservedBytes = 0;

  const settleClose = () => {
    if (accepting || active !== 0) return;

    for (const resolve of closeWaiters.splice(0)) resolve();
  };

  return {
    close: async () => {
      accepting = false;

      if (active === 0) return;
      await new Promise<void>((resolve) => closeWaiters.push(resolve));
    },
    uploadsInProgress: () => uploads,
    run: async (request: Request, handle: () => Response | Promise<Response>): Promise<Response> => {
      const reservation = requestReservationBytes(request, normalizedUnknownRequestBytes);

      const localCapacityFull =
        !accepting || active >= normalizedMaxConcurrent || reservedBytes + reservation > normalizedMaxReservedBytes;

      if (localCapacityFull) {
        rejected += 1;

        return rejectSubmission(request, normalizedRetryAfterSeconds);
      }

      // Reserve synchronously before filesystem sampling yields. Otherwise a burst of
      // callers can all observe the same counters and over-admit work.
      active += 1;
      reservedBytes += reservation;

      try {
        let resourcesAvailable = false;

        try {
          resourcesAvailable = await canReserve({
            requestBytes: reservation,
            reservedBytes: reservedBytes - reservation,
          });
        } catch {
          // Native resource sampling can be interrupted (for example under CPU profiling).
          // Without a capacity reading, reject before accepting any durable work.
        }

        if (!resourcesAvailable) {
          rejected += 1;

          return await rejectSubmission(request, normalizedRetryAfterSeconds);
        }

        const upload = /^multipart\/form-data(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "");

        if (upload) uploads += 1;

        try {
          return await handle();
        } finally {
          if (upload) uploads -= 1;
        }
      } finally {
        active -= 1;
        reservedBytes -= reservation;
        settleClose();
      }
    },
    snapshot: () => ({
      accepting,
      active,
      maxConcurrent: normalizedMaxConcurrent,
      maxReservedBytes: normalizedMaxReservedBytes,
      rejected,
      reservedBytes,
    }),
  };
}

async function rejectSubmission(request: Request, retryAfterSeconds: number): Promise<Response> {
  await drainRequestBody(request.body);

  return errorResponse(503, "local_submission_capacity_unavailable", "Local Document submission capacity is temporarily full", {
    "cache-control": "no-store",
    "retry-after": String(retryAfterSeconds),
  });
}

async function drainRequestBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  const reader = body.getReader();

  try {
    while (!(await reader.read()).done) {
      // Discard bounded stream chunks without constructing FormData or Source bytes.
    }
  } catch {
    // A disconnected rejected client has already released its upload resources.
  } finally {
    reader.releaseLock();
  }
}

function requestReservationBytes(request: Request, fallback: number): number {
  const contentLength = Number(request.headers.get("content-length"));

  return Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : fallback;
}

function positiveInteger(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
