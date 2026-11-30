import { allowPostgresSourceDeletionIo, type PostgresDatabase } from "./postgresConnection";
import type { RunScheduledItem } from "./scheduledTaskItem";

const objectCleanupTasks = [
  "source-retention", "source-staging", "evaluation-library", "retained-objects",
  "original-moves", "expired-rows", "deferred-object-deletes",
];

const exportBarrier = "119000120";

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
  return Boolean(await db.get(
    `SELECT 1 WHERE EXISTS (
      SELECT 1 FROM scheduled_tasks WHERE name = ANY($1::text[]) AND claim_expires_at > clock_timestamp()
    ) OR EXISTS (
      SELECT 1 FROM workspace_deletion_intents WHERE lease_expires_at > clock_timestamp()
    )`,
    objectCleanupTasks,
  ));
}

export function protectInstallationObjectDelete(db: PostgresDatabase, key: string, remove: () => Promise<void>) {
  return db.transaction(async (tx) => {
    if (await workspaceObjectCleanupIsHeld(tx)) {
      await tx.run("INSERT INTO installation_object_deletions (object_key) VALUES ($1) ON CONFLICT DO NOTHING", key);
    } else {
      await allowPostgresSourceDeletionIo(tx);
      await remove();
    }
  });
}

export async function deleteDeferredInstallationObjects(
  db: PostgresDatabase,
  remove: (key: string) => Promise<void>,
  runItem: RunScheduledItem,
) {
  const keys = await db.all<{ object_key: string }>(
    "SELECT object_key FROM installation_object_deletions ORDER BY object_key LIMIT 500",
  );

  for (const { object_key: key } of keys) {
    await runItem(key, () => protectInstallationObjectDelete(db, key, async () => {
      await remove(key);
      await db.run("DELETE FROM installation_object_deletions WHERE object_key = $1", key);
    }));
  }
}
