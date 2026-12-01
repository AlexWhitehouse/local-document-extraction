import { testProductQueries, withTestProductDatabase, type TestProductLocation } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { JsonValue } from "../../shared/json";
import { indexedFieldValue, readPostgresSearchCatalog } from "./jobFieldValueIndex";
import type { FieldDefinition } from "./lib/types";
import type { PostgresDatabase } from "./postgresConnection";

type IndexRow = {
  job_id: string;
  field_id: string;
  data_type: string;
  value_state: string;
  text_value: string | null;
  num_value: number | null;
  date_value: string | null;
  bool_value: number | null;
};

const FIELDS: FieldDefinition[] = [
  { id: "reference", name: "Reference", description: "Reference", data_type: "string" },
  { id: "total", name: "Total", description: "Total", data_type: "number" },
  { id: "issued", name: "Issued", description: "Issued", data_type: "date" },
  { id: "paid", name: "Paid", description: "Paid", data_type: "boolean" },
  { id: "lines", name: "Lines", description: "Lines", data_type: "array<object>" },
];

type SeedResult = [fieldId: string, status: "ok" | "not_found" | "invalid_type" | "unreadable" | "error", answer: JsonValue, normalized: string | null];

async function seedCompletedJob(
  store: LocalWorkspaceProductStore,
  { jobId, templateId = "tpl", templateVersion = 1, createdAt, results }: { jobId: string; templateId?: string; templateVersion?: number; createdAt: string; results: SeedResult[] },
) {
  await store.createQueuedExtractionJob({
    jobId,
    templateId,
    templateVersion,
    sourceFileKey: `jobs/${jobId}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName: `${jobId}.pdf`,
    sourceFilePageCount: 1,
    submittedAt: createdAt,
  });
  await store.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: createdAt });

  return await store.completeExtractionJob({
    jobId,
    attempt: 1,
    completedAt: createdAt,
    modelName: "test-model",
    route: "test-route",
    results: results.map(([field_id, status, answer, normalized_value]) => ({
      field_id,
      status,
      answer,
      normalized_value,
      confidence: 1,
      evidence: null,
    })),
  });
}

async function withWorkspaceStore(run: (store: LocalWorkspaceProductStore, databasePath: TestProductLocation) => void | Promise<void>) {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-field-index-"), ["workspace"]);
  const databasePath = { stateDirectory, workspaceId: "workspace" };
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "workspace" });

  try {
    await store.createTemplate({ templateId: "tpl", name: "Invoices", description: null, fields: FIELDS, createdAt: "2026-03-01T00:00:00.000Z" });
    await run(store, databasePath);
  } finally {
    store.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

async function indexRows(databasePath: TestProductLocation): Promise<IndexRow[]> {
  const database = testProductQueries(databasePath);

  return await database.all<IndexRow>("SELECT job_id, field_id, data_type, value_state, text_value, num_value, date_value, bool_value FROM job_field_values ORDER BY job_id, field_id");
}

test("stored results map to distinct value states, keeping zero, false and empty apart from missing and invalid", () => {
  expect(indexedFieldValue("string", "ok", "ACME Ltd")).toMatchObject({ value_state: "value", text_value: "ACME Ltd", text_norm: "acme ltd" });
  expect(indexedFieldValue("string", "ok", "")).toMatchObject({ value_state: "empty", text_value: null });
  expect(indexedFieldValue("string", "ok", null)).toMatchObject({ value_state: "missing" });
  expect(indexedFieldValue("string", "not_found", null)).toMatchObject({ value_state: "missing" });
  expect(indexedFieldValue("string", "unreadable", "smudged")).toMatchObject({ value_state: "missing", text_value: null });
  expect(indexedFieldValue("number", "ok", "0")).toMatchObject({ value_state: "value", num_value: 0 });
  expect(indexedFieldValue("number", "ok", "not a number")).toMatchObject({ value_state: "invalid", num_value: null });
  expect(indexedFieldValue("number", "invalid_type", null)).toMatchObject({ value_state: "invalid" });
  expect(indexedFieldValue("number", "error", null)).toMatchObject({ value_state: "invalid" });
  expect(indexedFieldValue("boolean", "ok", "false")).toMatchObject({ value_state: "value", bool_value: 0 });
  expect(indexedFieldValue("boolean", "ok", "maybe")).toMatchObject({ value_state: "invalid" });
  expect(indexedFieldValue("date", "ok", "01/03/2026")).toMatchObject({ value_state: "value", date_value: "2026-03-01" });
  expect(indexedFieldValue("date", "ok", "31/02/2026")).toMatchObject({ value_state: "invalid", date_value: null });
  expect(indexedFieldValue("array<object>", "ok", null)).toBeNull();
  expect(indexedFieldValue("object", "ok", null)).toBeNull();
  expect(indexedFieldValue("array", "ok", null)).toBeNull();
});

test("completing a job indexes its scalar results in the same write, and deleting it removes them", async () => {
  await withWorkspaceStore(async (store, databasePath) => {
    expect(
      await seedCompletedJob(store, {
        jobId: "job_a",
        createdAt: "2026-03-02T00:00:00.000Z",
        results: [
          ["reference", "ok", "", ""],
          ["total", "ok", 0, "0"],
          ["issued", "ok", "31/02/2026", "31/02/2026"],
          ["paid", "ok", false, "false"],
          ["lines", "ok", [{ sku: "A" }], null],
        ],
      }),
    ).toBe(true);

    expect(await indexRows(databasePath)).toEqual([
      { job_id: "job_a", field_id: "issued", data_type: "date", value_state: "invalid", text_value: null, num_value: null, date_value: null, bool_value: null },
      { job_id: "job_a", field_id: "paid", data_type: "boolean", value_state: "value", text_value: null, num_value: null, date_value: null, bool_value: 0 },
      { job_id: "job_a", field_id: "reference", data_type: "string", value_state: "empty", text_value: null, num_value: null, date_value: null, bool_value: null },
      { job_id: "job_a", field_id: "total", data_type: "number", value_state: "value", text_value: null, num_value: 0, date_value: null, bool_value: null },
    ]);

    // A stale attempt neither completes the job nor writes index rows.
    await store.createQueuedExtractionJob({
      jobId: "job_stale",
      templateId: "tpl",
      templateVersion: 1,
      sourceFileKey: "jobs/job_stale/source.pdf",
      sourceMimeType: "application/pdf",
      sourceName: "stale.pdf",
      sourceFilePageCount: 1,
      submittedAt: "2026-03-03T00:00:00.000Z",
    });
    await store.claimExtractionJobForProcessing({ jobId: "job_stale", attempt: 2, claimedAt: "2026-03-03T00:00:00.000Z" });
    expect(
      await store.completeExtractionJob({
        jobId: "job_stale",
        attempt: 1,
        completedAt: "2026-03-03T00:01:00.000Z",
        modelName: "test-model",
        route: "test-route",
        results: [{ field_id: "reference", status: "ok", answer: "X", normalized_value: "X", confidence: 1, evidence: null }],
      }),
    ).toBe(false);
    expect((await indexRows(databasePath)).some((row) => row.job_id === "job_stale")).toBe(false);

    expect(await store.deleteExtractionJob({ jobId: "job_a" })).toMatchObject({ job_id: "job_a" });
    expect(await indexRows(databasePath)).toEqual([]);
  });
});

test("the catalogue lists active Templates' current fields with frequent short text values", async () => {
  await withWorkspaceStore(async (store) => {
    const long = "x".repeat(61);

    for (const [index, reference] of ["Acme", "ACME", "Globex", "Acme", long].entries()) {
      await seedCompletedJob(store, {
        jobId: `job_${index}`,
        createdAt: `2026-03-0${index + 1}T00:00:00.000Z`,
        results: [["reference", "ok", reference, reference]],
      });
    }

    await store.createTemplate({ templateId: "tpl_gone", name: "Gone", description: null, fields: FIELDS, createdAt: "2026-03-01T00:00:00.000Z" });
    await store.deleteTemplate({ templateId: "tpl_gone", deletedAt: "2026-03-02T00:00:00.000Z" });
    await store.updateTemplate({
      templateId: "tpl",
      fields: [FIELDS[0]!, { id: "total", name: "Amount", description: "Total", data_type: "string" }, FIELDS[4]!],
      updatedAt: "2026-03-09T00:00:00.000Z",
    });

    expect(await store.getSearchCatalog()).toEqual({
      templates: [
        {
          id: "tpl",
          name: "Invoices",
          current_version: 2,
          fields: [
            { field_id: "reference", name: "Reference", data_type: "string", type: "text", known_values: ["ACME", "Globex"] },
            { field_id: "total", name: "Amount", data_type: "string", type: "text", known_values: [] },
            { field_id: "lines", name: "Lines", data_type: "array<object>", type: null },
          ],
        },
      ],
      models: ["test-model"],
    });
    expect(await store.getSearchFields()).toEqual({
      templates: [
        {
          id: "tpl",
          name: "Invoices",
          current_version: 2,
          fields: [
            { field_id: "reference", name: "Reference", data_type: "string", type: "text" },
            { field_id: "total", name: "Amount", data_type: "string", type: "text" },
            { field_id: "lines", name: "Lines", data_type: "array<object>", type: null },
          ],
        },
      ],
    });
  });
});

test("the catalogue can limit its recent jobs using the completion-order index", async () => {
  await withWorkspaceStore(async (_store, location) => {
    await withTestProductDatabase(location, async (db) => {
      // Make the available plan visible on the empty test schema.
      await db.run("SET LOCAL enable_seqscan = off");
      const plans: string[] = [];

      const explain: PostgresDatabase["all"] = async (sql, ...parameters) => {
        if (sql.includes("FROM ranked")) {
          const rows = await db.all<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`, ...parameters);
          plans.push(...rows.map((row) => row["QUERY PLAN"]));
        }

        return db.all(sql, ...parameters);
      };

      await readPostgresSearchCatalog({ ...db, all: explain });
      expect(plans.join("\n")).toMatch(/Limit\n\s+->\s+Index Only Scan using idx_jobs_completed_id/);
    });
  });
});

test("retrying moves failed jobs to the queue on the current version and reports why others were skipped", async () => {
  await withWorkspaceStore(async (store) => {
    const queue = async (jobId: string, templateId = "tpl") =>
      await store.createQueuedExtractionJob({
        jobId,
        templateId,
        templateVersion: 1,
        sourceFileKey: `jobs/${jobId}/source.pdf`,
        sourceMimeType: "application/pdf",
        sourceName: `${jobId}.pdf`,
        sourceFilePageCount: 1,
        submittedAt: "2026-03-02T00:00:00.000Z",
      });

    await queue("job_failed");

    for (const attempt of [1, 2, 3]) {
      await store.claimExtractionJobForProcessing({ jobId: "job_failed", attempt, claimedAt: "2026-03-02T00:00:00.000Z" });

      if (attempt < 3)
        await store.requeueExtractionJob({
          jobId: "job_failed",
          attempt,
          requeuedAt: "2026-03-02T00:00:00.000Z",
          errorCode: "model_gateway_retry",
          errorMessage: "Busy",
          retryDelayMs: 0,
        });
    }

    await store.failExtractionJob({ jobId: "job_failed", attempt: 3, failedAt: "2026-03-02T00:01:00.000Z", errorCode: "retry_exhausted", errorMessage: "Busy" });
    await store.createTemplate({ templateId: "tpl_gone", name: "Gone", description: null, fields: FIELDS, createdAt: "2026-03-01T00:00:00.000Z" });
    await queue("job_orphan", "tpl_gone");
    await store.failQueuedExtractionJob({ jobId: "job_orphan", failedAt: "2026-03-02T00:00:00.000Z", errorCode: "x", errorMessage: "x" });
    await store.deleteTemplate({ templateId: "tpl_gone", deletedAt: "2026-03-03T00:00:00.000Z" });
    await queue("job_queued");
    await store.updateTemplate({ templateId: "tpl", fields: FIELDS.slice(0, 2), updatedAt: "2026-03-04T00:00:00.000Z" });

    expect(
      await store.retryFailedExtractionJobs({
        jobIds: ["job_failed", "job_orphan", "job_queued", "job_missing"],
        retriedAt: "2026-03-05T00:00:00.000Z",
      }),
    ).toEqual({
      retried: [{ job_id: "job_failed", template_id: "tpl", template_version: 2, attempt: 1 }],
      skipped: [
        { job_id: "job_orphan", reason: "template_unavailable" },
        { job_id: "job_queued", reason: "not_failed" },
        { job_id: "job_missing", reason: "not_found" },
      ],
      reopened_packet_ids: [],
    });

    expect(await store.getExtractionJobSummary("job_failed")).toMatchObject({
      status: "queued",
      template_version: 2,
      error_code: null,
      error_message: null,
      current_attempt: 0,
      updated_at: "2026-03-05T00:00:00.000Z",
    });
    expect((await store.getExtractionJobCounts()).status_counts).toMatchObject({ queued: 2, failed: 1 });

    // Recovery keeps the retried job instead of exhausting its earlier attempts, and the claim succeeds.
    expect(
      await store.recoverExtractionJobs({ maxAttempts: 3, recoveredAt: "2026-03-05T00:00:00.000Z", staleProcessingBefore: "2026-03-01T00:00:00.000Z" }),
    ).toContainEqual({ job_id: "job_failed", template_id: "tpl", template_version: 2, attempt: 1 });
    expect(
      await store.claimExtractionJobForProcessing({ jobId: "job_failed", attempt: 1, claimedAt: "2026-03-05T00:00:01.000Z" }),
    ).toMatchObject({ template_version: 2, fields: FIELDS.slice(0, 2).map(({ id, name, description, data_type }) => ({ id, name, description, data_type })) });
  });
});
