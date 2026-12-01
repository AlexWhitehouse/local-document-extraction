import { expect, spyOn } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalWorkspaceProductStoreRegistryError } from "./localWorkspaceProductStoreRegistry";
import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory } from "./testing/productDatabaseFixture";

test("the product registry reuses scoped handles and evicts only idle handles", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "workspace-store-registry-"));
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const active = registry.acquire({ workspaceId: "workspace_active" })!;
  const concurrent = registry.acquire({ workspaceId: "workspace_active" })!;
  const idle = registry.acquire({ workspaceId: "workspace_idle" })!;
  const activeClose = spyOn(active.store, "close");
  const idleClose = spyOn(idle.store, "close");

  expect(active.store).toBe(concurrent.store);
  idle.release();
  concurrent.release();
  expect(registry.evictIdleStores()).toBe(1);
  expect(idleClose).toHaveBeenCalledTimes(1);
  expect(activeClose).toHaveBeenCalledTimes(0);
  expect(registry.diagnostics()).toEqual({ activeLeases: 1, openStores: 1 });

  active.release();
  expect(registry.evictIdleStores()).toBe(1);
  expect(activeClose).toHaveBeenCalledTimes(1);
  expect(registry.diagnostics()).toEqual({ activeLeases: 0, openStores: 0 });
});

test("registry invalidation waits for active leases before closing a Workspace handle", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "workspace-store-invalidation-"));
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const lease = registry.acquire({ workspaceId: "workspace_delete" })!;
  const close = spyOn(lease.store, "close");
  const invalidation = registry.invalidate({ workspaceId: "workspace_delete" });

  await Promise.resolve();
  expect(close).toHaveBeenCalledTimes(0);
  expect(() => registry.acquire({ workspaceId: "workspace_delete" })).toThrow(LocalWorkspaceProductStoreRegistryError);

  lease.release();
  await invalidation;
  expect(close).toHaveBeenCalledTimes(1);
  expect(registry.diagnostics()).toEqual({ activeLeases: 0, openStores: 0 });
});
