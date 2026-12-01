import type { PostgresDatabase } from "../postgresConnection";
import type { LocalProcessingCapacity, LocalQueuedExtractionJob } from "../localExtractionQueue";
import type { GoProcessingContext } from "../goProcessingSession";
import { EXTRACTION_MAX_ATTEMPTS } from "../extractionRetryPolicy";
import { nowIso } from "../lib/ids";
import {
  LocalWorkspaceProductStoreRegistryError,
  type LocalWorkspaceProductStoreRegistry,
} from "../localWorkspaceProductStoreRegistry";
import type { LocalWorkspaceControl } from "../localWorkspaceControl";
import { createLocalWorkspaceProductOperations, type LocalWorkspaceProductOperations } from "../localWorkspaceProductOperations";
import { createLocalWorkspaceProductDataAccess, LocalWorkspaceProductDataAccessError } from "../localWorkspaceProductDataAccess";

export type LocalExtractionRunner = {
  /**
   * Re-admit durable work. With a Workspace ID, recover that Workspace. Without one, the first
   * call in a process and then an infrequent safety-net pass sweep every Workspace; other passes
   * visit only Workspaces that may have pending work.
   */
  recover(workspaceId?: string): Promise<void>;
  noteWorkspaceEnqueued(workspaceId: string): void;
  run(job: LocalQueuedExtractionJob, capacity?: LocalProcessingCapacity): Promise<void>;
};

// Later than any stored timestamp, so every unowned processing row counts as stale.
const FIXTURE_STALE_PROCESSING_BEFORE = "9999-12-31T23:59:59.999Z";

/** Owns Workspace leases and recovery. The Go processor owns stage execution. */
export function createLocalExtractionRunner({
  execute,
  fullReconcileIntervalMs = 15 * 60 * 1000,
  listRecoveryWorkspaces,
  maxAttempts = EXTRACTION_MAX_ATTEMPTS,
  now = nowIso,
  pendingWorkspaceIds = new Set<string>(),
  productStoreRegistry,
  recoveryBatchSize = 1000,
  scheduleJob = async () => {},
  staleProcessingAfterMs = 5 * 60 * 1000,
  workspaceControl,
  workspaceProductOperations,
}: {
  execute: (context: GoProcessingContext) => Promise<void>;
  /** How often an untargeted recovery sweeps every Workspace instead of only pending ones. */
  fullReconcileIntervalMs?: number;
  listRecoveryWorkspaces: () => Promise<string[]>;
  maxAttempts?: number;
  now?: () => string;
  /**
   * Workspaces that may have queued, retrying or processing work. Whoever admits work to the
   * queue adds its Workspace; recovery removes a Workspace once it has none. A restart loses
   * nothing because the first recovery in a process sweeps every Workspace.
   */
  pendingWorkspaceIds?: Set<string>;
  productStoreRegistry: LocalWorkspaceProductStoreRegistry;
  recoveryBatchSize?: number;
  scheduleJob?: (job: LocalQueuedExtractionJob) => void | Promise<void>;
  /** Periodic passes re-queue processing rows unchanged for this long. Startup re-queues them all. */
  staleProcessingAfterMs?: number;
  workspaceControl?: Pick<LocalWorkspaceControl, "workspaceExists">;
  workspaceProductOperations?: LocalWorkspaceProductOperations;
}): LocalExtractionRunner {
  const productDataAccess = createLocalWorkspaceProductDataAccess({
    registry: productStoreRegistry,
    operations: workspaceProductOperations ?? createLocalWorkspaceProductOperations(),
  });

  const normalizedRecoveryBatchSize =
    Number.isSafeInteger(recoveryBatchSize) && recoveryBatchSize > 0 ? recoveryBatchSize : 1000;

  const admissions = new Map<string, symbol>();
  const recoveries = new Map<string, Promise<void>>();
  const activeJobs = new Map<string, Set<string>>();

  let startupRecoveryPending = true;
  let lastFullReconcileAt = Number.NEGATIVE_INFINITY;

  const recover = async (targetWorkspaceId?: string) => {
    const recoveredAt = now();
    const recoveredAtMs = Date.parse(recoveredAt);
    // Nothing can be in flight before this process's first full pass has scheduled anything.
    const startup = !targetWorkspaceId && startupRecoveryPending;

    const full =
      !targetWorkspaceId && (startup || !(recoveredAtMs - lastFullReconcileAt < Math.max(0, fullReconcileIntervalMs)));

    if (!targetWorkspaceId) startupRecoveryPending = false;

    if (full) lastFullReconcileAt = recoveredAtMs;

    const workspaceIds = targetWorkspaceId
      ? [targetWorkspaceId]
      : full
        ? await listRecoveryWorkspaces()
        : [...pendingWorkspaceIds];

    const staleProcessingBefore = startup
      ? FIXTURE_STALE_PROCESSING_BEFORE
      : new Date(recoveredAtMs - Math.max(0, staleProcessingAfterMs)).toISOString();

    for (const workspaceId of workspaceIds) {
      if (!await workspaceExists(workspaceControl, workspaceId)) {
        pendingWorkspaceIds.delete(workspaceId);
        admissions.delete(workspaceId);
        continue;
      }

      let productStoreLease;

      try {
        productStoreLease = productStoreRegistry.acquire({ workspaceId, mode: "existing" });
      } catch (error) {
        // Keep the Workspace pending so a later pass retries it.
        if (error instanceof LocalWorkspaceProductStoreRegistryError) continue;
        throw error;
      }

      if (!productStoreLease) {
        pendingWorkspaceIds.delete(workspaceId);
        admissions.delete(workspaceId);
        continue;
      }

      let recovered;
      let packets;

      try {
        recovered = await productStoreLease.store.recoverExtractionJobs({
          limit: normalizedRecoveryBatchSize,
          maxAttempts,
          recoveredAt,
          staleProcessingBefore,
          isJobActive: (jobId) => activeJobs.get(workspaceId)?.has(jobId) ?? false,
        });
        packets = await productStoreLease.store.recoverDocumentPackets({
          limit: normalizedRecoveryBatchSize,
          staleProcessingBefore,
          isJobActive: (packetId) => activeJobs.get(workspaceId)?.has(packetId) ?? false,
        });

        const admission = admissions.get(workspaceId);

        if (await productStoreLease.store.hasPendingExtractionWork()) pendingWorkspaceIds.add(workspaceId);
        else if (!activeJobs.has(workspaceId) && admission === admissions.get(workspaceId)) {
          pendingWorkspaceIds.delete(workspaceId);
          admissions.delete(workspaceId);
        }
      } finally {
        productStoreLease.release();
      }

      for (const job of [...recovered, ...packets]) {
        if (!await workspaceExists(workspaceControl, workspaceId)) break;

        const scheduled: LocalQueuedExtractionJob = {
          job_id: job.job_id,
          workspace_id: workspaceId,
          template_id: job.template_id,
          template_version: job.template_version,
          enqueued_at: recoveredAt,
          attempt: job.attempt,
        };

        if ("not_before" in job) scheduled.not_before = job.not_before;

        if ("kind" in job) scheduled.kind = job.kind;
        await scheduleJob(scheduled);
      }
    }
  };

  return {
    noteWorkspaceEnqueued: (workspaceId) => {
      admissions.set(workspaceId, Symbol());
      pendingWorkspaceIds.add(workspaceId);
    },
    recover: (workspaceId) => {
      const key = workspaceId ?? "*";
      const existing = recoveries.get(key);

      if (existing) return existing;

      const recovery = recover(workspaceId).finally(() => {
        recoveries.delete(key);
      });

      recoveries.set(key, recovery);

      return recovery;
    },
    run: async (job, capacity) => {
      if (!await workspaceExists(workspaceControl, job.workspace_id)) return;
      const owned = activeJobs.get(job.workspace_id) ?? new Set<string>();

      if (owned.has(job.job_id)) return;
      owned.add(job.job_id);
      activeJobs.set(job.workspace_id, owned);

      return productDataAccess
        .run(
          { workspaceId: job.workspace_id, jobId: job.job_id, mode: "existing" },
          async ({ store: productStore, signal }) => {
            if (!productStore) return;

            const context: GoProcessingContext = { job, store: productStore, signal };

            if (capacity) context.capacity = capacity;

            await execute(context);
          },
        )
        .catch((error) => {
          if (error instanceof LocalWorkspaceProductDataAccessError) {
            if (error.code === "unexpected") throw error.cause;

            return;
          }

          throw error;
        })
        .finally(() => {
          owned.delete(job.job_id);

          if (owned.size === 0) activeJobs.delete(job.workspace_id);
        });
    },
  };
}

async function workspaceExists(
  workspaceControl: Pick<LocalWorkspaceControl, "workspaceExists"> | undefined,
  workspaceId: string,
): Promise<boolean> {
  return workspaceControl?.workspaceExists({ workspaceId }) ?? true;
}

/** The prototype runner discovers pending work across Workspaces in its fixture database. */
export async function listRecoveryWorkspaces(database: PostgresDatabase): Promise<string[]> {
  const rows = await database.all<{ workspace_id: string }>(
    `SELECT workspace_id FROM jobs WHERE status IN ('queued', 'processing')
     UNION SELECT workspace_id FROM document_packets WHERE status IN ('queued', 'processing', 'materializing')
     ORDER BY workspace_id`,
  );

  return rows.map((row) => row.workspace_id);
}
