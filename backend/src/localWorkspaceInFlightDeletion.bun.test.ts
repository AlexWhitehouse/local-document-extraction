import { testProductQueries } from "./testing/productDatabaseFixture";
import { createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { readUserResponse } from "./testing/responseFixture";
import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLocalAuth } from "./localAuth";
import { createLocalExtractionRunner } from "./testing/processingAdapter";
import type { LocalProductAnalytics, LocalWorkspaceProductAnalyticsEvent } from "./localProductAnalytics";
import { createLocalSourceFileStore } from "./testing/localSourceFileStore";

import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";
import { createConfiguredTestProductStore as createLocalWorkspaceProductStore } from "./testing/workspaceModelFixture";
import { createLocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";

test("Workspace deletion aborts and drains in-flight extraction before hard erasure", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-in-flight-delete-"));
  const database = await createTestControlDatabase();

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL: "http://127.0.0.1:8787",
    pool: database.pool,
    mailSink: { capture: async () => undefined },
    secret: "01234567890123456789012345678901",
  });

  const workspaceControl = createLocalWorkspaceControl(database);
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });
  const workspaceProductOperations = createLocalWorkspaceProductOperations();
  const lifecycleUpdates: LocalWorkspaceExtractionJobSummary[] = [];
  const scheduledJobs: string[] = [];
  const analyticsEvents: LocalWorkspaceProductAnalyticsEvent[] = [];
  let extractionStarted: () => void = () => {};

  const extractionStartedPromise = new Promise<void>((resolve) => {
    extractionStarted = resolve;
  });

  let wasAborted = false;

  try {
    const signUp = await auth.handler(
      new Request("http://127.0.0.1:8787/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada Lovelace", email: "ada@example.com", password: "Strong1!" }),
      }),
    );

    const user = await readUserResponse(signUp);

    const deletedWorkspace = (await workspaceControl.listAcceptedWorkspaces({
      userId: user.user.id,
      userName: user.user.name,
    }))[0]!;

    await workspaceControl.createWorkspace({ userId: user.user.id, name: "Remaining Workspace" });
    const productStore = await createLocalWorkspaceProductStore({ stateDirectory, workspaceId: deletedWorkspace.id });

    const sourceFileKey = await sourceFiles.write({
      workspaceId: deletedWorkspace.id,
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
        extractionStarted();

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
      workspace_id: deletedWorkspace.id,
      template_id: "tpl_invoice",
      template_version: 1,
      enqueued_at: "2026-07-10T12:01:00.000Z",
      attempt: 1,
    });

    await extractionStartedPromise;
    await createLocalWorkspaceDeletion({
      sourceFileStore: sourceFiles,
      stateDirectory,
      workspaceControl,
      workspaceProductOperations,
    }).deleteWorkspace({ workspaceId: deletedWorkspace.id, userId: user.user.id });
    await running;

    expect(wasAborted).toBe(true);
    expect(lifecycleUpdates.map((job) => job.status)).toEqual(["processing"]);
    expect(scheduledJobs).toEqual([]);
    expect(analyticsEvents).toEqual([]);
    expect(await testProductQueries({ stateDirectory, workspaceId: deletedWorkspace.id }).all("SELECT id FROM templates")).toEqual([]);
  } finally {
    await database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
