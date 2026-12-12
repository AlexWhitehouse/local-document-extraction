import type { Pool } from "pg";
import type { LocalSourceFileStore } from "./sourceFileStore";
import type { LocalSourceObjectManifest } from "./localSourceObjectManifest";
import type { LocalSourceStorageDestinations } from "./localSourceStorageDestinations";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import type { LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { bindPostgresWorkspace, postgresDatabase, type PostgresDatabase } from "./postgresConnection";
import {
  lockPostgresWorkspaceDeletionLease, type PostgresWorkspaceCleanupPhase, type PostgresWorkspaceDeletionLease,
} from "./postgresWorkspaceErasure";
import { nowIso } from "./lib/ids";
import { ABANDONED_SOURCE_PUBLICATION_SECONDS } from "./postgresSourcePublications";

export type LocalWorkspaceDeletion = {
  deleteWorkspace(input: { workspaceId: string; userId: string; assertAuthorized?: () => Promise<void>; commit?: (work: () => Promise<void>) => Promise<void> }): Promise<void>;
  eraseRevokedWorkspace(workspaceId: string, lease?: PostgresWorkspaceDeletionLease): Promise<boolean>;
  reconcileInterruptedDeletions(): Promise<void>;
};

export function createLocalWorkspaceDeletion({
  sourceFileStore,
  workspaceControl,
  workspaceProductOperations,
  productStoreRegistry,
  sourceObjectManifest,
  hasPendingSourceObjects,
  sourceStorageDestinations,
  onWorkspaceAccessRevoked,
  onWorkspaceErased,
  eraseWorkspaceData,
  durable,
  now = Date.now,
}: {
  sourceFileStore: LocalSourceFileStore;
  workspaceControl: LocalWorkspaceControl;
  workspaceProductOperations?: LocalWorkspaceProductOperations;
  productStoreRegistry?: LocalWorkspaceProductStoreRegistry;
  /** Remote originals are released to background cleanup; logical deletion never waits on remote storage. */
  sourceObjectManifest?: Pick<LocalSourceObjectManifest, "markWorkspaceDeleting">;
  /** Keeps the deletion intent while retained originals and their retry records still exist. */
  hasPendingSourceObjects?: (workspaceId: string) => Promise<boolean>;
  /** The Workspace's own buckets stop taking uploads but stay known until cleanup has emptied them. */
  sourceStorageDestinations?: Pick<LocalSourceStorageDestinations, "retireWorkspace">;
  onWorkspaceAccessRevoked?: (input: { workspaceId: string; reason: "workspace_access"; occurredAt: string }) => void;
  /** Runs once the Workspace's product data and Source files have been erased. */
  onWorkspaceErased?: (workspaceId: string) => void;
  now?: () => number;
  eraseWorkspaceData?: (workspaceId: string, lease?: PostgresWorkspaceDeletionLease) => Promise<void>;
  durable?: { pool: Pool; wake(): void };
}): LocalWorkspaceDeletion {
  const erasing = new Set<string>();
  const retries = new Map<string, { attempts: number; nextAttemptAt: number }>();
  let activeSweep: Promise<void> | null = null;

  const announceAccessRevoked = (workspaceId: string) =>
    onWorkspaceAccessRevoked?.({ workspaceId, reason: "workspace_access", occurredAt: nowIso() });

  async function prepareSourceDeletion(workspaceId: string) {
    // Originals remain recoverable from the manifest after the product data goes.
    await sourceObjectManifest?.markWorkspaceDeleting({ workspaceId });
    await sourceStorageDestinations?.retireWorkspace(workspaceId);
  }

  async function eraseDurableSources(pool: Pool, workspaceId: string, lease: PostgresWorkspaceDeletionLease) {
    const scoped = bindPostgresWorkspace(pool, workspaceId);

    const withLease = <T>(work: (db: PostgresDatabase, phase: PostgresWorkspaceCleanupPhase) => Promise<T>, options?: { erasesSources: boolean }) =>
      scoped.cleanupTransaction(async (client) => {
        const tx = postgresDatabase(client);

        return work(tx, await lockPostgresWorkspaceDeletionLease(tx, workspaceId, lease, options));
      });

    const setPhase = (db: PostgresDatabase, phase: PostgresWorkspaceCleanupPhase) => db.run(
      "UPDATE workspace_deletion_intents SET cleanup_phase = $2 WHERE workspace_id = $1", workspaceId, phase,
    );

    const phase = await withLease(async (db, current) => {
      // A committed deletion intent excludes new reservations. Once this set is empty,
      // the prefix sweep cannot be overtaken by a working or staging PUT. Reservations whose
      // PUT never acknowledged are settled once they can no longer publish.
      if (current !== "database") {
        await db.run(`DELETE FROM source_object_publications
          WHERE started_at < clock_timestamp() - make_interval(secs => $1)`, ABANDONED_SOURCE_PUBLICATION_SECONDS);

        if (await db.get("SELECT 1 FROM source_object_publications LIMIT 1")) return null;
      }

      let next = current;

      if (current === "prepare") {
        await prepareSourceDeletion(workspaceId);
        next = "retained_objects";
      }

      if (next === "retained_objects" && !await hasPendingSourceObjects?.(workspaceId)) next = "working_objects";

      if (next !== current) await setPhase(db, next);

      return next;
    });

    if (!phase || phase === "retained_objects") return false;

    if (phase === "working_objects") {
      // Listing may take time. Fence each idempotent delete, then persist the
      // completed phase so a successor can go straight to the database batches.
      await sourceFileStore.eraseWorkspace(workspaceId, (erase) => withLease(() => erase(), { erasesSources: true }));
      await withLease(async (db) => { await setPhase(db, "database"); });
    }

    return true;
  }

  const eraseRevokedWorkspace = async (workspaceId: string, lease?: PostgresWorkspaceDeletionLease) => {
    erasing.add(workspaceId);

    try {
      lease?.signal?.throwIfAborted();
      await productStoreRegistry?.invalidate({ workspaceId });

      if (durable) {
        if (!lease) throw new Error("Workspace erasure requires a deletion lease");

        if (!await eraseDurableSources(durable.pool, workspaceId, lease)) return false;
      } else {
        await prepareSourceDeletion(workspaceId);

        if (await hasPendingSourceObjects?.(workspaceId)) return false;
        await sourceFileStore.eraseWorkspace(workspaceId);
      }

      await eraseWorkspaceData?.(workspaceId, lease);

      if (!durable) await workspaceControl.completeWorkspaceDeletionIntent({ workspaceId });
      workspaceProductOperations?.completeDeletion({ workspaceId });
      onWorkspaceErased?.(workspaceId);

      return true;
    } finally {
      erasing.delete(workspaceId);
    }
  };

  const sweep = async () => {
    const pending = await workspaceControl.listWorkspaceDeletionIntents();

    // Revoke all pending Workspaces before awaiting remote I/O for any of them.
    for (const workspaceId of pending) {
      if (!erasing.has(workspaceId) && await workspaceControl.revokeWorkspaceForDeletion({ workspaceId })) announceAccessRevoked(workspaceId);
    }

    for (const workspaceId of pending) {
      const retry = retries.get(workspaceId);

      if (erasing.has(workspaceId) || (retry && retry.nextAttemptAt > now())) continue;

      try {
        await eraseRevokedWorkspace(workspaceId);
        retries.delete(workspaceId);
      } catch (error) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 5));

        retries.set(workspaceId, { attempts, nextAttemptAt: now() + delay });
        console.warn("Workspace erasure failed; it will be retried", error);
      }
    }
  };

  return {
    eraseRevokedWorkspace,
    async deleteWorkspace(input) {
      const { workspaceId } = input;

      if (durable) {
        const revoke = async () => {
          await input.assertAuthorized?.();
          await workspaceControl.deleteWorkspace({ ...input, enqueueDeletion: true });
        };

        if (input.commit) await input.commit(revoke);
        else await revoke();

        await workspaceProductOperations?.beginDeletion({ workspaceId });
        announceAccessRevoked(workspaceId);
        durable.wake();

        return;
      }

      await workspaceControl.assertWorkspaceDeletion(input);
      await workspaceProductOperations?.beginDeletion({ workspaceId });
      // The intent survives a crash after access is revoked so startup can finish the erase.
      await workspaceControl.recordWorkspaceDeletionIntent({ workspaceId });
      let accessRevoked = false;

      try {
        await input.assertAuthorized?.();

        // Re-checks ownership: membership may have changed while in-flight work drained.
        if (input.commit) await input.commit(async () => await workspaceControl.deleteWorkspace(input));
        else await workspaceControl.deleteWorkspace(input);
        accessRevoked = true;
        announceAccessRevoked(workspaceId);
        await eraseRevokedWorkspace(workspaceId);
      } catch (error) {
        if (!accessRevoked) await workspaceControl.completeWorkspaceDeletionIntent({ workspaceId });
        workspaceProductOperations?.failDeletion({ workspaceId });
        throw error;
      }
    },
    reconcileInterruptedDeletions() {
      if (durable) {
        durable.wake();

        return Promise.resolve();
      }

      activeSweep ??= sweep().finally(() => { activeSweep = null; });

      return activeSweep;
    },
  };
}
