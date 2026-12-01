import { createTestProductDirectory, testProductDatabase, testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLocalExtractionRunner } from "./testing/processingAdapter";
import type { LocalProductAnalytics, LocalWorkspaceProductAnalyticsEvent } from "./localProductAnalytics";
import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";

import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";
import { createConfiguredTestProductStore as createLocalWorkspaceProductStore } from "./testing/workspaceModelFixture";
import { createLocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";

test("Workspace deletion aborts and drains in-flight extraction before hard erasure", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-in-flight-delete-"));
  const database = testProductDatabase(stateDirectory);
  const userId = "owner";
  const workspaceControl = createLocalWorkspaceControl(database);
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const workspaceProductOperations = createLocalWorkspaceProductOperations();
  const lifecycleUpdates: LocalWorkspaceExtractionJobSummary[] = [];
  const scheduledJobs: string[] = [];
  const analyticsEvents: LocalWorkspaceProductAnalyticsEvent[] = [];
  const extractionStarted = Promise.withResolvers<void>();

  let wasAborted = false;

  await database.admin.run(
    `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Ada Lovelace', 'ada@example.com', true)`, userId,
  );
  const { workspace_id: workspaceId } = await workspaceControl.createWorkspace({ userId, name: "Deleted Workspace" });
  await workspaceControl.createWorkspace({ userId, name: "Remaining Workspace" });
  const productStore = await createLocalWorkspaceProductStore({ stateDirectory, workspaceId });

  const sourceFileKey = await sourceFiles.write({
    workspaceId,
    jobId: "job_in_flight",
    mimeType: "image/png",
    bytes: new Uint8Array([137, 80, 78, 71]),
  });

  await productStore.createTemplate({
    templateId: "tpl_invoice",
    name: "Invoice",
    description: "Extract invoice details.",
    fields: [{ id: "invoice_number", name: "Invoice number", description: "Invoice number.", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });
  await productStore.createQueuedExtractionJob({
    jobId: "job_in_flight",
    templateId: "tpl_invoice",
    templateVersion: 1,
    sourceFileKey,
    sourceMimeType: "image/png",
    sourceName: "invoice.png",
    sourceFilePageCount: null,
    submittedAt: "2026-07-10T12:01:00.000Z",
  });
  productStore.close();

  const runner = createLocalExtractionRunner({
    extract: async ({ signal }) => {
      extractionStarted.resolve();

      return new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            wasAborted = true;
            reject(new DOMException("Workspace deletion cancelled extraction", "AbortError"));
          },
          { once: true },
        );
      });
    },
    onJobLifecycleChange: (_workspaceId, job) => lifecycleUpdates.push(job),
    productAnalytics: {
      flush: async () => {},
      record: (event) => analyticsEvents.push(event),
    } satisfies LocalProductAnalytics,
    scheduleJob: async (job) => {
      scheduledJobs.push(job.job_id);
    },
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
    workspaceProductOperations,
  });

  const running = runner.run({
    job_id: "job_in_flight",
    workspace_id: workspaceId,
    template_id: "tpl_invoice",
    template_version: 1,
    enqueued_at: "2026-07-10T12:01:00.000Z",
    attempt: 1,
  });

  await Promise.race([extractionStarted.promise, running.then(() => { throw new Error("Extraction finished before starting the model call"); })]);
  await createLocalWorkspaceDeletion({
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
    workspaceProductOperations,
  }).deleteWorkspace({ workspaceId, userId });
  await running;

  expect(wasAborted).toBe(true);
  expect(lifecycleUpdates.map((job) => job.status)).toEqual(["processing"]);
  expect(scheduledJobs).toEqual([]);
  expect(analyticsEvents).toEqual([]);
  expect(await testProductQueries({ stateDirectory, workspaceId }).all("SELECT id FROM templates")).toEqual([]);
});
