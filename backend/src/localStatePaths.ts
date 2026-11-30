import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";

async function existingStatePath(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasFilesystemErrorCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** Call for the state root first, then each child in parent-before-child order. */
export async function ensurePrivateStateDirectory(path: string, { recursive = false } = {}): Promise<void> {
  const existing = await existingStatePath(path);

  if (existing && !existing.isDirectory()) {
    throw new Error("Local state directories must be real directories, not symbolic links or files.");
  }

  await mkdir(path, { recursive, mode: 0o700 }).catch((error) => {
    if (!hasFilesystemErrorCode(error, "EEXIST")) throw error;
  });
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);

  try {
    await directory.chmod(0o700);
  } finally {
    await directory.close();
  }
}

export async function assertRegularStateFile(path: string): Promise<void> {
  const existing = await existingStatePath(path);

  if (existing && !existing.isFile()) {
    throw new Error("Local state files must be regular files, not symbolic links or directories.");
  }
}

export function hasFilesystemErrorCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}
