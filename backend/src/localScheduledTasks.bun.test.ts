import { expect, test } from "bun:test";
import { startLocalScheduledTasks } from "./localScheduledTasks";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

test("a recurring task cancels after failed renewals and another machine repeats the same occurrence", async () => {
  const release = "scheduled-test";
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { admin: db } = database;
  const machines = createPostgresMachineRegistry(db);
  const primary = crypto.randomUUID();
  const standby = crypto.randomUUID();
  const name = "lease-watchdog";
  const scheduler = { db, leaseMs: 600, renewalMs: 100, pollMs: 20 };
  const entered = Promise.withResolvers<Date>();
  const canceled = Promise.withResolvers<void>();
  const repeated = Promise.withResolvers<Date>();

  for (const id of [primary, standby]) await machines.register({ id, release, address: "localhost" });
  await db.run(`
    CREATE FUNCTION reject_scheduled_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.claimed_by = TG_ARGV[0]::uuid AND NEW.claim_token = OLD.claim_token
        AND NEW.claim_expires_at > OLD.claim_expires_at THEN
        RAISE EXCEPTION 'Fixture renewal failed';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER reject_scheduled_renewal BEFORE UPDATE ON scheduled_tasks
      FOR EACH ROW EXECUTE FUNCTION reject_scheduled_renewal('${primary}');
  `);

  async function readOccurrence() {
    const row = await db.get<{ next_run_at: Date }>("SELECT next_run_at FROM scheduled_tasks WHERE name = $1", name);

    if (!row) throw new Error("Scheduled occurrence is missing");

    return row.next_run_at;
  }

  const first = await startLocalScheduledTasks({
    ...scheduler, machineId: primary, tasks: [{ name, intervalMs: 60_000, async run(runItem, signal) {
      await runItem("effect", async () => {
        entered.resolve(await readOccurrence());
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      });

      try {
        await expect(runItem("late-effect", async () => {
          throw new Error("The expired task dispatched more work");
        })).rejects.toThrow("Scheduled task lease expired or was transferred");
        canceled.resolve();
      } catch (error) {
        canceled.reject(error);
      }
    } }],
  });

  try {
    const originalOccurrence = await entered.promise;
    await canceled.promise;
    await first.stop();

    const second = await startLocalScheduledTasks({
      ...scheduler, machineId: standby, tasks: [{ name, intervalMs: 60_000, async run(runItem) {
        await runItem("effect", async () => { repeated.resolve(await readOccurrence()); });
      } }],
    });

    try {
      expect(await repeated.promise).toEqual(originalOccurrence);
      await second.stop();
      expect(await readOccurrence()).not.toEqual(originalOccurrence);
    } finally {
      await second.stop();
    }
  } finally {
    first.interrupt();
    await first.stop();
  }
});
