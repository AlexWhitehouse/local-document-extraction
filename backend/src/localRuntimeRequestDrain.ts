import { errorResponse } from "./lib/http";

export type LocalRuntimeRequestDrain = {
  close(): Promise<void>;
  run<T extends Response | undefined>(handle: () => T | Promise<T>): Promise<T | Response>;
  snapshot(): { accepting: boolean; active: number };
  waitForIdle(server: { readonly pendingRequests: number }, signal: AbortSignal): Promise<void>;
};

export function createLocalRuntimeRequestDrain(): LocalRuntimeRequestDrain {
  let accepting = true;
  let active = 0;
  const closeWaiters: Array<() => void> = [];

  const settleClose = () => {
    if (accepting || active !== 0) return;

    for (const resolve of closeWaiters.splice(0)) resolve();
  };

  return {
    close: async () => {
      accepting = false;

      if (active === 0) return;
      await new Promise<void>((resolve) => closeWaiters.push(resolve));
    },
    run: async (handle) => {
      if (!accepting) {
        return errorResponse(503, "local_runtime_shutting_down", "The Local Bun Runtime is shutting down", {
          "cache-control": "no-store",
        });
      }

      active += 1;

      try {
        return await handle();
      } finally {
        active -= 1;
        settleClose();
      }
    },
    snapshot: () => ({ accepting, active }),
    async waitForIdle(server, signal) {
      // The native count includes streaming responses after handlers return.
      while (!signal.aborted && (server.pendingRequests || active)) await Bun.sleep(25);
    },
  };
}
