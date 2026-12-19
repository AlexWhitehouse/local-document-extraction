import { candidates, evaluationFixture, library } from "./testing/evaluationFixture";
import type { JsonObject } from "../../shared/json";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { createLocalExtractionQueue } from "./localExtractionQueue";
import { expirePostgresEvaluationActions } from "./postgresEvaluationActions";
import { testProductDatabase } from "./testing/productDatabaseFixture";

import { RetryableError } from "./consumer/modelGateway";
import { createWaitFor } from "./testing/waitFor";

const until = createWaitFor({ attempts: 1000, intervalMs: 2, syncProbe: true, timeoutMessage: () => "Timed out" });

type Event = JsonObject;

/** Collects NDJSON events incrementally so tests can act while an operation is open. */
function collect(response: Response) {
  const events: Event[] = [];

  const done = (async () => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;

      for (const line of lines) if (line) events.push(JSON.parse(line));
    }

    return events;
  })();

  return { events, done };
}

function fixture(options?: Parameters<typeof evaluationFixture>[0], { sequentialQueue = false } = {}) {
  return evaluationFixture(options, { batch: true, sequentialQueue });
}

const pairs = (events: Event[], type: string) => events.filter((e) => e.type === type);

test("setup exposes the shared queue's document concurrency as staging pace", async () => {
  await using f = await fixture();

  const setup = async () =>
    (
      await f.service.handle(
        new Request("http://localhost/v1/evaluations/setup", { headers: { "x-workspace-id": "workspace" } }),
      )
    ).json();

  expect((await setup()).staging).toEqual({ document_concurrency: 2 });
  f.queue.setMaxConcurrent(0);
  expect((await setup()).staging).toEqual({ document_concurrency: 1 });
});

test("a saved document runs from a private working copy that is removed when its pairs settle", async () => {
  const gate = Promise.withResolvers<void>();
  const sources: number[][] = [];

  await using f = await fixture({
    extract: async (_env, _fields, source) => {
      sources.push([...new Uint8Array(source instanceof Blob ? await source.arrayBuffer() : source)]);
      await gate.promise;

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const response = await f.saved({ document_instance_id: "doc-a" });
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  const run = collect(response);
  await until(() => sources.length === 2);
  expect(f.files()).toHaveLength(1);
  gate.resolve();
  const events = await run.done;
  expect(sources).toEqual([
    [7, 8, 9],
    [7, 8, 9],
  ]);
  expect(pairs(events, "success")).toHaveLength(2);
  expect(events.every((e) => e.document_instance_id === "doc-a")).toBe(true);
  expect(events.at(-2)).toMatchObject({ type: "cleanup", status: "complete" });
  expect(f.files()).toEqual([]);
});

test("fresh uploads without a document instance default to the single-document instance", async () => {
  await using f = await fixture();
  const events = await collect(await f.submit()).done;
  expect(pairs(events, "success")).toHaveLength(2);
  expect(events.every((e) => e.document_instance_id === "single")).toBe(true);
});

test("saved-document request errors are reported before streaming and leave no working copy", async () => {
  const docs = library({ evd_1: "ok", evd_missing: "missing", evd_down: "unavailable", evd_big: "too_large" });

  await using f = await fixture({
    libraryDocuments: docs.access,
    extract: async () => [],
  });

  const failure = async (response: Response) => ({ status: response.status, code: (await response.json()).error.code });
  expect(await failure(await f.saved({}, "evd_unknown"))).toEqual({ status: 404, code: "document_not_found" });
  expect(await failure(await f.saved({}, "evd_missing"))).toEqual({ status: 404, code: "source_missing" });
  const unavailable = await f.saved({}, "evd_down");
  expect(unavailable.headers.get("retry-after")).toBeTruthy();
  expect(await failure(unavailable)).toEqual({ status: 503, code: "source_unavailable" });
  // An original over the Workspace limit can never succeed on retry.
  expect(await failure(await f.saved({}, "evd_big"))).toEqual({ status: 413, code: "document_too_large" });
  await using unconfigured = await fixture({ libraryDocuments: undefined });
  expect(await failure(await unconfigured.saved())).toEqual({ status: 503, code: "source_unavailable" });
  expect((await f.saved({ document: { kind: "upload", id: "evd_1" } })).status).toBe(400);
  expect(f.calls()).toBe(0);
  expect(f.files()).toEqual([]);
  expect(unconfigured.files()).toEqual([]);
});

test("deletion while the working copy is prepared rejects the request and removes the copy", async () => {
  await using f = await fixture({ extract: async () => [] });

  const hold = Promise.withResolvers<void>();
  f.docs.holdCopies(hold.promise);
  const pending = f.saved();
  await Bun.sleep(10);
  f.docs.remove("evd_1");
  hold.resolve();
  const response = await pending;
  expect(response.status).toBe(404);
  expect((await response.json()).error.code).toBe("document_not_found");
  expect(f.calls()).toBe(0);
  expect(f.files()).toEqual([]);
});

test("deletion while queued ends every pair as deleted without reaching the gateway", async () => {
  await using f = await fixture({ extract: async () => [] });

  f.queue.setMaxConcurrent(0);
  const run = collect(await f.saved({ document_instance_id: "doc-a" }));
  await until(() => pairs(run.events, "queued").length === 2);
  f.docs.remove("evd_1");
  const events = await run.done;
  expect(pairs(events, "failure").map((e) => [e.candidateId, e.code, e.message])).toEqual([
    ["candidate0", "document_deleted", "Deleted from the Evaluation library."],
    ["candidate1", "document_deleted", "Deleted from the Evaluation library."],
  ]);
  expect(f.queue.snapshot().pending).toBe(0);
  f.queue.setMaxConcurrent(2);
  await f.queue.waitForIdle();
  expect(f.calls()).toBe(0);
  expect(f.files()).toEqual([]);
});

test("queued work re-checks deletion at dispatch even before the deletion poll notices", async () => {
  await using f = await fixture({
    deletionPollMs: 60000,
    extract: async () => [],
  });

  f.queue.setMaxConcurrent(0);
  const run = collect(await f.saved());
  await until(() => pairs(run.events, "queued").length === 2);
  f.docs.remove("evd_1");
  f.queue.setMaxConcurrent(2);
  const events = await run.done;
  expect(pairs(events, "failure").every((e) => e.code === "document_deleted")).toBe(true);
  expect(pairs(events, "failure")).toHaveLength(2);
  expect(f.calls()).toBe(0);
  expect(f.files()).toEqual([]);
});

test("deletion during a retry delay stops further attempts", async () => {
  await using f = await fixture({
    retryDelayMs: 60000,
    extract: async () => {
      throw new RetryableError("transient");
    },
  });

  const run = collect(await f.saved({ candidates: candidates(1) }));
  await until(() => run.events.some((e) => e.type === "retrying" && e.admission === "accepted"));
  f.docs.remove("evd_1");
  const events = await run.done;
  expect(f.calls()).toBe(1);
  expect(events.find((e) => e.type === "failure")).toMatchObject({ code: "document_deleted", attempt: 2 });
  expect(f.queue.snapshot().deferred).toBe(0);
  expect(f.files()).toEqual([]);
});

test("a call already dispatched when the entry is deleted still delivers its success", async () => {
  const gate = Promise.withResolvers<void>();

  await using f = await fixture({
    extract: async () => {
      await gate.promise;

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const run = collect(await f.saved({ candidates: candidates(1) }));
  await until(() => f.calls() === 1);
  f.docs.remove("evd_1");
  await Bun.sleep(20);
  expect(f.files()).toHaveLength(1);
  gate.resolve();
  const events = await run.done;
  expect(pairs(events, "success")).toHaveLength(1);
  expect(pairs(events, "failure")).toEqual([]);
  expect(f.files()).toEqual([]);
  const rerun = await f.saved({ candidates: candidates(1) });
  expect(rerun.status).toBe(404);
});

test("pair ownership separates document instances and survives edits and lost streams", async () => {
  const gate = Promise.withResolvers<void>();

  await using f = await fixture({
    extract: async () => {
      await gate.promise;

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const aborter = new AbortController();
  const first = collect(await f.submit({ document_instance_id: "doc-a", candidates: candidates(1) }, {}, aborter.signal));
  const other = collect(await f.saved({ document_instance_id: "doc-b", candidates: candidates(1) }));
  await until(() => f.calls() === 2);
  aborter.abort();
  await first.done.catch(() => {});
  const edited = await collect(await f.saved({ document_instance_id: "doc-a", candidates: candidates(1, 5) })).done;
  expect(pairs(edited, "failure")).toMatchObject([
    { admission: "duplicate", candidateId: "candidate0", document_instance_id: "doc-a" },
  ]);
  gate.resolve();
  expect(pairs(await other.done, "success")).toHaveLength(1);
  await f.queue.waitForIdle();
  await until(() => f.files().length === 0);
  const rerun = await collect(await f.saved({ document_instance_id: "doc-a", candidates: candidates(1, 5) })).done;
  expect(pairs(rerun, "success")).toHaveLength(1);
  expect(f.calls()).toBe(3);
});

test("a run action keeps its captured configuration while newer submissions must reconfirm", async () => {
  const seen: Array<{ url?: string; key?: string }> = [];

  await using f = await fixture({
    extract: async (env) => {
      seen.push({ url: env.gateway_url, key: env.credential });

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const created = await f.createAction(1);
  expect(created.status).toBe(201);
  const { action_id } = await created.json();
  await f.changeConfiguration({
    gateway_url: "http://localhost:9999",
    credential_ciphertext: f.vault.encrypt("workspace", "replacement-credential"),
  });
  const staged = await collect(await f.saved({ action_id, document_instance_id: "doc-a" })).done;
  const upload = await collect(await f.submit({ action_id, document_instance_id: "doc-b" })).done;
  expect(pairs([...staged, ...upload], "success")).toHaveLength(4);
  expect(seen.every((call) => call.url === "http://localhost:1234" && call.key === "private-credential")).toBe(true);
  const text = JSON.stringify([...staged, ...upload]);
  expect(
    text.includes("private-credential") || text.includes("replacement-credential") || text.includes("localhost:"),
  ).toBe(false);
  const stale = await f.saved({ document_instance_id: "doc-c" });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error.code).toBe("configuration_changed");
  const staleAction = await f.createAction(1);
  expect(staleAction.status).toBe(409);
  expect((await staleAction.json()).error.code).toBe("configuration_changed");
  expect(f.files()).toEqual([]);
});

test("unknown, foreign-evaluation and released actions expire explicitly", async () => {
  await using f = await fixture({ actionIdleMs: 30 });

  const expired = async (response: Response) =>
    response.status === 409 && (await response.json()).error.code === "action_expired";

  expect(await expired(await f.saved({ action_id: "unknown" }))).toBe(true);
  const { action_id: other } = await (await f.createAction(1, "other-evaluation")).json();
  expect(await expired(await f.saved({ action_id: other }))).toBe(true);
  const { action_id } = await (await f.createAction(1)).json();
  expect((await f.releaseAction(action_id)).status).toBe(204);
  expect(await expired(await f.submit({ action_id }))).toBe(true);
  const { action_id: idle } = await (await f.createAction(1)).json();
  expect(pairs(await collect(await f.saved({ action_id: idle })).done, "success")).toHaveLength(2);
  await Bun.sleep(80);
  expect(await expired(await f.saved({ action_id: idle }))).toBe(true);
  const ids: string[] = [];

  for (let i = 0; i < 17; i++) ids.push((await (await f.createAction(1)).json()).action_id);
  expect(await expired(await f.saved({ action_id: ids[0] }))).toBe(true);
  expect(pairs(await collect(await f.saved({ action_id: ids[16] })).done, "success")).toHaveLength(2);
  expect(f.files()).toEqual([]);
});

test("an open operation keeps its action alive past the idle release", async () => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  await using f = await fixture({
    extract: async () => {
      started.resolve();
      await gate.promise;

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const database = testProductDatabase(f.stateDirectory).admin;
  const { action_id } = await (await f.createAction(1)).json();
  const run = collect(await f.saved({ action_id, candidates: candidates(1) }));
  await started.promise;
  // End the idle window, as if the first operation had been running for longer than it.
  await database.run("UPDATE evaluation_actions SET expires_at = clock_timestamp() WHERE id = $1", action_id);
  await expirePostgresEvaluationActions(database);
  const second = collect(await f.submit({ action_id, document_instance_id: "doc-b", candidates: candidates(1) }));
  gate.resolve();
  expect(pairs(await run.done, "success")).toHaveLength(1);
  expect(pairs(await second.done, "success")).toHaveLength(1);
});

test("many sequential document operations with eight candidates each have no selection cap", async () => {
  await using f = await fixture();

  const { action_id } = await (await f.createAction(1)).json();

  for (let i = 0; i < 30; i++) {
    const request = i % 2 ? f.saved : f.submit;

    const events = await collect(
      await request({ action_id, document_instance_id: "doc-" + i, candidates: candidates(8) }),
    ).done;

    expect(pairs(events, "success")).toHaveLength(8);
  }

  expect(f.calls()).toBe(240);
  expect(f.files()).toEqual([]);
});

test("queue saturation rejects affected pairs explicitly while accepted pairs continue", async () => {
  const queue = createLocalExtractionQueue({ maxConcurrent: 1, maxBuffered: 3 });
  queue.setMaxConcurrent(0);
  await using f = await fixture({ queue });
  const first = collect(await f.saved({ document_instance_id: "doc-a" }));
  const second = collect(await f.saved({ document_instance_id: "doc-b" }));
  await until(() => second.events.filter((e) => e.candidateId).length >= 2);
  queue.setMaxConcurrent(1);
  const events = [...(await first.done), ...(await second.done)];
  expect(pairs(events, "failure")).toMatchObject([
    { admission: "full", document_instance_id: "doc-b", candidateId: "candidate1" },
  ]);
  expect(pairs(events, "success")).toHaveLength(3);
  expect(f.files()).toEqual([]);
});

test("the Workspace sequential-calls setting serializes pairs across document operations", async () => {
  let active = 0,
    peak = 0;

  const flags = new Set<boolean>();

  await using f = await fixture(
    {
      extract: async (env) => {
        flags.add(env.sequential_calls);
        active++;
        peak = Math.max(peak, active);
        await Bun.sleep(5);
        active--;

        return [{ field_id: "total", status: "ok", answer: 12 }];
      },
    },
    { sequentialQueue: true },
  );

  await f.changeConfiguration({ sequential_calls: true });
  const { action_id } = await (await f.createAction(2)).json();

  const runs = await Promise.all(
    ["doc-a", "doc-b"].map(
      async (id) => collect(await f.saved({ action_id, revision: 2, document_instance_id: id })).done,
    ),
  );

  expect(pairs(runs.flat(), "success")).toHaveLength(4);
  expect(peak).toBe(1);
  expect([...flags]).toEqual([true]);
});
