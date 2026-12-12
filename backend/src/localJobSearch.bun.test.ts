import { createOwnerWorkspace, createApiKeyRequest } from "./testing/localAuthTestClient";
import { createLocalWorkspaceProductStore } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";

import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

// @ts-expect-error The frontend's JavaScript sources are type-checked by its Vite build.
import { createDocumentRequestAdapter } from "../../frontend/src/features/documents/documentRequestAdapter.js";

test("the Document adapter searches one Workspace's stable job metadata and returns its unfiltered total", async () => {
  const { stateDirectory, auth, workspaceControl, user, workspace } = await createOwnerWorkspace("document-extraction-job-search-");

  const isolatedWorkspace = await workspaceControl.createWorkspace({ userId: user.id, name: "Isolated Workspace" });
  await createSearchableJobs({ stateDirectory, workspaceId: workspace.id });
  await createIsolatedJob({ stateDirectory, workspaceId: isolatedWorkspace.workspace_id });
  const apiKey = (await workspaceControl.rotateApiKey({ workspaceId: workspace.id, userId: user.id })).api_key;
  const application = createLocalApplication({ auth, stateDirectory, workspaceControl });
  const adapter = createDocumentRequestAdapter({ request: createApiKeyRequest(application, apiKey) });

  await expect(adapter.listDocuments({ search: "invoice" })).resolves.toMatchObject({
    jobs: expect.arrayContaining([
      expect.objectContaining({ job_id: "job_invoice", source_name: "invoice-2026.pdf" }),
    ]),
    total: 4,
  });
  await expect(adapter.listDocuments({ search: "job_report" })).resolves.toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_report" })],
    total: 4,
  });
  await expect(adapter.listDocuments({ search: "tpl_receipts" })).resolves.toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_receipt_failed", template_id: "tpl_receipts" })],
    total: 4,
  });
  await expect(adapter.listDocuments({ search: "failed" })).resolves.toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_receipt_failed", status: "failed" })],
    total: 4,
  });
  await expect(
    adapter.listDocuments({
      filters: { dateFrom: "2026-07-10", dateTo: "2026-07-10" },
    }),
  ).resolves.toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_receipt_failed" })],
    total: 4,
  });
  await expect(
    adapter.listDocuments({
      filters: { model: "test-model" },
    }),
  ).resolves.toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_completed", model_name: "test-model" })],
    total: 4,
  });
  await expect(adapter.getFilterOptions()).resolves.toEqual({
    available_models: ["test-model"],
  });
  await expect(
    adapter.listDocuments({
      filters: { dateFrom: "2026-02-30" },
    }),
  ).rejects.toMatchObject({ code: "invalid_job_filters", status: 400 });
  await expect(
    adapter.listDocuments({
      filters: { dateFrom: "2026-07-11", dateTo: "2026-07-10" },
    }),
  ).rejects.toMatchObject({ code: "invalid_job_filters", status: 400 });
  await expect(adapter.listDocuments({ search: "isolated" })).resolves.toEqual({
    jobs: [],
    total: 4,
    status_counts: { awaiting_template: 0, queued: 1, processing: 1, completed: 1, failed: 1 },
    next_cursor: null,
    has_more: false,
  });
  await expect(adapter.listDocuments()).resolves.toMatchObject({
    jobs: expect.not.arrayContaining([expect.objectContaining({ job_id: "job_isolated" })]),
    total: 4,
  });
});

async function createSearchableJobs({ stateDirectory, workspaceId }: { stateDirectory: string; workspaceId: string }) {
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });

  await store.createTemplate({
    templateId: "tpl_invoices",
    name: "Invoices",
    description: null,
    fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });
  await store.createTemplate({
    templateId: "tpl_receipts",
    name: "Receipts",
    description: null,
    fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });

  for (const [jobId, templateId, sourceName, submittedAt] of [
    ["job_invoice", "tpl_invoices", "invoice-2026.pdf", "2026-07-08T12:00:00.000Z"],
    ["job_report", "tpl_invoices", "report.png", "2026-07-09T12:00:00.000Z"],
    ["job_receipt_failed", "tpl_receipts", "receipt.jpg", "2026-07-10T12:00:00.000Z"],
    ["job_completed", "tpl_invoices", "completed.png", "2026-07-11T12:00:00.000Z"],
  ]) {
    await store.createQueuedExtractionJob({
      jobId,
      templateId,
      templateVersion: 1,
      sourceFileKey: `workspaces/${workspaceId}/jobs/${jobId}/source.png`,
      sourceMimeType: "image/png",
      sourceName,
      sourceFilePageCount: null,
      submittedAt,
    });
  }

  await store.claimExtractionJobForProcessing({ jobId: "job_report", attempt: 1, claimedAt: "2026-07-10T12:01:00.000Z" });
  await store.failQueuedExtractionJob({
    jobId: "job_receipt_failed",
    failedAt: "2026-07-10T12:01:00.000Z",
    errorCode: "test_failure",
    errorMessage: "Test failure",
  });
  await store.claimExtractionJobForProcessing({
    jobId: "job_completed",
    attempt: 1,
    claimedAt: "2026-07-11T12:01:00.000Z",
  });
  await store.completeExtractionJob({
    jobId: "job_completed",
    attempt: 1,
    completedAt: "2026-07-11T12:02:00.000Z",
    modelName: "test-model",
    route: "test-route",
    results: [
      {
        field_id: "reference",
        status: "ok",
        answer: "COMPLETE",
        normalized_value: "COMPLETE",
        confidence: 1,
        evidence: null,
      },
    ],
  });
}

async function createIsolatedJob({ stateDirectory, workspaceId }: { stateDirectory: string; workspaceId: string }) {
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });

  await store.createTemplate({
    templateId: "tpl_isolated",
    name: "Isolated",
    description: null,
    fields: [{ id: "value", name: "Value", description: "Value", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });
  await store.createQueuedExtractionJob({
    jobId: "job_isolated",
    templateId: "tpl_isolated",
    templateVersion: 1,
    sourceFileKey: `workspaces/${workspaceId}/jobs/job_isolated/source.png`,
    sourceMimeType: "image/png",
    sourceName: "isolated.pdf",
    sourceFilePageCount: null,
    submittedAt: "2026-07-10T12:00:00.000Z",
  });
  await store.claimExtractionJobForProcessing({
    jobId: "job_isolated",
    attempt: 1,
    claimedAt: "2026-07-10T12:01:00.000Z",
  });
  await store.completeExtractionJob({
    jobId: "job_isolated",
    attempt: 1,
    completedAt: "2026-07-10T12:02:00.000Z",
    modelName: "isolated-model",
    route: "isolated-route",
    results: [
      {
        field_id: "value",
        status: "ok",
        answer: "ISOLATED",
        normalized_value: "ISOLATED",
        confidence: 1,
        evidence: null,
      },
    ],
  });
}
