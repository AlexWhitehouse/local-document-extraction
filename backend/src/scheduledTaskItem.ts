export type RunScheduledItem = (id: string, work: () => Promise<void>) => Promise<boolean>;

export const runUnclaimedScheduledItem: RunScheduledItem = async (_id, work) => {
  await work();

  return true;
};
