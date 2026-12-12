import { expect, test } from "bun:test";
import { createPostgresModelCostStore } from "./localModelCosts";
import { migratePostgresInstallation } from "./localPostgresMigrations";
import { createPostgresMcpProductReceipts } from "./mcp/operations";
import { bindPostgresWorkspace, postgresDatabase } from "./postgresConnection";
import { processPostgresCostUpdates, retainDeletedPostgresCostDocument } from "./postgresCostProjection";
import { createPostgresExtractionQueueStore, deletePostgresExtractionJob } from "./postgresExtractionQueue";
import { createPostgresExtractionReadStore } from "./postgresExtractionReads";
import { createPostgresWorkspaceCostStore } from "./postgresWorkspaceCosts";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { testInstallationSecrets } from "./testing/installationSecrets";
import { createPostgresWorkspaceTemplateStore, STARTER_INVOICE_FIELDS } from "./workspaceTemplates";

test("PostgreSQL projects Workspace Costs and retains deleted upload history", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);
  const jobs = createPostgresExtractionQueueStore(workspace);
  const reads = createPostgresExtractionReadStore(workspace);
  const costs = createPostgresWorkspaceCostStore(workspace);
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

test("a cost overview reads one snapshot while a projection refresh and a search receipt commit between its queries", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const jobs = createPostgresExtractionQueueStore(workspace);
  const costs = createPostgresWorkspaceCostStore(workspace);
  const calls = createPostgresModelCostStore(workspace);
  const jobId = "job";
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const range = { start: submittedAt, end: "2026-01-01T02:00:00.000Z", unit: "hour" } as const;

  async function charge(cost: number) {
    const observer = calls.modelCallObserver({
      ownerId: jobId, stage: "extraction", model: "model", configurationRevision: 1, now: () => submittedAt,
    });

    await observer.finished(await observer.started(), {
      cost, currency: "USD", cost_source: "usage.cost", request_id: null,
      input_tokens: null, output_tokens: null, cached_input_tokens: null,
    });
  }

  await createPostgresWorkspaceTemplateStore(workspace).createTemplate({
    templateId: "invoice", name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt,
  });
  await jobs.createQueuedExtractionJob({
    jobId, templateId: "invoice", templateVersion: 1, sourceFileKey: "source.pdf", sourceMimeType: "application/pdf",
    sourceName: "source.pdf", sourceFilePageCount: 1, submittedAt,
  });
  const claim = { jobId, attempt: 1, claimedAt: submittedAt };
  await jobs.claimExtractionJobForProcessing(claim);
  await charge(0.5);
  await jobs.completeExtractionJob({ ...claim, completedAt: submittedAt, modelName: "model", route: "test", results: [] });
  expect(await costs.processCostUpdates()).toBe(false);
  await charge(0.25);

  const before = {
    updating: true, pendingUploads: 1, totals: { costs: { total: { amount: 0.5 } } },
    samples: [{ id: jobId, costs: { total: { amount: 0.5 } } }], searches: { calls: 0 },
  };

  expect(await costs.getCostOverview(range)).toMatchObject(before);
  let reading: ReturnType<typeof costs.getCostOverview> | undefined;

  try {
    await admin.transaction(async (tx) => {
      await tx.run("SET LOCAL app.workspace_id = 'first'");
      // The overview reads samples after its metadata and buckets. Hold it there while the refresh commits.
      await tx.run("LOCK TABLE cost_documents IN ACCESS EXCLUSIVE MODE");
      reading = costs.getCostOverview(range);
      const deadline = performance.now() + 1_500;

      while (!await tx.get("SELECT 1 FROM pg_locks WHERE relation = 'cost_documents'::regclass AND NOT granted")) {
        if (performance.now() >= deadline) throw new Error("The overview did not reach the sample read");
        await Bun.sleep(10);
      }

      expect(await processPostgresCostUpdates(tx)).toBe(false);
      await tx.run(
        `INSERT INTO workspace_model_costs (id, purpose, model, configuration_revision, started_at, amount, currency, finished_at)
         VALUES ('search', 'search', 'model', 1, $1, 0.05, 'USD', $1)`,
        submittedAt,
      );
    });
    expect(await reading).toMatchObject(before);
  } finally {
    await reading?.catch(() => {});
  }

  expect(await costs.getCostOverview(range)).toMatchObject({
    updating: false, pendingUploads: 0, totals: { costs: { total: { amount: 0.75 } } },
    samples: [{ id: jobId, costs: { total: { amount: 0.75 } } }], searches: { calls: 1, costs: { amount: 0.05 } },
  });
});

test("migration 51 drops the hourly cost expression indexes and hourly reads stay correct", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const jobs = createPostgresExtractionQueueStore(workspace);
  const calls = createPostgresModelCostStore(workspace);
  const costs = createPostgresWorkspaceCostStore(workspace);
  const range = { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T02:00:00.000Z", unit: "hour" } as const;

  const hourlyIndexes = {
    cost_uploads_hour_total: "cost_uploads (workspace_id, substr(created_at,1,13),total_sort DESC,id DESC)",
    cost_uploads_hour_page: "cost_uploads (workspace_id, substr(created_at,1,13),page_sort DESC,id DESC)",
    cost_uploads_hour_kind_total: "cost_uploads (workspace_id, substr(created_at,1,13),is_multi,total_sort DESC,id DESC)",
    cost_uploads_hour_kind_page: "cost_uploads (workspace_id, substr(created_at,1,13),is_multi,page_sort DESC,id DESC)",
    cost_documents_hour_sample: "cost_documents (workspace_id, substr(created_at,1,13),eligible,sample_key,id)",
  };

  const costIndexes = async () => (await admin.all<{ name: string }>(
    `SELECT indexname AS name FROM pg_indexes
     WHERE schemaname = current_schema() AND tablename IN ('cost_uploads', 'cost_documents')`,
  )).map(({ name }) => name);

  await createPostgresWorkspaceTemplateStore(workspace).createTemplate({
    templateId: "invoice", name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: range.start,
  });

  for (const [jobId, submittedAt, cost] of [
    ["cheap", "2026-01-01T00:10:00.000Z", 0.1],
    ["dear", "2026-01-01T00:50:00.000Z", 0.3],
    ["later", "2026-01-01T01:00:00.000Z", 0.2],
  ] as const) {
    await jobs.createQueuedExtractionJob({
      jobId, templateId: "invoice", templateVersion: 1, sourceFileKey: `${jobId}.pdf`, sourceMimeType: "application/pdf",
      sourceName: `${jobId}.pdf`, sourceFilePageCount: 1, submittedAt,
    });
    const claim = { jobId, attempt: 1, claimedAt: submittedAt };
    await jobs.claimExtractionJobForProcessing(claim);
    const observer = calls.modelCallObserver({ ownerId: jobId, stage: "extraction", model: "model", configurationRevision: 1, now: () => submittedAt });
    await observer.finished(await observer.started(), {
      cost, currency: "USD", cost_source: "usage.cost", request_id: null, input_tokens: null, output_tokens: null, cached_input_tokens: null,
    });
    await jobs.completeExtractionJob({ ...claim, completedAt: submittedAt, modelName: "model", route: "test", results: [] });
  }

  expect(await costs.processCostUpdates()).toBe(false);

  // Restore the schema and migration ledger of an installation that v3.1.0 migrated.
  for (const [name, definition] of Object.entries(hourlyIndexes)) await admin.run(`CREATE INDEX ${name} ON ${definition}`);
  await admin.run("DELETE FROM installation_schema_migrations WHERE version = 51");
  expect(await costIndexes()).toEqual(expect.arrayContaining(Object.keys(hourlyIndexes)));

  await migratePostgresInstallation(database.url, database.secret, { MODEL_CREDENTIAL_KEY: testInstallationSecrets.MODEL_CREDENTIAL_KEY });
  const remaining = await costIndexes();
  expect(remaining.filter((name) => name in hourlyIndexes)).toEqual([]);
  expect(remaining).toEqual(expect.arrayContaining(["cost_uploads_total", "cost_uploads_kind_page", "cost_documents_sample"]));

  const overview = await costs.getCostOverview(range);
  expect(overview.buckets.map((bucket) => [bucket.key, bucket.documents, bucket.costs.total.amount])).toEqual([
    ["2026-01-01T00", 2, 0.4], ["2026-01-01T01", 1, 0.2],
  ]);
  expect(overview.samples.map((sample) => sample.id).sort()).toEqual(["cheap", "dear", "later"]);
  expect((await costs.listCostUploads({ ...range, sort: "total", kind: "all", search: "" })).items.map((item) => item.id))
    .toEqual(["dear", "later", "cheap"]);
  expect((await costs.listCostUploads({ ...range, start: "2026-01-01T01:00:00.000Z", sort: "perPage", kind: "single", search: "" }))
    .items.map((item) => item.id)).toEqual(["later"]);
});
