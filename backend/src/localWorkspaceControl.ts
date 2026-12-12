import type { PostgresDatabase } from "./postgresConnection";
import { lockPostgresWorkspaceDeletionLease, type PostgresWorkspaceDeletionLease } from "./postgresWorkspaceErasure";
import { createHash } from "node:crypto";

import { evaluateWorkspaceMemberAction, type WorkspaceMemberAction, type WorkspaceRole } from "../../shared/workspaceMemberPolicy";
import { createLocalAccountAccess } from "./localAccountAccess";
import {
  hasAvailableWorkspaceInvitation,
  INVITATION_SELECT,
  listAvailableWorkspaceInvitations,
  normalizeInvitationEmail,
  type WorkspaceInvitationRow,
} from "./workspaceInvitationQueries";

import { newId, nowIso } from "./lib/ids";

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const INVITATION_EMAIL_ATTEMPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const INVITATION_EMAIL_RESEND_LIMIT = 3;

const INVITATION_EMAIL_RESEND_COOLDOWN_MS = 10 * 60 * 1000;

export type LocalWorkspace = {
  id: string;
  name: string;
  created_at: string;
  max_source_file_bytes: number | null;
  /** The Workspace opted out of the installation's Source file retention default. */
  source_retention_disabled: boolean;
  has_api_key: boolean;
  role: WorkspaceRole;
};

export type CreatedLocalWorkspace = {
  workspace_id: string;
  has_api_key: false;
  name: string;
  role: "owner";
  created_at: string;
};

export type LocalApiKeyWorkspace = Omit<LocalWorkspace, "role">;

export type LocalWorkspaceInvitation = WorkspaceInvitationRow & {
  invite_url: string;
  expired: boolean;
  email_last_sent_at: string | null;
  email_resends_remaining: number;
  email_resend_available_at: string | null;
};

export type LocalWorkspaceMember = {
  user_id: string;
  name: string;
  email: string;
  role: WorkspaceRole;
};

export type LocalWorkspaceMemberActionResult = {
  workspace_id: string;
  user_id: string;
  action: WorkspaceMemberAction;
  role: WorkspaceRole | null;
};

export type LocalWorkspaceLeaveResult = {
  ok: true;
  workspace_id: string;
  next_workspace: LocalWorkspace;
  replacement_workspace?: CreatedLocalWorkspace;
};

export class LocalWorkspaceControlError extends Error {
  constructor(
    public readonly code: "workspace_creation_restricted" | "forbidden" | "invite_exists" | "last_workspace" | "not_found",
    message: string,
  ) {
    super(message);
  }
}

export type InvitationEmailAttempt = {
  id: string;
  workspace_id: string;
  invitation_id: string;
  actor_user_id: string;
  trigger: "create" | "resend";
  outcome: "sent" | "captured" | "failed" | "rate_limited";
  attempted_at: string;
};

export type LocalWorkspaceControl = {
  invitationEmailAttempts(invitationId: string, workspaceId: string, recentCutoffMs: number): Promise<InvitationEmailAttempt[]>;
  invitationEmailActorLimitAttempt(actorUserId: string, recentCutoffMs: number): Promise<string | null>;
  recordInvitationEmailAttempt(input: InvitationEmailAttempt): Promise<void>;
  refreshInvitation(input: { workspaceId: string; invitationId: string; userId: string }): Promise<LocalWorkspaceInvitation>;
  canCreateWorkspaces(userId: string): Promise<boolean>;
  acceptInvitation(input: { invitationId: string; userId: string; userEmail: string }): Promise<{
    ok: true;
    workspace_id: string;
    role: "owner" | "admin" | "member";
  }>;
  applyWorkspaceMemberAction(input: {
    workspaceId: string;
    actorUserId: string;
    targetUserId: string;
    action: string;
  }): Promise<LocalWorkspaceMemberActionResult>;
  assertWorkspaceDeletion(input: { workspaceId: string; userId: string }): Promise<void>;
  authorizeApiKey(input: { apiKey: string }): Promise<LocalApiKeyWorkspace | null>;
  createInvitation(input: {
    workspaceId: string;
    inviterUserId: string;
    email: string;
    role?: string;
  }): Promise<LocalWorkspaceInvitation>;
  cancelInvitation(input: { workspaceId: string; invitationId: string; userId: string }): Promise<{
    ok: true;
    invitation_id: string;
    status: "cancelled";
  }>;
  completeWorkspaceDeletionIntent(input: { workspaceId: string }): Promise<void>;
  declineInvitation(input: { invitationId: string; userEmail: string }): Promise<{
    ok: true;
    invitation_id: string;
    status: "cancelled";
  }>;
  completeStarterTemplateBootstrap(input: { workspaceId: string }): Promise<void>;
  createWorkspace(input: { userId: string; name?: string }): Promise<CreatedLocalWorkspace>;
  deleteWorkspace(input: { workspaceId: string; userId: string; enqueueDeletion?: boolean }): Promise<void>;
  revokeWorkspaceForDeletion(input: { workspaceId: string; lease?: PostgresWorkspaceDeletionLease }): Promise<boolean>;
  getAcceptedWorkspaceContext(input: { workspaceId: string; userId: string }): Promise<LocalWorkspace | null>;
  hasPendingStarterTemplateBootstrap(input: { workspaceId: string }): Promise<boolean>;
  listPendingInvitations(input: { email: string }): Promise<LocalWorkspaceInvitation[]>;
  leaveWorkspace(input: { workspaceId: string; userId: string; userName?: string | null }): Promise<LocalWorkspaceLeaveResult>;
  listWorkspaceInvitations(input: { workspaceId: string; userId: string }): Promise<LocalWorkspaceInvitation[]>;
  listWorkspaceUsers(input: { workspaceId: string; userId: string }): Promise<LocalWorkspaceMember[]>;
  listWorkspaceDeletionIntents(): Promise<string[]>;
  recordWorkspaceDeletionIntent(input: { workspaceId: string }): Promise<void>;
  listAcceptedWorkspaces(input: { userId: string; userName?: string | null; readOnly?: boolean }): Promise<LocalWorkspace[]>;
  renameWorkspace(input: { workspaceId: string; userId: string; name: string }): Promise<{ workspace_id: string; name: string }>;
  setWorkspaceSourceRetention(input: { workspaceId: string; userId: string; disabled: boolean }): Promise<{
    workspace_id: string;
    source_retention_disabled: boolean;
  }>;
  rotateApiKey(input: { workspaceId: string; userId: string }): Promise<{
    workspace_id: string;
    api_key: string;
    has_api_key: true;
    rotated_at: string;
  }>;
  workspaceExists(input: { workspaceId: string }): Promise<boolean>;
};

/** Serialize rare membership changes so an owner transfer, leave, and delete see consistent roles. */
function changeWorkspaceControl<T>(database: PostgresDatabase, work: (database: PostgresDatabase) => Promise<T>): Promise<T> {
  return database.transaction(async (connection) => {
    await connection.get("SELECT pg_advisory_xact_lock(114758413, 2)");

    return work(connection);
  });
}

export function createLocalWorkspaceControl(database: PostgresDatabase, settings: { signupEnabled?: boolean; adminEmails?: string[]; baseURL?: string } = {}): LocalWorkspaceControl {
  const access = createLocalAccountAccess(database, settings);

  const scoped = (input: { workspaceId: string }) => database.forWorkspace(input.workspaceId);

  const decorate = async (invitation: WorkspaceInvitationRow) =>
    invitationEmailFields(database.forWorkspace(invitation.workspace_id), invitation, settings.baseURL ?? "http://127.0.0.1:8787");

  async function forInvitation<T>(invitationId: string, work: (database: PostgresDatabase) => Promise<T>): Promise<T> {
    const scope = await database.get<{ workspace_id: string | null }>("SELECT workspace_invitation_scope($1) AS workspace_id", invitationId);

    if (!scope?.workspace_id) throw new LocalWorkspaceControlError("not_found", "Invitation not found");

    return changeWorkspaceControl(database.forWorkspace(scope.workspace_id), work);
  }

  return {
    invitationEmailAttempts: (invitationId, workspaceId, recentCutoffMs) =>
      database.forWorkspace(workspaceId).all<InvitationEmailAttempt>(`SELECT * FROM workspace_invitation_email_attempts
        WHERE invitation_id = $1 OR attempted_at > $2 ORDER BY attempted_at`, invitationId, new Date(recentCutoffMs).toISOString()),
    invitationEmailActorLimitAttempt: async (actorUserId, recentCutoffMs) => {
      const threshold = await database.get<{ attempted_at: string }>(`
        SELECT attempted_at FROM (
          SELECT attempted_at, SUM(attempts) OVER (ORDER BY attempted_at DESC) AS total
          FROM actor_invitation_email_quota WHERE actor_user_id = $1 AND attempted_at > $2
        ) AS quota WHERE total >= 50 ORDER BY attempted_at DESC LIMIT 1
      `, actorUserId, new Date(recentCutoffMs).toISOString());

      return threshold?.attempted_at ?? null;
    },
    recordInvitationEmailAttempt: (input) => database.forWorkspace(input.workspace_id).transaction(async (attempts) => {
      const cutoff = new Date(Date.now() - INVITATION_EMAIL_ATTEMPT_RETENTION_MS).toISOString();
      await attempts.run(`DELETE FROM workspace_invitation_email_attempts WHERE id IN (
        SELECT id FROM workspace_invitation_email_attempts WHERE attempted_at < $1 ORDER BY attempted_at LIMIT 500
      )`, cutoff);

      const inserted = await attempts.run(`INSERT INTO workspace_invitation_email_attempts
        (id, workspace_id, invitation_id, actor_user_id, "trigger", outcome, attempted_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT(id) DO NOTHING
      `, input.id, input.workspace_id, input.invitation_id, input.actor_user_id, input.trigger, input.outcome, input.attempted_at);

      if (!inserted) {
        await attempts.run("UPDATE workspace_invitation_email_attempts SET outcome = $1 WHERE id = $2", input.outcome, input.id);
      } else if (input.outcome !== "rate_limited") {
        await attempts.run(`INSERT INTO actor_invitation_email_quota (actor_user_id, attempted_at, attempts)
          VALUES ($1, $2, 1) ON CONFLICT (actor_user_id, attempted_at) DO UPDATE
          SET attempts = actor_invitation_email_quota.attempts + 1
        `, input.actor_user_id, input.attempted_at);
        await attempts.run(`DELETE FROM actor_invitation_email_quota WHERE (actor_user_id, attempted_at) IN (
          SELECT actor_user_id, attempted_at FROM actor_invitation_email_quota WHERE attempted_at < $1 ORDER BY attempted_at LIMIT 500
        )`, new Date(Date.now() - 24 * 60 * 60_000).toISOString());
      }
    }),
    refreshInvitation: (input) => changeWorkspaceControl(scoped(input), async (connection) => decorate(await refreshInvitation(connection, input))),
    canCreateWorkspaces: access.canCreateWorkspaces,
    acceptInvitation: (input) => forInvitation(input.invitationId, (connection) => acceptInvitation(connection, input)),
    applyWorkspaceMemberAction: (input) => changeWorkspaceControl(scoped(input), (connection) => applyWorkspaceMemberAction(connection, input)),
    assertWorkspaceDeletion: (input) => assertWorkspaceDeletion(scoped(input), input),
    authorizeApiKey: (input) => authorizeApiKey(database, input),
    createInvitation: (input) => changeWorkspaceControl(scoped(input), async (connection) => decorate(await createInvitation(connection, input))),
    cancelInvitation: (input) => changeWorkspaceControl(scoped(input), (connection) => cancelInvitation(connection, input)),
    completeWorkspaceDeletionIntent: async (input) => {
      await scoped(input).run("DELETE FROM workspace_deletion_intents WHERE workspace_id = $1", input.workspaceId);
    },
    declineInvitation: (input) => forInvitation(input.invitationId, (connection) => declineInvitation(connection, input)),
    completeStarterTemplateBootstrap: async (input) => {
      await scoped(input).run("DELETE FROM workspace_product_bootstraps WHERE workspace_id = $1", input.workspaceId);
    },
    createWorkspace: async (input) => {
      if (!await access.canCreateWorkspaces(input.userId)) throw new LocalWorkspaceControlError("workspace_creation_restricted", "Only installation admins can create workspaces.");

      return await createWorkspace(database, input);
    },
    deleteWorkspace: (input) => changeWorkspaceControl(scoped(input), (connection) => deleteWorkspace(connection, input)),
    revokeWorkspaceForDeletion: (input) => changeWorkspaceControl(scoped(input), async (connection) => {
      if (input.lease) await lockPostgresWorkspaceDeletionLease(connection, input.workspaceId, input.lease);

      return revokeWorkspaceForDeletion(connection, input);
    }),
    getAcceptedWorkspaceContext: (input) => getAcceptedWorkspaceContext(scoped(input), input),
    hasPendingStarterTemplateBootstrap: async (input) =>
      Boolean(
        await scoped(input).get("SELECT 1 FROM workspace_product_bootstraps WHERE workspace_id = $1 LIMIT 1", input.workspaceId),
      ),
    listPendingInvitations: async (input) => Promise.all((await listAvailableWorkspaceInvitations(database, input.email)).map(decorate)),
    leaveWorkspace: (input) => changeWorkspaceControl(database, async (connection) => leaveWorkspace(connection, input, await access.canCreateWorkspaces(input.userId))),
    listWorkspaceInvitations: async (input) => Promise.all((await listWorkspaceInvitations(scoped(input), input)).map(decorate)),
    listWorkspaceUsers: (input) => listWorkspaceUsers(scoped(input), input),
    listWorkspaceDeletionIntents: async () =>
      (await database.all<{ workspace_id: string }>("SELECT workspace_id FROM list_pending_workspace_deletions()"))
        .map((row) => row.workspace_id),
    recordWorkspaceDeletionIntent: (input) => scoped(input).transaction(async (tx) => {
      await recordWorkspaceDeletionIntent(tx, input.workspaceId);
    }),
    listAcceptedWorkspaces: async (input) => {
      const memberships = await listMembershipWorkspaces(database, input.userId);

      if (input.readOnly || memberships.length) return memberships;

      return changeWorkspaceControl(database, async (database) => {
        if (await access.canCreateWorkspaces(input.userId)) return listAcceptedWorkspaces(database, input);
        const existing = await listMembershipWorkspaces(database, input.userId);

        if (existing.length) return existing;
        const user = await database.get<{ email: string }>("SELECT email FROM \"user\" WHERE id = $1", input.userId);

        if (user) {
          for (const invitation of await listAvailableWorkspaceInvitations(database, user.email)) {
            await acceptInvitation(database.forWorkspace(invitation.workspace_id), { invitationId: invitation.id, userId: input.userId, userEmail: user.email });
          }
        }

        return await listMembershipWorkspaces(database, input.userId);
      });
    },
    renameWorkspace: (input) => changeWorkspaceControl(scoped(input), (connection) => renameWorkspace(connection, input)),
    setWorkspaceSourceRetention: (input) => changeWorkspaceControl(scoped(input), (connection) => setWorkspaceSourceRetention(connection, input)),
    rotateApiKey: (input) => changeWorkspaceControl(scoped(input), (connection) => rotateApiKey(connection, input)),
    workspaceExists: async (input) =>
      Boolean(await scoped(input).get("SELECT 1 FROM workspaces WHERE id = $1 LIMIT 1", input.workspaceId)),
  };
}

type CancelInvitationResult = { ok: true; invitation_id: string; status: "cancelled" };

async function cancelInvitation(
  database: PostgresDatabase,
  input: { workspaceId: string; invitationId: string; userId: string },
): Promise<CancelInvitationResult> {
  await requireManager(database, input.workspaceId, input.userId, "Only owners/admins can manage invitations");

  const invitation = await database.get("SELECT id FROM workspace_invitations WHERE id = $1 AND workspace_id = $2 AND status = 'pending' LIMIT 1", input.invitationId, input.workspaceId);

  if (!invitation) throw new LocalWorkspaceControlError("not_found", "Invitation not found");
  await database.run("UPDATE workspace_invitations SET status = 'cancelled', updated_at = $1 WHERE id = $2", nowIso(), input.invitationId);

  return { ok: true, invitation_id: input.invitationId, status: "cancelled" };
}

type DeclineInvitationResult = { ok: true; invitation_id: string; status: "cancelled" };

async function declineInvitation(
  database: PostgresDatabase,
  input: { invitationId: string; userEmail: string },
): Promise<DeclineInvitationResult> {
  const invitation = await database.get<{ id: string; email: string; status: string }>("SELECT id, email, status FROM workspace_invitations WHERE id = $1 LIMIT 1", input.invitationId);

  if (!invitation || invitation.status !== "pending")
    throw new LocalWorkspaceControlError("not_found", "Invitation not found");

  if (normalizeInvitationEmail(invitation.email) !== normalizeInvitationEmail(input.userEmail))
    throw new LocalWorkspaceControlError("forbidden", "This invitation is for a different email address");
  await database.run("UPDATE workspace_invitations SET status = 'cancelled', updated_at = $1 WHERE id = $2", nowIso(), input.invitationId);

  return { ok: true, invitation_id: input.invitationId, status: "cancelled" };
}

type AcceptInvitationResult = { ok: true; workspace_id: string; role: "owner" | "admin" | "member" };

async function acceptInvitation(
  database: PostgresDatabase,
  input: { invitationId: string; userId: string; userEmail: string },
): Promise<AcceptInvitationResult> {
  const invitation = await database.get<{ workspace_id: string; email: string; role: "admin" | "member"; status: string; expires_at: string }>(`SELECT id, workspace_id, email, role, status, expires_at
     FROM workspace_invitations WHERE id = $1 LIMIT 1`, input.invitationId);

  if (!invitation || invitation.status !== "pending") {
    throw new LocalWorkspaceControlError("not_found", "Invitation not found");
  }

  if (
    normalizeInvitationEmail(invitation.email) !== normalizeInvitationEmail(input.userEmail) ||
    Date.parse(invitation.expires_at) <= Date.now()
  ) {
    throw new LocalWorkspaceControlError("forbidden", "This invitation is not available");
  }

  const now = nowIso();
  const existingMembership = await getMembership(database, invitation.workspace_id, input.userId);

  await database.transaction(async (database) => {
    if (!existingMembership) {
      await database.run(`INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at)
         VALUES ($1, $2, $3, $4)`, invitation.workspace_id, input.userId, invitation.role, now);
    }

    await database.run(`UPDATE workspace_invitations SET status = 'accepted', accepted_by_user_id = $1, updated_at = $2 WHERE id = $3`, input.userId, now, input.invitationId);
  });

  return { ok: true, workspace_id: invitation.workspace_id, role: existingMembership?.role ?? invitation.role };
}

async function createInvitation(
  database: PostgresDatabase,
  input: { workspaceId: string; inviterUserId: string; email: string; role?: string },
): Promise<WorkspaceInvitationRow> {
  await requireManager(database, input.workspaceId, input.inviterUserId, "Only owners/admins can invite users");
  const email = normalizeInvitationEmail(input.email);

  if (!email) {
    throw new LocalWorkspaceControlError("not_found", "Invitation email is required");
  }

  const existingMember = await database.get(`SELECT 1 FROM workspace_memberships m JOIN "user" u ON u.id = m.user_id
     WHERE m.workspace_id = $1 AND lower(u.email) = $2 LIMIT 1`, input.workspaceId, email);

  const existingInvitation = await hasAvailableWorkspaceInvitation(database, email, { workspaceId: input.workspaceId });

  if (existingMember || existingInvitation) {
    throw new LocalWorkspaceControlError("invite_exists", "A pending invitation already exists for this user");
  }

  await database.run("UPDATE workspace_invitations SET status = 'cancelled', updated_at = $1 WHERE workspace_id = $2 AND email = $3 AND status = 'pending' AND expires_at <= $4", nowIso(), input.workspaceId, email, nowIso());

  const id = newId("invite");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS).toISOString();
  const role = input.role === "admin" ? "admin" : "member";
  await database.run(`INSERT INTO workspace_invitations (id, workspace_id, email, role, status, invited_by_user_id, accepted_by_user_id, created_at, updated_at, expires_at)
     VALUES ($1, $2, $3, $4, 'pending', $5, NULL, $6, $7, $8)`, id, input.workspaceId, email, role, input.inviterUserId, createdAt, createdAt, expiresAt);

  return (await database.get<WorkspaceInvitationRow>(INVITATION_SELECT + " WHERE i.id = $1 LIMIT 1", id))!;
}

async function listWorkspaceInvitations(
  database: PostgresDatabase,
  input: { workspaceId: string; userId: string },
): Promise<WorkspaceInvitationRow[]> {
  await requireManager(database, input.workspaceId, input.userId, "Only owners/admins can manage invitations");

  return await database.all<WorkspaceInvitationRow>(INVITATION_SELECT +
        " WHERE i.workspace_id = $1 AND i.status = 'pending' ORDER BY i.updated_at DESC", input.workspaceId);
}

function leaveWorkspace(
  database: PostgresDatabase,
  input: { workspaceId: string; userId: string; userName?: string | null },
  canCreateWorkspaces: boolean,
): Promise<LocalWorkspaceLeaveResult> {
  return database.transaction(async (database) => {
    const membership = await getMembership(database.forWorkspace(input.workspaceId), input.workspaceId, input.userId);

    if (!membership) {
      throw new LocalWorkspaceControlError("not_found", "Workspace not found");
    }

    if (membership.role === "owner") {
      throw new LocalWorkspaceControlError("forbidden", "Workspace owners cannot leave their workspace");
    }

    const acceptedWorkspaces = await listMembershipWorkspaces(database, input.userId);

    if (acceptedWorkspaces.length <= 1 && !canCreateWorkspaces) {
      throw new LocalWorkspaceControlError("last_workspace", "You cannot leave your last workspace. Ask a workspace admin for an invitation to another workspace.");
    }

    const replacementWorkspace =
      acceptedWorkspaces.length <= 1
        ? await createWorkspaceRecord(database, {
            userId: input.userId,
            name: `${normalizedUserName(input.userName)} Workspace`,
            bootstrapProductData: true,
          })
        : null;

    await database.forWorkspace(input.workspaceId).run("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", input.workspaceId, input.userId);

    const nextWorkspace = replacementWorkspace
      ? (await getAcceptedWorkspaceContext(database.forWorkspace(replacementWorkspace.workspace_id), {
          workspaceId: replacementWorkspace.workspace_id,
          userId: input.userId,
        }))!
      : (await listMembershipWorkspaces(database, input.userId))[0]!;

    const result: LocalWorkspaceLeaveResult = {
      ok: true,
      workspace_id: input.workspaceId,
      next_workspace: nextWorkspace,
    };

    if (replacementWorkspace) result.replacement_workspace = replacementWorkspace;

    return result;
  });
}

async function listWorkspaceUsers(
  database: PostgresDatabase,
  input: { workspaceId: string; userId: string },
): Promise<LocalWorkspaceMember[]> {
  if (!await getMembership(database, input.workspaceId, input.userId)) {
    throw new LocalWorkspaceControlError("forbidden", "You do not have access to this workspace");
  }

  return await database.all<LocalWorkspaceMember>(`SELECT m.user_id, u.name, u.email, m.role
     FROM workspace_memberships m
     JOIN "user" u ON u.id = m.user_id
     WHERE m.workspace_id = $1
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC,
              m.created_at ASC,
              m.user_id ASC`, input.workspaceId);
}

function applyWorkspaceMemberAction(
  database: PostgresDatabase,
  input: { workspaceId: string; actorUserId: string; targetUserId: string; action: string },
): Promise<LocalWorkspaceMemberActionResult> {
  return database.transaction(async (database): Promise<LocalWorkspaceMemberActionResult> => {
    const actor = await getMembership(database, input.workspaceId, input.actorUserId);
    const isSelf = input.actorUserId === input.targetUserId;
    const target = actor && (isSelf ? actor : await getMembership(database, input.workspaceId, input.targetUserId));

    const decision = evaluateWorkspaceMemberAction({
      action: input.action,
      actorRole: actor?.role ?? null,
      targetRole: target?.role ?? null,
      isSelf,
    });

    if ("code" in decision) throw new LocalWorkspaceControlError(decision.code, decision.message);

    const { action, role } = decision;

    if (role === null) {
      await database.run("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", input.workspaceId, input.targetUserId);
    } else {
      if (action === "make_owner") {
        await database.run("UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2", input.workspaceId, input.actorUserId);
      }

      await database.run("UPDATE workspace_memberships SET role = $1 WHERE workspace_id = $2 AND user_id = $3", role, input.workspaceId, input.targetUserId);
    }

    return { workspace_id: input.workspaceId, user_id: input.targetUserId, action, role };
  });
}

async function authorizeApiKey(database: PostgresDatabase, input: { apiKey: string }): Promise<LocalApiKeyWorkspace | null> {
  const row = await database.get<WorkspaceRow<LocalApiKeyWorkspace>>("SELECT * FROM find_workspace_by_api_key($1)", hashApiKey(input.apiKey));

  return row && withApiKeyFlag(row);
}

async function listAcceptedWorkspaces(
  database: PostgresDatabase,
  input: { userId: string; userName?: string | null },
): Promise<LocalWorkspace[]> {
  const workspaces = await listMembershipWorkspaces(database, input.userId);

  if (workspaces.length > 0) {
    return workspaces;
  }

  await createWorkspace(database, {
    userId: input.userId,
    name: `${normalizedUserName(input.userName)} Workspace`,
    bootstrapProductData: true,
  });

  return await listMembershipWorkspaces(database, input.userId);
}

function createWorkspace(
  database: PostgresDatabase,
  input: { userId: string; name?: string; bootstrapProductData?: boolean },
): Promise<CreatedLocalWorkspace> {
  return createWorkspaceRecord(database, input);
}

async function createWorkspaceRecord(
  database: PostgresDatabase,
  input: { userId: string; name?: string; bootstrapProductData?: boolean },
): Promise<CreatedLocalWorkspace> {
  const workspaceId = newId("workspace");

  return database.forWorkspace(workspaceId).transaction(async (database) => {
    const createdAt = nowIso();
    const name = input.name?.trim() || "New Workspace";
    await database.run(`INSERT INTO workspaces (id, name, created_at, created_by_user_id, api_key_hash, max_source_file_bytes)
       VALUES ($1, $2, $3, $4, NULL, NULL)`, workspaceId, name, createdAt, input.userId);
    await database.run(`INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at)
       VALUES ($1, $2, 'owner', $3)`, workspaceId, input.userId, createdAt);

    if (input.bootstrapProductData) {
      await database.run(`INSERT INTO workspace_product_bootstraps (workspace_id, created_at)
         VALUES ($1, $2)`, workspaceId, createdAt);
    }

    return {
      workspace_id: workspaceId,
      has_api_key: false,
      name,
      role: "owner",
      created_at: createdAt,
    };
  });
}

async function getAcceptedWorkspaceContext(
  database: PostgresDatabase,
  input: { workspaceId: string; userId: string },
): Promise<LocalWorkspace | null> {
  const row = await database.get<WorkspaceRow<LocalWorkspace>>(`${MEMBERSHIP_WORKSPACE_SELECT} WHERE w.id = $1 AND m.user_id = $2 LIMIT 1`, input.workspaceId, input.userId);

  return row && withApiKeyFlag(row);
}

type RenameWorkspaceResult = { workspace_id: string; name: string };

async function renameWorkspace(
  database: PostgresDatabase,
  input: { workspaceId: string; userId: string; name: string },
): Promise<RenameWorkspaceResult> {
  const membership = await getMembership(database, input.workspaceId, input.userId);

  if (!membership) {
    throw new LocalWorkspaceControlError("not_found", "Workspace not found");
  }

  if (membership.role !== "owner" && membership.role !== "admin") {
    throw new LocalWorkspaceControlError("forbidden", "Only owners/admins can update workspace settings");
  }

  await database.run("UPDATE workspaces SET name = $1 WHERE id = $2", input.name, input.workspaceId);

  return { workspace_id: input.workspaceId, name: input.name };
}

type SetWorkspaceSourceRetentionResult = { workspace_id: string; source_retention_disabled: boolean };

async function setWorkspaceSourceRetention(
  database: PostgresDatabase,
  input: { workspaceId: string; userId: string; disabled: boolean },
): Promise<SetWorkspaceSourceRetentionResult> {
  const membership = await getMembership(database, input.workspaceId, input.userId);

  if (!membership) throw new LocalWorkspaceControlError("not_found", "Workspace not found");

  if (membership.role !== "owner" && membership.role !== "admin") {
    throw new LocalWorkspaceControlError("forbidden", "Only owners/admins can update workspace settings");
  }

  await database.run("UPDATE workspaces SET source_retention_disabled = $1 WHERE id = $2", Number(input.disabled), input.workspaceId);

  return { workspace_id: input.workspaceId, source_retention_disabled: input.disabled };
}

type RotateApiKeyResult = { workspace_id: string; api_key: string; has_api_key: true; rotated_at: string };

async function rotateApiKey(database: PostgresDatabase, input: { workspaceId: string; userId: string }): Promise<RotateApiKeyResult> {
  await requireManager(database, input.workspaceId, input.userId, "Only owners/admins can rotate workspace API keys");
  const apiKey = newId("key");
  const rotatedAt = nowIso();
  await database.run("UPDATE workspaces SET api_key_hash = $1 WHERE id = $2", hashApiKey(apiKey), input.workspaceId);

  return { workspace_id: input.workspaceId, api_key: apiKey, has_api_key: true, rotated_at: rotatedAt };
}

async function deleteWorkspace(database: PostgresDatabase, input: { workspaceId: string; userId: string; enqueueDeletion?: boolean }): Promise<void> {
  await assertWorkspaceDeletion(database, input);

  if (input.enqueueDeletion) {
    await recordWorkspaceDeletionIntent(database, input.workspaceId);
  }

  await revokeWorkspaceForDeletion(database, input);
}

async function recordWorkspaceDeletionIntent(tx: PostgresDatabase, workspaceId: string) {
  // Serialize the intent with late writes that hold a Workspace key-share lock.
  await tx.get("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", workspaceId);
  await tx.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at) VALUES ($1, $2) ON CONFLICT DO NOTHING", workspaceId, nowIso());
}

async function revokeWorkspaceForDeletion(database: PostgresDatabase, input: { workspaceId: string }): Promise<boolean> {
  if (!await database.get("SELECT 1 FROM workspaces WHERE id = $1 LIMIT 1", input.workspaceId)) {
    return false;
  }

  return await database.run("DELETE FROM workspaces WHERE id = $1", input.workspaceId) > 0;
}

async function assertWorkspaceDeletion(database: PostgresDatabase, input: { workspaceId: string; userId: string }): Promise<void> {
  const membership = await getMembership(database, input.workspaceId, input.userId);

  if (!membership) {
    throw new LocalWorkspaceControlError("not_found", "Workspace not found");
  }

  if (membership.role !== "owner") {
    throw new LocalWorkspaceControlError("forbidden", "Only owners can delete workspaces");
  }

  const count = Number(
    (await database.get<{ count: number }>("SELECT COUNT(*)::integer AS count FROM list_user_workspaces($1)", input.userId))!.count,
  );

  if (count <= 1) {
    throw new LocalWorkspaceControlError("last_workspace", "You cannot delete your only workspace");
  }
}

async function listMembershipWorkspaces(database: PostgresDatabase, userId: string): Promise<LocalWorkspace[]> {
  const rows = await database.all<WorkspaceRow<LocalWorkspace>>("SELECT * FROM list_user_workspaces($1)", userId);

  return rows.map(withApiKeyFlag);
}

async function getMembership(
  database: PostgresDatabase,
  workspaceId: string,
  userId: string,
): Promise<{ role: WorkspaceRole } | null> {
  return await database.get<{ role: WorkspaceRole }>("SELECT role FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2 LIMIT 1", workspaceId, userId);
}

async function requireManager(database: PostgresDatabase, workspaceId: string, userId: string, message: string): Promise<void> {
  const membership = await getMembership(database, workspaceId, userId);

  if (membership?.role !== "owner" && membership?.role !== "admin") {
    throw new LocalWorkspaceControlError("forbidden", message);
  }
}

/** Stored retention is a numeric flag. */
type WorkspaceFlags = { has_api_key: boolean; source_retention_disabled: boolean };

type WorkspaceRow<T extends WorkspaceFlags> = Omit<T, keyof WorkspaceFlags> & {
  has_api_key: number;
  source_retention_disabled: number;
};

function withApiKeyFlag<T extends WorkspaceFlags>(row: WorkspaceRow<T>): T {
  // SAFETY: WorkspaceRow preserves every T property except the API-key and retention flags, which are converted back to their declared boolean fields here.
  return {
    ...row,
    has_api_key: Boolean(row.has_api_key),
    source_retention_disabled: Boolean(row.source_retention_disabled),
  } as T;
}

function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

function normalizedUserName(value: string | null | undefined): string {
  return value?.trim() || "New";
}

const MEMBERSHIP_WORKSPACE_SELECT = `
  SELECT w.id, w.name, w.created_at, w.max_source_file_bytes, w.source_retention_disabled, w.api_key_hash IS NOT NULL AS has_api_key, m.role
  FROM workspaces w
  JOIN workspace_memberships m ON m.workspace_id = w.id`;

async function refreshInvitation(database: PostgresDatabase, input: { workspaceId: string; invitationId: string; userId: string }): Promise<WorkspaceInvitationRow> {
  const invitation = (await listWorkspaceInvitations(database, input)).find((item) => item.id === input.invitationId);

  if (!invitation) throw new LocalWorkspaceControlError("not_found", "Invitation not found");

  const conflict = await hasAvailableWorkspaceInvitation(database, invitation.email, {
    workspaceId: input.workspaceId,
    excludingInvitationId: invitation.id,
  });

  if (conflict) throw new LocalWorkspaceControlError("invite_exists", "A pending invitation already exists for this user");

  invitation.expires_at = new Date(Date.now() + INVITATION_TTL_MS).toISOString();
  invitation.updated_at = nowIso();
  await database.run("UPDATE workspace_invitations SET expires_at = $1, updated_at = $2 WHERE id = $3", invitation.expires_at, invitation.updated_at, invitation.id);

  return invitation;
}

export function invitationEmailResendPolicy(
  attempts: readonly Pick<InvitationEmailAttempt, "trigger" | "outcome" | "attempted_at">[],
  now: number,
) {
  let resends = 0;
  let latestAttemptAt: string | undefined;

  for (const attempt of attempts) {
    if (attempt.outcome === "rate_limited") continue;

    if (attempt.trigger === "resend") resends++;

    if (latestAttemptAt === undefined || attempt.attempted_at > latestAttemptAt) {
      latestAttemptAt = attempt.attempted_at;
    }
  }

  const remainingResends = Math.max(0, INVITATION_EMAIL_RESEND_LIMIT - resends);
  const cooldownEndsAt = latestAttemptAt === undefined ? null : Date.parse(latestAttemptAt) + INVITATION_EMAIL_RESEND_COOLDOWN_MS;
  const availableAt = remainingResends > 0 && cooldownEndsAt !== null && cooldownEndsAt > now ? cooldownEndsAt : null;

  return { remainingResends, availableAt };
}

async function invitationEmailFields(database: PostgresDatabase, invitation: WorkspaceInvitationRow, baseURL: string): Promise<LocalWorkspaceInvitation> {
  const attempts = await database.all<InvitationEmailAttempt>("SELECT * FROM workspace_invitation_email_attempts WHERE invitation_id = $1 ORDER BY attempted_at DESC", invitation.id);
  const successful = attempts.find((attempt) => attempt.outcome === "sent" || attempt.outcome === "captured");
  const now = Date.now();
  const { remainingResends, availableAt } = invitationEmailResendPolicy(attempts, now);
  const url = new URL(`/invitations/${invitation.id}`, baseURL);
  url.searchParams.set("email", invitation.email);

  return {
    ...invitation,
    invite_url: url.href,
    expired: Date.parse(invitation.expires_at) <= now,
    email_last_sent_at: successful?.attempted_at ?? null,
    email_resends_remaining: remainingResends,
    email_resend_available_at: availableAt === null ? null : new Date(availableAt).toISOString(),
  };
}
