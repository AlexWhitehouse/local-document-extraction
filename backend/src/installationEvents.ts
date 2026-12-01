import { isJsonObject, isString, parseJson } from "../../shared/json";
import { openPostgresListener, type PostgresDatabase } from "./postgresConnection";

export const eventChannels = {
  job: "de_job_lifecycle",
  workspace: "de_workspace_context",
  model: "de_model_configuration",
  evaluation: "de_evaluation_document",
  deletion: "de_deletion_abort",
  relocation: "de_relocation",
  settings: "de_installation_settings",
  servicesCa: "de_services_ca",
  readiness: "de_installation_readiness",
  work: "de_work_available",
} as const;

type EventIds = {
  job: { workspaceId: string; jobId: string };
  workspace: { workspaceId: string };
  model: { workspaceId: string };
  evaluation: { workspaceId: string; documentId: string };
  deletion: { workspaceId: string; documentId?: string };
  relocation: { machineId: string };
  settings: { installationId: string };
  servicesCa: { rotationId: string };
  readiness: { machineId?: string };
  work: Record<never, never>;
};

type EventKind = keyof EventIds;

export type InstallationEvent = { [Kind in EventKind]: { kind: Kind } & EventIds[Kind] }[EventKind];

export type InstallationEventPublisher = (event: InstallationEvent) => Promise<void>;

export type InstallationEventSubscriber = {
  wakeWorkers?(event: InstallationEvent): void;
  event(event: InstallationEvent): void | Promise<void>;
  subscribed(): void | Promise<void>;
  revalidate(workspaceId?: string): void | Promise<void>;
};

const maxDirtyWorkspaces = 256;

export function postgresEventPublisher(transaction: Pick<PostgresDatabase, "run">): InstallationEventPublisher {
  return async ({ kind, ...ids }) => {
    await transaction.run("SELECT pg_notify($1, $2)", eventChannels[kind], JSON.stringify(ids));
  };
}

function parseEvent(channel: string, payload: string): InstallationEvent | undefined {
  let ids;

  try {
    ids = parseJson(payload);
  } catch {
    return;
  }

  if (!isJsonObject(ids)) return;
  const { workspaceId, jobId, documentId, machineId, installationId, rotationId } = ids;

  if (channel === eventChannels.work) return { kind: "work" };

  if (channel === eventChannels.relocation && isString(machineId)) return { kind: "relocation", machineId };

  if (channel === eventChannels.settings && isString(installationId)) return { kind: "settings", installationId };

  if (channel === eventChannels.servicesCa && isString(rotationId)) return { kind: "servicesCa", rotationId };

  if (channel === eventChannels.readiness) {
    if (machineId === undefined) return { kind: "readiness" };

    if (isString(machineId)) return { kind: "readiness", machineId };

    return;
  }

  if (!isString(workspaceId)) return;

  switch (channel) {
    case eventChannels.job:
      if (isString(jobId)) return { kind: "job", workspaceId, jobId };
      break;
    case eventChannels.workspace:
      return { kind: "workspace", workspaceId };
    case eventChannels.model:
      return { kind: "model", workspaceId };
    case eventChannels.evaluation:
      if (isString(documentId)) return { kind: "evaluation", workspaceId, documentId };
      break;
    case eventChannels.deletion:
      if (documentId === undefined) return { kind: "deletion", workspaceId };

      if (isString(documentId)) return { kind: "deletion", workspaceId, documentId };
  }
}

export function startInstallationEvents(
  url: URL, secret: string, machineId: string, subscriber: InstallationEventSubscriber,
) {
  const stop = new AbortController();
  let listener: Awaited<ReturnType<typeof openPostgresListener>> | undefined;
  let pending = Promise.resolve();
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let revalidateAll = false;
  const dirty = new Set<string>();

  function dispatch(work: () => void | Promise<void>, onFailure?: () => void) {
    pending = pending.then(() => {
      if (!stop.signal.aborted) return work();
    }).catch((error) => {
      console.warn("Installation event handling failed", error);
      onFailure?.();
    });
  }

  function markDirty(workspaceId?: string) {
    if (stop.signal.aborted) return;

    if (workspaceId === undefined || (!dirty.has(workspaceId) && dirty.size === maxDirtyWorkspaces)) {
      revalidateAll = true;
      dirty.clear();
    } else if (!revalidateAll) dirty.add(workspaceId);

    recoveryTimer ??= setTimeout(() => {
      dispatch(async () => {
        recoveryTimer = undefined;
        const workspaces = revalidateAll ? [undefined] : [...dirty];
        revalidateAll = false;
        dirty.clear();

        for (const workspace of workspaces) {
          try {
            if (!stop.signal.aborted) await subscriber.revalidate(workspace);
          } catch (error) {
            console.warn("Installation live revalidation failed", error);
            markDirty(workspace);
          }
        }
      });
    }, 250);
  }

  const run = async () => {
    while (!stop.signal.aborted) {
      try {
        listener = await openPostgresListener(url, secret, machineId, Object.values(eventChannels), (channel, payload) => {
          const event = parseEvent(channel, payload);

          if (!event) return;
          subscriber.wakeWorkers?.(event);
          dispatch(() => subscriber.event(event), () => {
            if ("workspaceId" in event) markDirty(event.workspaceId);
          });
        });

        if (stop.signal.aborted) break;

        dispatch(subscriber.subscribed, () => markDirty());
        await listener.disconnected;
      } catch {
        if (!stop.signal.aborted) console.warn("Could not subscribe to PostgreSQL installation events.");
      } finally {
        await listener?.close();
        listener = undefined;
      }

      if (!stop.signal.aborted) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            stop.signal.removeEventListener("abort", wake);
            resolve();
          };

          const timer = setTimeout(wake, 500);
          stop.signal.addEventListener("abort", wake, { once: true });
        });
      }
    }
  };

  const done = run();

  return {
    async close() {
      stop.abort();
      clearTimeout(recoveryTimer);
      await listener?.close();
      await done;
      await pending;
    },
  };
}
