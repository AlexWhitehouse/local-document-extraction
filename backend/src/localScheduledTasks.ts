import type { RunScheduledItem, ScheduledTaskOutcome } from "./scheduledTaskItem";
import type { PostgresDatabase } from "./postgresConnection";

type Task = {
  name: string;
  /** Configured tasks have no default row and advance their own next_run_at. */
  intervalMs: number | null;
  available?(): Promise<boolean>;
  run(item: RunScheduledItem, signal: AbortSignal): Promise<ScheduledTaskOutcome | void>;
};

type TaskClaim = { name: string; claim_token: string; remaining_ms: number };

const remainingTime = "EXTRACT(epoch FROM (claim_expires_at - clock_timestamp()))::double precision * 1000 AS remaining_ms";

/**
 * Recurring work runs at least once per due interval when a machine is available.
 * A machine can lose its lease after applying an effect and before acknowledging
 * completion. Make effects safe to repeat, or fence them with the item claim.
 */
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

  const active = new Map<string, {
    claim: TaskClaim; abort: AbortController; updateDeadline(deadline: number | undefined): void; work: Promise<void>;
  }>();

  const enabledByDefault = tasks.flatMap(({ name, intervalMs }) => intervalMs === null ? [] : [name]);
  const safetyMarginMs = Math.min(1_000, leaseMs / 4);
  const localDeadline = (startedAt: number, claim: TaskClaim) => startedAt + claim.remaining_ms - safetyMarginMs;

  await db.run(
    "INSERT INTO scheduled_tasks (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", enabledByDefault,
  );

  let stopped = false;
  let polling: Promise<void> | undefined;
  let renewing: Promise<void> | undefined;
  let wakeup: ReturnType<typeof setTimeout> | undefined;
  let pollRequested = false;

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
           SELECT name, claim_token, claim_expires_at FROM scheduled_tasks
           WHERE name = $1 AND claim_token = $2 AND claim_expires_at > clock_timestamp() FOR SHARE
         ), expired AS (
           SELECT i.item_id FROM scheduled_task_items i JOIN owner o ON o.name = i.task_name
           WHERE i.item_id = $3 AND i.claim_expires_at <= clock_timestamp() FOR UPDATE OF i SKIP LOCKED
         ), recovered AS (
           UPDATE scheduled_task_items i SET claim_token = $2, claim_expires_at = o.claim_expires_at
           FROM expired e CROSS JOIN owner o WHERE i.task_name = $1 AND i.item_id = e.item_id RETURNING 1
         ), inserted AS (
           INSERT INTO scheduled_task_items (task_name, item_id, claim_token, claim_expires_at)
           SELECT name, $3, claim_token, claim_expires_at FROM owner
           WHERE NOT EXISTS (SELECT 1 FROM scheduled_task_items WHERE task_name = $1 AND item_id = $3)
           ON CONFLICT DO NOTHING RETURNING 1
         )
         SELECT * FROM recovered UNION ALL SELECT * FROM inserted`,
        claim.name, claim.claim_token, id,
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
    const startedAt = performance.now();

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
       RETURNING name, claim_token, ${remainingTime}`,
      machineId, leaseMs, available,
    );

    for (const claim of claims) {
      const task = registered.get(claim.name);

      if (!task || stopped) {
        await settle(claim, null, false);
        continue;
      }

      const abort = new AbortController();
      const expire = () => abort.abort(new Error("Scheduled task lease expired or was transferred"));
      let deadline = localDeadline(startedAt, claim);
      let watchdog: ReturnType<typeof setTimeout> | undefined;

      function armWatchdog() {
        clearTimeout(watchdog);
        const remaining = deadline - performance.now();

        if (remaining <= 0) expire();
        else watchdog = setTimeout(expire, Math.floor(remaining));
      }

      armWatchdog();

      let repeat = false;

      const work = Promise.resolve().then(() => {
        abort.signal.throwIfAborted();

        return task.run(itemRunner(claim, abort.signal), abort.signal);
      })
        .then(async (outcome) => {
          const completed = task.intervalMs !== null && !abort.signal.aborted;

          // A productive pass with work left becomes due now and is claimed again
          // through the lease, so other machines and tasks still interleave.
          repeat = completed && outcome?.moreWork === true;
          await settle(claim, abort.signal.aborted ? null : repeat ? 0 : task.intervalMs, completed);
        })
        .catch(async (error) => {
          if (!abort.signal.aborted) console.warn(`Scheduled task ${claim.name} failed`, error);
          await settle(claim, abort.signal.aborted || task.intervalMs === null ? null : Math.min(task.intervalMs, 30_000), false);
        })
        .catch((error) => console.warn(`Could not release scheduled task ${claim.name}`, error))
        .finally(() => {
          clearTimeout(watchdog);
          active.delete(claim.name);

          if (repeat) requestPoll();
        });

      active.set(claim.name, {
        claim, abort, work,
        updateDeadline(replacement) {
          if (abort.signal.aborted) return;

          if (replacement === undefined || performance.now() >= deadline) expire();
          else {
            deadline = replacement;
            armWatchdog();
          }
        },
      });
    }
  }

  function arm(delay: number) {
    if (stopped) return;
    wakeup = setTimeout(() => {
      polling = poll().catch((error) => console.warn("Scheduled task claim failed", error)).finally(() => {
        polling = undefined;
        const requested = pollRequested;
        pollRequested = false;
        arm(requested ? 0 : pollMs * (0.75 + Math.random() * 0.5));
      });
    }, delay);
  }

  function requestPoll() {
    if (stopped) return;

    if (polling) pollRequested = true;
    else {
      clearTimeout(wakeup);
      arm(0);
    }
  }

  const renewal = setInterval(() => {
    if (renewing || !active.size) return;
    const tasks = Array.from(active.values()).filter(({ abort }) => !abort.signal.aborted);

    if (!tasks.length) return;
    const startedAt = performance.now();
    renewing = db.transaction(async (tx) => {
      await tx.run("SET LOCAL synchronous_commit = on");

      const renewed = await tx.all<TaskClaim>(
        `UPDATE scheduled_tasks SET claim_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
         WHERE claimed_by = $1 AND claim_token = ANY($3::uuid[]) AND claim_expires_at > clock_timestamp()
           AND EXISTS (SELECT 1 FROM machines m WHERE m.id = $1) RETURNING name, claim_token, ${remainingTime}`,
        machineId, leaseMs, tasks.map(({ claim }) => claim.claim_token),
      );

      await tx.run(
        `UPDATE scheduled_task_items i SET claim_expires_at = t.claim_expires_at FROM scheduled_tasks t
         WHERE i.claim_token = t.claim_token AND i.task_name = t.name AND i.claim_token = ANY($1::uuid[])
           AND i.claim_expires_at > clock_timestamp()`,
        renewed.map(({ claim_token }) => claim_token),
      );

      return renewed;
    }).then((renewed) => {
      const deadlines = new Map(renewed.map((claim) => [claim.claim_token, localDeadline(startedAt, claim)]));

      for (const task of tasks) {
        if (active.get(task.claim.name) === task) task.updateDeadline(deadlines.get(task.claim.claim_token));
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
    interrupt() {
      // Work in an atomic file or database operation can settle before giving
      // up its claim. If this process exits first, the next machine uses expiry.
      for (const { abort } of active.values()) abort.abort(new Error("Machine is leaving the installation"));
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
