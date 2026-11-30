import type { Pool } from "pg";
import { bindPostgresWorkspace } from "./postgresConnection";
import { createPostgresWorkspaceProductStore } from "./postgresWorkspaceProductStore";

type ProductStore = ReturnType<typeof createPostgresWorkspaceProductStore>;

export type LocalWorkspaceProductStoreHandle = Omit<ProductStore, "close">;

export type LocalWorkspaceProductStoreLease<Store = LocalWorkspaceProductStoreHandle> = {
  store: Store;
  release(): void;
};

export type LocalWorkspaceProductStoreRegistry<Store = LocalWorkspaceProductStoreHandle> = {
  acquire(input: { workspaceId: string; mode?: "create" | "existing" }): LocalWorkspaceProductStoreLease<Store> | null;
  closeAll(): void | Promise<void>;
  evictIdleStores(): number;
  diagnostics(): { activeLeases: number; openStores: number };
  invalidate(input: { workspaceId: string }): Promise<void>;
};

export class LocalWorkspaceProductStoreRegistryError extends Error {
  constructor(
    public readonly code: "capacity_exhausted" | "workspace_invalidated",
    message: string,
  ) {
    super(message);
  }
}

type StoreEntry = {
  active: number;
  store: ProductStore;
  drained: Promise<void>;
  resolveDrained(): void;
};

/** Tracks in-flight product operations so erasure waits for them. Store handles share the pool. */
export function createLocalWorkspaceProductStoreRegistry({ postgres }: { postgres: Pool }): LocalWorkspaceProductStoreRegistry<ProductStore> {
  const entries = new Map<string, StoreEntry>();
  const invalidated = new Set<string>();

  function closeEntry(workspaceId: string, entry: StoreEntry) {
    entries.delete(workspaceId);

    return entry.store.close();
  }

  return {
    acquire({ workspaceId }) {
      if (invalidated.has(workspaceId)) {
        throw new LocalWorkspaceProductStoreRegistryError("workspace_invalidated", "Workspace product data is being erased");
      }

      let entry = entries.get(workspaceId);

      if (!entry) {
        const { promise, resolve } = Promise.withResolvers<void>();
        const store = createPostgresWorkspaceProductStore(bindPostgresWorkspace(postgres, workspaceId));
        entry = { active: 0, store, drained: promise, resolveDrained: resolve };
        entries.set(workspaceId, entry);
      }

      entry.active += 1;
      let released = false;

      return {
        store: entry.store,
        release() {
          if (released) return;
          released = true;
          entry.active -= 1;

          if (!entry.active && invalidated.has(workspaceId)) entry.resolveDrained();
        },
      };
    },
    async invalidate({ workspaceId }) {
      invalidated.add(workspaceId);
      const entry = entries.get(workspaceId);

      if (!entry) return;

      if (entry.active) await entry.drained;
      await closeEntry(workspaceId, entry);
    },
    async closeAll() {
      await Promise.all([...entries].map(([id, entry]) => closeEntry(id, entry)));
    },
    evictIdleStores() {
      let evicted = 0;

      for (const [id, entry] of entries) {
        if (entry.active || invalidated.has(id)) continue;
        void closeEntry(id, entry);
        evicted += 1;
      }

      return evicted;
    },
    diagnostics: () => ({
      activeLeases: [...entries.values()].reduce((total, entry) => total + entry.active, 0),
      openStores: entries.size,
    }),
  };
}
