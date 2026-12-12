import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { startLocalScheduledTasks } from "./localScheduledTasks";
import { bindPostgresWorkspace, postgresDatabase, type PostgresDatabase } from "./postgresConnection";
import { createPostgresCostProjectionSweep, processPostgresCostUpdates } from "./postgresCostProjection";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { runUnclaimedScheduledItem } from "./scheduledTaskItem";
import { expectBucketsMatchUploads as expectBucketsMatchUploadSnapshots, readCostAccounting } from "./testing/costBucketAccounting";
import { createTestControlDatabase, type TestControlDatabase } from "./testing/controlDatabaseFixture";

let warnings: ReturnType<typeof spyOn<Console, "warn">>;

beforeEach(() => {
  warnings = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => warnings.mockRestore());

/** Inserts queued uploads directly, so each one is marked dirty by the projection trigger. */
async function seedUploads(database: TestControlDatabase, workspaceId: string, count: number) {
  await database.admin.run(
    `WITH seeded AS (
       INSERT INTO source_files (workspace_id, key, job_id, mime_type, name, page_count, created_at)
       SELECT $1, 'key-' || i, 'job-' || lpad(i::text, 4, '0'), 'application/pdf', 'upload.pdf', 1, '2026-01-01T00:00:00.000Z'
       FROM generate_series(1, $2) i RETURNING key, job_id
     )
     INSERT INTO jobs (workspace_id, id, status, source_file_key, source_mime_type, source_name, created_at, updated_at)
     SELECT $1, job_id, 'queued', key, 'application/pdf', 'upload.pdf', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
     FROM seeded`,
    workspaceId, count,
  );
}

async function failProjection(database: TestControlDatabase, condition: string) {
  await database.admin.run(`
    CREATE OR REPLACE FUNCTION reject_cost_projection() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF ${condition} THEN RAISE EXCEPTION 'Fixture projection failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE OR REPLACE TRIGGER reject_cost_projection BEFORE INSERT OR UPDATE ON cost_uploads
      FOR EACH ROW EXECUTE FUNCTION reject_cost_projection();
  `);
}

async function dirtyCounts(database: TestControlDatabase) {
  const rows = await database.admin.all<{ workspace_id: string; count: number }>(
    "SELECT workspace_id, COUNT(*)::integer AS count FROM cost_dirty GROUP BY workspace_id ORDER BY workspace_id",
  );

  return Object.fromEntries(rows.map((row) => [row.workspace_id, row.count]));
}

function sweeper(database: TestControlDatabase, workspaceFor = (id: string) => bindPostgresWorkspace(database.pool, id)) {
  let clock = 0;
  const sweep = createPostgresCostProjectionSweep({ now: () => clock, batchBudgetMs: 10_000 });

  return {
    sweep: () => sweep.run(database.admin, workspaceFor, runUnclaimedScheduledItem, new AbortController().signal),
    snapshot: sweep.snapshot,
    advance(ms: number) {
      clock += ms;
    },
  };
}

test("a persistently failing first upload is backed off while healthy uploads and later Workspaces refresh", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("a", "b");
  await seedUploads(database, "a", 3);
  await seedUploads(database, "b", 2);
  await failProjection(database, "NEW.workspace_id = 'a' AND NEW.id = 'job-0001'");
  const projection = sweeper(database);

  expect(await projection.sweep()).toEqual({ moreWork: false });
  expect(await dirtyCounts(database)).toEqual({ a: 1 });
  expect(projection.snapshot()).toMatchObject({ refreshed: 4, failures: 1, backingOff: 1 });
  expect(warnings).toHaveBeenCalledWith("Cost projection could not refresh upload job-0001 in Workspace a", expect.any(Error));

  // The failed upload rolled back as a unit: no documents and no bucket contribution.
  expect(await database.admin.get(
    "SELECT COUNT(*)::integer AS count FROM cost_documents WHERE workspace_id = 'a' AND upload_id = 'job-0001'",
  )).toEqual({ count: 0 });
  expect(await database.admin.get("SELECT data FROM cost_buckets WHERE workspace_id = 'a' AND bucket = '2026-01-01'"))
    .toEqual({ data: expect.stringContaining('"documents":2,') });

  // The same generation waits for its retry time, then each failure doubles the delay.
  await projection.sweep();
  expect(projection.snapshot().failures).toBe(1);
  projection.advance(5_000);
  await projection.sweep();
  expect(projection.snapshot().failures).toBe(2);
  projection.advance(5_000);
  await projection.sweep();
  expect(projection.snapshot().failures).toBe(2);

  await database.admin.run("DROP TRIGGER reject_cost_projection ON cost_uploads");
  projection.advance(5_000);
  await projection.sweep();
  expect(await dirtyCounts(database)).toEqual({});
  expect(projection.snapshot()).toMatchObject({ refreshed: 5, failures: 2, backingOff: 0 });
});

test("a whole failing page or Workspace cannot stop the sweep, and the next sweep advances past the page", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("a", "b", "c");
  await seedUploads(database, "a", 60);
  await seedUploads(database, "b", 2);
  await seedUploads(database, "c", 1);
  await failProjection(database, "NEW.workspace_id = 'a'");

  const projection = sweeper(database, (id) => {
    const workspace = bindPostgresWorkspace(database.pool, id);

    return id === "c" ? { ...workspace, transaction: async () => { throw new Error("Workspace storage unavailable"); } } : workspace;
  });

  // Failures are not progress, so the sweep does not ask to run again for them.
  expect(await projection.sweep()).toEqual({ moreWork: false });
  expect(await dirtyCounts(database)).toEqual({ a: 60, c: 1 });
  expect(projection.snapshot()).toMatchObject({ refreshed: 2, failures: 51 });
  expect(warnings).toHaveBeenCalledWith("Cost projection failed for Workspace c", expect.any(Error));

  // The failed first page is skipped; the rest of the Workspace is attempted, and c is still backing off.
  expect(await projection.sweep()).toEqual({ moreWork: false });
  expect(projection.snapshot()).toMatchObject({ failures: 61, backingOff: 61 });
  await projection.sweep();
  expect(projection.snapshot().failures).toBe(61);
});

test("each sweep gives every dirty Workspace one batch and reports lock contention as no progress", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("a", "b");
  await seedUploads(database, "a", 120);
  await seedUploads(database, "b", 3);
  const projection = sweeper(database);

  expect(await projection.sweep()).toEqual({ moreWork: true });
  expect(await dirtyCounts(database)).toEqual({ a: 70 });

  const held = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();

  // Another transaction holds Workspace a's projection lock, as a deletion retaining cost history would.
  const holder = bindPostgresWorkspace(database.pool, "a").transaction(async (client) => {
    await processPostgresCostUpdates(postgresDatabase(client), 1, 10_000);
    locked.resolve();
    await held.promise;
  });

  try {
    await locked.promise;
    expect(await projection.sweep()).toEqual({ moreWork: false });
    expect(await dirtyCounts(database)).toEqual({ a: 70 });
  } finally {
    held.resolve();
    await holder;
  }

  expect(await projection.sweep()).toEqual({ moreWork: true });
  expect(await projection.sweep()).toEqual({ moreWork: false });
  expect(await dirtyCounts(database)).toEqual({});
});

test("the scheduled sweep drains a 1,000 upload backlog without waiting an interval between productive passes", async () => {
  const release = "cost-drain-test";
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  await database.seedWorkspaces("a", "b");
  await seedUploads(database, "a", 900);
  await seedUploads(database, "b", 100);
  const machineId = crypto.randomUUID();
  await createPostgresMachineRegistry(database.admin).register({ id: machineId, release, address: "localhost" });
  const sweep = createPostgresCostProjectionSweep();
  const drained = new Map<string, number>();

  // Production intervals: at least 20 passes with three seconds between them took about a minute and a half.
  const scheduler = await startLocalScheduledTasks({
    db: database.admin, machineId, leaseMs: 30_000, renewalMs: 10_000, pollMs: 3_000,
    tasks: [{ name: "cost-projection", intervalMs: 3_000, run: (runItem, signal) =>
      sweep.run(database.admin, (id) => bindPostgresWorkspace(database.pool, id), runItem, signal) }],
  });

  try {
    const started = performance.now();
    await scheduler.wake("cost-projection");

    while (drained.size < 2) {
      const dirty = await dirtyCounts(database);

      for (const id of ["a", "b"]) if (!dirty[id] && !drained.has(id)) drained.set(id, performance.now() - started);

      if (performance.now() - started > 30_000) throw new Error("The cost backlog did not drain");
      await Bun.sleep(25);
    }
  } finally {
    await scheduler.stop();
  }

  // Round-robin batches finish the small Workspace while the large one is still draining.
  const [large = Infinity, small = Infinity] = [drained.get("a"), drained.get("b")];
  expect(small).toBeLessThan(large);
  expect(large).toBeLessThan(20_000);
  expect(sweep.snapshot()).toMatchObject({ refreshed: 1_000, failures: 0 });
}, 40_000);

type Receipt = { id: string; owner: string; amount: number | null };

/** Records finished extraction receipts directly; the receipt trigger advances each upload's dirty generation. */
async function addReceipts(database: TestControlDatabase, workspaceId: string, receipts: readonly Receipt[]) {
  await database.admin.run(
    `INSERT INTO model_call_costs (workspace_id, id, owner_id, stage, amount, currency, started_at, finished_at)
     SELECT $1, id, owner, 'extraction', amount, 'USD', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z'
     FROM jsonb_to_recordset($2::jsonb) AS r(id text, owner text, amount double precision)`,
    workspaceId, JSON.stringify(receipts),
  );
}

/** Counts statements and lets a test act from another connection before one runs. */
function observedDatabase(db: PostgresDatabase, before?: (sql: string, parameters: readonly unknown[]) => Promise<void>) {
  const counts = { bucket: 0, other: 0 };

  async function observe(sql: string, parameters: readonly unknown[]) {
    await before?.(sql, parameters);

    if (sql.includes("cost_buckets")) counts.bucket += 1;
    else counts.other += 1;
  }

  const observed: PostgresDatabase = {
    all: (sql, ...parameters) => observe(sql, parameters).then(() => db.all(sql, ...parameters)),
    get: (sql, ...parameters) => observe(sql, parameters).then(() => db.get(sql, ...parameters)),
    run: (sql, ...parameters) => observe(sql, parameters).then(() => db.run(sql, ...parameters)),
    transaction: (work) => db.transaction(() => work(observed)),
    forWorkspace: (id) => db.forWorkspace(id),
  };

  return { db: observed, counts };
}

async function storedBuckets(database: TestControlDatabase, workspaceId: string) {
  return (await readCostAccounting(database.admin.forWorkspace(workspaceId))).buckets;
}

const expectBucketsMatchUploads = (database: TestControlDatabase, workspaceId: string) =>
  expectBucketsMatchUploadSnapshots(database.admin.forWorkspace(workspaceId));

test("fifty uploads sharing one hour update their buckets with one read and one write per batch", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("a");
  await seedUploads(database, "a", 50);
  const workspace = bindPostgresWorkspace(database.pool, "a");

  // Known, zero, unknown and partially reported costs share the same two buckets.
  await addReceipts(database, "a", Array.from({ length: 50 }, (_, index) => ({
    id: `first-${index}`, owner: `job-${String(index + 1).padStart(4, "0")}`,
    amount: index % 10 === 0 ? null : index % 10 === 1 ? 0 : index / 1000,
  })));

  for (const pass of ["new uploads", "late receipts"]) {
    if (pass === "late receipts") {
      await addReceipts(database, "a", Array.from({ length: 50 }, (_, index) => ({
        id: `late-${index}`, owner: `job-${String(index + 1).padStart(4, "0")}`, amount: index % 7 === 0 ? null : 0.01,
      })));
    }

    const observed = await workspace.transaction(async (client) => {
      const { db, counts } = observedDatabase(postgresDatabase(client));
      expect(await processPostgresCostUpdates(db, 50, 60_000)).toBe(false);

      return counts;
    });

    // Previously each upload read and wrote both of its buckets: 200 bucket statements.
    expect({ pass, bucketStatements: observed.bucket }).toEqual({ pass, bucketStatements: 2 });
    expect(await expectBucketsMatchUploads(database, "a")).toBe(2);
  }

  expect((await storedBuckets(database, "a")).get("2026-01-01T00")).toMatchObject({
    documents: 50, costs: { total: { reported_calls: 100 - 13, unreported_calls: 5 + 8 } },
  });
});

test("batched bucket deltas match upload snapshots through failures, rollback and concurrent dirty generations", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("a");
  await seedUploads(database, "a", 6);
  await addReceipts(database, "a", ["job-0001", "job-0002", "job-0003"].map((owner, index) => ({ id: `r${index}`, owner, amount: 0.1 })));
  const workspace = bindPostgresWorkspace(database.pool, "a");
  const projection = sweeper(database);

  // A failing upload rolls back alone and adds nothing to the buckets the others update.
  await failProjection(database, "NEW.id = 'job-0002'");
  await projection.sweep();
  expect(await dirtyCounts(database)).toEqual({ a: 1 });
  await expectBucketsMatchUploads(database, "a");
  expect((await storedBuckets(database, "a")).get("2026-01-01")).toMatchObject({ documents: 5 });

  // A batch that rolls back leaves buckets, snapshots and dirty generations untouched.
  await database.admin.run("DROP TRIGGER reject_cost_projection ON cost_uploads");
  await addReceipts(database, "a", [{ id: "r3", owner: "job-0001", amount: 0.2 }]);
  const before = await storedBuckets(database, "a");
  await expect(workspace.transaction(async (client) => {
    await processPostgresCostUpdates(postgresDatabase(client), 50, 60_000);
    throw new Error("Fixture rollback");
  })).rejects.toThrow("Fixture rollback");
  expect(await storedBuckets(database, "a")).toEqual(before);
  expect(await dirtyCounts(database)).toEqual({ a: 2 });

  // A receipt that commits while job-0003 is refreshing advances its generation, so it stays dirty.
  await addReceipts(database, "a", [{ id: "r4", owner: "job-0003", amount: 0.3 }]);
  let raced = false;

  await workspace.transaction(async (client) => {
    const { db } = observedDatabase(postgresDatabase(client), async (sql, parameters) => {
      if (raced || !sql.startsWith("DELETE FROM cost_dirty") || parameters[0] !== "job-0003") return;
      raced = true;
      await addReceipts(database, "a", [{ id: "r5", owner: "job-0003", amount: 0.4 }]);
    });

    expect(await processPostgresCostUpdates(db, 50, 60_000)).toBe(true);
  });

  expect(raced).toBe(true);
  expect(await dirtyCounts(database)).toEqual({ a: 1 });
  await expectBucketsMatchUploads(database, "a");

  await workspace.transaction((client) => processPostgresCostUpdates(postgresDatabase(client), 50, 60_000));
  expect(await dirtyCounts(database)).toEqual({});
  await expectBucketsMatchUploads(database, "a");
  expect((await storedBuckets(database, "a")).get("2026-01-01T00")?.costs.total.amount).toBeCloseTo(0.1 + 0.1 + 0.2 + 0.1 + 0.3 + 0.4, 12);
});
