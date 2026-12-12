import { isNumber } from "../../shared/json";
import { createMaintenanceBackoff } from "./maintenanceBackoff";
import { runUnclaimedScheduledItem, type RunScheduledItem } from "./scheduledTaskItem";
import type { LocalSourceFileStore } from "./sourceFileStore";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";

const DEFAULT_FAILED_SOURCE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const BATCH_SIZE = 500;

const MAX_FILES_PER_RUN = 5_000;

const RETRY_BASE_MS = 60_000;

const RETRY_MAX_MS = 6 * 60 * 60_000;

type SourceKey = { jobId: string; sourceFileKey: string };

export type LocalSourceFileRetentionSnapshot = {
  deleted: number;
  failures: number;
  /** Sources skipped until their retry time after a failed cleanup. */
  backingOff: number;
  lastCompletedAt: string | null;
  lastStartedAt: string | null;
  runs: number;
};

export type LocalSourceFileRetention = {
  run(): Promise<void>;
  snapshot(): LocalSourceFileRetentionSnapshot;
};

export function createLocalSourceFileRetention({
  failedSourceRetentionMs = () => DEFAULT_FAILED_SOURCE_RETENTION_MS,
  now = Date.now,
  listCleanupWorkspaces,
  productStoreRegistry,
  releaseRetainedObject,
  sourceFileStore,
  workspaceControl,
}: {
  failedSourceRetentionMs?: number | (() => number);
  now?: () => number;
  listCleanupWorkspaces: () => Promise<string[]>;
  productStoreRegistry: LocalWorkspaceProductStoreRegistry;
  /** Durably schedules a deleted Document's remote original for deletion before its intent clears. */
  releaseRetainedObject?: (input: { workspaceId: string; jobId: string; objectKey: string }) => void | Promise<void>;
  sourceFileStore: Pick<LocalSourceFileStore, "delete">;
  workspaceControl?: Pick<LocalWorkspaceControl, "workspaceExists">;
}): LocalSourceFileRetention {
  let activeRun: Promise<void> | null = null;
  // The Workspace that used the last of an exhausted budget; the next run starts after it.
  let resumeAfter: string | null = null;
  const retries = createMaintenanceBackoff<SourceKey>({ baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS, now });

  const snapshot: Omit<LocalSourceFileRetentionSnapshot, "backingOff"> = {
    deleted: 0,
    failures: 0,
    lastCompletedAt: null,
    lastStartedAt: null,
    runs: 0,
  };

  function countFailure(workspaceId: string, source?: SourceKey) {
    snapshot.failures += 1;

    if (source) retries.failed(workspaceId, `${source.jobId}\0${source.sourceFileKey}`, source);
  }

  /**
   * Cleans one batch from a Workspace and reports whether it may have more due
   * Sources. Sources this run already attempted and Sources backing off are
   * excluded from the listing, so a failing batch cannot be listed again.
   */
  async function sweepBatch(input: {
    workspaceId: string; failedBefore: string; limit: number; passed: SourceKey[];
    runItem: RunScheduledItem; signal: AbortSignal | undefined;
  }) {
    const { workspaceId, runItem, signal } = input;
    let lease;

    try {
      if (workspaceControl && !await workspaceControl.workspaceExists({ workspaceId })) return { visited: 0, more: false };
      lease = productStoreRegistry.acquire({ workspaceId });
    } catch (error) {
      countFailure(workspaceId);
      console.warn("Local Source retention could not acquire Workspace storage", error);

      return { visited: 0, more: false };
    }

    try {
      let due;

      try {
        due = await lease.store.listRetainedTerminalSourceFiles({
          failedBefore: input.failedBefore,
          limit: input.limit,
          exclude: [...input.passed, ...retries.waiting(workspaceId)],
        });
      } catch (error) {
        countFailure(workspaceId);
        console.warn("Local Source retention could not list due Sources", error);

        return { visited: 0, more: false };
      }

      for (const source of due) {
        signal?.throwIfAborted();
        const key = { jobId: source.job_id, sourceFileKey: source.source_file_key };
        let cleaned = false;

        try {
          await runItem(source.source_file_key, async () => {
            const claim = { ...key, cleanedAt: new Date(now()).toISOString() };

            try {
              // A failed job retried since this batch was listed needs its original again. A claim
              // records a deletion intent, so a sweep interrupted before the unlink is finished later.
              if (!await lease.store.claimSourceFileCleanup(claim)) return;

              if (source.retained_object_key) {
                if (!releaseRetainedObject)
                  throw new Error("A remote original cannot be released without object cleanup");
                await releaseRetainedObject({ workspaceId, jobId: source.job_id, objectKey: source.retained_object_key });
              }

              try {
                await sourceFileStore.delete(source.source_file_key, workspaceId);
              } catch (error) {
                await lease.store.releaseSourceFileCleanup(claim);
                throw error;
              }

              if (await lease.store.markSourceFileCleaned({ ...claim, retainedObjectKey: source.retained_object_key })) {
                snapshot.deleted += 1;
              }

              cleaned = true;
              retries.succeeded(workspaceId, `${key.jobId}\0${key.sourceFileKey}`);
            } catch (error) {
              countFailure(workspaceId, key);
              console.warn("Local retained Source file cleanup failed", error);
            }
          });
        } catch (error) {
          if (signal?.aborted) throw error;
          countFailure(workspaceId, key);
          console.warn("Local retained Source file cleanup failed", error);
        }

        if (!cleaned) input.passed.push(key);
      }

      return { visited: due.length, more: due.length === input.limit };
    } finally {
      lease.release();
    }
  }

  const sweep = async (runItem = runUnclaimedScheduledItem, signal?: AbortSignal) => {
    const startedAt = now();
    snapshot.lastStartedAt = new Date(startedAt).toISOString();
    snapshot.runs += 1;
    const retentionMs = isNumber(failedSourceRetentionMs) ? failedSourceRetentionMs : failedSourceRetentionMs();
    const failedBefore = new Date(startedAt - retentionMs).toISOString();
    const listed = await listCleanupWorkspaces();
    const after = resumeAfter;
    const resumeAt = after === null ? 0 : listed.findIndex((id) => id > after);
    const passed = new Map<string, SourceKey[]>();
    let pending = resumeAt > 0 ? [...listed.slice(resumeAt), ...listed.slice(0, resumeAt)] : listed;
    let visited = 0;
    resumeAfter = null;

    // Each pass gives every Workspace with due Sources one batch, so one Workspace cannot use the whole budget.
    while (pending.length) {
      const next: string[] = [];

      for (const workspaceId of pending) {
        signal?.throwIfAborted();

        if (visited >= MAX_FILES_PER_RUN) break;
        const skipped = passed.get(workspaceId) ?? [];
        passed.set(workspaceId, skipped);

        const batch = await sweepBatch({
          workspaceId, failedBefore, limit: Math.min(BATCH_SIZE, MAX_FILES_PER_RUN - visited), passed: skipped, runItem, signal,
        });

        visited += batch.visited;

        if (visited >= MAX_FILES_PER_RUN) resumeAfter = workspaceId;

        if (batch.more) next.push(workspaceId);
      }

      pending = visited >= MAX_FILES_PER_RUN ? [] : next;
    }

    snapshot.lastCompletedAt = new Date(now()).toISOString();
  };

  return {
    run: (runItem = runUnclaimedScheduledItem, signal?: AbortSignal) => {
      if (activeRun) return activeRun;
      activeRun = sweep(runItem, signal).finally(() => {
        activeRun = null;
      });

      return activeRun;
    },
    snapshot: () => ({ ...snapshot, backingOff: retries.waitingCount() }),
  };
}
