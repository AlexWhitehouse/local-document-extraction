import type { PostgresDatabase } from "./postgresConnection";
import type { RunScheduledItem, ScheduledTaskOutcome } from "./scheduledTaskItem";

const objectCleanupTasks = [
  "source-retention", "source-staging", "evaluation-library", "retained-objects",
  "original-moves", "expired-rows", "deferred-object-deletes",
];

const exportBarrier = "119000120";

const deleteRetryDelay = "75 seconds";

export async function holdInstallationObjectCleanup(db: PostgresDatabase, active: boolean) {
  await db.transaction(async (tx) => {
    await tx.run(`SELECT pg_advisory_xact_lock(${exportBarrier})`);
    await tx.run(
      `INSERT INTO scheduled_tasks (name, export_hold_until)
       SELECT unnest($1::text[]), CASE WHEN $2 THEN clock_timestamp() + interval '90 seconds' END
       ON CONFLICT (name) DO UPDATE SET export_hold_until = EXCLUDED.export_hold_until`,
      objectCleanupTasks, active,
    );
  });
}

export async function workspaceObjectCleanupIsHeld(db: PostgresDatabase) {
  await db.run(`SELECT pg_advisory_xact_lock_shared(${exportBarrier})`);

  return Boolean(await db.get("SELECT 1 FROM scheduled_tasks WHERE name = 'deferred-object-deletes' AND export_hold_until > clock_timestamp()"));
}

export async function installationObjectCleanupIsBusy(db: PostgresDatabase) {
  // The upgrade command can export a database before applying the reservation migration.
  const reservationTable = await db.get("SELECT 1 WHERE to_regclass('installation_object_delete_reservations') IS NOT NULL");

  if (reservationTable) {
    const reservations = await db.get<{ retry_required: boolean | null }>(
      "SELECT bool_or(retry_at <= clock_timestamp()) AS retry_required FROM installation_object_delete_reservations",
    );

    // A failed or interrupted request may still delete its object. Release the
    // export hold by failing the backup so the sweeper can finish the delete.
    if (reservations?.retry_required) throw new Error("An unfinished Source delete must be retried before backup. Try again after deferred cleanup runs.");

    if (reservations?.retry_required === false) return true;
  }

  return Boolean(await db.get(
    `SELECT 1 WHERE EXISTS (
      SELECT 1 FROM scheduled_tasks WHERE name = ANY($1::text[]) AND claim_expires_at > clock_timestamp()
    ) OR EXISTS (
      SELECT 1 FROM workspace_deletion_intents WHERE lease_expires_at > clock_timestamp()
    )`,
    objectCleanupTasks,
  ));
}

export async function protectInstallationObjectDelete(db: PostgresDatabase, key: string, remove: () => Promise<void>) {
  const reservation = await db.transaction(async (tx) => {
    if (await workspaceObjectCleanupIsHeld(tx)) {
      await queueInstallationObjectDeletes(tx, [key]);

      return null;
    }

    return tx.get<{ token: string }>(
      `INSERT INTO installation_object_delete_reservations AS r (object_key, token, retry_at)
       VALUES ($1, gen_random_uuid(), clock_timestamp() + $2::interval)
       ON CONFLICT (object_key) DO UPDATE SET token = excluded.token, retry_at = excluded.retry_at
       WHERE r.retry_at <= clock_timestamp()
       RETURNING token`, key, deleteRetryDelay,
    );
  });

  if (!reservation) return;

  // A successful retry of an immutable Source key also settles a previous
  // ambiguous attempt. The token keeps a late acknowledgement from clearing a retry.
  await remove();
  await db.transaction(async (tx) => {
    if (await tx.run("DELETE FROM installation_object_delete_reservations WHERE object_key = $1 AND token = $2", key, reservation.token)) {
      await tx.run("DELETE FROM installation_object_deletions WHERE object_key = $1", key);
    }
  });
}

export async function queueInstallationObjectDeletes(db: PostgresDatabase, keys: string[]) {
  await db.run(`INSERT INTO installation_object_deletions (object_key)
    SELECT DISTINCT unnest($1::text[]) ORDER BY 1 ON CONFLICT DO NOTHING`, keys);
}

/** Batch size, concurrency and time budget of one deferred delete run. */
export type DeferredDeleteDrain = {
  batchSize: number;
  concurrency: number;
  budgetMs: number;
  now: () => number;
};

/**
 * 500 keys stay under the S3 DeleteObjects limit of 1,000. The budget is well
 * inside the 120 s task lease, and a run that spends it asks to run again.
 */
const defaultDrain: DeferredDeleteDrain = { batchSize: 500, concurrency: 4, budgetMs: 20_000, now: () => performance.now() };

/**
 * Claims and deletes batches until the queue is empty, a batch fails or the
 * budget runs out. Claims run one at a time, so concurrent batches never share
 * a key. Reservations fence each batch, so a machine that lost its lease
 * cannot acknowledge a batch another machine claimed again.
 */
export async function deleteDeferredInstallationObjects(
  db: PostgresDatabase,
  remove: (keys: string[], signal?: AbortSignal) => Promise<string[]>,
  runItem: RunScheduledItem,
  drain: Partial<DeferredDeleteDrain> = {},
): Promise<ScheduledTaskOutcome> {
  const { batchSize, concurrency, budgetMs, now } = { ...defaultDrain, ...drain };

  const due = (limit: string) => `SELECT object_key FROM installation_object_deletions d WHERE NOT EXISTS (
      SELECT 1 FROM installation_object_delete_reservations r
      WHERE r.object_key = d.object_key AND r.retry_at > statement_timestamp()
    )
    UNION SELECT object_key FROM installation_object_delete_reservations WHERE retry_at <= statement_timestamp()
    ORDER BY object_key LIMIT ${limit}`;

  if (!await db.get(`SELECT 1 FROM (${due("1")}) AS due LIMIT 1`)) return { moreWork: false };

  let moreWork = false;

  await runItem("object-delete-batch", async (claim) => {
    const deadline = now() + budgetMs;
    let stopped = false;
    let claiming = Promise.resolve<unknown>(undefined);

    const claimBatch = async () => {
      if (stopped || now() >= deadline) return null;
      claim?.signal.throwIfAborted();
      const token = crypto.randomUUID();

      const batch = await db.transaction(async (tx) => {
        if (await workspaceObjectCleanupIsHeld(tx)) return [];
        claim?.signal.throwIfAborted();

        return tx.all<{ object_key: string }>(`
          INSERT INTO installation_object_delete_reservations AS r (object_key, token, retry_at)
          SELECT object_key, $1, clock_timestamp() + $2::interval FROM (${due("$3")}) AS due
          ORDER BY object_key
          ON CONFLICT (object_key) DO UPDATE SET token = excluded.token, retry_at = excluded.retry_at
          WHERE r.retry_at <= clock_timestamp()
          RETURNING object_key`, token, deleteRetryDelay, batchSize);
      });

      // A short batch means the queue is empty, held for export, or reserved by batches in flight.
      if (batch.length < batchSize) stopped = true;

      return batch.length ? { token, keys: batch.map(({ object_key }) => object_key) } : null;
    };

    const nextBatch = () => {
      const next = claiming.then(claimBatch);
      claiming = next.catch(() => undefined);

      return next;
    };

    const deleteBatch = async ({ token, keys }: { token: string; keys: string[] }) => {
      claim?.signal.throwIfAborted();
      const removed = await remove(keys, claim?.signal);

      // Use the same reservation-before-queue lock order as immediate deletes.
      await db.transaction(async (tx) => {
        const acknowledged = await tx.all<{ object_key: string }>(`
          DELETE FROM installation_object_delete_reservations WHERE object_key IN (
            SELECT object_key FROM installation_object_delete_reservations
            WHERE token = $1 AND object_key = ANY($2::text[]) ORDER BY object_key FOR UPDATE
          ) AND token = $1 RETURNING object_key`, token, removed);

        await tx.run("DELETE FROM installation_object_deletions WHERE object_key = ANY($1::text[])",
          acknowledged.map(({ object_key }) => object_key));
      });

      if (removed.length !== keys.length) throw new Error("Some installation Source objects could not be deleted. Cleanup will retry.");
    };

    const worker = async () => {
      try {
        for (let batch = await nextBatch(); batch; batch = await nextBatch()) await deleteBatch(batch);
      } catch (error) {
        stopped = true;
        throw error;
      }
    };

    for (const result of await Promise.allSettled(Array.from({ length: concurrency }, worker))) {
      if (result.status === "rejected") throw result.reason;
    }

    // Only a run that spent its budget on full batches asks to continue.
    moreWork = !stopped;
  });

  return { moreWork };
}
