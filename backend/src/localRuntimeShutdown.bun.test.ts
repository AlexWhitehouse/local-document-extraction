import { expect, test } from "bun:test";

import { createLocalRuntimeShutdown } from "./localRuntimeShutdown";

function shutdownFixture(overrides: Partial<Parameters<typeof createLocalRuntimeShutdown>[0]> = {}) {
  const events: string[] = [];

  const shutdown = createLocalRuntimeShutdown({
    closeAuth: () => { events.push("auth:closed"); },
    closePdfPools: async () => { events.push("pdf:closed"); },
    closeProcessor: async () => { events.push("processor:closed"); },
    closeProductStores: () => { events.push("stores:closed"); },
    drainQueue: async () => { events.push("queue:closed"); },
    drainRequests: async () => { events.push("requests:drained"); },
    drainTimeoutMs: 1_000,
    flushAnalytics: async () => { events.push("analytics:flushed"); },
    interruptWork: async () => { events.push("leases:released"); },
    stopRecurringWork: () => { events.push("recurring:stopped"); },
    stopServer: async (force) => { events.push(force ? "server:forced" : "server:graceful"); },
    ...overrides,
  });

  return { events, shutdown };
}

test("the runtime drains jobs, tasks and requests before closing the server and stores", async () => {
  const extraction = Promise.withResolvers<void>();
  const recurring = Promise.withResolvers<void>();

  const { events, shutdown } = shutdownFixture({
    drainQueue: () => extraction.promise,
    stopRecurringWork: () => recurring.promise,
  });

  const completed = shutdown.request();

  expect(shutdown.request()).toBe(completed);
  extraction.resolve();
  await Bun.sleep(0);
  expect(events).toEqual([]);

  recurring.resolve();
  await completed;
  expect(events).toEqual([
    "requests:drained", "server:graceful", "processor:closed", "pdf:closed", "analytics:flushed", "auth:closed", "stores:closed",
  ]);
});

test("after the deadline, the runtime waits for lease release before closing sockets and deregistering", async () => {
  const requests = Promise.withResolvers<AbortSignal>();
  const stalled = Promise.withResolvers<void>();
  const releasing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let expire: (() => void) | undefined;

  const { events, shutdown } = shutdownFixture({
    drainRequests: (signal) => {
      requests.resolve(signal);

      return stalled.promise;
    },
    interruptWork: () => {
      releasing.resolve();

      return release.promise;
    },
    scheduleTimeout: (handler) => {
      expire = handler;

      return undefined;
    },
  });

  const completed = shutdown.request();
  const signal = await requests.promise;
  expire?.();
  await releasing.promise;
  expect(signal.aborted).toBe(true);
  expect(events).toEqual(["queue:closed", "recurring:stopped"]);

  release.resolve();
  await completed;
  stalled.resolve();
  expect(events).toEqual([
    "queue:closed", "recurring:stopped", "server:forced", "processor:closed", "pdf:closed", "analytics:flushed", "auth:closed", "stores:closed",
  ]);
});

test("shutdown attempts every cleanup and reports all failures", async () => {
  const { events, shutdown } = shutdownFixture({
    drainQueue: async () => { throw new Error("queue drain failed"); },
    closeAuth: () => { throw new Error("auth close failed"); },
  });

  try {
    await shutdown.request();
    throw new Error("Expected shutdown to report its failures");
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error;
    expect(error.errors).toEqual([new Error("queue drain failed"), new Error("auth close failed")]);
  }

  expect(events).toEqual([
    "recurring:stopped", "requests:drained", "server:graceful", "processor:closed", "pdf:closed", "analytics:flushed", "stores:closed",
  ]);
});
