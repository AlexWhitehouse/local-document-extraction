import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { startLocalScheduledTasks } from "./localScheduledTasks";
import { bindPostgresWorkspace, postgresDatabase } from "./postgresConnection";
import { createPostgresCostProjectionSweep, processPostgresCostUpdates } from "./postgresCostProjection";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { runUnclaimedScheduledItem } from "./scheduledTaskItem";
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
