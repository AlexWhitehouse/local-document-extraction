import { createTestControlDatabase, type TestControlDatabase } from "./testing/controlDatabaseFixture";
import { expect, setSystemTime, test } from "bun:test";
import { createLocalAccountAccess } from "./localAccountAccess";
import { createLocalAuth } from "./localAuth";
import { createTestLocalApplication as createLocalApplication } from "./testing/localApplicationFixture";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { readUserResponse } from "./testing/responseFixture";

const origin = "http://127.0.0.1:8787";

const secret = "01234567890123456789012345678901";

function request(path: string, body?: Record<string, string>, cookie = "") {
  const init: RequestInit = {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", origin, cookie },
  };

  if (body) init.body = JSON.stringify(body);

  return new Request(`${origin}${path}`, init);
}

const cookies = (response: Response) => response.headers.getSetCookie().filter((value) => !value.includes("Max-Age=0")).map((value) => value.split(";")[0]).join("; ");

async function fixture(signupEnabled = false, requireEmailVerification = false, database?: TestControlDatabase) {
  database ??= await createTestControlDatabase();
  const adminEmails = [" ADMIN@example.org "];
  const links: string[] = [];

  const auth = await createLocalAuth({
    pool: database.pool, baseURL: origin, secret, adminEmails, signupEnabled, requireEmailVerification,
    mailSink: {
      capture: async (mail) => {
        const link = mail.text.match(/https?:\/\/\S+/)?.[0];

        if (link) links.push(link);
      },
    },
  });

  const control = createLocalWorkspaceControl(database, { signupEnabled, adminEmails });
  const application = createLocalApplication({ auth, workspaceControl: control });
  const signup = (email: string) => auth.handler(request("/api/auth/sign-up/email", { email, name: "Test", password: "Strong1!" }));
  const signin = (email: string) => auth.handler(request("/api/auth/sign-in/email", { email, password: "Strong1!" }));
  const adminResponse = await signup("admin@example.org");
  const admin = (await readUserResponse(adminResponse)).user;
  const workspace = (await control.listAcceptedWorkspaces({ userId: admin.id }))[0]!;

  return { database, auth, control, application, signup, signin, admin, workspace, adminCookie: cookies(adminResponse), links };
}

test("invite-only admits admins and invited emails, auto-accepts all invitations once, and never creates an invitee workspace", async () => {
  const f = await fixture();

  try {
    const denied = await f.signup("stranger@example.org");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "INVITATION_REQUIRED" });
    const second = await f.control.createWorkspace({ userId: f.admin.id });

    for (const workspaceId of [f.workspace.id, second.workspace_id]) {
      await f.control.createInvitation({ workspaceId, inviterUserId: f.admin.id, email: " INVITED@example.org " });
    }

    const admitted = await f.signup("invited@example.org");
    expect(admitted.status).toBe(200);
    const user = (await readUserResponse(admitted)).user;
    const cookie = cookies(admitted);
    const responses = await Promise.all(Array.from({ length: 4 }, () => f.application(request("/v1/workspaces", undefined, cookie))));

    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ can_create_workspaces: false, workspaces: expect.arrayContaining([
        expect.objectContaining({ id: f.workspace.id, role: "member" }), expect.objectContaining({ id: second.workspace_id }),
      ]) });
    }

    expect(await f.database.admin.get("SELECT COUNT(*)::integer AS n FROM workspaces")).toEqual({ n: 2 });
    expect(await f.database.admin.get("SELECT COUNT(*)::integer AS n FROM workspace_memberships WHERE user_id = $1", user.id)).toEqual({ n: 2 });
    const restricted = await f.application(request("/v1/workspaces", { name: "Forbidden" }, cookie));
    expect(restricted.status).toBe(403);
    expect(await restricted.json()).toMatchObject({ error: { code: "workspace_creation_restricted" } });
    await f.control.leaveWorkspace({ workspaceId: second.workspace_id, userId: user.id });
    const last = await f.application(request(`/v1/workspaces/${f.workspace.id}/leave`, {}, cookie));
    expect(last.status).toBe(409);
    expect(await last.json()).toMatchObject({ error: { code: "last_workspace" } });
    expect(await f.control.listAcceptedWorkspaces({ userId: user.id })).toHaveLength(1);
    expect((await f.application(request("/v1/workspaces", undefined, f.adminCookie))).status).toBe(200);
    expect(await f.control.canCreateWorkspaces(f.admin.id)).toBe(true);
  } finally {
    await f.database.close();
  }
});

test("live access is revoked after the last membership disappears and a fresh invitation restores sign-in", async () => {
  const f = await fixture();

  try {
    await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email: "member@example.org" });
    const response = await f.signup("member@example.org");
    const user = (await readUserResponse(response)).user;
    const cookie = cookies(response);
    await f.control.listAcceptedWorkspaces({ userId: user.id });
    const sessionRequest = request("/v1/workspaces", undefined, cookie);
    const session = await f.auth.getSession(sessionRequest);
    expect(await session?.isActive?.()).toBe(true);
    await f.database.admin.run("DELETE FROM workspace_memberships WHERE user_id = $1", user.id);
    expect(await session?.isActive?.()).toBe(false);
    expect(await f.auth.getSession(sessionRequest)).toBeNull();
    const denied = await f.signin(user.email);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "ACCESS_REQUIRED" });
    const signedOut = await f.auth.handler(request("/api/auth/get-session", undefined, cookie));
    expect(signedOut.status).toBe(200);
    expect(await signedOut.json()).toBeNull();
    const deniedWithCookie = await f.auth.handler(request("/api/auth/sign-in/email", { email: user.email, password: "Strong1!" }, cookie));
    expect(deniedWithCookie.status).toBe(403);
    expect(await deniedWithCookie.json()).toMatchObject({ code: "ACCESS_REQUIRED" });
    await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email: user.email });
    expect((await f.signin(user.email)).status).toBe(200);
  } finally {
    await f.database.close();
  }
});

test("expired and cancelled invitations grant neither registration nor session access", async () => {
  const f = await fixture();

  try {
    for (const status of ["expired", "cancelled"]) {
      const email = `${status}@example.org`;
      const invitation = await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email });

      if (status === "expired") await f.database.admin.run("UPDATE workspace_invitations SET expires_at = $1 WHERE id = $2", "2000-01-01T00:00:00.000Z", invitation.id);
      else await f.control.cancelInvitation({ workspaceId: f.workspace.id, invitationId: invitation.id, userId: f.admin.id });
      expect((await f.signup(email)).status).toBe(403);
    }
  } finally {
    await f.database.close();
  }
});

test("account access and the recipient inbox stop seeing a pending invitation at its exact expiry", async () => {
  const f = await fixture();

  try {
    const email = " \t INVITED@example.org ";
    const invitation = await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email });
    const user = (await readUserResponse(await f.signup("invited@example.org"))).user;
    const access = createLocalAccountAccess(f.database, { signupEnabled: false });
    const expiry = Date.parse(invitation.expires_at);
    const inbox = async () => await f.control.listPendingInvitations({ email });

    setSystemTime(new Date(expiry - 1));
    expect(await access.canRegister(email)).toBe(true);
    expect(await access.qualifies(user.id)).toBe(true);
    expect(await inbox()).toEqual([expect.objectContaining({ id: invitation.id, email: "invited@example.org", expired: false })]);

    setSystemTime(new Date(expiry));
    expect(await access.canRegister(email)).toBe(false);
    expect(await access.qualifies(user.id)).toBe(false);
    expect(await inbox()).toEqual([]);
    expect(await f.control.listAcceptedWorkspaces({ userId: user.id })).toEqual([]);
    expect(await f.control.listWorkspaceInvitations({ workspaceId: f.workspace.id, userId: f.admin.id })).toEqual([
      expect.objectContaining({ id: invitation.id, status: "pending", expired: true }),
    ]);
    expect(async () => await f.control.acceptInvitation({ invitationId: invitation.id, userId: user.id, userEmail: email }))
      .toThrow(expect.objectContaining({ code: "forbidden" }));
  } finally {
    setSystemTime();
    await f.database.close();
  }
});

test("listed existing accounts qualify without role promotion; role admins qualify without being listed", async () => {
  const f = await fixture();

  try {
    await f.database.run("UPDATE \"user\" SET role = 'user' WHERE id = $1", f.admin.id);
    await f.database.admin.run("DELETE FROM workspace_memberships WHERE user_id = $1", f.admin.id);
    expect((await f.signin(f.admin.email)).status).toBe(200);
    expect(await f.control.canCreateWorkspaces(f.admin.id)).toBe(true);
    expect(await f.database.get("SELECT role FROM \"user\" WHERE id = $1", f.admin.id)).toEqual({ role: "user" });
    await f.database.run("UPDATE \"user\" SET email = 'role-admin@example.org', role = 'admin' WHERE id = $1", f.admin.id);
    expect((await f.signin("role-admin@example.org")).status).toBe(200);
    expect(await f.control.canCreateWorkspaces(f.admin.id)).toBe(true);
  } finally {
    await f.database.close();
  }
});

test("impersonation sessions remain available for accounts without workspace access", async () => {
  const f = await fixture();

  try {
    await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email: "target@example.org" });
    const target = (await readUserResponse(await f.signup("target@example.org"))).user;
    await f.database.admin.run("UPDATE workspace_invitations SET status = 'cancelled' WHERE email = $1", target.email);
    const impersonation = await f.auth.handler(request("/api/auth/admin/impersonate-user", { userId: target.id }, f.adminCookie));
    expect(impersonation.status).toBe(200);
    const session = await f.auth.getSession(request("/", undefined, cookies(impersonation)));
    expect(session?.impersonatedBy).toBe(f.admin.id);
    expect(await session?.isActive?.()).toBe(true);
    expect((await f.auth.handler(request("/api/auth/admin/stop-impersonating", {}, cookies(impersonation)))).status).toBe(200);
  } finally {
    await f.database.close();
  }
});

test("verification-enabled sign-up still returns invitation errors and verification cannot create a disqualified session", async () => {
  const f = await fixture(false, true);

  try {
    const denied = await f.signup("uninvited@example.org");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "INVITATION_REQUIRED" });
    await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email: "verify@example.org" });
    const admitted = await f.signup("verify@example.org");
    expect(admitted.status).toBe(200);
    await f.database.admin.run("UPDATE workspace_invitations SET status = 'cancelled' WHERE email = 'verify@example.org'");
    const link = f.links.at(-1)!;
    const verification = await f.auth.handler(new Request(link));
    expect(verification.status).toBe(403);
    expect(await verification.json()).toMatchObject({ code: "ACCESS_REQUIRED" });
  } finally {
    await f.database.close();
  }
});

test("open mode preserves unrestricted sessions, personal workspaces, workspace creation and replacement on leave", async () => {
  const f = await fixture(true);

  try {
    const response = await f.signup("open@example.org");
    const user = (await readUserResponse(response)).user;
    expect(response.status).toBe(200);
    expect(await f.control.canCreateWorkspaces(user.id)).toBe(true);
    expect(await f.auth.getSession(request("/", undefined, cookies(response)))).not.toBeNull();
    const personal = await f.control.listAcceptedWorkspaces({ userId: user.id });
    expect(personal).toHaveLength(1);
    await f.database.admin.run("DELETE FROM workspace_memberships WHERE user_id = $1", user.id);
    const invitation = await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email: user.email });
    await f.control.acceptInvitation({ invitationId: invitation.id, userId: user.id, userEmail: user.email });
    const result = await f.control.leaveWorkspace({ workspaceId: f.workspace.id, userId: user.id });
    expect(result.replacement_workspace).toBeDefined();
    expect((await f.control.createWorkspace({ userId: user.id })).role).toBe("owner");
  } finally {
    await f.database.close();
  }
});

test("accounts with membership keep pending invitations for explicit acceptance and API keys survive account lockout", async () => {
  const f = await fixture();

  try {
    await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email: "member@example.org" });
    const user = (await readUserResponse(await f.signup("member@example.org"))).user;
    await f.control.listAcceptedWorkspaces({ userId: user.id });
    const second = await f.control.createWorkspace({ userId: f.admin.id });
    await f.control.createInvitation({ workspaceId: second.workspace_id, inviterUserId: f.admin.id, email: user.email });
    expect(await f.control.listAcceptedWorkspaces({ userId: user.id })).toHaveLength(1);
    expect(await f.control.listPendingInvitations({ email: user.email })).toHaveLength(1);
    const key = await f.control.rotateApiKey({ workspaceId: f.workspace.id, userId: f.admin.id });
    await f.database.admin.run("DELETE FROM workspace_memberships WHERE user_id = $1", user.id);
    await f.database.admin.run("UPDATE workspace_invitations SET status = 'cancelled' WHERE email = $1", user.email);
    expect((await f.signin(user.email)).status).toBe(403);
    expect((await f.control.authorizeApiKey({ apiKey: key.api_key }))?.id).toBe(f.workspace.id);
  } finally {
    await f.database.close();
  }
});

test("admin plugin cannot create accounts and installation admins retain last-leave replacement", async () => {
  const f = await fixture();

  try {
    const blocked = await f.auth.handler(request("/api/auth/admin/create-user", { email: "uninvited@example.org", name: "Uninvited", password: "Strong1!" }, f.adminCookie));
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: "YOU_ARE_NOT_ALLOWED_TO_CREATE_USERS" });
    await f.database.admin.run("UPDATE workspace_memberships SET role = 'member' WHERE user_id = $1", f.admin.id);
    const left = await f.control.leaveWorkspace({ workspaceId: f.workspace.id, userId: f.admin.id });
    expect(left.replacement_workspace).toBeDefined();
    const created = await f.application(request("/v1/workspaces", { name: "Admin workspace" }, f.adminCookie));
    expect(created.status).toBe(201);
    const list = await f.application(request("/v1/workspaces", undefined, f.adminCookie));
    expect(await list.json()).toMatchObject({ can_create_workspaces: true });
  } finally {
    await f.database.close();
  }
});

test("password reset revokes sessions without restoring installation access", async () => {
  const f = await fixture();

  try {
    await f.control.createInvitation({ workspaceId: f.workspace.id, inviterUserId: f.admin.id, email: "reset@example.org" });
    const response = await f.signup("reset@example.org");
    const user = (await readUserResponse(response)).user;
    const cookie = cookies(response);
    await f.control.listAcceptedWorkspaces({ userId: user.id });
    await f.database.admin.run("DELETE FROM workspace_memberships WHERE user_id = $1", user.id);
    const requested = await f.auth.handler(request("/api/auth/request-password-reset", { email: user.email, redirectTo: "/reset-password" }, cookie));
    expect(requested.status).toBe(200);
    const token = new URL(f.links.at(-1)!).pathname.split("/").at(-1)!;
    const reset = await f.auth.handler(request("/api/auth/reset-password", { token, newPassword: "Updated1!" }, cookie));
    expect(reset.status).toBe(200);
    expect(await f.database.get("SELECT COUNT(*)::integer AS n FROM \"session\" WHERE \"userId\" = $1", user.id)).toEqual({ n: 0 });
    const signin = await f.auth.handler(request("/api/auth/sign-in/email", { email: user.email, password: "Updated1!" }));
    expect(signin.status).toBe(403);
    expect(await signin.json()).toMatchObject({ code: "ACCESS_REQUIRED" });
  } finally {
    await f.database.close();
  }
});

test("open-mode access checks need no account or workspace queries", async () => {
  const database = await createTestControlDatabase();

  try {
    const access = createLocalAccountAccess(database);

    expect(await access.canRegister("anyone@example.org")).toBe(true);
    expect(await access.canCreateWorkspaces("unknown-user")).toBe(true);
    expect(await access.qualifies("unknown-user")).toBe(true);
  } finally {
    await database.close();
  }
});

test("direct invite-only access treats a blank configured entry as a match for blank emails", async () => {
  const database = await createTestControlDatabase();

  try {
    await database.run("INSERT INTO \"user\" (id, email, role, name, \"emailVerified\") VALUES ($1, $2, $3, 'Blank Email', false)", "blank-email", " ", "user");
    const access = createLocalAccountAccess(database, { signupEnabled: false, adminEmails: [" \t "] });

    expect(await access.canRegister("")).toBe(true);
    expect(await access.canRegister(" \n ")).toBe(true);
    expect(await access.canCreateWorkspaces("blank-email")).toBe(true);
    expect(await access.qualifies("blank-email")).toBe(true);
    expect(await access.canRegister("unknown@example.org")).toBe(false);
  } finally {
    await database.close();
  }
});
