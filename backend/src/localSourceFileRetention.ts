import type { LocalSourceFileStore } from "./sourceFileStore";
import { commitProductWrite } from "./localProductWriteBatch";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import { discoverWorkspaceProductDatabaseIds } from "./localWorkspaceProductDatabaseFiles";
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
  run(options?: { followUp: boolean }): Promise<void>;
  snapshot(): LocalSourceFileRetentionSnapshot;
  stop(): void;
};

export function createLocalSourceFileRetention({
  deleteBatchSize = 1,
  failedSourceRetentionMs = DEFAULT_FAILED_SOURCE_RETENTION_MS,
  now = Date.now,
  productStoreRegistry,
  releaseRetainedObject,
  sourceFileStore,
  stateDirectory,
  workspaceControl,
}: {
  deleteBatchSize?: number;
  failedSourceRetentionMs?: number;
  now?: () => number;
  productStoreRegistry: LocalWorkspaceProductStoreRegistry;
  /** Durably schedules a deleted Document's remote original for deletion before its intent clears. */
  releaseRetainedObject?: (input: { workspaceId: string; jobId: string; objectKey: string }) => void;
  sourceFileStore: Pick<LocalSourceFileStore, "delete" | "deleteBatch">;
  stateDirectory: string;
  workspaceControl?: Pick<LocalWorkspaceControl, "workspaceExists">;
}): LocalSourceFileRetention {
  let activeRun: Promise<void> | null = null;
  let followUp = false;
  let stopping = false;
  const writeSignal = new AbortController().signal;
  const deleteBatch = sourceFileStore.deleteBatch;

  const snapshot: LocalSourceFileRetentionSnapshot = {
    deleted: 0,
    failures: 0,
    lastCompletedAt: null,
    lastStartedAt: null,
    runs: 0,
  };

  function reportFailure(error: Error) {
    snapshot.failures += 1;
    console.warn("Working Source cleanup failed", error);
  }

  const sweep = async () => {
    const startedAt = now();
    snapshot.lastStartedAt = new Date(startedAt).toISOString();
    snapshot.runs += 1;
    const failedBefore = new Date(startedAt - failedSourceRetentionMs).toISOString();
    const workspaceIds = await discoverWorkspaceProductDatabaseIds(stateDirectory);
    let visited = 0;

    for (const workspaceId of workspaceIds) {
      if (stopping || visited >= MAX_FILES_PER_RUN) break;

      if (workspaceControl && !workspaceControl.workspaceExists({ workspaceId })) continue;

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
        while (!stopping && visited < MAX_FILES_PER_RUN) {
          const due = lease.store.listRetainedTerminalSourceFiles({
            failedBefore,
            limit: Math.min(BATCH_SIZE, MAX_FILES_PER_RUN - visited),
          });

          if (due.length === 0) break;

          for (let offset = 0; offset < due.length; offset += deleteBatchSize) {
            if (stopping) break;
            const batch = due.slice(offset, offset + deleteBatchSize);
            visited += batch.length;

            const claimed = await Promise.all(batch.map(async (source) => {
              const claim = {
                jobId: source.job_id,
                sourceFileKey: source.source_file_key,
                cleanedAt: new Date(now()).toISOString(),
              };

              try {
                // A retried job needs its Source. Persist the cleanup intent before deleting bytes.
                if (!await commitProductWrite(lease.store, writeSignal, () => lease.store.claimSourceFileCleanup(claim))) return null;

                if (source.retained_object_key) {
                  if (!releaseRetainedObject)
                    throw new Error("A remote original cannot be released without object cleanup");
                  releaseRetainedObject({ workspaceId, jobId: source.job_id, objectKey: source.retained_object_key });
                }

                return { claim, retainedObjectKey: source.retained_object_key };
              } catch (error) {
                reportFailure(error instanceof Error ? error : new Error(String(error)));

                return null;
              }
            }));

            const ready = claimed.filter((item) => item !== null);

            if (!ready.length) continue;
            const keys = ready.map(({ claim }) => claim.sourceFileKey);

            const results = deleteBatch
              ? await deleteBatch(keys)
              : await Promise.allSettled(keys.map((key) => sourceFileStore.delete(key)));

            await Promise.all(ready.map(async ({ claim, retainedObjectKey }, index) => {
              try {
                const result = results[index];

                if (result?.status !== "fulfilled") {
                  await commitProductWrite(lease.store, writeSignal, () => lease.store.releaseSourceFileCleanup(claim));
                  throw result?.reason ?? new Error("Missing Source cleanup result");
                }

                const removed = await commitProductWrite(lease.store, writeSignal, () =>
                  lease.store.markSourceFileCleaned({ ...claim, retainedObjectKey }));

                if (removed) snapshot.deleted += 1;
              } catch (error) {
                reportFailure(error instanceof Error ? error : new Error(String(error)));
              }
            }));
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
    run: (options) => {
      if (activeRun) {
        followUp ||= options?.followUp === true;

        return activeRun;
      }

      if (stopping) return Promise.resolve();

      activeRun = (async () => {
        do {
          followUp = false;
          await sweep();
        } while (!stopping && followUp);
      })().finally(() => {
        activeRun = null;
      });

      return activeRun;
    },
    snapshot: () => ({ ...snapshot }),
    stop: () => { stopping = true; },
  };
}
