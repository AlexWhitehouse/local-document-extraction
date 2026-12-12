import { createOwnerWorkspace, createApiKeyRequest } from "./testing/localAuthTestClient";
import { createLocalWorkspaceProductStore } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";

import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

// @ts-expect-error The frontend's JavaScript sources are type-checked by its Vite build.
import { createDocumentRequestAdapter } from "../../frontend/src/features/documents/documentRequestAdapter.js";

test("the Document adapter traverses stable, opaque, search-bound job pages without duplicates", async () => {
  const { stateDirectory, auth, workspaceControl, user, workspace } = await createOwnerWorkspace("document-extraction-job-pagination-");

  const isolatedWorkspace = await workspaceControl.createWorkspace({ userId: user.id, name: "Isolated Workspace" });
  await createJobs({ stateDirectory, workspaceId: workspace.id });
  await createJobs({ stateDirectory, workspaceId: isolatedWorkspace.workspace_id, ids: ["job_999"] });
  const apiKey = (await workspaceControl.rotateApiKey({ workspaceId: workspace.id, userId: user.id })).api_key;
  const application = createLocalApplication({ auth, jobPageSize: 2, stateDirectory, workspaceControl });
  const adapter = createDocumentRequestAdapter({ request: createApiKeyRequest(application, apiKey) });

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

async function createJobs({
  stateDirectory,
  workspaceId,
  ids = ["job_1", "job_2", "job_3", "job_4", "job_5"],
}: {
  stateDirectory: string;
  workspaceId: string;
  ids?: string[];
}) {
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });

  await store.createTemplate({
    templateId: "tpl_invoice",
    name: "Invoice",
    description: null,
    fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });
  await store.createTemplate({
    templateId: "tpl_report",
    name: "Report",
    description: null,
    fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });

  for (const jobId of ids) {
    const isInvoice = ["job_1", "job_3", "job_5"].includes(jobId);
    await store.createQueuedExtractionJob({
      jobId,
      templateId: isInvoice ? "tpl_invoice" : "tpl_report",
      templateVersion: 1,
      sourceFileKey: `workspaces/${workspaceId}/jobs/${jobId}/source.png`,
      sourceMimeType: "image/png",
      sourceName: isInvoice ? `invoice-${jobId}.png` : `report-${jobId}.png`,
      sourceFilePageCount: null,
      submittedAt: "2026-07-10T12:00:00.000Z",
    });

    if (jobId === "job_1" || jobId === "job_3") {
      await store.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: "2026-07-10T12:01:00.000Z" });
    }

    if (jobId === "job_1") {
      await store.completeExtractionJob({
        jobId,
        attempt: 1,
        completedAt: "2026-07-10T12:02:00.000Z",
        modelName: "test",
        route: "test",
        results: [],
      });
    }

    if (jobId === "job_2") {
      await store.failQueuedExtractionJob({
        jobId,
        failedAt: "2026-07-10T12:02:00.000Z",
        errorCode: "test",
        errorMessage: "test",
      });
    }
  }
}
