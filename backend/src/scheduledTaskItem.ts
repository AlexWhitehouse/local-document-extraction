import type { PostgresDatabase } from "./postgresConnection";

export type ScheduledItemClaim = { taskName: string; token: string; signal: AbortSignal };

export type RunScheduledItem = (id: string, work: (claim?: ScheduledItemClaim) => Promise<void>) => Promise<boolean>;

/** Hold the task and item locks through the caller's durable transition. */
export async function lockScheduledItem(db: PostgresDatabase, id: string, claim?: ScheduledItemClaim): Promise<boolean> {
  if (!claim) return true;

  if (claim.signal.aborted) return false;

  const owner = await db.get<{ owns: boolean }>("SELECT lock_scheduled_item($1, $2, $3) AS owns", claim.taskName, id, claim.token);

  return owner?.owns ?? false;
}

export const runUnclaimedScheduledItem: RunScheduledItem = async (_id, work) => {
  await work();

  return true;
};
