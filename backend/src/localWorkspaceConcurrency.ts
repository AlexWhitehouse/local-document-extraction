export type LocalWorkspaceConcurrencyLimits = {
  /** The Workspace's concurrent extraction limit, read from product data at most once until invalidated. */
  get(workspaceId: string): number;
  /** Forget a Workspace's limit after its model configuration is saved or cleared, or it is deleted. */
  invalidate(workspaceId: string): void;
  clear(): void;
};

/** Applies while a read is pending or unavailable. */
const UNAVAILABLE_LIMIT = 1;

/**
 * The queue consults the limit on every scheduler pass. While a read is pending or unavailable,
 * the conservative limit applies. Successful reads wake the scheduler.
 */
export function createLocalWorkspaceConcurrencyLimits({
  read,
  onUpdated,
}: {
  /** The limit from Workspace product data, or null when the Workspace has no product data. */
  read(workspaceId: string): Promise<number | null>;
  onUpdated(): void;
}): LocalWorkspaceConcurrencyLimits {
  const limits = new Map<string, number>();
  const pending = new Map<string, Promise<number | null>>();

  return {
    get: (workspaceId) => {
      const cached = limits.get(workspaceId);

      if (cached !== undefined) return cached;

      if (pending.has(workspaceId)) return UNAVAILABLE_LIMIT;
      const limit = read(workspaceId);
      pending.set(workspaceId, limit);
      void limit.then((value) => {
        if (pending.get(workspaceId) !== limit) return;
        pending.delete(workspaceId);

        if (value === null) return;
        limits.set(workspaceId, value);
        onUpdated();
      }, () => {
        if (pending.get(workspaceId) === limit) pending.delete(workspaceId);
      });

      return UNAVAILABLE_LIMIT;
    },
    invalidate: (workspaceId) => {
      limits.delete(workspaceId);
      pending.delete(workspaceId);
    },
    clear: () => {
      limits.clear();
      pending.clear();
    },
  };
}
