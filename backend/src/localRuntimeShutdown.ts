export function createLocalRuntimeBackgroundWork() {
  const pending = new Set<Promise<unknown>>();

  return {
    track<T>(work: Promise<T>): Promise<T> {
      const tracked = work.finally(() => pending.delete(tracked));
      pending.add(tracked);

      return tracked;
    },
    activeCount: () => pending.size,
    join: () => Promise.allSettled(pending),
  };
}

export function createLocalRuntimeShutdown({
  backgroundWork,
  closeAuth,
  closePdfPools,
  closeProcessor,
  closeProductStores,
  closeQueue,
  drainRequests,
  drainTimeoutMs,
  flushAnalytics,
  interruptWork,
  scheduleTimeout = setTimeout,
  stopRecurringWork,
  stopServer,
}: {
  backgroundWork?: ReturnType<typeof createLocalRuntimeBackgroundWork>;
  closeAuth: () => void | Promise<void>;
  closePdfPools: () => Promise<void>;
  closeProcessor: () => Promise<void>;
  closeProductStores: () => void | Promise<void>;
  closeQueue: () => Promise<void>;
  drainRequests: (signal: AbortSignal) => Promise<void>;
  drainTimeoutMs: number;
  flushAnalytics: () => Promise<void>;
  interruptWork: () => Promise<void>;
  scheduleTimeout?: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout> | undefined;
  stopRecurringWork: () => void | Promise<void>;
  stopServer: (force: boolean) => Promise<void>;
}) {
  let completion: Promise<void> | undefined;

  async function drain() {
    const failures: unknown[] = [];

    async function settle(actions: Array<() => void | Promise<void>>) {
      const results = await Promise.allSettled(actions.map(async (action) => action()));

      for (const result of results) {
        if (result.status === "rejected") failures.push(result.reason);
      }
    }

    const deadline = Promise.withResolvers<true>();
    const timer = scheduleTimeout(() => deadline.resolve(true), drainTimeoutMs);
    const waitingForRequests = new AbortController();

    const finishActiveWork = async () => {
      await settle([closeQueue, stopRecurringWork]);

      if (waitingForRequests.signal.aborted) return false;

      if (backgroundWork) {
        const results = await backgroundWork.join();

        for (const result of results) {
          if (result.status === "rejected") failures.push(result.reason);
        }
      }

      if (!waitingForRequests.signal.aborted) await settle([() => drainRequests(waitingForRequests.signal)]);

      return false;
    };

    const forced = await Promise.race([finishActiveWork(), deadline.promise]);
    clearTimeout(timer);
    waitingForRequests.abort();

    if (forced) {
      if (backgroundWork) {
        console.warn(`Forcing Local Bun Runtime shutdown (outstanding background operations: ${backgroundWork.activeCount()}).`);
      }

      await settle([interruptWork]);
    }

    await settle([() => stopServer(forced)]);
    await settle([closeProcessor, closePdfPools]);

    for (const cleanup of [flushAnalytics, closeAuth, closeProductStores]) {
      await settle([cleanup]);
    }

    if (failures.length) throw new AggregateError(failures, "Local Bun Runtime shutdown failed");
  }

  return {
    request: () => completion ??= drain(),
  };
}
