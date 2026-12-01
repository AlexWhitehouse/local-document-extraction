import { expect, test } from "bun:test";
import { createPostgresModelCostStore } from "./localModelCosts";
import { createPostgresMcpProductReceipts } from "./mcp/operations";
import { bindPostgresWorkspace, postgresDatabase } from "./postgresConnection";
import { processPostgresCostUpdates, retainDeletedPostgresCostDocument } from "./postgresCostProjection";
import { createPostgresExtractionQueueStore, deletePostgresExtractionJob } from "./postgresExtractionQueue";
import { createPostgresExtractionReadStore } from "./postgresExtractionReads";
import { createPostgresWorkspaceCostStore } from "./postgresWorkspaceCosts";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createWorkspaceModelCostStore } from "./workspaceModelCosts";
import { createPostgresWorkspaceTemplateStore, STARTER_INVOICE_FIELDS } from "./workspaceTemplates";

test("PostgreSQL projects Workspace Costs and retains deleted upload history", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);
  const jobs = createPostgresExtractionQueueStore(workspace);
  const reads = createPostgresExtractionReadStore(workspace);
  const costs = createPostgresWorkspaceCostStore(workspace, createWorkspaceModelCostStore(workspace).readSearchCosts);
  const calls = createPostgresModelCostStore(workspace);
  const templateId = "invoice";
  const jobId = "job";
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const range = { start: submittedAt, end: "2026-01-01T02:00:00.000Z", unit: "hour" } as const;

  await templates.createTemplate({ templateId, name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt });
  await jobs.createQueuedExtractionJob({
    jobId, templateId, templateVersion: 1, sourceFileKey: "source.pdf", sourceMimeType: "application/pdf",
    sourceName: "source_%.pdf", sourceFilePageCount: 2, submittedAt,
  });

  expect(await reads.listDocumentEntries({ search: "_%", limit: 2 })).toMatchObject([{ id: jobId, kind: "document" }]);
  expect(await reads.listDocumentEntries({ cursor: { createdAt: submittedAt, jobId: "document:job" }, limit: 2 })).toEqual([]);
  expect(await reads.listExtractionJobs({ dateFrom: "2026-01-01", limit: 1 })).toMatchObject([{ job_id: jobId }]);
  expect(await reads.getExtractionJobCounts()).toMatchObject({ total: 1, status_counts: { queued: 1 } });

  const claim = { jobId, attempt: 1, claimedAt: submittedAt };
  expect(await jobs.claimExtractionJobForProcessing(claim)).not.toBeNull();

  const observer = calls.modelCallObserver({
    ownerId: jobId, stage: "extraction", model: "model", configurationRevision: 1, now: () => submittedAt,
  });

  const receipt = await observer.started();
  await observer.finished(receipt, {
    cost: 0.4, currency: "USD", cost_source: "usage.cost", request_id: null,
    input_tokens: null, output_tokens: null, cached_input_tokens: null,
  });
  expect(await jobs.completeExtractionJob({ ...claim, completedAt: submittedAt, modelName: "model", route: "test", results: [] })).toBe(true);
  expect(await reads.getExtractionJobExports([jobId])).toMatchObject([{ job_id: jobId, template_name: "Invoice" }]);
  expect(await reads.getTemplateAssistantEvidence(jobId, 1024 * 128)).toMatchObject({ job_id: jobId });

  expect(await costs.processCostUpdates()).toBe(false);
  expect(await costs.getCostOverview(range)).toMatchObject({
    updating: false,
    totals: { documents: 1, pages: 2, fullyCostedDocuments: 1, costs: { total: { amount: 0.4 } } },
    samples: [{ id: jobId, weight: 1 }],
  });
  expect(await costs.listCostUploads({ ...range, sort: "perPage", kind: "single", search: "_%" })).toMatchObject({
    items: [{ id: jobId, deleted: false }],
  });
  expect(await costs.listCostUploads({ ...range, sort: "recent", kind: "all", search: "" })).toMatchObject({
    items: [{ id: jobId }],
  });

  await workspace.transaction((client) => deletePostgresExtractionJob(postgresDatabase(client), { jobId }, retainDeletedPostgresCostDocument));
  expect(await reads.getExtractionJob(jobId)).toBeNull();
  expect(await costs.getCostUpload(jobId)).toMatchObject({ deleted: true, children: [{ id: jobId, deleted: true }] });
  expect(await costs.listCostExport(range)).toMatchObject({ uploadCount: 1, uploads: [{ id: jobId, deleted: true }] });
});

test("Document export counts and reads results from the same PostgreSQL snapshot", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const jobs = createPostgresExtractionQueueStore(workspace);
  const reads = createPostgresExtractionReadStore(workspace);
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const jobId = "finishing";
  await createPostgresWorkspaceTemplateStore(workspace).createTemplate({
    templateId: "invoice", name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt,
  });
  await jobs.createQueuedExtractionJob({
    jobId, templateId: "invoice", templateVersion: 1, sourceFileKey: "source.pdf", sourceMimeType: "application/pdf",
    sourceName: "invoice.pdf", sourceFilePageCount: 1, submittedAt,
  });
  await admin.run(`
    INSERT INTO job_results (workspace_id, job_id, field_id, status, answer_json, created_at, updated_at)
    VALUES ('first', $1, 'vendor_name', 'ok', to_json(repeat('a', 32 * 1024 * 1024))::text, $2, $2)`,
  jobId, submittedAt);
  let exporting: ReturnType<typeof reads.getExtractionJobExports> | undefined;

  try {
    await admin.transaction(async (tx) => {
      // The size query does not touch source_files. Wait for the export's
      // later summary read before making the oversized result visible.
      await tx.run("LOCK TABLE source_files IN ACCESS EXCLUSIVE MODE");
      exporting = reads.getExtractionJobExports([jobId]);
      const deadline = performance.now() + 1_500;

      while (!await tx.get("SELECT 1 FROM pg_locks WHERE relation = 'source_files'::regclass AND NOT granted")) {
        if (performance.now() >= deadline) throw new Error("Export did not reach the summary read");
        await Bun.sleep(10);
      }

      await tx.run("UPDATE jobs SET status = 'completed' WHERE id = $1", jobId);
    });
    expect(await exporting).toEqual([]);
    await expect(reads.getExtractionJobExports([jobId])).rejects.toThrow("32 MiB export limit");
  } finally {
    await exporting?.catch(() => {});
  }
});

test("PostgreSQL MCP receipts and product mutations commit together", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);

  const template = {
    templateId: "invoice", name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS,
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  const run = (work: () => Promise<{ id: string }>) => workspace.transaction((client) =>
    createPostgresMcpProductReceipts(postgresDatabase(client)).runMcpProductOperation("operation", "hash", work),
  );

  await expect(run(async () => {
    await templates.createTemplate(template);
    throw new Error("interrupted");
  })).rejects.toThrow("interrupted");
  expect(await templates.getTemplate(template.templateId)).toBeNull();

  const result = { id: template.templateId };
  expect(await run(async () => {
    await templates.createTemplate(template);

    return result;
  })).toEqual(result);
  expect(await run(async () => { throw new Error("duplicate mutation"); })).toEqual(result);
});

test("Cost projection preserves a refresh requested after the dirty row was selected", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const writerWorkspace = bindPostgresWorkspace(database.pool, "first");
  const writer = createPostgresExtractionQueueStore(writerWorkspace);
  const jobId = "concurrent-cost";
  const submittedAt = "2026-01-01T00:00:00.000Z";

  await writer.createQueuedExtractionJob({
    jobId, templateId: null, templateVersion: null, sourceFileKey: "source.pdf", sourceMimeType: "application/pdf",
    sourceName: "source.pdf", sourceFilePageCount: 1, submittedAt,
  });

  const pending = await workspace.transaction(async (client) => {
    const db = postgresDatabase(client);

    return processPostgresCostUpdates({
      ...db,
      async run(sql, ...parameters) {
        if (sql.startsWith("DELETE FROM cost_dirty")) {
          await writerWorkspace.transaction((writerClient) =>
            postgresDatabase(writerClient).run("UPDATE jobs SET status = 'failed' WHERE id = $1", jobId),
          );
        }

        return db.run(sql, ...parameters);
      },
    });
  });

  expect(pending).toBe(true);
  expect(await workspace.transaction((client) => processPostgresCostUpdates(postgresDatabase(client)))).toBe(false);
});
