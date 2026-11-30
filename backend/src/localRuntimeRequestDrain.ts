import { errorResponse } from "./lib/http";

export type LocalRuntimeRequestDrain = {
  close(): Promise<void>;
  run<T extends Response | undefined>(
    handle: (allowMaintenance: () => void) => T | Promise<T>, blocksMaintenance?: boolean,
  ): Promise<T | Response>;
  hasMaintenanceBlockers(): boolean;
  snapshot(): { accepting: boolean; active: number };
  waitForIdle(server: { readonly pendingRequests: number }, signal: AbortSignal): Promise<void>;
};

export function createLocalRuntimeRequestDrain(): LocalRuntimeRequestDrain {
  let accepting = true;
  const active = new Set<{ blocksMaintenance: boolean }>();
  const closeWaiters: Array<() => void> = [];

  const settleClose = () => {
    if (accepting || active.size !== 0) return;

    for (const resolve of closeWaiters.splice(0)) resolve();
  };

  return {
    close: async () => {
      accepting = false;

      if (active.size === 0) return;
      await new Promise<void>((resolve) => closeWaiters.push(resolve));
    },
    run: async (handle, blocksMaintenance = false) => {
      if (!accepting) {
        return errorResponse(503, "local_runtime_shutting_down", "The Local Bun Runtime is shutting down", {
          "cache-control": "no-store",
        });
      }

      const request = { blocksMaintenance };
      active.add(request);

      try {
        return await handle(() => { request.blocksMaintenance = false; });
      } finally {
        active.delete(request);
        settleClose();
      }
    },
    hasMaintenanceBlockers() {
      for (const request of active) {
        if (request.blocksMaintenance) return true;
      }

      return false;
    },
    snapshot: () => ({ accepting, active: active.size }),
    async waitForIdle(server, signal) {
      // The native count includes streaming responses after handlers return.
      while (!signal.aborted && (server.pendingRequests || active.size)) await Bun.sleep(25);
    },
  };
}
