import { isNumber } from "../../shared/json";
import { runUnclaimedScheduledItem } from "./scheduledTaskItem";
import type { LocalSourceFileStore } from "./sourceFileStore";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";

const DEFAULT_FAILED_SOURCE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const BATCH_SIZE = 500;

const MAX_FILES_PER_RUN = 5_000;

export type LocalSourceFileRetentionSnapshot = {
  deleted: number;
  failures: number;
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

  const snapshot: LocalSourceFileRetentionSnapshot = {
    deleted: 0,
    failures: 0,
    lastCompletedAt: null,
    lastStartedAt: null,
    runs: 0,
  };

  const sweep = async (runItem = runUnclaimedScheduledItem, signal?: AbortSignal) => {
    const startedAt = now();
    snapshot.lastStartedAt = new Date(startedAt).toISOString();
    snapshot.runs += 1;
    const retentionMs = isNumber(failedSourceRetentionMs) ? failedSourceRetentionMs : failedSourceRetentionMs();
    const failedBefore = new Date(startedAt - retentionMs).toISOString();
    const workspaceIds = await listCleanupWorkspaces();
    let visited = 0;

    for (const workspaceId of workspaceIds) {
      signal?.throwIfAborted();

      if (visited >= MAX_FILES_PER_RUN) break;

      if (workspaceControl && !await workspaceControl.workspaceExists({ workspaceId })) continue;

      let lease;

      try {
        lease = productStoreRegistry.acquire({ workspaceId, mode: "existing" });
      } catch (error) {
        snapshot.failures += 1;
        console.warn("Local Source retention could not acquire Workspace storage", error);
        continue;
      }

      if (!lease) continue;

      try {
        while (visited < MAX_FILES_PER_RUN) {
          signal?.throwIfAborted();

          const due = await lease.store.listRetainedTerminalSourceFiles({
            failedBefore,
            limit: Math.min(BATCH_SIZE, MAX_FILES_PER_RUN - visited),
          });

          if (due.length === 0) break;

          for (const source of due) {
            visited += 1;

            await runItem(source.source_file_key, async () => {
              const claim = {
                jobId: source.job_id,
                sourceFileKey: source.source_file_key,
                cleanedAt: new Date(now()).toISOString(),
              };

              // A failed job retried since this batch was listed needs its original again. A claim
              // records a deletion intent, so a sweep interrupted before the unlink is finished later.
              if (!await lease.store.claimSourceFileCleanup(claim)) return;

              try {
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
              } catch (error) {
                snapshot.failures += 1;
                console.warn("Local retained Source file cleanup failed", error);
              }
            });
          }

          if (due.length < BATCH_SIZE) break;
        }
      } finally {
        lease.release();
      }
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
    snapshot: () => ({ ...snapshot }),
  };
}
