import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { readUserResponse } from "./testing/responseFixture";
import { expect, test } from "bun:test";
import { createLocalAuth } from "./localAuth";
import { createTestLocalApplication as createLocalApplication } from "./testing/localApplicationFixture";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { upgradeLocalLiveUpdate } from "./localLiveUpdateUpgrade";
import { createLocalLiveUpdateHub } from "./localLiveUpdateHub";
import { setLocalAuthRequestPeerAddress } from "./localAuthClientAddress";

const origin = "http://127.0.0.1:8787";

async function fixture() {
  const database = await createTestControlDatabase();

  const auth = await createLocalAuth({
    pool: database.pool,
    baseURL: origin,
    requireEmailVerification: false,
    adminEmails: ["admin@example.org"],
    trustedOrigins: ["https://trusted.example.org"],
    secret: "01234567890123456789012345678901",
    mailSink: { capture: async () => {} },
  });

  const control = createLocalWorkspaceControl(database);
  const application = createLocalApplication({ auth, workspaceControl: control });
  let clientNumber = 0;

  async function account(email: string) {
    const request = new Request(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ name: email, email, password: "Strong1!" }),
    });

    setLocalAuthRequestPeerAddress(request, `192.0.2.${++clientNumber}`);
    const response = await application(request);
    expect(response.status).toBe(200);
    const { user } = await readUserResponse(response);

    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");

    return { id: user.id, cookie };
  }

  return { database, auth, control, application, account };
}

test("Application admins cannot bypass supported account capabilities through alternate endpoints", async () => {
  const f = await fixture();

  try {
    const admin = await f.account("admin@example.org");
    const owner = await f.account("owner@example.org");
    const workspace = await f.control.createWorkspace({ userId: owner.id, name: "Retained" });

    for (const [path, body] of [
      ["remove-user", { userId: owner.id }],
      ["update-user", { userId: admin.id, data: { role: "user" } }],
      ["set-user-password", { userId: owner.id, newPassword: "Changed1!" }],
      ["create-user", { name: "Unexpected", email: "new@example.org", password: "Strong1!" }],
      ["revoke-user-sessions", { userId: owner.id }],
    ] as const) {
      const response = await f.application(
        new Request(`${origin}/api/auth/admin/${path}`, {
          method: "POST",
          headers: { cookie: admin.cookie, origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

      expect(response.status).toBe(403);
    }

    expect(
      await f.control.getAcceptedWorkspaceContext({ workspaceId: workspace.workspace_id, userId: owner.id }),
    ).not.toBeNull();
    expect(await f.database.get("SELECT role FROM \"user\" WHERE id = $1", admin.id)).toEqual({ role: "admin" });
    expect(await f.database.get("SELECT COUNT(*)::integer AS count FROM \"user\"")).toEqual({ count: 2 });
  } finally {
    await f.database.close();
  }
});

test("password changes enforce the same complexity policy and preserve credentials on rejection", async () => {
  const f = await fixture();

  try {
    const owner = await f.account("owner@example.org");

    for (const [newPassword, status] of [
      ["password", 400],
      ["Updated1!", 200],
    ] as const) {
      const response = await f.application(
        new Request(`${origin}/api/auth/change-password`, {
          method: "POST",
          headers: { cookie: owner.cookie, origin, "content-type": "application/json" },
          body: JSON.stringify({ currentPassword: "Strong1!", newPassword }),
        }),
      );

      expect(response.status).toBe(status);
    }

    const login = await f.auth.handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@example.org", password: "Updated1!" }),
      }),
    );

    expect(login.status).toBe(200);
  } finally {
    await f.database.close();
  }
});

test("Workspace cookie mutations reject foreign and opaque browser origins before side effects", async () => {
  const f = await fixture();

  try {
    const owner = await f.account("owner@example.org");
    const workspace = await f.control.createWorkspace({ userId: owner.id, name: "Protected" });
    const url = `${origin}/v1/workspaces/${workspace.workspace_id}/api-key`;

    for (const headers of [
      { origin: "http://127.0.0.1:6666", "sec-fetch-site": "same-site" },
      { origin: "null", "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
    ] satisfies Array<Record<string, string>>) {
      const response = await f.application(
        new Request(url, {
          method: "POST",
          headers: new Headers(
            Object.entries({ ...headers, cookie: owner.cookie, "content-type": "text/plain" }).flatMap(
              ([key, value]) => (value === undefined ? [] : [[key, value]]),
            ),
          ),
          body: "{}",
        }),
      );

      expect(response.status).toBe(403);
      expect(
        (await f.control.getAcceptedWorkspaceContext({ workspaceId: workspace.workspace_id, userId: owner.id }))?.has_api_key,
      ).toBe(false);
    }

    for (const trustedOrigin of [origin, "https://trusted.example.org", "http://localhost:5173"]) {
      const response = await f.application(
        new Request(url, { method: "POST", headers: { cookie: owner.cookie, origin: trustedOrigin } }),
      );

      expect(response.status).toBe(200);
    }
  } finally {
    await f.database.close();
  }
});

test("live subscribers lose delivery after membership removal, logout, expiry, or a ban", async () => {
  const f = await fixture();

  try {
    const admin = await f.account("admin@example.org");

    for (const reason of ["membership", "logout", "expiry", "ban"]) {
      const member = await f.account(`${reason}@example.org`);
      const workspace = await f.control.createWorkspace({ userId: admin.id, name: reason });

      const invite = await f.control.createInvitation({
        workspaceId: workspace.workspace_id,
        inviterUserId: admin.id,
        email: `${reason}@example.org`,
      });

      await f.control.acceptInvitation({ invitationId: invite.id, userId: member.id, userEmail: `${reason}@example.org` });
      const hub = createLocalLiveUpdateHub();
      const messages: string[] = [];
      const closes: number[] = [];

      const socket = {
        data: {},
        send: (message: string) => messages.push(message),
        close: (code?: number) => closes.push(code!),
      };

      await upgradeLocalLiveUpdate({
        auth: f.auth,
        workspaceControl: f.control,
        request: new Request(`${origin}/v1/workspaces/${workspace.workspace_id}/live`, {
          headers: { cookie: member.cookie, upgrade: "websocket", origin },
        }),
        server: {
          upgrade: (_request, { data }) => {
            socket.data = data;

            return true;
          },
        },
      });
      hub.subscribe({ workspaceId: workspace.workspace_id, socket });

      const event = {
        workspaceId: workspace.workspace_id,
        reason: "workspace_access" as const,
        occurredAt: new Date().toISOString(),
      };

      await hub.broadcastWorkspaceContextInvalidation(event);
      expect(messages).toHaveLength(1);

      if (reason === "membership") {
        await f.database.admin.run("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", workspace.workspace_id, member.id);
      } else if (reason === "expiry") {
        await f.database.run("UPDATE \"session\" SET \"expiresAt\" = '2000-01-01T00:00:00Z' WHERE \"userId\" = $1", member.id);
      } else {
        const path = reason === "logout" ? "/api/auth/sign-out" : "/api/auth/admin/ban-user";

        const response = await f.auth.handler(
          new Request(`${origin}${path}`, {
            method: "POST",
            headers: {
              origin,
              cookie: reason === "logout" ? member.cookie : admin.cookie,
              "content-type": "application/json",
            },
            body: JSON.stringify({ userId: member.id, banReason: "Revocation test" }),
          }),
        );

        expect(response.status).toBe(200);
      }

      await hub.broadcastWorkspaceContextInvalidation(event);
      expect(messages).toHaveLength(1);
      expect(closes).toEqual([1008]);
      expect(hub.diagnostics().connections.open).toBe(0);
      hub.closeAll();
    }
  } finally {
    await f.database.close();
  }
});

test("an expired invitation can be replaced while a live invitation still blocks duplicates", async () => {
  const f = await fixture();

  try {
    const owner = await f.account("owner@example.org");
    const workspace = await f.control.createWorkspace({ userId: owner.id, name: "Invitations" });
    const input = { workspaceId: workspace.workspace_id, inviterUserId: owner.id, email: "invitee@example.org" };
    const old = await f.control.createInvitation(input);
    expect(async () => await f.control.createInvitation({ ...input, email: " INVITEE@example.org " })).toThrow("pending invitation");
    await f.database.admin.run("UPDATE workspace_invitations SET expires_at = $1 WHERE id = $2", "2000-01-01T00:00:00.000Z", old.id);
    expect(await f.control.listPendingInvitations({ email: input.email })).toEqual([]);
    const replacement = await f.control.createInvitation(input);
    expect(replacement.id).not.toBe(old.id);
    expect((await f.control.listPendingInvitations({ email: input.email })).map((invite) => invite.id)).toEqual([
      replacement.id,
    ]);
    expect(async () => await f.control.createInvitation(input)).toThrow("pending invitation");
  } finally {
    await f.database.close();
  }
});

test("refresh allows the invitation itself and checks for conflicts only in its Workspace", async () => {
  const f = await fixture();

  try {
    const owner = await f.account("owner@example.org");
    const workspace = await f.control.createWorkspace({ userId: owner.id, name: "Invitations" });
    const otherWorkspace = await f.control.createWorkspace({ userId: owner.id, name: "Other invitations" });
    const input = { workspaceId: workspace.workspace_id, inviterUserId: owner.id, email: "invitee@example.org" };
    const invitation = await f.control.createInvitation(input);
    await f.control.createInvitation({ ...input, workspaceId: otherWorkspace.workspace_id });
    const refresh = async () => await f.control.refreshInvitation({ workspaceId: input.workspaceId, invitationId: invitation.id, userId: owner.id });

    expect((await refresh()).id).toBe(invitation.id);

    await f.database.admin.run("UPDATE workspace_invitations SET expires_at = $1 WHERE id = $2", "2000-01-01T00:00:00.000Z", invitation.id);
    await f.control.createInvitation(input);
    await f.database.admin.run("UPDATE workspace_invitations SET status = 'pending' WHERE id = $1", invitation.id);

    expect(refresh).toThrow(expect.objectContaining({ code: "invite_exists" }));
  } finally {
    await f.database.close();
  }
});
