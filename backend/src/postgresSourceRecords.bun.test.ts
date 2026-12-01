import { listRecoveryWorkspaces } from "./testing/extractionRunnerFixture";
import { expect, test } from "bun:test";
import { bindPostgresWorkspace, listPostgresSourceCleanupWorkspaces, postgresDatabase } from "./postgresConnection";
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
    sourceRetained: true, submittedAt, templateId: null, templateVersion: null,
  });

  expect(await listRecoveryWorkspaces(database.admin)).toEqual(["first"]);
  expect(await other.getProcessingSource(jobId)).toBeNull();
  expect(await sources.getProcessingSource(jobId)).toMatchObject({ source_retained: true, source_retained_remotely: false });
  expect(await sources.claimSourceFileCleanup(claim)).toBe(false);
  expect(await sources.countLocalRetainedOriginals()).toBe(1);
  await jobs.failQueuedExtractionJob({ jobId, failedAt: submittedAt, errorCode: "failed", errorMessage: "Failed" });

  expect(await listRecoveryWorkspaces(database.admin)).toEqual([]);

  const move = {
    ownerKind: "job" as const, ownerId: jobId, from: { objectKey: null, sourceFileKey }, objectKey: "retained",
  };

  expect(await sources.replaceRetainedOriginal({ ...move, from: { objectKey: null, sourceFileKey: "wrong.pdf" } })).toBe(false);
  expect(await sources.replaceRetainedOriginal(move)).toBe(true);
  expect(await sources.getRetainedOriginal(move)).toMatchObject({ source_file_key: null, retained_object_key: "retained", settled: true });
  expect(await sources.listRetainedOriginals({ limit: 1 })).toMatchObject([{ owner_id: jobId }]);
  expect(await sources.countLocalRetainedOriginals()).toBe(0);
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
