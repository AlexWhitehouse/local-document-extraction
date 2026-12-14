import { createOwnerWorkspace } from "./testing/localAuthTestClient";
import { createTestProductDirectory, testProductDatabase, testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { RetryableError } from "./consumer/modelGateway";
import { createLocalExtractionRunner } from "./testing/processingAdapter";
import type { LocalWorkspaceProductAnalyticsEvent } from "./localProductAnalytics";
import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { createLocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";

import { createConfiguredTestProductStore } from "./testing/workspaceModelFixture";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import { createRunnerInvoice, queueRunnerJob } from "./testing/runnerJobFixture";

async function queueInvoice(stateDirectory: string, workspaceId: string, jobId: string) {
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const store = await createConfiguredTestProductStore({ stateDirectory, workspaceId });
  const scheduledJobs: string[] = [];
  const analyticsEvents: LocalWorkspaceProductAnalyticsEvent[] = [];

  await createRunnerInvoice(store, "number", "2026-07-10T12:00:00.000Z");
  const { job } = await queueRunnerJob(store, workspaceId, jobId, { sourceFiles, submittedAt: "2026-07-10T12:01:00.000Z" });
  store.close();

  const observers = {
    productAnalytics: {
      flush: async () => {},
      record: (event: LocalWorkspaceProductAnalyticsEvent) => analyticsEvents.push(event),
    },
    scheduleJob: async (scheduled: LocalQueuedExtractionJob) => {
      scheduledJobs.push(scheduled.job_id);
    },
  };

  return { sourceFiles, job, observers, scheduledJobs, analyticsEvents };
}

test("late queue deliveries after hard deletion do not recreate a Workspace product database", async () => {
  const { stateDirectory, workspaceControl, user, workspace: deletedWorkspace } = await createOwnerWorkspace("document-extraction-late-work-");
  let modelCalls = 0;

  await workspaceControl.createWorkspace({ userId: user.id, name: "Remaining Workspace" });

  const { sourceFiles, job, observers, scheduledJobs, analyticsEvents } = await queueInvoice(stateDirectory, deletedWorkspace.id, "job_late");

  await createLocalWorkspaceDeletion({
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
  }).deleteWorkspace({
    workspaceId: deletedWorkspace.id,
    userId: user.id,
  });

  const runner = createLocalExtractionRunner({
    extract: async () => {
      modelCalls += 1;
      throw new Error("A deleted Workspace must not call the model");
    },
    ...observers,
    stateDirectory,
    workspaceControl,
  });

  await runner.run(job);
  await runner.run(job);
  await runner.recover();

  expect(await testProductQueries({ stateDirectory, workspaceId: deletedWorkspace.id }).all("SELECT id FROM templates")).toEqual([]);
  expect(scheduledJobs).toEqual([]);
  expect(analyticsEvents).toEqual([]);
  expect(modelCalls).toBe(0);
});

test("a retryable extraction failure does not requeue work after its Workspace is deleted", async () => {
  const workspaceProductOperations = createLocalWorkspaceProductOperations();
  const { stateDirectory, workspaceControl, user } = await createOwnerWorkspace("document-extraction-late-retry-");
  const retryWorkspace = await workspaceControl.createWorkspace({ userId: user.id, name: "Retry Workspace" });

  const { sourceFiles, job, observers, scheduledJobs, analyticsEvents } = await queueInvoice(stateDirectory, retryWorkspace.workspace_id, "job_retry");
  const extractionStarted = Promise.withResolvers<void>();
  const extractionResult = Promise.withResolvers<never>();

  const runner = createLocalExtractionRunner({
    workspaceProductOperations,
    extract: async () => {
      extractionStarted.resolve();

      return extractionResult.promise;
    },
    ...observers,
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
  });

  const running = runner.run({ ...job, attempt: 1 });

  await extractionStarted.promise;

  const { promise: deletionStarted, resolve: startedDeletion } = Promise.withResolvers<void>();

  const deletion = createLocalWorkspaceDeletion({
    workspaceProductOperations: {
      ...workspaceProductOperations,
      beginDeletion(input) {
        const pending = workspaceProductOperations.beginDeletion(input);
        startedDeletion();

        return pending;
      },
    },
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
  });

  const deleting = deletion.deleteWorkspace({
    workspaceId: retryWorkspace.workspace_id,
    userId: user.id,
  });

  await deletionStarted;

  extractionResult.reject(new RetryableError("Temporary model failure"));
  await Promise.all([running, deleting]);

  expect(scheduledJobs).toEqual([]);
  expect(analyticsEvents).toEqual([]);
  expect(await testProductQueries({ stateDirectory, workspaceId: retryWorkspace.workspace_id }).all("SELECT id FROM templates")).toEqual([]);
});

test("Workspace deletion aborts and drains in-flight extraction before hard erasure", async () => {
  const stateDirectory = await createTestProductDirectory("document-extraction-in-flight-delete-");
  const database = testProductDatabase(stateDirectory);
  const userId = "owner";
  const workspaceControl = createLocalWorkspaceControl(database);
  const workspaceProductOperations = createLocalWorkspaceProductOperations();
  const extractionStarted = Promise.withResolvers<void>();

  let wasAborted = false;

  await database.admin.run(
    `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Ada Lovelace', 'ada@example.com', true)`, userId,
  );
  const { workspace_id: workspaceId } = await workspaceControl.createWorkspace({ userId, name: "Deleted Workspace" });
  await workspaceControl.createWorkspace({ userId, name: "Remaining Workspace" });
  const { sourceFiles, job, observers, scheduledJobs, analyticsEvents } = await queueInvoice(stateDirectory, workspaceId, "job_in_flight");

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
    ...observers,
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
    workspaceProductOperations,
  });

  const running = runner.run({ ...job, attempt: 1 });

  await Promise.race([extractionStarted.promise, running.then(() => { throw new Error("Extraction finished before starting the model call"); })]);
  await createLocalWorkspaceDeletion({
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
    workspaceProductOperations,
  }).deleteWorkspace({ workspaceId, userId });
  await running;

  expect(wasAborted).toBe(true);
  expect(scheduledJobs).toEqual([]);
  expect(analyticsEvents).toEqual([]);
  expect(await testProductQueries({ stateDirectory, workspaceId }).all("SELECT id FROM templates")).toEqual([]);
});
