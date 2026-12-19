import { isBoolean, isJsonArray, isJsonObject, isNumber, isString, parseJson, type JsonValue } from "../../shared/json";
import { readFile } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import { resolve } from "node:path";

import { benchmarkModelName, simulateModelResponse, type ModelStage } from "./loopbackWorkload";
import {
  chooseFault,
  createCapacityModel,
  estimateTokens,
  firstByteMs,
  parseProviderProfile,
  providerFaults,
  sampleLatency,
  seededRandom,
  type ProviderFault,
  type ProviderProfile,
  type ProviderWork,
} from "./simulatedProviderProfile";

/**
 * A fake OpenAI-compatible provider driven by a provider profile. The loopback benchmark starts it
 * as a child process; it also runs standalone so another machine can act as the provider:
 *
 *   SIMULATED_GATEWAY_TOKEN=... bun backend/benchmarks/simulatedGateway.ts --hostname 0.0.0.0 --port 8080 --profile file.json
 */

export const defaultGatewayToken = "loopback-benchmark-only";

export const defaultProviderProfilePath = resolve(import.meta.dir, "providerProfiles", "default.json");

export const gatewayReadyPrefix = "SIMULATED_GATEWAY_READY ";

/** `clientAborted` means the processor gave up first, for example at its request deadline. */
export type GatewayOutcome = "ok" | "capacityRejected" | "clientAborted" | "invalid" | ProviderFault;

const gatewayOutcomes: readonly GatewayOutcome[] = ["ok", "capacityRejected", "clientAborted", "invalid", ...providerFaults];

function emptyOutcomes(): Record<GatewayOutcome, number> {
  const counts: Record<GatewayOutcome, number> = {
    ok: 0, capacityRejected: 0, clientAborted: 0, invalid: 0,
    rateLimited: 0, serverError: 0, unavailable: 0, timeout: 0, stall: 0, reset: 0, malformedJson: 0, schemaInvalid: 0,
  };

  return counts;
}

/** Epoch milliseconds with sub-millisecond precision, comparable with persisted timestamps on the same host. */
export type GatewayRequestRecord = {
  id: string;
  stage: ModelStage | null;
  outcome: GatewayOutcome;
  status: number;
  receivedAt: number;
  bodyReceivedAt: number;
  firstByteAt: number | null;
  endAt: number | null;
  inputBytes: number;
  images: number;
  outputBytes: number;
  chunked: boolean;
  gzip: boolean;
};

export type GatewayReport = {
  active: number;
  bytesReceived: number;
  cpuCoreEquivalents: number;
  cpuSystemMs: number;
  cpuUserMs: number;
  elapsedMs: number;
  peakActive: number;
  peakRssBytes: number;
  requests: number;
  requestsByStage: Record<ModelStage, number>;
  succeededByStage: Record<ModelStage, number>;
  outcomes: Record<GatewayOutcome, number>;
  invalidRequests: number;
};

const now = () => performance.timeOrigin + performance.now();

function stageCounts(): Record<ModelStage, number> {
  return { extraction: 0, classification: 0, splitting: 0 };
}

export function startSimulatedGateway({ hostname, port, profile, token, onShutdown }: {
  hostname: string;
  port: number;
  profile: ProviderProfile;
  token: string;
  onShutdown?: () => void;
}) {
  const random = seededRandom(profile.seed);
  let capacity = createCapacityModel(profile.capacity);
  let startedAt = performance.now();
  let cpuStartedAt = process.cpuUsage();
  let active = 0;
  let peakActive = 0;
  let peakRssBytes = process.memoryUsage.rss();
  let bytesReceived = 0;
  let sequence = 0;
  let requestsByStage = stageCounts();
  let succeededByStage = stageCounts();
  let outcomes = emptyOutcomes();
  let records: GatewayRequestRecord[] = [];

  const reset = () => {
    capacity = createCapacityModel(profile.capacity);
    startedAt = performance.now();
    cpuStartedAt = process.cpuUsage();
    peakActive = active;
    peakRssBytes = process.memoryUsage.rss();
    bytesReceived = 0;
    requestsByStage = stageCounts();
    succeededByStage = stageCounts();
    outcomes = emptyOutcomes();
    records = [];
  };

  const report = (): GatewayReport => {
    const elapsedMs = Math.max(1, performance.now() - startedAt);
    const cpu = process.cpuUsage(cpuStartedAt);

    return {
      active,
      bytesReceived,
      cpuCoreEquivalents: (cpu.user + cpu.system) / (elapsedMs * 1_000),
      cpuSystemMs: cpu.system / 1_000,
      cpuUserMs: cpu.user / 1_000,
      elapsedMs,
      peakActive,
      peakRssBytes,
      requests: records.length,
      requestsByStage: { ...requestsByStage },
      succeededByStage: { ...succeededByStage },
      outcomes: { ...outcomes },
      invalidRequests: outcomes.invalid,
    };
  };

  const handleModelRequest = async (request: Request): Promise<Response> => {
    const receivedAt = now();
    active += 1;
    peakActive = Math.max(peakActive, active);
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
    sequence += 1;

    const record: GatewayRequestRecord = {
      id: `sim-${sequence}`, stage: null, outcome: "invalid", status: 400, receivedAt, bodyReceivedAt: receivedAt,
      firstByteAt: null, endAt: null, inputBytes: 0, images: 0, outputBytes: 0, chunked: false, gzip: false,
    };

    records.push(record);
    let admitted = false;
    let settled = false;

    // Called exactly once, when the last byte is queued or the client goes away.
    const settle = (outcome: GatewayOutcome, status: number) => {
      if (settled) return;
      settled = true;
      record.outcome = outcome;
      record.status = status;
      record.endAt = now();
      outcomes[outcome] += 1;

      if (outcome === "ok" && record.stage) succeededByStage[record.stage] += 1;

      if (admitted) capacity.release();
      active -= 1;
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
    };

    const headers = (extra: Record<string, string> = {}) => new Headers({ "x-request-id": record.id, ...extra });

    const respond = (outcome: GatewayOutcome, status: number, message: string, extra: Record<string, string> = {}) => {
      record.firstByteAt = now();
      settle(outcome, status);

      return Response.json({ error: { message, type: outcome } }, { status, headers: headers(extra) });
    };

    let body: JsonValue;
    let bytes: ArrayBuffer;

    try {
      bytes = await request.arrayBuffer();
      record.bodyReceivedAt = now();
      record.inputBytes = bytes.byteLength;
      bytesReceived += bytes.byteLength;
      body = parseJson(new TextDecoder().decode(bytes));
    } catch (error) {
      return respond("invalid", 400, errorMessage(error));
    }

    let simulated: ReturnType<typeof simulateModelResponse>;

    try {
      simulated = simulateModelResponse(body, profile.response.answerBytes, profile.response.fields, profile.response.evidenceBytes);
    } catch (error) {
      return respond("invalid", 400, errorMessage(error));
    }

    record.stage = simulated.stage;
    requestsByStage[simulated.stage] += 1;
    const work = await describeProviderWork(body, bytes.byteLength, simulated, profile.response.fields);
    record.images = work.images;
    const fault = chooseFault(profile, random);

    // Front-door rejections arrive before any provider work, so they use no capacity.
    if (fault === "rateLimited" || fault === "unavailable") {
      const status = fault === "rateLimited" ? 429 : 503;

      return respond(fault, status, `Simulated ${fault} response`, { "retry-after": String(profile.faults[fault].retryAfterSeconds) });
    }

    const answer = fault === "schemaInvalid" ? JSON.stringify({ unexpected: "schema-invalid simulated answer" }) : simulated.content;
    // Hosted models often wrap JSON in one Markdown fence; the product accepts that only for extraction.
    const content = random() < profile.response.fencedFraction[simulated.stage] ? `\`\`\`json\n${answer}\n\`\`\`` : answer;
    const tokens = estimateTokens(profile, work, random);
    const retryAfter = capacity.admit(tokens.input + tokens.output);

    if (retryAfter !== null) {
      return respond("capacityRejected", 429, "Simulated provider capacity exceeded", { "retry-after": String(retryAfter) });
    }

    admitted = true;

    const signal = request.signal;
    const waitMs = firstByteMs(profile, tokens, active, random);

    if (fault === "timeout") {
      // Never answer: the processor's request deadline must end the call.
      await pause(600_000, signal);
      settle("timeout", 0);

      return new Response(null, { status: 504 });
    }

    await pause(waitMs, signal);

    if (signal.aborted) {
      settle("clientAborted", 499);

      return new Response(null, { status: 499 });
    }

    if (fault === "serverError") return respond("serverError", 500, "Simulated provider error");

    const envelope = {
      id: record.id,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1_000),
      model: benchmarkModelName,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: tokens.input,
        completion_tokens: tokens.output,
        total_tokens: tokens.input + tokens.output,
        prompt_tokens_details: { cached_tokens: 0 },
        cost: (tokens.input * profile.response.costPerMillionInputTokens + tokens.output * profile.response.costPerMillionOutputTokens) / 1_000_000,
      },
    };

    let text = JSON.stringify(envelope);

    if (fault === "malformedJson") text = text.slice(0, Math.floor(text.length / 2));
    let payload: Uint8Array<ArrayBuffer> = new TextEncoder().encode(text);
    record.gzip = random() < profile.body.gzipFraction && /\bgzip\b/.test(request.headers.get("accept-encoding") ?? "");

    if (record.gzip) payload = Bun.gzipSync(payload);
    record.chunked = random() < profile.body.chunkedFraction;
    record.outputBytes = payload.byteLength;
    const streamMs = sampleLatency(profile.body.afterHeaders, random);

    const responseHeaders = headers({ "content-type": "application/json" });

    if (record.gzip) responseHeaders.set("content-encoding", "gzip");

    if (!record.chunked) responseHeaders.set("content-length", String(payload.byteLength));

    const outcome: GatewayOutcome = fault ?? "ok";
    record.firstByteAt = now();

    if (!record.chunked && streamMs === 0 && fault !== "stall" && fault !== "reset") {
      settle(outcome, 200);

      return new Response(payload, { headers: responseHeaders });
    }

    // A stall or reset happens mid-body, so those responses always have at least two chunks.
    const interrupted = fault === "stall" || fault === "reset";
    const chunks = Math.max(interrupted ? 2 : 1, Math.ceil(payload.byteLength / profile.body.chunkBytes));
    const chunkBytes = Math.ceil(payload.byteLength / chunks);
    const middle = Math.floor(chunks / 2);
    const intervalMs = streamMs / chunks;
    let index = 0;

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index > 0 && intervalMs > 0) await pause(intervalMs, signal);

        if (index === middle && fault === "stall") await pause(profile.faults.stall.stallMs, signal);

        if (index === middle && fault === "reset") {
          // Let the headers and earlier chunks reach the socket, so the break lands mid-body.
          await pause(25, signal);
          settle("reset", 200);
          controller.error(new Error("Simulated connection reset"));

          return;
        }

        if (signal.aborted) {
          settle("clientAborted", 499);
          controller.error(new Error("Client disconnected"));

          return;
        }

        controller.enqueue(payload.subarray(index * chunkBytes, (index + 1) * chunkBytes));
        index += 1;

        if (index === chunks) {
          settle(outcome, 200);
          controller.close();
        }
      },
      cancel() {
        settle("clientAborted", 499);
      },
    });

    return new Response(stream, { headers: responseHeaders });
  };

  const server = Bun.serve({
    hostname,
    port,
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url);

      if (request.headers.get("authorization") !== `Bearer ${token}`) {
        return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
      }

      if (request.method === "GET" && url.pathname === "/__benchmark/report") return Response.json(report());

      if (request.method === "GET" && url.pathname === "/__benchmark/requests") return Response.json({ requests: records });

      if (request.method === "POST" && url.pathname === "/__benchmark/reset") {
        reset();

        return Response.json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === "/__benchmark/shutdown") {
        setTimeout(() => onShutdown?.(), 10);

        return Response.json({ ok: true });
      }

      if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return Response.json({ error: { message: "Not found" } }, { status: 404 });
      }

      return handleModelRequest(request);
    },
  });

  return { origin: `http://${hostname}:${server.port}`, stop: () => server.stop(true) };
}

// Benchmarks resend the same fixtures, so each distinct PDF is parsed once.
const pdfPageCounts = new Map<bigint | number, Promise<number>>();

/** Count pages with a real parser: generated fixtures pack page dictionaries into compressed object streams. */
function countPdfPages(pdf: Buffer): Promise<number> {
  const key = Bun.hash(pdf);
  let pages = pdfPageCounts.get(key);

  if (!pages) {
    pages = PDFDocument.load(pdf, { updateMetadata: false, throwOnInvalidObject: false })
      .then((document) => document.getPageCount(), () => 0);
    pdfPageCounts.set(key, pages);
  }

  return pages;
}

/** Count what drives provider work: request bytes, page images, inline PDF pages, fields and split pages. */
async function describeProviderWork(
  body: JsonValue,
  inputBytes: number,
  simulated: ReturnType<typeof simulateModelResponse>,
  fields: number,
): Promise<ProviderWork> {
  const work: ProviderWork = {
    stage: simulated.stage, inputBytes, mediaBytes: 0, images: 0, pdfBytes: 0, pdfPages: 0,
    fields: simulated.stage === "extraction" ? fields : 0,
    splitPages: simulated.stage === "splitting" ? simulated.pages : 0,
  };

  const messages = isJsonObject(body) && isJsonArray(body.messages) ? body.messages : [];

  for (const message of messages) {
    if (!isJsonObject(message) || !isJsonArray(message.content)) continue;

    for (const part of message.content) {
      if (!isJsonObject(part)) continue;
      const image = isJsonObject(part.image_url) && isString(part.image_url.url) ? part.image_url.url : null;
      const file = isJsonObject(part.file) && isString(part.file.file_data) ? part.file.file_data : null;

      if (image) {
        work.images += 1;
        work.mediaBytes += image.length;
      }

      if (file) {
        const pdf = Buffer.from(file.slice(file.indexOf(",") + 1), "base64");
        work.mediaBytes += file.length;
        work.pdfBytes += pdf.byteLength;
        work.pdfPages += await countPdfPages(pdf);
      }
    }
  }

  return work;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();

  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };

    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Validate every field consumed across the benchmark process boundary. */
export function isGatewayReport(value: JsonValue | undefined): value is GatewayReport {
  const stages = (counts: JsonValue | undefined) =>
    isJsonObject(counts) && isNumber(counts.extraction) && isNumber(counts.classification) && isNumber(counts.splitting);

  return (
    isJsonObject(value) &&
    isNumber(value.active) &&
    isNumber(value.bytesReceived) &&
    isNumber(value.cpuCoreEquivalents) &&
    isNumber(value.cpuSystemMs) &&
    isNumber(value.cpuUserMs) &&
    isNumber(value.elapsedMs) &&
    isNumber(value.peakActive) &&
    isNumber(value.peakRssBytes) &&
    isNumber(value.requests) &&
    stages(value.requestsByStage) &&
    stages(value.succeededByStage) &&
    isJsonObject(value.outcomes) &&
    gatewayOutcomes.every((outcome) => isJsonObject(value.outcomes) && isNumber(value.outcomes[outcome])) &&
    isNumber(value.invalidRequests)
  );
}

/** Validate every field consumed across the benchmark process boundary. */
export function isGatewayRequestRecord(value: JsonValue | undefined): value is GatewayRequestRecord {
  const time = (field: JsonValue | undefined) => field === null || isNumber(field);

  return (
    isJsonObject(value) &&
    isString(value.id) &&
    (value.stage === null || value.stage === "extraction" || value.stage === "classification" || value.stage === "splitting") &&
    isString(value.outcome) && gatewayOutcomes.some((outcome) => outcome === value.outcome) &&
    isNumber(value.status) &&
    isNumber(value.receivedAt) &&
    isNumber(value.bodyReceivedAt) &&
    time(value.firstByteAt) &&
    time(value.endAt) &&
    isNumber(value.inputBytes) &&
    isNumber(value.images) &&
    isNumber(value.outputBytes) &&
    isBoolean(value.chunked) &&
    isBoolean(value.gzip)
  );
}

async function main(): Promise<void> {
  const argument = (name: string) => {
    const index = process.argv.indexOf(`--${name}`);

    return index >= 0 ? process.argv[index + 1] : undefined;
  };

  const hostname = argument("hostname") ?? "127.0.0.1";
  const port = Number(argument("port") ?? "0");

  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new Error("--port must be an integer from 0 to 65535");
  const profilePath = resolve(argument("profile") ?? defaultProviderProfilePath);
  const profile = parseProviderProfile(await readFile(profilePath, "utf8"));
  const token = process.env.SIMULATED_GATEWAY_TOKEN || defaultGatewayToken;

  if (token === defaultGatewayToken && !["127.0.0.1", "localhost", "::1"].includes(hostname)) {
    console.error("Warning: set SIMULATED_GATEWAY_TOKEN; the default token is public and also guards the control endpoints.");
  }

  const stop = () => {
    void gateway.stop().finally(() => process.exit(0));
  };

  const gateway = startSimulatedGateway({ hostname, port, profile, token, onShutdown: stop });

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log(`${gatewayReadyPrefix}${JSON.stringify({ origin: gateway.origin, profile: profilePath })}`);
}

if (import.meta.main) await main();
