import { testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, createLocalWorkspaceProductStoreRegistry, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalSourceFileRetention } from "./testing/productRuntimeFixture";
import { expect, spyOn } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";

test("Source retention deletes completed and expired failed binaries but preserves durable jobs", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-source-retention-"), ["workspace_retention"]);
  const workspaceId = "workspace_retention";
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  await store.createTemplate({
    templateId: "template_retention", name: "Test", description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const sourceKeys = new Map<string, string>();

  try {
    for (const jobId of ["job_completed", "job_failed_old", "job_failed_recent", "job_queued"]) {
      const sourceFileKey = await sourceFiles.write({
        workspaceId,
        jobId,
        mimeType: "application/pdf",
        bytes: new Uint8Array([1, 2, 3]),
      });

      sourceKeys.set(jobId, sourceFileKey);
      await store.createQueuedExtractionJob({
        jobId,
        templateId: "template_retention",
        templateVersion: 1,
        sourceFileKey,
        sourceMimeType: "application/pdf",
        sourceName: `${jobId}.pdf`,
        sourceFilePageCount: 1,
        submittedAt: "2026-01-01T00:00:00.000Z",
      });
    }

    await store.failQueuedExtractionJob({
      jobId: "job_failed_old",
      failedAt: "2026-01-01T00:01:00.000Z",
      errorCode: "test",
      errorMessage: "old",
    });
    await store.failQueuedExtractionJob({
      jobId: "job_failed_recent",
      failedAt: "2026-01-10T00:01:00.000Z",
      errorCode: "test",
      errorMessage: "recent",
    });
    await store.claimExtractionJobForProcessing({
      jobId: "job_completed",
      attempt: 1,
      claimedAt: "2026-01-01T00:01:00.000Z",
    });
    await store.completeExtractionJob({
      jobId: "job_completed",
      attempt: 1,
      completedAt: "2026-01-01T00:02:00.000Z",
      modelName: "test-model",
      route: "test-route",
      results: [],
    });
  } finally {
    store.close();
  }

  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });

  const retention = createLocalSourceFileRetention({
    now: () => Date.parse("2026-01-12T00:00:00.000Z"),
    productStoreRegistry: registry,
    sourceFileStore: sourceFiles,
    stateDirectory,
  });

  try {
    await retention.run();
    await retention.run();
    expect(await sourceFiles.read(sourceKeys.get("job_completed")!, workspaceId)).toBeNull();
    expect(await sourceFiles.read(sourceKeys.get("job_failed_old")!, workspaceId)).toBeNull();
    expect(await sourceFiles.read(sourceKeys.get("job_failed_recent")!, workspaceId)).not.toBeNull();
    expect(await sourceFiles.read(sourceKeys.get("job_queued")!, workspaceId)).not.toBeNull();
    expect(retention.snapshot()).toMatchObject({ deleted: 2, failures: 0, runs: 2 });
  } finally {
    registry.closeAll();
  }

  const database = testProductQueries({ stateDirectory, workspaceId });

  try {
    expect(await database.get("SELECT COUNT(*)::integer AS count FROM jobs")).toEqual({ count: 4 });
    expect(await database.get("SELECT COUNT(*)::integer AS count FROM source_files WHERE deleted_at IS NOT NULL")).toEqual({
      count: 2,
    });
  } finally {

    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a cleanup claim interrupted before the file is deleted is finished by the next sweep", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-source-retention-crash-"), ["workspace_retention_crash"]);
  const workspaceId = "workspace_retention_crash";
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  await store.createTemplate({
    templateId: "template_retention", name: "Test", description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const jobId = "job_failed_interrupted";

  const sourceFileKey = await sourceFiles.write({
    workspaceId,
    jobId,
    mimeType: "application/pdf",
    bytes: new Uint8Array([1, 2, 3]),
  });

  try {
    await store.createQueuedExtractionJob({
      jobId,
      templateId: "template_retention",
      templateVersion: 1,
      sourceFileKey,
      sourceMimeType: "application/pdf",
      sourceName: "interrupted.pdf",
      sourceFilePageCount: 1,
      submittedAt: "2026-01-01T00:00:00.000Z",
    });
    await store.failQueuedExtractionJob({ jobId, failedAt: "2026-01-01T00:01:00.000Z", errorCode: "test", errorMessage: "old" });

    // The process stops after the claim commits and before the file is deleted.
    expect(await store.claimSourceFileCleanup({ jobId, sourceFileKey, cleanedAt: "2026-01-12T00:00:00.000Z" })).toBe(true);
  } finally {
    store.close();
  }

  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });

  const retention = createLocalSourceFileRetention({
    now: () => Date.parse("2026-01-13T00:00:00.000Z"),
    productStoreRegistry: registry,
    sourceFileStore: sourceFiles,
    stateDirectory,
  });

  try {
    expect(await sourceFiles.read(sourceFileKey, workspaceId)).not.toBeNull();
    await retention.run();
    expect(await sourceFiles.read(sourceFileKey, workspaceId)).toBeNull();
    expect(retention.snapshot()).toMatchObject({ deleted: 1, failures: 0 });
  } finally {
    registry.closeAll();
  }

  const database = testProductQueries({ stateDirectory, workspaceId });

  try {
    expect(await database.get("SELECT COUNT(*)::integer AS count FROM source_file_deletion_intents")).toEqual({ count: 0 });
    expect(await database.get("SELECT deleted_at FROM source_files WHERE job_id = $1", jobId)).toEqual({
      deleted_at: "2026-01-12T00:00:00.000Z",
    });
  } finally {

    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("interrupted working Source publications are reconciled by exact key after the late-write window", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "working-publication-"), ["workspace_publication"]);
  const workspaceId = "workspace_publication";
  const jobId = "job_retry";
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const lease = registry.acquire({ workspaceId })!;
  const { store } = lease;
  const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
  const objects = new Set(["committed"]);
  let failDelete = true;
  let clock = startedAt;

  const retention = createLocalSourceFileRetention({
    now: () => clock,
    productStoreRegistry: registry,
    sourceFileStore: {
      async delete(key) {
        if (key === "interrupted" && failDelete) throw new Error("storage unavailable");
        objects.delete(key);
      },
    },
    stateDirectory,
  });

  try {
    const at = new Date(startedAt).toISOString();

    for (const sourceFileKey of ["interrupted", "committed", "never-committed"]) {
      await store.prepareWorkingSourcePublication({ jobId, sourceFileKey });
    }

    await store.createTemplate({ templateId: "template", name: "Test", description: null, fields: [], createdAt: at });
    await store.createQueuedExtractionJob({
      jobId, templateId: "template", templateVersion: 1, sourceFileKey: "committed",
      sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 1, submittedAt: at,
    });
    expect(await store.commitWorkingSourcePublication({ jobId, sourceFileKey: "never-committed" })).toBe(false);
    expect(await store.commitWorkingSourcePublication({ jobId, sourceFileKey: "committed" })).toBe(true);

    // Even a worker with a clock far ahead cannot claim a publication before the database deadline.
    expect(await store.claimSourceFileCleanup({ jobId, sourceFileKey: "interrupted", cleanedAt: "2099-01-01T00:00:00.000Z" })).toBe(false);

    // An ambiguous PUT can arrive after an eager cleanup removed the key.
    await retention.run();
    objects.add("interrupted");
    await testProductQueries({ stateDirectory, workspaceId }).run(
      "UPDATE source_file_deletion_intents SET publication_expires_at = statement_timestamp() - interval '1 minute'",
    );
    await retention.run();
    expect(objects.has("interrupted")).toBe(true);
    failDelete = false;
    // The failed cleanup waits for its retry time.
    await retention.run();
    expect(objects.has("interrupted")).toBe(true);
    expect(retention.snapshot().backingOff).toBe(1);
    clock += 60_000;
    await retention.run();
    expect([...objects]).toEqual(["committed"]);
    expect(retention.snapshot().failures).toBe(1);
    expect((await store.getProcessingSource(jobId))?.source_file_key).toBe("committed");
  } finally {
    lease.release();
    registry.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a failing first page cannot starve a later Workspace, and failed Sources wait for their retry time", async () => {
  const workspaces = ["retention_a", "retention_b"];
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "source-retention-fairness-"), workspaces);
  const queries = (workspaceId: string) => testProductQueries({ stateDirectory, workspaceId });
  const attempts = new Map<string, number>();
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  let failing = true;
  let clock = Date.parse("2026-01-12T00:00:00.000Z");

  for (const [workspaceId, count] of [["retention_a", 600], ["retention_b", 2]] as const) {
    await queries(workspaceId).run(
      `WITH sources AS (
         INSERT INTO source_files (key, job_id, mime_type, page_count, created_at)
         SELECT 'key-' || i, 'job-' || lpad(i::text, 4, '0'), 'application/pdf', 1, '2026-01-01T00:00:00.000Z'
         FROM generate_series(1, $1) i RETURNING key, job_id
       )
       INSERT INTO jobs (id, status, source_file_key, source_mime_type, created_at, updated_at)
       SELECT job_id, 'completed', key, 'application/pdf', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z' FROM sources`,
      count,
    );
  }

  const retention = createLocalSourceFileRetention({
    now: () => clock,
    productStoreRegistry: registry,
    stateDirectory,
    sourceFileStore: {
      async delete(key, workspaceId) {
        const id = `${workspaceId}/${key}`;
        attempts.set(id, (attempts.get(id) ?? 0) + 1);

        if (failing && workspaceId === "retention_a") throw new Error("storage unavailable");
      },
    },
  });

  const cleaned = (workspaceId: string) =>
    queries(workspaceId).get("SELECT COUNT(*)::integer AS count FROM source_files WHERE deleted_at IS NOT NULL");

  try {
    // More than one full page fails in the first Workspace. Each Source is attempted once.
    await retention.run();
    expect(await cleaned("retention_b")).toEqual({ count: 2 });
    expect(await cleaned("retention_a")).toEqual({ count: 0 });
    expect(attempts.size).toBe(602);
    expect(Math.max(...attempts.values())).toBe(1);
    expect(retention.snapshot()).toMatchObject({ deleted: 2, failures: 600, backingOff: 600 });

    await retention.run();
    expect(retention.snapshot().failures).toBe(600);

    failing = false;
    clock += 60_000;
    await retention.run();
    expect(await cleaned("retention_a")).toEqual({ count: 600 });
    expect(retention.snapshot()).toMatchObject({ deleted: 602, failures: 600, backingOff: 0 });
  } finally {
    warnings.mockRestore();
    registry.closeAll();
  }
});
