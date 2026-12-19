import type { JsonObject } from "../../shared/json";
import { afterEach, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { buildModelResponseFormat } from "../src/consumer/modelGateway";
import { summarizeStageTiming } from "./loopbackStageTiming";
import { benchmarkModelName } from "./loopbackWorkload";
import { defaultProviderProfilePath, startSimulatedGateway } from "./simulatedGateway";
import {
  chooseFault,
  createCapacityModel,
  estimateTokens,
  firstByteMs,
  parseProviderProfile,
  profileInjectsFailures,
  seededRandom,
  type ProviderProfile,
} from "./simulatedProviderProfile";

const token = "simulated-gateway-test";

const defaultProfile = parseProviderProfile(await Bun.file(defaultProviderProfilePath).text());

function profile(overrides: JsonObject = {}): ProviderProfile {
  return parseProviderProfile(JSON.stringify({ latency: { baseMs: 0 }, ...overrides }));
}

function extractionRequest(fields = 1) {
  return JSON.stringify({
    model: benchmarkModelName,
    response_format: buildModelResponseFormat(benchmarkModelName, "extraction_results", {}),
    messages: [{ role: "user", content: [{ type: "text", text: JSON.stringify({ fields }) }] }],
  });
}

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

function start(provider: ProviderProfile) {
  const gateway = startSimulatedGateway({ hostname: "127.0.0.1", port: 0, profile: provider, token });
  stops.push(gateway.stop);

  return gateway;
}

function call(origin: string, body = extractionRequest()) {
  return fetch(`${origin}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "accept-encoding": "gzip" },
    body,
    decompress: false,
  });
}

describe("provider profiles", () => {
  test("the shipped profiles parse and only the default injects no failures", async () => {
    expect(profileInjectsFailures(defaultProfile)).toBe(false);

    for (const name of ["throttled", "degraded"]) {
      const text = await Bun.file(new URL(`providerProfiles/${name}.json`, import.meta.url)).text();
      expect(profileInjectsFailures(parseProviderProfile(text))).toBe(true);
    }
  });

  test("unknown keys and impossible fault totals fail instead of defaulting", () => {
    expect(() => parseProviderProfile(JSON.stringify({ latency: { medianMs: 5 } }))).toThrow("unknown keys: medianMs");
    expect(() => profile({ faults: { rateLimited: { rate: 0.6 }, serverError: { rate: 0.6 } } })).toThrow("must not exceed 1");
  });

  test("latency follows the calibrated token model", () => {
    const random = seededRandom(7);

    const samples = Array.from({ length: 2_000 }, () => {
      const work = { stage: "extraction" as const, inputBytes: 4_000, mediaBytes: 3_000, images: 0, pdfBytes: 2_000, pdfPages: 1, fields: 4, splitPages: 0 };

      return firstByteMs(defaultProfile, estimateTokens(defaultProfile, work, random), 1, random);
    }).sort((left, right) => left - right);

    // 509 + 3.12 x 440 output tokens + 0.068 x ~2,950 prompt tokens.
    expect(samples[1_000]!).toBeGreaterThan(1_800);
    expect(samples[1_000]!).toBeLessThan(2_400);
  });

  test("fault rates select faults in proportion", () => {
    const random = seededRandom(3);
    const provider = profile({ faults: { rateLimited: { rate: 0.25 }, reset: { rate: 0.25 } } });
    const picks = Array.from({ length: 4_000 }, () => chooseFault(provider, random));
    expect(picks.filter((pick) => pick === "rateLimited").length / 4_000).toBeCloseTo(0.25, 1);
    expect(picks.filter((pick) => pick === null).length / 4_000).toBeCloseTo(0.5, 1);
  });

  test("capacity rejects above the concurrency cap and the token budget, then recovers", () => {
    let now = 0;
    const concurrency = createCapacityModel({ maxConcurrent: 1, tokensPerMinute: null, retryAfterSeconds: 2 }, () => now);
    expect(concurrency.admit(1)).toBeNull();
    expect(concurrency.admit(1)).toBe(2);
    concurrency.release();
    expect(concurrency.admit(1)).toBeNull();

    const budget = createCapacityModel({ maxConcurrent: null, tokensPerMinute: 100, retryAfterSeconds: 1 }, () => now);
    expect(budget.admit(80)).toBeNull();
    now = 10_000;
    expect(budget.admit(30)).toBe(50);
    now = 60_000;
    expect(budget.admit(30)).toBeNull();
  });
});

describe("simulated gateway", () => {
  test("answers like the calibrated provider: chunked gzip without Content-Length, a usage block and a request id", async () => {
    // The calibrated transport without its multi-second latency.
    const gateway = start({ ...defaultProfile, latency: { ...defaultProfile.latency, baseMs: 0, perPromptTokenMs: 0, perCompletionTokenMs: 0 } });
    const response = await call(gateway.origin, extractionRequest(defaultProfile.response.fields));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("content-encoding")).toBe("gzip");
    const body = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString());
    expect(body.id).toBe(response.headers.get("x-request-id"));
    expect(body.usage.completion_tokens).toBeGreaterThan(1_000);
    expect(body.usage.cost).toBeGreaterThan(0);
  });

  test("inline PDF pages packed into compressed object streams still cost prompt tokens", async () => {
    const document = await PDFDocument.create();

    for (let page = 0; page < 3; page += 1) document.addPage();

    const pdf = Buffer.from(await document.save({ useObjectStreams: true })).toString("base64");
    const gateway = start({ ...defaultProfile, latency: { ...defaultProfile.latency, baseMs: 0, perPromptTokenMs: 0, perCompletionTokenMs: 0 } });

    const response = await call(gateway.origin, JSON.stringify({
      model: benchmarkModelName,
      response_format: buildModelResponseFormat(benchmarkModelName, "extraction_results", {}),
      messages: [{ role: "user", content: [
        { type: "text", text: JSON.stringify({ fields: 1 }) },
        { type: "file", file: { filename: "fixture.pdf", file_data: `data:application/pdf;base64,${pdf}` } },
      ] }],
    }));

    expect(response.status).toBe(200);
    const body = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString());
    expect(body.usage.prompt_tokens).toBeGreaterThanOrEqual(3 * defaultProfile.tokens.prompt.perPdfPage);
  });

  test("returns 429 with Retry-After above provider capacity and records each request", async () => {
    const gateway = start(profile({ latency: { baseMs: 200 }, capacity: { maxConcurrent: 1, retryAfterSeconds: 3 } }));
    const [first, second] = await Promise.all([call(gateway.origin), Bun.sleep(50).then(() => call(gateway.origin))]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("3");

    const report = await (await fetch(`${gateway.origin}/__benchmark/report`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(report.outcomes).toMatchObject({ ok: 1, capacityRejected: 1 });
    expect((await fetch(`${gateway.origin}/__benchmark/report`)).status).toBe(401);
  });

  test("a reset fault breaks the body after the headers", async () => {
    const gateway = start(profile({ faults: { reset: { rate: 1 } } }));
    const response = await call(gateway.origin);
    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow();
  });
});

test("stage timing joins persisted receipts with the provider log by request id", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const jobs = [{ id: "job", status: "completed", created_at: at(0), completed_at: at(3_100) }];

  const calls = [
    { owner_id: "job", stage: "extraction", started_at: at(100), finished_at: at(1_100), request_id: "sim-1" },
    { owner_id: "job", stage: "extraction", started_at: at(2_000), finished_at: at(3_000), request_id: "sim-2" },
  ];

  const requests = [
    { id: "sim-1", outcome: "rateLimited" as const, receivedAt: 110, bodyReceivedAt: 150, firstByteAt: 151, endAt: 151 },
    { id: "sim-2", outcome: "ok" as const, receivedAt: 2_010, bodyReceivedAt: 2_050, firstByteAt: 2_850, endAt: 2_900 },
  ];

  const timing = summarizeStageTiming(jobs, calls, requests, new Map([["job", 40]]));
  expect(timing.jobs).toBe(1);
  expect(timing.stages.acceptance.p50Ms).toBe(40);
  expect(timing.stages.queueAndPreparation.p50Ms).toBe(60);
  expect(timing.stages.retryWait.p50Ms).toBe(900);
  expect(timing.stages.providerWait.p50Ms).toBe(801);
  expect(timing.stages.readValidateCommit.p50Ms).toBe(1_049);
  expect(timing.endToEnd.p50Ms).toBe(3_100);
  expect(timing.endToEndMinusProvider.p50Ms).toBe(3_100 - 801 - 50);
  expect(timing.dominantStage).toBe("readValidateCommit");
});
