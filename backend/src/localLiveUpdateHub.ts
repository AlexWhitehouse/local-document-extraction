import type { LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";

export type LocalLiveUpdateSocket = {
  data?: { workspaceId?: string; isAuthorized?: () => Promise<boolean> };
  close?(code?: number, reason?: string): void;
  send(message: string): number;
};

type LocalLiveUpdateJob = Pick<
  LocalWorkspaceExtractionJobSummary,
  | "job_id"
  | "parent_packet_id"
  | "status"
  | "template_id"
  | "template_version"
  | "error_code"
  | "error_message"
  | "created_at"
  | "updated_at"
  | "completed_at"
  | "current_attempt"
  | "completed_attempt"
  | "last_failed_attempt"
>;

/** A membership change keeps access but changes a role or the member list. */
export type LocalWorkspaceContextInvalidationReason =
  | "workspace_access"
  | "workspace_membership_changed"
  | "model_configuration_changed";

type LocalLiveUpdateEvent =
  | {
      type: "workspace_context_invalidated";
      reason: LocalWorkspaceContextInvalidationReason;
      occurred_at: string;
    }
  | { type: "extraction_job_lifecycle"; job: LocalLiveUpdateJob }
  | { type: "workspace_live_revalidate" | "extraction_jobs_revalidate" }
  | {
      type: "evaluation_document_changed";
      document_id: string;
      revision: number | null;
      deleted: boolean;
      occurred_at: string;
    };

export type LocalLiveUpdateHub = ReturnType<typeof createLocalLiveUpdateHub>;

export function createLocalLiveUpdateHub() {
  const socketsByWorkspace = new Map<string, Set<LocalLiveUpdateSocket>>();
  const openSockets = new Set<LocalLiveUpdateSocket>();
  const authorizationQueues = new Map<LocalLiveUpdateSocket, Promise<void>>();
  const pendingSockets = new Set<LocalLiveUpdateSocket>();
  const delivery = { backpressured: 0, delivered: 0, dropped: 0, failed: 0 };
  let connectionsClosed = 0;
  let connectionsOpened = 0;
  let closed = false;

  function unsubscribe({ workspaceId, socket }: { workspaceId: string; socket: LocalLiveUpdateSocket }): void {
    const sockets = socketsByWorkspace.get(workspaceId);

    if (!sockets) return;
    sockets.delete(socket);

    if (sockets.size === 0) socketsByWorkspace.delete(workspaceId);
    pendingSockets.delete(socket);
    authorizationQueues.delete(socket);

    if (openSockets.delete(socket)) connectionsClosed += 1;
  }

  function deliver(workspaceId: string, event: LocalLiveUpdateEvent) {
    const sockets = socketsByWorkspace.get(workspaceId);

    if (!sockets?.size) return;
    const message = JSON.stringify({ version: 1, events: [event] });
    const pending: Promise<void>[] = [];

    for (const socket of sockets) {
      const authorize = socket.data?.isAuthorized;

      if (!authorize) {
        send(workspaceId, socket, message);
        continue;
      }

      const previous = authorizationQueues.get(socket);

      const next = (previous ?? Promise.resolve()).then(async () => {
        if (!openSockets.has(socket)) return;
        let authorized = false;

        try {
          authorized = await authorize();
        } catch {
          // A failed access check must never leak the pending event.
        }

        if (!openSockets.has(socket)) return;

        if (authorized) {
          send(workspaceId, socket, message);
        } else {
          unsubscribe({ workspaceId, socket });
          socket.close?.(1008, "Workspace access ended");
        }
      });

      authorizationQueues.set(socket, next);
      pending.push(next);
      void next.finally(() => {
        if (authorizationQueues.get(socket) === next) authorizationQueues.delete(socket);
      }).catch(() => {});
    }

    if (pending.length) return Promise.allSettled(pending);
  }

  function send(workspaceId: string, socket: LocalLiveUpdateSocket, message: string) {
    try {
      const status = socket.send(message);

      if (status > 0) {
        delivery.delivered += 1;
      } else if (status === -1) {
        delivery.backpressured += 1;
        pendingSockets.add(socket);
      } else {
        delivery.dropped += 1;
        unsubscribe({ workspaceId, socket });
        socket.close?.(1011, "Live update delivery failed");
      }
    } catch {
      delivery.failed += 1;
      unsubscribe({ workspaceId, socket });
      socket.close?.(1011, "Live update delivery failed");
    }
  }

  return {
    broadcastWorkspaceContextInvalidation: ({
      workspaceId,
      reason,
      occurredAt,
    }: {
      workspaceId: string;
      reason: LocalWorkspaceContextInvalidationReason;
      occurredAt: string;
    }) => {
      return deliver(workspaceId, { type: "workspace_context_invalidated", reason, occurred_at: occurredAt });
    },
    revalidate: async (workspaceId?: string) => {
      if (workspaceId !== undefined) {
        await deliver(workspaceId, { type: "workspace_live_revalidate" });

        return;
      }

      await Promise.all(Array.from(socketsByWorkspace.keys(), (workspaceId) =>
        deliver(workspaceId, { type: "workspace_live_revalidate" }),
      ));
    },
    revalidateJobs: (workspaceId: string) => deliver(workspaceId, { type: "extraction_jobs_revalidate" }),
    /** Lets producers skip building events nobody can receive. */
    observes: (workspaceId: string) => Boolean(socketsByWorkspace.get(workspaceId)?.size),
    broadcastJob: (workspaceId: string, job: LocalLiveUpdateJob) => {
      return deliver(workspaceId, {
        type: "extraction_job_lifecycle",
        job: {
          job_id: job.job_id,
          parent_packet_id: job.parent_packet_id,
          status: job.status,
          template_id: job.template_id,
          template_version: job.template_version,
          error_code: job.error_code,
          error_message: job.error_message,
          created_at: job.created_at,
          updated_at: job.updated_at,
          completed_at: job.completed_at,
          current_attempt: job.current_attempt,
          completed_attempt: job.completed_attempt,
          last_failed_attempt: job.last_failed_attempt,
        },
      });
    },
    /** A freshness hint only: it names the changed entry and never carries its content. */
    broadcastEvaluationDocument: (
      workspaceId: string,
      change: { documentId: string; revision: number | null; deleted: boolean; occurredAt: string },
    ) => {
      return deliver(workspaceId, {
        type: "evaluation_document_changed",
        document_id: change.documentId,
        revision: change.revision,
        deleted: change.deleted,
        occurred_at: change.occurredAt,
      });
    },
    closeAll: () => {
      if (closed) return;
      closed = true;
      const sockets = new Set(openSockets);
      socketsByWorkspace.clear();
      openSockets.clear();
      pendingSockets.clear();
      authorizationQueues.clear();
      connectionsClosed += sockets.size;

      for (const socket of sockets) {
        socket.close?.(1012, "Service restart");
      }
    },
    diagnostics: () => {
      const subscriberCounts = [...socketsByWorkspace.values()].map((sockets) => sockets.size);

      return {
        connections: {
          closed: connectionsClosed,
          open: openSockets.size,
          opened: connectionsOpened,
          pending: pendingSockets.size,
        },
        delivery: { ...delivery },
        workspaces: {
          maximumSubscribers: subscriberCounts.length ? Math.max(...subscriberCounts) : 0,
          minimumSubscribers: subscriberCounts.length ? Math.min(...subscriberCounts) : 0,
          total: subscriberCounts.length,
          totalSubscribers: subscriberCounts.reduce((total, count) => total + count, 0),
        },
      };
    },
    drain: (socket: LocalLiveUpdateSocket) => {
      pendingSockets.delete(socket);
    },
    subscribe: ({ workspaceId, socket }: { workspaceId: string; socket: LocalLiveUpdateSocket }) => {
      if (closed) {
        socket.close?.(1012, "Service restart");

        return () => {};
      }

      const sockets = socketsByWorkspace.get(workspaceId) ?? new Set<LocalLiveUpdateSocket>();

      if (!sockets.has(socket)) {
        sockets.add(socket);
        openSockets.add(socket);
        connectionsOpened += 1;
      }

      socketsByWorkspace.set(workspaceId, sockets);

      return () => unsubscribe({ workspaceId, socket });
    },
    unsubscribe,
  };
}
