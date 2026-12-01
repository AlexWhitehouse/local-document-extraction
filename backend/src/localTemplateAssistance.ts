import {
  isJsonObject,
  parseJson,
  isNumber,
  type JsonObject,
  type JsonValue,
  isString,
  isBoolean,
} from "../../shared/json";
import { rm } from "node:fs/promises";
import { diagnoseTemplateDraft, templateColumns } from "../../shared/templateDiagnostics";
import {
  EvaluationEvidenceError,
  evaluationFieldIds,
  validateEvaluationEvidence,
  type EvaluationEvidence,
} from "../../shared/evaluationEvidence";
import { assistTemplate, ASSISTANCE_LIMITS, suggestTemplateRequests } from "./consumer/templateAssistance";
import { ExtractionCancelledError, ModelGatewayRequestError, RetryableError } from "./consumer/modelGateway";
import { errorResponse, HttpError, httpErrorResponse } from "./lib/http";
import { validateSourceFileMetadata } from "./lib/validation";
import { withAuthorizedProductStore, type ProductServices } from "./localProductHttpAccess";
import { countLocalSourceFilePages } from "./localSourceFileHttp";
import { parseLocalMultipartSubmission, restoreStagedSource } from "./localMultipartSubmission";
import { openRetainedSource } from "./localRetainedSourceRead";
import type { LocalWorkspaceProductStoreHandle } from "./localWorkspaceProductStoreRegistry";
import { LocalWorkspaceOperationError, type LocalWorkspaceProductOperation } from "./localWorkspaceProductOperations";
import { SourceObjectMissingError } from "./s3SourceObjectStore";
import {
  workspaceModelForRole,
  configurationMissing,
  createWorkspaceCredentialVault,
} from "./workspaceModelConfiguration";

const noStore = { "cache-control": "no-store" };

const invalid = (message: string) => new HttpError(400, "invalid_template_assistance", message);

const object = isJsonObject;

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value);

function parseEvidenceCursor(raw: string) {
  const message = "Invalid evidence page cursor";

  if (raw.length > 512) throw invalid(message);
  let value: JsonValue;

  try {
    value = parseJson(Buffer.from(raw, "base64url").toString());
  } catch {
    throw invalid(message);
  }

  if (
    !object(value) ||
    Object.keys(value).sort().join(",") !== "createdAt,jobId" ||
    !identifier(value.jobId) ||
    !isString(value.createdAt) ||
    !Number.isFinite(Date.parse(value.createdAt))
  )
    throw invalid(message);

  return { createdAt: value.createdAt, jobId: value.jobId };
}

function validateAssistanceDraft(draft: JsonValue | undefined) {
  if (!object(draft)) throw invalid("draft must be a Template draft object; incomplete fields are supported");

  if (Buffer.byteLength(JSON.stringify(draft)) > ASSISTANCE_LIMITS.draftBytes)
    throw invalid("The draft exceeds the 64 KiB assistance limit");

  if (Array.isArray(draft.fields)) {
    if (draft.fields.length > 100)
      throw invalid("Diagnose at most 100 draft fields per assistance request; reduce the draft first");
    let totalColumns = 0;

    for (const field of draft.fields) {
      const count = templateColumns(field).length;

      if (count > 100) throw invalid("Diagnose at most 100 columns per draft field; reduce the draft first");
      totalColumns += count;
    }

    if (totalColumns > 200)
      throw invalid("Diagnose at most 200 draft columns across all fields; reduce the draft first");
  }

  if (Buffer.byteLength(JSON.stringify(diagnoseTemplateDraft(draft))) > 128 * 1024)
    throw invalid(
      "This draft produces too many diagnostics for one assistance request. Resolve some highlighted errors before requesting assistance.",
    );
}

function readEvaluationEvidence(value: JsonValue | undefined): EvaluationEvidence {
  try {
    return validateEvaluationEvidence(value);
  } catch (error) {
    if (error instanceof EvaluationEvidenceError) throw invalid(error.message);
    throw error;
  }
}

type SuggestionRequest = {
  draft: JsonValue | undefined;
  jobId?: string;
  sampleName?: string;
  evaluation?: EvaluationEvidence;
};

function validateSuggestionRequest(value: JsonValue | undefined): SuggestionRequest {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !["draft", "jobId", "sampleName", "evaluation"].includes(key))
  )
    throw invalid("Unsupported suggestion request properties");
  validateAssistanceDraft(value.draft);

  if (value.jobId !== undefined && !identifier(value.jobId))
    throw invalid("jobId must identify one completed Extraction job");

  if (value.sampleName !== undefined && (!isString(value.sampleName) || value.sampleName.length > 255))
    throw invalid("sampleName must be at most 255 characters");

  const suggestion: SuggestionRequest = { draft: value.draft };

  if (identifier(value.jobId)) suggestion.jobId = value.jobId;

  if (isString(value.sampleName)) suggestion.sampleName = value.sampleName;

  if (value.evaluation !== undefined) {
    if (value.jobId !== undefined)
      throw invalid("Choose one kind of result evidence: a completed job or evaluation results");
    suggestion.evaluation = readEvaluationEvidence(value.evaluation);
  }

  return suggestion;
}

type AssistanceRequest = {
  draft: JsonValue | undefined;
  action: "explain" | "edit";
  instructions: string;
  base: JsonObject;
  jobId?: string;
  useRetainedSource?: boolean;
  evaluation?: EvaluationEvidence;
};

function validateAssistanceRequest(raw: string): AssistanceRequest {
  let value: JsonValue;

  try {
    value = parseJson(raw);
  } catch {
    throw invalid("payload must contain valid JSON");
  }

  if (
    !object(value) ||
    Object.keys(value).some(
      (key) => !["draft", "action", "instructions", "base", "jobId", "useRetainedSource", "evaluation"].includes(key),
    )
  )
    throw invalid("Unsupported assistance request properties");
  validateAssistanceDraft(value.draft);

  if (value.action !== "explain" && value.action !== "edit") throw invalid("action must be explain or edit");

  if (!isString(value.instructions) || Buffer.byteLength(value.instructions) > ASSISTANCE_LIMITS.instructionsBytes)
    throw invalid("instructions must be at most 4 KiB");

  const base = value.base;

  if (
    !object(base) ||
    Object.keys(base).sort().join(",") !==
      ["editorId", "requestId", "revision", "scopeGeneration", "templateId"].sort().join(",") ||
    !identifier(base.editorId) ||
    !isString(base.templateId) ||
    base.templateId.length > 160 ||
    [base.requestId, base.revision, base.scopeGeneration].some(
      (item) => !Number.isSafeInteger(item) || !isNumber(item) || item < 0,
    )
  )
    throw invalid("base must identify the editor, Template, revision, request, and scope generation");

  if (value.jobId !== undefined && !identifier(value.jobId))
    throw invalid("jobId must identify one completed Extraction job");

  if (value.useRetainedSource !== undefined && !isBoolean(value.useRetainedSource))
    throw invalid("useRetainedSource must be a boolean");

  if (value.useRetainedSource && !value.jobId) throw invalid("Select a completed job before using its retained Source");

  let evaluation: EvaluationEvidence | undefined;

  if (value.evaluation !== undefined) {
    if (value.jobId !== undefined)
      throw invalid("Choose one kind of result evidence: a completed job or evaluation results");

    evaluation = readEvaluationEvidence(value.evaluation);
  }

  const assistance: AssistanceRequest = {
    draft: value.draft,
    action: value.action,
    instructions: value.instructions,
    base,
  };

  if (identifier(value.jobId)) assistance.jobId = value.jobId;

  if (isBoolean(value.useRetainedSource)) assistance.useRetainedSource = value.useRetainedSource;

  if (evaluation) assistance.evaluation = evaluation;

  return assistance;
}

async function evidenceSnapshot(store: LocalWorkspaceProductStoreHandle, jobId: string) {
  let job;

  try {
    job = await store.getTemplateAssistantEvidence(jobId, ASSISTANCE_LIMITS.evidenceBytes);
  } catch (error) {
    if (error instanceof RangeError) throw new HttpError(413, "template_assistance_evidence_too_large", error.message);
    throw error;
  }

  if (!job)
    throw new HttpError(
      404,
      "template_assistance_evidence_unavailable",
      "The selected completed job is no longer available in this Workspace. Retry or explicitly remove it.",
    );

  const evidence = {
    job_id: job.job_id,
    original_filename: job.source_name,
    template_id: job.template_id,
    template_name: job.template_name,
    template_version: job.template_version,
    fields: job.fields,
    results: job.results,
    source_available: job.source_retained,
  };

  if (Buffer.byteLength(JSON.stringify(evidence)) > ASSISTANCE_LIMITS.evidenceBytes)
    throw new HttpError(
      413,
      "template_assistance_evidence_too_large",
      "The selected results exceed the 128 KiB assistance evidence limit. Choose a smaller result or explicitly remove it.",
    );

  return evidence;
}

/** Reads only through an authorized retained-source record; never promotes, removes, or changes retention. */
async function retainedSource(
  product: ProductServices,
  store: LocalWorkspaceProductStoreHandle,
  workspaceId: string,
  jobId: string,
  maximumBytes: number,
  signal: AbortSignal,
  probe = false,
): Promise<{ blob?: Blob; mimeType: string }> {
  const source = await store.getRetainedSourceFile(jobId);

  if (!source)
    throw new HttpError(
      404,
      "source_not_retained",
      "This job's original Source was not retained. Choose result-only analysis or upload a sample.",
    );

  try {
    const read = await openRetainedSource(source, product, { missingLocalOpen: "missing", workspaceId });

    if (!read.ok) {
      if (read.reason === "missing") throw new SourceObjectMissingError();
      throw read.cause ?? new Error("Source unavailable");
    }

    try {
      signal.throwIfAborted();
      validateSourceFileMetadata(source.source_mime_type, read.size, maximumBytes);

      if (probe) return { mimeType: source.source_mime_type };

      if (read.file) return { blob: read.file, mimeType: source.source_mime_type };
      const reader = read.stream().getReader();

      const abort = () => {
        void reader.cancel().catch(() => {});
      };

      signal.addEventListener("abort", abort, { once: true });

      try {
        const chunks: Uint8Array[] = [];
        let size = 0;

        for (;;) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();

          if (done) break;
          size += value.byteLength;

          if (size > maximumBytes)
            throw new HttpError(400, "source_file_too_large", "The retained Source exceeds the current source size limit");
          chunks.push(value);
        }

        signal.throwIfAborted();

        if (size !== read.size) throw new Error("Source changed while reading");

        return { blob: new Blob([Buffer.concat(chunks)]), mimeType: source.source_mime_type };
      } finally {
        signal.removeEventListener("abort", abort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } finally {
      read.release();
    }
  } catch (error) {
    if (signal.aborted) throw new ExtractionCancelledError("Evidence loading cancelled");

    if (error instanceof HttpError) throw error;

    if (error instanceof SourceObjectMissingError)
      throw new HttpError(
        404,
        "source_missing",
        "The retained Source is missing. Retry or explicitly choose result-only analysis.",
      );
    throw new HttpError(
      503,
      "source_unavailable",
      "The retained Source is temporarily unavailable. Retry or explicitly choose result-only analysis.",
    );
  }
}

/** Suggested requests for the open draft: one text-only model call that never reads Source files. */
export async function handleTemplateSuggestions({
  product,
  request,
  modelGatewayRequestTimeoutMs,
}: {
  product: ProductServices;
  request: Request;
  modelGatewayRequestTimeoutMs: number;
}): Promise<Response> {
  const response = await withAuthorizedProductStore(
    product,
    request,
    async ({ store, signal: workspaceSignal, workspace }) => {
      let jobOperation: LocalWorkspaceProductOperation | undefined;
      const timeoutMs = Math.max(1, Math.min(60_000, modelGatewayRequestTimeoutMs));
      let signal = AbortSignal.any([request.signal, workspaceSignal, AbortSignal.timeout(timeoutMs)]);

      try {
        let body: JsonValue;

        try {
          body = parseJson(await request.text());
        } catch {
          throw invalid("Request body must be valid JSON");
        }

        const input = validateSuggestionRequest(body);
        const configuration = await store.readModelConfiguration();

        if (!configuration) throw configurationMissing();

        if (input.jobId) {
          jobOperation = product.operations.acquire({ workspaceId: workspace.id, jobId: input.jobId });
          signal = AbortSignal.any([signal, jobOperation.signal]);
        }

        const job = input.jobId ? await evidenceSnapshot(store, input.jobId) : null;

        const credential = createWorkspaceCredentialVault().decrypt(
          workspace.id,
          configuration.credential_ciphertext,
        );

        const suggestions = await suggestTemplateRequests(
          {
            ...workspaceModelForRole(configuration, "assistant"),
            credential,
            workspaceId: workspace.id,
            requestTimeoutMs: modelGatewayRequestTimeoutMs,
          },
          {
            draft: input.draft,
            evidence: {
              job,
              attachedSampleName: input.sampleName ?? null,
              note: "Only the sample's name is supplied, not its contents.",
            },
            evaluation: input.evaluation,
          },
          signal,
        );

        if (signal.aborted) throw new ExtractionCancelledError("Template suggestions cancelled");

        return Response.json(
          {
            source: "model",
            suggestions: suggestions.map((suggestion, index) => ({ id: `model-${index}`, ...suggestion })),
          },
          { headers: noStore },
        );
      } catch (error) {
        if (signal.aborted || error instanceof ExtractionCancelledError)
          return errorResponse(
            499,
            "template_suggestions_cancelled",
            "Suggestions were cancelled or reached their deadline.",
            noStore,
          );

        if (error instanceof HttpError) return httpErrorResponse(error, noStore);

        if (error instanceof LocalWorkspaceOperationError)
          return errorResponse(
            409,
            "template_assistance_evidence_unavailable",
            "The selected Workspace or job is being deleted.",
            noStore,
          );

        if (error instanceof ModelGatewayRequestError || error instanceof RetryableError)
          return errorResponse(502, "template_suggestions_failed", "The configured model could not suggest requests.", noStore);

        return errorResponse(500, "template_suggestions_failed", "Suggestions failed.", noStore);
      } finally {
        jobOperation?.release();
      }
    },
    { sessionOnly: true },
  );

  response.headers.set("cache-control", "no-store");

  return response;
}

export async function handleTemplateAssistance({
  product,
  request,
  maxSourceFileBytes,
  modelGatewayRequestTimeoutMs,
  evidenceJobId,
}: {
  product: ProductServices;
  request: Request;
  maxSourceFileBytes: number;
  modelGatewayRequestTimeoutMs: number;
  evidenceJobId?: string;
}): Promise<Response> {
  const response = await withAuthorizedProductStore(
    product,
    request,
    async ({ store, signal: workspaceSignal, workspace }) => {
      let temporaryPath: string | undefined;
      let releaseStagedObject: (() => Promise<void>) | undefined;
      let jobOperation: LocalWorkspaceProductOperation | undefined;
      const timeoutMs = Math.max(1, Math.min(300_000, modelGatewayRequestTimeoutMs));
      let signal = AbortSignal.any([request.signal, workspaceSignal, AbortSignal.timeout(timeoutMs)]);

      try {
        const maximumBytes = workspace.max_source_file_bytes ?? maxSourceFileBytes;

        if (request.method === "GET") {
          if (evidenceJobId) {
            jobOperation = product.operations.acquire({ workspaceId: workspace.id, jobId: evidenceJobId });
            signal = AbortSignal.any([signal, jobOperation.signal]);
            const evidence = await evidenceSnapshot(store, evidenceJobId);
            let source_limitation: string | undefined;

            try {
              await retainedSource(product, store, workspace.id, evidenceJobId, maximumBytes, signal, true);
            } catch (error) {
              if (signal.aborted) throw error;
              evidence.source_available = false;
              source_limitation = error instanceof HttpError ? error.message : "Source unavailable";
            }

            if (signal.aborted) throw new ExtractionCancelledError("Evidence loading cancelled");

            if (!await store.getExtractionJobSummary(evidenceJobId))
              throw new HttpError(
                404,
                "template_assistance_evidence_unavailable",
                "The selected job is no longer available. Retry or explicitly remove it.",
              );

            return Response.json({ ...evidence, source_limitation }, { headers: noStore });
          }

          const params = new URL(request.url).searchParams;
          const limit = Number(params.get("limit") ?? 20);

          if (!Number.isInteger(limit) || limit < 1 || limit > 50)
            throw invalid("Evidence page limit must be between 1 and 50");
          const rawCursor = params.get("cursor");
          const cursor = rawCursor ? parseEvidenceCursor(rawCursor) : undefined;
          const jobs = await store.listExtractionJobs({ status: "completed", limit: limit + 1, cursor });
          const hasMore = jobs.length > limit;
          const page = jobs.slice(0, limit);
          const last = page.at(-1);

          return Response.json(
            {
              jobs: page.map((job) => ({
                job_id: job.job_id,
                original_filename: job.source_name,
                template_id: job.template_id,
                template_version: job.template_version,
                completed_at: job.completed_at,
                source_available: job.source_retained,
              })),
              next_cursor:
                hasMore && last
                  ? Buffer.from(JSON.stringify({ createdAt: last.created_at, jobId: last.job_id })).toString(
                      "base64url",
                    )
                  : null,
            },
            { headers: noStore },
          );
        }

        const configuration = await store.readModelConfiguration();

        if (!configuration) throw configurationMissing();

        const credential = createWorkspaceCredentialVault().decrypt(
          workspace.id,
          configuration.credential_ciphertext,
        );

        const multipart = await parseLocalMultipartSubmission({
          request: new Request(request, { signal }),
          stateDirectory: product.stateDirectory,
          maxSourceFileBytes: maximumBytes,
          purpose: "template-assistance",
          staging: product.sourceFileStore.staging && { store: product.sourceFileStore.staging, workspaceId: workspace.id },
        });

        temporaryPath = multipart.source?.temporaryPath;
        releaseStagedObject = multipart.source?.releaseStagedObject;
        const input = validateAssistanceRequest(multipart.payload!);

        if (multipart.source && input.useRetainedSource)
          throw invalid("Choose one binary source: an uploaded sample or the job's retained Source");

        const evaluationSample = input.evaluation?.sample_document ?? null;

        if (evaluationSample !== null && !multipart.source)
          throw invalid("evaluation.sample_document names an original that was not attached");

        if (input.jobId) {
          jobOperation = product.operations.acquire({ workspaceId: workspace.id, jobId: input.jobId });
          signal = AbortSignal.any([signal, jobOperation.signal]);
        }

        const evidence = input.jobId ? await evidenceSnapshot(store, input.jobId) : null;

        let source: { blob: Blob; mimeType: string } | undefined = multipart.source
          ? { blob: await restoreStagedSource(multipart.source, workspace.id, product.sourceFileStore.staging), mimeType: multipart.source.mimeType }
          : undefined;

        if (input.useRetainedSource) {
          const loaded = await retainedSource(product, store, workspace.id, input.jobId!, maximumBytes, signal);
          source = { blob: loaded.blob!, mimeType: loaded.mimeType };
        }

        if (source?.mimeType === "application/pdf")
          await countLocalSourceFilePages(source.mimeType, await source.blob.arrayBuffer(), signal);

        const provenance = source
          ? input.useRetainedSource
            ? "retained_source_of_selected_job"
            : evaluationSample !== null
              ? "original_of_evaluation_document"
              : "separate_uploaded_sample"
          : "no_binary_source_supplied";

        const suppliedEvidence = {
          job: evidence,
          source: provenance,
          sample_name:
            evaluationSample ??
            multipart.source?.name ??
            (input.useRetainedSource ? evidence?.original_filename : null),
          limitation: source
            ? null
            : input.evaluation
              ? "No binary Source was supplied. Candidate values are model output; verified expected answers are ground truth for their documents."
              : "No binary Source was supplied. Results are model output, not ground truth.",
          evaluation: input.evaluation
            ? {
                candidate: input.evaluation.candidate.label,
                documents: input.evaluation.documents.length,
                failures: input.evaluation.documents.reduce((sum, document) => sum + document.failures.length, 0),
              }
            : null,
        };

        if (multipart.source && source) source.blob = await restoreStagedSource(multipart.source, workspace.id, product.sourceFileStore.staging);

        const output = await assistTemplate(
          {
            ...workspaceModelForRole(configuration, "assistant"),
            credential,
            workspaceId: workspace.id,
            requestTimeoutMs: modelGatewayRequestTimeoutMs,
          },
          {
            draft: input.draft,
            action: input.action,
            instructions: input.instructions,
            evidence: { job: evidence, source: provenance, sample_name: suppliedEvidence.sample_name, limitation: suppliedEvidence.limitation },
            evaluation: input.evaluation,
            source,
            evidenceContext: {
              sampleSupplied: Boolean(source),
              evaluationFieldIds: input.evaluation ? evaluationFieldIds(input.evaluation) : undefined,
              resultFields: evidence?.fields,
              result: evidence
                ? Object.fromEntries(evidence.results.map((row) => [row.field_id, row.answer]))
                : undefined,
            },
          },
          signal,
        );

        if (signal.aborted) throw new ExtractionCancelledError("Template assistance cancelled");

        if (input.jobId && !await store.getExtractionJobSummary(input.jobId))
          throw new HttpError(
            404,
            "template_assistance_evidence_unavailable",
            "The selected evidence disappeared. Retry or explicitly remove it.",
          );

        return Response.json(
          { base: input.base, diagnostics: diagnoseTemplateDraft(input.draft), evidence: suppliedEvidence, ...output },
          { headers: noStore },
        );
      } catch (error) {
        if (signal.aborted || error instanceof ExtractionCancelledError)
          return errorResponse(
            499,
            "template_assistance_cancelled",
            "Template assistance was cancelled or reached its deadline. Your draft is unchanged.",
            noStore,
          );

        if (error instanceof HttpError) return httpErrorResponse(error, noStore);

        if (error instanceof LocalWorkspaceOperationError)
          return errorResponse(
            409,
            "template_assistance_evidence_unavailable",
            "The selected Workspace or job is being deleted. Retry or explicitly remove that evidence.",
            noStore,
          );

        if (error instanceof ModelGatewayRequestError || error instanceof RetryableError)
          return errorResponse(
            502,
            "template_assistance_failed",
            "The configured model could not complete assistance. Check Workspace model configuration or try again; your draft is unchanged.",
            noStore,
          );

        return errorResponse(
          500,
          "template_assistance_failed",
          "Template assistance failed. Retry; your draft is unchanged.",
          noStore,
        );
      } finally {
        if (temporaryPath) await rm(temporaryPath, { force: true });
        await releaseStagedObject?.().catch((error) =>
          console.warn("Could not release staged Template assistance upload", { workspaceId: workspace.id, error }));
        jobOperation?.release();
      }
    },
    { sessionOnly: true },
  );

  response.headers.set("cache-control", "no-store");

  return response;
}
