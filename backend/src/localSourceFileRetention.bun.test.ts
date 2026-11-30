import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { createLocalSourceFileRetention } from "./localSourceFileRetention";
import { createLocalSourceFileStore } from "./testing/localSourceFileStore";
import { createLocalWorkspaceProductStore } from "./localWorkspaceProductStore";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";

test("Source retention deletes completed and expired failed binaries but preserves durable jobs", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-source-retention-"));
  const workspaceId = "workspace_retention";
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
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
      store.createQueuedExtractionJob({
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

    store.failQueuedExtractionJob({
      jobId: "job_failed_old",
      failedAt: "2026-01-01T00:01:00.000Z",
      errorCode: "test",
      errorMessage: "old",
    });
    store.failQueuedExtractionJob({
      jobId: "job_failed_recent",
      failedAt: "2026-01-10T00:01:00.000Z",
      errorCode: "test",
      errorMessage: "recent",
    });
    store.claimExtractionJobForProcessing({
      jobId: "job_completed",
      attempt: 1,
      claimedAt: "2026-01-01T00:01:00.000Z",
    });
    store.completeExtractionJob({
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
    expect(await sourceFiles.read(sourceKeys.get("job_completed")!)).toBeNull();
    expect(await sourceFiles.read(sourceKeys.get("job_failed_old")!)).toBeNull();
    expect(await sourceFiles.read(sourceKeys.get("job_failed_recent")!)).not.toBeNull();
    expect(await sourceFiles.read(sourceKeys.get("job_queued")!)).not.toBeNull();
    expect(retention.snapshot()).toMatchObject({ deleted: 2, failures: 0, runs: 2 });
  } finally {
    registry.closeAll();
  }

  const database = new Database(join(stateDirectory, "data", "workspaces", `${workspaceId}.sqlite`));

  try {
    expect(database.query("SELECT COUNT(*) AS count FROM jobs").get()).toEqual({ count: 4 });
    expect(database.query("SELECT COUNT(*) AS count FROM source_files WHERE deleted_at IS NOT NULL").get()).toEqual({
      count: 2,
    });
  } finally {
    database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a cleanup claim interrupted before the file is deleted is finished by the next sweep", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-source-retention-crash-"));
  const workspaceId = "workspace_retention_crash";
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const jobId = "job_failed_interrupted";

  const sourceFileKey = await sourceFiles.write({
    workspaceId,
    jobId,
    mimeType: "application/pdf",
    bytes: new Uint8Array([1, 2, 3]),
  });

  try {
    store.createQueuedExtractionJob({
      jobId,
      templateId: "template_retention",
      templateVersion: 1,
      sourceFileKey,
      sourceMimeType: "application/pdf",
      sourceName: "interrupted.pdf",
      sourceFilePageCount: 1,
      submittedAt: "2026-01-01T00:00:00.000Z",
    });
    store.failQueuedExtractionJob({ jobId, failedAt: "2026-01-01T00:01:00.000Z", errorCode: "test", errorMessage: "old" });

    // The process stops after the claim commits and before the file is deleted.
    expect(store.claimSourceFileCleanup({ jobId, sourceFileKey, cleanedAt: "2026-01-12T00:00:00.000Z" })).toBe(true);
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
    expect(await sourceFiles.read(sourceFileKey)).not.toBeNull();
    await retention.run();
    expect(await sourceFiles.read(sourceFileKey)).toBeNull();
    expect(retention.snapshot()).toMatchObject({ deleted: 1, failures: 0 });
  } finally {
    registry.closeAll();
  }

  const database = new Database(join(stateDirectory, "data", "workspaces", `${workspaceId}.sqlite`));

  try {
    expect(database.query("SELECT COUNT(*) AS count FROM source_file_deletion_intents").get()).toEqual({ count: 0 });
    expect(database.query("SELECT deleted_at FROM source_files WHERE job_id = ?").get(jobId)).toEqual({
      deleted_at: "2026-01-12T00:00:00.000Z",
    });
  } finally {
    database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("interrupted working Source publications are reconciled by exact key after the late-write window", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "working-publication-"));
  const workspaceId = "workspace_publication";
  const jobId = "job_retry";
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const lease = registry.acquire({ workspaceId, mode: "create" })!;
  const { store } = lease;
  const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
  let now = startedAt;
  const objects = new Set(["committed"]);
  let failDelete = true;

  const retention = createLocalSourceFileRetention({
    now: () => now,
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
    const at = new Date(now).toISOString();

    for (const sourceFileKey of ["interrupted", "committed", "never-committed"]) {
      store.prepareWorkingSourcePublication({ jobId, sourceFileKey, startedAt: at });
    }

    store.createQueuedExtractionJob({
      jobId, templateId: "template", templateVersion: 1, sourceFileKey: "committed",
      sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 1, submittedAt: at,
    });
    expect(store.commitWorkingSourcePublication({ jobId, sourceFileKey: "never-committed", committedAt: at })).toBe(false);
    expect(store.commitWorkingSourcePublication({ jobId, sourceFileKey: "committed", committedAt: at })).toBe(true);

    // An ambiguous PUT can arrive after an eager cleanup removed the key.
    await retention.run();
    objects.add("interrupted");
    now += 16 * 60_000;
    await retention.run();
    expect(objects.has("interrupted")).toBe(true);
    failDelete = false;
    await retention.run();
    expect([...objects]).toEqual(["committed"]);
    expect(retention.snapshot().failures).toBe(1);
    expect(store.getProcessingSource(jobId)?.source_file_key).toBe("committed");
  } finally {
    lease.release();
    registry.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
