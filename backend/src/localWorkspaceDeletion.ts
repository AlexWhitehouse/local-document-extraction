import type { LocalSourceFileStore } from "./sourceFileStore";
import type { LocalSourceObjectManifest } from "./localSourceObjectManifest";
import type { LocalSourceStorageDestinations } from "./localSourceStorageDestinations";
import { eraseLocalWorkspaceProductData } from "./localWorkspaceProductDatabaseFiles";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import type { LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { nowIso } from "./lib/ids";

export type LocalWorkspaceDeletion = {
  deleteWorkspace(input: { workspaceId: string; userId: string; assertAuthorized?: () => void; commit?: (work: () => void) => void }): Promise<void>;
  reconcileInterruptedDeletions(): Promise<void>;
};

export function createLocalWorkspaceDeletion({
  sourceFileStore,
  stateDirectory,
  workspaceControl,
  workspaceProductOperations,
  productStoreRegistry,
  sourceObjectManifest,
  sourceStorageDestinations,
  onWorkspaceAccessRevoked,
  onWorkspaceErased,
  now = Date.now,
}: {
  sourceFileStore: LocalSourceFileStore;
  stateDirectory: string;
  workspaceControl: LocalWorkspaceControl;
  workspaceProductOperations?: LocalWorkspaceProductOperations;
  productStoreRegistry?: LocalWorkspaceProductStoreRegistry;
  /** Remote originals are released to background cleanup; logical deletion never waits on remote storage. */
  sourceObjectManifest?: Pick<LocalSourceObjectManifest, "markWorkspaceDeleting">;
  /** The Workspace's own buckets stop taking uploads but stay known until cleanup has emptied them. */
  sourceStorageDestinations?: Pick<LocalSourceStorageDestinations, "retireWorkspace">;
  onWorkspaceAccessRevoked?: (input: { workspaceId: string; reason: "workspace_access"; occurredAt: string }) => void;
  /** Runs once the Workspace's product data and Source files have been erased. */
  onWorkspaceErased?: (workspaceId: string) => void;
  now?: () => number;
}): LocalWorkspaceDeletion {
  const erasing = new Set<string>();
  const retries = new Map<string, { attempts: number; nextAttemptAt: number }>();
  let activeSweep: Promise<void> | null = null;

  const announceAccessRevoked = (workspaceId: string) =>
    onWorkspaceAccessRevoked?.({ workspaceId, reason: "workspace_access", occurredAt: nowIso() });

  const eraseRevokedWorkspace = async (workspaceId: string) => {
    erasing.add(workspaceId);

    try {
      await productStoreRegistry?.invalidate({ workspaceId });
      // Originals already have manifest entries, so they remain recoverable after the product DB goes.
      sourceObjectManifest?.markWorkspaceDeleting({ workspaceId });
      sourceStorageDestinations?.retireWorkspace(workspaceId);

      const results = await Promise.allSettled([
        eraseLocalWorkspaceProductData({ stateDirectory, workspaceId }),
        sourceFileStore.eraseWorkspace(workspaceId),
      ]);

      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }

      workspaceControl.completeWorkspaceDeletionIntent({ workspaceId });
      workspaceProductOperations?.completeDeletion({ workspaceId });
      onWorkspaceErased?.(workspaceId);
    } finally {
      erasing.delete(workspaceId);
    }
  };

  const sweep = async () => {
    const pending = workspaceControl.listWorkspaceDeletionIntents();

    // Revoke all pending Workspaces before awaiting remote I/O for any of them.
    for (const workspaceId of pending) {
      if (!erasing.has(workspaceId) && workspaceControl.revokeWorkspaceForDeletion({ workspaceId })) announceAccessRevoked(workspaceId);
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
    async deleteWorkspace(input) {
      const { workspaceId } = input;
      workspaceControl.assertWorkspaceDeletion(input);
      await workspaceProductOperations?.beginDeletion({ workspaceId });
      // The intent survives a crash after access is revoked so startup can finish the erase.
      workspaceControl.recordWorkspaceDeletionIntent({ workspaceId });
      let accessRevoked = false;

      try {
        input.assertAuthorized?.();

        // Re-checks ownership: membership may have changed while in-flight work drained.
        if (input.commit) input.commit(() => workspaceControl.deleteWorkspace(input));
        else workspaceControl.deleteWorkspace(input);
        accessRevoked = true;
        announceAccessRevoked(workspaceId);
        await eraseRevokedWorkspace(workspaceId);
      } catch (error) {
        if (!accessRevoked) workspaceControl.completeWorkspaceDeletionIntent({ workspaceId });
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
