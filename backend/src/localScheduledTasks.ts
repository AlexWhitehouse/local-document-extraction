import type { PostgresDatabase } from "./postgresConnection";

type Task = { name: string; intervalMs: number; run(signal: AbortSignal): Promise<void> };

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
  const names = [...registered.keys()];

  await db.run(
    "INSERT INTO scheduled_tasks (name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", names,
  );

  let stopped = false;
  let polling: Promise<void> | undefined;
  let renewing: Promise<void> | undefined;
  let wakeup: ReturnType<typeof setTimeout> | undefined;

  async function settle(claim: TaskClaim, delay: number, succeeded: boolean) {
    await db.run(
      `UPDATE scheduled_tasks SET claimed_by = NULL, claim_token = NULL, claim_expires_at = NULL,
         next_run_at = clock_timestamp() + $3 * interval '1 millisecond',
         last_finished_at = CASE WHEN $4 THEN clock_timestamp() ELSE last_finished_at END
       WHERE name = $1 AND claim_token = $2 AND claim_expires_at > clock_timestamp()`,
      claim.name, claim.claim_token, delay, succeeded,
    );
  }

  async function poll() {
    const available = names.filter((name) => !active.has(name));

    if (!available.length) return;

    const claims = await db.all<TaskClaim>(
      `UPDATE scheduled_tasks t SET claimed_by = $1, claim_token = gen_random_uuid(),
         claim_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
       WHERE name IN (
         SELECT name FROM scheduled_tasks
         WHERE name = ANY($3::text[]) AND next_run_at <= clock_timestamp()
           AND (claim_expires_at IS NULL OR claim_expires_at <= clock_timestamp())
           AND EXISTS (
             SELECT 1 FROM machines m JOIN installation_runtime r ON r.schema_release = m.release
             WHERE m.id = $1 AND NOT m.draining AND NOT r.maintenance
           )
         ORDER BY next_run_at FOR UPDATE SKIP LOCKED
       )
       RETURNING name, claim_token`,
      machineId, leaseMs, available,
    );

    for (const claim of claims) {
      const task = registered.get(claim.name);

      if (!task || stopped) {
        await settle(claim, 0, false);
        continue;
      }

      const abort = new AbortController();

      const work = Promise.resolve().then(() => task.run(abort.signal))
        .then(() => settle(claim, task.intervalMs, !abort.signal.aborted))
        .catch(async (error) => {
          console.warn(`Scheduled task ${claim.name} failed`, error);
          await settle(claim, Math.min(task.intervalMs, 30_000), false);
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

      const renewed = await tx.all<Pick<TaskClaim, "name">>(
        `UPDATE scheduled_tasks SET claim_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
         WHERE claimed_by = $1 AND claim_token = ANY($3::uuid[]) AND claim_expires_at > clock_timestamp() RETURNING name`,
        machineId, leaseMs, tasks.map(({ claim }) => claim.claim_token),
      );

      const names = new Set(renewed.map(({ name }) => name));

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
    async stop() {
      stopped = true;
      clearTimeout(wakeup);
      await polling;
      await Promise.all(Array.from(active.values(), ({ work }) => work));
      clearInterval(renewal);
      await renewing;
    },
  };
}
