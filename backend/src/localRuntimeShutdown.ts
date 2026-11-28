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
  cancelTimeout = (timer) => clearTimeout(timer),
  closeAdmission,
  closeAuth,
  closePdfPools,
  closeProductStores,
  closeQueue,
  flushAnalytics,
  forceAfterMs = 10_000,
  scheduleTimeout = (handler, delayMs) => {
    const timer = setTimeout(handler, delayMs);
    timer.unref?.();

    return timer;
  },
  stopRecurringWork,
  stopServer,
}: {
  backgroundWork?: ReturnType<typeof createLocalRuntimeBackgroundWork>;
  cancelTimeout?: (timer: ReturnType<typeof setTimeout> | number | undefined) => void;
  closeAdmission: () => Promise<void>;
  closeAuth: () => void | Promise<void>;
  closePdfPools?: () => Promise<void>;
  closeProductStores: () => void | Promise<void>;
  closeQueue: () => Promise<void>;
  flushAnalytics: () => Promise<void>;
  forceAfterMs?: number;
  scheduleTimeout?: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout> | number | undefined;
  stopRecurringWork: () => void | Promise<void>;
  stopServer: (force: boolean) => void | Promise<void>;
}) {
  let completion: Promise<void> | null = null;
  let deadline: ReturnType<typeof setTimeout> | number | undefined | null = null;
  let finished = false;
  let forced = false;
  const drainingBarriersReleased = Promise.withResolvers<void>();
  const serverStopped = Promise.withResolvers<void>();
  const untilForced = <T>(work: Promise<T>) => Promise.race([work, drainingBarriersReleased.promise]);

  const requestServerStop = (force: boolean) => {
    void callBoundary(() => stopServer(force)).then(serverStopped.resolve, serverStopped.reject);
  };

  const forceServerStop = () => {
    if (finished || forced || !completion) return;
    forced = true;

    if (backgroundWork) {
      console.warn(`Forcing Local Bun Runtime shutdown (outstanding background operations: ${backgroundWork.activeCount()}).`);
    }

    requestServerStop(true);
    drainingBarriersReleased.resolve();
  };

  return {
    request: (): Promise<void> => {
      if (completion) {
        forceServerStop();

        return completion;
      }

      const barriers = [
        callBoundary(closeAdmission),
        callBoundary(closeQueue),
        callBoundary(stopRecurringWork),
        serverStopped.promise,
      ];

      requestServerStop(false);
      completion = (async () => {
        const settled = await Promise.allSettled(barriers.map(untilForced));

        const failures: unknown[] = settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));

        // A force-stopped listener can leave callbacks running after its stop promise settles.
        // Join once the queue and listeners have stopped admitting work.
        if (backgroundWork && !forced) {
          const joined = await untilForced(backgroundWork.join());

          for (const result of joined ?? []) {
            if (result.status === "rejected") failures.push(result.reason);
          }
        }

        if (closePdfPools) {
          try {
            await untilForced(callBoundary(closePdfPools));
          } catch (error) {
            failures.push(error);
          }
        }

        for (const cleanup of [flushAnalytics, closeAuth, closeProductStores]) {
          try {
            await cleanup();
          } catch (error) {
            failures.push(error);
          }
        }

        if (failures.length > 0) {
          throw new AggregateError(failures, "Local Bun Runtime shutdown failed");
        }
      })().finally(() => {
        finished = true;

        if (deadline !== null) cancelTimeout(deadline);
      });
      deadline = scheduleTimeout(forceServerStop, forceAfterMs);

      return completion;
    },
  };
}

function callBoundary(action: () => void | Promise<void>): Promise<void> {
  try {
    return Promise.resolve(action());
  } catch (error) {
    return Promise.reject(error);
  }
}
