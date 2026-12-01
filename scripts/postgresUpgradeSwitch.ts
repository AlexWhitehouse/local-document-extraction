import { lstat, rename, rm } from "node:fs/promises";
import { hasFilesystemErrorCode } from "../backend/src/localStatePaths";

type ClusterPaths = { data: string; postgres: string; oldData: string; oldPostgres: string };

export async function switchPostgresUpgrade(
  paths: ClusterPaths, newData: string, newPostgres: string, checkpoint: (renamed: number) => Promise<void>,
) {
  const renames = [
    [paths.data, paths.oldData], [newData, paths.data],
    [paths.postgres, paths.oldPostgres], [newPostgres, paths.postgres],
  ] as const;

  for (const [index, [from, to]] of renames.entries()) {
    await rename(from, to);
    await checkpoint(index + 1);
  }
}

export async function rollBackPostgresUpgradeSwitch(paths: ClusterPaths) {
  // A rename may have completed immediately before the journal write. The
  // retained names let rollback resume even after it too was interrupted.
  for (const [current, retained] of [[paths.data, paths.oldData], [paths.postgres, paths.oldPostgres]] as const) {
    const retainedExists = await lstat(retained).catch((error) => {
      if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;

      return undefined;
    });

    if (!retainedExists) continue;

    if (!retainedExists.isDirectory()) throw new Error("The retained PostgreSQL upgrade path is not a directory.");
    await rm(current, { recursive: true, force: true });
    await rename(retained, current);
  }
}
