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

  type ActiveClaim = {
    job: Claim;
    controller: AbortController;
    running: boolean;
    deadline: number;
    timeout?: ReturnType<typeof setTimeout>;
    release?: Promise<void>;
  };

  const active = new Map<string, ActiveClaim>();
  let claiming: Promise<void> | undefined;
  let renewing: Promise<void> | undefined;
  let wakeup: ReturnType<typeof setTimeout> | undefined;
  let accepting = true;
  let hasWork = false;
  let filledCapacity = false;
  let revision = 0;
  let first: "job" | "packet" = "job";

  function release(entry: ActiveClaim, interrupted = false) {
    const token = entry.job.claim_token;

    if (active.get(token) !== entry || entry.release) return entry.release;

    if (!interrupted) clearTimeout(entry.timeout);
    entry.release = leases.release(entry.job, interrupted).catch((error) => {
      if (interrupted) entry.controller.abort(error);
      throw error;
    }).finally(() => {
      clearTimeout(entry.timeout);
      active.delete(token);
    });

    return entry.release;
  }

  function loseLease(entry: ActiveClaim) {
    entry.controller.abort(new Error("Processing lease expired or was transferred"));

    if (!entry.running) void release(entry)?.catch((error) => console.warn("Extraction lease release failed", error));
  }

  function armDeadline(entry: ActiveClaim, deadline: number) {
    clearTimeout(entry.timeout);
    const remaining = deadline - performance.now();
    entry.deadline = deadline;

    if (remaining <= 0) loseLease(entry);
    else entry.timeout = setTimeout(() => loseLease(entry), Math.floor(remaining));
  }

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
      if (active.has(job.claim_token)) return;
      const entry = { job, controller: new AbortController(), running: false, deadline: job.lease_deadline_ms };
      active.set(job.claim_token, entry);
      const discard = async () => { await release(entry); };

      armDeadline(entry, job.lease_deadline_ms);

      if (!accepting || entry.controller.signal.aborted || await queue.schedule(job, discard) !== "accepted") await discard();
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
    const entry = active.get(job.claim_token);

    if (!entry || entry.release) return;
    const { controller } = entry;
    entry.running = true;

    try {
      if (controller.signal.aborted || performance.now() >= entry.deadline) return;
      await access.run({ workspaceId: job.workspace_id, jobId: job.job_id, mode: "existing" }, async ({ store, signal }) => {
        if (store) await execute({ job, store, signal: AbortSignal.any([signal, controller.signal]), capacity });
      });
    } catch (error) {
      if (!(error instanceof LocalWorkspaceProductDataAccessError)) throw error;

      if (error.code === "unexpected" && !controller.signal.aborted) throw error.cause;
    } finally {
      await release(entry);
    }
  });

  const polling = setInterval(notify, pollMs);

  function renewActiveClaims() {
    if (renewing || !active.size) return;
    const tokens: string[] = [];

    for (const [token, entry] of active) if (!entry.release && !entry.controller.signal.aborted) tokens.push(token);

    if (!tokens.length) return;

    renewing = leases.renew(tokens).then((renewed) => {
      for (const token of tokens) {
        const entry = active.get(token);

        if (!entry || entry.release || entry.controller.signal.aborted) continue;
        const deadline = renewed.get(token);

        if (deadline === undefined || performance.now() >= entry.deadline) loseLease(entry);
        else armDeadline(entry, deadline);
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
      const releases: Array<Promise<void> | undefined> = [];

      for (const entry of active.values()) {
        const { job, controller, running } = entry;

        if (job.workspace_id !== workspaceId || (documentId && documentId !== job.job_id)) continue;
        controller.abort();

        // Running work releases its lease when it stops. Work still in the queue can release now.
        if (!running) releases.push(release(entry));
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
      // Expiry fences product writes. Keep running processor sessions connected
      // until the processor shuts down so it can settle their model receipts.
      const results = await Promise.allSettled(Array.from(active.values(), (entry) => release(entry, entry.running)));
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);

      if (failures.length) throw new AggregateError(failures, "Could not expire interrupted processing leases");
    },
    async close() {
      clearInterval(renewal);
      await Promise.all([claiming, renewing]);
      unsubscribe();
      await Promise.all(Array.from(active.values(), (entry) => release(entry)));
    },
  };
}
