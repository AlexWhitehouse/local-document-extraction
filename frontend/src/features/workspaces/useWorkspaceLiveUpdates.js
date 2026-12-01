import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isString } from "../../../../shared/json.ts";

const RECONNECT_DELAY_MS = 1000;

const ACCESS_REVALIDATION_RETRY_MS = 3000;

const WORKSPACE_CONTEXT_INVALIDATION_REFRESH_DELAY_MS = 150;

const WORKSPACE_CONTEXT_INVALIDATION_REFRESH_MIN_INTERVAL_MS = 3000;

export function useWorkspaceLiveUpdates({
  apiBase = "/v1",
  workspaceId,
  sessionId,
  hasApiAccess,
  isWorkspaceDeletionInProgress = false,
  onWorkspaceCapacityRefresh,
  onWorkspaceAccessRevalidation,
  onModelConfigurationInvalidation,
  onEvaluationLibraryRevalidation,
  onEvaluationDocumentChanged,
}) {
  const normalizedWorkspaceId = String(workspaceId || "").trim();
  const canOpenLiveUpdates = hasApiAccess && Boolean(normalizedWorkspaceId) && typeof WebSocket !== "undefined";

  const scope = useMemo(
    () => ({ apiBase, workspaceId: normalizedWorkspaceId, sessionId, canOpenLiveUpdates }),
    [apiBase, normalizedWorkspaceId, sessionId, canOpenLiveUpdates],
  );

  const [connection, setConnection] = useState(null);
  const connectionStatus = connection?.scope === scope ? connection.status : "connecting";
  const waitingToReconnect = connectionStatus === "waiting";
  const liveUpdatesPaused = waitingToReconnect || connectionStatus === "reconnecting";
  const lifetimeRef = useRef(null);
  const documentSubscriber = useRef(null);
  const callbacks = useRef(null);

  useLayoutEffect(() => {
    callbacks.current = {
      isWorkspaceDeletionInProgress,
      onWorkspaceCapacityRefresh,
      onWorkspaceAccessRevalidation,
      onModelConfigurationInvalidation,
      onEvaluationLibraryRevalidation,
      onEvaluationDocumentChanged,
    };
  }, [
    isWorkspaceDeletionInProgress,
    onWorkspaceCapacityRefresh,
    onWorkspaceAccessRevalidation,
    onModelConfigurationInvalidation,
    onEvaluationLibraryRevalidation,
    onEvaluationDocumentChanged,
  ]);

  // Retire timers and HTTP continuations at the accepted context boundary, independently of retries.
  useLayoutEffect(() => {
    const lifetime = {
      reconnectTimer: null,
      revalidateAfterReconnect: false,
      capacityRefreshTimer: null,
      lastCapacityRefreshAt: 0,
      accessRevalidationPending: false,
      lastAccessRevalidationAt: null,
    };

    lifetimeRef.current = lifetime;

    return () => {
      lifetimeRef.current = null;
      window.clearTimeout(lifetime.reconnectTimer);
      window.clearTimeout(lifetime.capacityRefreshTimer);
    };
  }, [scope]);

  const subscribeToDocuments = useCallback((subscriber) => {
    documentSubscriber.current = subscriber;

    return () => {
      documentSubscriber.current = null;
    };
  }, []);

  const resetCapacityRefresh = useCallback(() => {
    const lifetime = lifetimeRef.current;

    if (!lifetime) return;
    cancelCapacityRefresh(lifetime);
    lifetime.lastCapacityRefreshAt = 0;
  }, []);

  const scheduleCapacityRefresh = useCallback(() => {
    const lifetime = lifetimeRef.current;
    const refresh = callbacks.current?.onWorkspaceCapacityRefresh;

    if (!lifetime || !refresh || lifetime.capacityRefreshTimer !== null) return;
    const lastRefreshAt = lifetime.lastCapacityRefreshAt;

    const delay = lastRefreshAt
      ? Math.max(WORKSPACE_CONTEXT_INVALIDATION_REFRESH_MIN_INTERVAL_MS - (Date.now() - lastRefreshAt), 0)
      : WORKSPACE_CONTEXT_INVALIDATION_REFRESH_DELAY_MS;

    lifetime.capacityRefreshTimer = window.setTimeout(() => {
      if (lifetimeRef.current !== lifetime) return;
      lifetime.capacityRefreshTimer = null;
      lifetime.lastCapacityRefreshAt = Date.now();
      Promise.resolve(refresh()).catch(() => {});
    }, delay);
  }, []);

  const revalidateAccess = useCallback(() => {
    const lifetime = lifetimeRef.current;
    const revalidate = callbacks.current?.onWorkspaceAccessRevalidation;

    if (!lifetime || !revalidate || lifetime.accessRevalidationPending) return;
    cancelCapacityRefresh(lifetime);
    lifetime.lastAccessRevalidationAt = Date.now();
    lifetime.lastCapacityRefreshAt = lifetime.lastAccessRevalidationAt;
    lifetime.accessRevalidationPending = true;
    Promise.resolve(revalidate())
      .catch(() => {})
      .finally(() => {
        lifetime.accessRevalidationPending = false;
      });
  }, []);

  useEffect(() => {
    if (!scope.canOpenLiveUpdates || waitingToReconnect) return;
    const lifetime = lifetimeRef.current;
    const socket = new WebSocket(createWorkspaceLiveUpdateUrl(scope.apiBase, scope.workspaceId));
    let active = true;
    let opened = false;
    const isCurrent = () => active && lifetimeRef.current === lifetime;

    socket.onopen = () => {
      if (!isCurrent()) return;
      opened = true;
      setConnection({ scope, status: "open" });
      void callbacks.current.onModelConfigurationInvalidation?.();

      if (lifetime.revalidateAfterReconnect) {
        lifetime.revalidateAfterReconnect = false;
        void documentSubscriber.current?.refresh();
      }
    };

    const scheduleReconnect = (event) => {
      if (!isCurrent()) return;
      const failedReconnect = lifetime.revalidateAfterReconnect && !opened;
      const lastCheck = lifetime.lastAccessRevalidationAt;

      if (!callbacks.current.isWorkspaceDeletionInProgress && (
        event?.code === 1008 ||
        (failedReconnect && (lastCheck === null || Date.now() - lastCheck >= ACCESS_REVALIDATION_RETRY_MS))
      )) {
        revalidateAccess();
      }

      active = false;
      lifetime.revalidateAfterReconnect = true;
      setConnection({ scope, status: "waiting" });
      lifetime.reconnectTimer = window.setTimeout(() => {
        if (lifetimeRef.current !== lifetime) return;
        lifetime.reconnectTimer = null;
        setConnection({ scope, status: "reconnecting" });
      }, event?.code === 1012 ? 0 : RECONNECT_DELAY_MS);
    };

    socket.onclose = scheduleReconnect;
    socket.onerror = scheduleReconnect;
    socket.onmessage = (event) => {
      if (!isCurrent()) return;
      const { jobs, invalidationReasons, evaluationDocuments, revalidateWorkspace, revalidateJobs } = parseWorkspaceLiveUpdateMessage(event?.data);

      // Library changes are freshness hints for an open Evaluation and carry no content.
      for (const change of evaluationDocuments) callbacks.current.onEvaluationDocumentChanged?.(change);

      if (revalidateWorkspace || invalidationReasons.includes("model_configuration_changed")) {
        void callbacks.current.onModelConfigurationInvalidation?.();
      }

      if (invalidationReasons.includes("workspace_access")) {
        if (!callbacks.current.isWorkspaceDeletionInProgress) revalidateAccess();

        return;
      }

      if (lifetime.accessRevalidationPending) return;

      if (revalidateWorkspace) callbacks.current.onEvaluationLibraryRevalidation?.();

      if (revalidateWorkspace || invalidationReasons.some((reason) => reason !== "model_configuration_changed")) {
        scheduleCapacityRefresh();
      }

      if (revalidateWorkspace || revalidateJobs) void documentSubscriber.current?.refresh();
      documentSubscriber.current?.receive(jobs);
    };

    return () => {
      active = false;
      socket.close();
    };
  }, [scope, waitingToReconnect, revalidateAccess, scheduleCapacityRefresh]);

  return {
    subscribeToDocuments,
    scheduleCapacityRefresh,
    resetCapacityRefresh,
    revalidateAccess,
    shouldUseLiveUpdates: connectionStatus === "open",
    liveUpdatesPaused,
  };
}

function cancelCapacityRefresh(lifetime) {
  window.clearTimeout(lifetime.capacityRefreshTimer);
  lifetime.capacityRefreshTimer = null;
}

function createWorkspaceLiveUpdateUrl(apiBase, workspaceId) {
  const basePath = apiBase.replace(/\/+$/, "");

  const url = new URL(`${basePath}/workspaces/${encodeURIComponent(workspaceId)}/live`, window.location.origin);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return url.toString();
}

function parseWorkspaceLiveUpdateMessage(message) {
  const jobs = [];
  const invalidationReasons = [];
  const evaluationDocuments = [];
  let revalidateWorkspace = false;
  let revalidateJobs = false;
  let envelope = null;

  try {
    envelope = JSON.parse(message);
  } catch {
    // Malformed messages carry nothing to apply.
  }

  if (Number(envelope?.version) !== 1 || !Array.isArray(envelope.events)) {
    return { jobs, invalidationReasons, evaluationDocuments, revalidateWorkspace, revalidateJobs };
  }

  for (const event of envelope.events) {
    if (event?.type === "extraction_job_lifecycle" && event.job?.job_id) {
      jobs.push(event.job);
    } else if (
      event?.type === "workspace_context_invalidated" &&
      isString(event.reason) &&
      event.reason.trim() &&
      isString(event.occurred_at) &&
      event.occurred_at.trim()
    ) {
      invalidationReasons.push(event.reason.trim());
    } else if (event?.type === "workspace_live_revalidate") {
      revalidateWorkspace = true;
    } else if (event?.type === "extraction_jobs_revalidate") {
      revalidateJobs = true;
    } else if (event?.type === "evaluation_document_changed" && isString(event.document_id) && event.document_id) {
      evaluationDocuments.push({
        document_id: event.document_id,
        revision: event.revision ?? null,
        deleted: event.deleted === true,
      });
    }
  }

  return { jobs, invalidationReasons, evaluationDocuments, revalidateWorkspace, revalidateJobs };
}
