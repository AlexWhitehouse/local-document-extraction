import { expect, test } from "bun:test";

import { createLocalRuntimeRequestDrain } from "./localRuntimeRequestDrain";
import { createLocalRuntimeShutdown } from "./localRuntimeShutdown";

test("runtime shutdown serves an in-flight request before closing the listener", async () => {
  const activeRequest = Promise.withResolvers<void>();
  const requestStarted = Promise.withResolvers<void>();
  const events: string[] = [];
  const requestDrain = createLocalRuntimeRequestDrain();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const pathname = new URL(request.url).pathname;

      return requestDrain.run(async () => {
        if (pathname === "/slow") {
          requestStarted.resolve();
          await activeRequest.promise;

          return new Response("completed");
        }

        return new Response("idle");
      });
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;

  try {
    expect(await (await fetch(`${origin}/idle`)).text()).toBe("idle");
    const slowResponse = fetch(`${origin}/slow`);
    await requestStarted.promise;

    const shutdown = createLocalRuntimeShutdown({
      closeAuth: () => {
        events.push("auth:closed");
      },
      closePdfPools: async () => {},
      closeProcessor: async () => {},
      closeProductStores: () => {
        events.push("stores:closed");
      },
      closeQueue: async () => {},
      drainRequests: (signal) => requestDrain.waitForIdle(server, signal),
      drainTimeoutMs: 1_000,
      flushAnalytics: async () => {
        events.push("analytics:flushed");
      },
      interruptWork: async () => {},
      stopRecurringWork: () => {},
      stopServer: async (force) => {
        events.push(force ? "server:forced" : "server:graceful");
        await requestDrain.close();
        await server.stop(force);
      },
    });

    const completed = shutdown.request();
    expect(requestDrain.snapshot()).toEqual({ accepting: true, active: 1 });
    activeRequest.resolve();

    expect(await (await slowResponse).text()).toBe("completed");
    await completed;
    expect(events).toEqual(["server:graceful", "analytics:flushed", "auth:closed", "stores:closed"]);
  } finally {
    await server.stop(true);
  }
});
