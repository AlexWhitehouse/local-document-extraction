import type { RunScheduledItem } from "./scheduledTaskItem";
import type { PostgresDatabase } from "./postgresConnection";

type Task = {
  name: string;
  /** Configured tasks have no default row and advance their own next_run_at. */
  intervalMs: number | null;
  available?(): Promise<boolean>;
  run(item: RunScheduledItem): Promise<void>;
};

type TaskClaim = { name: string; claim_token: string };

export async function startLocalScheduledTasks({
  db, machineId, leaseMs, renewalMs, pollMs, tasks,
}: {
  db: PostgresDatabase;
  machineId: string;
  leaseMs: number;
  renewalMs: number;
  pollMs: number;
  tasks: readonly Task[];
}) {
  const registered = new Map(tasks.map((task) => [task.name, task]));
  const active = new Map<string, { claim: TaskClaim; abort: AbortController; work: Promise<void> }>();
  const enabledByDefault = tasks.flatMap(({ name, intervalMs }) => intervalMs === null ? [] : [name]);

  await db.run(
    "INSERT INTO scheduled_tasks (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", enabledByDefault,
  );

  let stopped = false;
  let polling: Promise<void> | undefined;
  let renewing: Promise<void> | undefined;
  let wakeup: ReturnType<typeof setTimeout> | undefined;

  async function settle(claim: TaskClaim, delay: number | null, succeeded: boolean) {
    await db.run(
      `UPDATE scheduled_tasks SET claimed_by = NULL, claim_token = NULL, claim_expires_at = NULL,
         next_run_at = COALESCE(clock_timestamp() + $3 * interval '1 millisecond', next_run_at),
         last_finished_at = CASE WHEN $4 THEN clock_timestamp() ELSE last_finished_at END
       WHERE name = $1 AND claim_token = $2 AND claim_expires_at > clock_timestamp()`,
      claim.name, claim.claim_token, delay, succeeded,
    );
  }

  function itemRunner(claim: TaskClaim, signal: AbortSignal): RunScheduledItem {
    return async (id, work) => {
      signal.throwIfAborted();

      const acquired = await db.get(
        `WITH owner AS MATERIALIZED (
           SELECT name, claim_token FROM scheduled_tasks WHERE name = $1 AND claim_token = $2 AND claim_expires_at > clock_timestamp()
         ), expired AS (
           SELECT i.item_id FROM scheduled_task_items i JOIN owner o ON o.name = i.task_name
           WHERE i.item_id = $3 AND i.claim_expires_at <= clock_timestamp() FOR UPDATE OF i SKIP LOCKED
         ), recovered AS (
           UPDATE scheduled_task_items i SET claim_token = $2, claim_expires_at = clock_timestamp() + $4 * interval '1 millisecond'
           FROM expired e WHERE i.task_name = $1 AND i.item_id = e.item_id RETURNING 1
         ), inserted AS (
           INSERT INTO scheduled_task_items (task_name, item_id, claim_token, claim_expires_at)
           SELECT name, $3, claim_token, clock_timestamp() + $4 * interval '1 millisecond' FROM owner
           WHERE NOT EXISTS (SELECT 1 FROM scheduled_task_items WHERE task_name = $1 AND item_id = $3)
           ON CONFLICT DO NOTHING RETURNING 1
         )
         SELECT * FROM recovered UNION ALL SELECT * FROM inserted`,
        claim.name, claim.claim_token, id, leaseMs,
      );

      if (!acquired) return false;

      try {
        signal.throwIfAborted();
        await work({ taskName: claim.name, token: claim.claim_token, signal });

        return true;
      } finally {
        await db.run("DELETE FROM scheduled_task_items WHERE task_name = $1 AND item_id = $2 AND claim_token = $3", claim.name, id, claim.claim_token);
      }
    };
  }

  async function poll() {
    const available: string[] = [];

    for (const task of tasks) {
      if (active.has(task.name)) continue;

      if (!task.available || await task.available()) available.push(task.name);
    }

    if (!available.length) return;

    const claims = await db.all<TaskClaim>(
      `UPDATE scheduled_tasks t SET claimed_by = $1, claim_token = gen_random_uuid(),
         claim_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
       WHERE name IN (
         SELECT name FROM scheduled_tasks
         WHERE name = ANY($3::text[]) AND next_run_at <= clock_timestamp()
           AND (claim_expires_at IS NULL OR claim_expires_at <= clock_timestamp())
           AND (export_hold_until IS NULL OR export_hold_until <= clock_timestamp())
           AND EXISTS (
             SELECT 1 FROM machines m JOIN installation_runtime r ON m.release IN (r.schema_release, r.oldest_supported_release)
             WHERE m.id = $1 AND NOT m.draining AND NOT r.maintenance
             FOR SHARE OF r
           )
         ORDER BY next_run_at FOR UPDATE SKIP LOCKED
       )
       RETURNING name, claim_token`,
      machineId, leaseMs, available,
    );

    for (const claim of claims) {
      const task = registered.get(claim.name);

      if (!task || stopped) {
        await settle(claim, task?.intervalMs === null ? null : 0, false);
        continue;
      }

      const abort = new AbortController();

      const work = Promise.resolve().then(() => task.run(itemRunner(claim, abort.signal)))
        .then(() => settle(claim, task.intervalMs, task.intervalMs !== null && !abort.signal.aborted))
        .catch(async (error) => {
          console.warn(`Scheduled task ${claim.name} failed`, error);
          await settle(claim, task.intervalMs === null ? null : Math.min(task.intervalMs, 30_000), false);
        })
        .catch((error) => console.warn(`Could not release scheduled task ${claim.name}`, error))
        .finally(() => active.delete(claim.name));

      active.set(claim.name, { claim, abort, work });
    }
  }

  function arm(delay: number) {
    if (stopped) return;
    wakeup = setTimeout(() => {
      polling = poll().catch((error) => console.warn("Scheduled task claim failed", error)).finally(() => {
        polling = undefined;
        arm(pollMs * (0.75 + Math.random() * 0.5));
      });
    }, delay);
  }

  const renewal = setInterval(() => {
    if (renewing || !active.size) return;
    const tasks = [...active.values()];
    renewing = db.transaction(async (tx) => {
      await tx.run("SET LOCAL synchronous_commit = off");

      const renewed = await tx.all<TaskClaim>(
        `UPDATE scheduled_tasks SET claim_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
         WHERE claimed_by = $1 AND claim_token = ANY($3::uuid[]) AND claim_expires_at > clock_timestamp()
           AND EXISTS (SELECT 1 FROM machines m WHERE m.id = $1) RETURNING name, claim_token`,
        machineId, leaseMs, tasks.map(({ claim }) => claim.claim_token),
      );

      const names = new Set(renewed.map(({ name }) => name));
      await tx.run(
        `UPDATE scheduled_task_items SET claim_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
         WHERE claim_token = ANY($1::uuid[]) AND claim_expires_at > clock_timestamp()`,
        renewed.map(({ claim_token }) => claim_token), leaseMs,
      );

      for (const { claim, abort } of tasks) {
        if (!names.has(claim.name)) abort.abort(new Error("Scheduled task lease expired or was transferred"));
      }
    }).catch((error) => console.warn("Scheduled task lease renewal failed", error)).finally(() => { renewing = undefined; });
  }, renewalMs);

  arm(Math.random() * pollMs);

  return {
    async wake(name: string) {
      await db.run(
        "UPDATE scheduled_tasks SET next_run_at = LEAST(next_run_at, clock_timestamp()) WHERE name = $1 AND claim_token IS NULL", name,
      );

      if (!polling) {
        clearTimeout(wakeup);
        arm(0);
      }
    },
    async interrupt() {
      const interrupted = [...active.values()];

      for (const { abort } of interrupted) abort.abort(new Error("Machine is leaving the installation"));
      await Promise.all(interrupted.map(({ claim }) => settle(claim, registered.get(claim.name)?.intervalMs === null ? null : 0, false)));
    },
    async stop() {
      stopped = true;
      clearTimeout(wakeup);
      await polling;

      for (const { claim, abort } of active.values()) {
        if (registered.get(claim.name)?.intervalMs === null) abort.abort(new Error("Machine is stopping"));
      }

      await Promise.all(Array.from(active.values(), ({ work }) => work));
      clearInterval(renewal);
      await renewing;
    },
  };
}
