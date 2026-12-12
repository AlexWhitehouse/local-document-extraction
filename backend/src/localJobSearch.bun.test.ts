import { queueRunnerJob } from "./testing/runnerJobFixture";
import { createOwnerWorkspace, createApiKeyRequest } from "./testing/localAuthTestClient";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";

import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

// @ts-expect-error The frontend's JavaScript sources are type-checked by its Vite build.
import { createDocumentRequestAdapter } from "../../frontend/src/features/documents/documentRequestAdapter.js";

const submittedAt = "2026-07-10T12:00:00.000Z";

const claimedAt = "2026-07-10T12:01:00.000Z";

const completedAt = "2026-07-10T12:02:00.000Z";

async function listingFixture(jobPageSize?: number) {
  const { stateDirectory, auth, workspaceControl, user, workspace } = await createOwnerWorkspace("document-extraction-job-listing-");
  const { workspace_id: isolatedId } = await workspaceControl.createWorkspace({ userId: user.id, name: "Isolated Workspace" });
  const isolated = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: isolatedId });
  await createTemplate(isolated, "Isolated");
  await queueRunnerJob(isolated, isolatedId, "job_999", { templateId: "tpl_isolated", sourceName: "report-job_999.png", submittedAt });
  await queueRunnerJob(isolated, isolatedId, "job_isolated", { templateId: "tpl_isolated", sourceName: "isolated.pdf", submittedAt });
  await complete(isolated, "job_isolated", "isolated-model", "ISOLATED");

  const apiKey = (await workspaceControl.rotateApiKey({ workspaceId: workspace.id, userId: user.id })).api_key;
  const application = createLocalApplication({ auth, jobPageSize, stateDirectory, workspaceControl });
  const adapter = createDocumentRequestAdapter({ request: createApiKeyRequest(application, apiKey) });
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: workspace.id });

  return { adapter, store, workspaceId: workspace.id };
}

function createTemplate(store: LocalWorkspaceProductStore, name: string) {
  return store.createTemplate({
    templateId: `tpl_${name.toLowerCase()}`,
    name,
    description: null,
    fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
    createdAt: submittedAt,
  });
}

async function complete(store: LocalWorkspaceProductStore, jobId: string, modelName: string, answer?: string, date = "2026-07-10") {
  await store.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: `${date}T12:01:00.000Z` });
  await store.completeExtractionJob({
    jobId, attempt: 1, completedAt: `${date}T12:02:00.000Z`, modelName, route: "test-route",
    results: answer ? [{ field_id: "reference", status: "ok", answer, normalized_value: answer, confidence: 1, evidence: null }] : [],
  });
}

test("the Document adapter searches one Workspace's stable job metadata and returns its unfiltered total", async () => {
  const { adapter, store, workspaceId } = await listingFixture();
  await createTemplate(store, "Invoices");
  await createTemplate(store, "Receipts");

  for (const [jobId, templateId, sourceName, createdAt] of [
    ["job_invoice", "tpl_invoices", "invoice-2026.pdf", "2026-07-08T12:00:00.000Z"],
    ["job_report", "tpl_invoices", "report.png", "2026-07-09T12:00:00.000Z"],
    ["job_receipt_failed", "tpl_receipts", "receipt.jpg", "2026-07-10T12:00:00.000Z"],
    ["job_completed", "tpl_invoices", "completed.png", "2026-07-11T12:00:00.000Z"],
  ]) {
    await queueRunnerJob(store, workspaceId, jobId, { templateId, sourceName, submittedAt: createdAt });
  }

  await store.claimExtractionJobForProcessing({ jobId: "job_report", attempt: 1, claimedAt });
  await store.failQueuedExtractionJob({ jobId: "job_receipt_failed", failedAt: claimedAt, errorCode: "test_failure", errorMessage: "Test failure" });
  await complete(store, "job_completed", "test-model", "COMPLETE", "2026-07-11");

  await expect(adapter.listDocuments({ search: "invoice" })).resolves.toMatchObject({
    jobs: expect.arrayContaining([
      expect.objectContaining({ job_id: "job_invoice", source_name: "invoice-2026.pdf" }),
    ]),
    total: 4,
  });

  for (const [query, expected] of [
    [{ search: "job_report" }, { job_id: "job_report" }],
    [{ search: "tpl_receipts" }, { job_id: "job_receipt_failed", template_id: "tpl_receipts" }],
    [{ search: "failed" }, { job_id: "job_receipt_failed", status: "failed" }],
    [{ filters: { dateFrom: "2026-07-10", dateTo: "2026-07-10" } }, { job_id: "job_receipt_failed" }],
    [{ filters: { model: "test-model" } }, { job_id: "job_completed", model_name: "test-model" }],
  ] as const) {
    await expect(adapter.listDocuments(query)).resolves.toMatchObject({ jobs: [expect.objectContaining(expected)], total: 4 });
  }

  await expect(adapter.getFilterOptions()).resolves.toEqual({ available_models: ["test-model"] });

  for (const filters of [{ dateFrom: "2026-02-30" }, { dateFrom: "2026-07-11", dateTo: "2026-07-10" }]) {
    await expect(adapter.listDocuments({ filters })).rejects.toMatchObject({ code: "invalid_job_filters", status: 400 });
  }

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

test("the Document adapter traverses stable, opaque, search-bound job pages without duplicates", async () => {
  const { adapter, store, workspaceId } = await listingFixture(2);
  await createTemplate(store, "Invoice");
  await createTemplate(store, "Report");

  for (const [jobId, kind] of [
    ["job_1", "invoice"], ["job_2", "report"], ["job_3", "invoice"], ["job_4", "report"], ["job_5", "invoice"],
  ]) {
    await queueRunnerJob(store, workspaceId, jobId, { templateId: `tpl_${kind}`, sourceName: `${kind}-${jobId}.png`, submittedAt });
  }

  await complete(store, "job_1", "test");
  await store.failQueuedExtractionJob({ jobId: "job_2", failedAt: completedAt, errorCode: "test", errorMessage: "test" });
  await store.claimExtractionJobForProcessing({ jobId: "job_3", attempt: 1, claimedAt });

  const firstPage = await adapter.listDocuments();
  const statusCounts = { awaiting_template: 0, queued: 2, processing: 1, completed: 1, failed: 1 };
  expect(firstPage.status_counts).toEqual(statusCounts);
  expect(firstPage).toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_5" }), expect.objectContaining({ job_id: "job_4" })],
    total: 5,
    has_more: true,
  });
  expect(firstPage.next_cursor).toEqual(expect.any(String));
  const repeatedFirstPage = await adapter.listDocuments();
  expect(repeatedFirstPage).toEqual(firstPage);

  const secondPage = await adapter.listDocuments({ cursor: firstPage.next_cursor });
  expect(secondPage.status_counts).toEqual(statusCounts);
  expect(secondPage).toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_3" }), expect.objectContaining({ job_id: "job_2" })],
    total: 5,
    has_more: true,
  });
  const finalPage = await adapter.listDocuments({ cursor: secondPage.next_cursor });
  expect(finalPage).toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_1" })],
    total: 5,
    has_more: false,
    next_cursor: null,
  });

  const filteredFirstPage = await adapter.listDocuments({ search: "invoice" });
  expect(filteredFirstPage.status_counts).toEqual(statusCounts);
  expect(filteredFirstPage).toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_5" }), expect.objectContaining({ job_id: "job_3" })],
    total: 5,
    has_more: true,
  });

  const filteredFinalPage = await adapter.listDocuments({
    search: "invoice",
    cursor: filteredFirstPage.next_cursor,
  });

  expect(filteredFinalPage).toMatchObject({
    jobs: [expect.objectContaining({ job_id: "job_1" })],
    total: 5,
    has_more: false,
  });
  await expect(
    adapter.listDocuments({ search: "report", cursor: filteredFirstPage.next_cursor }),
  ).rejects.toMatchObject({ code: "invalid_cursor", status: 400 });

  const dateFilteredFirstPage = await adapter.listDocuments({
    filters: { dateFrom: "2026-07-10" },
  });

  expect(dateFilteredFirstPage).toMatchObject({ has_more: true });
  await expect(
    adapter.listDocuments({
      cursor: dateFilteredFirstPage.next_cursor,
      filters: { dateFrom: "2026-07-10" },
    }),
  ).resolves.toMatchObject({ has_more: true });
  await expect(adapter.listDocuments({ cursor: dateFilteredFirstPage.next_cursor })).rejects.toMatchObject({
    code: "invalid_cursor",
    status: 400,
  });
  await expect(adapter.listDocuments({ cursor: "not-a-valid-cursor" })).rejects.toMatchObject({
    code: "invalid_cursor",
    status: 400,
  });
  await adapter.deleteDocument("job_1");
  await expect(adapter.getDocumentCounts()).resolves.toEqual({
    total: 4,
    status_counts: { ...statusCounts, completed: 0 },
  });
});
