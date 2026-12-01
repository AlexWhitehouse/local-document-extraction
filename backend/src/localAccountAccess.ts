import type { PostgresDatabase } from "./postgresConnection";

import { hasAvailableWorkspaceInvitation, normalizeInvitationEmail } from "./workspaceInvitationQueries";

/** Installation access is independent of the account-management admin role. */
export function createLocalAccountAccess(database: PostgresDatabase, {
  signupEnabled = true,
  adminEmails = [],
}: { signupEnabled?: boolean; adminEmails?: string[] } = {}) {
  const configuredEmails = new Set(adminEmails.map((email) => email.trim().toLowerCase()));

  const isConfiguredAdminEmail = (email: string) => configuredEmails.has(email.trim().toLowerCase());

  const account = (userId: string) => database.get<{ email: string; role: string | null }>('SELECT email, role FROM "user" WHERE id = $1', userId);

  const hasPendingInvitation = async (email: string) =>
    await hasAvailableWorkspaceInvitation(database, normalizeInvitationEmail(email));

  return {
    isConfiguredAdminEmail,
    canRegister: async (email: string) => signupEnabled || isConfiguredAdminEmail(email) || await hasPendingInvitation(email),
    canCreateWorkspaces: async (userId: string) => {
      if (signupEnabled) return true;
      const user = await account(userId);

      return Boolean(user && (user.role === "admin" || isConfiguredAdminEmail(user.email)));
    },
    qualifies: async (userId: string, accountInTransaction?: { email: string; role: string | null }) => {
      if (signupEnabled) return true;
      const user = accountInTransaction ?? await account(userId);

      return Boolean(user && (
        user.role === "admin" || isConfiguredAdminEmail(user.email) || await hasPendingInvitation(user.email) ||
        (await database.get<{ has_workspace: boolean }>("SELECT user_has_workspace($1) AS has_workspace", userId))?.has_workspace
      ));
    },
  };
}
