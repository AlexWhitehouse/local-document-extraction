export type LocalQueuedExtractionJob = {
  job_id: string;
  workspace_id: string;
  template_id: string | null;
  template_version: number | null;
  kind?: "packet";
  enqueued_at: string;
  claim_token?: string;
  attempt?: number;
  not_before?: string;
};

type LocalTransientExtractionTask = {
  kind: "evaluation";
  job_id: string;
  workspace_id: string;
  enqueued_at: string;
  attempt?: number;
  not_before?: string;
  owner: string;
  run(capacity: LocalTransientProcessingCapacity): Promise<void>;
  discard(): void;
};

type ScheduledWork = LocalQueuedExtractionJob | LocalTransientExtractionTask;

type Admission = "accepted" | "duplicate" | "full" | "closed";

type Discard = () => void | Promise<void>;

const isTransient = (job: ScheduledWork): job is LocalTransientExtractionTask =>
  "kind" in job && job.kind === "evaluation";

export type LocalProcessingCapacity = {
  suspend(): void;
  resume(): Promise<void>;
};

export type LocalTransientProcessingCapacity = {
  closed: AbortSignal;
  suspend(): void;
  tryResume(): boolean;
};

export type LocalExtractionQueueSnapshot = {
  waiting?: number;
  inFlight?: number;
  accepting: boolean;
  active: number;
  deferred: number;
  durableDeferrals: number;
  maxBuffered: number;
  maxConcurrent: number;
  oldestEnqueuedAt: string | null;
  pending: number;
  readyWorkspaces: number;
};

export type LocalExtractionQueue = {
  close(): Promise<void>;
  schedule(job: LocalQueuedExtractionJob, discard?: Discard): Promise<Admission>;
  scheduleTransient(task: LocalTransientExtractionTask): Admission;
  discardTransient(owner: string): void;
  setMaxConcurrent(maxConcurrent: number): void;
  recheckWorkspaceLimits(): void;
  snapshot(): LocalExtractionQueueSnapshot;
  subscribe(handler: (job: LocalQueuedExtractionJob, capacity: LocalProcessingCapacity) => void | Promise<void>): () => void;
  waitForIdle(): Promise<void>;
};

type DeferredJob = {
  dueAt: number;
  job: ScheduledWork;
};

/** A FIFO with amortized constant-time removal from the front. */
type Fifo<T> = {
  readonly length: number;
  push(item: T): void;
  peek(): T | undefined;
  shift(): T | undefined;
  values(): T[];
  /** Keep only matching items, preserving order. */
  retain(keep: (item: T) => boolean): void;
  remove(item: T): void;
  clear(): void;
};

function createFifo<T>(): Fifo<T> {
  let items: T[] = [];
  let head = 0;

  const compact = () => {
    // Reclaim consumed slots once they dominate the array.
    if (head > 64 && head * 2 > items.length) {
      items = items.slice(head);
      head = 0;
    }
  };

  return {
    get length() {
      return items.length - head;
    },
    push: (item) => {
      items.push(item);
    },
    peek: () => (head < items.length ? items[head] : undefined),
    shift: () => {
      if (head >= items.length) return undefined;
      const item = items[head];
      head += 1;

      if (head === items.length) {
        items = [];
        head = 0;
      } else compact();

      return item;
    },
    values: () => items.slice(head),
    retain: (keep) => {
      items = items.slice(head).filter(keep);
      head = 0;
    },
    remove: (item) => {
      const index = items.indexOf(item, head);

      if (index >= 0) items.splice(index, 1);
    },
    clear: () => {
      items = [];
      head = 0;
    },
  };
}

type QueuedWork = { sequence: number; job: ScheduledWork };

/** Packet analysis and Document extraction wait in separate FIFOs so alternating stages is O(1). */
type WorkspaceQueue = { packets: Fifo<QueuedWork>; documents: Fifo<QueuedWork> };

const workspaceQueueLength = (queue: WorkspaceQueue) => queue.packets.length + queue.documents.length;

/** The next work item: the earliest overall, or the other stage after `previousPacket` when it has work. */
const nextStage = (queue: WorkspaceQueue, previousPacket: boolean | undefined): Fifo<QueuedWork> => {
  if (previousPacket === undefined) {
    const packet = queue.packets.peek(),
      document = queue.documents.peek();

    return packet && (!document || packet.sequence < document.sequence) ? queue.packets : queue.documents;
  }

  const alternate = previousPacket ? queue.documents : queue.packets;

  return alternate.length ? alternate : previousPacket ? queue.packets : queue.documents;
};

export function createLocalExtractionQueue({
  maxBuffered = 10_000,
  maxConcurrent = 16,
  maxWaiting = 1_500,
  now = Date.now,
  scheduleTimer = (handler, delayMs) => setTimeout(handler, delayMs),
  cancelTimer = (timer) => clearTimeout(timer),
  onHandlerError = (error) => console.error("Local extraction queue handler failed", error),
  getWorkspaceMaxConcurrent = () => Number.MAX_SAFE_INTEGER,
  onWorkspaceIdle,
  onCapacityAvailable,
  trackTransientWork,
  onProcessingCapacity,
}: {
  maxBuffered?: number;
  maxConcurrent?: number;
  maxWaiting?: number;
  now?: () => number;
  scheduleTimer?: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout> | number | undefined;
  cancelTimer?: (timer: ReturnType<typeof setTimeout> | number | undefined) => void;
  onHandlerError?: (cause: unknown, job: LocalQueuedExtractionJob) => void;
  getWorkspaceMaxConcurrent?: (workspaceId: string) => number;
  onWorkspaceIdle?: (workspaceId: string) => void | Promise<void>;
  onCapacityAvailable?: () => void | Promise<void>;
  onProcessingCapacity?: () => void;
  trackTransientWork?: (work: Promise<void>) => Promise<void>;
} = {}): LocalExtractionQueue & { processingCounts(): { active: number; inFlight: number; available: number } } {
  let currentMaxConcurrent = Number.isSafeInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : 16;

  const normalizedMaxBuffered = Number.isSafeInteger(maxBuffered) && maxBuffered > 0 ? maxBuffered : 10_000;

  const handlers = new Set<(job: LocalQueuedExtractionJob, capacity: LocalProcessingCapacity) => void | Promise<void>>();
  const workspaceQueues = new Map<string, WorkspaceQueue>();
  const readyWorkspaces = createFifo<string>();
  const readyWorkspaceSet = new Set<string>();
  const knownJobs = new Map<string, Discard | undefined>();
  // Kept sorted by due time (stable for equal times) by binary insertion.
  const deferredJobs: DeferredJob[] = [];
  let sequence = 0;
  const closeWaiters: Array<() => void> = [];
  const idleWaiters: Array<() => void> = [];
  let accepting = true;
  const closed = new AbortController();
  let discarding: Promise<void> | undefined;
  let active = 0;
  let waiting = 0;
  let waitingForPermit = 0;
  let inFlight = 0;
  let drainConcurrency = currentMaxConcurrent;
  const resumptions: Array<() => void> = [];
  const waitingLimit = Number.isSafeInteger(maxWaiting) && maxWaiting > 0 ? maxWaiting : 1_500;
  let pending = 0;
  let overflowed = false;
  const activeByWorkspace = new Map<string, number>();
  const lastWasPacket = new Map<string, boolean>();
  let durableDeferrals = 0;
  let deferredTimer: ReturnType<typeof setTimeout> | number | undefined | null = null;
  let deferredTimerDueAt: number | null = null;

  const settleIdle = () => {
    if (inFlight !== 0 || pending !== 0 || deferredJobs.length !== 0) return;

    for (const resolve of idleWaiters.splice(0)) resolve();
  };

  const settleClose = () => {
    if (accepting || inFlight !== 0) return;

    for (const resolve of closeWaiters.splice(0)) resolve();
  };

  const enqueueReady = (job: ScheduledWork) => {
    let queue = workspaceQueues.get(job.workspace_id);

    if (!queue) {
      queue = { packets: createFifo(), documents: createFifo() };
      workspaceQueues.set(job.workspace_id, queue);
    }

    (job.kind === "packet" ? queue.packets : queue.documents).push({ sequence: sequence++, job });
    pending += 1;

    if (!readyWorkspaceSet.has(job.workspace_id)) {
      readyWorkspaceSet.add(job.workspace_id);
      readyWorkspaces.push(job.workspace_id);
    }
  };

  const insertDeferred = (entry: DeferredJob) => {
    let low = 0,
      high = deferredJobs.length;

    while (low < high) {
      const middle = (low + high) >>> 1;

      if (deferredJobs[middle]!.dueAt <= entry.dueAt) low = middle + 1;
      else high = middle;
    }

    deferredJobs.splice(low, 0, entry);
  };

  const admit = (job: ScheduledWork, discard?: Discard) => {
    knownJobs.set(jobKey(job), discard);
    const dueAt = job.not_before ? Date.parse(job.not_before) : Number.NaN;

    if (Number.isFinite(dueAt) && dueAt > now()) {
      insertDeferred({ dueAt, job });
      armDeferredTimer();
    } else {
      enqueueReady(job);
      pump();
    }
  };

  const pump = () => {
    // Returning responses release memory and disk, including under pressure or shutdown.
    const responseCapacity = Math.max(1, accepting ? currentMaxConcurrent : drainConcurrency);

    while (resumptions.length && active < responseCapacity) resumptions.shift()!();

    if (!accepting || waiting >= waitingLimit) return;

    if (
      handlers.size === 0 &&
      ![...workspaceQueues.values()].some((queue) => {
        const head = queue.documents.peek();

        return head && isTransient(head.job);
      })
    )
      return;
    let skipped = 0;

    while (active < currentMaxConcurrent && waiting < waitingLimit && readyWorkspaces.length > skipped) {
      const workspaceId = readyWorkspaces.shift()!;
      const workspaceActive = activeByWorkspace.get(workspaceId) ?? 0;
      const queue = workspaceQueues.get(workspaceId);
      // Packet fan-out must not leave ready child extractions behind an entire
      // upload backlog. Alternate stages, preserving FIFO within each stage.
      const stage = queue && nextStage(queue, lastWasPacket.get(workspaceId));
      const first = stage?.peek()?.job;

      if (
        workspaceActive >= getWorkspaceMaxConcurrent(workspaceId) ||
        (first && !isTransient(first) && handlers.size === 0)
      ) {
        readyWorkspaces.push(workspaceId);
        skipped += 1;
        continue;
      }

      skipped = 0;
      readyWorkspaceSet.delete(workspaceId);
      const job = stage?.shift()?.job;

      if (!job) {
        workspaceQueues.delete(workspaceId);
        continue;
      }

      lastWasPacket.set(workspaceId, job.kind === "packet");
      pending -= 1;

      if (workspaceQueueLength(queue!) > 0) {
        readyWorkspaceSet.add(workspaceId);
        readyWorkspaces.push(workspaceId);
      } else {
        workspaceQueues.delete(workspaceId);
      }

      const transient = isTransient(job);

      active += 1;
      inFlight += 1;
      let suspended = false;
      let finished = false;
      let resumption: Promise<void> | undefined;
      let finishResumption: (() => void) | undefined;

      const releaseWorkspace = () => {
        const remaining = (activeByWorkspace.get(workspaceId) ?? 1) - 1;

        if (remaining) activeByWorkspace.set(workspaceId, remaining);
        else activeByWorkspace.delete(workspaceId);
      };

      const suspend = () => {
        if (suspended || finished) return;
        suspended = true;
        active -= 1;

        if (transient) {
          waitingForPermit += 1;
          releaseWorkspace();
        } else waiting += 1;

        // Avoid recursively starting handlers which immediately suspend.
        queueMicrotask(pump);
        onProcessingCapacity?.();
      };

      const evaluationCapacity: LocalTransientProcessingCapacity = {
        closed: closed.signal,
        suspend,
        tryResume() {
          if (!suspended || finished || !accepting || active >= currentMaxConcurrent) return false;
          const workspaceActive = activeByWorkspace.get(workspaceId) ?? 0;

          if (workspaceActive >= getWorkspaceMaxConcurrent(workspaceId)) return false;
          activeByWorkspace.set(workspaceId, workspaceActive + 1);
          active += 1;
          waitingForPermit -= 1;
          suspended = false;

          return true;
        },
      };

      const capacity: LocalProcessingCapacity = {
        suspend,
        resume: () => {
          if (!suspended || finished) return Promise.resolve();

          if (resumption) return resumption;
          resumption = new Promise<void>((resolve) => {
            finishResumption = () => {
              if (!finished) {
                suspended = false;
                waiting -= 1;
                active += 1;
              }

              resumption = undefined;
              finishResumption = undefined;
              resolve();
            };

            resumptions.push(finishResumption);
          });
          const result = resumption;
          pump();

          return result;
        },
      };

      activeByWorkspace.set(workspaceId, workspaceActive + 1);
      void (async () => {
        if (transient) {
          const work = Promise.resolve().then(() => job.run(evaluationCapacity));
          await (trackTransientWork?.(work) ?? work);
        } else await Promise.all(Array.from(handlers, (handler) => handler(job, capacity)));
      })()
        .catch((error) => {
          if (isTransient(job)) job.discard();
          else onHandlerError(error, job);
        })
        .finally(() => {
          finished = true;
          inFlight -= 1;

          if (suspended && transient) waitingForPermit -= 1;
          else {
            if (suspended) waiting -= 1;
            else active -= 1;
            releaseWorkspace();
          }

          if (finishResumption) {
            const index = resumptions.indexOf(finishResumption);

            if (index >= 0) resumptions.splice(index, 1);
            finishResumption();
          }

          knownJobs.delete(jobKey(job));
          pump();
          settleIdle();
          settleClose();
          onProcessingCapacity?.();

          if (!activeByWorkspace.has(workspaceId) && !workspaceQueues.has(workspaceId))
            lastWasPacket.delete(workspaceId);

          if (accepting && !activeByWorkspace.has(workspaceId) && !workspaceQueues.has(workspaceId)) {
            void Promise.resolve()
              .then(() => onWorkspaceIdle?.(workspaceId))
              .catch((error) => {
                if (!isTransient(job)) onHandlerError(error, job);
              });
          }

          if (accepting && overflowed && pending + deferredJobs.length < Math.max(1, normalizedMaxBuffered / 2)) {
            overflowed = false;
            void Promise.resolve()
              .then(() => onCapacityAvailable?.())
              .catch((error) => {
                if (!isTransient(job)) onHandlerError(error, job);
              });
          }
        });
    }
  };

  const armDeferredTimer = () => {
    const nextDueAt = deferredJobs[0]?.dueAt ?? null;

    if (nextDueAt === null) {
      if (deferredTimer !== null) cancelTimer(deferredTimer);
      deferredTimer = null;
      deferredTimerDueAt = null;
      settleIdle();

      return;
    }

    if (deferredTimer !== null && deferredTimerDueAt === nextDueAt) return;

    if (deferredTimer !== null) cancelTimer(deferredTimer);
    deferredTimerDueAt = nextDueAt;
    deferredTimer = scheduleTimer(
      () => {
        const firedDueAt = nextDueAt;
        deferredTimer = null;
        deferredTimerDueAt = null;
        let dueCount = 0;

        while (dueCount < deferredJobs.length && deferredJobs[dueCount]!.dueAt <= firedDueAt) dueCount += 1;

        for (const entry of deferredJobs.splice(0, dueCount)) enqueueReady(entry.job);
        pump();
        armDeferredTimer();
      },
      Math.max(0, nextDueAt - now()),
    );
  };

  return {
    close: async () => {
      if (accepting) {
        drainConcurrency = Math.max(1, currentMaxConcurrent);
        accepting = false;
        closed.abort();
        currentMaxConcurrent = 0;

        if (deferredTimer !== null) cancelTimer(deferredTimer);
        deferredTimer = null;
        deferredTimerDueAt = null;

        const releases: Promise<void>[] = [];

        const discard = (job: ScheduledWork) => {
          if (isTransient(job)) job.discard();
          else {
            const release = knownJobs.get(jobKey(job));

            if (release) releases.push(Promise.resolve().then(release).catch((error) => onHandlerError(error, job)));
          }
        };

        for (const { job } of deferredJobs) discard(job);

        for (const queue of workspaceQueues.values()) {
          for (const { job } of queue.packets.values()) discard(job);

          for (const { job } of queue.documents.values()) discard(job);
        }

        discarding = Promise.all(releases).then(() => {});
        deferredJobs.splice(0);
        workspaceQueues.clear();
        lastWasPacket.clear();
        pending = 0;
        readyWorkspaces.clear();
        readyWorkspaceSet.clear();
        knownJobs.clear();
        settleIdle();
      }

      const draining = inFlight === 0 ? undefined : new Promise<void>((resolve) => closeWaiters.push(resolve));
      await Promise.all([discarding, draining]);
    },
    schedule: async (job, discard) => {
      if (!accepting) {
        durableDeferrals += 1;

        return "closed";
      }

      if (knownJobs.has(jobKey(job))) return "duplicate";

      if (pending + deferredJobs.length >= normalizedMaxBuffered) {
        durableDeferrals += 1;
        overflowed = true;

        return "full";
      }

      admit(job, discard);

      return "accepted";
    },
    scheduleTransient: (task) => {
      if (!accepting) return "closed";

      if (knownJobs.has(jobKey(task))) return "duplicate";

      if (pending + deferredJobs.length + waitingForPermit >= normalizedMaxBuffered) return "full";
      admit(task);

      return "accepted";
    },
    discardTransient: (owner) => {
      const remove = (job: ScheduledWork) => {
        if (!isTransient(job) || job.owner !== owner) return false;
        knownJobs.delete(jobKey(job));
        job.discard();

        return true;
      };

      for (const [id, queue] of workspaceQueues) {
        // Transient tasks never wait in the packet stage.
        const before = queue.documents.length;
        queue.documents.retain(({ job }) => !remove(job));
        pending -= before - queue.documents.length;

        if (!workspaceQueueLength(queue)) {
          workspaceQueues.delete(id);
          readyWorkspaceSet.delete(id);
          readyWorkspaces.remove(id);
        }
      }

      for (let i = deferredJobs.length - 1; i >= 0; i--) {
        if (remove(deferredJobs[i].job)) deferredJobs.splice(i, 1);
      }

      armDeferredTimer();
      pump();
      settleIdle();
    },
    recheckWorkspaceLimits: pump,
    setMaxConcurrent: (value) => {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error("Extraction concurrency must be a non-negative integer");
      }

      currentMaxConcurrent = accepting ? value : 0;
      pump();
      onProcessingCapacity?.();
    },
    processingCounts: () => ({ active, inFlight, available: Math.max(0, currentMaxConcurrent - active) }),
    snapshot: () => ({
      accepting,
      active,
      waiting,
      inFlight,
      deferred: deferredJobs.length,
      durableDeferrals,
      maxBuffered: normalizedMaxBuffered,
      maxConcurrent: currentMaxConcurrent,
      oldestEnqueuedAt: oldestEnqueuedAt(workspaceQueues, deferredJobs),
      pending,
      readyWorkspaces: readyWorkspaces.length,
    }),
    subscribe: (handler) => {
      if (!accepting) return () => {};

      handlers.add(handler);
      pump();

      return () => handlers.delete(handler);
    },
    waitForIdle: async () => {
      if (inFlight === 0 && pending === 0 && deferredJobs.length === 0) return;
      await new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
  };
}

function jobKey(job: ScheduledWork): string {
  if (!isTransient(job) && job.claim_token) return `claim:${job.claim_token}`;

  return (
    (isTransient(job) ? "evaluation:" : "document:") + `${job.workspace_id}\u0000${job.job_id}\u0000${job.attempt ?? 1}`
  );
}

function oldestEnqueuedAt(workspaceQueues: Map<string, WorkspaceQueue>, deferredJobs: DeferredJob[]): string | null {
  let oldest: string | null = null;

  for (const queue of workspaceQueues.values()) {
    for (const { job } of [...queue.packets.values(), ...queue.documents.values()]) {
      if (!oldest || job.enqueued_at < oldest) oldest = job.enqueued_at;
    }
  }

  for (const { job } of deferredJobs) {
    if (!oldest || job.enqueued_at < oldest) oldest = job.enqueued_at;
  }

  return oldest;
}
