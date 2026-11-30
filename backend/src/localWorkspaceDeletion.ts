import type { LocalSourceFileStore } from "./sourceFileStore";
import type { LocalSourceObjectManifest } from "./localSourceObjectManifest";
import type { LocalSourceStorageDestinations } from "./localSourceStorageDestinations";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import type { LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { nowIso } from "./lib/ids";

export type LocalWorkspaceDeletion = {
  deleteWorkspace(input: { workspaceId: string; userId: string; assertAuthorized?: () => Promise<void>; commit?: (work: () => Promise<void>) => Promise<void> }): Promise<void>;
  eraseRevokedWorkspace(workspaceId: string, assertLease?: () => Promise<void>): Promise<boolean>;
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
  eraseWorkspaceData?: (workspaceId: string, assertLease?: () => Promise<void>) => Promise<void>;
  durable?: { wake(): void };
}): LocalWorkspaceDeletion {
  const erasing = new Set<string>();
  const retries = new Map<string, { attempts: number; nextAttemptAt: number }>();
  let activeSweep: Promise<void> | null = null;

  const announceAccessRevoked = (workspaceId: string) =>
    onWorkspaceAccessRevoked?.({ workspaceId, reason: "workspace_access", occurredAt: nowIso() });

  const eraseRevokedWorkspace = async (workspaceId: string, assertLease?: () => Promise<void>) => {
    erasing.add(workspaceId);

    try {
      await assertLease?.();
      await productStoreRegistry?.invalidate({ workspaceId });
      // Originals already have manifest entries, so they remain recoverable after the product DB goes.
      await sourceObjectManifest?.markWorkspaceDeleting({ workspaceId });
      await sourceStorageDestinations?.retireWorkspace(workspaceId);

      if (await hasPendingSourceObjects?.(workspaceId)) return false;

      await assertLease?.();
      await sourceFileStore.eraseWorkspace(workspaceId);
      await eraseWorkspaceData?.(workspaceId, assertLease);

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
      activeSweep ??= sweep().finally(() => { activeSweep = null; });

      return activeSweep;
    },
  };
}
