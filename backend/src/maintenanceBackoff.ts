/**
 * Remembers maintenance items that failed so later sweeps pass over them until
 * their retry time. Each consecutive failure doubles the delay up to `maxMs`.
 * State is per process: another machine that claims the sweep retries sooner.
 */
export function createMaintenanceBackoff<Item>({
  baseMs, maxMs, capacity = 10_000, now,
}: {
  baseMs: number;
  maxMs: number;
  /** The oldest entries are forgotten first, which only makes their next retry earlier. */
  capacity?: number;
  now: () => number;
}) {
  const entries = new Map<string, { scope: string; item: Item; attempts: number; retryAt: number }>();
  const entryKey = (scope: string, key: string) => `${scope}\0${key}`;

  return {
    failed(scope: string, key: string, item: Item) {
      const id = entryKey(scope, key);
      const attempts = (entries.get(id)?.attempts ?? 0) + 1;
      entries.delete(id);
      entries.set(id, { scope, item, attempts, retryAt: now() + Math.min(maxMs, baseMs * 2 ** (attempts - 1)) });

      if (entries.size > capacity) {
        for (const oldest of entries.keys()) {
          entries.delete(oldest);
          break;
        }
      }
    },
    succeeded(scope: string, key: string) {
      entries.delete(entryKey(scope, key));
    },
    /** Items in the scope whose retry time has not arrived. */
    waiting(scope: string) {
      const at = now();
      const items: Item[] = [];

      for (const entry of entries.values()) if (entry.scope === scope && entry.retryAt > at) items.push(entry.item);

      return items;
    },
    waitingCount() {
      const at = now();
      let count = 0;

      for (const entry of entries.values()) if (entry.retryAt > at) count += 1;

      return count;
    },
  };
}
