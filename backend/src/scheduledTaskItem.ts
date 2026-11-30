import type { PostgresDatabase } from "./postgresConnection";

export type ScheduledItemClaim = { taskName: string; token: string; signal: AbortSignal };

export type RunScheduledItem = (id: string, work: (claim?: ScheduledItemClaim) => Promise<void>) => Promise<boolean>;

/** Hold the task and item locks through the caller's durable transition. */
export async function lockScheduledItem(db: PostgresDatabase, id: string, claim?: ScheduledItemClaim): Promise<boolean> {
  if (!claim) return true;

  if (claim.signal.aborted) return false;

  const owner = await db.get(
    `SELECT name FROM scheduled_tasks WHERE name = $1 AND claim_token = $2
     AND claim_expires_at > clock_timestamp() FOR SHARE`, claim.taskName, claim.token,
  );

  if (!owner) return false;

  return Boolean(await db.get(
    `SELECT item_id FROM scheduled_task_items WHERE task_name = $1 AND item_id = $2 AND claim_token = $3
     AND claim_expires_at > clock_timestamp() FOR UPDATE`, claim.taskName, id, claim.token,
  ));
}

export const runUnclaimedScheduledItem: RunScheduledItem = async (_id, work) => {
  await work();

  return true;
};
