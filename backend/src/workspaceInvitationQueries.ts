import type { PostgresDatabase } from "./postgresConnection";

import { nowIso } from "./lib/ids";

export type WorkspaceInvitationRow = {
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
};

export const INVITATION_SELECT = `
  SELECT i.id, i.workspace_id, w.name AS workspace_name, i.email, i.role, i.status,
         i.invited_by_user_id AS inviter_user_id, u.name AS inviter_name, u.email AS inviter_email,
         COALESCE(NULLIF(u.name, ''), u.email) AS inviter_display,
         i.created_at, i.updated_at, i.expires_at
  FROM workspace_invitations i
  JOIN workspaces w ON w.id = i.workspace_id
  JOIN "user" u ON u.id = i.invited_by_user_id`;

const AVAILABLE_INVITATION_WHERE = "i.email = $1 AND i.status = 'pending' AND i.expires_at > $2";

export function normalizeInvitationEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The email matches the stored value. Normalize recipient input before calling. */
export async function hasAvailableWorkspaceInvitation(
  database: PostgresDatabase,
  email: string,
  scope?: { workspaceId: string; excludingInvitationId?: string },
): Promise<boolean> {
  if (!scope) return Boolean(await database.get("SELECT 1 FROM list_recipient_workspace_invitations($1, $2) LIMIT 1", email, nowIso()));
  let sql = `SELECT 1 FROM workspace_invitations i WHERE ${AVAILABLE_INVITATION_WHERE}`;
  const bindings = [email, nowIso()];

  sql += ` AND i.workspace_id = $${bindings.length + 1}`;
  bindings.push(scope.workspaceId);

  if (scope.excludingInvitationId !== undefined) {
    sql += ` AND i.id != $${bindings.length + 1}`;
    bindings.push(scope.excludingInvitationId);
  }

  return Boolean(await database.get(`${sql} LIMIT 1`, ...bindings));
}

export async function listAvailableWorkspaceInvitations(database: PostgresDatabase, email: string): Promise<WorkspaceInvitationRow[]> {
  const now = nowIso();
  const recipient = normalizeInvitationEmail(email);

  const matches = await database.all<{ id: string; workspace_id: string }>(
    "SELECT * FROM list_recipient_workspace_invitations($1, $2)", recipient, now,
  );

  const invitations: WorkspaceInvitationRow[] = [];

  for (const match of matches) {
    const invitation = await database.forWorkspace(match.workspace_id).get<WorkspaceInvitationRow>(
      `${INVITATION_SELECT} WHERE ${AVAILABLE_INVITATION_WHERE} AND i.id = $3`, recipient, now, match.id,
    );

    if (invitation) invitations.push(invitation);
  }

  return invitations;
}
