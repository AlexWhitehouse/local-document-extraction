import { testProductDatabase, testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalExtractionRunner } from "./testing/productRuntimeFixture";
import { createLocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { createPdfPageOperations, renderPdfPages } from "./lib/pdfPageOperations";
import { PdfSourceFileCapacityError } from "./lib/pdfProcessPool";
import { createPdfSourceFilePageCounter } from "./lib/sourceFilePageCount";
import { expect, spyOn } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { chmod, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PDFDocument } from "pdf-lib";

import { startGoProcessor } from "./goProcessor";
import { GO_BRIDGE } from "./goBridgeContract";
import bridgeMessages from "../../backend-go/internal/pipeline/testdata/bridge_messages.json";
import { createGoProcessingSession } from "./goProcessingSession";
import { lockWorkspaceTemplateWrites } from "./workspaceTemplates";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import type { LocalSourceFileStore } from "./sourceFileStore";
import { testObjectStorage } from "./testing/installationObjectStorage";
import { SourceObjectUnavailableError } from "./s3SourceObjectStore";
import { readLocalConfiguration } from "./localConfiguration";

import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";
import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";

import { createLocalRuntimeBackgroundWork, createLocalRuntimeShutdown } from "./localRuntimeShutdown";
import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import { parseJson, isJsonObject, isNumber, isJsonArray, isString } from "../../shared/json";

const processorConfiguration = readLocalConfiguration({
  environment: { GO_PROCESSOR_BINARY: process.env.GO_PROCESSOR_TEST_BINARY },
}).goProcessor;

const goTest = test;

const markupResultBytes = GO_BRIDGE.limits.resultBytes - bridgeMessages.nearLimit.resultSlackBytes;

async function fixture(
  mode: "success" | "retry" | "reject" | "no_match" | "bad_split" | "crash" | "empty_assessment" | "large_response" | "markup_response" | "invalid_result",
  rendered = false,
  brokenObservers = false,
  { createSourceFiles = (stateDirectory) => createTestSourceStorage(stateDirectory).files, ...bridgeOptions }:
    Pick<Parameters<typeof startGoProcessor>[1], "trackCallback" | "now"> & {
      createSourceFiles?: (stateDirectory: string) => LocalSourceFileStore;
    } = {},
) {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "go-processor-test-"), ["workspace_go"]);
  const workspaceId = "workspace_go";
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const sourceFiles = createSourceFiles(stateDirectory);
  const scheduled: LocalQueuedExtractionJob[] = [];
  let calls = 0;
  let original = new Uint8Array();
  const attachments: string[][] = [];
  let markupBytes = 0;
  let markupAnswer = "";

  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    calls++;

    if (mode === "crash" && calls === 1) {
      return new Promise<Response>((resolve) => {
        const timer = setTimeout(() => resolve(new Response(null, { status: 503 })), 10000);
        request.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(new Response(null, { status: 499 })); }, { once: true });
      });
    }

    const body = parseJson(await request.text());
    const messages = isJsonObject(body) && isJsonArray(body.messages) ? body.messages : [];
    const user = messages.find((message) => isJsonObject(message) && message.role === "user");
    const parts = isJsonObject(user) && isJsonArray(user.content) ? user.content : [];
    const sources: string[] = [];

    for (const part of parts) {
      if (!isJsonObject(part)) continue;

      if (isJsonObject(part.image_url) && isString(part.image_url.url)) sources.push(part.image_url.url);

      if (isJsonObject(part.file)) {
        expect(part.file.format).toBe("application/pdf");

        if (isString(part.file.file_data)) sources.push(part.file.file_data);
      }
    }

    attachments.push(sources);
    const format = isJsonObject(body) && isJsonObject(body.response_format) && isJsonObject(body.response_format.json_schema) ? body.response_format.json_schema.name : null;

    if (mode === "retry" && calls === 1) return new Response(null, { status: 429, headers: { "retry-after": "1" } });

    if (mode === "reject") return new Response(null, { status: 403 });

    if (mode === "empty_assessment" && calls === 1) return Response.json({ choices: [] });

    const result = format === "document_classification"
      ? { status: mode === "no_match" ? "no_match" : "selected", template_id: mode === "no_match" ? null : "tpl_test", reason: "Fixture evidence", evidence: ["Reference on page"] }
      : format === "document_split"
        ? { status: "resolved", groups: mode === "bad_split" ? [[1], [1]] : [[1], [2]], exclusions: [], reason: "Two documents", evidence: ["Distinct references"] }
        : { results: [{ field_id: "reference", status: "ok", answer: mode === "large_response" ? "R".repeat(64 * 1024) : "TEST", confidence: 1, evidence: "Reference" }] };

    const reply = (content: string) => JSON.stringify({
      id: `request-${calls}`, usage: { cost: 0.01, prompt_tokens: 10, completion_tokens: 5 },
      choices: [{ message: { content } }],
    });

    if (mode === "markup_response") {
      // The extracted answer itself brings the provider body to just under the result limit.
      const content = (answer: string) => JSON.stringify({ results: [{ field_id: "reference", status: "ok", answer, confidence: 1, evidence: "Reference" }] });
      const { fill } = bridgeMessages.nearLimit;
      const size = markupResultBytes - Buffer.byteLength(reply(content("")));
      markupAnswer = fill.repeat(Math.ceil(size / fill.length)).slice(0, size);
      const body = reply(content(markupAnswer));
      markupBytes = Buffer.byteLength(body);

      return new Response(body, { headers: { "content-type": "application/json" } });
    }

    return new Response(reply(mode === "invalid_result" ? "invalid JSON" : JSON.stringify(result)), { headers: { "content-type": "application/json" } });
  } });

  await store.putModelConfiguration({ expectedRevision: null, updatedAt: new Date().toISOString(), configuration: {
    gateway_url: `http://127.0.0.1:${gateway.port}/v1`, model_name: "test/qwen3.5", credential_ciphertext: createWorkspaceCredentialVault().encrypt(workspaceId, "test-only"),
    sequential_calls: false, supports_pdf_input: !rendered, supports_structured_output: true,
  } });
  await store.createTemplate({ templateId: "tpl_test", name: "Test", description: "Fixture", tags: ["fixture"], fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }], createdAt: new Date().toISOString() });

  const observe = () => {
    if (brokenObservers) throw new Error("Simulated observer failure");
  };

  const processor = await startGoProcessor(processorConfiguration, { stateDirectory, sourceFiles, timeoutMs: 5000, retryDelayMs: 1, schedule: (job) => { scheduled.push(job); }, notify: observe, outcome: observe, ...bridgeOptions });
  const runner = createLocalExtractionRunner({ stateDirectory, execute: processor.run, staleProcessingAfterMs: 0, now: bridgeOptions.now, scheduleJob: (job) => { scheduled.push(job); } });

  return {
    store, sourceFiles, scheduled, runner, stateDirectory, workspaceId, processor, attachments, original: () => original, calls: () => calls, markupBytes: () => markupBytes, markupAnswer: () => markupAnswer,
    submit: async (packet: boolean, automatic: boolean, run = true) => {
      const document = await PDFDocument.create();
      document.addPage([100, 100]).drawText("FIRST", { x: 5, y: 50, size: 12 });
      document.addPage([100, 100]).drawText("SECOND", { x: 5, y: 50, size: 12 });
      original = Uint8Array.from(await document.save());
      const sourceFileKey = await sourceFiles.write({ workspaceId, jobId: "document_test", mimeType: "application/pdf", bytes: original });
      const base = { templateId: automatic ? null : "tpl_test", templateVersion: automatic ? null : 1, templateTags: ["fixture"], sourceFileKey, sourceMimeType: "application/pdf", sourceName: "fixture.pdf", sourceFilePageCount: 2, submittedAt: new Date().toISOString() };

      if (packet) await store.createDocumentPacket({ ...base, packetId: "document_test", templateTags: ["fixture"], selectedPages: [1, 2], processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false } });
      else await store.createQueuedExtractionJob({ ...base, jobId: "document_test" });
      const queued: LocalQueuedExtractionJob = { job_id: "document_test", workspace_id: workspaceId, template_id: base.templateId, template_version: base.templateVersion, enqueued_at: base.submittedAt };

      if (packet) queued.kind = "packet";

      if (run) await runner.run(queued);

      return queued;
    },
    close: async () => { await processor.close(); await gateway.stop(true); store.close(); await rm(stateDirectory, { recursive: true, force: true }); },
  };
}

goTest("automatic Template binding waits for the bulk retry Template lock before locking its Document", async () => {
  const f = await fixture("success");
  const database = testProductDatabase(f.stateDirectory);
  const token = crypto.randomUUID();
  let completed: Promise<unknown> | undefined;

  try {
    const queued = await f.submit(false, true, false);
    await database.admin.run(`UPDATE jobs SET claim_token = $1, lease_expires_at = clock_timestamp() + interval '30 seconds'
      WHERE id = $2`, token, queued.job_id);

    const session = createGoProcessingSession({
      job: { ...queued, claim_token: token }, store: f.store, signal: AbortSignal.timeout(5_000),
    }, {
      stateDirectory: f.stateDirectory, sourceFiles: f.sourceFiles, timeoutMs: 5_000, retryDelayMs: 1,
      schedule: () => {}, notify: () => {}, outcome: () => {},
    }, f.stateDirectory);

    await session("route/claim", null);

    await database.admin.forWorkspace(f.workspaceId).transaction(async (tx) => {
      await lockWorkspaceTemplateWrites(tx);
      completed = session("route/complete", { output_text: JSON.stringify({
        status: "selected", template_id: "tpl_test", reason: "Fixture evidence", evidence: ["Reference on page"],
      }) });
      const deadline = performance.now() + 1_500;

      while (!await tx.get(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)) {
        if (performance.now() >= deadline) throw new Error("Automatic binding did not wait on the Template lock");
        await Bun.sleep(10);
      }

      expect(await tx.get("SELECT id FROM jobs WHERE id = $1 FOR NO KEY UPDATE NOWAIT", queued.job_id)).not.toBeNull();
    });
    await completed;
    expect(await f.store.getExtractionJobSummary(queued.job_id)).toMatchObject({ template_id: "tpl_test" });
  } finally {
    await completed?.catch(() => {});
    await f.close();
  }
});

goTest.each(["callback completion", "the deadline"])("Go callback keeps PDF pools open until %s", async (until) => {
  const backgroundWork = createLocalRuntimeBackgroundWork();
  const f = await fixture("success", false, false, { trackCallback: backgroundWork.track });
  const pages = createPdfPageOperations();
  const inspection = createPdfSourceFilePageCounter();
  const callbackStarted = Promise.withResolvers<void>();
  const releaseCallback = Promise.withResolvers<void>();
  const bridgeStopped = Promise.withResolvers<void>();
  let callbackUsedPool = false;
  let poolsClosing: Promise<void> | undefined;
  let expire: (() => void) | undefined;
  const warn = spyOn(console, "warn").mockImplementation(() => {});

  try {
    const resolveSource = f.sourceFiles.resolveProcessingSource;

    f.sourceFiles.resolveProcessingSource = async (key, directory, workspaceId) => {
      const source = await resolveSource(key, directory, workspaceId);
      callbackStarted.resolve();
      await releaseCallback.promise;
      await pages.preview(f.original(), 1);
      callbackUsedPool = true;

      return source;
    };

    const job = await f.submit(false, false, false);
    const source = f.original();
    await pages.preview(source, 1);
    await inspection.count(source);
    // Closing Go disconnects the run while the private callback is still blocked.
    const run = f.runner.run(job).catch(() => {});
    await callbackStarted.promise;

    const shutdown = createLocalRuntimeShutdown({
      backgroundWork,
      closeAuth: () => {},
      closePdfPools: async () => {
        poolsClosing = Promise.all([pages.close(), inspection.close()]).then(() => {});
        await poolsClosing;
      },
      closeProcessor: async () => {},
      closeProductStores: () => {},
      drainQueue: async () => {
        await f.processor.close();
        await run;
        bridgeStopped.resolve();
      },
      drainRequests: async () => {},
      drainTimeoutMs: 250,
      flushAnalytics: async () => {},
      interruptWork: async () => {},
      scheduleTimeout: (handler, delayMs) => {
        expect(delayMs).toBe(250);
        expire = handler;

        return undefined;
      },
      stopRecurringWork: () => {},
      stopServer: async () => {},
    });

    const completed = shutdown.request();
    await bridgeStopped.promise;
    await Bun.sleep(0);
    expect(backgroundWork.activeCount()).toBe(1);
    expect(poolsClosing).toBeUndefined();

    if (until === "the deadline") {
      expire?.();
      await completed;
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("Forcing Local Bun Runtime shutdown (outstanding background operations: 1).");
      expect(backgroundWork.activeCount()).toBe(1);
    } else {
      releaseCallback.resolve();
      await completed;
      expect(callbackUsedPool).toBe(true);
      expect(warn).toHaveBeenCalledTimes(0);
    }

    expect(poolsClosing).toBeDefined();
    await poolsClosing;
    expect(pages.diagnostics().idle).toBe(0);
    expect(inspection.diagnostics().idle).toBe(0);
    await expect(pages.preview(source, 1)).rejects.toBeInstanceOf(PdfSourceFileCapacityError);
    await expect(inspection.count(source)).rejects.toBeInstanceOf(PdfSourceFileCapacityError);
  } finally {
    warn.mockRestore();
    releaseCallback.resolve();
    await backgroundWork.join();
    await Promise.all([pages.close(), inspection.close()]);
    await f.close();
  }
});

goTest("Go completes smart splitting, smart template selection, extraction, accounting and cleanup", async () => {
  const f = await fixture("success");

  try {
    await f.submit(true, true);

    for (const child of f.scheduled.splice(0)) await f.runner.run(child);
    const packet = (await f.store.getDocumentPacket("document_test"))!;
    expect(packet.status).toBe("completed");
    expect(packet.children).toHaveLength(2);
    expect(packet.children.every((job) => job.status === "completed")).toBe(true);
    expect(f.calls()).toBe(5);

    for (const [index, parts] of f.attachments.entries()) {
      expect(parts).toHaveLength(1);
      const bytes = Buffer.from(parts[0]!.split(",")[1]!, "base64");
      const pdf = await PDFDocument.load(bytes);
      expect(pdf.getPageCount()).toBe(index === 0 ? 2 : 1);

      // Selecting every page sends the original rather than a re-saved copy.
      if (index === 0) expect(bytes.equals(f.original())).toBe(true);
    }

    expect(packet.costs?.total).toMatchObject({ amount: 0.05, complete: true, reported_calls: 5, unreported_calls: 0 });

    for (const child of packet.children) expect((await f.store.getExtractionJob(child.job_id))?.results[0]?.answer).toBe("TEST");
  } finally { await f.close(); }
}, 30000);

goTest("Go durably reschedules a throttled extraction and resumes with the persisted attempt", async () => {
  const f = await fixture("retry");

  try {
    await f.submit(false, false);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("queued");
    expect(f.scheduled).toHaveLength(1);
    const retry = f.scheduled[0]!;
    expect(retry.attempt).toBe(2);
    expect(Date.parse(retry.not_before!) - Date.parse(retry.enqueued_at)).toBeGreaterThanOrEqual(1000);
    await Bun.sleep(Math.max(0, Date.parse(retry.not_before!) - Date.now()));
    await f.runner.run(retry);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("completed");
    expect(f.calls()).toBe(2);
  } finally { await f.close(); }
}, 15000);

goTest("Go retains failed sources and does not retry deterministic gateway rejection", async () => {
  const f = await fixture("reject");

  try {
    await f.submit(false, false);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("failed");
    expect(f.scheduled).toHaveLength(0);
    expect(f.calls()).toBe(1);
    expect(await f.sourceFiles.read((await f.store.getProcessingSource("document_test"))!.source_file_key, f.workspaceId)).not.toBeNull();
  } finally { await f.close(); }
}, 15000);

goTest("Go holds unmatched Documents for manual template selection", async () => {
  const f = await fixture("no_match");

  try {
    await f.submit(false, true);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("awaiting_template");
    expect(f.calls()).toBe(1);
  } finally { await f.close(); }
}, 15000);

goTest("Go reassesses invalid split plans without losing or duplicating pages", async () => {
  const f = await fixture("bad_split");

  try {
    await f.submit(true, false);
    expect((await f.store.getDocumentPacket("document_test"))?.status).toBe("awaiting_review");
    expect((await f.store.getDocumentPacket("document_test"))?.children).toHaveLength(0);
    expect(f.calls()).toBe(3);
  } finally { await f.close(); }
}, 15000);

goTest("Go renders a Document once across template selection and extraction", async () => {
  const f = await fixture("success", true);

  try {
    await f.submit(false, true);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("completed");
    expect((await f.processor.diagnostics()).pdf_operations).toBe(1);
    const pages = await renderPdfPages(f.original());

    const geometry = async (png: Buffer) => {
      const image = await loadImage(png);
      const canvas = createCanvas(image.width, image.height);
      canvas.getContext("2d").drawImage(image, 0, 0);
      const pixels = canvas.getContext("2d").getImageData(0, 0, image.width, image.height).data;

      return { width: image.width, height: image.height, inked: pixels.some((value, index) => index % 4 !== 3 && value < 128) };
    };

    // The API and the processor share one renderer, at 2× for 100-point pages; the stages share one rendering.
    expect(f.attachments[0]).toEqual(pages.map((page) => `data:image/png;base64,${Buffer.from(page).toString("base64")}`));
    const rendered = await Promise.all(f.attachments[0]!.map((dataUrl) => geometry(Buffer.from(dataUrl.split(",")[1]!, "base64"))));
    expect(rendered).toEqual(pages.map(() => ({ width: 200, height: 200, inked: true })));
    expect(f.attachments[0]).toEqual(f.attachments[1]);
    const database = testProductQueries({ stateDirectory: f.stateDirectory, workspaceId: f.workspaceId });
    expect(await database.get("SELECT count(*)::integer AS total FROM model_call_costs")).toEqual({ total: 2 });
  } finally { await f.close(); }
}, 15000);

goTest("Go process crash preserves accepted work and restarts for durable recovery", async () => {
  const f = await fixture("crash");

  try {
    const pid = (await f.processor.diagnostics()).pid;
    expect(isNumber(pid)).toBe(true);
    const pending = f.submit(false, false);
    const observed = pending.then(() => null, (error: Error) => error);
    const deadline = Date.now() + 5000;

    while (f.calls() === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(f.calls()).toBe(1);

    if (!isNumber(pid)) throw new Error("Missing processor PID");
    process.kill(pid, "SIGKILL");
    expect(await observed).toBeInstanceOf(Error);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("processing");
    await f.runner.recover();
    expect(f.scheduled).toHaveLength(1);
    await f.runner.run(f.scheduled[0]!);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("completed");
    expect((await f.store.getExtractionJobSummary("document_test"))?.completed_attempt).toBe(2);
    expect(f.calls()).toBe(2);
  } finally { await f.close(); }
}, 20000);

goTest("cleared model configuration terminally fails accepted work without spending a retry", async () => {
  const f = await fixture("success");

  try {
    const queued = await f.submit(false, false, false);
    await f.store.clearModelConfiguration((await f.store.getModelConfiguration())!.revision);
    await f.runner.run(queued);
    expect(await f.store.getExtractionJobSummary("document_test")).toMatchObject({ status: "failed", error_code: "workspace_model_not_configured", current_attempt: 1 });
    expect(f.scheduled).toHaveLength(0);
    expect(f.calls()).toBe(0);
  } finally { await f.close(); }
}, 15000);

goTest("Go retries an unreadable assessment response within the same durable round", async () => {
  const f = await fixture("empty_assessment");

  try {
    await f.submit(false, true);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("completed");
    expect((await f.store.getDocumentRouting("document_test"))?.routing_rounds).toBe(1);
    expect(f.calls()).toBe(3);
  } finally { await f.close(); }
}, 15000);

goTest("Go persists large extraction results while preserving accounting", async () => {
  const f = await fixture("large_response");

  try {
    await f.submit(false, false);
    expect((await f.store.getExtractionJob("document_test"))?.results[0]?.answer).toBe("R".repeat(64 * 1024));
    expect((await f.store.getExtractionJobSummary("document_test"))?.costs?.total).toMatchObject({ amount: 0.01, reported_calls: 1 });
  } finally { await f.close(); }
}, 15000);

goTest("Go delivers and saves a near-limit extraction answer full of markup", async () => {
  const f = await fixture("markup_response");

  try {
    await f.submit(false, false);
    const job = await f.store.getExtractionJob("document_test");

    expect(f.markupBytes()).toBe(markupResultBytes);
    expect(job?.status).toBe("completed");
    expect(job?.results[0]?.answer).toBe(f.markupAnswer());
    expect((await f.store.getExtractionJobSummary("document_test"))?.costs?.total).toMatchObject({ amount: 0.01, reported_calls: 1 });
    expect(f.calls()).toBe(1);
  } finally { await f.close(); }
}, 60000);

goTest("observer failures do not turn accepted Documents into failed extractions", async () => {
  const f = await fixture("success", false, true);

  try {
    await f.submit(false, false);
    expect((await f.store.getExtractionJobSummary("document_test"))?.status).toBe("completed");
    expect((await f.store.getExtractionJob("document_test"))?.results[0]?.answer).toBe("TEST");
    expect(f.calls()).toBe(1);
  } finally { await f.close(); }
}, 15000);

goTest("split children own one-page PDFs and use isolated model context", async () => {
  const f = await fixture("success", true);

  try {
    await f.submit(true, true);
    const parentPages = f.attachments[0]!;
    expect(parentPages).toHaveLength(2);
    expect(parentPages[0]).not.toBe(parentPages[1]);
    expect(await f.store.getProcessingSource("document_test")).toBeNull();

    for (const [index, child] of f.scheduled.splice(0).entries()) {
      const source = (await f.store.getProcessingSource(child.job_id))!;
      expect(source.source_file_key.endsWith("/source.pdf")).toBe(true);
      const download = await f.sourceFiles.open!(source.source_file_key, f.workspaceId);
      expect((await PDFDocument.load(await download!.arrayBuffer())).getPageCount()).toBe(1);
      await f.runner.run(child);
      expect(f.attachments[1 + index * 2]).toEqual([parentPages[index]!]);
      expect(f.attachments[2 + index * 2]).toEqual([parentPages[index]!]);
    }

    const stats = await f.processor.diagnostics();
    expect(stats.render_operations).toBe(1);
    expect(stats.materialize_operations).toBe(1);
    expect(stats.page_cache).toMatchObject({ bytes: 0, pages: 0 });
    expect((await f.store.getDocumentPacket("document_test"))!.status).toBe("completed");
  } finally { await f.close(); }
}, 30000);

goTest("materialized children recover after losing the processor and its pixel cache", async () => {
  const f = await fixture("success", true);

  try {
    await f.submit(true, false);
    const before = await f.processor.diagnostics();

    if (!isNumber(before.pid)) throw new Error("Missing processor PID");
    process.kill(before.pid, "SIGKILL");
    await Bun.sleep(100);

    for (const child of f.scheduled.splice(0)) await f.runner.run(child);
    expect((await f.store.getDocumentPacket("document_test"))!.status).toBe("completed");
    expect(f.attachments[1]).toEqual([f.attachments[0]![0]!]);
    expect(f.attachments[2]).toEqual([f.attachments[0]![1]!]);
    expect((await f.processor.diagnostics()).render_operations).toBe(2);
  } finally { await f.close(); }
}, 30000);

goTest("native-PDF extraction materializes only the pages owned by each child", async () => {
  const f = await fixture("success");

  try {
    await f.submit(true, false);
    const runner = createLocalExtractionRunner({ stateDirectory: f.stateDirectory, execute: f.processor.run, scheduleJob: () => {} });

    for (const child of f.scheduled.splice(0)) await runner.run(child);
    expect((await f.store.getDocumentPacket("document_test"))!.status).toBe("completed");

    for (const parts of f.attachments.slice(1)) {
      const pdf = await PDFDocument.load(Buffer.from(parts[0]!.split(",")[1]!, "base64"));
      expect(pdf.getPageCount()).toBe(1);
    }
  } finally { await f.close(); }
}, 30000);

goTest("invalid extraction output records usage before scheduling its existing durable retry", async () => {
  const f = await fixture("invalid_result");

  try {
    await f.submit(false, false);
    const job = (await f.store.getExtractionJobSummary("document_test"))!;
    expect(job.status).toBe("queued");
    expect(job.costs?.total).toMatchObject({ amount: 0.01, reported_calls: 1, unreported_calls: 0 });
    expect(f.calls()).toBe(1);
    expect(f.scheduled).toHaveLength(1);
  } finally { await f.close(); }
}, 15000);

// Out-of-range values fail installation configuration before the processor starts.
test.each([
  { model: undefined, extraction: undefined, forwarded: "96", starts: true },
  { model: "", extraction: undefined, forwarded: "96", starts: true },
  { model: "3", extraction: undefined, forwarded: "3", starts: true },
  { model: "+12", extraction: undefined, forwarded: "12", starts: true },
  { model: undefined, extraction: "", forwarded: "96", starts: true },
  { model: undefined, extraction: "5", forwarded: "5", starts: true },
  { model: "3", extraction: "5", forwarded: "3", starts: true, relaunch: true },
  { model: "", extraction: "5", forwarded: "5", starts: true },
])("Go processor starts=$starts and receives '$forwarded' with model=$model and extraction=$extraction", async ({
  model, extraction, forwarded, starts, relaunch,
}) => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "go-processor-capacity-"));
  const wrapper = join(stateDirectory, "record-capacity");
  const recorded = join(stateDirectory, "scratch", "active", "go", "model-concurrency");

  const configuration = readLocalConfiguration({
    environment: {
      GO_PROCESSOR_BINARY: wrapper,
      GO_MODEL_CONCURRENCY: model,
      EXTRACTION_MAX_CONCURRENCY: extraction,
      EXTRACTION_MAX_CONCURRENCY_LIMIT: "5000",
    },
  });

  let processor: Awaited<ReturnType<typeof startGoProcessor>> | undefined;
  const parentCredential = process.env.TEST_GO_PARENT_CREDENTIAL;
  process.env.TEST_GO_PARENT_CREDENTIAL = "test-only";

  try {
    await Bun.write(wrapper, `#!/bin/sh
test -z "$TEST_GO_PARENT_CREDENTIAL" || exit 1
printf '%s' "$GO_MODEL_CONCURRENCY" > "$GO_PROCESSOR_PAGE_CACHE/../model-concurrency"
exec "$(dirname "$0")/processor"
`);
    await chmod(wrapper, 0o700);
    await symlink(resolve(processorConfiguration.binary), join(stateDirectory, "processor"));

    const starting = startGoProcessor(configuration.goProcessor, {
      stateDirectory, sourceFiles: createTestSourceStorage(stateDirectory).files,
      timeoutMs: 1000, retryDelayMs: 0, schedule: () => {}, notify: () => {}, outcome: () => {},
    });

    if (starts) {
      processor = await starting;
    } else {
      await expect(starting).rejects.toThrow("Go processor exited before readiness");
    }

    expect(await Bun.file(recorded).text()).toBe(forwarded);

    if (relaunch && processor) {
      const { pid } = await processor.diagnostics();

      if (!isNumber(pid)) throw new Error("Missing processor PID");
      await rm(recorded);
      process.kill(pid, "SIGKILL");
      const deadline = Date.now() + 2000;
      let replacementPid;

      do {
        await Bun.sleep(10);
        replacementPid = (await processor.diagnostics()).pid;
      } while (replacementPid === pid && Date.now() < deadline);

      expect(replacementPid).not.toBe(pid);
      expect(await Bun.file(recorded).text()).toBe(forwarded);
    }
  } finally {
    if (parentCredential === undefined) delete process.env.TEST_GO_PARENT_CREDENTIAL;
    else process.env.TEST_GO_PARENT_CREDENTIAL = parentCredential;
    await processor?.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a processor announcing another bridge version fails startup clearly", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "stale-go-processor-"));
  const binary = join(stateDirectory, "stale-processor");

  try {
    await Bun.write(binary, `#!/bin/sh\nprintf 'GO_PROCESSOR_READY 127.0.0.1:1 bridge/${GO_BRIDGE.version + 1}\\n'\nexec sleep 30\n`);
    await chmod(binary, 0o700);

    await expect(startGoProcessor({ ...processorConfiguration, binary }, {
      stateDirectory, sourceFiles: createTestSourceStorage(stateDirectory).files,
      timeoutMs: 1000, retryDelayMs: 0, schedule: () => {}, notify: () => {}, outcome: () => {},
    })).rejects.toThrow(`Go processor bridge version ${GO_BRIDGE.version + 1} does not match ${GO_BRIDGE.version}`);
  } finally { await rm(stateDirectory, { recursive: true, force: true }); }
});

test("a missing processor fails startup clearly without selecting another engine", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "missing-go-processor-"));

  try {
    await expect(startGoProcessor({ ...processorConfiguration, binary: join(stateDirectory, "missing-binary") }, {
      stateDirectory, sourceFiles: createTestSourceStorage(stateDirectory).files,
      timeoutMs: 1000, retryDelayMs: 0, schedule: () => {}, notify: () => {}, outcome: () => {},
    })).rejects.toThrow("Run bun run build");
  } finally { await rm(stateDirectory, { recursive: true, force: true }); }
});

goTest("a transient Source read outage defers an acknowledged extraction without spending a model attempt", async () => {
  let now = Date.now();
  const f = await fixture("success", false, false, { now: () => new Date(now).toISOString() });
  const unavailable = spyOn(f.sourceFiles, "resolveProcessingSource").mockRejectedValue(new SourceObjectUnavailableError("S3 read failed"));

  try {
    const job = await f.submit(false, false);
    expect(unavailable).toHaveBeenCalledTimes(3);
    expect(f.calls()).toBe(0);
    expect((await f.store.getExtractionJobSummary(job.job_id))?.status).toBe("queued");

    await f.runner.recover();
    const retry = f.scheduled.at(-1);

    if (!retry?.not_before) throw new Error("Missing Source retry deadline");
    expect(retry.attempt).toBe(1);
    expect(Date.parse(retry.not_before)).toBeGreaterThanOrEqual(now + 30_000);
    expect(Date.parse(retry.not_before)).toBeLessThanOrEqual(Date.now() + 30_000);
    now = Date.parse(retry.not_before);
    await testProductQueries(f).run("UPDATE jobs SET next_retry_at = created_at WHERE id = $1", job.job_id);
    unavailable.mockRestore();
    await f.runner.run(retry);
    expect((await f.store.getExtractionJobSummary(job.job_id))?.status).toBe("completed");
    expect(f.calls()).toBe(1);
  } finally {
    await f.close();
  }
});

goTest("an interrupted child upload resumes the accepted split plan", async () => {
  let now = Date.now();
  const f = await fixture("success", false, false, { now: () => new Date(now).toISOString() });
  const unavailable = spyOn(f.sourceFiles, "promoteTemporary").mockRejectedValueOnce(new SourceObjectUnavailableError("S3 write failed"));

  try {
    const job = await f.submit(true, false);
    expect(await f.store.getDocumentPacket(job.job_id)).toMatchObject({ status: "materializing", plan_accepted: true });
    expect(f.scheduled).toHaveLength(0);
    expect(f.calls()).toBe(1);

    await f.runner.recover();
    const retry = f.scheduled.at(-1);

    if (!retry?.not_before) throw new Error("Missing packet retry deadline");
    expect(retry.kind).toBe("packet");
    expect(Date.parse(retry.not_before)).toBeGreaterThanOrEqual(now + 30_000);
    expect(Date.parse(retry.not_before)).toBeLessThanOrEqual(Date.now() + 30_000);
    now = Date.parse(retry.not_before);
    await testProductQueries(f).run("UPDATE document_packets SET next_retry_at = created_at WHERE id = $1", job.job_id);
    unavailable.mockRestore();
    await f.runner.run(retry);
    expect((await f.store.getDocumentPacket(job.job_id))?.children).toHaveLength(2);
    expect(f.calls()).toBe(1);
  } finally {
    await f.close();
  }
});

goTest("a confirmed missing working Source fails with its own code", async () => {
  const f = await fixture("success");

  try {
    const job = await f.submit(false, false, false);
    const source = (await f.store.getProcessingSource(job.job_id))!;

    await f.sourceFiles.delete(source.source_file_key, f.workspaceId);
    await f.runner.run(job);
    expect(await f.store.getExtractionJobSummary(job.job_id)).toMatchObject({
      status: "failed",
      error_code: "missing_source_file",
    });
    expect(f.calls()).toBe(0);
  } finally {
    await f.close();
  }
});

goTest("the Go processor recreates its scratch root before running a durable extraction", async () => {
  const f = await fixture("success", true);

  try {
    const job = await f.submit(false, false, false);
    await rm(join(f.stateDirectory, "scratch"), { force: true, recursive: true });
    await f.runner.run(job);
    expect((await f.store.getExtractionJobSummary(job.job_id))?.status).toBe("completed");
  } finally {
    await f.close();
  }
});

goTest("RustFS packet children upload only their selected PDF pages with no warm-cache GETs", async () => {
  const configuration = testObjectStorage();
  const namespace = crypto.randomUUID();
  let trace: { put: ReturnType<typeof spyOn>; get: ReturnType<typeof spyOn>; remove: ReturnType<typeof spyOn> } | undefined;

  const f = await fixture("success", false, false, {
    createSourceFiles(stateDirectory) {
      const files = createInstallationSourceFiles({ configuration, namespace, stateDirectory });
      trace = { put: spyOn(files.objects, "put"), get: spyOn(files.objects, "bytes"), remove: spyOn(files.objects, "delete") };

      return files;
    },
  });

  const reader = createInstallationSourceFiles({ configuration, namespace, stateDirectory: f.stateDirectory });

  try {
    const packet = await f.submit(true, false, false);
    const parent = (await f.store.getProcessingSource(packet.job_id))!;
    const scratch = join(f.stateDirectory, "warm");
    await reader.resolveProcessingSource(parent.source_file_key, scratch, f.workspaceId);
    await f.runner.run(packet);

    expect(f.scheduled).toHaveLength(2);
    expect(await reader.read(parent.source_file_key, f.workspaceId)).toBeNull();

    for (const child of f.scheduled) {
      const source = (await f.store.getProcessingSource(child.job_id))!;
      expect(source.source_file_key).toEndWith("/source.pdf");
      const key = `${configuration.prefix}${namespace}/${source.source_file_key}`;
      const bytes = await reader.objects.bytes(key);
      expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
      await f.runner.run(child);
    }

    expect((await f.store.getDocumentPacket(packet.job_id))?.status).toBe("completed");
    expect(trace?.put).toHaveBeenCalledTimes(3);
    expect(trace?.get).toHaveBeenCalledTimes(0);
    expect(trace?.remove).toHaveBeenCalledTimes(3);
  } finally {
    await reader.eraseWorkspace(f.workspaceId);
    await f.close();
  }
});
