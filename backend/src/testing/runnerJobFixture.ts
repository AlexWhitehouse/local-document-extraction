import type { LocalSourceFileStore } from "../sourceFileStore";
import type { LocalWorkspaceProductStore } from "./productDatabaseFixture";

export function createRunnerInvoice(store: LocalWorkspaceProductStore, field: "total" | "number", createdAt = "2026-07-09T12:00:00.000Z") {
  return store.createTemplate({
    templateId: "tpl_invoice",
    name: "Invoice",
    description: "Extract invoice details.",
    fields: [field === "total"
      ? { id: "total_amount", name: "Total Amount", description: "Invoice total.", data_type: "number" }
      : { id: "invoice_number", name: "Invoice Number", description: "Unique invoice identifier.", data_type: "string" }],
    createdAt,
  });
}

export async function queueRunnerJob(
  store: LocalWorkspaceProductStore,
  workspaceId: string,
  jobId: string,
  { sourceFiles, sourceName = "invoice.png", templateId = "tpl_invoice", submittedAt = "2026-07-09T12:01:00.000Z", missingKey }: {
    sourceFiles?: LocalSourceFileStore;
    sourceName?: string;
    templateId?: string;
    submittedAt?: string;
    missingKey?: string;
  } = {},
) {
  const sourceFileKey = sourceFiles
    ? await sourceFiles.write({ workspaceId, jobId, mimeType: "image/png", bytes: new Uint8Array([137, 80, 78, 71]) })
    : missingKey ?? `workspaces/${workspaceId}/jobs/${jobId}/source.png`;

  await store.createQueuedExtractionJob({
    jobId, templateId, templateVersion: 1, sourceFileKey, sourceMimeType: "image/png",
    sourceName, sourceFilePageCount: null, submittedAt,
  });

  return {
    sourceFileKey,
    job: { job_id: jobId, workspace_id: workspaceId, template_id: templateId, template_version: 1, enqueued_at: submittedAt },
  };
}
