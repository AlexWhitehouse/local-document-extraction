import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { evaluateWorkspaceMemberAction, WORKSPACE_MEMBER_ACTIONS } from "../../../../shared/workspaceMemberPolicy.ts";
import { createWorkspaceRequestLayer } from "../../lib/appRuntime";
import { copyWithFeedback } from "../../lib/copyWithFeedback";
import { confirmDialog } from "../ui/confirm.jsx";
import { useAsyncAction } from "../ui/useAsyncAction";
import { createWorkspaceRequestAdapter, readResendRetryAfter } from "./workspaceRequestAdapter";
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
  const [workspaceInvitations, setWorkspaceInvitations] = useState([]);
  const [workspaceUserActionTarget, setWorkspaceUserActionTarget] = useState(null);
  const [isAcceptingWorkspaceInvitation, setIsAcceptingWorkspaceInvitation] = useState(false);
  const [isDecliningWorkspaceInvitation, setIsDecliningWorkspaceInvitation] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [isInvitingUser, setIsInvitingUser] = useState(false);
  // The invitation just created, so its link stays on screen to share: { email, inviteUrl, delivery }.
  const [createdInvitation, setCreatedInvitation] = useState(null);
  const [resendingInvitationId, setResendingInvitationId] = useState("");
  const [workspaceUsersStatus, setWorkspaceUsersStatus] = useState("loading");
  const [workspaceUsersError, setWorkspaceUsersError] = useState(null);
  const [workspaceInvitationsStatus, setWorkspaceInvitationsStatus] = useState("loading");
  const [workspaceInvitationsError, setWorkspaceInvitationsError] = useState(null);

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
  const workspaceListRequestRef = useRef(0);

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
  const canManageWorkspaceInvitations = memberPermissions.canManage;

  const isWorkspaceNameDirty = Boolean(normalizedWorkspaceId) && workspaceNameDraft.trim() !== workspaceName.trim();
  const dismissApiKey = useCallback(() => setApiKey(""), []);

  function isCurrentWorkspaceScope(targetWorkspaceId, generation) {
    return (
      generation === contextGenerationRef.current && hasSessionRef.current && targetWorkspaceId === workspaceIdRef.current
    );
  }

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
    dismissApiKey();
    onClearWorkspaceScopedData?.({ sessionEnded });
    workspaceUsersRequestRef.current += 1;
    setWorkspaceUsers([]);
    setWorkspaceUsersStatus(isSwitchingAcceptedWorkspace ? "loading" : "idle");
    setWorkspaceUsersError(null);
    setWorkspaceInvitationsStatus("idle");
    setWorkspaceInvitationsError(null);
    setWorkspaceInvitations([]);
    setCreatedInvitation(null);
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

    const generation = contextGenerationRef.current;
    const wasRotation = selectedWorkspaceHasApiKey;
    const issueKey = () => runIssueApiKey(normalizedWorkspaceId, generation);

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
        if (isCurrentWorkspaceScope(normalizedWorkspaceId, generation)) {
          showActionToast("workspace.apiKey.generate", "failure", { error });
        }

        return;
      }
    }

    if (isCurrentWorkspaceScope(normalizedWorkspaceId, generation)) {
      showActionToast(wasRotation ? "workspace.apiKey.rotate" : "workspace.apiKey.generate", "success");
    }
  }

  async function issueWorkspaceApiKey(targetWorkspaceId, generation) {
    if (!isCurrentWorkspaceScope(targetWorkspaceId, generation)) return false;

    let data;

    try {
      data = await requestRef.current(
        `/workspaces/${encodeURIComponent(targetWorkspaceId)}/api-key`,
        { method: "POST" },
        true,
        false,
      );
    } catch (error) {
      if (isCurrentWorkspaceScope(targetWorkspaceId, generation)) throw error;

      return false;
    }

    if (!isCurrentWorkspaceScope(targetWorkspaceId, generation)) return false;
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
      const requestId = ++workspaceListRequestRef.current;

      const isCurrent = () =>
        generation === contextGenerationRef.current &&
        requestId === workspaceListRequestRef.current &&
        hasSessionRef.current;

      try {
        const [workspaceData, invitationData] = await Promise.all([
          requestRef.current("/workspaces", { method: "GET" }, true, false),
          requestRef.current("/invitations", { method: "GET" }, true, false),
        ]);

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
        setWorkspaceResolutionStatus("error");
        throw error;
      }
    },
    [storedWorkspacePreference],
  );

  function retryWorkspaceResolution() {
    setWorkspaceResolutionStatus("loading");
    void listWorkspaces().catch(() => {});
  }

  async function refreshSelectedWorkspaceContext() {
    const targetWorkspaceId = workspaceIdRef.current.trim();

    if (!hasSessionRef.current || !targetWorkspaceId) {
      return null;
    }

    const generation = contextGenerationRef.current;
    const requestId = ++contextRefreshRequestRef.current;

    const isCurrent = () =>
      requestId === contextRefreshRequestRef.current &&
      isCurrentWorkspaceScope(targetWorkspaceId, generation);

    try {
      const data = await requestRef.current(
        `/workspaces/${encodeURIComponent(targetWorkspaceId)}/context`,
        { method: "GET" },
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

  async function recoverForbiddenWorkspaceAccess() {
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
      // listWorkspaces already records the retryable resolution failure.
    } finally {
      isRecoveringForbiddenWorkspaceRef.current = false;
    }
  }

  const listWorkspaceUsers = useCallback(
    async (targetWorkspaceId) => {
      const requestId = ++workspaceUsersRequestRef.current;

      if (!hasSessionRef.current || !targetWorkspaceId || !canListWorkspaceUsers) {
        setWorkspaceUsers([]);
        setWorkspaceUsersStatus("idle");
        setWorkspaceUsersError(null);

        return;
      }

      setWorkspaceUsersStatus("loading");
      setWorkspaceUsersError(null);

      try {
        const users = await workspaceRequestsRef.current.listWorkspaceUsers(targetWorkspaceId);

        if (workspaceUsersRequestRef.current !== requestId) return;

        setWorkspaceUsers(users);
        setWorkspaceUsersStatus("ready");
      } catch (error) {
        if (workspaceUsersRequestRef.current !== requestId) return;

        setWorkspaceUsers([]);
        setWorkspaceUsersError(error);
        setWorkspaceUsersStatus("error");
      }
    },
    [canListWorkspaceUsers],
  );

  const listWorkspaceInvitations = useCallback(
    async (targetWorkspaceId) => {
      if (!hasSessionRef.current || !targetWorkspaceId || !canManageWorkspaceInvitations) {
        setWorkspaceInvitations([]);
        setWorkspaceInvitationsStatus("idle");
        setWorkspaceInvitationsError(null);

        return;
      }

      setWorkspaceInvitationsStatus("loading");
      setWorkspaceInvitationsError(null);

      try {
        setWorkspaceInvitations(await workspaceRequestsRef.current.listWorkspaceInvitations(targetWorkspaceId));
        setWorkspaceInvitationsStatus("ready");
      } catch (error) {
        setWorkspaceInvitations([]);
        setWorkspaceInvitationsError(error);
        setWorkspaceInvitationsStatus("error");
      }
    },
    [canManageWorkspaceInvitations],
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

    try {
      await workspaceRequests.applyWorkspaceMemberAction({
        workspaceId: normalizedWorkspaceId,
        targetUserId,
        action,
      });
      showActionToast(actionToast, "success", { targetName: targetDisplay });
      // Lists refresh after the success toast. A failed refresh must not report the action as failed.
      void Promise.allSettled([listWorkspaces(), listWorkspaceUsers(normalizedWorkspaceId)]);

      return true;
    } catch (error) {
      if (inline) {
        throw error;
      }

      showActionToast(actionToast, "failure", { targetName: targetDisplay, error });

      return false;
    }
  }

  async function inviteUser() {
    if (!normalizedWorkspaceId) {
      return;
    }

    // The form validates the email before calling this, so only server failures reach the catch.
    const email = inviteEmail.trim();

    if (!email) return;

    setIsInvitingUser(true);

    try {
      const { invitation, delivery } = await workspaceRequests.createWorkspaceInvitation({
        workspaceId: normalizedWorkspaceId,
        email,
        role: inviteRole,
      });

      const invitedEmail = String(invitation.email || email);
      const inviteUrl = String(invitation.invite_url || "");

      notifyInvitationDelivery("workspaceInvitation.create", delivery, invitedEmail);
      setCreatedInvitation(inviteUrl ? { email: invitedEmail, inviteUrl, delivery } : null);
      setInviteEmail("");
      void listWorkspaceInvitations(normalizedWorkspaceId);
    } catch (error) {
      showActionToast("workspaceInvitation.create", "failure", { targetEmail: email, error });
    } finally {
      setIsInvitingUser(false);
    }
  }

  // A failed or skipped email is a warning: the invitation exists, but the inviter has to share its link.
  function notifyInvitationDelivery(action, delivery, email) {
    const outcome = delivery === "failed" || delivery === "rate_limited" ? "warning" : "success";

    showActionToast(action, outcome, { targetEmail: email, delivery });
  }

  const copyInvitationLink = (inviteUrl) => copyWithFeedback(toast, inviteUrl, "Invite link");

  function updateWorkspaceInvitation(invitationId, changes) {
    setWorkspaceInvitations((previous) =>
      previous.map((invitation) => (invitation.id === invitationId ? { ...invitation, ...changes } : invitation)),
    );
  }

  async function resendWorkspaceInvitation(invitation) {
    const invitationId = String(invitation.id || "").trim();

    if (!normalizedWorkspaceId || !invitationId || resendingInvitationId) {
      return;
    }

    const email = String(invitation.email || "").trim();
    const targetWorkspaceId = normalizedWorkspaceId;
    const isCurrent = () => workspaceIdRef.current.trim() === targetWorkspaceId;

    setResendingInvitationId(invitationId);

    try {
      const { invitation: refreshed, delivery } = await workspaceRequests.resendWorkspaceInvitation({
        workspaceId: targetWorkspaceId,
        invitationId,
      });

      // The row updates in place with the renewed expiry and resend allowance.
      if (isCurrent()) updateWorkspaceInvitation(invitationId, refreshed);
      notifyInvitationDelivery("workspaceInvitation.resend", delivery, email);
    } catch (error) {
      if (error.code !== "invitation_email_rate_limited") {
        showActionToast("workspaceInvitation.resend", "failure", { targetEmail: email, error });

        // The invitation was cancelled, accepted or replaced elsewhere; show the current list.
        if (isCurrent() && (error.status === 404 || error.status === 409)) void listWorkspaceInvitations(targetWorkspaceId);

        return;
      }

      const retryAfterSeconds = readResendRetryAfter(error);

      // The row explains the wait until it passes, so the refusal isn't repeated on the next click.
      if (isCurrent() && retryAfterSeconds === null) {
        updateWorkspaceInvitation(invitationId, { email_resends_remaining: 0, email_resend_available_at: null });
      } else if (isCurrent() && retryAfterSeconds !== undefined) {
        updateWorkspaceInvitation(invitationId, {
          email_resend_available_at: new Date(Date.now() + retryAfterSeconds * 1000).toISOString(),
        });
      }

      // A known wait is the whole reason; without one, the mapped error explains the refusal.
      const failure = { targetEmail: email, retryAfterSeconds };

      if (retryAfterSeconds === undefined) failure.error = error;

      showActionToast("workspaceInvitation.resend", "failure", failure);
    } finally {
      setResendingInvitationId("");
    }
  }

  async function cancelWorkspaceInvitation(invitation) {
    const invitationId = String(invitation.id || "").trim();

    if (!normalizedWorkspaceId || !invitationId) {
      return;
    }

    const invitationEmail = String(invitation.email || "this invitation").trim();

    const cancelled = await confirmDialog({
      title: `Cancel the invitation for ${invitationEmail}?`,
      body: "They won't be able to accept it. This can't be undone.",
      confirmLabel: "Cancel invitation",
      cancelLabel: "Keep invitation",
      pendingLabel: "Cancelling…",
      action: () =>
        request(
          `/workspaces/${encodeURIComponent(normalizedWorkspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
          { method: "DELETE" },
          true,
          false,
        ),
    });

    if (!cancelled) {
      return;
    }

    await listWorkspaceInvitations(normalizedWorkspaceId);
    // A cancelled invitation's link no longer works, so it stops being offered for sharing.
    setCreatedInvitation((current) => (current?.email === invitation.email ? null : current));
    showActionToast("workspaceInvitation.cancel", "success", { targetEmail: invitationEmail });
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
    const generation = contextGenerationRef.current;
    setIsSavingWorkspace(true);

    try {
      await request(`/workspaces/${encodeURIComponent(normalizedWorkspaceId)}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ name: nextName }),
      });
      const refreshedWorkspace = await listWorkspaces();

      if (refreshedWorkspace && isCurrentWorkspaceScope(normalizedWorkspaceId, generation)) {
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

  const dismissCreatedInvitation = useCallback(() => setCreatedInvitation(null), []);

  useEffect(() => {
    dismissApiKey();
  }, [dismissApiKey, hasSession, sessionId]);

  useLayoutEffect(() => () => {
    contextGenerationRef.current += 1;
  }, []);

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

  useEffect(() => {
    const targetWorkspaceId = workspaceId.trim();

    if (!hasSession || !targetWorkspaceId) {
      setWorkspaceUsers([]);
      setWorkspaceUsersStatus("idle");
      setWorkspaceInvitations([]);

      return;
    }

    void listWorkspaceUsers(targetWorkspaceId);
    void listWorkspaceInvitations(targetWorkspaceId);
  }, [hasSession, listWorkspaceInvitations, listWorkspaceUsers, workspaceId]);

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
      inviteEmail,
      onInviteEmailChange: setInviteEmail,
      isInvitingUser,
      inviteRole,
      onInviteRoleChange: setInviteRole,
      hasApiAccess,
      onInviteUser: inviteUser,
      workspaceUsersStatus,
      workspaceUsersError,
      onRetryWorkspaceUsers: () => listWorkspaceUsers(normalizedWorkspaceId),
      workspaceUsers,
      canShowWorkspaceUserAction: (user) => getWorkspaceUserActions(user).length > 0,
      onSelectWorkspaceUserActionTarget: setWorkspaceUserActionTarget,
      canManageWorkspaceInvitations,
      workspaceInvitations,
      workspaceInvitationsStatus,
      workspaceInvitationsError,
      onRetryWorkspaceInvitations: () => listWorkspaceInvitations(normalizedWorkspaceId),
      onCancelWorkspaceInvitation: cancelWorkspaceInvitation,
      createdInvitation,
      onDismissCreatedInvitation: dismissCreatedInvitation,
      onCopyInvitationLink: copyInvitationLink,
      resendingInvitationId,
      onResendWorkspaceInvitation: resendWorkspaceInvitation,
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
    },
  };
}

const WORKSPACE_MEMBER_ACTION_TOASTS = {
  make_admin: "workspaceMember.makeAdmin",
  make_member: "workspaceMember.makeMember",
  make_owner: "workspaceMember.transferOwnership",
};
