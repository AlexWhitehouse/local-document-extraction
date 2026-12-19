import { runUnclaimedScheduledItem, type RunScheduledItem, type ScheduledTaskOutcome } from "./scheduledTaskItem";
import type { EvaluationDocumentStoreFor } from "./localEvaluationDocumentStore";
import type { LocalSourceObjectManifest, SourceObjectManifestEntry } from "./localSourceObjectManifest";
import type { LocalSourceStorageDestinations } from "./localSourceStorageDestinations";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { SourceObjectStore } from "./s3SourceObjectStore";

const BATCH_SIZE = 100;

/** Deletes in flight per bucket after its first delete succeeds. */
const OBJECT_CONCURRENCY = 8;

/** A run keeps listing due deletions until this budget runs out, well inside the task lease. */
const SWEEP_BUDGET_MS = 30_000;

/** Buckets swept per run; the rest wait their turn, least recently swept first. */
const MAX_DESTINATIONS_PER_SWEEP = 8;

/** Buckets swept at the same time, so many Workspace buckets cannot exhaust sockets or memory. */
const DESTINATION_CONCURRENCY = 4;

const RETIRED_DESTINATION_GRACE_MS = 15 * 60_000;

/** A timed-out write may land after a delete; keep the entry until such a write can no longer arrive. */
const LATE_WRITE_GRACE_MS = 10 * 60_000;

const MIN_RETRY_MS = 30_000;

const MAX_RETRY_MS = 60 * 60_000;

export type LocalSourceObjectCleanupSnapshot = {
  deleted: number;
  failures: number;
  linkedAfterRecovery: number;
  lastCompletedAt: string | null;
};

export type LocalSourceObjectCleanup = {
  run(runItem?: RunScheduledItem, signal?: AbortSignal): Promise<ScheduledTaskOutcome>;
  snapshot(): Promise<LocalSourceObjectCleanupSnapshot & Awaited<ReturnType<LocalSourceObjectManifest["counts"]>>>;
};

/**
 * Background cleanup for remote retained originals. It never deletes an object a committed owner (an
 * accepted job, packet, or Saved Evaluation document) may reference: stale uploads are released only when the
 * Workspace is gone or its product data positively shows the owner does not reference the object.
 * Unreadable product data is uncertainty, not proof. Failed deletions retry with backoff
 * indefinitely; intent is never discarded after a retry limit.
 *
 * Each bucket is swept independently, a few at a time, taking turns across runs. A bucket drains page
 * after page until it is empty or the sweep budget runs out. Its first delete runs alone, and it stops for
 * the rest of a sweep at its first failure, so an unreachable Workspace bucket costs one timed-out request
 * per sweep, not a batch, and never delays another bucket's turn.
 */
export function createLocalSourceObjectCleanup({
  manifest,
  storeFor,
  destinations,
  heldDestinations = () => new Set<string>(),
  productStoreRegistry,
  evaluationStoreFor,
  workspaceControl,
  now = Date.now,
  random = Math.random,
}: {
  manifest: LocalSourceObjectManifest;
  /** The store an entry's destination ID names; throws when that bucket cannot be reached. */
  storeFor: (destinationId: string, workspaceId: string) => Promise<Pick<SourceObjectStore, "delete">>;
  /** Retired Workspace buckets are forgotten, with their credentials, once nothing depends on them. */
  destinations?: Pick<LocalSourceStorageDestinations, "pruneRetired">;
  /** Buckets in-flight uploads hold before they have recorded any object there. */
  heldDestinations?: () => ReadonlySet<string>;
  productStoreRegistry: {
    acquire(input: { workspaceId: string }): {
      store: {
        getRetainedSourceFile(id: string): { retained_object_key: string | null } | null | Promise<{ retained_object_key: string | null } | null>;
      };
      release(): void;
    };
  };
  evaluationStoreFor?: EvaluationDocumentStoreFor;
  workspaceControl: Pick<LocalWorkspaceControl, "workspaceExists">;
  now?: () => number;
  random?: () => number;
}): LocalSourceObjectCleanup {
  let activeRun: Promise<ScheduledTaskOutcome> | null = null;
  const lastSwept = new Map<string, number>();

  const snapshot: LocalSourceObjectCleanupSnapshot = {
    deleted: 0,
    failures: 0,
    linkedAfterRecovery: 0,
    lastCompletedAt: null,
  };

  const settlePreparing = async (entry: SourceObjectManifestEntry) => {
    if (!await workspaceControl.workspaceExists({ workspaceId: entry.workspace_id })) {
      await manifest.markDeleting({ objectKey: entry.object_key, ifPreparing: true });

      return;
    }

    try {
      const referencedKey = entry.owner_kind === "evaluation_document"
        ? await evaluationReference(entry.workspace_id, entry.owner_id)
        : await documentReference(entry.workspace_id, entry.owner_id);

      if (referencedKey === entry.object_key) {
        if (await manifest.link({ objectKey: entry.object_key })) snapshot.linkedAfterRecovery += 1;
      } else {
        // The owner is absent or references a different attempt's object: nothing committed uses this one.
        await manifest.markDeleting({ objectKey: entry.object_key, ifPreparing: true });
      }
    } catch (error) {
      console.warn("Retained object recovery could not read Workspace product data", error);
    }
  };

  async function evaluationReference(workspaceId: string, ownerId: string) {
    if (!evaluationStoreFor) throw new Error("Evaluation document storage is unavailable");

    return (await evaluationStoreFor(workspaceId).getEvaluationDocumentSource(ownerId))?.retained_object_key;
  }

  async function documentReference(workspaceId: string, ownerId: string) {
    const lease = productStoreRegistry.acquire({ workspaceId });

    try {
      // Packet originals also have a source_files row under their packet ID.
      return (await lease.store.getRetainedSourceFile(ownerId))?.retained_object_key;
    } finally {
      lease.release();
    }
  }

  const deleteObject = async (entry: SourceObjectManifestEntry) => {
    const at = now();

    try {
      await (await storeFor(entry.destination_id, entry.workspace_id)).delete(entry.object_key);
    } catch (error) {
      snapshot.failures += 1;
      console.warn("Retained object deletion failed; it will be retried", error);
      const backoff = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** Math.min(entry.attempts, 16));
      await manifest.deferDeletion({
        objectKey: entry.object_key,
        failed: true,
        nextAttemptAt: new Date(at + backoff / 2 + (random() * backoff) / 2).toISOString(),
      });

      return false;
    }

    const lateWritesPossibleUntil = Date.parse(entry.created_at) + LATE_WRITE_GRACE_MS;

    if (at < lateWritesPossibleUntil) {
      // The object is gone, but product rows may still name it. Backups therefore never list a
      // 'deleting' entry; see snapshotObjectReferences.
      await manifest.deferDeletion({
        objectKey: entry.object_key,
        failed: false,
        nextAttemptAt: new Date(lateWritesPossibleUntil).toISOString(),
      });

      return true;
    }

    await manifest.remove({ objectKey: entry.object_key });
    snapshot.deleted += 1;

    return true;
  };

  /** Returns true when the budget ran out with due deletions left in the bucket. */
  const sweepDestination = async (destinationId: string, at: string, runItem: RunScheduledItem, deadline: number) => {
    // A bucket the budget never reached keeps its turn.
    if (now() >= deadline) return true;
    lastSwept.set(destinationId, now());
    // An entry another machine holds stays due; never list it again in this sweep.
    const attempted = new Set<string>();
    let healthy = true;
    let probed = false;

    const attempt = async (entry: SourceObjectManifestEntry) => {
      await runItem(entry.object_key, async () => {
        if (!await deleteObject(entry)) healthy = false;
      });
    };

    for (;;) {
      if (now() >= deadline) return true;
      const page = await manifest.listDueDeletions({ now: at, destinationId, limit: BATCH_SIZE });
      const queue = page.filter((entry) => !attempted.has(entry.object_key));

      // A short page holds every due entry, and a page of held entries cannot progress.
      const last = page.length < BATCH_SIZE || !queue.length;

      for (const entry of queue) attempted.add(entry.object_key);

      const first = probed ? undefined : queue.shift();

      if (first) {
        probed = true;
        await attempt(first);
      }

      const worker = async () => {
        for (let entry = queue.shift(); entry && healthy; entry = queue.shift()) await attempt(entry);
      };

      await Promise.all(Array.from({ length: Math.min(OBJECT_CONCURRENCY, queue.length) }, worker));

      if (last || !healthy) return false;
    }
  };

  /** Due buckets, least recently swept first; ties keep the earliest-due order. */
  const destinationsInTurn = async (at: string) => {
    const due = await manifest.dueDestinations({ now: at });
    const dueSet = new Set(due);

    for (const destinationId of lastSwept.keys()) {
      if (!dueSet.has(destinationId)) lastSwept.delete(destinationId);
    }

    return due
      .map((destinationId, order) => ({ destinationId, order, swept: lastSwept.get(destinationId) ?? -Infinity }))
      .sort((a, b) => a.swept - b.swept || a.order - b.order)
      .slice(0, MAX_DESTINATIONS_PER_SWEEP)
      .map((turn) => turn.destinationId);
  };

  const sweep = async (runItem: RunScheduledItem, signal?: AbortSignal) => {
    for (const entry of await manifest.listStalePreparing({ limit: BATCH_SIZE })) {
      await runItem(entry.object_key, async () => { await settlePreparing(entry); });
    }

    signal?.throwIfAborted();
    const deadline = now() + SWEEP_BUDGET_MS;
    const at = new Date(now()).toISOString();
    const queue = await destinationsInTurn(at);
    let moreWork = false;

    const worker = async () => {
      for (let destinationId = queue.shift(); destinationId !== undefined; destinationId = queue.shift()) {
        if (await sweepDestination(destinationId, at, runItem, deadline)) moreWork = true;
      }
    };

    await Promise.all(Array.from({ length: Math.min(DESTINATION_CONCURRENCY, queue.length) }, worker));
    signal?.throwIfAborted();
    // A bucket stays while any object or in-flight upload depends on it, and for a grace period after retirement.
    const pending = await manifest.countsByDestination();

    for (const destinationId of heldDestinations()) pending.set(destinationId, (pending.get(destinationId) ?? 0) + 1);
    signal?.throwIfAborted();
    await destinations?.pruneRetired({ pending, retiredBefore: new Date(now() - RETIRED_DESTINATION_GRACE_MS).toISOString() });
    snapshot.lastCompletedAt = new Date(now()).toISOString();

    return { moreWork };
  };

  return {
    run: (runItem = runUnclaimedScheduledItem, signal) => {
      activeRun ??= sweep(runItem, signal).finally(() => {
        activeRun = null;
      });

      return activeRun;
    },
    snapshot: async () => ({ ...snapshot, ...await manifest.counts() }),
  };
}
