import { listRecoveryWorkspaces } from "./testing/extractionRunnerFixture";
import { expect, test } from "bun:test";
import { bindPostgresWorkspace, postgresDatabase } from "./postgresConnection";
import { listPostgresSourceCleanupWorkspaces } from "./postgresWorkspaceErasure";
import { createPostgresExtractionQueueStore, deletePostgresExtractionJob } from "./postgresExtractionQueue";
import { createPostgresSourceRecordStore } from "./postgresSourceRecords";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

test("PostgreSQL Source cleanup retains the matching intent and serializes against active work", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first", "second");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const jobs = createPostgresExtractionQueueStore(workspace);
  const sources = createPostgresSourceRecordStore(workspace);
  const other = createPostgresSourceRecordStore(bindPostgresWorkspace(database.pool, "second"));
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const cleanedAt = "2026-01-01T00:02:00.000Z";
  const jobId = "job";
  const sourceFileKey = "source.pdf";
  const claim = { jobId, sourceFileKey, cleanedAt };
  await jobs.createQueuedExtractionJob({
    jobId, sourceFileKey, sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 1,
    sourceRetained: true, retainedObjectKey: "previous", submittedAt, templateId: null, templateVersion: null,
  });

  expect(await listRecoveryWorkspaces(database.admin)).toEqual(["first"]);
  expect(await other.getProcessingSource(jobId)).toBeNull();
  expect(await sources.getProcessingSource(jobId)).toMatchObject({ source_retained: true, source_retained_remotely: true });
  expect(await sources.claimSourceFileCleanup(claim)).toBe(false);
  await jobs.failQueuedExtractionJob({ jobId, failedAt: submittedAt, errorCode: "failed", errorMessage: "Failed" });

  expect(await listRecoveryWorkspaces(database.admin)).toEqual([]);

  const move = {
    ownerKind: "job" as const, ownerId: jobId, from: { objectKey: "previous" }, objectKey: "retained",
  };

  expect(await sources.replaceRetainedOriginal({ ...move, from: { objectKey: "wrong" } })).toBe(false);
  expect(await sources.replaceRetainedOriginal(move)).toBe(true);
  expect(await sources.getRetainedOriginal(move)).toMatchObject({ retained_object_key: "retained", settled: true });
  expect(await sources.listRetainedOriginals({ limit: 1 })).toMatchObject([{ owner_id: jobId }]);
  expect(await listPostgresSourceCleanupWorkspaces(database.url)).toEqual(["first"]);

  expect(await sources.claimSourceFileCleanup(claim)).toBe(true);
  await sources.releaseSourceFileCleanup({ ...claim, cleanedAt: submittedAt });
  expect(await sources.listRetainedTerminalSourceFiles({ failedBefore: cleanedAt })).toEqual([
    { job_id: jobId, source_file_key: sourceFileKey, retained_object_key: null },
  ]);
  await sources.releaseSourceFileCleanup(claim);
  expect(await sources.getRetainedSourceFile(jobId)).toMatchObject({ retained_object_key: "retained" });
  expect(await sources.claimSourceFileCleanup(claim)).toBe(true);
  await workspace.transaction((client) => deletePostgresExtractionJob(postgresDatabase(client), { jobId }));

  // A successful working-file unlink cannot acknowledge an intent for a retained object.
  expect(await sources.markSourceFileCleaned({ ...claim, retainedObjectKey: null })).toBe(false);
  expect(await sources.listRetainedTerminalSourceFiles({ failedBefore: cleanedAt })).toEqual([
    { job_id: jobId, source_file_key: sourceFileKey, retained_object_key: "retained" },
  ]);
  expect(await sources.markSourceFileCleaned({ ...claim, retainedObjectKey: "retained" })).toBe(true);
  expect(await sources.listRetainedTerminalSourceFiles({ failedBefore: cleanedAt })).toEqual([]);
  expect(await sources.getRetainedSourceFile(jobId)).toBeNull();
});

test("excluding one deletion intent still lists the other intents in the Workspace", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const jobs = createPostgresExtractionQueueStore(workspace);
  const sources = createPostgresSourceRecordStore(workspace);
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const cleanedAt = "2026-01-01T00:02:00.000Z";
  const sourceFileKey = "source.pdf";

  for (const jobId of ["failing", "healthy"]) {
    await jobs.createQueuedExtractionJob({
      jobId, sourceFileKey, sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 1,
      sourceRetained: true, retainedObjectKey: `${jobId}-original`, submittedAt, templateId: null, templateVersion: null,
    });
    await jobs.failQueuedExtractionJob({ jobId, failedAt: submittedAt, errorCode: "failed", errorMessage: "Failed" });
    expect(await sources.claimSourceFileCleanup({ jobId, sourceFileKey, cleanedAt })).toBe(true);
    await workspace.transaction((client) => deletePostgresExtractionJob(postgresDatabase(client), { jobId }));
  }

  expect(await sources.listRetainedTerminalSourceFiles({
    failedBefore: cleanedAt, exclude: [{ jobId: "failing", sourceFileKey }],
  })).toEqual([{ job_id: "healthy", source_file_key: sourceFileKey, retained_object_key: "healthy-original" }]);
});
