import { lstat } from "node:fs/promises";
import { join } from "node:path";

export function pendingMachineJoinDirectory(state: string) {
  return join(state, ".pending-machine-join");
}

export async function hasPendingMachineJoin(state: string) {
  return Boolean(await lstat(pendingMachineJoinDirectory(state), { throwIfNoEntry: false }));
}
