import { isJsonObject, isNumber, isString, parseJson, type JsonValue } from "../../shared/json";

export const benchmarkScenarios = ["explicit", "automatic", "split-explicit", "split-automatic"] as const;

export type BenchmarkScenario = (typeof benchmarkScenarios)[number];

export type ModelStage = "extraction" | "classification" | "splitting";

export const benchmarkTemplateId = "tpl_loopback_saturation";

export const benchmarkTemplateTag = "loopback";

// This synthetic model name selects named JSON-schema output in the production gateway.
export const benchmarkModelName = "benchmark/qwen3.5-loopback";

export function scenarioWorkload(scenario: BenchmarkScenario, pages: number) {
  const splitting = scenario.startsWith("split-");

  return { splitting, automatic: scenario.endsWith("automatic"), jobsPerSubmission: splitting ? pages : 1 };
}

/** The real gateway request selects the response; unknown contracts fail instead of masking drift.
 * `pages` is the number of pages a split request asked about, and zero otherwise. */
type SimulatedModelResponse = { stage: ModelStage; content: string; pages: number };

export function benchmarkFieldId(index: number): string { return index === 0 ? "reference" : `reference_${index + 1}`; }

export function simulateModelResponse(body: JsonValue, answerBytes = 0, fieldCount = 1, evidenceBytes = 0): SimulatedModelResponse {
  const request = isJsonObject(body) ? body : {};
  const format = isJsonObject(request.response_format) ? request.response_format : {};
  const name = isJsonObject(format.json_schema) ? format.json_schema.name : undefined;
  const messages = Array.isArray(request.messages) ? request.messages.filter(isJsonObject) : [];
  const user = messages.find((message) => message.role === "user");
  const parts = Array.isArray(user?.content) ? user.content.filter(isJsonObject) : [];
  const rawText = parts.find((part) => part.type === "text")?.text;
  const contextText = isString(rawText) ? rawText : "{}";

  if (name === "document_classification") {
    const context = parseJson(contextText || "{}");

    if (
      !isJsonObject(context) ||
      !Array.isArray(context.candidates) ||
      !context.candidates.some((candidate) => isJsonObject(candidate) && candidate.id === benchmarkTemplateId)
    ) {
      throw new Error("Classification request is missing the benchmark candidate");
    }

    return {
      stage: "classification",
      pages: 0,
      content: JSON.stringify({
        status: "selected",
        template_id: benchmarkTemplateId,
        reason: "Synthetic document matches the benchmark reference template.",
        evidence: ["Each fixture page contains a benchmark reference."],
      }),
    };
  }

  if (name === "document_split") {
    const context = parseJson(contextText || "{}");

    if (!isJsonObject(context) || !Array.isArray(context.pages) || !context.pages.length) {
      throw new Error("Split request is missing its original page mapping");
    }

    const pages = context.pages.map((page) => {
      if (!isJsonObject(page) || !isNumber(page.original_page) || !Number.isSafeInteger(page.original_page)) {
        throw new Error("Split request is missing its original page mapping");
      }

      return page.original_page;
    });

    return {
      stage: "splitting",
      pages: pages.length,
      content: JSON.stringify({
        status: "resolved",
        groups: pages.map((page) => [page]),
        exclusions: [],
        reason: "Each synthetic fixture page is a separate document.",
        evidence: ["Each page starts with its own benchmark reference."],
      }),
    };
  }

  if (name !== "extraction_results") throw new Error(`Unexpected model response contract: ${name}`);

  return {
    stage: "extraction",
    pages: 0,
    content: JSON.stringify({
      results: Array.from({ length: fieldCount }, (_, index) => ({
          field_id: benchmarkFieldId(index),
          status: "ok",
          answer: answerBytes ? "R".repeat(answerBytes) : "LOOPBACK",
          confidence: 1,
          evidence: evidenceBytes ? "E".repeat(evidenceBytes) : "Synthetic loopback benchmark response",
        })),
    }),
  };
}

export type TimedOutcome = { status: string; created_at: string; completed_at: string | null };

/** Capacity retries must give the server time to recover before sending another full upload. */
export function submissionRetryDelayMs(retryAfter: string | null, now = Date.now()): number {
  const value = retryAfter?.trim();

  const delay = value && /^\d+$/.test(value) ? Number(value) * 1_000 : value ? Date.parse(value) - now : NaN;

  return Number.isFinite(delay) ? Math.max(1_000, delay) : 1_000;
}

export function summarizeOutcomes(rows: TimedOutcome[], startMs: number, stopMs: number) {
  const completed = rows.filter((row) => row.status === "completed" && row.completed_at);
  const times = completed.map((row) => Date.parse(row.completed_at!)).sort((a, b) => a - b);

  const latency = completed
    .map((row) => Math.max(0, Date.parse(row.completed_at!) - Date.parse(row.created_at)))
    .sort((a, b) => a - b);

  const failed = rows.filter((row) => row.status === "failed").length;
  const measured = times.filter((time) => time >= startMs && time <= stopMs).length;
  const span = times.length > 1 ? times[times.length - 1]! - times[0]! : 0;

  return {
    completed: completed.length,
    failed,
    other: rows.length - completed.length - failed,
    lifecycleP50Ms: latency[Math.max(0, Math.ceil(latency.length * 0.5) - 1)] ?? 0,
    lifecycleP95Ms: latency[Math.max(0, Math.ceil(latency.length * 0.95) - 1)] ?? 0,
    measurementCompleted: measured,
    measurementJobsPerSecond: measured / (Math.max(1, stopMs - startMs) / 1_000),
    completionSpanJobsPerSecond: span > 0 ? (times.length - 1) / (span / 1_000) : 0,
  };
}

/** Completion events precede runner cleanup and permit release. Wait for both before shutdown.
 * `inFlight` also counts jobs that released their permit for a provider call. */
export async function waitForBenchmarkDrain(
  readProgress: () => Promise<{ terminalJobs: number; active: number; pending: number; deferred: number; inFlight?: number }>,
  expectedJobs: number,
  deadline: number,
): Promise<void> {
  while (Date.now() < deadline) {
    const progress = await readProgress();

    if (
      progress.terminalJobs >= expectedJobs &&
      progress.active === 0 &&
      (progress.inFlight ?? 0) === 0 &&
      progress.pending === 0 &&
      progress.deferred === 0
    )
      return;
    await Bun.sleep(25);
  }
}
