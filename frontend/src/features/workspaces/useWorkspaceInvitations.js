import { useCallback, useRef, useState } from "react";
import { copyWithFeedback } from "../../lib/copyWithFeedback";
import { confirmDialog } from "../ui/confirm.jsx";
import { readResendRetryAfter } from "./workspaceRequestAdapter";

// Results, errors and pending states belong to the Workspace that started the request, so a
// response that arrives after a switch never changes another Workspace's view.
export function useWorkspaceInvitations({
  workspaceId,
  captureWorkspaceScope,
  canManageWorkspaceInvitations,
  workspaceRequestsRef,
  request,
  showActionToast,
  toast,
}) {
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [invitingWorkspaceId, setInvitingWorkspaceId] = useState("");
  // The invitation just created, so its link stays on screen to share: { email, inviteUrl, delivery }.
  const [createdInvitation, setCreatedInvitation] = useState(null);
  const [resending, setResending] = useState({ workspaceId: "", invitationId: "" });
  const [workspaceInvitations, setWorkspaceInvitations] = useState([]);
  const [workspaceInvitationsStatus, setWorkspaceInvitationsStatus] = useState("loading");
  const [workspaceInvitationsError, setWorkspaceInvitationsError] = useState(null);
  const listRequestRef = useRef(0);
  const isInvitingUser = Boolean(workspaceId) && invitingWorkspaceId === workspaceId;
  const resendingInvitationId = workspaceId && resending.workspaceId === workspaceId ? resending.invitationId : "";

  const dismissCreatedInvitation = useCallback(() => setCreatedInvitation(null), []);
  const clearInvitationRows = useCallback(() => setWorkspaceInvitations([]), []);

  const clearInvitationList = useCallback(() => {
    setWorkspaceInvitationsStatus("idle");
    setWorkspaceInvitationsError(null);
    clearInvitationRows();
  }, [clearInvitationRows]);

  function clearWorkspaceInvitations() {
    clearInvitationList();
    dismissCreatedInvitation();
  }

  // Lists the selected Workspace's invitations. Only the latest read in the current scope applies.
  const listWorkspaceInvitations = useCallback(
    async () => {
      const scope = captureWorkspaceScope();
      const requestId = ++listRequestRef.current;
      const isCurrent = () => listRequestRef.current === requestId && scope.isCurrent();

      if (!scope.workspaceId || !canManageWorkspaceInvitations) {
        clearInvitationList();

        return;
      }

      setWorkspaceInvitationsStatus("loading");
      setWorkspaceInvitationsError(null);

      try {
        const invitations = await workspaceRequestsRef.current.listWorkspaceInvitations(scope.workspaceId, {
          signal: scope.signal,
        });

        if (!isCurrent()) return;
        setWorkspaceInvitations(invitations);
        setWorkspaceInvitationsStatus("ready");
      } catch (error) {
        if (!isCurrent()) return;
        setWorkspaceInvitations([]);
        setWorkspaceInvitationsError(error);
        setWorkspaceInvitationsStatus("error");
      }
    },
    [canManageWorkspaceInvitations, captureWorkspaceScope, clearInvitationList, workspaceRequestsRef],
  );

  const refreshWorkspaceInvitations = () => listWorkspaceInvitations();
  const workspaceRequests = workspaceRequestsRef.current;

  // The toast names the invitee, so it still reports the outcome after a switch. The link,
  // the cleared form and the list refresh wait for the inviting Workspace.
  async function inviteUser() {
    const scope = captureWorkspaceScope();

    if (!scope.workspaceId) {
      return;
    }

    // The form validates the email before calling this, so only server failures reach the catch.
    const email = inviteEmail.trim();

    if (!email) return;

    setInvitingWorkspaceId(scope.workspaceId);

    try {
      const { invitation, delivery } = await workspaceRequests.createWorkspaceInvitation({
        workspaceId: scope.workspaceId,
        email,
        role: inviteRole,
      });

      const invitedEmail = String(invitation.email || email);
      const inviteUrl = String(invitation.invite_url || "");

      notifyInvitationDelivery("workspaceInvitation.create", delivery, invitedEmail);

      if (scope.isWorkspaceCurrent()) {
        setCreatedInvitation(inviteUrl ? { email: invitedEmail, inviteUrl, delivery } : null);
        setInviteEmail("");
        void listWorkspaceInvitations();
      }
    } catch (error) {
      showActionToast("workspaceInvitation.create", "failure", { targetEmail: email, error });
    } finally {
      setInvitingWorkspaceId((current) => (current === scope.workspaceId ? "" : current));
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

    if (!workspaceId || !invitationId || resendingInvitationId) {
      return;
    }

    const email = String(invitation.email || "").trim();
    const scope = captureWorkspaceScope();
    const isCurrent = scope.isWorkspaceCurrent;

    setResending({ workspaceId: scope.workspaceId, invitationId });

    try {
      const { invitation: refreshed, delivery } = await workspaceRequests.resendWorkspaceInvitation({
        workspaceId: scope.workspaceId,
        invitationId,
      });

      // The row updates in place with the renewed expiry and resend allowance.
      if (isCurrent()) updateWorkspaceInvitation(invitationId, refreshed);
      notifyInvitationDelivery("workspaceInvitation.resend", delivery, email);
    } catch (error) {
      if (error.code !== "invitation_email_rate_limited") {
        showActionToast("workspaceInvitation.resend", "failure", { targetEmail: email, error });

        // The invitation was cancelled, accepted or replaced elsewhere; show the current list.
        if (isCurrent() && (error.status === 404 || error.status === 409)) void listWorkspaceInvitations();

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
      setResending((current) => (current.workspaceId === scope.workspaceId ? { workspaceId: "", invitationId: "" } : current));
    }
  }

  async function cancelWorkspaceInvitation(invitation) {
    const invitationId = String(invitation.id || "").trim();

    if (!workspaceId || !invitationId) {
      return;
    }

    const invitationEmail = String(invitation.email || "this invitation").trim();
    const scope = captureWorkspaceScope();

    const cancelled = await confirmDialog({
      title: `Cancel the invitation for ${invitationEmail}?`,
      body: "They won't be able to accept it. This can't be undone.",
      confirmLabel: "Cancel invitation",
      cancelLabel: "Keep invitation",
      pendingLabel: "Cancelling…",
      action: () =>
        request(
          `/workspaces/${encodeURIComponent(scope.workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
          { method: "DELETE" },
          true,
          false,
        ),
    });

    if (!cancelled) {
      return;
    }

    if (scope.isWorkspaceCurrent()) {
      // A cancelled invitation's link no longer works, so it stops being offered for sharing.
      setCreatedInvitation((current) => (current?.email === invitation.email ? null : current));
      await listWorkspaceInvitations();
    }

    showActionToast("workspaceInvitation.cancel", "success", { targetEmail: invitationEmail });
  }

  return {
    clearInvitationRows,
    clearWorkspaceInvitations,
    dismissCreatedInvitation,
    listWorkspaceInvitations,
    refreshWorkspaceInvitations,
    acceptedPage: {
      inviteEmail,
      onInviteEmailChange: setInviteEmail,
      isInvitingUser,
      inviteRole,
      onInviteRoleChange: setInviteRole,
      onInviteUser: inviteUser,
      canManageWorkspaceInvitations,
      workspaceInvitations,
      workspaceInvitationsStatus,
      workspaceInvitationsError,
      onRetryWorkspaceInvitations: refreshWorkspaceInvitations,
      onCancelWorkspaceInvitation: cancelWorkspaceInvitation,
      createdInvitation,
      onDismissCreatedInvitation: dismissCreatedInvitation,
      onCopyInvitationLink: copyInvitationLink,
      resendingInvitationId,
      onResendWorkspaceInvitation: resendWorkspaceInvitation,
    },
  };
}
