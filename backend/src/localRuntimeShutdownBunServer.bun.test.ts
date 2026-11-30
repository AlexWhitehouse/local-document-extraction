import { expect, test } from "bun:test";

import { createLocalRuntimeRequestDrain } from "./localRuntimeRequestDrain";
import { createLocalRuntimeShutdown } from "./localRuntimeShutdown";

test("runtime shutdown serves an in-flight stream after the handler has returned", async () => {
  const activeRequest = Promise.withResolvers<void>();
  const events: string[] = [];
  const requestDrain = createLocalRuntimeRequestDrain();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const pathname = new URL(request.url).pathname;

      return requestDrain.run(() => {
        if (pathname === "/slow") {
          const encoder = new TextEncoder();

          return new Response(new ReadableStream({
            async start(controller) {
              controller.enqueue(encoder.encode("com"));
              await activeRequest.promise;
              controller.enqueue(encoder.encode("pleted"));
              controller.close();
            },
          }));
        }

        return new Response("idle");
      });
    },
  });

  const origin = `http://127.0.0.1:${server.port}`;

  try {
    expect(await (await fetch(`${origin}/idle`)).text()).toBe("idle");
    const slowResponse = await fetch(`${origin}/slow`);

    const shutdown = createLocalRuntimeShutdown({
      closeAuth: () => {
        events.push("auth:closed");
      },
      closePdfPools: async () => {},
      closeProcessor: async () => {},
      closeProductStores: () => {
        events.push("stores:closed");
      },
      drainQueue: async () => {},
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
    expect(requestDrain.snapshot()).toEqual({ accepting: true, active: 0 });
    expect(server.pendingRequests).toBe(1);
    activeRequest.resolve();

    expect(await slowResponse.text()).toBe("completed");
    await completed;
    expect(events).toEqual(["server:graceful", "analytics:flushed", "auth:closed", "stores:closed"]);
  } finally {
    await server.stop(true);
  }
});
