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
    execution?: Promise<void>;
    interrupted?: boolean;
    deadline: number;
    timeout?: ReturnType<typeof setTimeout>;
    release?: Promise<void>;
  };

  const active = new Map<string, ActiveClaim>();
  let claiming: Promise<void> | undefined;
  let renewing: Promise<void> | undefined;
  let wakeup: ReturnType<typeof setTimeout> | undefined;
  let wakePending = false;
  let accepting = true;
  let interrupting = false;
  let hasWork = false;
  let filledCapacity = false;
  let revision = 0;
  let first: "job" | "packet" = "job";

  function release(entry: ActiveClaim) {
    const token = entry.job.claim_token;

    if (active.get(token) !== entry || entry.release) return entry.release;

    clearTimeout(entry.timeout);
    entry.release = leases.release(entry.job, entry.interrupted).finally(() => {
      active.delete(token);
    });

    return entry.release;
  }

  function loseLease(entry: ActiveClaim) {
    entry.controller.abort(new Error("Processing lease expired or was transferred"));

    if (!entry.execution) void release(entry)?.catch((error) => console.warn("Extraction lease release failed", error));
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

    // A sequential Workspace can fill its slot even when the batch has room.
    // Give the other kind first refusal on the next batch in that case too.
    if (jobs.length) first = second;

    if (jobs.length < available && accepting) {
      try {
        jobs.push(...await leases.claim(second, available - jobs.length));
      } catch (error) {
        if (!jobs.length) throw error;
        console.warn("Extraction claim failed", error);
      }
    }

    filledCapacity = jobs.length === available;

    hasWork = jobs.length > 0 || revision !== started;

    await Promise.all(jobs.map(async (job) => {
      if (active.has(job.claim_token)) return;
      const entry = { job, controller: new AbortController(), deadline: job.lease_deadline_ms };
      active.set(job.claim_token, entry);
      const discard = async () => { await release(entry); };

      armDeadline(entry, job.lease_deadline_ms);

      if (!accepting || entry.controller.signal.aborted || await queue.schedule(job, discard) !== "accepted") await discard();
    }));
  };

  function wake() {
    if (!accepting || !hasWork || wakeup) return;

    if (claiming) {
      wakePending = true;

      return;
    }

    wakeup = setTimeout(() => {
      wakeup = undefined;
      claiming = claim().catch((error) => console.warn("Extraction claim failed", error)).finally(() => {
        claiming = undefined;

        if (wakePending) {
          wakePending = false;
          wake();
        }
      });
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

    if (!entry || entry.release || interrupting) return;
    const { controller } = entry;
    entry.execution = (async () => {
      try {
        if (controller.signal.aborted || performance.now() >= entry.deadline) return;
        await access.run({ workspaceId: job.workspace_id, jobId: job.job_id }, async ({ store, signal }) => {
          await execute({ job, store, signal: AbortSignal.any([signal, controller.signal]), capacity });
        });
      } catch (error) {
        if (!(error instanceof LocalWorkspaceProductDataAccessError)) throw error;

        if (error.code === "unexpected" && !controller.signal.aborted) throw error.cause;
      }
    })();
    await entry.execution.finally(() => release(entry));
  });

  const polling = setInterval(notify, pollMs);

  function renewActiveClaims() {
    if (renewing || !active.size) return;
    const tokens: string[] = [];

    for (const [token, entry] of active) {
      if (entry.job.released_token !== token && !entry.release && (!entry.controller.signal.aborted || entry.interrupted)) tokens.push(token);
    }

    if (!tokens.length) return;

    renewing = leases.renew(tokens).then((renewed) => {
      for (const token of tokens) {
        const entry = active.get(token);

        if (!entry || entry.job.released_token === token || entry.release || (entry.controller.signal.aborted && !entry.interrupted)) continue;
        const deadline = renewed.get(token);

        if (deadline === undefined || performance.now() >= entry.deadline) loseLease(entry);
        else armDeadline(entry, deadline);
      }
    }).catch((error) => console.warn("Extraction lease renewal failed", error)).finally(() => { renewing = undefined; });
  }

  const renewal = setInterval(renewActiveClaims, renewalMs);

  notify();

  async function stopClaiming() {
    accepting = false;
    clearInterval(polling);
    clearTimeout(wakeup);
    await claiming;
  }

  return {
    notify,
    wake,
    renewActiveClaims,
    async abort({ workspaceId, documentId }: { workspaceId: string; documentId?: string }) {
      const releases: Array<Promise<void> | undefined> = [];

      for (const entry of active.values()) {
        const { job, controller, execution } = entry;

        if (job.workspace_id !== workspaceId || (documentId && documentId !== job.job_id)) continue;
        controller.abort();

        // Running work releases its lease when it stops. Work still in the queue can release now.
        if (!execution) releases.push(release(entry));
      }

      await Promise.all(releases);
    },
    mayHaveBacklog: () => filledCapacity,
    stopClaiming,
    async interrupt() {
      interrupting = true;
      const claimsStopped = stopClaiming();
      const interrupted = [...active.values()];
      const deadline = Promise.withResolvers<void>();
      const timeout = setTimeout(deadline.resolve, 7_000);

      for (const entry of interrupted) {
        entry.interrupted = Boolean(entry.execution);
        entry.controller.abort(new Error("Machine is leaving the installation"));
      }

      const results = await Promise.allSettled(interrupted.map(async (entry) => {
        if (entry.execution) await Promise.race([deadline.promise, Promise.allSettled([entry.execution])]);
        await release(entry);
      }));

      clearTimeout(timeout);
      await claimsStopped;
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
