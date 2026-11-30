import type { PostgresDatabase } from "./postgresConnection";
import type { LocalWorkspaceControl, LocalWorkspaceInvitation, InvitationEmailAttempt } from "./localWorkspaceControl";
import { invitationEmailResendPolicy, LocalWorkspaceControlError } from "./localWorkspaceControl";
import type { LocalMailSink } from "./localMailSink";
import type { LocalProductAnalytics } from "./localProductAnalytics";
import { renderWorkspaceInvitationEmail } from "./lib/email/accountEmails";
import { newId } from "./lib/ids";

const INVITATION_EMAIL_QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

export class InvitationEmailRateLimitError extends Error {
  constructor(public readonly retryAfterSeconds: number | null) {
    super("Invitation email limit reached");
  }
}

export type WorkspaceInvitationEmails = ReturnType<typeof createWorkspaceInvitationEmails>;

type InvitationInput = Parameters<LocalWorkspaceControl["createInvitation"]>[0];

export function createWorkspaceInvitationEmails(input: {
  database: PostgresDatabase; control: LocalWorkspaceControl; mailSink: LocalMailSink;
  provider: "local" | "cloudflare"; from: { email: string; name: string };
}) {
  let analytics: LocalProductAnalytics | undefined;
  const { control } = input;

  async function limit(invitation: LocalWorkspaceInvitation, trigger: "create" | "resend", actorUserId: string, now: number): Promise<number | null | undefined> {
    const cutoff = now - INVITATION_EMAIL_QUOTA_WINDOW_MS;
    const attempts = await control.invitationEmailAttempts(invitation.id, invitation.workspace_id, actorUserId, cutoff);
    const waits: number[] = [];

    if (trigger === "resend") {
      const own = attempts.filter((attempt) => attempt.invitation_id === invitation.id);
      const { remainingResends, availableAt } = invitationEmailResendPolicy(own, now);

      if (remainingResends === 0) return null;

      if (availableAt !== null) waits.push(availableAt - now);
    }

    const recent = attempts.filter((attempt) => attempt.outcome !== "rate_limited" && Date.parse(attempt.attempted_at) > cutoff);
    const workspaceLimitAttempt = recent.filter((attempt) => attempt.workspace_id === invitation.workspace_id).at(-20);
    const actorLimitAttempt = recent.filter((attempt) => attempt.actor_user_id === actorUserId).at(-50);

    if (workspaceLimitAttempt) waits.push(Date.parse(workspaceLimitAttempt.attempted_at) - cutoff);

    if (actorLimitAttempt) waits.push(Date.parse(actorLimitAttempt.attempted_at) - cutoff);

    const wait = Math.max(0, ...waits);

    return wait > 0 ? Math.ceil(wait / 1000) : undefined;
  }

  async function deliver(invitation: LocalWorkspaceInvitation, trigger: "create" | "resend", userId = invitation.inviter_user_id) {
    const now = Date.now();

    const attempt: InvitationEmailAttempt = {
      id: newId("invite_email"), workspace_id: invitation.workspace_id, invitation_id: invitation.id,
      actor_user_id: userId, trigger, outcome: "failed", attempted_at: new Date(now).toISOString(),
    };

    const retry = await limit(invitation, trigger, userId, now);

    if (retry !== undefined) {
      attempt.outcome = "rate_limited";
      await control.recordInvitationEmailAttempt(attempt);
      analytics?.record({ type: "workspace_invitation_email_rate_limited", workspaceId: invitation.workspace_id, trigger, provider: input.provider });

      if (trigger === "resend") throw new InvitationEmailRateLimitError(retry);
    } else {
      if (trigger === "resend") invitation = await control.refreshInvitation({ workspaceId: invitation.workspace_id, invitationId: invitation.id, userId });
      await control.recordInvitationEmailAttempt(attempt);
      const existing = await input.database.get("SELECT 1 FROM \"user\" WHERE lower(email) = $1", invitation.email);
      const url = new URL(invitation.invite_url);
      url.searchParams.set("auth", existing ? "signin" : "signup");

      const message = renderWorkspaceInvitationEmail({
        workspaceName: invitation.workspace_name, inviterName: invitation.inviter_name ?? invitation.inviter_email,
        inviterEmail: invitation.inviter_email, email: invitation.email, role: invitation.role,
        expiresAt: invitation.expires_at, url: url.href, existingAccount: Boolean(existing), from: input.from,
      });

      try {
        await input.mailSink.capture({ ...message, type: "workspace_invitation", to: invitation.email }, invitation.workspace_id);
        attempt.outcome = input.provider === "local" ? "captured" : "sent";
      } catch {
        attempt.outcome = "failed";
      }

      await control.recordInvitationEmailAttempt(attempt);
      analytics?.record({ type: attempt.outcome === "failed" ? "workspace_invitation_email_failed" : "workspace_invitation_email_sent", workspaceId: invitation.workspace_id, trigger, provider: input.provider });
    }

    const refreshed = (await control.listWorkspaceInvitations({ workspaceId: invitation.workspace_id, userId })).find((item) => item.id === invitation.id) ?? invitation;

    return { ...refreshed, email_delivery: { status: attempt.outcome } };
  }

  return {
    setAnalytics(value: LocalProductAnalytics | undefined) { analytics = value; },
    create: async (value: InvitationInput, create = async () => await control.createInvitation(value)) => await deliver(await create(), "create"),
    async resend(value: { workspaceId: string; invitationId: string; userId: string }) {
      const invitation = (await control.listWorkspaceInvitations(value)).find((item) => item.id === value.invitationId);

      if (!invitation) throw new LocalWorkspaceControlError("not_found", "Invitation not found");

      return await deliver(invitation, "resend", value.userId);
    },
  };
}
