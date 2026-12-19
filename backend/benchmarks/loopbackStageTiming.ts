import type { GatewayRequestRecord } from "./simulatedGateway";

/**
 * Per-job stage timing from data the product already persists, joined with the simulated
 * provider's own timeline. `model_call_costs.request_id` stores the response `id` (or
 * `x-request-id`), which the simulated gateway makes unique per request.
 *
 * - acceptance: the persisted acceptance time to the client receiving HTTP 202. Publishing the Source
 *   and recording the job inside the upload request. Only measured when the client saw the job id.
 * - queueAndPreparation: the 202 (or acceptance) to the first call's receipt. Queue wait, claim,
 *   Source fetch, PDF preparation or rendering, and any wait for a GO_MODEL_CONCURRENCY slot.
 * - sendWait: receipt to the provider seeing the request. Request assembly, the upload slot and connecting.
 * - upload: request headers to the last request byte at the provider.
 * - providerWait: last request byte to the first response byte. Imposed by the profile.
 * - responseBody: first to last response byte. Imposed by the profile.
 * - readValidateCommit: last response byte to the receipt's finish. Reading, reacquiring a local
 *   permit, validation and the durable commit.
 * - betweenCalls: a successful call to the next stage's call, such as routing to extraction.
 * - retryWait: a failed call to its retry. Durable retry delay, requeue and repeated preparation.
 * - unmatchedCall: a call the provider has no record of, such as a request that timed out.
 * - afterLastCall: the last receipt's finish to the persisted completion.
 *
 * Cross-process intervals assume the gateway shares the application's clock. With a remote
 * gateway, sendWait and readValidateCommit absorb any clock offset; the provider-side stages do not.
 */
export const timingStages = [
  "acceptance",
  "queueAndPreparation",
  "sendWait",
  "upload",
  "providerWait",
  "responseBody",
  "readValidateCommit",
  "betweenCalls",
  "retryWait",
  "unmatchedCall",
  "afterLastCall",
] as const;

export type TimingStage = (typeof timingStages)[number];

const providerStages: ReadonlySet<TimingStage> = new Set(["providerWait", "responseBody"]);

export type TimedJob = { id: string; status: string; created_at: string; completed_at: string | null };

export type TimedCall = {
  owner_id: string;
  stage: string;
  started_at: string;
  finished_at: string | null;
  request_id: string | null;
};

export type StageSummary = { jobsWithStage: number; meanMs: number; p50Ms: number; p95Ms: number; shareOfEndToEnd: number };

export type StageTimingReport = {
  jobs: number;
  calls: number;
  unmatchedCalls: number;
  stages: Record<TimingStage, StageSummary>;
  endToEnd: StageSummary;
  endToEndMinusProvider: StageSummary;
  /** The stage with the largest mean, and the largest excluding provider-imposed time. */
  dominantStage: TimingStage | null;
  dominantLocalStage: TimingStage | null;
};

type GatewayTimeline = Pick<GatewayRequestRecord, "id" | "outcome" | "receivedAt" | "bodyReceivedAt" | "firstByteAt" | "endAt">;

/** `acceptedAt` maps a job id to the epoch milliseconds at which the client received its HTTP 202. */
export function summarizeStageTiming(
  jobs: TimedJob[],
  calls: TimedCall[],
  requests: GatewayTimeline[],
  acceptedAt: ReadonlyMap<string, number> = new Map(),
): StageTimingReport {
  const byRequest = new Map(requests.map((request) => [request.id, request]));
  const callsByOwner = new Map<string, TimedCall[]>();

  for (const call of calls) {
    const owned = callsByOwner.get(call.owner_id);

    if (owned) owned.push(call);
    else callsByOwner.set(call.owner_id, [call]);
  }

  const samples = new Map<TimingStage, number[]>(timingStages.map((stage) => [stage, []]));
  const endToEnd: number[] = [];
  const endToEndMinusProvider: number[] = [];
  let analysedCalls = 0;
  let unmatchedCalls = 0;

  for (const job of jobs) {
    if (job.status !== "completed" || !job.completed_at) continue;
    const owned = [...(callsByOwner.get(job.id) ?? [])].sort((left, right) => left.started_at.localeCompare(right.started_at));

    if (!owned.length) continue;
    const totals = new Map<TimingStage, number>(timingStages.map((stage) => [stage, 0]));
    const add = (stage: TimingStage, milliseconds: number) => totals.set(stage, totals.get(stage)! + Math.max(0, milliseconds));
    const created = Date.parse(job.created_at);
    let previousEnd = created;
    let previous: { call: TimedCall; succeeded: boolean } | null = null;

    for (const call of owned) {
      const started = Date.parse(call.started_at);
      const finished = call.finished_at ? Date.parse(call.finished_at) : started;
      const request = call.request_id ? byRequest.get(call.request_id) : undefined;

      if (!previous) {
        // Work can start before the 202 reaches the client.
        const accepted = Math.max(created, Math.min(acceptedAt.get(job.id) ?? created, started));
        add("acceptance", accepted - created);
        add("queueAndPreparation", started - accepted);
      } else add(previous.succeeded && previous.call.stage !== call.stage ? "betweenCalls" : "retryWait", started - previousEnd);

      analysedCalls += 1;

      if (!request || request.firstByteAt === null || request.endAt === null) {
        unmatchedCalls += 1;
        add("unmatchedCall", finished - started);
      } else {
        add("sendWait", request.receivedAt - started);
        add("upload", request.bodyReceivedAt - request.receivedAt);
        add("providerWait", request.firstByteAt - request.bodyReceivedAt);
        add("responseBody", request.endAt - request.firstByteAt);
        add("readValidateCommit", finished - request.endAt);
      }

      previous = { call, succeeded: request?.outcome === "ok" };
      previousEnd = finished;
    }

    add("afterLastCall", Date.parse(job.completed_at) - previousEnd);
    const total = Date.parse(job.completed_at) - created;
    endToEnd.push(total);
    endToEndMinusProvider.push(total - [...providerStages].reduce((sum, stage) => sum + totals.get(stage)!, 0));

    for (const stage of timingStages) samples.get(stage)!.push(totals.get(stage)!);
  }

  const meanEndToEnd = mean(endToEnd);
  const summary = (values: number[]): StageSummary => summarize(values, meanEndToEnd);
  const stage = (name: TimingStage) => summary(samples.get(name)!);

  const stages: Record<TimingStage, StageSummary> = {
    acceptance: stage("acceptance"),
    queueAndPreparation: stage("queueAndPreparation"),
    sendWait: stage("sendWait"),
    upload: stage("upload"),
    providerWait: stage("providerWait"),
    responseBody: stage("responseBody"),
    readValidateCommit: stage("readValidateCommit"),
    betweenCalls: stage("betweenCalls"),
    retryWait: stage("retryWait"),
    unmatchedCall: stage("unmatchedCall"),
    afterLastCall: stage("afterLastCall"),
  };

  const largest = (candidates: readonly TimingStage[]) =>
    candidates.reduce<TimingStage | null>((best, stage) => stages[stage].meanMs > (best ? stages[best].meanMs : 0) ? stage : best, null);

  return {
    jobs: endToEnd.length,
    calls: analysedCalls,
    unmatchedCalls,
    stages,
    endToEnd: summary(endToEnd),
    endToEndMinusProvider: summary(endToEndMinusProvider),
    dominantStage: largest(timingStages),
    dominantLocalStage: largest(timingStages.filter((stage) => !providerStages.has(stage))),
  };
}

function summarize(values: number[], meanEndToEnd: number): StageSummary {
  const sorted = [...values].sort((left, right) => left - right);
  const at = (fraction: number) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
  const average = mean(values);

  return {
    jobsWithStage: values.filter((value) => value > 0).length,
    meanMs: average,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    shareOfEndToEnd: meanEndToEnd > 0 ? average / meanEndToEnd : 0,
  };
}

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}
