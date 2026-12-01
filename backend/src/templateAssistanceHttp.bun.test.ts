import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import type { JsonValue, JsonObject } from "../../shared/json";
import { getModelPreparationSnapshot } from "./consumer/modelPreparationBudget";
import { REVIEW_REQUEST } from "./consumer/templateAssistance";
import { createLocalRetainedSourceObjects, type LocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import { createLocalSourceFileStore, type LocalSourceFileStore } from "./testing/localSourceFileStore";
import { createLocalSourceObjectManifest, INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import { retainedObjectKey, SourceObjectMissingError } from "./s3SourceObjectStore";
import { readObjectResponse } from "./testing/responseFixture";
import { createTemplateHttpFixture } from "./testing/templateHttpFixture";

const draft = {
  name: "Invoice",
  description: "",
  fields: [{ name: "Total", description: "Total due", data_type: "number" }],
};

const base = { editorId: "editor_1", revision: 1, requestId: 1, scopeGeneration: 1, templateId: "draft" };

const output = { explanation: "The Total field requests the total due.", observations: [], groups: [] };

const responder = (value: JsonValue) => () =>
  Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });

const respondWithOutput = responder(output);

async function fixture({
  configured = true,
  sequential = false,
  timeout,
  assistantModel,
  sourceFileStore,
  sourceObjects,
}: {
  configured?: boolean;
  sequential?: boolean;
  timeout?: number;
  assistantModel?: string;
  sourceFileStore?: (stateDirectory: string) => LocalSourceFileStore;
  sourceObjects?: LocalRetainedSourceObjects;
} = {}) {
  const shared = await createTemplateHttpFixture({
    gatewayResponse: respondWithOutput,
    additionalWorkspaceIds: ["workspace_b"],
    configured,
    timeout,
    sourceFileStore,
    sourceObjects,
    ...(assistantModel && {
      assistantModel: {
        model_name: assistantModel,
        supports_pdf_input: false,
        supports_structured_output: false,
      },
    }),
  });

  const { application, registry, workspace } = shared;
  const store = registry.acquire({ workspaceId: workspace.id, mode: "create" });

  if (!store) throw new Error("Could not acquire the test Workspace store");
  shared.cleanup.defer(store.release);

  if (sequential) {
    const configuration = (await store.store.getModelConfiguration())!;
    await store.store.putModelConfiguration({
      expectedRevision: configuration.revision,
      configuration: { ...configuration, sequential_calls: true },
      updatedAt: new Date().toISOString(),
    });
  }

  const headers = { cookie: "member", "x-workspace-id": workspace.id };

  const submit = (
    payload: JsonObject = {},
    opts: { headers?: Record<string, string>; size?: number; mime?: string; signal?: AbortSignal } = {},
  ) => {
    const body = new FormData();
    body.set(
      "payload",
      JSON.stringify({ draft, base, action: "explain", instructions: "Explain this draft", ...payload }),
    );

    if (opts.size !== undefined)
      body.set("document", new File([new Uint8Array(opts.size)], "sample.png", { type: opts.mime ?? "image/png" }));

    return application(
      new Request("http://localhost/v1/templates/assist", {
        method: "POST",
        body,
        signal: opts.signal,
        headers: { ...headers, ...opts.headers },
      }),
    );
  };

  const get = async (path: string, customHeaders = {}) =>
    application(
      new Request(`http://localhost/v1/templates/assist/evidence${path}`, {
        headers: { ...headers, ...customHeaders },
      }),
    );

  const seedJob = async (
    jobId = "job_a",
    answer: JsonValue = 12,
    retained = false,
    complete = true,
    targetStore = store.store,
    retainedObjectKey?: string,
  ) => {
    if (!await targetStore.getTemplate("template_a"))
      await targetStore.createTemplate({
        templateId: "template_a",
        name: "Historical",
        description: "",
        fields: [{ id: "total", name: "Total", description: "Historical total guidance", data_type: "number" }],
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    await targetStore.createQueuedExtractionJob({
      jobId,
      templateId: "template_a",
      templateVersion: 1,
      sourceFileKey: `workspaces/workspace_a/jobs/${jobId}/source.png`,
      sourceMimeType: "image/png",
      sourceName: `${jobId}.png`,
      sourceFilePageCount: null,
      sourceRetained: retained,
      retainedObjectKey,
      submittedAt: "2026-01-01T00:00:00.000Z",
    });

    if (complete) {
      await targetStore.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: "2026-01-01T00:01:00.000Z" });
      await targetStore.completeExtractionJob({
        jobId,
        attempt: 1,
        completedAt: "2026-01-01T00:02:00.000Z",
        modelName: "historical-model",
        route: "test",
        results: [
          {
            field_id: "total",
            status: "ok",
            answer,
            normalized_value: String(answer),
            confidence: null,
            evidence: null,
          },
        ],
      });
    }
  };

  const suggest = (payload: JsonObject = {}, customHeaders: Record<string, string> = {}) =>
    application(
      new Request("http://localhost/v1/templates/assist/suggestions", {
        method: "POST",
        body: JSON.stringify({ draft, ...payload }),
        headers: { ...headers, "content-type": "application/json", ...customHeaders },
      }),
    );

  return { ...shared, submit, suggest, get, store: store.store, seedJob };
}

test("text-only explanation accepts an invalid draft, echoes identity, reserves memory, and makes no product writes", async () => {
  const f = await fixture();
  let memory = 0;

  f.gateway.respondWith(() => {
    memory = getModelPreparationSnapshot().reservedBytes;

    return respondWithOutput();
  });

  const response = await f.submit({ draft: { ...draft, name: "", fields: [] } });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body.base).toEqual(base);
  expect(body.diagnostics.length).toBeGreaterThan(0);
  expect(body.groups).toEqual([]);
  expect(memory).toBeGreaterThan(0);
  expect(getModelPreparationSnapshot().reservedBytes).toBe(0);
  expect(await f.store.listTemplates()).toEqual([]);
  expect(await f.store.listExtractionJobs()).toEqual([]);
  expect(JSON.parse(f.gateway.requests[0].body).model).toBe("workspace-model");
});

test("an empty edit request asks the model to review the draft", async () => {
  const f = await fixture();
  const response = await f.submit({ action: "edit", instructions: "" });
  expect(response.status).toBe(200);
  const modelRequest = JSON.parse(f.gateway.requests[0].body);
  const message = JSON.parse(modelRequest.messages[1].content[0].text);
  expect(message).toMatchObject({ action: "edit", userRequest: REVIEW_REQUEST });
  expect(modelRequest.messages[0].content).toContain("For a question, answer it in the explanation");
});

test("authorization and configuration are checked before reading samples and errors are no-store", async () => {
  const f = await fixture({ configured: false });

  for (const [headers, status] of [
    [{}, 409],
    [{ cookie: "outsider" }, 403],
    [{ "x-workspace-id": "other" }, 403],
  ] as const) {
    const response = await f.submit({}, { headers, size: 4 });
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }

  expect(f.gateway.requests).toHaveLength(0);
  expect(f.files()).toEqual([]);
});

test.each([
  ["POST", "/v1/templates/assist"],
  ["POST", "/v1/templates/assist/suggestions"],
  ["GET", "/v1/templates/assist/evidence"],
  ["GET", "/v1/templates/assist/evidence/job_a"],
])("%s %s requires a Workspace member's browser session", async (method, path) => {
  const f = await fixture();
  await f.seedJob();

  for (const authorization of ["Bearer inbound", "Bearer invalid", "Basic ignored", ""]) {
    for (const cookie of [undefined, "member"]) {
      const headers = new Headers({ authorization, "x-workspace-id": "workspace_a" });

      if (cookie) headers.set("cookie", cookie);
      const init: RequestInit = { method, headers };

      // The session boundary must reject API-key calls before parsing or dispatching model work.
      if (method === "POST") init.body = "unparsed";
      const response = await f.application(new Request(`http://localhost${path}`, init));

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "session_required" } });
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  }

  for (const [headers, status] of [
    [{ "x-workspace-id": "workspace_a" }, 401],
    [{ cookie: "outsider", "x-workspace-id": "workspace_a" }, 403],
    [{ cookie: "member", "x-workspace-id": "foreign" }, 403],
    [{ cookie: "member" }, 403],
  ] as const) {
    const response = await f.application(new Request(`http://localhost${path}`, { method, headers }));
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }

  expect(f.gateway.requests).toHaveLength(0);
  expect(f.files()).toEqual([]);
  expect((await f.store.getExtractionJobSummary("job_a"))?.status).toBe("completed");
});

test("unsupported evidence and assistance request properties are rejected for frontend sessions", async () => {
  const f = await fixture();

  for (const payload of [
    { result: {} },
    { instructions: "x".repeat(4097) },
    { useRetainedSource: true },
    { draft: { name: "x".repeat(65537) } },
    { draft: { ...draft, fields: Array(101).fill(null) } },
    { base: { ...base, revision: -1 } },
  ])
    expect((await f.submit(payload)).status).toBe(400);
});

test("sample limits and strict malformed output leave no temporary files", async () => {
  const f = await fixture();
  f.gateway.respondWith(responder({ ...output, unsupported: true }));

  for (const opts of [
    { size: 101 },
    { size: 0 },
    { size: 4, mime: "text/plain" },
    { size: 4, mime: "application/pdf" },
  ]) {
    expect((await f.submit({}, opts)).status).toBe(400);
    expect(f.files()).toEqual([]);
  }

  expect(f.gateway.requests).toHaveLength(0);
  expect((await f.submit({}, { size: 4 })).status).toBe(422);
  expect(f.gateway.requests).toHaveLength(3);
  expect(f.files()).toEqual([]);
});

test("paginated picker is completed-only and returns historical fields after Template deletion", async () => {
  const f = await fixture();
  await f.seedJob("job_a");
  await f.seedJob("job_b");
  await f.seedJob("job_pending", null, false, false);
  f.store.updateTemplate({
    templateId: "template_a",
    fields: [{ id: "new", name: "New", description: "Current", data_type: "string" }],
    updatedAt: "2026-02-01T00:00:00.000Z",
  });
  await f.store.deleteTemplate({ templateId: "template_a", deletedAt: "2026-03-01T00:00:00.000Z" });
  const page = await (await f.get("?limit=1")).json();
  expect(page.jobs.map((job: { job_id: string }) => job.job_id)).toEqual(["job_b"]);
  const second = await (await f.get(`?limit=1&cursor=${page.next_cursor}`)).json();
  expect(second.jobs.map((job: { job_id: string }) => job.job_id)).toEqual(["job_a"]);
  expect(second.next_cursor).toBeNull();
  const detail = await (await f.get("/job_a")).json();
  expect(detail.template_version).toBe(1);
  expect(detail.fields[0]).toMatchObject({ id: "total", description: "Historical total guidance" });
  expect(detail.results[0].answer).toBe(12);
  expect(detail.source_available).toBe(false);
  expect(detail.source_limitation).toContain("not retained");
  expect((await f.get("/job_a", { "x-workspace-id": "other" })).status).toBe(403);
});

test("malformed evidence cursors return the Template assistance request error", async () => {
  const f = await fixture();
  const cursor = { createdAt: "2026-01-01T00:00:00.000Z", jobId: "job_a" };

  const invalidPayloads = [
    "{",
    "null",
    "[]",
    JSON.stringify({ ...cursor, extra: true }),
    JSON.stringify({ ...cursor, createdAt: 1 }),
    JSON.stringify({ ...cursor, createdAt: "invalid-date" }),
    JSON.stringify({ ...cursor, jobId: "invalid/id" }),
  ];

  for (const raw of ["x".repeat(513), ...invalidPayloads.map((body) => Buffer.from(body).toString("base64url"))]) {
    const response = await f.get(`?cursor=${raw}`);
    expect(response.status).toBe(400);
    expect((await readObjectResponse(response)).error).toMatchObject({
      code: "invalid_template_assistance",
      message: "Invalid evidence page cursor",
    });
  }
});

test("result-only evidence is labeled and historical, missing selected jobs and oversized results fail", async () => {
  const f = await fixture();
  await f.seedJob();
  const response = await f.submit({ jobId: "job_a" });
  expect(response.status).toBe(200);
  expect((await response.json()).evidence).toMatchObject({
    source: "no_binary_source_supplied",
    job: { template_version: 1 },
  });
  expect(JSON.parse(f.gateway.requests[0].body).messages[1].content[0].text).toContain(
    "Historical total guidance",
  );
  expect((await f.submit({ jobId: "missing" })).status).toBe(404);
  await f.seedJob("job_huge", "x".repeat(128 * 1024));
  expect((await f.submit({ jobId: "job_huge" })).status).toBe(413);
  expect(f.gateway.requests).toHaveLength(1);
});

test("chosen retained sources are explicit and unavailable sources never silently reduce evidence", async () => {
  const f = await fixture();
  await f.seedJob("job_a", 12, true);
  expect((await f.submit({ jobId: "job_a", useRetainedSource: true })).status).toBe(404);
  expect((await f.submit({ jobId: "job_a", useRetainedSource: true }, { size: 4 })).status).toBe(400);
  expect(f.gateway.requests).toHaveLength(0);
  const files = createLocalSourceFileStore({ stateDirectory: f.stateDirectory });
  await files.write({
    workspaceId: "workspace_a",
    jobId: "job_a",
    mimeType: "image/png",
    bytes: new Uint8Array([1, 2, 3, 4]),
  });
  expect((await f.get("/job_a")).status).toBe(200);
  const response = await f.submit({ jobId: "job_a", useRetainedSource: true });
  expect(response.status).toBe(200);
  expect((await response.json()).evidence.source).toBe("retained_source_of_selected_job");
  expect(await files.open!("workspaces/workspace_a/jobs/job_a/source.png")).not.toBeNull();
  expect(f.files()).toEqual([]);
});

test("a local store without an opener reports missing retained evidence", async () => {
  const f = await fixture({
    sourceFileStore: (stateDirectory) => {
      const { open: _open, ...store } = createLocalSourceFileStore({ stateDirectory });

      return store;
    },
  });

  await f.seedJob("job_a", 12, true);
  const response = await f.submit({ jobId: "job_a", useRetainedSource: true });
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: { code: "source_missing" } });
});

test("remote evidence releases its read slot after a failed open, a probe and an aborted read", async () => {
  await using database = await createTestControlDatabase();
  const manifest = createLocalSourceObjectManifest(database);
  const namespace = await manifest.namespace();
  const key = retainedObjectKey({ prefix: "", namespace, workspaceId: "workspace_a", jobId: "job_a", mimeType: "image/png" });
  let missing = true;
  let opens = 0;
  const reading = Promise.withResolvers<void>();
  let streams = 0;
  let cancellations = 0;

  const sourceObjects = createLocalRetainedSourceObjects({
    installation: {
      bucket: "documents",
      region: "us-east-1",
      prefix: "",
      forcePathStyle: false,
      accessKeyId: "test-access",
      secretAccessKey: "test-secret",
    },
    manifest,
    namespace,
    maxConcurrentReads: 1,
    createStore: () => ({
      put: async () => {},
      delete: async () => {},
      open: async () => {
        opens += 1;

        if (missing) throw new SourceObjectMissingError();

        return {
          size: 4,
          stream: () => {
            streams += 1;

            return new ReadableStream<Uint8Array>({
              pull() {
                reading.resolve();
              },
              cancel() {
                cancellations += 1;
              },
            });
          },
        };
      },
    }),
  });

  await database.seedWorkspaces("workspace_a");
  await manifest.prepare({
    objectKey: key,
    destinationId: INSTALLATION_DESTINATION_ID,
    workspaceId: "workspace_a",
    ownerKind: "job",
    ownerId: "job_a",
  });
  const f = await fixture({ sourceObjects });
  await f.seedJob("job_a", 12, true, true, f.store, key);
  await manifest.link({ objectKey: key, workspaceId: "workspace_a" });
  const input = { jobId: "job_a", useRetainedSource: true };
  expect((await f.submit(input)).status).toBe(404);
  expect(opens).toBe(1);
  missing = false;
  expect(await (await f.get("/job_a")).json()).toMatchObject({ source_available: true });
  expect(streams).toBe(0);

  const controller = new AbortController();
  const response = f.submit(input, { signal: controller.signal });
  await reading.promise;
  controller.abort();
  expect((await response).status).toBe(499);
  expect(cancellations).toBe(1);
  expect(await (await f.get("/job_a")).json()).toMatchObject({ source_available: true });
  expect(streams).toBe(1);
});

test("false model evidence references are rejected with bounded retries", async () => {
  const f = await fixture();

  f.gateway.respondWith(
    responder({ ...output, observations: [{ kind: "observation", text: "Seen", references: [{ scope: "sample" }] }] }),
  );

  expect((await f.submit()).status).toBe(422);
  expect(f.gateway.requests).toHaveLength(3);
});

test("gateway transport response bounds cancel the stream without exposing content", async () => {
  const f = await fixture();
  const cancelled = Promise.withResolvers<boolean>();

  f.gateway.respondWith(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            // Leave the stream open so cancellation is observable on the server.
            controller.enqueue(new Uint8Array(600 * 1024));
          },
          cancel() {
            cancelled.resolve(true);
          },
        }),
      ),
  );
  expect((await f.submit()).status).toBe(502);
  expect(await cancelled.promise).toBe(true);
});

test("cancellation and job deletion cancel pending work and cleanup the sample", async () => {
  const f = await fixture();
  await f.seedJob();
  let deletion: Promise<void> | undefined;
  f.gateway.respondWith(() => {
    deletion = f.operations.beginDocumentDeletion({ workspaceId: "workspace_a", jobId: "job_a" });

    return respondWithOutput();
  });
  expect((await f.submit({ jobId: "job_a" }, { size: 4 })).status).toBe(499);
  await deletion;
  f.operations.completeDocumentDeletion({ workspaceId: "workspace_a", jobId: "job_a" });
  expect(f.files()).toEqual([]);
});

test("text-only requests obey Workspace sequential calls and cancelled waiters release admission", async () => {
  const f = await fixture({ sequential: true });
  let resolveFirst!: () => void;
  let entered!: () => void;

  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const pending = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });

  f.gateway.respondWith(async () => {
    entered();
    await pending;

    return respondWithOutput();
  });

  const first = f.submit();
  await started;
  const controller = new AbortController();
  const second = f.submit({}, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(f.gateway.requests).toHaveLength(1);
  controller.abort();
  expect((await second).status).toBe(499);
  resolveFirst();
  expect((await first).status).toBe(200);
  expect(getModelPreparationSnapshot().reservedBytes).toBe(0);
});

test("uploaded samples work alone or alongside result evidence with distinct provenance and validated references", async () => {
  const f = await fixture();
  await f.seedJob();

  f.gateway.respondWith(
    responder({
      ...output,
      observations: [
        {
          kind: "hypothesis",
          text: "This supplied sample can help explain the current guidance.",
          references: [{ scope: "sample" }],
        },
      ],
    }),
  );

  const sampleOnly = await f.submit({}, { size: 4 });
  expect(sampleOnly.status).toBe(200);
  expect((await sampleOnly.json()).evidence).toMatchObject({
    job: null,
    source: "separate_uploaded_sample",
    sample_name: "sample.png",
  });
  f.gateway.respondWith(
    responder({
      ...output,
      observations: [
        {
          kind: "hypothesis",
          text: "Compare the output and separate sample; they are not established to share a source.",
          references: [{ scope: "sample" }, { scope: "result", fieldId: "total" }],
        },
      ],
    }),
  );
  const combined = await f.submit({ jobId: "job_a" }, { size: 4 });
  expect(combined.status).toBe(200);
  expect((await combined.json()).evidence).toMatchObject({
    job: { job_id: "job_a" },
    source: "separate_uploaded_sample",
    sample_name: "sample.png",
  });

  for (const request of f.gateway.requests) {
    const modelRequest = JSON.parse(request.body);
    expect(modelRequest.messages[1].content[1].type).toBe("image_url");
    expect(modelRequest.messages[1].content[1].image_url.url).toContain("data:image/png;base64,");
  }

  expect(f.files()).toEqual([]);
});

test("a job in another authorized Workspace cannot be used or enumerated by guessed ID", async () => {
  const f = await fixture();
  const other = f.registry.acquire({ workspaceId: "workspace_b", mode: "create" })!;

  try {
    await f.seedJob("private_b", 99, false, true, other.store);
  } finally {
    other.release();
  }

  expect((await f.get("/private_b", { "x-workspace-id": "workspace_b" })).status).toBe(200);
  expect((await f.get("/private_b")).status).toBe(404);
  expect((await (await f.get("")).json()).jobs).toEqual([]);
  expect((await f.submit({ jobId: "private_b" })).status).toBe(404);
  expect(f.gateway.requests).toHaveLength(0);
});

test("the configured whole-request deadline aborts model IO and releases sample and admission", async () => {
  // Give the loopback request time to arrive before the deadline.
  const f = await fixture({ timeout: 200 });
  const aborted = Promise.withResolvers<boolean>();

  f.gateway.respondWith(async (request) => {
    const cancel = () => aborted.resolve(true);

    if (request.signal.aborted) cancel();
    else request.signal.addEventListener("abort", cancel, { once: true });
    await aborted.promise;

    return new Response(null, { status: 499 });
  });
  const response = await f.submit({}, { size: 4 });
  expect(response.status).toBe(499);
  expect(await aborted.promise).toBe(true);
  expect(f.files()).toEqual([]);
  expect(getModelPreparationSnapshot().reservedBytes).toBe(0);
});

const suggestionOutput = {
  suggestions: [
    {
      label: "Is Total clear about currency?",
      request: "Is the currency guidance for Total ambiguous?",
      reason: "Review the short Total instructions for possible ambiguity",
    },
  ],
};

test("suggestions use one text-only call with the draft, its diagnostics and job evidence, and never write", async () => {
  const f = await fixture();
  await f.seedJob("job_a", 12, true);
  f.gateway.respondWith(responder(suggestionOutput));

  const response = await f.suggest({
    jobId: "job_a",
    sampleName: "march.pdf",
    draft: { ...draft, name: "" },
  });

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    source: "model",
    suggestions: [{ id: "model-0", ...suggestionOutput.suggestions[0] }],
  });
  expect(f.gateway.requests).toHaveLength(1);
  const sent = JSON.parse(f.gateway.requests[0].body);
  expect(sent.model).toBe("workspace-model");
  const context = JSON.parse(sent.messages[1].content);
  expect(context.action).toBeUndefined();
  expect(context.untrustedContext.deterministicDiagnostics.length).toBeGreaterThan(0);
  expect(context.untrustedContext.evidence.job.job_id).toBe("job_a");
  expect(context.untrustedContext.evidence.attachedSampleName).toBe("march.pdf");
  expect(JSON.stringify(sent.messages)).not.toContain("image_url");
  expect(getModelPreparationSnapshot().reservedBytes).toBe(0);
  expect(await f.store.listTemplates()).toHaveLength(1);
  expect(await f.store.listExtractionJobs()).toHaveLength(1);
});

test("one set of suggestion rules mixes possible issues with additions and uses the attached evidence", async () => {
  const f = await fixture();
  f.gateway.respondWith(responder({ suggestions: [] }));

  const currentDraft = {
    ...draft,
    description: "Capture invoice totals and currency",
    fields: [
      ...draft.fields,
      {
        name: "Lines",
        description: "Items across all pages",
        data_type: "array<object>",
        object_schema: {
          columns: [{ heading: "Quantity", description: "Number of units per row", data_type: "number" }],
        },
      },
    ],
  };

  const response = await f.suggest({ draft: currentDraft, sampleName: "unseen.pdf" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ source: "model", suggestions: [] });
  expect(f.gateway.requests).toHaveLength(1);
  const sent = JSON.parse(f.gateway.requests[0].body);
  const rules = sent.messages[0].content;
  expect(rules).toContain("contents have NOT been read");
  expect(rules).toContain("stored results are model output, not verified answers");
  expect(rules).toContain("empty suggestions array when context is insufficient");
  expect(rules).toContain("Mix two kinds of suggestion, problems first");
  expect(rules).toContain("If diagnostics are empty, do not imply the Template is invalid or cannot save");
  expect(rules).toContain("equivalent information already captured");
  expect(rules).toContain("name, supported type, and concrete extraction instructions");
  expect(rules).toContain("at most 50 fields, one table-shaped field, and 20 columns");
  expect(rules).toContain("status is not_found, invalid_type, unreadable or error, or whose confidence is below 0.6");
  expect(rules).not.toMatch(/Explain issues tab|Propose edits tab/);

  const context = JSON.parse(sent.messages[1].content);
  expect(context.untrustedContext.currentDraft).toEqual(currentDraft);
  expect(context.untrustedContext.deterministicDiagnostics).toEqual([]);
  expect(context.untrustedContext.evaluationEvidence).toBeUndefined();

  const withEvaluation = await f.suggest({ evaluation: evaluationEvidence() });
  expect(withEvaluation.status).toBe(200);
  const evaluated = JSON.parse(f.gateway.requests[1].body);
  expect(evaluated.messages[0].content).toContain("When evaluationEvidence is supplied, prioritise its failing fields");
  expect(JSON.parse(evaluated.messages[1].content).untrustedContext.evaluationEvidence.documents[0].failures[0]).toMatchObject({
    field_id: "total",
    expected: 12,
  });
});

test("suggestions reject malformed requests and unsupported output, and report a missing model configuration", async () => {
  const f = await fixture();
  f.gateway.respondWith(responder({ suggestions: [{ ...suggestionOutput.suggestions[0], reason: "" }] }));

  for (const payload of [
    { instructions: "x" },
    { action: "edit" },
    { draft: null },
    { jobId: "../x" },
    { sampleName: "x".repeat(256) },
    { evaluation: { ...evaluationEvidence(), extra: 1 } },
    { evaluation: evaluationEvidence(null, false) },
    { evaluation: evaluationEvidence(), jobId: "job_a" },
  ])
    expect((await f.suggest(payload)).status).toBe(400);
  expect(f.gateway.requests).toHaveLength(0);
  const invalidOutput = await f.suggest();
  expect(invalidOutput.status).toBe(422);
  expect((await invalidOutput.json()).error.code).toBe("template_suggestions_invalid");
  expect(f.gateway.requests).toHaveLength(2);
  const unconfigured = await fixture({ configured: false });
  const response = await unconfigured.suggest();
  expect(response.status).toBe(409);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect((await response.json()).error.code).toBe("workspace_model_not_configured");
  expect((await unconfigured.suggest({}, { cookie: "outsider" })).status).toBe(403);
});

test("assistance and suggestions call the Workspace's Template assistant model with its capabilities", async () => {
  const f = await fixture({ assistantModel: "assistant-model" });
  expect((await f.submit()).status).toBe(200);
  const assisted = JSON.parse(f.gateway.requests[0].body);
  expect(assisted.model).toBe("assistant-model");
  expect(assisted).not.toHaveProperty("response_format");
  f.gateway.respondWith(responder(suggestionOutput));
  expect((await f.suggest()).status).toBe(200);
  expect(JSON.parse(f.gateway.requests[1].body).model).toBe("assistant-model");
});

const evaluationEvidence = (sampleDocument: string | null = null, verified = true) => ({
  candidate: {
    label: "Candidate 1: Invoice",
    model: "candidate-model",
    template_name: "Invoice",
    template_id: null,
    template_version: null,
    modified: true,
  },
  accuracy: { matched: 0, total: 1 },
  documents: [
    {
      name: "invoice.pdf",
      accuracy: { matched: 0, total: 1 },
      failures: [
        {
          field_id: "total",
          field_name: "Total",
          data_type: "number",
          verdict: "Mismatch",
          expected_verified: verified,
          extracted_status: "ok",
          extracted: 10,
          expected: 12,
          expected_absent: false,
          cells: null,
        },
      ],
    },
  ],
  omitted: { documents: 0, failures: 0 },
  sample_document: sampleDocument,
});

test("evaluation evidence needs no job or file, reaches the model as ground truth, and is validated strictly", async () => {
  const f = await fixture();
  await f.seedJob();

  f.gateway.respondWith(
    responder({
      ...output,
      observations: [
        {
          kind: "observation",
          text: "Total missed the verified answer.",
          references: [{ scope: "evaluation", fieldId: "total" }],
        },
      ],
    }),
  );

  const response = await f.submit({ evaluation: evaluationEvidence() });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.evidence).toMatchObject({
    job: null,
    source: "no_binary_source_supplied",
    evaluation: { candidate: "Candidate 1: Invoice", documents: 1, failures: 1 },
  });
  expect(body.evidence.limitation).toContain("verified expected answers are ground truth");

  const modelRequest = JSON.parse(f.gateway.requests[0].body);
  expect(modelRequest.messages[0].content).toContain("treat each verified Expected answer as ground truth");
  expect(modelRequest.messages[0].content).toContain("stored Extraction results remain model output");
  const context = JSON.parse(modelRequest.messages[1].content[0].text).untrustedContext;
  expect(context.evaluationEvidence.documents[0].failures[0]).toMatchObject({ field_id: "total", expected: 12 });
  expect(modelRequest.messages[1].content).toHaveLength(1);

  for (const payload of [
    { evaluation: evaluationEvidence(null, false) },
    { evaluation: { ...evaluationEvidence(), extra: 1 } },
    { evaluation: evaluationEvidence(), jobId: "job_a" },
    { evaluation: evaluationEvidence(), useRetainedSource: true },
    { evaluation: evaluationEvidence("invoice.pdf") },
  ]) {
    const rejected = await f.submit(payload);
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error.code).toBe("invalid_template_assistance");
  }

  expect(f.gateway.requests).toHaveLength(1);
});

test("an evaluation document's original is labelled as the source of the failing results", async () => {
  const f = await fixture();

  f.gateway.respondWith(
    responder({
      ...output,
      observations: [{ kind: "hypothesis", text: "The original shows VAT.", references: [{ scope: "sample" }] }],
    }),
  );

  const response = await f.submit({ evaluation: evaluationEvidence("invoice.pdf") }, { size: 4 });
  expect(response.status).toBe(200);
  expect((await response.json()).evidence).toMatchObject({
    source: "original_of_evaluation_document",
    sample_name: "invoice.pdf",
  });
  const modelRequest = JSON.parse(f.gateway.requests[0].body);
  expect(modelRequest.messages[1].content[1].type).toBe("image_url");

  // A file without sample_document is an unrelated uploaded sample.
  const unrelated = await f.submit({ evaluation: evaluationEvidence() }, { size: 4 });
  expect((await unrelated.json()).evidence.source).toBe("separate_uploaded_sample");
  expect(f.files()).toEqual([]);
});
