import type { SourceStaging } from "./sourceFileStore";
import { DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS } from "./localConfiguration";
import {
  isJsonObject,
  isJsonArray,
  parseJson,
  type JsonObject,
  type JsonValue,
  isString,
  isBoolean,
  isNumber,
} from "../../shared/json";
import { extractionRetryDelay, EXTRACTION_MAX_ATTEMPTS } from "./extractionRetryPolicy";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  runExtraction,
  RetryableError,
  ModelResponseFormatError,
  type ExtractionUsage,
} from "./consumer/modelGateway";
import { normalizeModelResults } from "./consumer/modelResultNormalizer";
import type { ModelCallUsage } from "./consumer/modelUsage";
import { costAmount, type CostAmount } from "../../shared/processingCosts";
import { errorResponse, HttpError, httpErrorResponse } from "./lib/http";
import { validateSourceFileMetadata, validateTemplatePayload } from "./lib/validation";
import type { FieldDefinition } from "./lib/types";
import { countPdfSourceFilePages } from "./lib/sourceFilePageCount";
import type { LocalAuth } from "./localAuth";
import { createEvaluationStaging } from "./localEvaluationStaging";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import type { LocalExtractionQueue, LocalTransientProcessingCapacity } from "./localExtractionQueue";
import { parseLocalMultipartSubmission, restoreStagedSource } from "./localMultipartSubmission";
import { localRequestOriginFailure } from "./localRequestOrigin";
import type { createPostgresEvaluationActions } from "./postgresEvaluationActions";
import {
  configurationMissing,
  createWorkspaceCredentialVault,
  type StoredWorkspaceModelConfiguration,
} from "./workspaceModelConfiguration";

export const EVALUATION_METADATA_BYTES = 1024 * 1024 + 8192;

/** Saved Evaluation library originals, as seen by the temporary runner. */
export type EvaluationDocumentSourceAccess = {
  /** true while the entry exists (not logically deleted) in the Workspace. Must be cheap (one indexed read). */
  exists(input: { workspaceId: string; documentId: string }): Promise<boolean>;
  /** Copies the saved original into a new private temporary file under temporary/evaluations, bounded by maxBytes. */
  copyToTemporary(input: {
    workspaceId: string;
    documentId: string;
    destinationPath: string;
    maxBytes: number;
    signal: AbortSignal;
  }): Promise<
    | { ok: true; mimeType: string; size: number; name: string | null }
    | { ok: false; reason: "not_found" | "missing" | "too_large" | "unavailable" }
  >;
};

type Candidate = {
  id: string;
  revision: number;
  model: string;
  pdf: boolean;
  structured: boolean;
  fields: FieldDefinition[];
};

type Submission = {
  id: string;
  evaluationId: string;
  revision: number;
  mode: "models" | "templates";
  candidates: Candidate[];
  documentInstanceId: string;
  actionId?: string;
  savedDocumentId?: string;
};

/** Captured gateway settings; memory only, never serialized or sent in events. */
type RunWithProcessingPermit = <T>(
  workspaceId: string, waitSignal: AbortSignal, capacity: LocalTransientProcessingCapacity, work: (leaseSignal?: AbortSignal) => Promise<T>,
) => Promise<T>;

type Captured = { gateway_url: string; sequential_calls: boolean; credential: string };

const invalid = () => new HttpError(400, "invalid_evaluation", "Provide one to eight valid Evaluation candidates.");

/** The successful attempt's model calls, summed like Document costs; unreported calls mark it incomplete. */
function receiptCost(receipts: ModelCallUsage[]): CostAmount | null {
  if (!receipts.length) return null;
  const reported = receipts.filter((receipt) => receipt.cost !== null);

  return costAmount(
    reported.reduce((sum, receipt) => sum + (receipt.cost ?? 0), 0),
    reported.length,
    receipts.length - reported.length,
  );
}

const isId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(v);

const deletedMessage = "Deleted from the Evaluation library.";

async function readJson(request: Request, limit: number): Promise<JsonValue> {
  if (!request.body) throw invalid();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;
    size += value.byteLength;

    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "evaluation_too_large", "Evaluation request is too large.");
    }

    chunks.push(value);
  }

  try {
    return parseJson(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw invalid();
  }
}

function validate(input: JsonValue | undefined, saved: boolean): Submission {
  if (!isJsonObject(input)) throw invalid();

  if (
    !isId(input.id) ||
    !isId(input.evaluationId) ||
    !isNumber(input.revision) ||
    !Number.isSafeInteger(input.revision) ||
    (input.mode !== "models" && input.mode !== "templates") ||
    !isJsonArray(input.candidates) ||
    input.candidates.length < 1 ||
    input.candidates.length > 8
  )
    throw invalid();
  const documentInstanceId = input.document_instance_id ?? "single";

  if (!isId(documentInstanceId) || (input.action_id !== undefined && !isId(input.action_id))) throw invalid();
  const document = input.document;

  if (saved ? !isJsonObject(document) || document.kind !== "saved" || !isId(document.id) : document !== undefined)
    throw invalid();
  const seen = new Set<string>();

  const candidates = input.candidates.map((candidate) => {
    if (
      !isJsonObject(candidate) ||
      !isId(candidate.id) ||
      seen.has(candidate.id) ||
      !isNumber(candidate.revision) ||
      !Number.isSafeInteger(candidate.revision) ||
      !isString(candidate.model) ||
      !candidate.model.trim() ||
      candidate.model.length > 256 ||
      /[\r\n\0]/.test(candidate.model) ||
      !isBoolean(candidate.pdf) ||
      !isBoolean(candidate.structured)
    )
      throw invalid();
    seen.add(candidate.id);
    const fields = validateTemplatePayload({ name: "Evaluation", fields: candidate.fields }).fields!;

    return {
      id: candidate.id,
      revision: candidate.revision,
      model: candidate.model.trim(),
      pdf: candidate.pdf,
      structured: candidate.structured,
      fields,
    };
  });

  const first = candidates[0];

  if (
    candidates.some((c) =>
      input.mode === "models"
        ? JSON.stringify(c.fields) !== JSON.stringify(first.fields)
        : c.model !== first.model || c.pdf !== first.pdf || c.structured !== first.structured,
    )
  )
    throw invalid();

  const submission: Submission = {
    id: input.id,
    evaluationId: input.evaluationId,
    revision: input.revision,
    mode: input.mode,
    candidates,
    documentInstanceId,
  };

  if (isId(input.action_id)) submission.actionId = input.action_id;

  if (saved && isJsonObject(document) && isId(document.id)) submission.savedDocumentId = document.id;

  return submission;
}

/** Request-owned computation only: no jobs, results, references or replay records are persisted. */
export function createLocalEvaluations({
  auth,
  workspaceControl,
  productStoreRegistry,
  stateDirectory,
  queue,
  maxSourceFileBytes,
  requestTimeoutMs = DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS,
  retryDelayMs = 1000,
  extract = runExtraction,
  remove = (path: string) => rm(path, { force: true }),
  onGatewayOutcome,
  libraryDocuments,
  sourceStaging,
  actions,
  runWithProcessingPermit = (_workspaceId, _waitSignal, _capacity, work) => work(),
  deletionPollMs = 2000,
}: {
  auth: LocalAuth;
  workspaceControl: LocalWorkspaceControl;
  productStoreRegistry: LocalWorkspaceProductStoreRegistry;
  stateDirectory: string;
  queue: LocalExtractionQueue;
  maxSourceFileBytes: number;
  requestTimeoutMs?: number;
  retryDelayMs?: number;
  extract?: typeof runExtraction;
  remove?: (path: string) => Promise<void>;
  onGatewayOutcome?: (outcome: "failed" | "success" | "throttled" | "timeout") => void;
  libraryDocuments?: EvaluationDocumentSourceAccess;
  sourceStaging?: SourceStaging;
  actions: ReturnType<typeof createPostgresEvaluationActions>;
  runWithProcessingPermit?: RunWithProcessingPermit;
  deletionPollMs?: number;
}) {
  const staging = createEvaluationStaging(stateDirectory, "evaluation");
  const abandonments = new Set<() => void>();
  // Bound gateway attempts, preparation, queue waits and retry delays.
  const operationMs = Math.max(60_000, requestTimeoutMs * 4 + 120_000);
  // Keep duplicate suppression in place while canceled calls and Source cleanup settle.
  const reservationMs = operationMs + 30_000;

  let closed = false;

  const sweep = async () => {
    await staging.initialize();
    await staging.sweep({ remove });
  };

  const ready = sweep();

  const timer = setInterval(() => {
    void sweep().catch((error) => console.warn("Could not sweep Evaluation staging files", error));
  }, 30000);

  timer.unref();

  const capture = (configuration: Pick<StoredWorkspaceModelConfiguration, "gateway_url" | "sequential_calls" | "credential_ciphertext">, workspaceId: string): Captured => ({
    gateway_url: configuration.gateway_url,
    sequential_calls: configuration.sequential_calls,
    credential: createWorkspaceCredentialVault().decrypt(
      workspaceId,
      configuration.credential_ciphertext,
    ),
  });

  const outcome = (value: "failed" | "success" | "throttled" | "timeout") => {
    try {
      onGatewayOutcome?.(value);
    } catch {
      /* Resource observers cannot change extraction outcomes. */
    }
  };

  const fail = (cause: unknown) =>
    cause instanceof HttpError
      ? httpErrorResponse(cause, cause.status === 503 ? { "retry-after": "5" } : {})
      : errorResponse(400, "evaluation_failed", "Evaluation could not be started. Check the document and try again.");

  const releaseReservation = (release: () => Promise<void>) =>
    release().catch((error) => console.warn("Could not release Evaluation reservation", error));

  return {
    sweep,
    close() {
      closed = true;
      clearInterval(timer);

      for (const abandon of abandonments) abandon();
    },
    async handle(request: Request): Promise<Response> {
      let releaseStagedObject: (() => Promise<void>) | undefined;
      let path: string | undefined;
      let stagedObjectKey: string | undefined;
      let transferred = false;
      let finishSubmission: (() => Promise<void>) | undefined;
      let finishActionRun: (() => Promise<void>) | undefined;

      try {
        await ready;

        if (closed) throw new HttpError(503, "unavailable", "Evaluations are unavailable.");

        if (request.headers.has("authorization"))
          throw new HttpError(403, "session_required", "Evaluations require a browser session.");
        const origin = localRequestOriginFailure(request, auth);

        if (origin) return origin;
        const session = await auth.getSession(request);
        const workspaceId = request.headers.get("x-workspace-id") || "";

        const authorized = async () => {
          try {
            return Boolean(
              session &&
              (await session.isActive?.() ?? true) &&
              await workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId: session.id }),
            );
          } catch {
            return false;
          }
        };

        if (!await authorized()) throw new HttpError(403, "workspace_access_denied", "Workspace access is unavailable.");
        const workspace = (await workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId: session!.id }))!;
        // Actions and run ownership belong to one signed-in browser session; membership stays per user.
        const sessionOwner = session!.sessionId ?? session!.id;
        const actionScope = { workspaceId, sessionId: sessionOwner };

        const readStore = async <T>(
          read: (store: NonNullable<ReturnType<typeof productStoreRegistry.acquire>>["store"]) => T | Promise<T>,
        ) => {
          const lease = productStoreRegistry.acquire({ workspaceId, mode: "existing" });

          if (!lease) throw configurationMissing();

          try {
            return await read(lease.store);
          } finally {
            lease.release();
          }
        };

        const url = new URL(request.url);

        if (request.method === "GET" && url.pathname === "/v1/evaluations/setup") {
          const configuration = await readStore((store) => store.readModelConfiguration());
          // Service-derived pacing for browser staging; not a selection cap.
          const staging = { document_concurrency: Math.max(1, queue.snapshot().maxConcurrent) };

          return Response.json(
            configuration
              ? {
                  configured: true,
                  revision: configuration.revision,
                  model: configuration.model_name,
                  pdf: configuration.supports_pdf_input,
                  structured: configuration.supports_structured_output,
                  sequential: configuration.sequential_calls,
                  staging,
                }
              : { configured: false, staging },
            { headers: { "cache-control": "no-store" } },
          );
        }

        if (request.method === "POST" && url.pathname === "/v1/evaluations/actions") {
          const body = await readJson(request, 4096);

          if (!isJsonObject(body) || !isId(body.evaluation_id) || !Number.isSafeInteger(body.revision)) throw invalid();
          const configuration = await readStore((store) => store.readModelConfiguration());

          if (!configuration) throw configurationMissing();

          if (body.revision !== configuration.revision)
            throw new HttpError(
              409,
              "configuration_changed",
              "Workspace model settings changed. Start a fresh Evaluation.",
            );
          const actionId = await actions.create(actionScope, body.evaluation_id, configuration);

          return Response.json({ action_id: actionId }, { status: 201, headers: { "cache-control": "no-store" } });
        }

        const actionMatch = url.pathname.match(/^\/v1\/evaluations\/actions\/([a-zA-Z0-9_-]{1,80})$/);

        if (request.method === "DELETE" && actionMatch) {
          await actions.release(actionScope, actionMatch[1]);

          return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
        }

        const templateMatch = url.pathname.match(/^\/v1\/evaluations\/templates\/([a-zA-Z0-9_-]+)$/);

        if (request.method === "GET" && templateMatch) {
          const version = url.searchParams.has("version") ? Number(url.searchParams.get("version")) : undefined;
          const template = await readStore(async (store) => await store.getTemplate(templateMatch[1], version));

          if (!template) throw new HttpError(404, "template_not_found", "Template field version not found.");

          return Response.json(template, { headers: { "cache-control": "no-store" } });
        }

        if (request.method !== "POST" || url.pathname !== "/v1/evaluations/run")
          throw new HttpError(404, "not_found", "Evaluation route not found.");
        const submissionHeader = request.headers.get("x-evaluation-submission") || "";

        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(submissionHeader)) throw invalid();
        const reservation = await actions.reserve(actionScope, "submission", submissionHeader, reservationMs);

        if (!reservation)
          throw new HttpError(409, "duplicate_submission", "This submission is already in progress.");
        finishSubmission = reservation.release;
        const saved = (request.headers.get("content-type") || "").toLowerCase().startsWith("application/json");
        const maxBytes = workspace.max_source_file_bytes ?? maxSourceFileBytes;
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(60000, requestTimeoutMs))]);
        let parsed: JsonValue;
        let mimeType: string;

        if (saved) {
          parsed = await readJson(request, EVALUATION_METADATA_BYTES);
        } else {
          const upload = await staging.stageUpload(() =>
            parseLocalMultipartSubmission({
              request: new Request(request, { signal }),
              stateDirectory,
              purpose: "evaluation",
              staging: sourceStaging && { store: sourceStaging, workspaceId },
              maxSourceFileBytes: maxBytes,
            }),
          );

          path = upload.source.temporaryPath;
          stagedObjectKey = upload.source.stagedObjectKey;
          releaseStagedObject = upload.source.releaseStagedObject;
          mimeType = upload.source.mimeType;

          try {
            parsed = parseJson(upload.evaluation!);
          } catch {
            throw invalid();
          }
        }

        const submission = validate(parsed, saved);

        if (submission.id !== submissionHeader) throw invalid();

        if (!await authorized() || request.signal.aborted)
          throw new HttpError(403, "workspace_access_denied", "Workspace access is unavailable.");
        let captured: Captured;

        if (submission.actionId) {
          const action = await actions.open(actionScope, submission.actionId, submission.evaluationId, operationMs);

          if (!action) throw new HttpError(409, "action_expired", "This run expired. Run again.");
          finishActionRun = action.finish;
          captured = capture(action.snapshot, workspaceId);
        } else {
          const configuration = await readStore((store) => store.readModelConfiguration());

          if (!configuration) throw configurationMissing();

          if (submission.revision !== configuration.revision)
            throw new HttpError(
              409,
              "configuration_changed",
              "Workspace model settings changed. Start a fresh Evaluation.",
            );
          captured = capture(configuration, workspaceId);
        }

        // Saved library entries are re-checked for logical deletion throughout.
        const documentId = submission.savedDocumentId;

        // An unreadable library is uncertainty, not proof of deletion; later checks still stop deleted work.
        const deleted = async () => {
          if (!documentId) return false;

          try {
            return !await libraryDocuments!.exists({ workspaceId, documentId });
          } catch {
            return false;
          }
        };

        if (documentId) {
          if (!libraryDocuments)
            throw new HttpError(503, "source_unavailable", "Saved Evaluation documents are unavailable.");

          if (await deleted()) throw new HttpError(404, "document_not_found", "Evaluation document not found.");
          const destinationPath = staging.reserve();
          path = destinationPath;
          let copied: Awaited<ReturnType<EvaluationDocumentSourceAccess["copyToTemporary"]>>;

          try {
            copied = await staging.duringUpload(() =>
              libraryDocuments.copyToTemporary({ workspaceId, documentId, destinationPath, maxBytes, signal }),
            );
          } catch {
            copied = { ok: false, reason: "unavailable" };
          }

          if (!copied.ok)
            throw copied.reason === "not_found"
              ? new HttpError(404, "document_not_found", "Evaluation document not found.")
              : copied.reason === "missing"
                ? new HttpError(404, "source_missing", "The saved original is missing.")
                : copied.reason === "too_large"
                  ? new HttpError(
                      413,
                      "document_too_large",
                      "The saved original is larger than this Workspace's file limit.",
                    )
                  : new HttpError(
                      503,
                      "source_unavailable",
                      "The saved original is temporarily unavailable. Try again.",
                    );
          validateSourceFileMetadata(copied.mimeType, copied.size, maxBytes);
          mimeType = copied.mimeType;

          if (!await authorized() || request.signal.aborted)
            throw new HttpError(403, "workspace_access_denied", "Workspace access is unavailable.");

          if (await deleted()) throw new HttpError(404, "document_not_found", "Evaluation document not found.");
        }

        const sourcePath = path!;
        const source = { temporaryPath: sourcePath, stagedObjectKey };
        const restoreSource = () => restoreStagedSource(source, workspace.id, sourceStaging);

        if (mimeType! === "application/pdf") {
          await restoreSource();
          await countPdfSourceFilePages(sourcePath, request.signal);
        }

        if (!await reservation.extend()) throw new HttpError(409, "duplicate_submission", "This submission is already in progress.");

        const sourceMimeType = mimeType!;
        const owner = randomUUID();
        const deadline = new AbortController();
        const retirement = new AbortController();
        const waitSignal = AbortSignal.any([deadline.signal, retirement.signal]);
        const expiresAt = Date.now() + operationMs;
        let abandoned = false;
        let streamClosed = false;
        let remaining = submission.candidates.length;
        let controller: ReadableStreamDefaultController<Uint8Array>;
        const encoder = new TextEncoder();

        const close = () => {
          if (!streamClosed) {
            streamClosed = true;

            try {
              controller.close();
            } catch {
              /* Disconnected streams and failed deletion are settled independently. */
            }
          }
        };

        const abandon = () => {
          if (abandoned) return;
          abandoned = true;
          retirement.abort();
          queue.discardTransient(owner);
          close();
        };

        const send = async (event: JsonObject) => {
          if (abandoned || streamClosed) return;

          if (!await authorized()) {
            abandon();

            return;
          }

          const bytes = encoder.encode(
            JSON.stringify({
              submissionId: submission.id,
              document_instance_id: submission.documentInstanceId,
              ...event,
            }) + "\n",
          );

          if (bytes.length > 4 * 1024 * 1024 || (controller.desiredSize ?? 0) < 0) {
            abandon();

            return;
          }

          try {
            controller.enqueue(bytes);
          } catch {
            abandon();
          }
        };

        const finish = async () => {
          let cleaned = false;

          try {
            await remove(sourcePath);
            await releaseStagedObject?.();
            cleaned = true;
          } catch {
            /* Disconnected streams and failed deletion are settled independently. */
          }

          staging.release(sourcePath);
          await releaseReservation(reservation.release);
          await send({ type: "cleanup", status: cleaned ? "complete" : "pending" });
          clearTimeout(timeout);
          clearInterval(heartbeat);
          clearInterval(deletionPoll);
          request.signal.removeEventListener("abort", abandon);
          abandonments.delete(abandon);
          await finishActionRun?.().catch((error) => console.warn("Could not finish Evaluation action run", { workspaceId, error }));
          await send({ type: "complete" });
          close();
        };

        // Library deletion stops queued and retry-delayed work promptly; dispatched calls may still settle.
        let removed = false;

        let removalCheck: Promise<boolean> | undefined;

        const removal = () => {
          if (removed) return Promise.resolve(true);

          return removalCheck ??= deleted().then((entryWasDeleted) => {
            if (entryWasDeleted) {
              removed = true;
              queue.discardTransient(owner);
            }

            return removed;
          }).finally(() => { removalCheck = undefined; });
        };

        const heartbeat = setInterval(async () => await send({ type: "heartbeat" }), 2000);
        const deletionPoll = documentId ? setInterval(removal, deletionPollMs) : undefined;

        const timeout = setTimeout(async () => {
          deadline.abort();
          await send({ type: "interrupted", message: "Evaluation operation timed out. Run again manually." });
          abandon();
        }, operationMs);

        abandonments.add(abandon);
        request.signal.addEventListener("abort", abandon, { once: true });

        const stream = new ReadableStream<Uint8Array>(
          {
            async start(c) {
              controller = c;

              for (const candidate of submission.candidates) {
                // Pair ownership spans revisions and disconnected streams until the pair truly settles.
                const identity = JSON.stringify([
                  submission.evaluationId,
                  submission.documentInstanceId,
                  candidate.id,
                ]);

                let done = false;
                let releaseCandidate: (() => Promise<void>) | undefined;
                let queueMs = 0;
                let processingMs = 0;

                const terminal = async () => {
                  if (done) return;
                  done = true;

                  if (releaseCandidate) await releaseReservation(releaseCandidate);

                  if (--remaining === 0) void finish();
                };

                const event = async (type: string, attempt: number, extra: JsonObject = {}) =>
                  await send({ type, candidateId: candidate.id, revision: candidate.revision, attempt, ...extra });

                const deletedFailure = async (attempt: number, extra: JsonObject = {}) => {
                  await event("failure", attempt, { code: "document_deleted", message: deletedMessage, ...extra });
                  await terminal();
                };

                const schedule = async (attempt: number, delay = 0) => {
                  if (abandoned || !await authorized() || deadline.signal.aborted) {
                    await terminal();

                    return;
                  }

                  if (await removal()) {
                    await deletedFailure(attempt);

                    return;
                  }

                  const queuedAt = Date.now();

                  if (delay > expiresAt - queuedAt) {
                    await event("failure", attempt, { message: "Retry delay exceeds this run’s deadline. Try again later." });
                    await terminal();

                    return;
                  }

                  const admission = queue.scheduleTransient({
                    kind: "evaluation",
                    owner,
                    job_id: owner + ":" + candidate.id,
                    workspace_id: workspaceId,
                    attempt,
                    enqueued_at: new Date(queuedAt).toISOString(),
                    not_before: new Date(queuedAt + delay).toISOString(),
                    discard: async () => {
                      if (removed) await deletedFailure(attempt);
                      else {
                        await event("failure", attempt, { message: "Run interrupted. Run again manually." });
                        await terminal();
                      }
                    },
                    async run(capacity) {
                      if (abandoned || !await authorized() || deadline.signal.aborted) {
                        await terminal();

                        return;
                      }

                      if (await removal()) {
                        await deletedFailure(attempt);

                        return;
                      }

                      let startedAt: number | undefined;

                      try {
                        let usage: ExtractionUsage | null = null;
                        // Receipts stay in memory: evaluation spend is shown per run, never persisted.
                        const receipts: ModelCallUsage[] = [];
                        const restored = await restoreSource();

                        const extracted = await runWithProcessingPermit(workspaceId, waitSignal, capacity, async (leaseSignal) => {
                          if (!await authorized() || await removal()) throw new Error("Evaluation source or access is unavailable");
                          waitSignal.throwIfAborted();
                          const signal = leaseSignal ? AbortSignal.any([deadline.signal, leaseSignal]) : deadline.signal;
                          signal.throwIfAborted();
                          queueMs += Date.now() - queuedAt;
                          await event("running", attempt);
                          waitSignal.throwIfAborted();
                          startedAt = Date.now();

                          return await extract(
                            {
                              model_name: candidate.model,
                              gateway_url: captured.gateway_url,
                              credential: captured.credential,
                              workspaceId,
                              requestTimeoutMs,
                              sequential_calls: captured.sequential_calls,
                              supports_pdf_input: candidate.pdf,
                              supports_structured_output: candidate.structured,
                              modelCallObserver: {
                                started: () => String(receipts.length),
                                finished: (_, receipt) => {
                                  receipts.push(receipt);
                                },
                              },
                            },
                            candidate.fields,
                            restored,
                            sourceMimeType,
                            signal,
                            (value) => {
                              usage = value;
                            },
                          );
                        });

                        const raw = extracted.flatMap((row) => {
                          if (!candidate.fields.some((field) => field.id === row.field_id)) return [];

                          type EvaluationResult = {
                            field_id: string;
                            status: string;
                            answer: JsonValue | undefined;
                            confidence?: number;
                            evidence?: string;
                          };

                          const result: EvaluationResult = {
                            field_id: row.field_id,
                            status: row.status,
                            answer: row.answer,
                          };

                          if (isNumber(row.confidence)) result.confidence = row.confidence;

                          if (isString(row.evidence)) result.evidence = row.evidence;

                          return [result];
                        });

                        if (JSON.stringify(raw).length > 1024 * 1024) throw new Error("Result limit exceeded");

                        if (startedAt !== undefined) processingMs += Date.now() - startedAt;
                        outcome("success");
                        await event("success", attempt, {
                          result: {
                            raw,
                            fields: candidate.fields,
                            values: normalizeModelResults(candidate.fields, raw),
                            model: candidate.model,
                            pdf: candidate.pdf,
                            structured: candidate.structured,
                            queueMs,
                            processingMs,
                            attempts: attempt,
                            usage,
                            cost: receiptCost(receipts),
                          },
                        });
                        await terminal();
                      } catch (error) {
                        if (startedAt !== undefined) processingMs += Date.now() - startedAt;
                        outcome(
                          error instanceof RetryableError && error.status === 429
                            ? "throttled"
                            : error instanceof Error && /timed out|timeout/i.test(error.message)
                              ? "timeout"
                              : "failed",
                        );

                        if (await removal()) await deletedFailure(attempt, { queueMs, processingMs });
                        else if (
                          !abandoned &&
                          await authorized() &&
                          !deadline.signal.aborted &&
                          error instanceof RetryableError &&
                          attempt < EXTRACTION_MAX_ATTEMPTS
                        ) {
                          await event("retrying", attempt, { queueMs, processingMs });
                          await schedule(
                            attempt + 1,
                            extractionRetryDelay(attempt, Math.max(0, retryDelayMs), error.retryAfterMs),
                          );
                        } else {
                          await event("failure", attempt, {
                            message:
                              error instanceof ModelResponseFormatError
                                ? "The model response could not be parsed as valid extraction JSON. Try again or choose another model."
                                : "Extraction failed. Check the model and try again.",
                            queueMs,
                            processingMs,
                          });
                          await terminal();
                        }
                      }
                    },
                  });

                  if (admission === "accepted")
                    await event(delay ? "retrying" : "queued", attempt, { admission: "accepted" });
                  else {
                    await event("failure", attempt, {
                      admission,
                      message: admission === "full" ? "Queue full—try again" : "Run unavailable. Try again.",
                    });
                    await terminal();
                  }
                };

                let reserved;

                try {
                  reserved = await actions.reserve(actionScope, "candidate", identity, reservationMs);
                } catch (error) {
                  console.warn("Could not reserve Evaluation candidate", error);
                  await event("failure", 0, { message: "Run unavailable. Try again." });
                  await terminal();
                  continue;
                }

                if (!reserved) {
                  await event("failure", 0, {
                    admission: "duplicate",
                    message: "This candidate already has an outstanding run.",
                  });
                  await terminal();
                } else {
                  releaseCandidate = reserved.release;
                  await schedule(1);
                }
              }
            },
            cancel: abandon,
          },
          { highWaterMark: 8 * 1024 * 1024, size: (bytes) => bytes?.byteLength ?? 0 },
        );

        transferred = true;

        if (request.signal.aborted) abandon();

        return new Response(stream, {
          headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" },
        });
      } catch (error) {
        return fail(error);
      } finally {
        if (!transferred) {
          if (finishSubmission) await releaseReservation(finishSubmission);
          await finishActionRun?.().catch((error) => console.warn("Could not finish aborted Evaluation action run", error));
          await releaseStagedObject?.().catch((error) => console.warn("Could not release staged Evaluation upload", error));
        }

        if (path && !transferred) {
          await remove(path).catch((error) => console.warn("Could not remove Evaluation upload scratch", error));
          staging.release(path);
        }
      }
    },
  };
}
