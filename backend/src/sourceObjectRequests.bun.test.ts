import { expect } from "bun:test";
import { PDFDocument } from "pdf-lib";
import { fixtureTest as test, onFixtureTestFinished } from "./testing/fixtureTest";
import { createLocalApplication, createLocalExtractionRunner } from "./testing/productRuntimeFixture";
import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import { configureTestWorkspace } from "./testing/workspaceModelFixture";
import { workspaceControlFixture, workspaceFixture } from "./testing/workspaceControlFixture";
import { readJobAdmission } from "./testing/responseFixture";
import { startFakeS3Server } from "./testing/fakeS3Server";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import { startGoProcessor } from "./goProcessor";
import { readLocalConfiguration } from "./localConfiguration";
import { bindPostgresWorkspace } from "./postgresConnection";
import { createPostgresWorkspaceProcessingSettingsStore } from "./workspaceDocumentProcessing";
import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import { isJsonObject, isString, parseJson } from "../../shared/json";

const processorConfiguration = readLocalConfiguration({
  environment: { GO_PROCESSOR_BINARY: process.env.GO_PROCESSOR_TEST_BINARY },
}).goProcessor;

const workspaceId = "workspace_s3";

/**
 * Counts every S3 request one Document makes from upload through deferred cleanup, using the real
 * submission handler, the Go processor and the installation Source store against a fake bucket.
 */
async function fixture({ splitting }: { splitting: boolean }) {
  const stateDirectory = await createTestProductDirectory("source-object-requests-", [workspaceId]);
  const s3 = startFakeS3Server();
  onFixtureTestFinished(s3.stop);

  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const body = parseJson(await request.text());

    const format = isJsonObject(body) && isJsonObject(body.response_format) && isJsonObject(body.response_format.json_schema)
      ? body.response_format.json_schema.name
      : null;

    const answer = format === "document_split"
      ? { status: "resolved", groups: [[1], [2]], exclusions: [], reason: "Two documents", evidence: ["Distinct references"] }
      : { results: [{ field_id: "reference", status: "ok", answer: "REF", confidence: 1, evidence: "Reference" }] };

    return Response.json({ id: "request", usage: { cost: 0.01, prompt_tokens: 10, completion_tokens: 5 }, choices: [{ message: { content: JSON.stringify(answer) } }] });
  } });

  onFixtureTestFinished(() => gateway.stop(true));
  // A JSON-schema model names each assessment format, which tells the gateway which answer to give.
  await configureTestWorkspace({ stateDirectory, workspaceId, gatewayUrl: `http://127.0.0.1:${gateway.port}/v1`, modelName: "test/qwen3.5" });
  await createPostgresWorkspaceProcessingSettingsStore(bindPostgresWorkspace(testProductDatabase(stateDirectory).pool, workspaceId))
    .putDocumentProcessingSettings({ enable_smart_splitting: splitting, exclude_blank_pages: false });

  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const lease = registry.acquire({ workspaceId })!;
  onFixtureTestFinished(async () => lease.release());
  await lease.store.createTemplate({
    templateId: "tpl_reference", name: "Reference", description: null,
    fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
    createdAt: new Date().toISOString(),
  });

  const deferredDeletes: string[] = [];

  const sourceFiles = createInstallationSourceFiles({
    stateDirectory,
    namespace: "installation",
    configuration: {
      endpoint: s3.endpoint, bucket: "sources", region: "us-east-1", accessKeyId: "test", secretAccessKey: "test", prefix: "", forcePathStyle: true,
    },
    queueDeletes: async (keys) => {
      deferredDeletes.push(...keys);
    },
  });

  const scheduled: LocalQueuedExtractionJob[] = [];

  const schedule = (job: LocalQueuedExtractionJob) => {
    scheduled.push(job);
  };

  const processor = await startGoProcessor(processorConfiguration, {
    stateDirectory, sourceFiles, timeoutMs: 5_000, retryDelayMs: 1, schedule, outcome: () => {},
  });

  onFixtureTestFinished(() => processor.close());

  const runner = createLocalExtractionRunner({
    stateDirectory, productStoreRegistry: registry, execute: processor.run, staleProcessingAfterMs: 0, scheduleJob: schedule,
  });

  const workspace = workspaceFixture({ id: workspaceId, source_retention_disabled: true });

  const application = createLocalApplication({
    auth: { handler: async () => new Response(null), getSession: async () => null },
    stateDirectory,
    workspaceControl: workspaceControlFixture({
      authorizeApiKey: async ({ apiKey }: { apiKey: string }) => (apiKey === "key" ? workspace : null),
      hasPendingStarterTemplateBootstrap: async () => false,
      workspaceExists: async () => true,
    }),
    productStoreRegistry: registry,
    sourceFileStore: sourceFiles,
    scheduleQueuedJob: schedule,
  });

  return {
    s3,
    store: lease.store,
    sourceFiles,
    async submit(pdf: Uint8Array) {
      const form = new FormData();
      form.set("template_id", "tpl_reference");
      form.set("document", new File([Uint8Array.from(pdf)], "document.pdf", { type: "application/pdf" }));

      const response = await application(new Request("http://localhost/v1/extract", {
        method: "POST", body: form, headers: { authorization: "Bearer key" },
      }));

      expect(response.status).toBe(202);

      return response;
    },
    async process() {
      while (scheduled.length) await runner.run(scheduled.shift()!);
    },
    /** Runs the deferred-delete task once, as the installation's scheduler does. */
    async runDeferredDeletes() {
      const keys = deferredDeletes.splice(0);

      expect(await sourceFiles.objects.deleteMany(keys)).toHaveLength(keys.length);
    },
  };
}

async function twoPagePdf() {
  const document = await PDFDocument.create();
  document.addPage([100, 100]).drawText("FIRST", { x: 5, y: 50, size: 12 });
  document.addPage([100, 100]).drawText("SECOND", { x: 5, y: 50, size: 12 });

  return Uint8Array.from(await document.save());
}

function requests({ state }: ReturnType<typeof startFakeS3Server>) {
  return {
    puts: state.puts, gets: state.gets, heads: state.heads, deleteRequests: state.deleteRequests,
    bytesWritten: state.bytesWritten, bytesRead: state.bytesRead,
  };
}

test("a Document writes its Source once, reads nothing back and is removed in one batched delete", async () => {
  const f = await fixture({ splitting: false });
  const pdf = await twoPagePdf();
  const { job_id: jobId } = await readJobAdmission(await f.submit(pdf));

  await f.process();
  expect((await f.store.getExtractionJobSummary(jobId))?.status).toBe("completed");
  await f.runDeferredDeletes();

  expect(requests(f.s3)).toEqual({ puts: 1, gets: 0, heads: 0, deleteRequests: 1, bytesWritten: pdf.byteLength, bytesRead: 0 });
  expect(f.s3.objects.size).toBe(0);
}, 30_000);

test("a machine without the Source in its scratch cache reads it with one GET and no HEAD", async () => {
  const f = await fixture({ splitting: false });
  const pdf = await twoPagePdf();
  const { job_id: jobId } = await readJobAdmission(await f.submit(pdf));

  // Another machine, or an evicted cache entry, has only the bucket copy.
  await f.sourceFiles.clearCache();
  await f.process();
  expect((await f.store.getExtractionJobSummary(jobId))?.status).toBe("completed");
  await f.runDeferredDeletes();

  expect(requests(f.s3)).toEqual({ puts: 1, gets: 1, heads: 0, deleteRequests: 1, bytesWritten: pdf.byteLength, bytesRead: pdf.byteLength });
}, 30_000);

test("a split packet writes its Source and each child once, reads nothing back and removes all three in one batch", async () => {
  const f = await fixture({ splitting: true });
  const pdf = await twoPagePdf();
  const admitted = await f.submit(pdf);
  const packet = parseJson(await admitted.text());
  const packetId = isJsonObject(packet) && isString(packet.packet_id) ? packet.packet_id : null;

  expect(packetId).not.toBeNull();
  await f.process();

  const completed = await f.store.getDocumentPacket(packetId!);
  expect(completed?.status).toBe("completed");
  expect(completed?.children.map((child) => child.status)).toEqual(["completed", "completed"]);
  await f.runDeferredDeletes();

  const children = f.s3.state.bytesWritten - pdf.byteLength;
  expect(requests(f.s3)).toEqual({ puts: 3, gets: 0, heads: 0, deleteRequests: 1, bytesWritten: pdf.byteLength + children, bytesRead: 0 });
  // Each child holds only its own page, so together they stay near one copy of the Source.
  expect(children).toBeLessThan(2 * pdf.byteLength);
  expect(f.s3.objects.size).toBe(0);
}, 30_000);
