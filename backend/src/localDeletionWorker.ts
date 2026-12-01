import type { createPostgresDeletionJobs, DocumentDeletion } from "./postgresDeletionJobs";
import type { LocalWorkspaceDeletion } from "./localWorkspaceDeletion";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import type { LocalWorkspaceProductStoreHandle, LocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";

export function startLocalDeletionWorker({
  jobs, workspaceDeletion, workspaceControl, registry, operations, pollMs, renewalMs, onDocumentDeleted,
}: {
  jobs: ReturnType<typeof createPostgresDeletionJobs>;
  workspaceDeletion: LocalWorkspaceDeletion;
  workspaceControl: LocalWorkspaceControl;
  registry: LocalWorkspaceProductStoreRegistry;
  operations: LocalWorkspaceProductOperations;
  pollMs: number;
  renewalMs: number;
  onDocumentDeleted(): void;
}) {
  type Claim = NonNullable<Awaited<ReturnType<typeof jobs.claim>>>;

  const active = new Map<Claim["kind"], { claim: Claim; abort: AbortController; work: Promise<void> }>();
  let stopped = false;
  let polling: Promise<void> | undefined;
  let renewing: Promise<void> | undefined;
  let wakeup: ReturnType<typeof setTimeout> | undefined;
  let wakePending = false;

  async function run(claim: Claim, signal: AbortSignal) {
    if (claim.kind === "workspace") {
      const workspaceId = claim.workspace_id;
      const lease = { claimToken: claim.claim_token, signal };

      if (claim.cleanup_phase === "prepare") await workspaceControl.revokeWorkspaceForDeletion({ workspaceId, lease });

      if (await workspaceDeletion.eraseRevokedWorkspace(workspaceId, lease)) await jobs.completeWorkspace(claim, signal);
      else await jobs.retry(claim, 5_000);

      return;
    }

    const scoped = registry.acquire({ workspaceId: claim.workspace_id, mode: "existing" });

    try {
      signal.throwIfAborted();
      const deleted = await scoped?.store.finishDocumentDeletion({ id: claim.id, packet: claim.packet, claimToken: claim.claim_token });

      if (deleted) onDocumentDeleted();
      else await jobs.retry(claim, pollMs);
    } finally {
      scoped?.release();
    }
  }

  async function poll() {
    for (const kind of ["workspace", "document"] as const) {
      if (stopped || active.has(kind)) continue;
      const claim = await jobs.claim(kind);

      if (!claim) continue;

      if (stopped) {
        await jobs.retry(claim, 0);
        continue;
      }

      const abort = new AbortController();

      const work = run(claim, abort.signal).catch(async (error) => {
        console.warn("Deletion will be retried", error);
        await jobs.retry(claim, abort.signal.aborted ? 0 : 5_000);
      }).catch((error) => console.warn("Could not release deletion lease", error)).finally(() => {
        active.delete(kind);
        wake();
      });

      active.set(kind, { claim, abort, work });
    }
  }

  function arm(delay: number) {
    if (stopped) return;
    clearTimeout(wakeup);
    wakeup = setTimeout(() => {
      polling = poll().catch((error) => console.warn("Deletion claim failed", error)).finally(() => {
        polling = undefined;
        const delay = wakePending ? 0 : pollMs;
        wakePending = false;
        arm(delay);
      });
    }, delay);
  }

  function wake() {
    if (polling) wakePending = true;
    else arm(0);
  }

  const renewal = setInterval(() => {
    if (renewing || !active.size) return;
    renewing = Promise.all(Array.from(active.values(), async ({ claim, abort }) => {
      if (!await jobs.renew(claim)) abort.abort(new Error("Deletion lease expired or was transferred"));
    })).then(() => {}).catch((error) => console.warn("Deletion lease renewal failed", error)).finally(() => { renewing = undefined; });
  }, renewalMs);

  wake();

  return {
    wake,
    async waitForDocument(deletion: DocumentDeletion, store: LocalWorkspaceProductStoreHandle, owners: string[]) {
      for (const jobId of owners) {
        await operations.beginDocumentDeletion({ workspaceId: deletion.workspace_id, jobId });
        operations.completeDocumentDeletion({ workspaceId: deletion.workspace_id, jobId });
      }

      wake();
      const deadline = Date.now() + 2_000;

      do {
        if (!await store.documentDeletionPending(deletion)) return true;
        await Bun.sleep(25);
      } while (Date.now() < deadline);

      return false;
    },
    async interrupt() {
      const interrupted = [...active.values()];

      for (const { abort } of interrupted) abort.abort(new Error("Machine is leaving the installation"));
      await Promise.all(interrupted.map(({ claim }) => jobs.retry(claim, 0)));
    },
    async stop() {
      stopped = true;
      clearTimeout(wakeup);
      await polling;
      await Promise.all(Array.from(active.values(), ({ work }) => work));
      clearInterval(renewal);
      await renewing;
    },
  };
}
