import { testProductDatabase, testProductQueries, type TestProductLocation } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore, createLocalWorkspaceProductStoreRegistry, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalSourceFileRetention } from "./testing/productRuntimeFixture";
import { testModelSnapshot } from "./testing/workspaceModelFixture";

import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const at = (minute: number) => `2026-10-02T12:${String(minute).padStart(2, "0")}:00.000Z`;

async function harness() {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-job-retry-"), ["workspace"]);
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "workspace" });

  cleanup.push(async () => {
    store.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  await store.createTemplate({
    templateId: "invoice",
    name: "Invoice",
    description: null,
    fields: [{ id: "total", name: "Total", description: "Amount due", data_type: "number" }],
    createdAt: at(0),
  });

  return { store, stateDirectory, path: { stateDirectory, workspaceId: "workspace" } };
}

async function failedJob(store: LocalWorkspaceProductStore, jobId: string, retainedObjectKey?: string) {
  const job: Parameters<LocalWorkspaceProductStore["createQueuedExtractionJob"]>[0] = {
    jobId,
    templateId: "invoice",
    templateVersion: 1,
    sourceFileKey: `${jobId}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName: `${jobId}.pdf`,
    sourceFilePageCount: 1,
    submittedAt: at(1),
  };

  if (retainedObjectKey) job.retainedObjectKey = retainedObjectKey;
  await store.createQueuedExtractionJob(job);
  await store.failQueuedExtractionJob({ jobId, failedAt: at(2), errorCode: "model_error", errorMessage: "Rejected" });
}

async function cleanSource(store: LocalWorkspaceProductStore, jobId: string) {
  const claim = { jobId, sourceFileKey: `${jobId}/source.pdf`, cleanedAt: at(3) };

  expect(await store.claimSourceFileCleanup(claim)).toBe(true);
  await store.markSourceFileCleaned({ ...claim, retainedObjectKey: null });
}

/** A packet with one materialized, queued child per page. */
async function extractingPacket(store: LocalWorkspaceProductStore, pages: number) {
  const selectedPages = Array.from({ length: pages }, (_, index) => index + 1);

  await store.createDocumentPacket({
    packetId: "packet",
    templateId: "invoice",
    templateVersion: 1,
    templateTags: [],
    selectedPages,
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    sourceFileKey: "packet/source.pdf",
    sourceMimeType: "application/pdf",
    sourceName: "Packet.pdf",
    sourceFilePageCount: pages,
    submittedAt: at(0),
  });
  await store.claimPacketRound({ packetId: "packet", updatedAt: at(1), configurationSnapshot: testModelSnapshot });

  const accepted = (await store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: selectedPages.map((page) => [page]),
    exclusions: [],
    updatedAt: at(1),
  }))!;

  const children = accepted.child_slots.map((slot) => slot.job_id);

  for (const jobId of children)
    await store.materializePacketChild({ packetId: "packet", jobId, sourceFileKey: `${jobId}/source.pdf`, sourceFilePageCount: 1, updatedAt: at(2) });

  await store.finishPacketMaterialization({ packetId: "packet", updatedAt: at(2) });

  return children;
}

async function finish(store: LocalWorkspaceProductStore, jobId: string, attempt: number, outcome: "completed" | "failed", minute: number) {
  await store.claimExtractionJobForProcessing({ jobId, attempt, claimedAt: at(minute) });

  if (outcome === "failed")
    return await store.failExtractionJob({ jobId, attempt, failedAt: at(minute), errorCode: "model_error", errorMessage: "Rejected" });

  return await store.completeExtractionJob({ jobId, attempt, completedAt: at(minute), modelName: "model", route: "test", results: [] });
}

async function packetStatus(path: TestProductLocation) {
  const database = testProductQueries(path);

  return await database.get<{ status: string; error_code: string | null }>("SELECT status, error_code FROM document_packets WHERE id = 'packet'");
}

test("bulk retry updates the batch in one statement and preserves request order", async () => {
  const { store, stateDirectory } = await harness();
  const { admin } = testProductDatabase(stateDirectory);
  const jobIds = Array.from({ length: 12 }, (_, index) => `batch-${index}`);

  for (const jobId of jobIds) await failedJob(store, jobId);
  await admin.run(`
    CREATE TABLE retry_statements (marker boolean);
    CREATE FUNCTION count_retry_statements() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
    BEGIN
      INSERT INTO retry_statements VALUES (true);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER count_retry_statements AFTER UPDATE ON jobs
      FOR EACH STATEMENT EXECUTE FUNCTION count_retry_statements()
  `);

  const result = await store.retryFailedExtractionJobs({ jobIds: [jobIds[0]!, "missing", ...jobIds], retriedAt: at(3) });

  expect(result.retried.map(({ job_id }) => job_id)).toEqual(jobIds);
  expect(result.skipped).toEqual([
    { job_id: "missing", reason: "not_found" },
    { job_id: jobIds[0], reason: "not_failed" },
  ]);
  expect(await admin.get("SELECT count(*)::integer AS statements FROM retry_statements")).toEqual({ statements: 1 });
});

test("bulk retry replays the whole database transaction after deadlock and serialization failures", async () => {
  const { store, stateDirectory } = await harness();
  const { admin } = testProductDatabase(stateDirectory);
  await failedJob(store, "retry-first");
  await failedJob(store, "retry-last");
  await admin.run(`
    CREATE SEQUENCE retry_attempts;
    CREATE FUNCTION fail_retry_attempt() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    DECLARE attempt bigint;
    BEGIN
      attempt := nextval('retry_attempts');
      IF attempt = 1 THEN RAISE EXCEPTION 'fixture deadlock' USING ERRCODE = '40P01'; END IF;
      IF attempt = 2 THEN RAISE EXCEPTION 'fixture serialization failure' USING ERRCODE = '40001'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fail_retry_attempt BEFORE UPDATE ON jobs FOR EACH ROW
    WHEN (OLD.id = 'retry-last') EXECUTE FUNCTION fail_retry_attempt()
  `);

  const result = await store.retryFailedExtractionJobs({ jobIds: ["retry-first", "retry-last"], retriedAt: at(4) });
  expect(result.retried.map(({ job_id }) => job_id)).toEqual(["retry-first", "retry-last"]);
  expect(await admin.get("SELECT last_value::int AS attempts FROM retry_attempts")).toEqual({ attempts: 3 });
});

test("a failed job whose local original was removed is skipped unless a retained copy exists", async () => {
  const { store } = await harness();

  await failedJob(store, "job_local");
  await failedJob(store, "job_remote", "retained/job_remote");
  await cleanSource(store, "job_local");
  await cleanSource(store, "job_remote");

  expect(await store.retryFailedExtractionJobs({ jobIds: ["job_local", "job_remote"], retriedAt: at(4) })).toEqual({
    retried: [{ job_id: "job_remote", template_id: "invoice", template_version: 1, attempt: 1 }],
    skipped: [{ job_id: "job_local", reason: "source_unavailable" }],
    reopened_packet_ids: [],
  });
  expect((await store.getExtractionJobSummary("job_local"))?.status).toBe("failed");
});

test("the retention sweep and a retry never both win for the same original", async () => {
  const { store } = await harness();

  await failedJob(store, "job_retried_first");
  await failedJob(store, "job_swept_first");

  // A retry that commits first keeps the original: the sweep's claim is refused.
  await store.retryFailedExtractionJobs({ jobIds: ["job_retried_first"], retriedAt: at(4) });
  expect(
    await store.claimSourceFileCleanup({ jobId: "job_retried_first", sourceFileKey: "job_retried_first/source.pdf", cleanedAt: at(5) }),
  ).toBe(false);

  // A claim that commits first makes the retry skip the job; a failed deletion releases it.
  const claim = { jobId: "job_swept_first", sourceFileKey: "job_swept_first/source.pdf", cleanedAt: at(5) };

  expect(await store.claimSourceFileCleanup(claim)).toBe(true);
  expect((await store.retryFailedExtractionJobs({ jobIds: ["job_swept_first"], retriedAt: at(6) })).skipped).toEqual([
    { job_id: "job_swept_first", reason: "source_unavailable" },
  ]);
  await store.releaseSourceFileCleanup(claim);
  expect((await store.retryFailedExtractionJobs({ jobIds: ["job_swept_first"], retriedAt: at(7) })).retried).toHaveLength(1);
});

test("the sweep skips an original whose job was retried after the batch was listed", async () => {
  const { store, stateDirectory } = await harness();

  await failedJob(store, "job_late_retry");
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const deleted: string[] = [];
  const listed: string[] = [];

  const retention = createLocalSourceFileRetention({
    failedSourceRetentionMs: 0,
    now: () => Date.parse("2026-10-03T00:00:00.000Z"),
    productStoreRegistry: {
      ...registry,
      acquire: (input) => {
        const lease = registry.acquire(input);

        if (!lease) return lease;

        return {
          ...lease,
          store: {
            ...lease.store,
            listRetainedTerminalSourceFiles: async (query) => {
              const due = await lease.store.listRetainedTerminalSourceFiles(query);

              listed.push(...due.map((source) => source.job_id));
              // The user retries between the listing and the deletion.
              await store.retryFailedExtractionJobs({ jobIds: ["job_late_retry"], retriedAt: at(8) });

              return due;
            },
          },
        };
      },
    },
    sourceFileStore: {
      delete: async (key) => {
        deleted.push(key);
      },
    },
    stateDirectory,
  });

  try {
    await retention.run();
  } finally {
    registry.closeAll();
  }

  expect(listed).toEqual(["job_late_retry"]);
  expect(deleted).toEqual([]);
  expect((await store.getExtractionJobSummary("job_late_retry"))?.status).toBe("queued");
});

test("retrying a child reopens a packet that failed because of its children, so completion settles it", async () => {
  const { store, path } = await harness();
  const [first, second] = await extractingPacket(store, 2);

  await finish(store, first!, 1, "completed", 3);
  await finish(store, second!, 1, "failed", 4);
  expect(await packetStatus(path)).toEqual({ status: "failed", error_code: null });

  expect(await store.retryFailedExtractionJobs({ jobIds: [second!], retriedAt: at(5) })).toMatchObject({
    retried: [{ job_id: second }],
    reopened_packet_ids: ["packet"],
  });
  expect(await packetStatus(path)).toEqual({ status: "processing_children", error_code: null });

  await finish(store, second!, 1, "completed", 6);
  expect(await packetStatus(path)).toEqual({ status: "completed", error_code: null });
});

test("a child of a packet that failed for its own reasons is skipped", async () => {
  const { store, path } = await harness();
  const [first, second] = await extractingPacket(store, 2);

  await finish(store, first!, 1, "failed", 3);
  // The packet fails as a whole before its other child finishes.
  await store.failDocumentPacket({ packetId: "packet", reason: "Split failed", updatedAt: at(4) });
  await finish(store, second!, 1, "completed", 5);
  expect(await packetStatus(path)).toEqual({ status: "failed", error_code: "packet_processing_failed" });

  expect(await store.retryFailedExtractionJobs({ jobIds: [first!], retriedAt: at(6) })).toEqual({
    retried: [],
    skipped: [{ job_id: first, reason: "packet_unavailable" }],
    reopened_packet_ids: [],
  });
  expect((await store.getExtractionJobSummary(first!))?.status).toBe("failed");
});

async function cleanupIntents(path: TestProductLocation) {
  const database = testProductQueries(path);

  return await database.all<{ job_id: string; retained_key: string | null }>("SELECT job_id, retained_key FROM source_file_deletion_intents ORDER BY job_id");
}

async function sweep(stateDirectory: string, released: string[] = []) {
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const deleted: string[] = [];

  const retention = createLocalSourceFileRetention({
    failedSourceRetentionMs: 0,
    now: () => Date.parse("2026-10-03T00:00:00.000Z"),
    productStoreRegistry: registry,
    releaseRetainedObject: ({ objectKey }) => { released.push(objectKey); },
    sourceFileStore: {
      delete: async (key) => {
        deleted.push(key);
      },
    },
    stateDirectory,
  });

  try {
    await retention.run();
  } finally {
    registry.closeAll();
  }

  return deleted;
}

test("a claim interrupted before the unlink keeps the original unavailable until a later sweep deletes it", async () => {
  const { store, stateDirectory, path } = await harness();

  await failedJob(store, "job_interrupted");
  const claim = { jobId: "job_interrupted", sourceFileKey: "job_interrupted/source.pdf", cleanedAt: at(5) };

  // The sweep stops after its claim commits; the deletion is committed to, so a retry can't use the file.
  expect(await store.claimSourceFileCleanup(claim)).toBe(true);
  expect(await cleanupIntents(path)).toEqual([{ job_id: "job_interrupted", retained_key: null }]);
  expect((await store.retryFailedExtractionJobs({ jobIds: ["job_interrupted"], retriedAt: at(6) })).skipped).toEqual([
    { job_id: "job_interrupted", reason: "source_unavailable" },
  ]);

  // A later sweep whose unlink fails releases only its own claim, so the interrupted one stays.
  const laterClaim = { ...claim, cleanedAt: at(7) };

  expect(await store.claimSourceFileCleanup(laterClaim)).toBe(true);
  await store.releaseSourceFileCleanup(laterClaim);
  expect(await cleanupIntents(path)).toHaveLength(1);
  expect((await store.retryFailedExtractionJobs({ jobIds: ["job_interrupted"], retriedAt: at(8) })).skipped).toEqual([
    { job_id: "job_interrupted", reason: "source_unavailable" },
  ]);

  expect(await sweep(stateDirectory)).toEqual(["job_interrupted/source.pdf"]);
  expect(await cleanupIntents(path)).toEqual([]);
  expect(await sweep(stateDirectory)).toEqual([]);
  expect((await store.getExtractionJobSummary("job_interrupted"))?.status).toBe("failed");
});

test("a refused or released claim leaves no cleanup intent behind", async () => {
  const { store, path } = await harness();

  await failedJob(store, "job_retried_first");
  await failedJob(store, "job_released");
  await store.retryFailedExtractionJobs({ jobIds: ["job_retried_first"], retriedAt: at(4) });
  expect(
    await store.claimSourceFileCleanup({ jobId: "job_retried_first", sourceFileKey: "job_retried_first/source.pdf", cleanedAt: at(5) }),
  ).toBe(false);

  const claim = { jobId: "job_released", sourceFileKey: "job_released/source.pdf", cleanedAt: at(5) };

  expect(await store.claimSourceFileCleanup(claim)).toBe(true);
  await store.releaseSourceFileCleanup(claim);
  expect(await cleanupIntents(path)).toEqual([]);
});

test("an interrupted claim on a retained original removes only the local working copy", async () => {
  const { store, stateDirectory, path } = await harness();
  const released: string[] = [];

  await failedJob(store, "job_remote", "retained/job_remote");
  expect(
    await store.claimSourceFileCleanup({ jobId: "job_remote", sourceFileKey: "job_remote/source.pdf", cleanedAt: at(5) }),
  ).toBe(true);

  expect(await sweep(stateDirectory, released)).toEqual(["job_remote/source.pdf"]);
  expect(released).toEqual([]);
  expect(await cleanupIntents(path)).toEqual([]);
  // Processing restores the retained copy, so the job can still be retried.
  expect((await store.retryFailedExtractionJobs({ jobIds: ["job_remote"], retriedAt: at(6) })).retried).toHaveLength(1);
});

test("finishing a local cleanup keeps a remote original's intent written by a concurrent Document deletion", async () => {
  const { store, stateDirectory, path } = await harness();
  const released: string[] = [];

  await failedJob(store, "job_deleted_mid_sweep", "retained/job_deleted_mid_sweep");
  const claim = { jobId: "job_deleted_mid_sweep", sourceFileKey: "job_deleted_mid_sweep/source.pdf", cleanedAt: at(5) };

  expect(await store.claimSourceFileCleanup(claim)).toBe(true);
  // The user deletes the Document after the claim and before the sweep records its unlink.
  expect((await store.deleteExtractionJob({ jobId: "job_deleted_mid_sweep" }))?.retained_object_key).toBe(
    "retained/job_deleted_mid_sweep",
  );
  await store.markSourceFileCleaned({ ...claim, retainedObjectKey: null });
  expect(await cleanupIntents(path)).toEqual([
    { job_id: "job_deleted_mid_sweep", retained_key: "retained/job_deleted_mid_sweep" },
  ]);

  // The next sweep hands the remote original to object cleanup, then clears the intent.
  expect(await sweep(stateDirectory, released)).toEqual(["job_deleted_mid_sweep/source.pdf"]);
  expect(released).toEqual(["retained/job_deleted_mid_sweep"]);
  expect(await cleanupIntents(path)).toEqual([]);
});
