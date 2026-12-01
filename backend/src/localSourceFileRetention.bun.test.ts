import { testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, createLocalWorkspaceProductStoreRegistry, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalSourceFileRetention } from "./testing/productRuntimeFixture";
import { expect } from "bun:test";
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

  const retention = createLocalSourceFileRetention({
    now: () => startedAt,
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
