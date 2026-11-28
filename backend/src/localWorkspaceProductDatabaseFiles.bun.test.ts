import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  discoverWorkspaceProductDatabaseIds,
  eraseLocalWorkspaceProductData,
  workspaceProductDatabasePath,
} from "./localWorkspaceProductDatabaseFiles";
import { createLocalWorkspaceProductStore, openLocalWorkspaceProductStore } from "./localWorkspaceProductStore";

test("Workspace database discovery returns regular database files in directory order", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "workspace-database-discovery-"));
  const directory = join(stateDirectory, "data", "workspaces");
  const ids = new Set(["workspace_z", "Workspace-A0"]);

  try {
    await mkdir(directory, { recursive: true });

    for (const name of [
      "workspace_z.sqlite",
      "orphan.sqlite-journal",
      "invalid.id.sqlite",
      "Workspace-A0.sqlite",
      "orphan.sqlite-shm",
      "orphan.sqlite-wal",
      ".sqlite",
      "uppercase.SQLITE",
    ]) {
      await writeFile(join(directory, name), "");
    }

    await mkdir(join(directory, "directory.sqlite"));
    await symlink(join(directory, "workspace_z.sqlite"), join(directory, "link.sqlite"));
    const expected = [];

    for (const name of await readdir(directory)) {
      const id = name.slice(0, -".sqlite".length);

      if (ids.has(id)) expected.push(id);
    }

    expect(expected).toHaveLength(2);
    expect(await discoverWorkspaceProductDatabaseIds(stateDirectory)).toEqual(expected);
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("Workspace database discovery treats missing and unreadable directory paths as empty", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "workspace-database-directory-"));
  const dataDirectory = join(stateDirectory, "data");

  try {
    expect(await discoverWorkspaceProductDatabaseIds(stateDirectory)).toEqual([]);
    await mkdir(dataDirectory);
    await writeFile(join(dataDirectory, "workspaces"), "");
    expect(await discoverWorkspaceProductDatabaseIds(stateDirectory)).toEqual([]);
    expect(() => openLocalWorkspaceProductStore({ stateDirectory, workspaceId: "workspace" })).toThrow(
      "Local state directories must be real directories",
    );
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("Workspace database erasure removes the database and its named sidecars", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "workspace-database-erasure-"));
  const directory = join(stateDirectory, "data", "workspaces");
  const location = { stateDirectory, workspaceId: "workspace-a" };
  const neighbors = ["workspace-a.sqlite-backup", "workspace-ab.sqlite", "workspace-ab.sqlite-wal"];

  try {
    const path = workspaceProductDatabasePath(location);
    expect(path).toBe(join(directory, "workspace-a.sqlite"));
    await mkdir(directory, { recursive: true });

    for (const name of [
      "workspace-a.sqlite",
      "workspace-a.sqlite-journal",
      "workspace-a.sqlite-shm",
      "workspace-a.sqlite-wal",
      ...neighbors,
    ]) {
      await writeFile(join(directory, name), "");
    }

    await eraseLocalWorkspaceProductData(location);
    await eraseLocalWorkspaceProductData(location);
    expect((await readdir(directory)).sort()).toEqual(neighbors.sort());
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("Workspace database operations reject invalid IDs before accessing the database directory", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "workspace-database-id-"));
  const location = { stateDirectory, workspaceId: "../outside" };
  const message = "Workspace ID contains unsupported characters for local product storage.";

  try {
    expect(() => workspaceProductDatabasePath(location)).toThrow(message);
    expect(() => createLocalWorkspaceProductStore(location)).toThrow(message);
    expect(() => openLocalWorkspaceProductStore(location)).toThrow(message);
    await expect(eraseLocalWorkspaceProductData(location)).rejects.toThrow(message);
    await expect(stat(join(stateDirectory, "data"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
