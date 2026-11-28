export type WorkspaceRole = "owner" | "admin" | "member";

export const WORKSPACE_MEMBER_ACTIONS = ["remove_user", "make_admin", "make_member", "make_owner"] as const;

export type WorkspaceMemberAction = (typeof WORKSPACE_MEMBER_ACTIONS)[number];

type MemberActionDecision =
  | { action: WorkspaceMemberAction; role: WorkspaceRole | null }
  | Readonly<{ code: "forbidden" | "not_found"; message: string }>;

const forbidden = { code: "forbidden", message: "Workspace member action is not permitted" } as const;

export function evaluateWorkspaceMemberAction(input: {
  action: string;
  actorRole: WorkspaceRole | null;
  targetRole: WorkspaceRole | null;
  isSelf: boolean;
}): MemberActionDecision {
  const { actorRole, targetRole, isSelf } = input;
  const action = WORKSPACE_MEMBER_ACTIONS.find((candidate) => candidate === input.action);

  if (!action || !actorRole || isSelf) return forbidden;

  if (!targetRole) return { code: "not_found", message: "Workspace member not found" };

  if (targetRole !== "admin" && targetRole !== "member") return forbidden;

  switch (action) {
    case "remove_user":
      return actorRole === "owner" || (actorRole === "admin" && targetRole === "member") ? { action, role: null } : forbidden;
    case "make_admin":
      return actorRole === "owner" && targetRole === "member" ? { action, role: "admin" } : forbidden;
    case "make_member":
      return actorRole === "owner" && targetRole === "admin" ? { action, role: "member" } : forbidden;
    case "make_owner":
      return actorRole === "owner" ? { action, role: "owner" } : forbidden;
  }
}
