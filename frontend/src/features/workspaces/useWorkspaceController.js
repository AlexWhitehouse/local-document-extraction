import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { evaluateWorkspaceMemberAction, WORKSPACE_MEMBER_ACTIONS } from "../../../../shared/workspaceMemberPolicy.ts";
import { createWorkspaceRequestLayer } from "../../lib/appRuntime";
import { copyWithFeedback } from "../../lib/copyWithFeedback";
import { confirmDialog } from "../ui/confirm.jsx";
import { useAsyncAction } from "../ui/useAsyncAction";
import { createWorkspaceRequestAdapter } from "./workspaceRequestAdapter";
import { useWorkspaceInvitations } from "./useWorkspaceInvitations";
import {
  getWorkspaceContextDisplay,
  getWorkspaceMemberPermissions,
  getWorkspaceName,
  getWorkspacePrimaryAction,
  resolveAcceptedWorkspace,
  selectAcceptedWorkspaceContext,
} from "../../lib/workspaceSelection";

const WORKSPACE_STORAGE_KEY = "documentextraction.workspace.v1";

const NEW_WORKSPACE_NAME = "New workspace";

const JSON_HEADERS = { "Content-Type": "application/json" };

function loadStoredWorkspacePreference() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) || "null");
    const workspaceId = String(parsed?.workspaceId || "").trim();

    return workspaceId ? { workspaceId, workspaceName: String(parsed.workspaceName || "").trim() } : null;
  } catch {
    return null;
  }
}

export function useWorkspaceController({
  coreRequest,
  showActionToast,
  toast,
  hasSession,
  sessionUserId,
  sessionId = sessionUserId,
  onActivePageChange,
  onClearWorkspaceScopedData,
  beforeWorkspaceSelection,
  requestedWorkspaceId = "",
  requestedInvitationId = "",
  requestedInvitationEmail = "",
  sessionUserEmail = "",
  persistWorkspacePreference = true,
  onWorkspaceNavigation,
}) {
  const [storedWorkspacePreference] = useState(loadStoredWorkspacePreference);
  const [{ saved: workspaceName, draft: workspaceNameDraft }, setWorkspaceNames] = useState({ saved: "", draft: "" });
  const [workspaceId, setWorkspaceId] = useState("");
  const [issuedApiKey, setApiKey] = useState("");
  const [isSavingWorkspace, setIsSavingWorkspace] = useState(false);
  const [isDeletingWorkspace, setIsDeletingWorkspace] = useState(false);
  const [userWorkspaces, setUserWorkspaces] = useState([]);
  const [userWorkspaceInvitations, setUserWorkspaceInvitations] = useState([]);
  // Invite-only installations let only their admins create workspaces. Older servers don't say, so allow it.
  const [canCreateWorkspaces, setCanCreateWorkspaces] = useState(true);
  const [workspaceResolutionStatus, setWorkspaceResolutionStatus] = useState("idle");
  const [resolvedSessionId, setResolvedSessionId] = useState("");
  const [unavailableRoute, setUnavailableRoute] = useState(false);
  const routeRef = useRef(null);
  routeRef.current = {
    requestedWorkspaceId,
    requestedInvitationId,
    requestedInvitationEmail,
    sessionUserEmail,
    onWorkspaceNavigation,
    sessionId,
  };
  const [selectedWorkspaceInvitationId, setSelectedWorkspaceInvitationId] = useState("");
  const [workspaceUsers, setWorkspaceUsers] = useState([]);
  const [workspaceUserActionTarget, setWorkspaceUserActionTarget] = useState(null);
  const [isAcceptingWorkspaceInvitation, setIsAcceptingWorkspaceInvitation] = useState(false);
  const [isDecliningWorkspaceInvitation, setIsDecliningWorkspaceInvitation] = useState(false);
  const [workspaceUsersStatus, setWorkspaceUsersStatus] = useState("loading");
  const [workspaceUsersError, setWorkspaceUsersError] = useState(null);

  const isRecoveringForbiddenWorkspaceRef = useRef(false);
  const workspaceUsersRequestRef = useRef(0);
  const applyWorkspaceContextUpdateRef = useRef(null);
  const hasSessionRef = useRef(hasSession);
  const requestRef = useRef(null);
  const workspaceRequestsRef = useRef(null);
  const workspaceIdRef = useRef(workspaceId);
  const resolutionRef = useRef(null);
  resolutionRef.current = {
    status: workspaceResolutionStatus,
    sessionId: resolvedSessionId,
    invitationId: selectedWorkspaceInvitationId,
    unavailable: unavailableRoute,
  };
  // Selection changes invalidate synchronously in clearWorkspaceScopedData,
  // so a follow-up list started by that action survives the resulting render.
  const contextScope = JSON.stringify([hasSession, sessionId, requestedWorkspaceId, requestedInvitationId]);
  const contextScopeRef = useRef(contextScope);
  const contextGenerationRef = useRef(0);
  const contextRefreshRequestRef = useRef(0);
  const foregroundWorkspaceListRequestRef = useRef(null);
  const backgroundWorkspaceListRequestRef = useRef(null);
  const workspaceScopeRef = useRef(null);

  if (contextScopeRef.current !== contextScope) {
    contextScopeRef.current = contextScope;
    contextGenerationRef.current += 1;
  }

  const normalizedWorkspaceId = workspaceId.trim();

  const hasWorkspaceContext =
    workspaceResolutionStatus === "resolved" &&
    resolvedSessionId === sessionId &&
    (!requestedWorkspaceId || requestedWorkspaceId === normalizedWorkspaceId) &&
    !unavailableRoute &&
    Boolean(normalizedWorkspaceId);

  const hasApiAccess = hasSession && hasWorkspaceContext;
  const apiKey = hasSession && resolvedSessionId === sessionId ? issuedApiKey : "";

  const isWorkspaceContextLoading =
    hasSession &&
    Boolean(
      workspaceResolutionStatus === "idle" ||
      workspaceResolutionStatus === "loading" ||
      (workspaceResolutionStatus === "resolved" &&
        (resolvedSessionId !== sessionId ||
          (!unavailableRoute && requestedWorkspaceId && requestedWorkspaceId !== workspaceId))),
    );

  const hasWorkspaceResolutionError = hasSession && workspaceResolutionStatus === "error";

  const { request } = createWorkspaceRequestLayer({
    coreRequest,
    hasSession,
    workspaceId,
    onForbiddenWorkspaceAccess: recoverForbiddenWorkspaceAccess,
  });

  const workspaceRequests = createWorkspaceRequestAdapter({ request });

  hasSessionRef.current = hasSession;
  requestRef.current = request;
  workspaceRequestsRef.current = workspaceRequests;
  workspaceIdRef.current = workspaceId;

  // A scope is one visit to the selected Workspace in one session. Leaving it aborts its reads,
  // and returning starts a new scope, so A's reads from before a switch to B never apply to A again.
  const captureWorkspaceScope = useCallback(() => {
    const targetWorkspaceId = hasSessionRef.current ? workspaceIdRef.current.trim() : "";
    const targetSessionId = routeRef.current.sessionId;
    const current = workspaceScopeRef.current;

    if (current?.workspaceId === targetWorkspaceId && current.sessionId === targetSessionId) return current;
    current?.abort();

    const controller = new AbortController();

    // Mutations can't be cancelled, so their results apply whenever the same Workspace is selected again.
    const isWorkspaceCurrent = () =>
      hasSessionRef.current &&
      routeRef.current.sessionId === targetSessionId &&
      workspaceIdRef.current.trim() === targetWorkspaceId;

    const scope = {
      workspaceId: targetWorkspaceId,
      sessionId: targetSessionId,
      signal: controller.signal,
      abort: () => controller.abort(),
      isCurrent: () => workspaceScopeRef.current === scope && isWorkspaceCurrent(),
      isWorkspaceCurrent,
    };

    workspaceScopeRef.current = scope;

    return scope;
  }, []);

  const retireWorkspaceScope = useCallback(() => {
    workspaceScopeRef.current?.abort();
    workspaceScopeRef.current = null;
  }, []);

  const {
    availableWorkspaces,
    selectedWorkspaceName,
    selectedWorkspaceInvitationId: effectiveSelectedWorkspaceInvitationId,
    workspaceSelectionView,
  } = useMemo(
    () =>
      getWorkspaceContextDisplay({
        hasApiAccess,
        workspaceId,
        workspaceName,
        selectedWorkspaceInvitationId,
        userWorkspaces,
        userWorkspaceInvitations,
      }),
    [hasApiAccess, selectedWorkspaceInvitationId, workspaceId, workspaceName, userWorkspaceInvitations, userWorkspaces],
  );

  const selectedWorkspaceInvitation = workspaceSelectionView.invitation;
  const isWorkspaceInvitationSelected = workspaceSelectionView.type === "invitation";
  const selectedWorkspace = userWorkspaces.find((workspace) => String(workspace.id || "") === workspaceId);
  const selectedWorkspaceRole = String(selectedWorkspace?.role || "");
  const selectedWorkspaceHasApiKey = Boolean(selectedWorkspace?.has_api_key);
  const canRotateWorkspaceApiKey = ["owner", "admin"].includes(selectedWorkspaceRole.trim().toLowerCase());
  // Someone who can't create workspaces can't leave their only one: nothing would replace it.
  const canLeaveWorkspace = canCreateWorkspaces || userWorkspaces.length > 1;
  const workspacePrimaryAction = getWorkspacePrimaryAction(selectedWorkspaceRole, { canLeave: canLeaveWorkspace });

  const workspaceMemberRole = isWorkspaceInvitationSelected ? "" : selectedWorkspaceRole.trim().toLowerCase();
  const memberPermissions = getWorkspaceMemberPermissions(workspaceMemberRole);

  const canListWorkspaceUsers = memberPermissions.canListUsers;

  const {
    acceptedPage: invitationsPage,
    clearInvitationRows,
    clearWorkspaceInvitations,
    dismissCreatedInvitation,
    listWorkspaceInvitations,
    refreshWorkspaceInvitations,
  } = useWorkspaceInvitations({
    workspaceId: normalizedWorkspaceId,
    captureWorkspaceScope,
    canManageWorkspaceInvitations: memberPermissions.canManage,
    workspaceRequestsRef,
    request,
    showActionToast,
    toast,
  });

  const isWorkspaceNameDirty = Boolean(normalizedWorkspaceId) && workspaceNameDraft.trim() !== workspaceName.trim();
  const dismissApiKey = useCallback(() => setApiKey(""), []);

  const currentActionTarget = workspaceUserActionTarget && workspaceUsers.find((user) => user.user_id === workspaceUserActionTarget.user_id);

  function getWorkspaceUserActions(user) {
    if (!user) return [];

    const targetRole = String(user.role || "").trim().toLowerCase();
    const isSelf = String(user.user_id || "").trim() === sessionUserId;

    return WORKSPACE_MEMBER_ACTIONS.filter((action) => !("code" in evaluateWorkspaceMemberAction({
      action, actorRole: workspaceMemberRole || null, targetRole: targetRole || null, isSelf,
    })));
  }

  function clearWorkspaceScopedData({ isSwitchingAcceptedWorkspace = false, sessionEnded = false } = {}) {
    contextGenerationRef.current += 1;
    retireWorkspaceScope();
    dismissApiKey();
    onClearWorkspaceScopedData?.({ sessionEnded });
    workspaceUsersRequestRef.current += 1;
    setWorkspaceUsers([]);
    setWorkspaceUsersStatus(isSwitchingAcceptedWorkspace ? "loading" : "idle");
    setWorkspaceUsersError(null);
    clearWorkspaceInvitations();
  }

  // Applies only the keys present in the update, so an invitation selection
  // leaves the accepted Workspace context untouched.
  function applyWorkspaceContextUpdate(update) {
    if (!update) {
      return;
    }

    const has = (key) => Object.hasOwn(update, key);
    const nextWorkspaceId = has("workspaceId") ? String(update.workspaceId || "") : workspaceIdRef.current;
    const isWorkspaceChanging = nextWorkspaceId !== workspaceIdRef.current;

    if (isWorkspaceChanging) {
      const nextInvitationId = has("selectedWorkspaceInvitationId")
        ? String(update.selectedWorkspaceInvitationId || "")
        : selectedWorkspaceInvitationId;

      clearWorkspaceScopedData({
        isSwitchingAcceptedWorkspace: hasSession && Boolean(nextWorkspaceId.trim()) && !nextInvitationId.trim(),
      });
    }

    if (has("workspaceId")) {
      workspaceIdRef.current = nextWorkspaceId;
      setWorkspaceId(update.workspaceId);
    }

    if (has("workspaceName")) {
      setWorkspaceNames(({ saved, draft }) => ({
        saved: update.workspaceName,
        draft: isWorkspaceChanging || draft === saved ? update.workspaceName : draft,
      }));
    }

    if (has("selectedWorkspaceInvitationId")) setSelectedWorkspaceInvitationId(update.selectedWorkspaceInvitationId);
  }

  applyWorkspaceContextUpdateRef.current = applyWorkspaceContextUpdate;

  useEffect(() => {
    if (
      !persistWorkspacePreference ||
      (hasSession && (workspaceResolutionStatus !== "resolved" || resolvedSessionId !== sessionId || unavailableRoute))
    ) {
      return;
    }

    const storedWorkspaceId = workspaceId.trim();

    if (!storedWorkspaceId) {
      window.localStorage.removeItem(WORKSPACE_STORAGE_KEY);

      return;
    }

    window.localStorage.setItem(
      WORKSPACE_STORAGE_KEY,
      JSON.stringify({ workspaceId: storedWorkspaceId, workspaceName }),
    );
  }, [
    hasSession,
    persistWorkspacePreference,
    resolvedSessionId,
    sessionId,
    workspaceResolutionStatus,
    workspaceName,
    workspaceId,
    unavailableRoute,
  ]);

  const copyVisibleWorkspaceApiKey = () => (apiKey ? copyWithFeedback(toast, apiKey, "API key") : false);

  const [isCreatingWorkspace, runCreateWorkspace] = useAsyncAction(createWorkspace);
  const [isIssuingApiKey, runIssueApiKey] = useAsyncAction(issueWorkspaceApiKey);
  // The user action dialog shows its own pending label, so this only guards against double submits.
  const [, runApplyWorkspaceUserAction] = useAsyncAction(applyWorkspaceUserAction);

  async function createWorkspace() {
    try {
      const data = await request(
        "/workspaces",
        { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ name: NEW_WORKSPACE_NAME }) },
        true,
        false,
      );

      const createdWorkspaceId = String(data.workspace_id || "");
      const createdWorkspaceName = data.name || NEW_WORKSPACE_NAME;

      if (createdWorkspaceId !== workspaceId) {
        clearWorkspaceScopedData();
      }

      setWorkspaceId(createdWorkspaceId);
      setWorkspaceNames({ saved: createdWorkspaceName, draft: createdWorkspaceName });
      showActionToast("workspace.create", "success", { targetName: createdWorkspaceName });
      await listWorkspaces({
        storedWorkspacePreference: { workspaceId: createdWorkspaceId, workspaceName: createdWorkspaceName },
      });
    } catch (error) {
      // A stale list offered creation; hide it now that the server has refused.
      if (error.code === "workspace_creation_restricted") setCanCreateWorkspaces(false);

      showActionToast("workspace.create", "failure", { error });
    }
  }

  async function refreshApiKey() {
    if (!hasWorkspaceContext) {
      return;
    }

    const scope = captureWorkspaceScope();
    const wasRotation = selectedWorkspaceHasApiKey;
    const issueKey = () => runIssueApiKey(scope);

    if (wasRotation) {
      // Rotation is confirmed first; a failed request stays inline in the dialog.
      const confirmed = await confirmDialog({
        title: "Rotate the API key?",
        body: "Apps using the current key will stop working. This can't be undone.",
        confirmLabel: "Rotate key",
        pendingLabel: "Rotating…",
        action: issueKey,
      });

      if (!confirmed) {
        return;
      }
    } else {
      try {
        if (!(await issueKey())) return;
      } catch (error) {
        if (scope.isCurrent()) {
          showActionToast("workspace.apiKey.generate", "failure", { error });
        }

        return;
      }
    }

    if (scope.isCurrent()) {
      showActionToast(wasRotation ? "workspace.apiKey.rotate" : "workspace.apiKey.generate", "success");
    }
  }

  // A key is shown once, so it is dropped unless the visit that asked for it is still open.
  async function issueWorkspaceApiKey(scope) {
    if (!scope.isCurrent()) return false;
    const targetWorkspaceId = scope.workspaceId;

    let data;

    try {
      data = await requestRef.current(
        `/workspaces/${encodeURIComponent(targetWorkspaceId)}/api-key`,
        { method: "POST" },
        true,
        false,
      );
    } catch (error) {
      if (scope.isCurrent()) throw error;

      return false;
    }

    if (!scope.isCurrent()) return false;
    setApiKey(data.api_key || "");
    setUserWorkspaces((prev) =>
      prev.map((workspace) =>
        String(workspace.id || "") === targetWorkspaceId ? { ...workspace, has_api_key: true } : workspace,
      ),
    );

    return true;
  }

  // Resolves to the accepted Workspace that became selected, or null.
  const listWorkspaces = useCallback(
    async (options = {}) => {
      if (!hasSessionRef.current) {
        return null;
      }

      const generation = contextGenerationRef.current;
      const foreground = foregroundWorkspaceListRequestRef.current;
      const listRequestRef = options.background ? backgroundWorkspaceListRequestRef : foregroundWorkspaceListRequestRef;
      const request = { generation, pending: true };

      // A stale background read must not replace the list or selection being resolved by a foreground action.
      if (options.background && foreground?.generation === generation && foreground.pending) return null;
      listRequestRef.current = request;

      const isCurrent = () =>
        generation === contextGenerationRef.current &&
        listRequestRef.current === request &&
        (!options.background || foregroundWorkspaceListRequestRef.current === foreground) &&
        hasSessionRef.current;

      try {
        // The Workspace request can accept invitations on first sign-in for an invite-only account.
        const workspaceData = await requestRef.current("/workspaces", { method: "GET" }, true, false);

        if (!isCurrent()) return null;
        const invitationData = await requestRef.current("/invitations", { method: "GET" }, true, false);

        if (!isCurrent()) return null;
        const workspaces = Array.isArray(workspaceData?.workspaces) ? workspaceData.workspaces : [];
        const invitations = Array.isArray(invitationData?.invitations) ? invitationData.invitations : [];
        setCanCreateWorkspaces(workspaceData?.can_create_workspaces !== false);
        setUserWorkspaces(workspaces);
        setUserWorkspaceInvitations(invitations);

        const resolvedWorkspace = resolveAcceptedWorkspace({
          storedWorkspacePreference:
            options.storedWorkspacePreference ||
            (routeRef.current.requestedWorkspaceId && !options.ignoreRoute
              ? { workspaceId: routeRef.current.requestedWorkspaceId }
              : null) ||
            (workspaceIdRef.current.trim() ? { workspaceId: workspaceIdRef.current } : storedWorkspacePreference),
          userWorkspaces: workspaces,
        });

        const target = routeRef.current;

        const invitation =
          target.requestedInvitationId && invitations.find((item) => item.id === target.requestedInvitationId);

        const followsRoute = !options.ignoreRoute && !options.storedWorkspacePreference;

        // Someone who can't create workspaces has their invitations accepted at first sign-in, so an
        // invite link for their own address that is no longer pending opens the workspace it joined.
        const invitationAcceptedOnSignIn =
          followsRoute &&
          Boolean(target.requestedInvitationId) &&
          !invitation &&
          workspaceData?.can_create_workspaces === false &&
          workspaces.length > 0 &&
          (!target.requestedInvitationEmail ||
            target.requestedInvitationEmail.toLowerCase() === target.sessionUserEmail.toLowerCase());

        const unavailable =
          followsRoute &&
          !invitationAcceptedOnSignIn &&
          Boolean(
            (target.requestedWorkspaceId && !workspaces.some((item) => item.id === target.requestedWorkspaceId)) ||
            (target.requestedInvitationId && !invitation),
          );

        setUnavailableRoute(unavailable);
        setResolvedSessionId(target.sessionId);

        if (unavailable) {
          applyWorkspaceContextUpdateRef.current({
            workspaceId: "",
            workspaceName: "",
            selectedWorkspaceInvitationId: "",
          });
          setWorkspaceResolutionStatus("resolved");

          return null;
        }

        if (resolvedWorkspace) {
          applyWorkspaceContextUpdateRef.current(selectAcceptedWorkspaceContext(resolvedWorkspace));
        }

        if (invitation && !options.ignoreRoute)
          applyWorkspaceContextUpdateRef.current({ selectedWorkspaceInvitationId: invitation.id });
        setWorkspaceResolutionStatus(resolvedWorkspace ? "resolved" : "error");

        if (options.ignoreRoute || options.storedWorkspacePreference)
          target.onWorkspaceNavigation?.(resolvedWorkspace?.id || "", { force: true });
        else if (invitationAcceptedOnSignIn)
          target.onWorkspaceNavigation?.(resolvedWorkspace?.id || "", { force: true, replace: true });

        return resolvedWorkspace;
      } catch (error) {
        if (!isCurrent()) return null;

        if (!options.background) setWorkspaceResolutionStatus("error");
        throw error;
      } finally {
        request.pending = false;
      }
    },
    [storedWorkspacePreference],
  );

  function retryWorkspaceResolution() {
    setWorkspaceResolutionStatus("loading");
    void listWorkspaces().catch(() => {});
  }

  async function refreshSelectedWorkspaceContext() {
    const scope = captureWorkspaceScope();
    const targetWorkspaceId = scope.workspaceId;

    if (!targetWorkspaceId) {
      return null;
    }

    const requestId = ++contextRefreshRequestRef.current;
    const isCurrent = () => requestId === contextRefreshRequestRef.current && scope.isCurrent();

    try {
      const data = await requestRef.current(
        `/workspaces/${encodeURIComponent(targetWorkspaceId)}/context`,
        { method: "GET", signal: scope.signal },
        true,
        false,
      );

      if (!isCurrent()) return null;
      const refreshedWorkspace = data?.workspace;

      if (String(refreshedWorkspace?.id || "") !== targetWorkspaceId) {
        return null;
      }

      setUserWorkspaces((prev) =>
        prev.some((workspace) => String(workspace.id || "") === targetWorkspaceId)
          ? prev.map((workspace) => (String(workspace.id || "") === targetWorkspaceId ? refreshedWorkspace : workspace))
          : [...prev, refreshedWorkspace],
      );
      applyWorkspaceContextUpdateRef.current({ workspaceName: getWorkspaceName(refreshedWorkspace) });
      setWorkspaceResolutionStatus("resolved");

      return refreshedWorkspace;
    } catch (error) {
      if (!isCurrent()) return null;

      if (error.status === 403 || error.status === 404) {
        return listWorkspaces();
      }

      throw error;
    }
  }

  async function recoverForbiddenWorkspaceAccess({ background = false } = {}) {
    if (background) return listWorkspaces({ background: true });

    if (isRecoveringForbiddenWorkspaceRef.current) {
      return;
    }

    isRecoveringForbiddenWorkspaceRef.current = true;

    try {
      const nextWorkspace = await listWorkspaces();

      if (nextWorkspace?.id) {
        showActionToast("workspace.access.changed", "success", {
          targetName: nextWorkspace.name || nextWorkspace.id,
        });
      }
    } catch {
      // Live reconnects retry in the background. Foreground failures use the resolution error state.
    } finally {
      isRecoveringForbiddenWorkspaceRef.current = false;
    }
  }

  // Lists the selected Workspace's users. Only the latest read in the current scope applies.
  const listWorkspaceUsers = useCallback(
    async () => {
      const scope = captureWorkspaceScope();
      const requestId = ++workspaceUsersRequestRef.current;
      const isCurrent = () => workspaceUsersRequestRef.current === requestId && scope.isCurrent();

      if (!scope.workspaceId || !canListWorkspaceUsers) {
        setWorkspaceUsers([]);
        setWorkspaceUsersStatus("idle");
        setWorkspaceUsersError(null);

        return;
      }

      setWorkspaceUsersStatus("loading");
      setWorkspaceUsersError(null);

      try {
        const users = await workspaceRequestsRef.current.listWorkspaceUsers(scope.workspaceId, { signal: scope.signal });

        if (!isCurrent()) return;

        setWorkspaceUsers(users);
        setWorkspaceUsersStatus("ready");
      } catch (error) {
        if (!isCurrent()) return;

        setWorkspaceUsers([]);
        setWorkspaceUsersError(error);
        setWorkspaceUsersStatus("error");
      }
    },
    [canListWorkspaceUsers, captureWorkspaceScope],
  );

  // Resolves to true when the member action succeeded, so the modal knows whether to close.
  // With `inline`, failures throw so the caller's confirmation dialog can show them instead.
  async function applyWorkspaceUserAction(targetUser, action, { inline = false } = {}) {
    const targetUserId = String(targetUser.user_id || "").trim();

    if (!normalizedWorkspaceId || !targetUserId) {
      if (inline) {
        throw new Error("This user can't be changed right now.");
      }

      return false;
    }

    const targetWorkspaceUser = workspaceUsers.find((user) => String(user.user_id || "").trim() === targetUserId);

    const targetDisplay =
      String(targetWorkspaceUser?.name || "").trim() || String(targetWorkspaceUser?.email || "").trim() || targetUserId;

    const actionToast = WORKSPACE_MEMBER_ACTION_TOASTS[action] || "workspaceMember.remove";
    const scope = captureWorkspaceScope();

    try {
      await workspaceRequests.applyWorkspaceMemberAction({
        workspaceId: normalizedWorkspaceId,
        targetUserId,
        action,
      });
      showActionToast(actionToast, "success", { targetName: targetDisplay });
      // Lists refresh after the success toast. A failed refresh must not report the action as failed.
      const refreshes = [listWorkspaces()];

      if (scope.isWorkspaceCurrent()) refreshes.push(listWorkspaceUsers());
      void Promise.allSettled(refreshes);

      return true;
    } catch (error) {
      if (inline) {
        throw error;
      }

      showActionToast(actionToast, "failure", { targetName: targetDisplay, error });

      return false;
    }
  }

  function isActionablePendingInvitation(invitation) {
    return Boolean(invitation?.id.trim()) && invitation.status.toLowerCase() === "pending";
  }

  async function acceptSelectedWorkspaceInvitation() {
    const invitation = selectedWorkspaceInvitation;

    if (!isActionablePendingInvitation(invitation)) {
      return;
    }

    setIsAcceptingWorkspaceInvitation(true);

    try {
      const data = await request(
        `/invitations/${encodeURIComponent(invitation.id.trim())}/accept`,
        { method: "POST" },
        true,
        false,
      );

      await listWorkspaces();
      const acceptedWorkspaceId = String(data?.workspace_id || "").trim();

      if (acceptedWorkspaceId) {
        applyWorkspaceContextUpdate(
          selectAcceptedWorkspaceContext({ id: acceptedWorkspaceId, name: invitation.workspaceName }),
        );
        onWorkspaceNavigation?.(acceptedWorkspaceId, { force: true });
      }

      showActionToast("workspaceInvitation.accept", "success");
    } catch (error) {
      showActionToast("workspaceInvitation.accept", "failure", { error });
    } finally {
      setIsAcceptingWorkspaceInvitation(false);
    }
  }

  async function declineSelectedWorkspaceInvitation() {
    const invitation = selectedWorkspaceInvitation;

    if (!isActionablePendingInvitation(invitation)) {
      return;
    }

    setIsDecliningWorkspaceInvitation(true);

    try {
      await request(
        `/invitations/${encodeURIComponent(invitation.id.trim())}/decline`,
        { method: "POST" },
        true,
        false,
      );
      applyWorkspaceContextUpdate({ selectedWorkspaceInvitationId: "" });
      await listWorkspaces({ ignoreRoute: true });
      showActionToast("workspaceInvitation.decline", "success");
    } catch (error) {
      showActionToast("workspaceInvitation.decline", "failure", { error });
    } finally {
      setIsDecliningWorkspaceInvitation(false);
    }
  }

  async function saveWorkspaceChanges() {
    if (!normalizedWorkspaceId || isSavingWorkspace || !isWorkspaceNameDirty) {
      return;
    }

    const nextName = workspaceNameDraft.trim();
    const scope = captureWorkspaceScope();
    setIsSavingWorkspace(true);

    try {
      await request(`/workspaces/${encodeURIComponent(normalizedWorkspaceId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ name: nextName }),
      });
      const refreshedWorkspace = await listWorkspaces();

      if (refreshedWorkspace && scope.isCurrent()) {
        setWorkspaceNames((current) =>
          current.draft === workspaceNameDraft && current.saved === nextName ? { ...current, draft: nextName } : current,
        );
      }

      showActionToast("workspace.rename", "success", { targetName: nextName });
    } catch (error) {
      showActionToast("workspace.rename", "failure", { error });
    } finally {
      setIsSavingWorkspace(false);
    }
  }

  async function deleteWorkspace() {
    if (!normalizedWorkspaceId || isDeletingWorkspace) {
      return;
    }

    const savedName = selectedWorkspaceName.trim();

    const deleted = await confirmDialog({
      title: savedName ? `Delete "${savedName}"?` : "Delete this workspace?",
      body: "Members lose access to it. This can't be undone.",
      confirmLabel: "Delete workspace",
      pendingLabel: "Deleting…",
      action: () => workspaceRequests.deleteWorkspace(workspaceId),
    });

    if (!deleted) {
      return;
    }

    setIsDeletingWorkspace(true);

    try {
      clearWorkspaceScopedData();
      setWorkspaceId("");
      setWorkspaceNames({ saved: "", draft: "" });
      await listWorkspaces({ ignoreRoute: true });
      showActionToast("workspace.delete", "success");
    } catch (error) {
      showActionToast("workspace.delete", "failure", { error });
    } finally {
      setIsDeletingWorkspace(false);
    }
  }

  async function leaveWorkspace() {
    if (!normalizedWorkspaceId || isDeletingWorkspace || !canLeaveWorkspace) {
      return;
    }

    let leaveResult = null;

    const left = await confirmDialog({
      title: "Leave this workspace?",
      body: "You'll lose access unless someone invites you again.",
      confirmLabel: "Leave workspace",
      pendingLabel: "Leaving…",
      action: async () => {
        try {
          leaveResult = await workspaceRequests.leaveWorkspace(normalizedWorkspaceId);
        } catch (error) {
          // The dialog explains a refused last workspace; a fresh list then locks Leave.
          if (error.code === "last_workspace") void listWorkspaces().catch(() => {});

          throw error;
        }
      },
    });

    if (!left) {
      return;
    }

    setIsDeletingWorkspace(true);

    try {
      await listWorkspaces({ ignoreRoute: true });
      showActionToast("workspace.leave", "success", {
        replacementPersonalWorkspaceCreated: Boolean(leaveResult?.replacement_workspace),
      });
    } catch (error) {
      showActionToast("workspace.leave", "failure", { error });
    } finally {
      setIsDeletingWorkspace(false);
    }
  }

  // Selection stays synchronous unless a discard check has to ask first.
  function whenSelectionAllowed(apply) {
    const verdict = beforeWorkspaceSelection ? beforeWorkspaceSelection() : true;

    if (verdict === true) {
      apply();

      return undefined;
    }

    if (verdict === false) return undefined;

    return Promise.resolve(verdict).then((allowed) => {
      if (allowed) apply();
    });
  }

  function selectInvitedWorkspace(workspace) {
    if (onWorkspaceNavigation) {
      onWorkspaceNavigation("", { invitationId: workspace.invitation_id });

      return;
    }

    return whenSelectionAllowed(() => {
      applyWorkspaceContextUpdate({ selectedWorkspaceInvitationId: String(workspace.invitation_id || "") });
      onActivePageChange("workspace");
    });
  }

  function selectAcceptedWorkspace(workspace) {
    if (onWorkspaceNavigation) {
      onWorkspaceNavigation(workspace.id);

      return;
    }

    if (workspace.id === workspaceIdRef.current) {
      applyWorkspaceContextUpdate(selectAcceptedWorkspaceContext(workspace));

      return;
    }

    return whenSelectionAllowed(() => applyWorkspaceContextUpdate(selectAcceptedWorkspaceContext(workspace)));
  }

  function clearSessionWorkspaceData() {
    workspaceIdRef.current = "";
    setWorkspaceId("");
    setWorkspaceNames({ saved: "", draft: "" });
    clearWorkspaceScopedData({ sessionEnded: true });
    setUserWorkspaces([]);
    setUserWorkspaceInvitations([]);
    setCanCreateWorkspaces(true);
    setSelectedWorkspaceInvitationId("");
    setWorkspaceResolutionStatus("idle");
    setUnavailableRoute(false);
    setResolvedSessionId("");
    setWorkspaceUsersStatus("idle");
    window.localStorage.removeItem(WORKSPACE_STORAGE_KEY);
  }

  useEffect(() => {
    dismissApiKey();
  }, [dismissApiKey, hasSession, sessionId]);

  useLayoutEffect(() => () => {
    contextGenerationRef.current += 1;
    retireWorkspaceScope();
  }, [retireWorkspaceScope]);

  useEffect(() => {
    if (!hasSession) {
      setWorkspaceResolutionStatus("idle");

      return;
    }

    const resolved = resolutionRef.current;

    // Canonicalizing / to the selected Workspace must not clear loaded state,
    // restart sockets, or discard edits that began during startup.
    if (
      workspaceIdRef.current &&
      (!requestedWorkspaceId || requestedWorkspaceId === workspaceIdRef.current) &&
      resolved.status === "resolved" &&
      resolved.sessionId === sessionId &&
      !resolved.unavailable &&
      !resolved.invitationId &&
      !requestedInvitationId
    )
      return;

    setWorkspaceResolutionStatus("loading");
    void listWorkspaces().catch(() => {});
  }, [hasSession, sessionId, listWorkspaces, requestedWorkspaceId, requestedInvitationId]);

  // A new session starts a new scope, so its lists load again even for the same Workspace.
  useEffect(() => {
    const targetWorkspaceId = workspaceId.trim();

    if (!hasSession || !targetWorkspaceId) {
      setWorkspaceUsers([]);
      setWorkspaceUsersStatus("idle");
      clearInvitationRows();

      return;
    }

    void listWorkspaceUsers();
    void listWorkspaceInvitations();
  }, [clearInvitationRows, hasSession, listWorkspaceInvitations, listWorkspaceUsers, sessionId, workspaceId]);

  return {
    context: {
      workspaceId,
      workspaceName,
      hasApiAccess,
      hasWorkspaceApiAccess: workspaceSelectionView.hasWorkspaceApiAccess,
      isDeletingWorkspace,
      isWorkspaceContextLoading,
      hasWorkspaceResolutionError,
      unavailableRoute,
      isWorkspaceInvitationSelected,
      selectedWorkspaceInvitation,
      availableWorkspaces,
      selectedWorkspaceRole,
    },
    sidebar: {
      workspaces: availableWorkspaces,
      selectedWorkspaceId: workspaceId,
      selectedWorkspaceInvitationId: effectiveSelectedWorkspaceInvitationId,
      isLoading: isWorkspaceContextLoading,
      hasResolutionError: hasWorkspaceResolutionError,
      onSelectAcceptedWorkspace: selectAcceptedWorkspace,
      onSelectInvitedWorkspace: selectInvitedWorkspace,
      onRetryResolution: retryWorkspaceResolution,
    },
    toolbar: {
      // Empty while the Workspace is loading or unresolved, so headers can omit it.
      workspaceName: isWorkspaceContextLoading || hasWorkspaceResolutionError ? "" : workspaceSelectionView.workspaceName,
      workspaceId,
      workspacePrimaryAction,
      isDeletingWorkspace,
      canCreateWorkspace: canCreateWorkspaces,
      isCreatingWorkspace,
      onCreateWorkspace: runCreateWorkspace,
      onWorkspacePrimaryAction: workspacePrimaryAction.type === "leave" ? leaveWorkspace : deleteWorkspace,
    },
    acceptedPage: {
      workspaceName: workspaceNameDraft,
      onWorkspaceNameChange: (draft) => setWorkspaceNames((current) => ({ ...current, draft })),
      isSavingWorkspace,
      isWorkspaceNameDirty,
      onSaveWorkspaceChanges: saveWorkspaceChanges,
      apiKey,
      workspaceApiKeyHint: selectedWorkspaceHasApiKey ? "Keys are shown once. Rotate to get a new one." : "",
      onCopyVisibleWorkspaceApiKey: copyVisibleWorkspaceApiKey,
      isIssuingApiKey,
      canRotateWorkspaceApiKey,
      workspaceApiKeyActionLabel: selectedWorkspaceHasApiKey ? "Rotate API key" : "Generate API key",
      workspaceApiKeyPendingLabel: selectedWorkspaceHasApiKey ? "Rotating…" : "Generating…",
      onRefreshApiKey: refreshApiKey,
      hasApiAccess,
      workspaceUsersStatus,
      workspaceUsersError,
      onRetryWorkspaceUsers: listWorkspaceUsers,
      workspaceUsers,
      canShowWorkspaceUserAction: (user) => getWorkspaceUserActions(user).length > 0,
      onSelectWorkspaceUserActionTarget: setWorkspaceUserActionTarget,
      ...invitationsPage,
    },
    invitationPage: {
      invitation: selectedWorkspaceInvitation,
      isAcceptingWorkspaceInvitation,
      isDecliningWorkspaceInvitation,
      onAcceptInvitation: acceptSelectedWorkspaceInvitation,
      onDeclineInvitation: declineSelectedWorkspaceInvitation,
    },
    userActionModal: {
      target: currentActionTarget ?? workspaceUserActionTarget,
      options: getWorkspaceUserActions(currentActionTarget),
      onClose: () => setWorkspaceUserActionTarget(null),
      onApplyAction: (action, options) => runApplyWorkspaceUserAction(workspaceUserActionTarget, action, options),
    },
    actions: {
      clearSessionWorkspaceData,
      recoverForbiddenWorkspaceAccess,
      refreshSelectedWorkspaceContext,
      dismissApiKey,
      dismissCreatedInvitation,
      refreshWorkspaceInvitations,
    },
  };
}

const WORKSPACE_MEMBER_ACTION_TOASTS = {
  make_admin: "workspaceMember.makeAdmin",
  make_member: "workspaceMember.makeMember",
  make_owner: "workspaceMember.transferOwnership",
};
