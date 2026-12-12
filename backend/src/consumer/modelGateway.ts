import {
  isString,
  isJsonObject,
  isJsonArray,
  parseJson,
  type JsonValue,
  type JsonObject,
} from "../../../shared/json";
import type { WorkspaceGatewayModel } from "../workspaceModelConfiguration";
import type { FieldDefinition } from "../lib/types";
import type { ModelFieldResult } from "./modelResultNormalizer";
import { PDF_PAGE_OPERATION_LIMITS, renderPdfPages, withPdfOperationCapacity } from "../lib/pdfPageOperations";
import { PdfSourceFileLimitError } from "../lib/sourceFilePageCount";
import { readObjectSchemaBlock } from "../../../shared/templateMarkers";
import { isTemplateColumnDataType, type TemplateColumnDataType } from "../../../shared/templateVocabulary";
import { getModelPreparationBudget } from "./modelPreparationBudget";
import { readModelCallUsage, type ModelCallObserver } from "./modelUsage";

export class RetryableError extends Error {
  readonly retryAfterMs: number | null;
  readonly status: number | null;

  constructor(message: string, options: { retryAfterMs?: number | null; status?: number | null } = {}) {
    super(message);
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.status = options.status ?? null;
  }
}

export class ModelResponseFormatError extends RetryableError {}

export class ModelGatewayRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
  ) {
    super(message);
  }
}

export class ExtractionCancelledError extends Error {}

export type ModelGatewayConfiguration = WorkspaceGatewayModel & {
  credential: string;
  workspaceId: string;
  requestTimeoutMs: number;
  modelCallObserver?: ModelCallObserver;
};

export type ModelContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { file_data: string; format: string } };

export type ModelMessage = { role: "system" | "user" | "assistant"; content: string | ModelContentPart[] };

export type ModelRequest = { model: string; messages: ModelMessage[]; response_format?: JsonObject };

const sequentialModelCallTails = new Map<string, Promise<void>>();

export function getExtractionModelName(configuration: ModelGatewayConfiguration): string {
  if (!configuration.model_name) throw new ModelGatewayRequestError("Workspace model is not configured");

  return configuration.model_name;
}

export function getModelGatewayRouteLabel(configuration: ModelGatewayConfiguration): string {
  return new URL(configuration.gateway_url).hostname;
}

/** Prepare a document once, under the same memory and sequencing limits as extraction. */
export async function withPreparedModelSource<T>(
  configuration: ModelGatewayConfiguration,
  source: ArrayBuffer | Blob,
  sourceMimeType: string,
  signal: AbortSignal | undefined,
  work: (parts: ModelContentPart[], onPrepared: (characters: number) => void) => Promise<T>,
  additionalContextCharacters = 0,
): Promise<T> {
  const sourceSize = source instanceof Blob ? source.size : source.byteLength;

  return withPreparedModelSourceFactory(
    configuration,
    sourceSize,
    sourceMimeType,
    signal,
    async () => source,
    work,
    additionalContextCharacters,
  );
}

/** Source derivatives are created only after shared memory and sequencing admission. */
export async function withPreparedModelSourceFactory<T>(
  configuration: ModelGatewayConfiguration,
  sourceSize: number,
  sourceMimeType: string,
  signal: AbortSignal | undefined,
  prepareSource: () => Promise<ArrayBuffer | Blob>,
  work: (parts: ModelContentPart[], onPrepared: (characters: number) => void) => Promise<T>,
  additionalContextCharacters = 0,
): Promise<T> {
  if (!Number.isSafeInteger(sourceSize) || sourceSize < 0)
    throw new ModelGatewayRequestError("Invalid model source size");
  const rendered = sourceMimeType === "application/pdf" && !configuration.supports_pdf_input;

  const reservationFor = (size: number) =>
    Math.max(1024 * 1024, rendered ? PDF_PAGE_OPERATION_LIMITS.totalArtifactBytes * 3 + size + 16 * 1024 * 1024 : size * 4) +
    additionalContextCharacters * 6;

  const reservation = reservationFor(sourceSize);
  const budget = getModelPreparationBudget();

  if (reservation > budget.maxBytes)
    throw new ModelGatewayRequestError("Source exceeds the local model preparation budget");

  return scheduleModelCall(
    configuration,
    () =>
      budget.run(
        reservation,
        async (lease) => {
          if (signal?.aborted) throw new ExtractionCancelledError("Model preparation cancelled");
          const source = await prepareSource();
          const actualSize = source instanceof Blob ? source.size : source.byteLength;

          if (actualSize > sourceSize)
            throw new ModelGatewayRequestError("Prepared source exceeds its model preparation reservation");

          // A derivative reserves its worst-case output while it is built. Once its
          // actual size is known, free that unused allowance before model preparation.
          const actualReservation = reservationFor(actualSize);

          lease.shrinkTo(actualReservation);
          const sourceBytes = source instanceof Blob ? await source.arrayBuffer() : source;
          const parts = await prepareSourceContent(sourceBytes, sourceMimeType, rendered, signal);

          return work(parts, (characters) => {
            const retainedBytes = actualSize + characters * 6 + 16 * 1024 * 1024;
            lease.shrinkTo(Math.min(actualReservation, retainedBytes));
          });
        },
        signal,
      ),
    signal,
  ).catch((error) => {
    if (signal?.aborted) throw new ExtractionCancelledError("Model preparation cancelled");
    throw error;
  });
}

/** Source-free assistance shares the extraction scheduler and preparation memory budget. */
export async function withModelTextAdmission<T>(
  configuration: ModelGatewayConfiguration,
  characters: number,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const reservation = Math.max(1024 * 1024, characters * 6);
  const budget = getModelPreparationBudget();

  return scheduleModelCall(
    configuration,
    () =>
      budget.run(
        reservation,
        async () => {
          if (signal.aborted) throw new ExtractionCancelledError("Model request cancelled");

          return work();
        },
        signal,
      ),
    signal,
  ).catch((error) => {
    if (signal.aborted) throw new ExtractionCancelledError("Model request cancelled");
    throw error;
  });
}

/**
 * Requests JSON until `validate` accepts it, returning each rejection to the model.
 * Rejection messages may quote private draft or model text, so they go back to the model only,
 * never to HTTP or logs; the caller's `exhausted` error is what surfaces.
 */
export async function requestCorrectedModelJson<T>(
  configuration: ModelGatewayConfiguration,
  messages: ModelMessage[],
  signal: AbortSignal,
  options: {
    attempts: number;
    responseBytes: number;
    outputBytes: number;
    tooLarge: string;
    cancelled: string;
    validate: (value: JsonValue) => T;
    exhausted: () => Error;
    correction: (reason: string) => string;
    onFirstRequest?: (characters: number) => void;
  },
): Promise<T> {
  for (let attempt = 0; attempt < options.attempts; attempt += 1) {
    if (signal.aborted) throw new ExtractionCancelledError(options.cancelled);

    const request: ModelRequest = { model: getExtractionModelName(configuration), messages };

    if (configuration.supports_structured_output) request.response_format = { type: "json_object" };
    const body = JSON.stringify(request);

    if (!attempt) options.onFirstRequest?.(body.length);
    const response = await runViaModelGateway(configuration, body, signal, options.responseBytes);
    let content = "";

    try {
      content = readRunResultContent(response);

      if (Buffer.byteLength(content) > options.outputBytes) throw new Error(options.tooLarge);
      const validated = options.validate(parseJson(content));

      if (signal.aborted) throw new ExtractionCancelledError(options.cancelled);

      return validated;
    } catch (error) {
      if (signal.aborted) throw new ExtractionCancelledError(options.cancelled);

      if (attempt === options.attempts - 1) throw options.exhausted();

      const reason =
        error instanceof SyntaxError
          ? "Return valid JSON without markdown fences."
          : error instanceof Error
            ? error.message
            : "Unsupported output.";

      if (content && Buffer.byteLength(content) <= options.outputBytes) messages.push({ role: "assistant", content });
      messages.push({ role: "user", content: options.correction(reason) });
    }
  }

  throw new Error("Unreachable model correction state");
}

async function prepareSourceContent(
  sourceBytes: ArrayBuffer,
  sourceMimeType: string,
  renderPdfAsImages: boolean,
  signal?: AbortSignal,
): Promise<ModelContentPart[]> {
  if (!renderPdfAsImages) return [buildInlineSourceContentPart(sourceBytes, sourceMimeType)];

  try {
    const pages = await withPdfOperationCapacity(() => renderPdfPages(sourceBytes, signal), signal ?? new AbortController().signal);

    return pages.map((page) => buildInlineImageContentPart(page, "image/png"));
  } catch (error) {
    if (signal?.aborted) throw new ExtractionCancelledError("PDF page rendering cancelled");

    if (error instanceof PdfSourceFileLimitError) throw new ModelGatewayRequestError("Rendered PDF exceeds the model payload limit");
    throw new RetryableError(
      `PDF Source file could not be prepared for the model: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}

export type ExtractionUsage = {
  input_tokens: number | null;
  output_tokens: number | null;
  scope: "successful attempt";
};

export async function runExtraction(
  configuration: ModelGatewayConfiguration,
  fields: FieldDefinition[],
  source: ArrayBuffer | Blob,
  sourceMimeType: string,
  signal?: AbortSignal,
  onUsage?: (usage: ExtractionUsage) => void,
): Promise<ModelFieldResult[]> {
  return withPreparedModelSource(configuration, source, sourceMimeType, signal, async (sourceContentParts, onPrepared) => {
    const request = buildExtractionRequest(configuration, fields, sourceMimeType, sourceContentParts);
    const requestBody = JSON.stringify(request);

    onPrepared(requestBody.length);
    const runResult = await runViaModelGateway(configuration, requestBody, signal);
    const content = readRunResultContent(runResult);

    if (isJsonObject(runResult) && isJsonObject(runResult.usage)) {
      const { input_tokens, output_tokens } = readModelCallUsage(runResult);
      onUsage?.({ input_tokens, output_tokens, scope: "successful attempt" });
    }

    return parseExtractionContent(content);
  });
}

export function parseExtractionContent(content: string): ModelFieldResult[] {
  let parsed: JsonValue | undefined;

  try {
    // Accept one enclosing Markdown fence; JSON and result validation still apply to its entire contents.
    const fenced = content.trim().match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);

    parsed = parseJson(fenced?.[1] ?? content);
  } catch {
    throw new ModelResponseFormatError("Model response content was not valid JSON");
  }

  const results = isJsonObject(parsed) ? parsed.results : undefined;

  if (!isJsonArray(results)) {
    throw new ModelResponseFormatError("Model JSON missing results array");
  }

  return results.map((row): ModelFieldResult => {
    if (
      !isJsonObject(row) ||
      !isString(row.field_id) ||
      !row.field_id.trim() ||
      !isString(row.status) ||
      !("answer" in row)
    ) {
      throw new ModelResponseFormatError("Model JSON contains invalid result entries");
    }

    return { ...row, field_id: row.field_id, status: row.status, answer: row.answer };
  });
}

export function buildExtractionRequest(
  configuration: ModelGatewayConfiguration,
  fields: FieldDefinition[],
  sourceMimeType: string,
  sourceContentParts: ModelContentPart[],
): ModelRequest {
  const model = getExtractionModelName(configuration);

  const renderPdfAsImages =
    sourceMimeType === "application/pdf" && !configuration.supports_pdf_input;

  const request: ModelRequest = {
    model,
    messages: [
      {
        role: "system",
        content:
          "You extract fields from document content. Use only source data, do not guess, return JSON only, and use status=not_found with answer=null when missing.",
      },
      {
        role: "user",
        content: [
          { type: "text", text: buildPrompt(fields, sourceMimeType, renderPdfAsImages) },
          ...sourceContentParts,
        ],
      },
    ],
  };

  if (configuration.supports_structured_output)
    request.response_format = buildResponseFormat(model, fields);

  return request;
}

function buildResponseFormat(model: string, fields: FieldDefinition[]): JsonObject {
  return buildModelResponseFormat(model, "extraction_results", {
    type: "object",
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            field_id: { type: "string" },
            status: {
              type: "string",
              enum: ["ok", "not_found", "invalid_type", "unreadable", "error"],
            },
            answer: buildAnswerSchema(fields),
            confidence: { type: ["number", "null"] },
            evidence: { type: ["string", "null"] },
          },
          required: ["field_id", "status", "answer", "confidence", "evidence"],
          additionalProperties: false,
        },
      },
    },
    required: ["results"],
    additionalProperties: false,
  });
}

export function buildModelResponseFormat(model: string, name: string, schema: JsonObject): JsonObject {
  const normalizedModel = model.toLowerCase();

  const supportsJsonSchema =
    normalizedModel.includes("gemma-4") ||
    normalizedModel.includes("qwen3-vl") ||
    /qwen3\.(?:5|6|8)/.test(normalizedModel);

  if (!supportsJsonSchema) return { type: "json_object" };

  return { type: "json_schema", json_schema: { name, strict: true, schema } };
}

function buildAnswerSchema(fields: FieldDefinition[]): JsonObject {
  const schemas = fields.map(buildFieldAnswerSchema);
  schemas.push({ type: "null" });

  const uniqueSchemas = [...new Map(schemas.map((schema) => [JSON.stringify(schema), schema])).values()];

  return { anyOf: uniqueSchemas };
}

function buildFieldAnswerSchema(field: FieldDefinition): JsonObject {
  switch (field.data_type) {
    case "string":
    case "date":
      return { type: "string" };
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "array":
      return {
        type: "array",
        items: {
          anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }],
        },
      };
    case "object":
    case "array<object>":
      return buildObjectAnswerSchema(field);
  }
}

function buildObjectAnswerSchema(field: FieldDefinition): JsonObject {
  const columns = readObjectSchemaColumns(field.description);

  if (columns.length === 0) {
    const emptyObjectSchema = {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    };

    return field.data_type === "array<object>" ? { type: "array", items: emptyObjectSchema } : emptyObjectSchema;
  }

  const rowProperties = Object.fromEntries(
    columns.map((column) => [
      column.key,
      { type: [column.dataType === "number" || column.dataType === "boolean" ? column.dataType : "string", "null"] },
    ]),
  );

  return {
    type: "object",
    properties: {
      columns: { type: "array", items: { type: "string" } },
      rows: {
        type: "array",
        items: {
          type: "object",
          properties: rowProperties,
          required: columns.map((column) => column.key),
          additionalProperties: false,
        },
      },
    },
    required: ["columns", "rows"],
    additionalProperties: false,
  };
}

function readObjectSchemaColumns(description: string): Array<{ key: string; dataType: TemplateColumnDataType }> {
  const schemaJson = readObjectSchemaBlock(description);

  if (!schemaJson) return [];

  try {
    const schema = parseJson(schemaJson);

    if (!isJsonObject(schema) || !isJsonArray(schema.columns)) return [];

    return schema.columns.flatMap((column) => {
      if (!isJsonObject(column)) return [];
      const key = isString(column.key) ? column.key : "";
      const dataType = column.data_type;

      return key && isTemplateColumnDataType(dataType) ? [{ key, dataType }] : [];
    });
  } catch {
    return [];
  }
}

function buildInlineSourceContentPart(sourceBytes: ArrayBuffer, sourceMimeType: string): ModelContentPart {
  if (sourceMimeType === "application/pdf") {
    return {
      type: "file",
      file: {
        file_data: `data:${sourceMimeType};base64,${Buffer.from(sourceBytes).toString("base64")}`,
        format: sourceMimeType,
      },
    };
  }

  return buildInlineImageContentPart(sourceBytes, sourceMimeType);
}

function buildInlineImageContentPart(sourceBytes: ArrayBuffer | Uint8Array, sourceMimeType: string): ModelContentPart {
  return {
    type: "image_url",
    image_url: {
      url: `data:${sourceMimeType};base64,${(sourceBytes instanceof Uint8Array ? Buffer.from(sourceBytes.buffer, sourceBytes.byteOffset, sourceBytes.byteLength) : Buffer.from(sourceBytes)).toString("base64")}`,
    },
  };
}

function scheduleModelCall<T>(
  configuration: ModelGatewayConfiguration,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!configuration.sequential_calls) {
    return task();
  }

  const scope = configuration.workspaceId;
  const previous = sequentialModelCallTails.get(scope) ?? Promise.resolve();
  const result = waitForModelTurn(previous, signal).then(task);
  // A cancelled waiter must not let later work overtake the call already running.
  const tail = Promise.allSettled([previous, result]).then(() => undefined);
  sequentialModelCallTails.set(scope, tail);
  void tail.then(() => {
    if (sequentialModelCallTails.get(scope) === tail) sequentialModelCallTails.delete(scope);
  });

  return result;
}

function waitForModelTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;

  return new Promise((resolve, reject) => {
    const aborted = () => {
      signal.removeEventListener("abort", aborted);
      reject(new ExtractionCancelledError("Queued model call cancelled"));
    };

    if (signal.aborted) {
      aborted();

      return;
    }

    signal.addEventListener("abort", aborted, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    });
  });
}

const MAX_RETRY_AFTER_SECONDS = 365 * 24 * 60 * 60;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const MONTH = MONTHS.join("|");

const TIME = "(\\d{2}):(\\d{2}):(\\d{2})";

type DateParts = [weekday: string, year: string, month: string, day: string, hour: string, minute: string, second: string];

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The three HTTP-date forms of RFC 9110 §5.6.7, in UTC. Like Go's round trip through each layout,
 * the weekday must match, asctime days are space-padded, and two-digit years pivot at 69.
 */
const HTTP_DATES: Array<{ pattern: RegExp; parts: (match: string[]) => DateParts }> = [
  {
    pattern: new RegExp(`^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) (${MONTH}) (\\d{4}) ${TIME} GMT$`),
    parts: ([, weekday = "", day = "", month = "", year = "", hour = "", minute = "", second = ""]) => [
      weekday,
      year,
      month,
      day,
      hour,
      minute,
      second,
    ],
  },
  {
    pattern: new RegExp(
      `^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-(${MONTH})-(\\d{2}) ${TIME} GMT$`,
    ),
    parts: ([, weekday = "", day = "", month = "", year = "", hour = "", minute = "", second = ""]) => [
      weekday.slice(0, 3),
      String(Number(year) + (Number(year) >= 69 ? 1900 : 2000)),
      month,
      day,
      hour,
      minute,
      second,
    ],
  },
  {
    pattern: new RegExp(`^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (${MONTH}) ( [1-9]|[12]\\d|3[01]) ${TIME} (\\d{4})$`),
    parts: ([, weekday = "", month = "", day = "", hour = "", minute = "", second = "", year = ""]) => [
      weekday,
      year,
      month,
      day,
      hour,
      minute,
      second,
    ],
  },
];

function parseHttpDate(value: string): number | null {
  for (const { pattern, parts } of HTTP_DATES) {
    const match = pattern.exec(value);

    if (!match) continue;

    const [weekday, ...fields] = parts(match);

    const [year, month, day, hour, minute, second] = fields.map((part, index) =>
      index === 1 ? MONTHS.indexOf(part) : Number(part),
    );

    const time = Date.UTC(year ?? 0, month ?? 0, day, hour, minute, second);
    const date = new Date(time);

    const valid =
      date.getUTCDate() === day &&
      WEEKDAYS[date.getUTCDay()] === weekday &&
      (hour ?? 0) < 24 &&
      (minute ?? 0) < 60 &&
      (second ?? 0) < 60;

    return valid ? time : null;
  }

  return null;
}

/**
 * RFC 9110 delay-seconds or an HTTP-date, at most a year ahead; null when the header gives no
 * usable hint. backend-go/internal/pipeline/testdata/retry_after.json is shared with Go.
 */
export function retryAfterDelayMs(value: string | null, now = Date.now()): number | null {
  const normalized = value?.trim();

  if (!normalized) return null;

  if (/^\d+$/.test(normalized)) {
    const seconds = Number(normalized);

    return seconds <= MAX_RETRY_AFTER_SECONDS ? seconds * 1_000 : null;
  }

  const retryAt = parseHttpDate(normalized);

  if (retryAt === null || retryAt - now > MAX_RETRY_AFTER_SECONDS * 1_000) return null;

  return Math.max(0, retryAt - now);
}

function buildPrompt(fields: FieldDefinition[], sourceMimeType: string, pdfRenderedAsImages: boolean): string {
  const serializedFields = fields.map((field) => ({
    id: field.id,
    name: field.name,
    description: field.description,
    data_type: field.data_type,
  }));

  const sourceGuidance = pdfRenderedAsImages
    ? "The attached images are the PDF pages in order; read all pages."
    : sourceMimeType === "application/pdf"
      ? "For PDF inputs, read the attached PDF file directly."
      : "For image inputs, read the attached image.";

  return [
    "Extract all fields below from the provided document content.",
    sourceGuidance,
    "Return only this JSON shape:",
    '{"results":[{"field_id":"...","status":"ok|not_found|invalid_type|unreadable|error","answer":<any|null>,"confidence":<0-1|null>,"evidence":<string|null>}]}',
    "Requested fields:",
    JSON.stringify(serializedFields),
  ].join("\n");
}

export function readRunResultContent(payload: JsonValue | undefined): string {
  if (!isJsonObject(payload) && !isJsonArray(payload)) {
    throw new ModelResponseFormatError("Model gateway returned empty response");
  }

  const record = isJsonObject(payload) ? payload : {};
  const choice = isJsonArray(record.choices) ? record.choices[0] : undefined;
  const candidateMessage = isJsonObject(choice) ? choice.message : undefined;
  const message = isJsonObject(candidateMessage) ? candidateMessage : undefined;

  for (const candidate of [record.output_text, record.text, message?.content, message?.reasoning_content]) {
    const content = readContentValue(candidate);

    if (content) return content;
  }

  throw new ModelResponseFormatError("Model response did not include readable text content");
}

function readContentValue(value: JsonValue | undefined): string | null {
  if (isString(value) && value.trim().length > 0) return value;

  if (!isJsonArray(value)) return null;

  for (const part of value) {
    const text = isJsonObject(part) ? part.text : undefined;

    if (isString(text) && text.trim().length > 0) return text;
  }

  return null;
}

export async function runViaModelGateway(
  configuration: ModelGatewayConfiguration,
  requestBody: string,
  signal?: AbortSignal,
  maximumResponseBytes?: number,
): Promise<JsonValue> {
  if (!configuration.credential) {
    throw new ModelGatewayRequestError("Model gateway key is not configured");
  }

  if (signal?.aborted) throw new ExtractionCancelledError("Model gateway request cancelled");
  // Persist the pending receipt before transport. An interrupted call remains unknown.
  let callId: string | undefined;

  try {
    callId = await configuration.modelCallObserver?.started();
  } catch {
    throw new ModelGatewayRequestError("Model call accounting is temporarily unavailable");
  }

  let responseHeaders = new Headers();
  let responseBody: JsonValue | undefined;

  const controller = new AbortController();

  const timeout = setTimeout(() => controller.abort(), configuration.requestTimeoutMs);

  const abortForWorkspaceDeletion = () => controller.abort();

  if (signal?.aborted) {
    controller.abort();
  } else {
    signal?.addEventListener("abort", abortForWorkspaceDeletion, { once: true });
  }

  try {
    const response = await fetch(buildChatCompletionsUrl(configuration.gateway_url), {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${configuration.credential}`,
        "content-type": "application/json",
      },
      body: requestBody,
      signal: controller.signal,
    });

    responseHeaders = response.headers;

    if (!response.ok) {
      // Do not consume or surface upstream error bodies, including redirect destinations.
      await response.body?.cancel().catch(() => {});
      const message = `Model gateway request failed with HTTP ${response.status}`;

      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        throw new RetryableError(message, {
          retryAfterMs: retryAfterDelayMs(response.headers.get("retry-after")),
          status: response.status,
        });
      }

      throw new ModelGatewayRequestError(message, response.status);
    }

    const bodyText = maximumResponseBytes
      ? await readBoundedGatewayResponse(response, maximumResponseBytes, controller.signal)
      : await response.text();

    if (!bodyText.trim()) {
      throw new ModelResponseFormatError("Model gateway returned empty response");
    }

    try {
      responseBody = parseJson(bodyText);

      return responseBody;
    } catch {
      throw new ModelResponseFormatError("Model gateway returned invalid JSON");
    }
  } catch (error) {
    if (signal?.aborted) {
      throw new ExtractionCancelledError("Model gateway request cancelled");
    }

    if (error instanceof RetryableError || error instanceof ModelGatewayRequestError) {
      throw error;
    }

    if (error instanceof DOMException && error.name === "AbortError") {
      throw new RetryableError("Model gateway request timed out");
    }

    throw new RetryableError("Model gateway request failed");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abortForWorkspaceDeletion);

    if (callId) {
      try {
        await configuration.modelCallObserver?.finished(callId, readModelCallUsage(responseBody, responseHeaders));
      } catch {
        /* Keep the pending receipt; an accounting error must not repeat a billable call. */
      }
    }
  }
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  try {
    const normalized = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

    return new URL("chat/completions", normalized).toString();
  } catch {
    throw new RetryableError("Model gateway URL is not valid");
  }
}

/** Bound the transport envelope before JSON parsing, including providers returning huge error-like payloads. */
async function readBoundedGatewayResponse(
  response: Response,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (Number(response.headers.get("content-length")) > maximumBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ModelGatewayRequestError("Model response exceeds the assistance response limit");
  }

  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  const abort = () => {
    void reader.cancel().catch(() => {});
  };

  signal.addEventListener("abort", abort, { once: true });

  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();

      if (done) break;
      size += value.byteLength;

      if (size > maximumBytes)
        throw new ModelGatewayRequestError("Model response exceeds the assistance response limit");
      chunks.push(value);
    }

    signal.throwIfAborted();

    return Buffer.concat(chunks).toString("utf8");
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
