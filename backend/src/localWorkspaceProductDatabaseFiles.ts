import { closeSync, constants, existsSync, fchmodSync, openSync, realpathSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import {
  assertRealStateDirectorySync,
  assertRegularStateFileSync,
  ensurePrivateStateDirectorySync,
  hasFilesystemErrorCode,
} from "./localStatePaths";

const WORKSPACE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

const DATABASE_EXTENSION = ".sqlite";

const JOURNAL_SUFFIX = "-journal";

const SHM_SUFFIX = "-shm";

const WAL_SUFFIX = "-wal";

export const WORKSPACE_PRODUCT_DATABASE_DIRECTORY = "data/workspaces";

export type WorkspaceProductLocation = { stateDirectory: string; workspaceId: string };

export function workspaceProductDatabasePath({ stateDirectory, workspaceId }: WorkspaceProductLocation): string {
  const filename = workspaceProductDatabaseFilename(workspaceId);

  return join(workspaceProductDatabaseDirectory(stateDirectory), filename);
}

export async function discoverWorkspaceProductDatabaseIds(stateDirectory: string): Promise<string[]> {
  const entries = await readDatabaseDirectory(workspaceProductDatabaseDirectory(stateDirectory));

  return entries.flatMap((entry) => {
    if (!entry.isFile() || !entry.name.endsWith(DATABASE_EXTENSION)) return [];
    const workspaceId = entry.name.slice(0, -DATABASE_EXTENSION.length);

    return WORKSPACE_ID_PATTERN.test(workspaceId) ? [workspaceId] : [];
  });
}

export function prepareWorkspaceProductDatabaseFile({ stateDirectory, workspaceId }: WorkspaceProductLocation): string {
  const filename = workspaceProductDatabaseFilename(workspaceId);
  const directory = workspaceProductDatabaseDirectory(stateDirectory);
  ensurePrivateStateDirectorySync(stateDirectory, { recursive: true });
  ensurePrivateStateDirectorySync(join(stateDirectory, "data"));
  ensurePrivateStateDirectorySync(directory);
  // Canonical parents keep SQLite NOFOLLOW compatible with OS /var aliases.
  const databasePath = join(realpathSync(directory), filename);
  protectDatabaseFiles(databasePath);
  const file = openSync(databasePath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);

  try {
    fchmodSync(file, 0o600);
  } finally {
    closeSync(file);
  }

  return databasePath;
}

export function prepareExistingWorkspaceProductDatabaseFile({
  stateDirectory,
  workspaceId,
}: WorkspaceProductLocation): string | null {
  const filename = workspaceProductDatabaseFilename(workspaceId);
  const directory = workspaceProductDatabaseDirectory(stateDirectory);

  try {
    for (const path of [stateDirectory, join(stateDirectory, "data"), directory]) assertRealStateDirectorySync(path);
  } catch (error) {
    if (hasFilesystemErrorCode(error, "ENOENT")) return null;
    throw error;
  }

  const databasePath = join(realpathSync(directory), filename);
  assertRegularStateFileSync(databasePath);

  if (!existsSync(databasePath)) return null;
  ensurePrivateStateDirectorySync(directory);
  protectDatabaseFiles(databasePath);

  return databasePath;
}

export async function eraseLocalWorkspaceProductData(location: WorkspaceProductLocation): Promise<void> {
  const databasePath = workspaceProductDatabasePath(location);
  await Promise.all(databaseFiles(databasePath).map((path) => rm(path, { force: true })));
}

export async function measureWorkspaceProductDatabaseStorage(
  stateDirectory: string,
): Promise<{ sqliteBytes: number; walBytes: number }> {
  const directory = workspaceProductDatabaseDirectory(stateDirectory);
  const entries = await readDatabaseDirectory(directory);
  let sqliteBytes = 0;
  let walBytes = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const size = (await stat(join(directory, entry.name)).catch(() => null))?.size ?? 0;

    if (entry.name.endsWith(WAL_SUFFIX) || entry.name.endsWith(SHM_SUFFIX)) walBytes += size;
    else if (entry.name.endsWith(DATABASE_EXTENSION) || entry.name.endsWith(JOURNAL_SUFFIX)) sqliteBytes += size;
  }

  return { sqliteBytes, walBytes };
}

function readDatabaseDirectory(directory: string) {
  return readdir(directory, { withFileTypes: true }).catch(() => []);
}

function workspaceProductDatabaseDirectory(stateDirectory: string): string {
  return join(stateDirectory, WORKSPACE_PRODUCT_DATABASE_DIRECTORY);
}

function workspaceProductDatabaseFilename(workspaceId: string): string {
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    throw new Error("Workspace ID contains unsupported characters for local product storage.");
  }

  return `${workspaceId}${DATABASE_EXTENSION}`;
}

function databaseFiles(databasePath: string): string[] {
  return [databasePath, databasePath + JOURNAL_SUFFIX, databasePath + SHM_SUFFIX, databasePath + WAL_SUFFIX];
}

function protectDatabaseFiles(databasePath: string): void {
  for (const file of databaseFiles(databasePath)) {
    assertRegularStateFileSync(file);

    try {
      const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);

      try {
        fchmodSync(descriptor, 0o600);
      } finally {
        closeSync(descriptor);
      }
    } catch (error) {
      if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
    }
  }
}
