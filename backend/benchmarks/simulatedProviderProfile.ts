import { isJsonObject, isNumber, isString, parseJson, type JsonObject, type JsonValue } from "../../shared/json";

import type { ModelStage } from "./loopbackWorkload";

/** A latency sample in milliseconds. `fixed` ignores sigma; both are clamped to [minMs, maxMs]. */
export type LatencyDistribution = {
  distribution: "fixed" | "lognormal";
  medianMs: number;
  sigma: number;
  minMs: number;
  maxMs: number;
};

export const providerFaults = [
  "rateLimited",
  "serverError",
  "unavailable",
  "timeout",
  "stall",
  "reset",
  "malformedJson",
  "schemaInvalid",
] as const;

export type ProviderFault = (typeof providerFaults)[number];

type FaultSettings = { rate: number; retryAfterSeconds: number; stallMs: number };

/** Every field is set after parsing, so the gateway never guesses a default mid-run. */
export type ProviderProfile = {
  description: string;
  source: string;
  seed: number;
  tokens: {
    prompt: { textBytesPerToken: number; perImage: number; perPdfPage: number; perPdfMiB: number };
    completion: {
      extractionBase: number;
      extractionPerField: number;
      classification: number;
      splittingBase: number;
      splittingPerPage: number;
      sigma: number;
    };
  };
  latency: {
    baseMs: number;
    perPromptTokenMs: number;
    perCompletionTokenMs: number;
    sigma: number;
    concurrencySlowdownPerRequest: number;
    maxConcurrencySlowdown: number;
    tail: { probability: number; multiplier: number };
    minMs: number;
    maxMs: number;
  };
  body: { afterHeaders: LatencyDistribution; chunkBytes: number; chunkedFraction: number; gzipFraction: number };
  response: {
    fields: number;
    answerBytes: number;
    evidenceBytes: number;
    fencedFraction: Record<ModelStage, number>;
    costPerMillionInputTokens: number;
    costPerMillionOutputTokens: number;
  };
  faults: Record<ProviderFault, FaultSettings>;
  capacity: { maxConcurrent: number | null; tokensPerMinute: number | null; retryAfterSeconds: number };
};

const maximumFields = 128;

const maximumAnswerBytes = 1024 * 1024;

/** Parse a profile at the file boundary. Unknown keys fail, so a typo cannot silently fall back to a default. */
export function parseProviderProfile(text: string): ProviderProfile {
  const root = section(parseJson(text), "profile", ["description", "source", "seed", "tokens", "latency", "body", "response", "faults", "capacity"]);
  const tokens = section(root.tokens, "tokens", ["prompt", "completion"]);
  const prompt = section(tokens.prompt, "tokens.prompt", ["textBytesPerToken", "perImage", "perPdfPage", "perPdfMiB"]);

  const completion = section(tokens.completion, "tokens.completion", [
    "extractionBase", "extractionPerField", "classification", "splittingBase", "splittingPerPage", "sigma",
  ]);

  const latency = section(root.latency, "latency", [
    "baseMs", "perPromptTokenMs", "perCompletionTokenMs", "sigma", "concurrencySlowdownPerRequest",
    "maxConcurrencySlowdown", "tail", "minMs", "maxMs",
  ]);

  const tail = section(latency.tail, "latency.tail", ["probability", "multiplier"]);
  const body = section(root.body, "body", ["afterHeaders", "chunkBytes", "chunkedFraction", "gzipFraction"]);

  const response = section(root.response, "response", [
    "fields", "answerBytes", "evidenceBytes", "fencedFraction", "costPerMillionInputTokens", "costPerMillionOutputTokens",
  ]);

  const fenced = section(response.fencedFraction, "response.fencedFraction", ["extraction", "classification", "splitting"]);
  const faultsInput = section(root.faults, "faults", providerFaults);
  const capacity = section(root.capacity, "capacity", ["maxConcurrent", "tokensPerMinute", "retryAfterSeconds"]);

  const fault = (name: ProviderFault): FaultSettings => {
    const settings = section(faultsInput[name], `faults.${name}`, ["rate", "retryAfterSeconds", "stallMs"]);

    return {
      rate: fraction(settings.rate, 0, `faults.${name}.rate`),
      retryAfterSeconds: number(settings.retryAfterSeconds, 1, `faults.${name}.retryAfterSeconds`),
      stallMs: number(settings.stallMs, 5_000, `faults.${name}.stallMs`),
    };
  };

  const faults: Record<ProviderFault, FaultSettings> = {
    rateLimited: fault("rateLimited"),
    serverError: fault("serverError"),
    unavailable: fault("unavailable"),
    timeout: fault("timeout"),
    stall: fault("stall"),
    reset: fault("reset"),
    malformedJson: fault("malformedJson"),
    schemaInvalid: fault("schemaInvalid"),
  };

  const totalRate = providerFaults.reduce((sum, name) => sum + faults[name].rate, 0);

  if (totalRate > 1) throw new Error(`Fault rates add up to ${totalRate}; they must not exceed 1`);
  const minMs = number(latency.minMs, 0, "latency.minMs");
  const maxMs = number(latency.maxMs, 600_000, "latency.maxMs");

  if (maxMs < minMs) throw new Error("latency.maxMs must not be below minMs");

  const profile: ProviderProfile = {
    description: isString(root.description) ? root.description : "",
    source: isString(root.source) ? root.source : "",
    seed: integer(root.seed, 1, "seed"),
    tokens: {
      prompt: {
        textBytesPerToken: number(prompt.textBytesPerToken, 4, "tokens.prompt.textBytesPerToken", true),
        perImage: number(prompt.perImage, 0, "tokens.prompt.perImage"),
        perPdfPage: number(prompt.perPdfPage, 0, "tokens.prompt.perPdfPage"),
        perPdfMiB: number(prompt.perPdfMiB, 0, "tokens.prompt.perPdfMiB"),
      },
      completion: {
        extractionBase: number(completion.extractionBase, 0, "tokens.completion.extractionBase"),
        extractionPerField: number(completion.extractionPerField, 0, "tokens.completion.extractionPerField"),
        classification: number(completion.classification, 0, "tokens.completion.classification"),
        splittingBase: number(completion.splittingBase, 0, "tokens.completion.splittingBase"),
        splittingPerPage: number(completion.splittingPerPage, 0, "tokens.completion.splittingPerPage"),
        sigma: number(completion.sigma, 0, "tokens.completion.sigma"),
      },
    },
    latency: {
      baseMs: number(latency.baseMs, 0, "latency.baseMs"),
      perPromptTokenMs: number(latency.perPromptTokenMs, 0, "latency.perPromptTokenMs"),
      perCompletionTokenMs: number(latency.perCompletionTokenMs, 0, "latency.perCompletionTokenMs"),
      sigma: number(latency.sigma, 0, "latency.sigma"),
      concurrencySlowdownPerRequest: number(latency.concurrencySlowdownPerRequest, 0, "latency.concurrencySlowdownPerRequest"),
      maxConcurrencySlowdown: number(latency.maxConcurrencySlowdown, 1, "latency.maxConcurrencySlowdown", true),
      tail: {
        probability: fraction(tail.probability, 0, "latency.tail.probability"),
        multiplier: number(tail.multiplier, 1, "latency.tail.multiplier"),
      },
      minMs,
      maxMs,
    },
    body: {
      afterHeaders: distribution(body.afterHeaders, "body.afterHeaders"),
      chunkBytes: integer(body.chunkBytes, 4_096, "body.chunkBytes", 1),
      chunkedFraction: fraction(body.chunkedFraction, 0, "body.chunkedFraction"),
      gzipFraction: fraction(body.gzipFraction, 0, "body.gzipFraction"),
    },
    response: {
      fields: integer(response.fields, 1, "response.fields", 1),
      answerBytes: integer(response.answerBytes, 0, "response.answerBytes"),
      evidenceBytes: integer(response.evidenceBytes, 0, "response.evidenceBytes"),
      fencedFraction: {
        extraction: fraction(fenced.extraction, 0, "response.fencedFraction.extraction"),
        classification: fraction(fenced.classification, 0, "response.fencedFraction.classification"),
        splitting: fraction(fenced.splitting, 0, "response.fencedFraction.splitting"),
      },
      costPerMillionInputTokens: number(response.costPerMillionInputTokens, 0, "response.costPerMillionInputTokens"),
      costPerMillionOutputTokens: number(response.costPerMillionOutputTokens, 0, "response.costPerMillionOutputTokens"),
    },
    faults,
    capacity: {
      maxConcurrent: capacity.maxConcurrent == null ? null : integer(capacity.maxConcurrent, 0, "capacity.maxConcurrent", 1),
      tokensPerMinute: capacity.tokensPerMinute == null ? null : integer(capacity.tokensPerMinute, 0, "capacity.tokensPerMinute", 1),
      retryAfterSeconds: number(capacity.retryAfterSeconds, 1, "capacity.retryAfterSeconds"),
    },
  };

  if (profile.response.fields > maximumFields) throw new Error(`response.fields exceeds ${maximumFields}`);

  if (profile.response.answerBytes > maximumAnswerBytes) throw new Error("response.answerBytes exceeds 1 MiB");

  return profile;
}

/** True when the profile can make a request fail, so exact call counts and job outcomes are not expected. */
export function profileInjectsFailures(profile: ProviderProfile): boolean {
  return providerFaults.some((fault) => profile.faults[fault].rate > 0) ||
    profile.capacity.maxConcurrent !== null || profile.capacity.tokensPerMinute !== null;
}

/** Deterministic for a seed; concurrent arrival order still varies between runs. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);

    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A standard normal sample (Box-Muller). 1 - u keeps the logarithm finite. */
function normal(random: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
}

export function sampleLatency(latency: LatencyDistribution, random: () => number): number {
  const value = latency.distribution === "fixed" ? latency.medianMs : latency.medianMs * Math.exp(latency.sigma * normal(random));

  return clamp(value, latency.minMs, latency.maxMs);
}

/** What the provider sees of a request. `mediaBytes` counts base64 characters of attachments inside `inputBytes`. */
export type ProviderWork = {
  stage: ModelStage;
  inputBytes: number;
  mediaBytes: number;
  images: number;
  pdfBytes: number;
  pdfPages: number;
  fields: number;
  splitPages: number;
};

export function estimateTokens(profile: ProviderProfile, request: ProviderWork, random: () => number) {
  const { prompt, completion } = profile.tokens;
  const textBytes = Math.max(0, request.inputBytes - request.mediaBytes);

  // Without a readable page count, inline PDF size stands in for page count.
  const pdfTokens = request.pdfPages > 0
    ? request.pdfPages * prompt.perPdfPage
    : (request.pdfBytes / (1024 * 1024)) * prompt.perPdfMiB;

  const expectedOutput = request.stage === "extraction"
    ? completion.extractionBase + completion.extractionPerField * request.fields
    : request.stage === "classification"
      ? completion.classification
      : completion.splittingBase + completion.splittingPerPage * request.splitPages;

  return {
    input: Math.round(textBytes / prompt.textBytesPerToken + request.images * prompt.perImage + pdfTokens),
    output: Math.max(1, Math.round(expectedOutput * Math.exp(completion.sigma * normal(random)))),
  };
}

/**
 * Time to the first response byte: a linear token model with multiplicative lognormal noise, a mild
 * slowdown with concurrent requests (capped), and an occasional tail multiplier.
 */
export function firstByteMs(
  profile: ProviderProfile,
  tokens: { input: number; output: number },
  concurrent: number,
  random: () => number,
): number {
  const { latency } = profile;
  const expected = latency.baseMs + latency.perPromptTokenMs * tokens.input + latency.perCompletionTokenMs * tokens.output;
  const slowdown = Math.min(latency.maxConcurrencySlowdown, 1 + latency.concurrencySlowdownPerRequest * Math.max(0, concurrent - 1));
  const tail = random() < latency.tail.probability ? latency.tail.multiplier : 1;

  return clamp(expected * slowdown * tail * Math.exp(latency.sigma * normal(random)), latency.minMs, latency.maxMs);
}

export function chooseFault(profile: ProviderProfile, random: () => number): ProviderFault | null {
  let threshold = random();

  for (const fault of providerFaults) {
    threshold -= profile.faults[fault].rate;

    if (threshold < 0) return fault;
  }

  return null;
}

/**
 * A provider-side admission model: a concurrency cap and a sliding 60-second token budget.
 * Both reject with 429 instead of queueing, as hosted providers do.
 */
export function createCapacityModel(capacity: ProviderProfile["capacity"], now: () => number = Date.now) {
  const windowMs = 60_000;
  const spent: Array<{ at: number; tokens: number }> = [];
  let windowTokens = 0;
  let active = 0;

  const expire = (at: number) => {
    while (spent.length && spent[0]!.at <= at - windowMs) windowTokens -= spent.shift()!.tokens;
  };

  return {
    /** Returns null when admitted, otherwise the Retry-After seconds to send. */
    admit(tokens: number): number | null {
      const at = now();
      expire(at);

      if (capacity.maxConcurrent !== null && active >= capacity.maxConcurrent) return capacity.retryAfterSeconds;

      if (capacity.tokensPerMinute !== null && windowTokens + tokens > capacity.tokensPerMinute) {
        let remaining = windowTokens;

        for (const entry of spent) {
          remaining -= entry.tokens;

          if (remaining + tokens <= capacity.tokensPerMinute) {
            return Math.max(capacity.retryAfterSeconds, Math.ceil((entry.at + windowMs - at) / 1_000));
          }
        }

        return Math.max(capacity.retryAfterSeconds, 60);
      }

      active += 1;
      spent.push({ at, tokens });
      windowTokens += tokens;

      return null;
    },
    release() {
      active = Math.max(0, active - 1);
    },
  };
}

function distribution(value: JsonValue | undefined, name: string): LatencyDistribution {
  const settings = section(value, name, ["distribution", "medianMs", "sigma", "minMs", "maxMs"]);
  const kind = settings.distribution ?? "fixed";

  if (kind !== "fixed" && kind !== "lognormal") throw new Error(`${name}.distribution must be fixed or lognormal`);
  const minMs = number(settings.minMs, 0, `${name}.minMs`);
  const maxMs = number(settings.maxMs, 600_000, `${name}.maxMs`);

  if (maxMs < minMs) throw new Error(`${name}.maxMs must not be below minMs`);

  return { distribution: kind, medianMs: number(settings.medianMs, 0, `${name}.medianMs`), sigma: number(settings.sigma, 0, `${name}.sigma`), minMs, maxMs };
}

/** An optional object section; omitted sections take every default. */
function section(value: JsonValue | undefined, name: string, keys: readonly string[]): JsonObject {
  if (value === undefined) return {};

  if (!isJsonObject(value)) throw new Error(`${name} must be an object`);
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));

  if (unknown.length) throw new Error(`${name} has unknown keys: ${unknown.join(", ")}`);

  return value;
}

function number(value: JsonValue | undefined, fallback: number, name: string, positive = false): number {
  if (value === undefined) return fallback;

  if (!isNumber(value) || !Number.isFinite(value) || value < 0 || (positive && value === 0))
    throw new Error(`${name} must be a ${positive ? "positive" : "non-negative"} number`);

  return value;
}

function integer(value: JsonValue | undefined, fallback: number, name: string, minimum = 0): number {
  const parsed = number(value, fallback, name);

  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error(`${name} must be an integer of at least ${minimum}`);

  return parsed;
}

function fraction(value: JsonValue | undefined, fallback: number, name: string): number {
  const parsed = number(value, fallback, name);

  if (parsed > 1) throw new Error(`${name} must be between 0 and 1`);

  return parsed;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
