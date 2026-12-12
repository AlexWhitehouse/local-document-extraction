import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startLocalRuntimeSmokeProcess } from "./testSupport/localRuntimeProcess";

for (const watch of [false, true]) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`${signal} exits the real server${watch ? " in watch mode" : ""} and releases its port`, async () => {
      const stateDirectory = await mkdtemp(join(tmpdir(), "local-runtime-signals-"));

      try {
        const runtime = await startLocalRuntimeSmokeProcess({
          backendDirectory: resolve(import.meta.dir, ".."),
          env: { PATH: process.env.PATH, DOCUMENT_EXTRACTION_STATE_DIR: stateDirectory, DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS: "100" },
          watch,
        });

        const exited = runtime.stop(signal);
        const timedOut = Bun.sleep(2_000).then(() => "timed out");
        expect(await Promise.race([exited, timedOut])).toBe(0);

        // Prove the interrupted application no longer owns the listener.
        const replacement = Bun.serve({ hostname: "127.0.0.1", port: Number(new URL(runtime.origin).port), fetch: () => new Response("replacement") });

        await replacement.stop(true);
        await exited;
      } finally {
        await rm(stateDirectory, { recursive: true, force: true });
      }
    }, 10_000);
  }
}
