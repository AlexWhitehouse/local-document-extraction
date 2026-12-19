import { expect, test } from "bun:test";
import { createLocalExtractionQueue } from "./localExtractionQueue";
import { createLocalExtractionRunner } from "./localExtractionRunner";
import { createLocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { bindPostgresWorkspace, createPostgresMaintenanceDatabase, postgresDatabase } from "./postgresConnection";
import { createPostgresDeletionJobs } from "./postgresDeletionJobs";
import { holdInstallationObjectCleanup, installationObjectCleanupIsBusy, protectInstallationObjectDelete } from "./postgresInstallationObjects";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createPostgresProcessingLeases, readPostgresScalingQueue } from "./postgresProcessingLeases";
import { createPostgresWorkspaceProductStore } from "./postgresWorkspaceProductStore";
import { createTestControlDatabase, type TestControlDatabase } from "./testing/controlDatabaseFixture";
import { extractingPacket } from "./testing/packetFixture";
import { createWaitFor } from "./testing/waitFor";
import { STARTER_INVOICE_FIELDS } from "./workspaceTemplates";

const release = "lease-test";

const workspaceId = "lease-workspace";

const submittedAt = "2026-01-01T00:00:00.000Z";

const sequentialModel = {
  gateway_url: "https://models.example.test/v1", model_name: "test", credential_ciphertext: "fixture",
  sequential_calls: true, supports_pdf_input: true, supports_structured_output: true,
};

test("idle claims leave the transaction unassigned and do not generate WAL", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);

  try {
    await database.admin.transaction(async (tx) => {
      const lsn = () => tx.get<{ written: string; inserted: string }>(
        "SELECT pg_current_wal_lsn()::text AS written, pg_current_wal_insert_lsn()::text AS inserted",
      );

      const before = await lsn();
      const processing = createPostgresProcessingLeases(tx, primary, 30_000);
      const deletions = createPostgresDeletionJobs(tx, primary, 30_000);

      expect(await processing.claim("job", 1)).toEqual([]);
      expect(await processing.claim("packet", 1)).toEqual([]);
      expect(await deletions.claim("workspace")).toBeNull();
      expect(await deletions.claim("document")).toBeNull();
      const after = await lsn();
      const xid = await tx.get<{ id: string | null }>("SELECT pg_current_xact_id_if_assigned()::text AS id");

      // The LSN is cluster-wide. The transaction's XID distinguishes tuple
      // locks here from unrelated writes by other suites.
      const lsnAdvanced = before?.written !== after?.written || before?.inserted !== after?.inserted;
      expect({ xid: xid?.id, lsnAdvanced: lsnAdvanced && xid?.id !== null })
        .toEqual({ xid: null, lsnAdvanced: false });
    });
  } finally {
    await store.close();
  }
});

async function prepareWork(database: TestControlDatabase) {
  const { admin, pool } = database;
  const machines = createPostgresMachineRegistry(admin);
  const primary = crypto.randomUUID();
  const standby = crypto.randomUUID();

  for (const id of [primary, standby]) await machines.register({ id, address: "localhost", release });
  await database.seedWorkspaces(workspaceId);

  const store = createPostgresWorkspaceProductStore(bindPostgresWorkspace(pool, workspaceId));
  await store.createTemplate({
    templateId: "invoice", name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt,
  });

  return { primary, standby, store };
}

async function enqueueJob(store: Awaited<ReturnType<typeof prepareWork>>["store"], jobId: string) {
  await store.createQueuedExtractionJob({
    jobId, sourceFileKey: jobId + ".pdf", sourceMimeType: "application/pdf", sourceName: null,
    sourceFilePageCount: 1, submittedAt, templateId: "invoice", templateVersion: 1,
  });
}

test("four stalled installation object deletes leave the maintenance pool available for lease renewal", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);
  const runtime = createPostgresMaintenanceDatabase(database.url, { runtime: true });
  const leases = createPostgresProcessingLeases(runtime.db, primary, 30_000);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let started = 0;
  const deletes: Promise<void>[] = [];

  try {
    await enqueueJob(store, "renew-during-delete");
    const [claim] = await leases.claim("job", 1);

    if (!claim) throw new Error("Document was not claimed");

    for (let index = 0; index < 4; index += 1) {
      deletes.push(protectInstallationObjectDelete(runtime.db, `deleting-${index}`, async () => {
        if (++started === 4) entered.resolve();
        await finish.promise;
      }));
    }

    await Promise.race([entered.promise, Promise.all(deletes)]);
    expect((await leases.renew([claim.claim_token])).has(claim.claim_token)).toBe(true);
    await holdInstallationObjectCleanup(database.admin, true);
    expect(await installationObjectCleanupIsBusy(database.admin)).toBe(true);

    finish.resolve();
    await Promise.all(deletes);
    expect(await installationObjectCleanupIsBusy(database.admin)).toBe(false);
  } finally {
    finish.resolve();
    await Promise.allSettled(deletes);
    await runtime.close();
    await store.close();
  }
}, 10_000);

test("forced drain holds the Workspace slot while the execution is still canceling", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, standby, store } = await prepareWork(database);
  const { admin } = database;
  const leases = createPostgresProcessingLeases(admin, primary, 30_000);
  const next = createPostgresProcessingLeases(admin, standby, 30_000);
  const registry = createLocalWorkspaceProductStoreRegistry({ postgres: database.pool });
  const queue = createLocalExtractionQueue({ maxConcurrent: 1 });
  const entered = Promise.withResolvers<void>();
  const cancellation = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();

  await store.postgresModelConfiguration.put({ expectedRevision: null, updatedAt: submittedAt, configuration: sequentialModel });
  await enqueueJob(store, "interrupted");

  const runner = createLocalExtractionRunner({
    queue, leases, productStoreRegistry: registry, operations: createLocalWorkspaceProductOperations(),
    maxWaiting: 1, pollMs: 20, renewalMs: 1_000,
    async execute({ job, signal }) {
      if (job.attempt === undefined || !job.claim_token) throw new Error("Document did not have an active attempt");
      await store.claimExtractionJobForProcessing({
        jobId: job.job_id, attempt: job.attempt, claimedAt: submittedAt, claimToken: job.claim_token,
      });
      signal.addEventListener("abort", () => cancellation.resolve(), { once: true });
      entered.resolve();
      await acknowledge.promise;
    },
  });

  let draining: Promise<void> | undefined;

  try {
    await entered.promise;
    draining = runner.interrupt();
    await cancellation.promise;
    expect(await admin.get("SELECT claimed_by FROM workspace_processing_slots WHERE workspace_id = $1", workspaceId))
      .toEqual({ claimed_by: primary });
    expect(await next.claim("job", 1)).toEqual([]);
    acknowledge.resolve();
    await draining;
    expect(await next.claim("job", 1)).toEqual([expect.objectContaining({ job_id: "interrupted", attempt: 1 })]);
  } finally {
    acknowledge.resolve();
    await draining;
    await runner.stopClaiming();
    await queue.close();
    await runner.close();
    await registry.closeAll();
    await store.close();
  }
});

test("the local runner gives a waiting packet the next turn after a partial sequential batch", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);
  const leases = createPostgresProcessingLeases(database.admin, primary, 30_000);
  const registry = createLocalWorkspaceProductStoreRegistry({ postgres: database.pool });
  const queue = createLocalExtractionQueue({ maxConcurrent: 4 });
  await store.postgresModelConfiguration.put({ expectedRevision: null, updatedAt: submittedAt, configuration: sequentialModel });
  await store.createDocumentPacket({
    packetId: "packet", templateId: "invoice", templateVersion: 1, templateTags: [],
    sourceFileKey: "packet.pdf", sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 2,
    selectedPages: [1, 2], processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    submittedAt: "2025-12-31T23:00:00.000Z",
  });
  await enqueueJob(store, "job-a");
  await enqueueJob(store, "job-b");

  const order: string[] = [];
  const second = Promise.withResolvers<void>();

  const runner = createLocalExtractionRunner({
    queue, leases, productStoreRegistry: registry, operations: createLocalWorkspaceProductOperations(),
    maxWaiting: 4, pollMs: 20, renewalMs: 1_000,
    async execute({ job }) {
      order.push(job.job_id);

      if (order.length === 2) {
        await runner.stopClaiming();
        second.resolve();
      } else {
        await database.admin.run("UPDATE jobs SET status = 'failed' WHERE id = $1", job.job_id);
      }
    },
  });

  try {
    await second.promise;
    expect(order).toEqual(["job-a", "packet"]);
  } finally {
    await runner.stopClaiming();
    await queue.close();
    await runner.close();
    await registry.closeAll();
    await store.close();
  }
});

test("a sequential Workspace runs a Document claimed while an Evaluation enters its local lane", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);
  const leases = createPostgresProcessingLeases(database.admin, primary, 30_000);
  const queue = createLocalExtractionQueue({ maxConcurrent: 1, getWorkspaceMaxConcurrent: () => 1 });
  const admitted = Promise.withResolvers<void>();
  const scheduled = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const order: string[] = [];

  try {
    await store.postgresModelConfiguration.put({ expectedRevision: null, updatedAt: submittedAt, configuration: sequentialModel });
    await enqueueJob(store, "document");
    const [claim] = await leases.claim("job", 1);

    if (!claim) throw new Error("Document was not claimed");
    queue.subscribe(async () => {
      order.push("document");
      await leases.release(claim);
    });
    expect(queue.scheduleTransient({
      kind: "evaluation", job_id: "evaluation", owner: "fixture", workspace_id: workspaceId, enqueued_at: submittedAt,
      discard: () => finished.reject(new Error("Evaluation discarded")),
      async run(capacity) {
        admitted.resolve();
        await scheduled.promise;
        await leases.runEvaluation({
          workspaceId, capacity, waitSignal: AbortSignal.timeout(1_000), pollMs: 20, renewalMs: 100,
        }, async () => { order.push("evaluation"); });
        finished.resolve();
      },
    })).toBe("accepted");

    await admitted.promise;
    expect(await queue.schedule(claim)).toBe("accepted");
    expect(queue.snapshot().pending).toBe(1);
    scheduled.resolve();
    await finished.promise;
    await queue.waitForIdle();
    expect(order).toEqual(["document", "evaluation"]);
    expect(await database.admin.get("SELECT 1 FROM workspace_processing_slots WHERE workspace_id = $1", workspaceId)).toBeNull();
  } finally {
    scheduled.resolve();
    await queue.close();
    await store.close();
  }
});

test("enabling sequential calls waits for a parallel Evaluation on another machine", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, standby, store } = await prepareWork(database);
  const first = createPostgresProcessingLeases(database.admin, primary, 30_000);
  const second = createPostgresProcessingLeases(database.admin, standby, 30_000);
  const queue = createLocalExtractionQueue({ maxConcurrent: 2 });
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();

  const configuration = { ...sequentialModel, sequential_calls: false };

  try {
    const original = await store.postgresModelConfiguration.put({ expectedRevision: null, updatedAt: submittedAt, configuration });

    if (!original) throw new Error("Could not set the parallel model configuration");
    expect(queue.scheduleTransient({
      kind: "evaluation", job_id: "parallel-evaluation", owner: "fixture", workspace_id: workspaceId, enqueued_at: submittedAt,
      discard: () => finished.reject(new Error("Evaluation discarded")),
      async run(capacity) {
        try {
          await first.runEvaluation({
            workspaceId, capacity, waitSignal: AbortSignal.timeout(1_000), pollMs: 20, renewalMs: 100,
          }, async () => {
            entered.resolve();
            await finish.promise;
          });
          finished.resolve();
        } catch (error) {
          finished.reject(error);
        }
      },
    })).toBe("accepted");
    await Promise.race([entered.promise, finished.promise]);
    expect(await store.postgresModelConfiguration.put({
      expectedRevision: original.revision, updatedAt: submittedAt,
      configuration: sequentialModel,
    })).not.toBeNull();
    await enqueueJob(store, "serial-document");
    expect(await readPostgresScalingQueue(database.admin)).toMatchObject({ runnable: 0, held_back: 1 });
    expect(await second.claim("job", 1)).toEqual([]);

    finish.resolve();
    await finished.promise;
    expect(await second.claim("job", 1)).toEqual([expect.objectContaining({ job_id: "serial-document" })]);
  } finally {
    finish.resolve();
    await queue.close();
    await store.close();
  }
});

test("a child lease waits for its packet before locking the job and checking expiry", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);
  const leases = createPostgresProcessingLeases(database.admin, primary, 30_000);
  const waitFor = createWaitFor({ intervalMs: 10, timeoutMs: 2_000 });
  let locked: Promise<boolean> | undefined;

  try {
    await extractingPacket(store, 1);
    const [job] = await leases.claim("job", 1);

    if (!job) throw new Error("The packet child was not claimable");
    await database.admin.transaction(async (tx) => {
      await tx.get("SELECT id FROM document_packets WHERE id = 'packet' FOR UPDATE");
      locked = store.lockProcessingLease({ jobId: job.job_id, packet: false, token: job.claim_token });
      await waitFor(() => tx.get(`SELECT 1 FROM pg_locks WHERE NOT granted
        AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`), "the child to wait for its packet");

      // The job must still be available to the packet owner while the worker waits.
      await tx.get("SELECT id FROM jobs WHERE id = $1 FOR UPDATE NOWAIT", job.job_id);
      await tx.run("UPDATE jobs SET lease_expires_at = clock_timestamp() WHERE id = $1", job.job_id);
    });
    expect(await locked).toBe(false);
  } finally {
    await locked?.catch(() => {});
    await store.close();
  }
});

test("only the current processing lease can commit results after failover", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { admin } = database;
  const { primary, standby, store } = await prepareWork(database);

  try {
    const application = postgresDatabase(database.pool);
    const first = createPostgresProcessingLeases(admin, primary, 30_000, application);
    const second = createPostgresProcessingLeases(admin, standby, 30_000, application);
    const jobId = "extract";
    await enqueueJob(store, jobId);
    expect(await readPostgresScalingQueue(admin)).toMatchObject({ runnable: 1, held_back: 0 });

    const [original] = await first.claim("job", 1);

    if (!original) throw new Error("The first machine could not claim the queued job.");
    expect(original).toMatchObject({ workspace_id: workspaceId, job_id: jobId, attempt: 1 });
    expect(await store.claimExtractionJobForProcessing({
      jobId, attempt: original.attempt, claimedAt: submittedAt, claimToken: original.claim_token,
    })).not.toBeNull();
    expect(await second.claim("job", 1)).toEqual([]);

    const locked = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();

    const workspaceLock = admin.transaction(async (db) => {
      await db.get("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", workspaceId);
      locked.resolve();
      await unlock.promise;
    });

    try {
      await Promise.race([locked.promise, workspaceLock]);
      await admin.transaction(async (db) => {
        await db.run("SET LOCAL lock_timeout = '250ms'");
        expect((await second.renew([original.claim_token])).size).toBe(0);
      });
    } finally {
      unlock.resolve();
      await workspaceLock;
    }

    await admin.run("UPDATE jobs SET lease_expires_at = clock_timestamp() + interval '2 seconds' WHERE id = $1", jobId);
    expect((await first.renew([original.claim_token])).get(original.claim_token)).toBeGreaterThan(performance.now() + 2_000);

    const finish = (token: string, answer: string) => store.transaction(async () => {
      if (!await store.lockProcessingLease({ jobId, packet: false, token })) return false;

      return store.completeExtractionJob({
        jobId, attempt: original.attempt, completedAt: new Date().toISOString(), modelName: "test", route: "/chat",
        results: [{ field_id: "vendor_name", status: "ok", answer, normalized_value: answer, confidence: 1, evidence: null }],
      });
    });

    // Simulate the passage of time without making the test depend on scheduling delays.
    await admin.run("UPDATE jobs SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", jobId);
    expect((await first.renew([original.claim_token])).size).toBe(0);
    expect(await finish(original.claim_token, "expired")).toBe(false);

    const [replacement] = await second.claim("job", 1);

    if (!replacement) throw new Error("The second machine could not reclaim the expired job.");
    expect(replacement).toMatchObject({ job_id: jobId, attempt: original.attempt });
    expect(replacement.claim_token).not.toBe(original.claim_token);
    await first.release(original, true);
    expect(await finish(original.claim_token, "stale")).toBe(false);
    expect(await finish(replacement.claim_token, "current")).toBe(true);
    let releasedOnAppPool = false;
    database.pool.once("acquire", () => { releasedOnAppPool = true; });
    await second.release(replacement);
    expect(releasedOnAppPool).toBe(true);
    expect(await store.getExtractionJobSummary(jobId)).toMatchObject({ status: "completed" });
    expect(await store.getExtractionJobResults(jobId)).toMatchObject([{ field_id: "vendor_name", answer: "current" }]);
    expect(await second.claim("job", 1)).toEqual([]);
  } finally {
    await store.close();
  }
});

test("document deletion waits for processing and resumes under a fresh lease", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { admin } = database;
  const { primary, standby, store } = await prepareWork(database);

  try {
    const jobId = "delete";
    const document = { id: jobId, packet: false };
    const processing = createPostgresProcessingLeases(admin, primary, 30_000);
    const first = createPostgresDeletionJobs(admin, primary, 30_000);
    const second = createPostgresDeletionJobs(admin, standby, 30_000);
    await enqueueJob(store, jobId);

    const [processingClaim] = await processing.claim("job", 1);

    if (!processingClaim) throw new Error("Could not claim the job for processing.");
    expect(await store.requestDocumentDeletion(document)).toBe(true);
    expect(await first.claim("document")).toBeNull();
    expect((await processing.renew([processingClaim.claim_token])).size).toBe(0);
    await processing.release(processingClaim, true);

    const claim = await first.claim("document");

    if (!claim || claim.kind !== "document") throw new Error("Could not claim the document deletion.");
    expect(claim).toMatchObject({ workspace_id: workspaceId, ...document });
    expect(await first.renew(claim)).toBe(true);
    expect(await second.renew(claim)).toBe(false);
    expect(await second.claim("document")).toBeNull();

    await admin.run(`UPDATE document_deletion_jobs SET lease_expires_at = clock_timestamp() - interval '1 second'
      WHERE workspace_id = $1 AND id = $2`, workspaceId, jobId);
    expect(await first.renew(claim)).toBe(false);

    const resumed = await second.claim("document");

    if (!resumed) throw new Error("Could not reclaim the document deletion.");
    expect(resumed).toMatchObject({ workspace_id: workspaceId, ...document });
    expect(resumed.claim_token).not.toBe(claim.claim_token);
    expect(await first.retry(claim, 60_000)).toBe(0);
    expect(await store.finishDocumentDeletion({ ...document, claimToken: claim.claim_token })).toBe(false);
    expect(await store.documentDeletionPending(document)).toBe(true);
    expect(await store.finishDocumentDeletion({ ...document, claimToken: resumed.claim_token })).toBe(true);
    expect(await store.getExtractionJobSummary(jobId)).toBeNull();
    expect(await store.documentDeletionPending(document)).toBe(false);
  } finally {
    await store.close();
  }
});

test("packet deletion can commit if its lease expires after locking its deletion job", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { admin } = database;
  const { primary, store } = await prepareWork(database);
  const document = { id: "packet", packet: true };

  try {
    await store.createDocumentPacket({
      packetId: document.id, templateId: "invoice", templateVersion: 1, templateTags: [],
      sourceFileKey: "packet.pdf", sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 2,
      selectedPages: [1, 2], processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
      submittedAt,
    });
    await enqueueJob(store, "child");
    await admin.run(`INSERT INTO document_packet_children (workspace_id, packet_id, job_id, position, pages)
      VALUES ($1, $2, 'child', 0, '[1]')`, workspaceId, document.id);
    await admin.run(`
      CREATE FUNCTION expire_deletion_on_child_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE document_deletion_jobs SET lease_expires_at = clock_timestamp() - interval '1 second'
        WHERE workspace_id = OLD.workspace_id AND packet;
        RETURN OLD;
      END $$;
      CREATE TRIGGER expire_deletion_on_child_delete BEFORE DELETE ON jobs
      FOR EACH ROW EXECUTE FUNCTION expire_deletion_on_child_delete()
    `);
    expect(await store.requestDocumentDeletion(document)).toBe(true);
    const deletion = await createPostgresDeletionJobs(admin, primary, 30_000).claim("document");

    if (!deletion) throw new Error("Packet deletion was not claimed");
    expect(await store.finishDocumentDeletion({ ...document, claimToken: deletion.claim_token })).toBe(true);
    expect(await store.documentDeletionPending(document)).toBe(false);
    expect(await admin.get("SELECT 1 FROM jobs WHERE id = 'child'")).toBeNull();
    expect(await admin.get("SELECT 1 FROM document_packets WHERE id = 'packet'")).toBeNull();
  } finally {
    await store.close();
  }
});

test("workspace deletion resumes at its saved erasure phase after an export hold and a retry", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { admin } = database;
  const machine = crypto.randomUUID();
  await createPostgresMachineRegistry(admin).register({ id: machine, address: "localhost", release });
  await admin.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at, cleanup_phase) VALUES ($1, $2, 'working_objects')",
    workspaceId, submittedAt);

  const deletions = createPostgresDeletionJobs(admin, machine, 30_000);
  await holdInstallationObjectCleanup(admin, true);
  expect(await deletions.claim("workspace")).toBeNull();
  await holdInstallationObjectCleanup(admin, false);

  const claim = await deletions.claim("workspace");

  if (claim?.kind !== "workspace") throw new Error("Could not claim the workspace deletion.");
  expect(claim).toMatchObject({ workspace_id: workspaceId, cleanup_phase: "working_objects" });
  expect(await installationObjectCleanupIsBusy(admin)).toBe(true);

  const signal = new AbortController().signal;
  await expect(deletions.completeWorkspace(claim, signal)).rejects.toThrow("Workspace Source erasure has not finished");
  expect(await deletions.retry(claim, 0)).toBe(1);

  const resumed = await deletions.claim("workspace");

  if (resumed?.kind !== "workspace") throw new Error("Could not reclaim the workspace deletion.");
  expect(resumed.cleanup_phase).toBe("working_objects");
  await expect(deletions.completeWorkspace(claim, signal)).rejects.toThrow("Workspace deletion lease expired or was transferred");
  await admin.run("UPDATE workspace_deletion_intents SET cleanup_phase = 'database' WHERE workspace_id = $1", workspaceId);
  await deletions.completeWorkspace(resumed, signal);
  expect(await deletions.claim("workspace")).toBeNull();
  expect(await installationObjectCleanupIsBusy(admin)).toBe(false);
});

test("a waiting extraction claim observes configuration rotation and a waiting call cannot spend an expired lease", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);
  const waitFor = createWaitFor({ intervalMs: 10, timeoutMs: 2_000 });
  const leases = createPostgresProcessingLeases(database.admin, primary, 30_000, database);
  const jobId = "rotate";

  const config = await store.postgresModelConfiguration.put({
    configuration: sequentialModel, expectedRevision: null, updatedAt: submittedAt,
  });

  if (!config) throw new Error("Missing configuration");
  await enqueueJob(store, jobId);
  const [job] = await leases.claim("job", 1);

  if (!job) throw new Error("Missing claim");
  const input = { jobId, token: job.claim_token, attempt: 1, at: submittedAt, config, route: "models.example.test" };
  let waiting: Promise<unknown> | undefined;

  try {
    await database.admin.transaction(async (tx) => {
      await tx.get("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", jobId);
      waiting = store.claimLeasedExtraction(input);
      await waitFor(() => tx.get("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))"), "claim lock");
      await tx.run("UPDATE workspace_model_configuration SET revision = revision + 1, model_name = 'replacement'");
    });
    expect(await waiting).toEqual({ stale: true });
    expect(await store.getExtractionJobSummary(jobId)).toMatchObject({ status: "queued" });

    const observer = store.modelCallObserver({
      claimToken: job.claim_token, ownerId: jobId, stage: "extraction", model: "replacement", configurationRevision: 2, now: () => submittedAt,
    });

    await database.admin.transaction(async (tx) => {
      await tx.get("SELECT id FROM jobs WHERE id = $1 FOR UPDATE", jobId);
      waiting = Promise.resolve(observer.started()).catch((error) => error);
      await waitFor(() => tx.get("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))"), "call lock");
      await tx.run("UPDATE jobs SET lease_expires_at = clock_timestamp()");
    });
    expect(await waiting).toMatchObject({ code: "processing_lease_lost" });
    expect(await database.admin.all("SELECT id FROM model_call_costs")).toEqual([]);
  } finally {
    await waiting?.catch(() => {});
    await store.close();
  }
});

test("competing finishes commit one receipt, result, index, working delete and sequential slot release together", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);
  const leases = createPostgresProcessingLeases(database.admin, primary, 30_000, database);
  const jobId = "race";
  const sourceFileKey = `workspaces/${workspaceId}/working/jobs/${jobId}/attempt/source.pdf`;
  const object = "documents/installation/" + sourceFileKey;
  await database.admin.run(`INSERT INTO source_storage_installation (singleton, namespace, created_at, destination)
    VALUES (1, 'installation', $1, 's3|aws|test|documents/|path')`, submittedAt);

  const config = await store.postgresModelConfiguration.put({
    configuration: sequentialModel, expectedRevision: null, updatedAt: submittedAt,
  });

  if (!config) throw new Error("Missing configuration");
  await store.createQueuedExtractionJob({
    jobId, sourceFileKey, sourceMimeType: "application/pdf", sourceName: null,
    sourceFilePageCount: 1, submittedAt, templateId: "invoice", templateVersion: 1,
  });
  const [job] = await leases.claim("job", 1);

  if (!job) throw new Error("Missing claim");
  const token = job.claim_token;
  const input = { jobId, token, attempt: 1, at: submittedAt, config, route: "models.example.test" };
  const claim = await store.claimLeasedExtraction(input);

  if (!claim || "stale" in claim) throw new Error("Missing attempt");

  const id = await store.modelCallObserver({
    claimToken: token, ownerId: jobId, stage: "extraction", model: "test", configurationRevision: 1, now: () => submittedAt,
  }).started();

  const finish = (key: string) => store.finishLeasedExtraction({
    ...input, claim, modelName: "test", cleanup: { object: key },
    receipt: { id, usage: { cost: 1, currency: "USD", cost_source: "usage.cost", request_id: "one",
      input_tokens: 10, output_tokens: 5, cached_input_tokens: null } },
    results: [{ field_id: claim.fields[0]!.id, status: "ok", answer: "Value", normalized_value: "Value", confidence: 1, evidence: null }],
  });

  try {
    await expect(finish("documents/other-installation/" + sourceFileKey)).rejects.toThrow("Working Source");
    expect(await database.admin.get("SELECT claim_token, status FROM jobs")).toEqual({ claim_token: token, status: "processing" });
    expect(await database.admin.get("SELECT finished_at FROM model_call_costs")).toEqual({ finished_at: null });
    expect(await database.admin.get("SELECT claim_token FROM workspace_processing_slots")).toEqual({ claim_token: token });
    expect(await database.admin.get("SELECT deleted_at FROM source_files")).toEqual({ deleted_at: null });
    expect(await database.admin.get("SELECT 1 FROM job_results")).toBeNull();

    const results = await Promise.allSettled([finish(object), finish(object)]);
    expect(results).toContainEqual({ status: "fulfilled", value: true });
    expect(results).toContainEqual({ status: "rejected", reason: expect.objectContaining({ code: "processing_lease_lost" }) });
    expect(await database.admin.get("SELECT claim_token, status FROM jobs")).toEqual({ claim_token: null, status: "completed" });
    expect(await database.admin.get("SELECT amount FROM model_call_costs")).toEqual({ amount: 1 });
    expect(await database.admin.get("SELECT 1 FROM workspace_processing_slots")).toBeNull();
    expect(await database.admin.get("SELECT deleted_at FROM source_files")).toEqual({ deleted_at: submittedAt });
    expect(await database.admin.all("SELECT object_key FROM installation_object_deletions")).toEqual([{ object_key: object }]);
    expect(await database.admin.all("SELECT text_norm FROM job_field_values")).toEqual([{ text_norm: "value" }]);
  } finally {
    await store.close();
  }
});

test("concurrent reservations and acceptances consume only one matching pair of publication records", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { store } = await prepareWork(database);
  const jobId = "upload";
  const key = `workspaces/${workspaceId}/working/jobs/${jobId}/attempt/source.pdf`;
  const keyHash = "test-hash";

  await database.admin.run("UPDATE workspaces SET api_key_hash = $1", keyHash);
  const reserve = () => store.reserveDocumentUpload(keyHash, jobId, key, "installation/" + key, "invoice");

  try {
    const reservations = await Promise.allSettled([reserve(), reserve()]);
    const reserved = reservations.find((result) => result.status === "fulfilled");

    if (!reserved) throw new Error("No reservation");
    expect(reservations).toContainEqual({ status: "rejected", reason: expect.objectContaining({ code: "23505" }) });
    expect(await database.admin.all("SELECT id FROM source_object_publications")).toEqual([{ id: reserved.value.id }]);
    expect(await database.admin.all("SELECT job_id FROM source_file_deletion_intents")).toEqual([{ job_id: jobId }]);

    const accept = () => store.acceptJobUpload(reserved.value, {
      jobId, templateId: "invoice", templateVersion: 1, sourceFileKey: key, sourceName: null,
      sourceMimeType: "application/pdf", sourceFilePageCount: 1, submittedAt,
    });

    await database.admin.run("UPDATE workspaces SET api_key_hash = 'rotated'");
    await expect(accept()).rejects.toMatchObject({ code: "forbidden" });
    expect(await database.admin.get("SELECT 1 FROM source_files")).toBeNull();
    await database.admin.run("UPDATE workspaces SET api_key_hash = $1", keyHash);

    const results = await Promise.allSettled([accept(), accept()]);
    expect(results).toContainEqual({ status: "fulfilled", value: expect.objectContaining({ job_id: jobId }) });
    expect(results).toContainEqual({ status: "rejected", reason: expect.objectContaining({ code: "source_storage_unavailable" }) });
    expect(await database.admin.get("SELECT 1 FROM source_object_publications")).toBeNull();
    expect(await database.admin.get("SELECT 1 FROM source_file_deletion_intents")).toBeNull();
    expect(await database.admin.all("SELECT source_file_key FROM jobs")).toEqual([{ source_file_key: key }]);
  } finally {
    await store.close();
  }
});

test("a reservation waiting for the Workspace lock sees deletion committed by the lock holder", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { store } = await prepareWork(database);
  const waitFor = createWaitFor({ intervalMs: 10, timeoutMs: 2_000 });
  let waiting: Promise<unknown> | undefined;

  try {
    await database.admin.transaction(async (tx) => {
      await tx.get("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", workspaceId);
      waiting = store.reserveDocumentUpload("test-hash", "late", "key", "installation/key", "invoice").catch((error) => error);
      await waitFor(() => tx.get("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))"), "Workspace lock");
      await tx.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at) VALUES ($1, $2)", workspaceId, submittedAt);
    });
    expect(await waiting).toMatchObject({ code: "workspace_deleting" });
    expect(await database.admin.get("SELECT 1 FROM source_object_publications")).toBeNull();
    expect(await database.admin.get("SELECT 1 FROM source_file_deletion_intents")).toBeNull();
  } finally {
    await waiting;
    await store.close();
  }
});

test("concurrent split claims resume one round and the last child publishes once with packet cleanup", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { primary, store } = await prepareWork(database);
  const leases = createPostgresProcessingLeases(database.admin, primary, 30_000, database);
  const packetId = "split";
  const source = `workspaces/${workspaceId}/working/jobs/${packetId}/attempt/source.pdf`;
  await database.admin.run(`INSERT INTO source_storage_installation (singleton, namespace, created_at, destination)
    VALUES (1, 'installation', $1, 's3|aws|test||path')`, submittedAt);

  const config = await store.postgresModelConfiguration.put({
    configuration: sequentialModel, expectedRevision: null, updatedAt: submittedAt,
  });

  if (!config) throw new Error("Missing configuration");
  await store.createDocumentPacket({
    packetId, templateId: "invoice", templateVersion: 1, templateTags: [], selectedPages: [1, 2],
    sourceFileKey: source, sourceName: null, sourceFilePageCount: 2, sourceMimeType: "application/pdf", submittedAt,
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
  });
  const [claim] = await leases.claim("packet", 1);

  if (!claim) throw new Error("Missing packet claim");
  const token = claim.claim_token;
  const { credential_ciphertext: _credential, ...model } = sequentialModel;
  const input = { packetId, token, config, snapshot: { ...model, revision: config.revision }, at: submittedAt };

  try {
    const [packet, resumed] = await Promise.all([store.claimLeasedSplit(input), store.claimLeasedSplit(input)]);

    if (!packet || !resumed) throw new Error("Missing split round");
    expect([packet.assessment_rounds, resumed.assessment_rounds]).toEqual([1, 1]);

    const accept = () => store.acceptLeasedSplit({
      packet, token, at: submittedAt, receipt: null, groups: [[1, 2]], evidence: ["page numbers"], reason: "one document", exclusions: [],
    });

    const plans = await Promise.all([accept(), accept()]);
    expect(plans.filter(Boolean)).toHaveLength(1);
    const slot = plans.find(Boolean)?.[0];

    if (!slot) throw new Error("Missing slot");
    const jobId = slot.job_id;
    const sourceFileKey = `workspaces/${workspaceId}/working/jobs/${jobId}/attempt/source.pdf`;
    const objectKey = "installation/" + sourceFileKey;
    const child = { packetId, token, jobId, sourceFileKey };
    const reserve = () => store.reservePacketUpload({ ...child, objectKey, size: 100 });
    const reservations = await Promise.all([reserve(), reserve()]);
    expect(reservations.filter(Boolean)).toHaveLength(1);
    const reservation = reservations.find(Boolean);

    if (!reservation) throw new Error("Missing reservation");
    const packetObject = "installation/" + source;
    const publish = () => store.acceptPacketChildUpload({ ...child, reservation, pages: 2, at: submittedAt, packetObject });
    await database.admin.run("UPDATE source_object_manifest SET phase = 'deleting'");
    await expect(publish()).rejects.toMatchObject({ code: "source_storage_unavailable" });
    expect(await database.admin.all("SELECT id FROM source_object_publications")).toEqual([{ id: reservation.id }]);
    expect(await database.admin.get("SELECT id FROM jobs")).toBeNull();
    await database.admin.run("UPDATE source_object_manifest SET phase = 'preparing'");

    const results = await Promise.allSettled([publish(), publish()]);
    expect(results).toContainEqual({ status: "fulfilled", value: expect.objectContaining({ finished: true, job_id: jobId }) });
    expect(results).toContainEqual({ status: "rejected", reason: expect.objectContaining({ code: "processing_lease_lost" }) });
    expect(await store.getDocumentPacket(packetId)).toMatchObject({ status: "processing_children", children: [{ job_id: jobId, source_pages: [1, 2] }] });
    expect(await database.admin.get("SELECT 1 FROM workspace_processing_slots")).toBeNull();
    expect(await database.admin.get("SELECT 1 FROM source_object_manifest")).toBeNull();
    expect(await database.admin.get("SELECT 1 FROM source_object_publications")).toBeNull();
    expect(await database.admin.all("SELECT object_key FROM installation_object_deletions")).toEqual([{ object_key: packetObject }]);
  } finally {
    await store.close();
  }
});

test("a reused application connection scopes admission and late receipts to one Workspace", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release }, 1);
  const { store } = await prepareWork(database);
  const other = "other-workspace";
  await database.seedWorkspaces(other);
  const second = createPostgresWorkspaceProductStore(bindPostgresWorkspace(database.pool, other));

  const usage = { cost: 2, currency: "USD", cost_source: "usage.cost", request_id: null,
    input_tokens: 1, output_tokens: 2, cached_input_tokens: null } as const;

  try {
    await store.postgresModelConfiguration.put({ configuration: sequentialModel, expectedRevision: null, updatedAt: submittedAt });
    await store.putDocumentProcessingSettings({ enable_smart_splitting: true, exclude_blank_pages: true });
    expect(await store.admissionContext()).toMatchObject({ configuration: { revision: 1 }, settings: { enable_smart_splitting: true } });
    expect(await second.admissionContext()).toMatchObject({ configuration: null, settings: null });
    expect(await database.get("SELECT * FROM workspace_model_configuration")).toBeNull();

    const ownerId = "paid";
    await enqueueJob(store, ownerId);

    const id = await store.modelCallObserver({
      ownerId, stage: "extraction", model: "test", configurationRevision: 1, now: () => submittedAt,
    }).started();

    await second.settleDocumentCall(ownerId, { id, usage }, submittedAt);
    expect(await database.admin.get("SELECT amount FROM model_call_costs")).toEqual({ amount: null });
    await store.settleDocumentCall(ownerId, { id, usage }, submittedAt);
    await store.settleDocumentCall(ownerId, { id, usage: { ...usage, cost: 4 } }, submittedAt);
    expect(await database.admin.get("SELECT amount FROM model_call_costs")).toEqual({ amount: 2 });
    expect(await database.get("SELECT * FROM model_call_costs")).toBeNull();
  } finally {
    await second.close();
    await store.close();
  }
});

test("acceptance waiting behind Source cleanup rolls back both the owner and publication acknowledgement", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { store } = await prepareWork(database);
  const waitFor = createWaitFor({ intervalMs: 10, timeoutMs: 2_000 });
  const jobId = "expiring";
  const sourceFileKey = `workspaces/${workspaceId}/working/jobs/${jobId}/attempt/source.pdf`;
  await database.admin.run("UPDATE workspaces SET api_key_hash = 'test-hash'");
  const reservation = await store.reserveDocumentUpload("test-hash", jobId, sourceFileKey, "installation/" + sourceFileKey, "invoice");
  let waiting: Promise<unknown> | undefined;

  try {
    await database.admin.transaction(async (tx) => {
      await tx.get("SELECT 1 FROM source_file_deletion_intents WHERE job_id = $1 FOR UPDATE", jobId);
      waiting = store.acceptJobUpload(reservation, {
        jobId, templateId: "invoice", templateVersion: 1, sourceFileKey, sourceName: null,
        sourceMimeType: "application/pdf", sourceFilePageCount: 1, submittedAt,
      }).catch((error) => error);

      await waitFor(() => tx.get("SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))"), "cleanup lock");
      await tx.run("UPDATE source_file_deletion_intents SET publication_expires_at = NULL, not_before = NULL WHERE job_id = $1", jobId);
    });
    expect(await waiting).toMatchObject({ code: "source_storage_unavailable" });
    expect(await database.admin.get("SELECT id FROM jobs")).toBeNull();
    expect(await database.admin.get("SELECT key FROM source_files")).toBeNull();
    expect(await database.admin.get("SELECT id FROM source_object_publications")).toEqual({ id: reservation.id });

    await store.acknowledgeDocumentUpload(reservation);
    expect(await database.admin.get("SELECT id FROM source_object_publications")).toBeNull();
    expect(await database.admin.get("SELECT source_file_key FROM source_file_deletion_intents")).toEqual({ source_file_key: sourceFileKey });
  } finally {
    await waiting;
    await store.close();
  }
});
