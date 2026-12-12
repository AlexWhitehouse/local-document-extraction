import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import type { JsonObject } from "../../shared/json";
import { workspaceControlFixture, workspaceFixture } from "./testing/workspaceControlFixture";
import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalEvaluations } from "./localEvaluations";
import { createPostgresEvaluationActions } from "./postgresEvaluationActions";
import { createLocalExtractionQueue } from "./localExtractionQueue";
import { createLocalRuntimeBackgroundWork } from "./localRuntimeShutdown";

import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";

import { parseExtractionContent, RetryableError } from "./consumer/modelGateway";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const fields = [{ id: "total", name: "Total", description: "Invoice total", data_type: "number" as const }];

const deferred = () => {
  let resolve!: () => void;

  const promise = new Promise<void>((r) => {
    resolve = r;
  });

  return { promise, resolve };
};

async function until(predicate: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await Bun.sleep(2);
  }

  throw new Error("Timed out");
}

async function fixture(options: Partial<Parameters<typeof createLocalEvaluations>[0]> = {}) {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "evaluation-test-"), ["workspace"]);
  const productStoreRegistry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const lease = productStoreRegistry.acquire({ workspaceId: "workspace" })!;

  const configuration = {
    model_name: "model",
    gateway_url: "http://localhost:1234",
    sequential_calls: false,
    supports_pdf_input: false,
    supports_structured_output: false,
    credential_ciphertext: createWorkspaceCredentialVault().encrypt("workspace", "private-credential"),
  };

  await lease.store.postgresModelConfiguration.put({ configuration, expectedRevision: null, updatedAt: new Date().toISOString() });
  let active = true;
  const queue = options.queue || createLocalExtractionQueue({ maxConcurrent: 2 });

  const service = createLocalEvaluations({
    actions: createPostgresEvaluationActions(testProductDatabase(stateDirectory)),
    stateDirectory,
    productStoreRegistry,
    queue,
    maxSourceFileBytes: 10000,
    auth: {
      getSession: async () => ({ id: "user", email: "user@example.test", name: "User", isActive: async () => active }),
      handler: async () => new Response(),
    },
    workspaceControl: workspaceControlFixture({
      getAcceptedWorkspaceContext: async ({ workspaceId }) =>
        workspaceId === "workspace" ? workspaceFixture({ id: "workspace" }) : null,
    }),
    extract: async () => [{ field_id: "total", status: "ok", answer: 12 }],
    retryDelayMs: 0,
    ...options,
  });

  cleanups.push(async () => {
    service.close();
    await queue.close();
    lease.release();
    await productStoreRegistry.closeAll();
    rmSync(stateDirectory, { force: true, recursive: true });
  });

  const submit = (overrides: JsonObject = {}, extraHeaders = {}, signal?: AbortSignal) => {
    const body = {
      id: crypto.randomUUID(),
      evaluationId: "evaluation",
      revision: 1,
      mode: "models",
      candidates: [0, 1].map((index) => ({
        id: "candidate" + index,
        revision: 0,
        model: "model",
        pdf: false,
        structured: false,
        fields,
      })),
      ...overrides,
    };

    const form = new FormData();
    form.append("document", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "sample.png");
    form.append("evaluation", JSON.stringify(body));

    return service.handle(
      new Request("http://localhost/v1/evaluations/run", {
        method: "POST",
        body: form,
        headers: { "x-workspace-id": "workspace", "x-evaluation-submission": body.id, ...extraHeaders },
        signal,
      }),
    );
  };

  return {
    service,
    submit,
    lease,
    queue,
    configuration,
    stateDirectory,
    revoke: () => {
      active = false;
    },
    files: () => readdirSync(join(stateDirectory, "scratch", "active", "evaluations")),
  };
}

const events = async (response: Response) =>
  (await response.text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test("a fenced extraction response completes an Evaluation without retries", async () => {
  let calls = 0;

  const f = await fixture({
    extract: async () => {
      calls++;

      return parseExtractionContent('```json\n{"results":[{"field_id":"total","status":"ok","answer":12}]}\n```');
    },
  });

  const updates = await events(
    await f.submit({
      candidates: [{ id: "c", revision: 0, model: "model", pdf: false, structured: false, fields }],
    }),
  );

  expect(calls).toBe(1);
  expect(updates.find((event) => event.type === "success")).toMatchObject({
    attempt: 1,
    result: { raw: [{ field_id: "total", status: "ok", answer: 12 }] },
  });
  expect(updates.some((event) => event.type === "failure" || event.type === "retrying")).toBe(false);
  expect(f.files()).toEqual([]);
});

test.each(["{broken}", "{}", '{"results":[null]}'])(
  "malformed extraction response %s reports a parsing failure after the retry limit",
  async (content) => {
    let calls = 0;

    const f = await fixture({
      extract: async () => {
        calls++;

        return parseExtractionContent(`\`\`\`json\n${content}\n\`\`\``);
      },
    });

    const updates = await events(
      await f.submit({
        candidates: [{ id: "c", revision: 0, model: "model", pdf: false, structured: false, fields }],
      }),
    );

    expect(calls).toBe(3);
    expect(updates.find((event) => event.type === "failure")).toMatchObject({
      attempt: 3,
      message: "The model response could not be parsed as valid extraction JSON. Try again or choose another model.",
    });
    expect(updates.some((event) => event.type === "success")).toBe(false);
    expect(f.files()).toEqual([]);
  },
);

test("unexpected extraction errors keep a generic Evaluation failure message", async () => {
  const f = await fixture({
    extract: async () => {
      throw new Error("private-upstream-response");
    },
  });

  const updates = await events(
    await f.submit({
      candidates: [{ id: "c", revision: 0, model: "model", pdf: false, structured: false, fields }],
    }),
  );

  expect(updates.find((event) => event.type === "failure")).toMatchObject({
    attempt: 1,
    message: "Extraction failed. Check the model and try again.",
  });
  expect(JSON.stringify(updates)).not.toContain("private-upstream-response");
});

test("eight candidates share one Source and scheduler with Documents without persisted jobs", async () => {
  let calls = 0,
    peak = 0,
    active = 0;

  const gate = deferred();

  const f = await fixture({
    extract: async (_env, _fields, source) => {
      calls++;
      active++;
      peak = Math.max(peak, active);
      expect(source instanceof Blob).toBe(true);
      await gate.promise;
      active--;

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  let documents = 0;
  f.queue.subscribe(async () => {
    documents++;
  });

  const response = await f.submit({
    candidates: Array.from({ length: 8 }, (_, index) => ({
      id: "c" + index,
      revision: 0,
      model: "model",
      pdf: false,
      structured: false,
      fields,
    })),
  });

  const result = events(response);
  await until(() => calls === 2);
  expect(f.files()).toHaveLength(1);
  await f.queue.schedule({
    job_id: "document",
    workspace_id: "other",
    template_id: "template",
    template_version: 1,
    enqueued_at: new Date().toISOString(),
  });
  gate.resolve();
  const updates = await result;
  await f.queue.waitForIdle();
  expect(updates.filter((e) => e.type === "success")).toHaveLength(8);
  expect(updates.at(-2)).toMatchObject({ type: "cleanup", status: "complete" });
  expect(calls).toBe(8);
  expect(peak).toBe(2);
  expect(documents).toBe(1);
  expect(f.files()).toEqual([]);
  expect(await f.lease.store.listExtractionJobs({ limit: 10 })).toEqual([]);
});

test("session-only setup hides secrets and rejects keys, foreign origins and Workspaces", async () => {
  const f = await fixture();

  const setup = await f.service.handle(
    new Request("http://localhost/v1/evaluations/setup", { headers: { "x-workspace-id": "workspace" } }),
  );

  expect(await setup.json()).toEqual({
    configured: true,
    model: "model",
    revision: 1,
    pdf: false,
    structured: false,
    sequential: false,
    staging: { document_concurrency: 2 },
  });

  for (const headers of [
    { authorization: "Bearer key", cookie: "session=present" },
    { origin: "http://evil.test" },
    { "x-workspace-id": "foreign" },
  ])
    expect((await f.submit({}, headers)).status).toBe(403);
});

test("queue overflow rejects individual candidates and retry readmission settles without durable deferrals", async () => {
  const queue = createLocalExtractionQueue({ maxConcurrent: 1, maxBuffered: 1 });
  queue.setMaxConcurrent(0);
  const schedule = queue.scheduleTransient;
  let rejected = false;

  // Candidates take their processing lease before the queue, so wait for the overflow itself.
  queue.scheduleTransient = (task) => {
    const admission = schedule(task);

    if (admission === "full") rejected = true;

    return admission;
  };

  const f = await fixture({ queue });
  const response = await f.submit();
  const result = events(response);
  await until(() => queue.snapshot().pending === 1 && rejected);
  expect(queue.snapshot()).toMatchObject({ durableDeferrals: 0 });
  queue.setMaxConcurrent(1);
  const updates = await result;
  expect(updates.some((e) => e.admission === "full")).toBe(true);
  expect(updates.filter((e) => e.type === "success")).toHaveLength(1);
  expect(f.files()).toEqual([]);
});

test("configuration snapshots survive retry; changed revision blocks future submissions", async () => {
  const gate = deferred();
  const seen: string[] = [];

  const f = await fixture({
    extract: async (env) => {
      seen.push(env.model_name);

      if (seen.length === 1) {
        await gate.promise;
        throw new RetryableError("transient");
      }

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const response = await f.submit({
    candidates: [{ id: "c", revision: 0, model: "captured-model", pdf: false, structured: false, fields }],
  });

  const result = events(response);
  await until(() => seen.length === 1);
  await f.lease.store.postgresModelConfiguration.put({
    configuration: { ...f.configuration, model_name: "replacement" },
    expectedRevision: 1,
    updatedAt: new Date().toISOString(),
  });
  gate.resolve();
  const updates = await result;
  expect(seen).toEqual(["captured-model", "captured-model"]);
  expect(updates.find((e) => e.type === "success").attempt).toBe(2);
  expect((await f.submit()).status).toBe(409);
  expect(f.files()).toEqual([]);
});

test("success reports the successful attempt's model call cost without persisting receipts", async () => {
  let attempts = 0;

  const receipt = (cost: number | null) => ({
    cost,
    currency: cost === null ? null : ("USD" as const),
    cost_source: cost === null ? null : ("usage.cost" as const),
    request_id: null,
    input_tokens: 10,
    output_tokens: 2,
    cached_input_tokens: null,
  });

  const f = await fixture({
    extract: async (env) => {
      const observer = env.modelCallObserver!;
      attempts++;

      if (attempts === 1) {
        await observer.finished(await observer.started(), receipt(0.5));
        throw new RetryableError("transient");
      }

      await observer.finished(await observer.started(), receipt(0.002));
      await observer.finished(await observer.started(), receipt(0.001));

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const updates = await events(
    await f.submit({ candidates: [{ id: "c", revision: 0, model: "model", pdf: false, structured: false, fields }] }),
  );

  const cost = updates.find((e) => e.type === "success").result.cost;
  expect(cost.amount).toBeCloseTo(0.003);
  expect(cost).toMatchObject({ complete: true, reported_calls: 2, unreported_calls: 0 });

  const unreported = await fixture({
    extract: async (env) => {
      const observer = env.modelCallObserver!;
      await observer.finished(await observer.started(), receipt(null));

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const [single] = (await events(await unreported.submit())).filter((e) => e.type === "success");
  expect(single.result.cost).toEqual({ amount: null, complete: false, reported_calls: 0, unreported_calls: 1 });
});

test("revoked queued work never reaches the gateway or sends results", async () => {
  let calls = 0;
  const queue = createLocalExtractionQueue();
  queue.setMaxConcurrent(0);

  const f = await fixture({
    queue,
    extract: async () => {
      calls++;

      return [];
    },
  });

  const response = await f.submit();
  const result = events(response);
  await until(() => queue.snapshot().pending > 0);
  f.revoke();
  queue.setMaxConcurrent(2);
  const updates = await result;
  expect(calls).toBe(0);
  expect(updates.some((e) => e.type === "success")).toBe(false);
  await until(() => f.files().length === 0);
});

test("failed deletion preserves success and recovery removes only orphan uploads", async () => {
  let allowRemoval = false;

  const f = await fixture({
    remove: async (path) => {
      if (!allowRemoval) throw new Error("busy");
      await rm(path, { force: true });
    },
  });

  const updates = await events(await f.submit());
  expect(updates.filter((e) => e.type === "success")).toHaveLength(2);
  expect(updates.find((e) => e.type === "cleanup").status).toBe("pending");
  expect(f.files()).toHaveLength(1);
  writeFileSync(join(f.stateDirectory, "scratch", "active", "evaluations", "keep.txt"), "other");
  allowRemoval = true;
  await f.service.sweep();
  expect(f.files()).toEqual(["keep.txt"]);
});

test("duplicate submission is rejected before a second upload and does not release the original reservation", async () => {
  const gate = deferred();
  let calls = 0;

  const f = await fixture({
    extract: async () => {
      calls++;
      await gate.promise;

      return [];
    },
  });

  const first = await f.submit({ id: "same" });
  const result = events(first);
  expect((await f.submit({ id: "same" })).status).toBe(409);
  expect((await f.submit({ id: "same" })).status).toBe(409);
  expect(f.files()).toHaveLength(1);
  gate.resolve();
  await result;
  expect(calls).toBe(2);
});

test("an expired Evaluation reservation can be replaced and the old owner cannot release it", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "evaluation-reservations-"), ["workspace"]);
  const database = testProductDatabase(stateDirectory);
  const first = createPostgresEvaluationActions(database);
  const second = createPostgresEvaluationActions(database);
  const scope = { workspaceId: "workspace", sessionId: "session" };
  const original = await first.reserve(scope, "submission", "submit", 30_000);

  if (!original) throw new Error("Could not reserve the original submission");
  expect(await second.reserve(scope, "submission", "submit", 30_000)).toBeNull();
  await database.admin.run("UPDATE evaluation_run_reservations SET expires_at = clock_timestamp()");
  const replacement = await second.reserve(scope, "submission", "submit", 30_000);

  if (!replacement) throw new Error("Could not replace the expired reservation");
  expect(await original.extend()).toBe(false);
  await original.release();
  expect(await first.reserve(scope, "submission", "submit", 30_000)).toBeNull();
  await replacement.release();
  expect(await first.reserve(scope, "submission", "submit", 30_000)).not.toBeNull();
});

test("real Bun streamed fetch disconnect discards queued candidates and cleans after active work", async () => {
  const gate = deferred();
  let calls = 0;
  const backgroundWork = createLocalRuntimeBackgroundWork();
  const queue = createLocalExtractionQueue({ maxConcurrent: 1, trackTransientWork: backgroundWork.track });

  const f = await fixture({
    queue,
    extract: async () => {
      calls++;
      await gate.promise;

      return [];
    },
  });

  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => f.service.handle(request) });

  try {
    const controller = new AbortController();
    const form = new FormData();
    form.append("document", new Blob(["image"], { type: "image/png" }), "sample.png");
    form.append(
      "evaluation",
      JSON.stringify({
        id: "stream",
        evaluationId: "evaluation",
        revision: 1,
        mode: "models",
        candidates: [0, 1].map((i) => ({
          id: "c" + i,
          revision: 0,
          model: "model",
          pdf: false,
          structured: false,
          fields,
        })),
      }),
    );

    const response = await fetch(new URL("/v1/evaluations/run", server.url), {
      method: "POST",
      body: form,
      signal: controller.signal,
      headers: { "x-workspace-id": "workspace", "x-evaluation-submission": "stream" },
    });

    await response.body!.getReader().read();
    await until(() => calls === 1);
    controller.abort();
    await until(() => queue.snapshot().pending === 0);
    expect(backgroundWork.activeCount()).toBe(1);
    gate.resolve();
    await queue.waitForIdle();
    expect(backgroundWork.activeCount()).toBe(0);
    await until(() => f.files().length === 0);
    expect(calls).toBe(1);
  } finally {
    gate.resolve();
    await server.stop(true);
  }
});

test("retry readmission failure is terminal and does not leak the shared Source", async () => {
  const queue = createLocalExtractionQueue({ maxConcurrent: 1, maxBuffered: 1 });
  const gate = deferred();
  let calls = 0;

  const f = await fixture({
    queue,
    extract: async () => {
      calls++;
      await gate.promise;
      throw new RetryableError("temporary");
    },
  });

  const response = await f.submit({
    candidates: [{ id: "first", revision: 0, model: "model", pdf: false, structured: false, fields }],
  });

  const result = events(response);
  await until(() => calls === 1);
  queue.subscribe(() => {});
  await queue.schedule({
    job_id: "waiting",
    workspace_id: "workspace",
    template_id: "t",
    template_version: 1,
    enqueued_at: new Date().toISOString(),
  });
  gate.resolve();
  const updates = await result;
  expect(updates.some((e) => e.admission === "full" && e.attempt === 2)).toBe(true);
  expect(calls).toBe(1);
  expect(f.files()).toEqual([]);
  expect(queue.snapshot().durableDeferrals).toBe(0);
});

test("historical reads preserve field versions and expose current descriptive metadata", async () => {
  const f = await fixture();
  await f.lease.store.createTemplate({
    templateId: "invoice",
    name: "Old name",
    description: "Old description",
    fields,
    createdAt: new Date().toISOString(),
  });
  await f.lease.store.updateTemplate({
    templateId: "invoice",
    name: "Current name",
    description: "Current description",
    fields: [{ ...fields[0], description: "New extraction guidance" }],
    updatedAt: new Date().toISOString(),
  });

  const response = await f.service.handle(
    new Request("http://localhost/v1/evaluations/templates/invoice?version=1", {
      headers: { "x-workspace-id": "workspace" },
    }),
  );

  expect(await response.json()).toMatchObject({
    name: "Current name",
    description: "Current description",
    current_version: 2,
    fields: [{ description: "Invoice total" }],
  });

  const missing = await f.service.handle(
    new Request("http://localhost/v1/evaluations/templates/invoice?version=9", {
      headers: { "x-workspace-id": "workspace" },
    }),
  );

  expect(missing.status).toBe(404);
});

test("candidate inputs cannot change the controlled comparison or send arbitrary gateway destinations", async () => {
  let calls = 0;

  const f = await fixture({
    extract: async (env) => {
      calls++;
      expect(env.gateway_url).toBe("http://localhost:1234");
      expect(env.credential).toBe("private-credential");

      return [];
    },
  });

  const a = { id: "a", revision: 0, model: "model", pdf: false, structured: false, fields };
  expect((await f.submit({ mode: "templates", candidates: [a, { ...a, id: "b", model: "different" }] })).status).toBe(
    400,
  );
  expect(
    (await f.submit({ mode: "models", candidates: [a, { ...a, id: "b", fields: [{ ...fields[0], name: "Other" }] }] }))
      .status,
  ).toBe(400);

  const updates = await events(
    await f.submit({ gateway_url: "http://evil.test", credential: "client-secret", candidates: [a] }),
  );

  expect(updates.some((e) => e.type === "success")).toBe(true);
  expect(calls).toBe(1);
  expect(f.files()).toEqual([]);
});

test("a queued Evaluation keeps its local original until all candidates finish", async () => {
  const queue = createLocalExtractionQueue({ maxConcurrent: 1 });
  queue.setMaxConcurrent(0);

  const f = await fixture({
    queue,
    extract: async (_configuration, _fields, source) => {
      const bytes = source instanceof Blob ? await source.arrayBuffer() : source;
      expect(new Uint8Array(bytes)).toEqual(new Uint8Array([1, 2, 3]));

      return [{ field_id: "total", status: "ok", answer: 12 }];
    },
  });

  const response = await f.submit();

  expect(response.status).toBe(200);
  expect(f.files()).toHaveLength(1);
  await f.service.sweep();
  expect(f.files()).toHaveLength(1);
  queue.setMaxConcurrent(1);
  const updates = await events(response);

  expect(updates.filter((event) => event.type === "success")).toHaveLength(2);
  expect(f.files()).toHaveLength(0);
});
