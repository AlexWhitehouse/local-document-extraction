import { type SQLQueryBindings, Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { createLocalAccountAccess } from "./localAccountAccess";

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
  role: "owner" | "admin" | "member";
};

export type CreatedLocalWorkspace = {
  workspace_id: string;
  has_api_key: false;
  name: string;
  role: "owner";
  created_at: string;
};

export type LocalApiKeyWorkspace = Omit<LocalWorkspace, "role">;

export type LocalWorkspaceInvitation = {
  id: string;
  workspace_id: string;
  workspace_name: string;
  email: string;
  role: "admin" | "member";
  status: "pending";
  inviter_user_id: string;
  inviter_name: string | null;
  inviter_email: string;
  inviter_display: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  invite_url: string;
  expired: boolean;
  email_last_sent_at: string | null;
  email_resends_remaining: number;
  email_resend_available_at: string | null;
};

type WorkspaceInvitationRow = Omit<LocalWorkspaceInvitation,
  "invite_url" | "expired" | "email_last_sent_at" | "email_resends_remaining" | "email_resend_available_at"
>;

export type LocalWorkspaceMember = {
  user_id: string;
  name: string;
  email: string;
  role: "owner" | "admin" | "member";
};

export type LocalWorkspaceMemberAction = "remove_user" | "make_admin" | "make_member" | "make_owner";

export type LocalWorkspaceMemberActionResult = {
  workspace_id: string;
  user_id: string;
  action: LocalWorkspaceMemberAction;
  role: "owner" | "admin" | "member" | null;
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
  invitationEmailAttempts(invitationId: string, workspaceId: string, actorUserId: string, recentCutoffMs: number): InvitationEmailAttempt[];
  recordInvitationEmailAttempt(input: InvitationEmailAttempt): void;
  refreshInvitation(input: { workspaceId: string; invitationId: string; userId: string }): LocalWorkspaceInvitation;
  canCreateWorkspaces(userId: string): boolean;
  acceptInvitation(input: { invitationId: string; userId: string; userEmail: string }): {
    ok: true;
    workspace_id: string;
    role: "owner" | "admin" | "member";
  };
  applyWorkspaceMemberAction(input: {
    workspaceId: string;
    actorUserId: string;
    targetUserId: string;
    action: string;
  }): LocalWorkspaceMemberActionResult;
  assertWorkspaceDeletion(input: { workspaceId: string; userId: string }): void;
  authorizeApiKey(input: { apiKey: string }): LocalApiKeyWorkspace | null;
  createInvitation(input: {
    workspaceId: string;
    inviterUserId: string;
    email: string;
    role?: string;
  }): LocalWorkspaceInvitation;
  cancelInvitation(input: { workspaceId: string; invitationId: string; userId: string }): {
    ok: true;
    invitation_id: string;
    status: "cancelled";
  };
  completeWorkspaceDeletionIntent(input: { workspaceId: string }): void;
  declineInvitation(input: { invitationId: string; userEmail: string }): {
    ok: true;
    invitation_id: string;
    status: "cancelled";
  };
  completeStarterTemplateBootstrap(input: { workspaceId: string }): void;
  createWorkspace(input: { userId: string; name?: string }): CreatedLocalWorkspace;
  deleteWorkspace(input: { workspaceId: string; userId: string }): void;
  revokeWorkspaceForDeletion(input: { workspaceId: string }): boolean;
  getAcceptedWorkspaceContext(input: { workspaceId: string; userId: string }): LocalWorkspace | null;
  hasPendingStarterTemplateBootstrap(input: { workspaceId: string }): boolean;
  listPendingInvitations(input: { email: string }): LocalWorkspaceInvitation[];
  leaveWorkspace(input: { workspaceId: string; userId: string; userName?: string | null }): LocalWorkspaceLeaveResult;
  listWorkspaceInvitations(input: { workspaceId: string; userId: string }): LocalWorkspaceInvitation[];
  listWorkspaceUsers(input: { workspaceId: string; userId: string }): LocalWorkspaceMember[];
  listWorkspaceDeletionIntents(): string[];
  recordWorkspaceDeletionIntent(input: { workspaceId: string }): void;
  listAcceptedWorkspaces(input: { userId: string; userName?: string | null }): LocalWorkspace[];
  renameWorkspace(input: { workspaceId: string; userId: string; name: string }): { workspace_id: string; name: string };
  setWorkspaceSourceRetention(input: { workspaceId: string; userId: string; disabled: boolean }): {
    workspace_id: string;
    source_retention_disabled: boolean;
  };
  rotateApiKey(input: { workspaceId: string; userId: string }): {
    workspace_id: string;
    api_key: string;
    has_api_key: true;
    rotated_at: string;
  };
  workspaceExists(input: { workspaceId: string }): boolean;
};

export function createLocalWorkspaceControl(database: Database, settings: { signupEnabled?: boolean; adminEmails?: string[]; baseURL?: string } = {}): LocalWorkspaceControl {
  const access = createLocalAccountAccess(database, settings);
  database.exec("PRAGMA foreign_keys = ON;");
  database.exec(CONTROL_SCHEMA);
  ensureControlSchemaColumns(database);

  const decorate = (invitation: WorkspaceInvitationRow) => invitationEmailFields(database, invitation, settings.baseURL ?? "http://127.0.0.1:8787");

  return {
    invitationEmailAttempts: (invitationId, workspaceId, actorUserId, recentCutoffMs) => {
      const cutoff = new Date(recentCutoffMs).toISOString();

      return database.query<InvitationEmailAttempt, SQLQueryBindings[]>(`
        SELECT * FROM workspace_invitation_email_attempts
        WHERE invitation_id = ? OR (workspace_id = ? AND attempted_at > ?) OR (actor_user_id = ? AND attempted_at > ?)
        ORDER BY attempted_at
      `).all(invitationId, workspaceId, cutoff, actorUserId, cutoff);
    },
    recordInvitationEmailAttempt: (input) => {
      database.query("DELETE FROM workspace_invitation_email_attempts WHERE id IN (SELECT id FROM workspace_invitation_email_attempts WHERE attempted_at < ? ORDER BY attempted_at LIMIT 500)").run(new Date(Date.now() - INVITATION_EMAIL_ATTEMPT_RETENTION_MS).toISOString());
      database.query("INSERT INTO workspace_invitation_email_attempts (id, workspace_id, invitation_id, actor_user_id, trigger, outcome, attempted_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET outcome = excluded.outcome").run(input.id, input.workspace_id, input.invitation_id, input.actor_user_id, input.trigger, input.outcome, input.attempted_at);
    },
    refreshInvitation: (input) => decorate(refreshInvitation(database, input)),
    canCreateWorkspaces: access.canCreateWorkspaces,
    acceptInvitation: (input) => acceptInvitation(database, input),
    applyWorkspaceMemberAction: (input) => applyWorkspaceMemberAction(database, input),
    assertWorkspaceDeletion: (input) => assertWorkspaceDeletion(database, input),
    authorizeApiKey: (input) => authorizeApiKey(database, input),
    createInvitation: (input) => decorate(createInvitation(database, input)),
    cancelInvitation: (input) => cancelInvitation(database, input),
    completeWorkspaceDeletionIntent: (input) => {
      database.query("DELETE FROM workspace_deletion_intents WHERE workspace_id = ?").run(input.workspaceId);
    },
    declineInvitation: (input) => declineInvitation(database, input),
    completeStarterTemplateBootstrap: (input) => {
      database.query("DELETE FROM workspace_product_bootstraps WHERE workspace_id = ?").run(input.workspaceId);
    },
    createWorkspace: (input) => {
      if (!access.canCreateWorkspaces(input.userId)) throw new LocalWorkspaceControlError("workspace_creation_restricted", "Only installation admins can create workspaces.");

      return createWorkspace(database, input);
    },
    deleteWorkspace: (input) => deleteWorkspace(database, input),
    revokeWorkspaceForDeletion: (input) => revokeWorkspaceForDeletion(database, input),
    getAcceptedWorkspaceContext: (input) => getAcceptedWorkspaceContext(database, input),
    hasPendingStarterTemplateBootstrap: (input) =>
      Boolean(
        database
          .query("SELECT 1 FROM workspace_product_bootstraps WHERE workspace_id = ? LIMIT 1")
          .get(input.workspaceId),
      ),
    listPendingInvitations: (input) => listPendingInvitations(database, input).map(decorate),
    leaveWorkspace: (input) => leaveWorkspace(database, input, access.canCreateWorkspaces(input.userId)),
    listWorkspaceInvitations: (input) => listWorkspaceInvitations(database, input).map(decorate),
    listWorkspaceUsers: (input) => listWorkspaceUsers(database, input),
    listWorkspaceDeletionIntents: () =>
      database
        .query<{ workspace_id: string }, SQLQueryBindings[]>(
          "SELECT workspace_id FROM workspace_deletion_intents ORDER BY requested_at ASC, workspace_id ASC",
        )
        .all()
        .map((row) => row.workspace_id),
    recordWorkspaceDeletionIntent: (input) => {
      database
        .query("INSERT OR IGNORE INTO workspace_deletion_intents (workspace_id, requested_at) VALUES (?, ?)")
        .run(input.workspaceId, nowIso());
    },
    listAcceptedWorkspaces: (input) => {
      if (access.canCreateWorkspaces(input.userId)) return listAcceptedWorkspaces(database, input);

      return database.transaction(() => {
        const existing = listMembershipWorkspaces(database, input.userId);

        if (existing.length) return existing;
        const user = database.query<{ email: string }, [string]>("SELECT email FROM user WHERE id = ?").get(input.userId);

        if (user) {
          for (const invitation of listPendingInvitations(database, { email: user.email })) {
            acceptInvitation(database, { invitationId: invitation.id, userId: input.userId, userEmail: user.email });
          }
        }

        return listMembershipWorkspaces(database, input.userId);
      }).immediate();
    },
    renameWorkspace: (input) => renameWorkspace(database, input),
    setWorkspaceSourceRetention: (input) => setWorkspaceSourceRetention(database, input),
    rotateApiKey: (input) => rotateApiKey(database, input),
    workspaceExists: (input) =>
      Boolean(database.query("SELECT 1 FROM workspaces WHERE id = ? LIMIT 1").get(input.workspaceId)),
  };
}

type CancelInvitationResult = { ok: true; invitation_id: string; status: "cancelled" };

function cancelInvitation(
  database: Database,
  input: { workspaceId: string; invitationId: string; userId: string },
): CancelInvitationResult {
  requireManager(database, input.workspaceId, input.userId, "Only owners/admins can manage invitations");

  const invitation = database
    .query("SELECT id FROM workspace_invitations WHERE id = ? AND workspace_id = ? AND status = 'pending' LIMIT 1")
    .get(input.invitationId, input.workspaceId);

  if (!invitation) throw new LocalWorkspaceControlError("not_found", "Invitation not found");
  database
    .query("UPDATE workspace_invitations SET status = 'cancelled', updated_at = ? WHERE id = ?")
    .run(nowIso(), input.invitationId);

  return { ok: true, invitation_id: input.invitationId, status: "cancelled" };
}

type DeclineInvitationResult = { ok: true; invitation_id: string; status: "cancelled" };

function declineInvitation(
  database: Database,
  input: { invitationId: string; userEmail: string },
): DeclineInvitationResult {
  const invitation = database
    .query<{ id: string; email: string; status: string }, SQLQueryBindings[]>(
      "SELECT id, email, status FROM workspace_invitations WHERE id = ? LIMIT 1",
    )
    .get(input.invitationId);

  if (!invitation || invitation.status !== "pending")
    throw new LocalWorkspaceControlError("not_found", "Invitation not found");

  if (normalizeEmail(invitation.email) !== normalizeEmail(input.userEmail))
    throw new LocalWorkspaceControlError("forbidden", "This invitation is for a different email address");
  database
    .query("UPDATE workspace_invitations SET status = 'cancelled', updated_at = ? WHERE id = ?")
    .run(nowIso(), input.invitationId);

  return { ok: true, invitation_id: input.invitationId, status: "cancelled" };
}

type AcceptInvitationResult = { ok: true; workspace_id: string; role: "owner" | "admin" | "member" };

function acceptInvitation(
  database: Database,
  input: { invitationId: string; userId: string; userEmail: string },
): AcceptInvitationResult {
  const invitation = database
    .query<
      { workspace_id: string; email: string; role: "admin" | "member"; status: string; expires_at: string },
      SQLQueryBindings[]
    >(
      `SELECT id, workspace_id, email, role, status, expires_at
     FROM workspace_invitations WHERE id = ? LIMIT 1`,
    )
    .get(input.invitationId);

  if (!invitation || invitation.status !== "pending") {
    throw new LocalWorkspaceControlError("not_found", "Invitation not found");
  }

  if (
    normalizeEmail(invitation.email) !== normalizeEmail(input.userEmail) ||
    Date.parse(invitation.expires_at) <= Date.now()
  ) {
    throw new LocalWorkspaceControlError("forbidden", "This invitation is not available");
  }

  const now = nowIso();
  const existingMembership = getMembership(database, invitation.workspace_id, input.userId);

  const accept = database.transaction(() => {
    if (!existingMembership) {
      database
        .query(
          `INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?)`,
        )
        .run(invitation.workspace_id, input.userId, invitation.role, now);
    }

    database
      .query(
        `UPDATE workspace_invitations SET status = 'accepted', accepted_by_user_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(input.userId, now, input.invitationId);
  });

  accept();

  return { ok: true, workspace_id: invitation.workspace_id, role: existingMembership?.role ?? invitation.role };
}

function createInvitation(
  database: Database,
  input: { workspaceId: string; inviterUserId: string; email: string; role?: string },
): WorkspaceInvitationRow {
  requireManager(database, input.workspaceId, input.inviterUserId, "Only owners/admins can invite users");
  const email = normalizeEmail(input.email);

  if (!email) {
    throw new LocalWorkspaceControlError("not_found", "Invitation email is required");
  }

  const existingMember = database
    .query(
      `SELECT 1 FROM workspace_memberships m JOIN user u ON u.id = m.user_id
     WHERE m.workspace_id = ? AND lower(u.email) = ? LIMIT 1`,
    )
    .get(input.workspaceId, email);

  const existingInvitation = database
    .query(
      "SELECT 1 FROM workspace_invitations WHERE workspace_id = ? AND email = ? AND status = 'pending' AND expires_at > ? LIMIT 1",
    )
    .get(input.workspaceId, email, nowIso());

  if (existingMember || existingInvitation) {
    throw new LocalWorkspaceControlError("invite_exists", "A pending invitation already exists for this user");
  }

  database.query("UPDATE workspace_invitations SET status = 'cancelled', updated_at = ? WHERE workspace_id = ? AND email = ? AND status = 'pending' AND expires_at <= ?").run(nowIso(), input.workspaceId, email, nowIso());

  const id = newId("invite");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS).toISOString();
  const role = input.role === "admin" ? "admin" : "member";
  database
    .query(
      `INSERT INTO workspace_invitations (id, workspace_id, email, role, status, invited_by_user_id, accepted_by_user_id, created_at, updated_at, expires_at)
     VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?, ?, ?)`,
    )
    .run(id, input.workspaceId, email, role, input.inviterUserId, createdAt, createdAt, expiresAt);

  return database
    .query<WorkspaceInvitationRow, SQLQueryBindings[]>(INVITATION_SELECT + " WHERE i.id = ? LIMIT 1")
    .get(id)!;
}

function listPendingInvitations(database: Database, input: { email: string }): WorkspaceInvitationRow[] {
  return database
    .query<WorkspaceInvitationRow, SQLQueryBindings[]>(
      INVITATION_SELECT + " WHERE i.email = ? AND i.status = 'pending' AND i.expires_at > ? ORDER BY i.updated_at DESC",
    )
    .all(normalizeEmail(input.email), nowIso());
}

function listWorkspaceInvitations(
  database: Database,
  input: { workspaceId: string; userId: string },
): WorkspaceInvitationRow[] {
  requireManager(database, input.workspaceId, input.userId, "Only owners/admins can manage invitations");

  return database
    .query<WorkspaceInvitationRow, SQLQueryBindings[]>(
      INVITATION_SELECT +
        " WHERE i.workspace_id = ? AND i.status = 'pending' ORDER BY i.updated_at DESC",
    )
    .all(input.workspaceId);
}

function leaveWorkspace(
  database: Database,
  input: { workspaceId: string; userId: string; userName?: string | null },
  canCreateWorkspaces: boolean,
): LocalWorkspaceLeaveResult {
  const leave = database.transaction(() => {
    const membership = getMembership(database, input.workspaceId, input.userId);

    if (!membership) {
      throw new LocalWorkspaceControlError("not_found", "Workspace not found");
    }

    if (membership.role === "owner") {
      throw new LocalWorkspaceControlError("forbidden", "Workspace owners cannot leave their workspace");
    }

    const acceptedWorkspaces = listMembershipWorkspaces(database, input.userId);

    if (acceptedWorkspaces.length <= 1 && !canCreateWorkspaces) {
      throw new LocalWorkspaceControlError("last_workspace", "You cannot leave your last workspace. Ask a workspace admin for an invitation to another workspace.");
    }

    const replacementWorkspace =
      acceptedWorkspaces.length <= 1
        ? createWorkspaceRecord(database, {
            userId: input.userId,
            name: `${normalizedUserName(input.userName)} Workspace`,
            bootstrapProductData: true,
          })
        : null;

    database
      .query("DELETE FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?")
      .run(input.workspaceId, input.userId);

    const nextWorkspace = replacementWorkspace
      ? getAcceptedWorkspaceContext(database, {
          workspaceId: replacementWorkspace.workspace_id,
          userId: input.userId,
        })!
      : listMembershipWorkspaces(database, input.userId)[0]!;

    const result: LocalWorkspaceLeaveResult = {
      ok: true,
      workspace_id: input.workspaceId,
      next_workspace: nextWorkspace,
    };

    if (replacementWorkspace) result.replacement_workspace = replacementWorkspace;

    return result;
  });

  return leave();
}

function listWorkspaceUsers(
  database: Database,
  input: { workspaceId: string; userId: string },
): LocalWorkspaceMember[] {
  if (!getMembership(database, input.workspaceId, input.userId)) {
    throw new LocalWorkspaceControlError("forbidden", "You do not have access to this workspace");
  }

  return database
    .query<LocalWorkspaceMember, SQLQueryBindings[]>(
      `SELECT m.user_id, u.name, u.email, m.role
     FROM workspace_memberships m
     JOIN user u ON u.id = m.user_id
     WHERE m.workspace_id = ?
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END ASC,
              m.created_at ASC,
              m.user_id ASC`,
    )
    .all(input.workspaceId);
}

function applyWorkspaceMemberAction(
  database: Database,
  input: { workspaceId: string; actorUserId: string; targetUserId: string; action: string },
): LocalWorkspaceMemberActionResult {
  const action = input.action;

  if (action !== "remove_user" && action !== "make_admin" && action !== "make_member" && action !== "make_owner") {
    throw new LocalWorkspaceControlError("forbidden", "Workspace member action is not permitted");
  }

  const apply = database.transaction((): LocalWorkspaceMemberActionResult => {
    const actor = getMembership(database, input.workspaceId, input.actorUserId);

    if (!actor || input.actorUserId === input.targetUserId) {
      throw new LocalWorkspaceControlError("forbidden", "Workspace member action is not permitted");
    }

    const target = getMembership(database, input.workspaceId, input.targetUserId);

    if (!target) {
      throw new LocalWorkspaceControlError("not_found", "Workspace member not found");
    }

    if (
      action === "remove_user" &&
      target.role !== "owner" &&
      (actor.role === "owner" || (actor.role === "admin" && target.role === "member"))
    ) {
      database
        .query("DELETE FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?")
        .run(input.workspaceId, input.targetUserId);

      return { workspace_id: input.workspaceId, user_id: input.targetUserId, action, role: null };
    }

    if (action === "make_admin" && actor.role === "owner" && target.role === "member") {
      database
        .query("UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = ? AND user_id = ?")
        .run(input.workspaceId, input.targetUserId);

      return { workspace_id: input.workspaceId, user_id: input.targetUserId, action, role: "admin" as const };
    }

    // Only the owner changes admin authority. Owners are demoted only by transferring ownership.
    if (action === "make_member" && actor.role === "owner" && target.role === "admin") {
      database
        .query("UPDATE workspace_memberships SET role = 'member' WHERE workspace_id = ? AND user_id = ?")
        .run(input.workspaceId, input.targetUserId);

      return { workspace_id: input.workspaceId, user_id: input.targetUserId, action, role: "member" as const };
    }

    if (action === "make_owner" && actor.role === "owner" && target.role !== "owner") {
      database
        .query("UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = ? AND user_id = ?")
        .run(input.workspaceId, input.actorUserId);
      database
        .query("UPDATE workspace_memberships SET role = 'owner' WHERE workspace_id = ? AND user_id = ?")
        .run(input.workspaceId, input.targetUserId);

      return { workspace_id: input.workspaceId, user_id: input.targetUserId, action, role: "owner" as const };
    }

    throw new LocalWorkspaceControlError("forbidden", "Workspace member action is not permitted");
  });

  return apply();
}

function authorizeApiKey(database: Database, input: { apiKey: string }): LocalApiKeyWorkspace | null {
  const row = database
    .query<WorkspaceRow<LocalApiKeyWorkspace>, SQLQueryBindings[]>(
      `SELECT id, name, created_at, max_source_file_bytes, source_retention_disabled, api_key_hash IS NOT NULL AS has_api_key
     FROM workspaces
     WHERE api_key_hash = ?
     LIMIT 1`,
    )
    .get(hashApiKey(input.apiKey));

  return row && withApiKeyFlag(row);
}

function listAcceptedWorkspaces(
  database: Database,
  input: { userId: string; userName?: string | null },
): LocalWorkspace[] {
  const workspaces = listMembershipWorkspaces(database, input.userId);

  if (workspaces.length > 0) {
    return workspaces;
  }

  createWorkspace(database, {
    userId: input.userId,
    name: `${normalizedUserName(input.userName)} Workspace`,
    bootstrapProductData: true,
  });

  return listMembershipWorkspaces(database, input.userId);
}

function createWorkspace(
  database: Database,
  input: { userId: string; name?: string; bootstrapProductData?: boolean },
): CreatedLocalWorkspace {
  const create = database.transaction(() => createWorkspaceRecord(database, input));

  return create();
}

function createWorkspaceRecord(
  database: Database,
  input: { userId: string; name?: string; bootstrapProductData?: boolean },
): CreatedLocalWorkspace {
  const workspaceId = newId("workspace");
  const createdAt = nowIso();
  const name = input.name?.trim() || "New Workspace";
  database
    .query(
      `INSERT INTO workspaces (id, name, created_at, created_by_user_id, api_key_hash, max_source_file_bytes)
     VALUES (?, ?, ?, ?, NULL, NULL)`,
    )
    .run(workspaceId, name, createdAt, input.userId);
  database
    .query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at)
     VALUES (?, ?, 'owner', ?)`,
    )
    .run(workspaceId, input.userId, createdAt);

  if (input.bootstrapProductData) {
    database
      .query(
        `INSERT INTO workspace_product_bootstraps (workspace_id, created_at)
       VALUES (?, ?)`,
      )
      .run(workspaceId, createdAt);
  }

  return {
    workspace_id: workspaceId,
    has_api_key: false,
    name,
    role: "owner",
    created_at: createdAt,
  };
}

function getAcceptedWorkspaceContext(
  database: Database,
  input: { workspaceId: string; userId: string },
): LocalWorkspace | null {
  const row = database
    .query<WorkspaceRow<LocalWorkspace>, SQLQueryBindings[]>(
      `${MEMBERSHIP_WORKSPACE_SELECT} WHERE w.id = ? AND m.user_id = ? LIMIT 1`,
    )
    .get(input.workspaceId, input.userId);

  return row && withApiKeyFlag(row);
}

type RenameWorkspaceResult = { workspace_id: string; name: string };

function renameWorkspace(
  database: Database,
  input: { workspaceId: string; userId: string; name: string },
): RenameWorkspaceResult {
  const membership = getMembership(database, input.workspaceId, input.userId);

  if (!membership) {
    throw new LocalWorkspaceControlError("not_found", "Workspace not found");
  }

  if (membership.role !== "owner" && membership.role !== "admin") {
    throw new LocalWorkspaceControlError("forbidden", "Only owners/admins can update workspace settings");
  }

  database.query("UPDATE workspaces SET name = ? WHERE id = ?").run(input.name, input.workspaceId);

  return { workspace_id: input.workspaceId, name: input.name };
}

type SetWorkspaceSourceRetentionResult = { workspace_id: string; source_retention_disabled: boolean };

function setWorkspaceSourceRetention(
  database: Database,
  input: { workspaceId: string; userId: string; disabled: boolean },
): SetWorkspaceSourceRetentionResult {
  const membership = getMembership(database, input.workspaceId, input.userId);

  if (!membership) throw new LocalWorkspaceControlError("not_found", "Workspace not found");

  if (membership.role !== "owner" && membership.role !== "admin") {
    throw new LocalWorkspaceControlError("forbidden", "Only owners/admins can update workspace settings");
  }

  database
    .query("UPDATE workspaces SET source_retention_disabled = ? WHERE id = ?")
    .run(Number(input.disabled), input.workspaceId);

  return { workspace_id: input.workspaceId, source_retention_disabled: input.disabled };
}

type RotateApiKeyResult = { workspace_id: string; api_key: string; has_api_key: true; rotated_at: string };

function rotateApiKey(database: Database, input: { workspaceId: string; userId: string }): RotateApiKeyResult {
  requireManager(database, input.workspaceId, input.userId, "Only owners/admins can rotate workspace API keys");
  const apiKey = newId("key");
  const rotatedAt = nowIso();
  database.query("UPDATE workspaces SET api_key_hash = ? WHERE id = ?").run(hashApiKey(apiKey), input.workspaceId);

  return { workspace_id: input.workspaceId, api_key: apiKey, has_api_key: true, rotated_at: rotatedAt };
}

function deleteWorkspace(database: Database, input: { workspaceId: string; userId: string }): void {
  assertWorkspaceDeletion(database, input);
  revokeWorkspaceForDeletion(database, input);
}

function revokeWorkspaceForDeletion(database: Database, input: { workspaceId: string }): boolean {
  if (!database.query("SELECT 1 FROM workspaces WHERE id = ? LIMIT 1").get(input.workspaceId)) {
    return false;
  }

  return database.query("DELETE FROM workspaces WHERE id = ?").run(input.workspaceId).changes > 0;
}

function assertWorkspaceDeletion(database: Database, input: { workspaceId: string; userId: string }): void {
  const membership = getMembership(database, input.workspaceId, input.userId);

  if (!membership) {
    throw new LocalWorkspaceControlError("not_found", "Workspace not found");
  }

  if (membership.role !== "owner") {
    throw new LocalWorkspaceControlError("forbidden", "Only owners can delete workspaces");
  }

  const count = Number(
    database
      .query<{ count: number }, SQLQueryBindings[]>(
        "SELECT COUNT(*) AS count FROM workspace_memberships WHERE user_id = ?",
      )
      .get(input.userId)!.count,
  );

  if (count <= 1) {
    throw new LocalWorkspaceControlError("last_workspace", "You cannot delete your only workspace");
  }
}

function listMembershipWorkspaces(database: Database, userId: string): LocalWorkspace[] {
  const rows = database
    .query<WorkspaceRow<LocalWorkspace>, SQLQueryBindings[]>(
      `${MEMBERSHIP_WORKSPACE_SELECT} WHERE m.user_id = ? ORDER BY w.created_at DESC`,
    )
    .all(userId);

  return rows.map(withApiKeyFlag);
}

function getMembership(
  database: Database,
  workspaceId: string,
  userId: string,
): { role: "owner" | "admin" | "member" } | null {
  return database
    .query<{ role: "owner" | "admin" | "member" }, SQLQueryBindings[]>(
      "SELECT role FROM workspace_memberships WHERE workspace_id = ? AND user_id = ? LIMIT 1",
    )
    .get(workspaceId, userId);
}

function requireManager(database: Database, workspaceId: string, userId: string, message: string): void {
  const membership = getMembership(database, workspaceId, userId);

  if (membership?.role !== "owner" && membership?.role !== "admin") {
    throw new LocalWorkspaceControlError("forbidden", message);
  }
}

/** SQLite returns flags as 0/1. */
type WorkspaceFlags = { has_api_key: boolean; source_retention_disabled: boolean };

type WorkspaceRow<T extends WorkspaceFlags> = Omit<T, keyof WorkspaceFlags> & {
  has_api_key: number;
  source_retention_disabled: number;
};

function withApiKeyFlag<T extends WorkspaceFlags>(row: WorkspaceRow<T>): T {
  // SAFETY: WorkspaceRow preserves every T property except the two SQLite 0/1 flags, which are converted back to their declared boolean fields here.
  return {
    ...row,
    has_api_key: Boolean(row.has_api_key),
    source_retention_disabled: Boolean(row.source_retention_disabled),
  } as T;
}

function ensureControlSchemaColumns(database: Database): void {
  const columns = new Set(
    database
      .query<{ name: string }, SQLQueryBindings[]>("PRAGMA table_info(workspaces)")
      .all()
      .map((column) => column.name),
  );

  if (!columns.has("source_retention_disabled")) {
    database.exec(
      "ALTER TABLE workspaces ADD COLUMN source_retention_disabled INTEGER NOT NULL DEFAULT 0 CHECK (source_retention_disabled IN (0, 1))",
    );
  }
}

function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

function normalizedUserName(value: string | null | undefined): string {
  return value?.trim() || "New";
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

const MEMBERSHIP_WORKSPACE_SELECT = `
  SELECT w.id, w.name, w.created_at, w.max_source_file_bytes, w.source_retention_disabled, w.api_key_hash IS NOT NULL AS has_api_key, m.role
  FROM workspaces w
  JOIN workspace_memberships m ON m.workspace_id = w.id`;

const INVITATION_SELECT = `
  SELECT i.id, i.workspace_id, w.name AS workspace_name, i.email, i.role, i.status,
         i.invited_by_user_id AS inviter_user_id, u.name AS inviter_name, u.email AS inviter_email,
         COALESCE(NULLIF(u.name, ''), u.email) AS inviter_display,
         i.created_at, i.updated_at, i.expires_at
  FROM workspace_invitations i
  JOIN workspaces w ON w.id = i.workspace_id
  JOIN user u ON u.id = i.invited_by_user_id`;

const CONTROL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    api_key_hash TEXT UNIQUE,
    max_source_file_bytes INTEGER
  );

  CREATE TABLE IF NOT EXISTS workspace_memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_workspace_memberships_user
    ON workspace_memberships(user_id);

  CREATE TABLE IF NOT EXISTS workspace_product_bootstraps (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workspace_invitations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'cancelled', 'expired')),
    invited_by_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    accepted_by_user_id TEXT REFERENCES user(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_workspace_invitations_email_status
    ON workspace_invitations(email, status);
  CREATE INDEX IF NOT EXISTS idx_workspace_invitations_workspace_status
    ON workspace_invitations(workspace_id, status);

  CREATE TABLE IF NOT EXISTS workspace_invitation_email_attempts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    invitation_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK(trigger IN ('create', 'resend')),
    outcome TEXT NOT NULL CHECK(outcome IN ('sent', 'captured', 'failed', 'rate_limited')),
    attempted_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_invitation_email_time ON workspace_invitation_email_attempts(attempted_at);
  CREATE INDEX IF NOT EXISTS idx_invitation_email_invitation_time ON workspace_invitation_email_attempts(invitation_id, attempted_at);
  CREATE INDEX IF NOT EXISTS idx_invitation_email_actor_time ON workspace_invitation_email_attempts(actor_user_id, attempted_at);
  CREATE INDEX IF NOT EXISTS idx_invitation_email_workspace_time ON workspace_invitation_email_attempts(workspace_id, attempted_at);

  CREATE TABLE IF NOT EXISTS workspace_deletion_intents (
    workspace_id TEXT PRIMARY KEY,
    requested_at TEXT NOT NULL
  );
`;

function refreshInvitation(database: Database, input: { workspaceId: string; invitationId: string; userId: string }): WorkspaceInvitationRow {
  const invitation = listWorkspaceInvitations(database, input).find((item) => item.id === input.invitationId);

  if (!invitation) throw new LocalWorkspaceControlError("not_found", "Invitation not found");

  const conflict = database.query("SELECT 1 FROM workspace_invitations WHERE workspace_id = ? AND email = ? AND status = 'pending' AND expires_at > ? AND id != ?").get(input.workspaceId, invitation.email, nowIso(), invitation.id);

  if (conflict) throw new LocalWorkspaceControlError("invite_exists", "A pending invitation already exists for this user");

  invitation.expires_at = new Date(Date.now() + INVITATION_TTL_MS).toISOString();
  invitation.updated_at = nowIso();
  database.query("UPDATE workspace_invitations SET expires_at = ?, updated_at = ? WHERE id = ?").run(invitation.expires_at, invitation.updated_at, invitation.id);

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

function invitationEmailFields(database: Database, invitation: WorkspaceInvitationRow, baseURL: string): LocalWorkspaceInvitation {
  const attempts = database.query<InvitationEmailAttempt, SQLQueryBindings[]>("SELECT * FROM workspace_invitation_email_attempts WHERE invitation_id = ? ORDER BY attempted_at DESC").all(invitation.id);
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
