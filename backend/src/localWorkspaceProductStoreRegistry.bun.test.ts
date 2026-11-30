import { type SQLQueryBindings, Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore } from "./localWorkspaceProductStore";
import {
  createLocalWorkspaceProductStoreRegistry,
  LocalWorkspaceProductStoreRegistryError,
} from "./localWorkspaceProductStoreRegistry";

test("the Workspace product-store registry reuses one owner and evicts only idle owners", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-store-registry-"));
  let opened = 0;
  let closed = 0;
  let clock = 0;

  const createStore = (input: { stateDirectory: string; workspaceId: string }): LocalWorkspaceProductStore => {
    opened += 1;
    const store = createLocalWorkspaceProductStore(input);

    return {
      ...store,
      close: () => {
        closed += 1;
        store.close();
      },
    };
  };

  const registry = createLocalWorkspaceProductStoreRegistry({
    stateDirectory,
    maxOpenStores: 2,
    now: () => ++clock,
    createStore,
  });

  try {
    const first = registry.acquire({ workspaceId: "workspace_one" })!;
    const concurrent = registry.acquire({ workspaceId: "workspace_one" })!;
    expect(first.store).toBe(concurrent.store);
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 2, openStores: 1 });
    first.release();
    concurrent.release();

    const second = registry.acquire({ workspaceId: "workspace_two" })!;
    second.release();
    expect(opened).toBe(2);
    expect(closed).toBe(0);

    const third = registry.acquire({ workspaceId: "workspace_three" })!;
    third.release();
    expect(opened).toBe(3);
    expect(closed).toBe(1);
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 0, openStores: 2 });
  } finally {
    registry.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a registry without idle retention shares active leases and closes on final release", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-lease-registry-"));
  const workspaceId = "workspace_lease";

  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory, retainIdleStores: false });

  try {
    expect(registry.acquire({ workspaceId, mode: "existing" })).toBeNull();

    const first = registry.acquire({ workspaceId })!;
    const concurrent = registry.acquire({ workspaceId, mode: "existing" })!;
    expect(concurrent.store).toBe(first.store);

    first.release();
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 1, openStores: 1 });
    expect(concurrent.store.diagnostics().foreignKeys).toBe(true);

    concurrent.release();
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 0, openStores: 0 });

    const reopened = registry.acquire({ workspaceId, mode: "existing" })!;
    expect(reopened.store).not.toBe(first.store);

    const invalidation = registry.invalidate({ workspaceId });
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 1, openStores: 1 });

    reopened.release();
    await invalidation;
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 0, openStores: 0 });
    expect(() => registry.acquire({ workspaceId })).toThrow(LocalWorkspaceProductStoreRegistryError);
  } finally {
    registry.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("registry invalidation waits for leases, closes once, and prevents reopening", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-store-invalidation-"));
  let closed = 0;

  const registry = createLocalWorkspaceProductStoreRegistry({
    stateDirectory,
    createStore: (input) => {
      const store = createLocalWorkspaceProductStore(input);

      return {
        ...store,
        close: () => {
          closed += 1;
          store.close();
        },
      };
    },
  });

  try {
    const lease = registry.acquire({ workspaceId: "workspace_delete" })!;
    let invalidated = false;

    const invalidation = registry.invalidate({ workspaceId: "workspace_delete" }).then(() => {
      invalidated = true;
    });

    await Promise.resolve();
    expect(invalidated).toBe(false);
    expect(closed).toBe(0);

    lease.release();
    await invalidation;
    expect(invalidated).toBe(true);
    expect(closed).toBe(1);
    expect(() => registry.acquire({ workspaceId: "workspace_delete" })).toThrow(
      LocalWorkspaceProductStoreRegistryError,
    );
  } finally {
    registry.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("critical pressure evicts idle owners without closing an actively leased store", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-store-pressure-"));
  const closedWorkspaces: string[] = [];

  const registry = createLocalWorkspaceProductStoreRegistry({
    stateDirectory,
    createStore: (input) => {
      const store = createLocalWorkspaceProductStore(input);

      return {
        ...store,
        close: () => {
          closedWorkspaces.push(input.workspaceId);
          store.close();
        },
      };
    },
  });

  try {
    const active = registry.acquire({ workspaceId: "workspace_active" })!;
    const idle = registry.acquire({ workspaceId: "workspace_idle" })!;
    idle.release();

    expect(registry.evictIdleStores()).toBe(1);
    expect(closedWorkspaces).toEqual(["workspace_idle"]);
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 1, openStores: 1 });
    expect(active.store.diagnostics().foreignKeys).toBe(true);

    active.release();
    expect(registry.evictIdleStores()).toBe(1);
    expect(closedWorkspaces).toEqual(["workspace_idle", "workspace_active"]);
    expect(registry.diagnostics()).toMatchObject({ activeLeases: 0, openStores: 0 });
  } finally {
    registry.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("Workspace product stores apply the safe SQLite policy and focused indexes", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-store-policy-"));
  const workspaceId = "workspace_policy";
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });

  try {
    const diagnostics = store.diagnostics();
    // ADR-0009 permits WAL once SQLite includes the 3.51.3 WAL-reset fix.
    const supportsWal = diagnostics.sqliteVersion.localeCompare("3.51.3", "en", { numeric: true }) >= 0;
    expect(diagnostics).toMatchObject({
      busyTimeoutMs: 250,
      foreignKeys: true,
      journalMode: supportsWal ? "wal" : "delete",
      synchronous: 2,
    });
    expect(diagnostics.sqliteVersion).toMatch(/^\d+\.\d+\.\d+$/);
  } finally {
    store.close();
  }

  const database = new Database(join(stateDirectory, "data", "workspaces", `${workspaceId}.sqlite`));

  try {
    const indexes = new Set(
      database
        .query<{ name: string }, SQLQueryBindings[]>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((row) => row.name),
    );

    for (const index of [
      "idx_jobs_active_updated_id",
      "idx_jobs_created_id",
      "idx_jobs_model_created_id",
      "idx_model_call_costs_owner",
      "idx_model_call_costs_packet",
    ]) {
      expect(indexes.has(index)).toBe(true);
    }

    expect(indexes.has("idx_jobs_status_updated")).toBe(false);
    expect(indexes.has("idx_source_files_job")).toBe(false);
    expect(indexes.has("idx_job_results_job")).toBe(false);
    expect(database.query("SELECT version FROM product_schema_version ORDER BY version").all()).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
      { version: 6 },
      { version: 7 },
      { version: 8 },
      { version: 9 },
      { version: 10 },
      { version: 11 },
      { version: 12 },
      { version: 13 },
      { version: 14 },
      { version: 15 },
      { version: 16 },
      { version: 17 },
      { version: 18 },
      { version: 19 },
      { version: 20 },
      { version: 21 },
    ]);
  } finally {
    database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
