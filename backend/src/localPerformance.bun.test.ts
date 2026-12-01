import { testProductQueries, withTestProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";

import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm, mkdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createLocalResourceController } from "./localResourceController";
import { createLocalExtractionQueue } from "./localExtractionQueue";
import { createLocalSourceFileStore } from "./testing/localSourceFileStore";

test("indexed search preserves literal substring semantics, lifecycle updates and deletion", async () => {
  const dir = await createTestProductDirectory(join(tmpdir(), "extraction-search-index-"), ["test"]);
  const store = createLocalWorkspaceProductStore({ stateDirectory: dir, workspaceId: "test" });
  await store.createTemplate({
    templateId: "tpl_test", name: "Test", description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: "2026-09-04T12:00:00.000Z",
  });

  const names = [
    "Invoice 100%_paid\\today.pdf",
    'say "hello".pdf',
    "école 中文文档.pdf",
    "QUEUED-REPORT.pdf",
    "nothing.pdf",
  ];

  try {
    for (const [i, name] of names.entries()) {
      await store.createQueuedExtractionJob({
        jobId: `job_${i}`,
        templateId: "tpl_test",
        templateVersion: 1,
        sourceFileKey: `source_${i}`,
        sourceMimeType: "application/pdf",
        sourceName: name,
        sourceFilePageCount: 1,
        submittedAt: "2026-09-04T12:00:00.000Z",
      });
    }

    const db = testProductQueries({ stateDirectory: dir, workspaceId: "test" });

    for (const search of [
      "invoice",
      "100%_",
      "_paid\\",
      '"hello"',
      "école",
      "中文文",
      "qu",
      "%",
      "_",
      "\\",
      "jOb_1",
      "tpl_test",
      "does not exist",
      " OR ",
      '"',
    ]) {
      const term = search.trim().toLowerCase();
      const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;

      const expected = await db.all<{ id: string }>(`SELECT id FROM jobs WHERE LOWER(COALESCE(source_name, '')) LIKE $1 ESCAPE '\\' OR LOWER(id) LIKE $2 ESCAPE '\\' OR LOWER(template_id) LIKE $3 ESCAPE '\\' OR LOWER(status) LIKE $4 ESCAPE '\\' ORDER BY created_at DESC, id DESC`, pattern, pattern, pattern, pattern);

      expect((await store.listExtractionJobs({ search })).map((job) => job.job_id)).toEqual(expected.map((row) => row.id));
    }

    await store.failQueuedExtractionJob({
      jobId: "job_0",
      failedAt: "2026-09-04T12:01:00.000Z",
      errorCode: "test",
      errorMessage: "test",
    });
    expect((await store.listExtractionJobs({ search: "failed" })).map((job) => job.job_id)).toEqual(["job_0"]);
    expect(await store.listExtractionJobs({ search: "queued" })).toHaveLength(4);
    expect((await store.getExtractionJobCounts()).total).toBe(5);
    await store.deleteExtractionJob({ jobId: "job_0" });
    expect(await store.listExtractionJobs({ search: "invoice" })).toEqual([]);
    expect((await store.getExtractionJobCounts()).total).toBe(4);
    await withTestProductDatabase({ stateDirectory: dir, workspaceId: "test" }, async (transaction) => {
      await transaction.run("DELETE FROM jobs");
      expect((await store.getExtractionJobCounts()).total).toBe(4); // separate connection cannot see an uncommitted transaction
    });
    expect((await store.getExtractionJobCounts()).total).toBe(0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the diagnostic Source inventory walks the Source tree far less often than storage sampling", async () => {
  const dir = await createTestProductDirectory(join(tmpdir(), "extraction-source-inventory-"));
  await mkdir(join(dir, "scratch/source-cache"), { recursive: true });
  await writeFile(join(dir, "scratch/source-cache", "first"), new Uint8Array(10));
  const queue = createLocalExtractionQueue();
  let clock = Date.parse("2026-09-04T12:00:00.000Z");

  const controller = createLocalResourceController({
    stateDirectory: dir,
    diskReserveBytes: 0,
    now: () => clock,
    setPermits() {},
    getQueueSnapshot: queue.snapshot,
    sourceInventoryIntervalMs: 15 * 60_000,
  });

  try {
    await controller.sampleNow();
    expect(controller.snapshot().disk).toMatchObject({ sourceBytes: 10 });
    await writeFile(join(dir, "scratch/source-cache", "second"), new Uint8Array(20));
    clock += 61_000;
    await controller.sampleNow();
    expect(controller.snapshot().disk).toMatchObject({ sourceBytes: 10 });
    clock += 15 * 60_000;
    await controller.sampleNow();
    expect(controller.snapshot().disk.sourceBytes).toBe(30);
  } finally {
    controller.stop();
    await queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("admission samples free disk without scanning Source history", async () => {
  const dir = await createTestProductDirectory(join(tmpdir(), "extraction-admission-sampling-"));
  await mkdir(join(dir, "scratch/source-cache"), { recursive: true });
  await writeFile(join(dir, "scratch/source-cache", "source"), new Uint8Array(123));
  const queue = createLocalExtractionQueue();

  const controller = createLocalResourceController({
    stateDirectory: dir,
    diskReserveBytes: 0,
    setPermits() {},
    getQueueSnapshot: queue.snapshot,
  });

  try {
    expect(await controller.canReserveSubmission({ requestBytes: 1, reservedBytes: 0 })).toBe(true);
    expect(controller.snapshot().disk.availableBytes).toBeGreaterThan(0);
    expect(controller.snapshot().disk.sourceBytes).toBe(0);
    await controller.sampleNow();
    expect(controller.snapshot().disk.sourceBytes).toBe(123);
  } finally {
    controller.stop();
    await queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("recovery preserves actively owned attempts while recovering abandoned work", async () => {
  const dir = await createTestProductDirectory(join(tmpdir(), "extraction-active-recovery-"), ["test"]);
  const store = createLocalWorkspaceProductStore({ stateDirectory: dir, workspaceId: "test" });
  await store.createTemplate({
    templateId: "tpl", name: "Test", description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: "2026-09-04T12:00:00.000Z",
  });

  try {
    for (const id of ["active", "abandoned"]) {
      await store.createQueuedExtractionJob({
        jobId: id,
        templateId: "tpl",
        templateVersion: 1,
        sourceFileKey: id,
        sourceMimeType: "image/png",
        sourceName: null,
        sourceFilePageCount: null,
        submittedAt: "2026-09-04T12:00:00.000Z",
      });
      await store.claimExtractionJobForProcessing({ jobId: id, attempt: 1, claimedAt: "2026-09-04T12:00:00.000Z" });
    }

    const recovered = await store.recoverExtractionJobs({
      maxAttempts: 3,
      recoveredAt: "2026-09-04T13:00:00.000Z",
      staleProcessingBefore: "2026-09-04T12:55:00.000Z",
      isJobActive: (id) => id === "active",
    });

    expect(recovered.map((job) => job.job_id)).toEqual(["abandoned"]);
    expect((await store.getExtractionJobSummary("active"))?.status).toBe("processing");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Source deletion removes only its empty job directory and is idempotent", async () => {
  const dir = await createTestProductDirectory(join(tmpdir(), "extraction-source-directories-"));
  const sources = createLocalSourceFileStore({ stateDirectory: dir });

  try {
    const key = await sources.write({
      workspaceId: "test",
      jobId: "job",
      mimeType: "image/png",
      bytes: new Uint8Array([1]),
    });

    const jobDir = join(dir, "source-files/workspaces/test/jobs/job");
    await writeFile(join(jobDir, "sibling"), "keep");
    await sources.delete(key);
    expect(await stat(join(jobDir, "sibling"))).toBeDefined();
    await rm(join(jobDir, "sibling"));
    await sources.delete(key);
    await sources.delete(key);
    expect(await stat(jobDir).catch(() => null)).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
