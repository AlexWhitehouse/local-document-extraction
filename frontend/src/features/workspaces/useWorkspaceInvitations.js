import { useCallback, useState } from "react";
import { copyWithFeedback } from "../../lib/copyWithFeedback";
import { confirmDialog } from "../ui/confirm.jsx";
import { readResendRetryAfter } from "./workspaceRequestAdapter";

export function useWorkspaceInvitations({
  workspaceId,
  workspaceIdRef,
  hasSessionRef,
  canManageWorkspaceInvitations,
  workspaceRequestsRef,
  request,
  showActionToast,
  toast,
}) {
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [isInvitingUser, setIsInvitingUser] = useState(false);
  // The invitation just created, so its link stays on screen to share: { email, inviteUrl, delivery }.
  const [createdInvitation, setCreatedInvitation] = useState(null);
  const [resendingInvitationId, setResendingInvitationId] = useState("");
  const [workspaceInvitations, setWorkspaceInvitations] = useState([]);
  const [workspaceInvitationsStatus, setWorkspaceInvitationsStatus] = useState("loading");
  const [workspaceInvitationsError, setWorkspaceInvitationsError] = useState(null);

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

  const listWorkspaceInvitations = useCallback(
    async (targetWorkspaceId) => {
      if (!hasSessionRef.current || !targetWorkspaceId || !canManageWorkspaceInvitations) {
        clearInvitationList();

        return;
      }

      setWorkspaceInvitationsStatus("loading");
      setWorkspaceInvitationsError(null);

      try {
        // List results settle even if selection changes while the request is pending.
        setWorkspaceInvitations(await workspaceRequestsRef.current.listWorkspaceInvitations(targetWorkspaceId));
        setWorkspaceInvitationsStatus("ready");
      } catch (error) {
        setWorkspaceInvitations([]);
        setWorkspaceInvitationsError(error);
        setWorkspaceInvitationsStatus("error");
      }
    },
    [canManageWorkspaceInvitations, clearInvitationList, hasSessionRef, workspaceRequestsRef],
  );

  const refreshWorkspaceInvitations = () => listWorkspaceInvitations(workspaceId);
  const workspaceRequests = workspaceRequestsRef.current;

  async function inviteUser() {
    if (!workspaceId) {
      return;
    }

    // The form validates the email before calling this, so only server failures reach the catch.
    const email = inviteEmail.trim();

    if (!email) return;

    setIsInvitingUser(true);

    try {
      const { invitation, delivery } = await workspaceRequests.createWorkspaceInvitation({
        workspaceId,
        email,
        role: inviteRole,
      });

      const invitedEmail = String(invitation.email || email);
      const inviteUrl = String(invitation.invite_url || "");

      notifyInvitationDelivery("workspaceInvitation.create", delivery, invitedEmail);
      setCreatedInvitation(inviteUrl ? { email: invitedEmail, inviteUrl, delivery } : null);
      setInviteEmail("");
      void listWorkspaceInvitations(workspaceId);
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

    if (!workspaceId || !invitationId || resendingInvitationId) {
      return;
    }

    const email = String(invitation.email || "").trim();
    const targetWorkspaceId = workspaceId;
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

    if (!workspaceId || !invitationId) {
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
          `/workspaces/${encodeURIComponent(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
          { method: "DELETE" },
          true,
          false,
        ),
    });

    if (!cancelled) {
      return;
    }

    await listWorkspaceInvitations(workspaceId);
    // A cancelled invitation's link no longer works, so it stops being offered for sharing.
    setCreatedInvitation((current) => (current?.email === invitation.email ? null : current));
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
