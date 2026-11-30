import type { GoProcessingContext } from "./goProcessingSession";
import type { LocalExtractionQueue } from "./localExtractionQueue";
import type { LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import type { LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import { createLocalWorkspaceProductDataAccess, LocalWorkspaceProductDataAccessError } from "./localWorkspaceProductDataAccess";
import type { createPostgresProcessingLeases } from "./postgresProcessingLeases";

/** Claims only enough work to feed the local resource controller. PostgreSQL owns the backlog. */
export function createLocalExtractionRunner({
  execute, queue, leases, productStoreRegistry, operations, maxWaiting, pollMs, renewalMs,
}: {
  execute: (context: GoProcessingContext) => Promise<void>;
  queue: LocalExtractionQueue;
  leases: ReturnType<typeof createPostgresProcessingLeases>;
  productStoreRegistry: LocalWorkspaceProductStoreRegistry;
  operations: LocalWorkspaceProductOperations;
  maxWaiting: number;
  pollMs: number;
  renewalMs: number;
}) {
  const access = createLocalWorkspaceProductDataAccess({ registry: productStoreRegistry, operations });

  type Claim = Awaited<ReturnType<typeof leases.claim>>[number];

  const active = new Map<string, { job: Claim; controller: AbortController; running: boolean }>();
  let claiming: Promise<void> | undefined;
  let renewing: Promise<void> | undefined;
  let wakeup: ReturnType<typeof setTimeout> | undefined;
  let accepting = true;
  let hasWork = false;
  let filledCapacity = false;
  let revision = 0;
  let first: "job" | "packet" = "job";

  const claim = async () => {
    const snapshot = queue.snapshot();

    const available = Math.min(
      snapshot.maxConcurrent - snapshot.active - snapshot.pending,
      snapshot.maxBuffered - snapshot.pending - snapshot.deferred,
      maxWaiting - (snapshot.waiting ?? 0),
    );

    if (!accepting || !snapshot.accepting || available <= 0) return;
    const started = revision;
    const second = first === "job" ? "packet" : "job";
    const jobs = await leases.claim(first, available);

    if (jobs.length < available && accepting) {
      try {
        jobs.push(...await leases.claim(second, available - jobs.length));
      } catch (error) {
        if (!jobs.length) throw error;
        console.warn("Extraction claim failed", error);
      }
    }

    filledCapacity = jobs.length === available;

    if (filledCapacity) first = second;
    hasWork = jobs.length > 0 || revision !== started;

    await Promise.all(jobs.map(async (job) => {
      if (!accepting) {
        await leases.release(job);

        return;
      }

      if (active.has(job.claim_token)) return;
      active.set(job.claim_token, { job, controller: new AbortController(), running: false });

      const discard = async () => {
        if (active.delete(job.claim_token)) await leases.release(job);
      };

      if (await queue.schedule(job, discard) !== "accepted") await discard();
    }));
  };

  function wake() {
    if (!accepting || !hasWork || wakeup || claiming) return;
    wakeup = setTimeout(() => {
      wakeup = undefined;
      claiming = claim().catch((error) => console.warn("Extraction claim failed", error)).finally(() => { claiming = undefined; });
    }, 5);
  }

  function notify() {
    hasWork = true;
    revision += 1;
    wake();
  }

  const unsubscribe = queue.subscribe(async (job, capacity) => {
    if (!job.claim_token) throw new Error("Extraction requires a processing lease");
    const claimed = { ...job, claim_token: job.claim_token };
    const entry = active.get(claimed.claim_token);

    if (!entry) return;
    const { controller } = entry;
    entry.running = true;

    try {
      if (controller.signal.aborted) return;
      await access.run({ workspaceId: job.workspace_id, jobId: job.job_id, mode: "existing" }, async ({ store, signal }) => {
        if (store) await execute({ job, store, signal: AbortSignal.any([signal, controller.signal]), capacity });
      });
    } catch (error) {
      if (!(error instanceof LocalWorkspaceProductDataAccessError)) throw error;

      if (error.code === "unexpected" && !controller.signal.aborted) throw error.cause;
    } finally {
      active.delete(claimed.claim_token);
      await leases.release(claimed);
    }
  });

  const polling = setInterval(notify, pollMs);

  function renewActiveClaims() {
    if (renewing || !active.size) return;
    const tokens = [...active.keys()];
    renewing = leases.renew(tokens).then((renewed) => {
      for (const token of tokens) {
        if (!renewed.has(token)) active.get(token)?.controller.abort(new Error("Processing lease expired or was transferred"));
      }
    }).catch((error) => console.warn("Extraction lease renewal failed", error)).finally(() => { renewing = undefined; });
  }

  const renewal = setInterval(renewActiveClaims, renewalMs);

  notify();

  return {
    notify,
    wake,
    renewActiveClaims,
    async abort({ workspaceId, documentId }: { workspaceId: string; documentId?: string }) {
      const releases: Promise<void>[] = [];

      for (const [token, { job, controller, running }] of active) {
        if (job.workspace_id !== workspaceId || (documentId && documentId !== job.job_id)) continue;
        controller.abort();

        // Running work releases its lease when it stops. Work still in the queue can release now.
        if (!running) {
          active.delete(token);
          releases.push(leases.release(job));
        }
      }

      await Promise.all(releases);
    },
    mayHaveBacklog: () => filledCapacity,
    async stopClaiming() {
      accepting = false;
      clearInterval(polling);
      clearTimeout(wakeup);
      await claiming;
    },
    async interrupt() {
      const interrupted = [...active.values()];

      for (const { controller } of interrupted) controller.abort(new Error("Machine is leaving the installation"));
      await Promise.all(interrupted.map(({ job }) => leases.release(job)));
    },
    async close() {
      clearInterval(renewal);
      await renewing;
      unsubscribe();
      await Promise.all(Array.from(active.values(), ({ job }) => leases.release(job)));
      active.clear();
    },
  };
}
