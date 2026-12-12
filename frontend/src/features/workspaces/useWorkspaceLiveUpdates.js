import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isString } from "../../../../shared/json.ts";

const RECONNECT_DELAY_MS = 1000;

const MAX_RETRY_DELAY_MS = 30_000;

const DOCUMENT_POLL_INTERVAL_MS = 30_000;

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
  const canUseWorkspace = hasApiAccess && Boolean(normalizedWorkspaceId);

  const scope = useMemo(
    () => ({ apiBase, workspaceId: normalizedWorkspaceId, sessionId, canUseWorkspace }),
    [apiBase, normalizedWorkspaceId, sessionId, canUseWorkspace],
  );

  const [connection, setConnection] = useState(null);
  const connectionStatus = connection?.scope === scope ? connection.status : "connecting";
  const waitingToReconnect = connectionStatus === "waiting";
  const socketOpen = connectionStatus === "open";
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
      reconnectAttempts: 0,
      revalidateAfterReconnect: false,
      capacityRefreshTimer: null,
      lastCapacityRefreshAt: 0,
      accessRevalidationPending: false,
      accessRetryTimer: null,
      accessRetryAttempts: 0,
      accessCheckNeeded: false,
      // Refreshes held back while access is unconfirmed. Each kind is kept and replayed on its own.
      documentsNeedRefresh: false,
      evaluationLibraryNeedsRevalidation: false,
      socketOpen: false,
    };

    lifetimeRef.current = lifetime;

    return () => {
      lifetimeRef.current = null;
      window.clearTimeout(lifetime.reconnectTimer);
      window.clearTimeout(lifetime.accessRetryTimer);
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

  const refreshDocuments = useCallback((lifetime) => {
    if (lifetime.accessRevalidationPending) {
      lifetime.documentsNeedRefresh = true;
    } else {
      documentSubscriber.current?.scheduleRefresh();
    }
  }, []);

  // Replays what arrived during an access check once access is confirmed.
  const replayHeldRefreshes = useCallback((lifetime) => {
    if (lifetime.evaluationLibraryNeedsRevalidation) {
      lifetime.evaluationLibraryNeedsRevalidation = false;
      callbacks.current?.onEvaluationLibraryRevalidation?.();
    }

    if (lifetime.documentsNeedRefresh) {
      lifetime.documentsNeedRefresh = false;
      refreshDocuments(lifetime);
    }
  }, [refreshDocuments]);

  const revalidateAccess = useCallback(function checkAccess() {
    const lifetime = lifetimeRef.current;
    const current = callbacks.current;

    if (!lifetime || !current?.onWorkspaceAccessRevalidation || current.isWorkspaceDeletionInProgress) return;
    lifetime.accessCheckNeeded = true;

    if (lifetime.accessRevalidationPending || lifetime.accessRetryTimer !== null) return;
    cancelCapacityRefresh(lifetime);
    lifetime.lastCapacityRefreshAt = Date.now();
    lifetime.accessRevalidationPending = true;
    lifetime.accessCheckNeeded = false;

    async function run() {
      let confirmed = false;

      try {
        await current.onWorkspaceAccessRevalidation();
        confirmed = true;

        if (lifetime.socketOpen) lifetime.accessRetryAttempts = 0;
      } catch {
        lifetime.accessCheckNeeded = true;
      }

      if (lifetimeRef.current !== lifetime) return;
      lifetime.accessRevalidationPending = false;

      // A failed check keeps them held for the retry.
      if (confirmed) replayHeldRefreshes(lifetime);

      const delay = retryDelay(ACCESS_REVALIDATION_RETRY_MS, lifetime.accessRetryAttempts++);

      lifetime.accessRetryTimer = window.setTimeout(() => {
        lifetime.accessRetryTimer = null;

        if (lifetime.accessCheckNeeded || !lifetime.socketOpen) checkAccess();
      }, delay);
    }

    void run();
  }, [replayHeldRefreshes]);

  // Poll slowly until the socket can deliver updates again, including when WebSocket is unavailable.
  useEffect(() => {
    if (!scope.canUseWorkspace || socketOpen) return;
    const lifetime = lifetimeRef.current;

    const timer = window.setInterval(() => {
      if (lifetimeRef.current === lifetime) refreshDocuments(lifetime);
    }, DOCUMENT_POLL_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [scope, socketOpen, refreshDocuments]);

  useEffect(() => {
    if (!scope.canUseWorkspace || waitingToReconnect || typeof WebSocket === "undefined") return;
    const lifetime = lifetimeRef.current;
    const socket = new WebSocket(createWorkspaceLiveUpdateUrl(scope.apiBase, scope.workspaceId));
    let active = true;
    let opened = false;
    const isCurrent = () => active && lifetimeRef.current === lifetime;

    socket.onopen = () => {
      if (!isCurrent()) return;
      opened = true;
      lifetime.socketOpen = true;
      lifetime.reconnectAttempts = 0;
      lifetime.accessRetryAttempts = 0;
      lifetime.accessCheckNeeded = false;
      setConnection({ scope, status: "open" });
      void callbacks.current.onModelConfigurationInvalidation?.();

      if (lifetime.revalidateAfterReconnect) {
        lifetime.revalidateAfterReconnect = false;
        refreshDocuments(lifetime);
      }

      // The server accepted the socket, which confirms access unless a check is still running.
      if (!lifetime.accessRevalidationPending) replayHeldRefreshes(lifetime);
    };

    const scheduleReconnect = (event) => {
      if (!isCurrent()) return;
      lifetime.socketOpen = false;
      lifetime.accessCheckNeeded = true;

      if (event?.code === 1008 || (!opened && lifetime.revalidateAfterReconnect)) revalidateAccess();

      active = false;
      lifetime.revalidateAfterReconnect = true;
      setConnection({ scope, status: "waiting" });
      lifetime.reconnectTimer = window.setTimeout(() => {
        if (lifetimeRef.current !== lifetime) return;
        lifetime.reconnectTimer = null;
        setConnection({ scope, status: "reconnecting" });
      }, retryDelay(RECONNECT_DELAY_MS, lifetime.reconnectAttempts++));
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

      if (invalidationReasons.includes("workspace_access")) revalidateAccess();

      if (lifetime.accessRevalidationPending || lifetime.accessCheckNeeded) {
        if (revalidateWorkspace || revalidateJobs || jobs.length) lifetime.documentsNeedRefresh = true;

        if (revalidateWorkspace) lifetime.evaluationLibraryNeedsRevalidation = true;

        return;
      }

      if (revalidateWorkspace) callbacks.current.onEvaluationLibraryRevalidation?.();

      if (revalidateWorkspace || invalidationReasons.some((reason) => reason !== "model_configuration_changed")) {
        scheduleCapacityRefresh();
      }

      if (revalidateWorkspace || revalidateJobs) refreshDocuments(lifetime);
      documentSubscriber.current?.receive(jobs);
    };

    return () => {
      active = false;
      socket.close();
    };
  }, [scope, waitingToReconnect, revalidateAccess, scheduleCapacityRefresh, refreshDocuments, replayHeldRefreshes]);

  return {
    subscribeToDocuments,
    scheduleCapacityRefresh,
    resetCapacityRefresh,
    revalidateAccess,
    shouldUseLiveUpdates: connectionStatus === "open",
    liveUpdatesPaused: liveUpdatesPaused || (canUseWorkspace && typeof WebSocket === "undefined"),
  };
}

function retryDelay(base, attempts) {
  const delay = Math.min(MAX_RETRY_DELAY_MS, base * 2 ** attempts);
  const jitter = Math.random() * 0.25;

  return Math.round(delay < MAX_RETRY_DELAY_MS ? Math.min(MAX_RETRY_DELAY_MS, delay * (1 + jitter)) : delay * (1 - jitter));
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
