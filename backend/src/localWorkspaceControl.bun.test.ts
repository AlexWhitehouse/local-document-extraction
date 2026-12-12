import { createLocalWorkspaceProductStore, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";
import { jsonObject, jsonPath } from "./testing/jsonFixture";
import { jsonTextFields, readObjectResponse, readTextFieldsResponse, readUserResponse } from "./testing/responseFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @ts-expect-error The frontend's JavaScript sources are type-checked by its Vite build.
import { createWorkspaceRequestAdapter } from "../../frontend/src/features/workspaces/workspaceRequestAdapter.js";

import { evaluateWorkspaceMemberAction, WORKSPACE_MEMBER_ACTIONS, type WorkspaceMemberAction, type WorkspaceRole } from "../../shared/workspaceMemberPolicy";
import { createLocalAuth } from "./localAuth";
import { createLocalLiveUpdateHub, type LocalLiveUpdateHub } from "./localLiveUpdateHub";
import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { createLocalWorkspaceControl, LocalWorkspaceControlError } from "./localWorkspaceControl";
import { createFetchRequest, createSignedInUser } from "./testing/localAuthTestClient";

const ORIGIN = "http://127.0.0.1:8787";

const PNG = new Uint8Array([137, 80, 78, 71]);

async function harness({ liveUpdateHub }: { liveUpdateHub?: LocalLiveUpdateHub } = {}) {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "workspace-control-"));
  const database = testProductDatabase(stateDirectory);
  const verificationLinks: string[] = [];
  let mailCount = 0;

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL: ORIGIN,
    pool: database.pool,
    mailSink: {
      capture: async (message) => {
        mailCount += 1;
        const link = message.text.match(/https?:\/\/\S+/)?.[0];

        if (link) verificationLinks.push(link);
      },
    },
    secret: "01234567890123456789012345678901",
  });

  const control = createLocalWorkspaceControl(database);
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const application = createLocalApplication({ auth, sourceFileStore: sourceFiles, stateDirectory, workspaceControl: control, liveUpdateHub });

  /** Signs up without verifying, for control-level tests that need only the account. */
  const createUser = async (name: string, email: string) => {
    const response = await auth.handler(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, email, password: "Strong1!" }),
      }),
    );

    return (await readUserResponse(response)).user;
  };

  const signIn = (email: string, name: string) => createSignedInUser({ application, auth, email, name, verificationLinks });
  const adapter = (cookie: string) => createWorkspaceRequestAdapter({ request: createFetchRequest(application, cookie) });

  const personalWorkspace = async (user: { id: string; name: string }) =>
    (await control.listAcceptedWorkspaces({ userId: user.id, userName: user.name }))[0]!;

  const addMember = async (workspaceId: string, inviterUserId: string, user: { id: string; email: string }, role: "admin" | "member") => {
    const invitation = await control.createInvitation({ workspaceId, inviterUserId, email: user.email, role });
    await control.acceptInvitation({ invitationId: invitation.id, userId: user.id, userEmail: user.email });
  };

  return { stateDirectory, database, application, control, sourceFiles, createUser, signIn, adapter, personalWorkspace, addMember, mailCount: () => mailCount };
}

test("local Workspace control repairs a user's zero-accepted-Workspace invariant", async () => {
  const { control, createUser, database } = await harness();
  const user = await createUser("Ada Lovelace", "ada@example.com");
  const workspaces = await control.listAcceptedWorkspaces({ userId: user.id, userName: user.name });

  expect(workspaces).toEqual([expect.objectContaining({ has_api_key: false, name: "Ada Lovelace Workspace", role: "owner" })]);
  expect(await createLocalWorkspaceControl(database).listAcceptedWorkspaces({ userId: user.id })).toEqual(workspaces);
});

test("the Bun API creates and resolves accepted Workspace context for a signed-in user", async () => {
  const { application, signIn } = await harness();
  const { cookie } = await signIn("ada@example.com", "Ada Lovelace");
  const listed = await application(new Request(`${ORIGIN}/v1/workspaces`, { headers: { cookie } }));
  const listBody = await readObjectResponse(listed);

  expect(listed.status).toBe(200);
  expect(listBody.workspaces).toHaveLength(1);
  expect(jsonPath(listBody, "workspaces", 0, "role")).toBe("owner");

  const created = await application(
    new Request(`${ORIGIN}/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "Research" }),
    }),
  );

  expect(created.status).toBe(201);
  const { workspace_id } = await readTextFieldsResponse(created, "workspace_id");
  const context = await application(new Request(`${ORIGIN}/v1/workspaces/${workspace_id}/context`, { headers: { cookie } }));

  await expect(context.json()).resolves.toMatchObject({ workspace: { id: workspace_id, name: "Research", role: "owner" } });
});

test("Workspace rename and deletion retain the accepted-Workspace policy", async () => {
  const { control, createUser, personalWorkspace } = await harness();
  const user = await createUser("Ada Lovelace", "ada@example.com");
  const personal = await personalWorkspace(user);
  const research = await control.createWorkspace({ userId: user.id, name: "Research" });

  expect(await control.renameWorkspace({ workspaceId: research.workspace_id, userId: user.id, name: "Research Archive" })).toEqual({
    workspace_id: research.workspace_id,
    name: "Research Archive",
  });

  await control.deleteWorkspace({ workspaceId: personal.id, userId: user.id });
  expect(await control.listAcceptedWorkspaces({ userId: user.id })).toEqual([
    expect.objectContaining({ id: research.workspace_id, name: "Research Archive" }),
  ]);
  expect(async () => await control.deleteWorkspace({ workspaceId: research.workspace_id, userId: user.id })).toThrow(
    new LocalWorkspaceControlError("last_workspace", "You cannot delete your only workspace"),
  );
});

test("Workspace API key rotation stores only the current hash and invalidates the prior key", async () => {
  const { control, createUser, personalWorkspace } = await harness();
  const user = await createUser("Ada Lovelace", "ada@example.com");
  const workspace = await personalWorkspace(user);
  const first = await control.rotateApiKey({ workspaceId: workspace.id, userId: user.id });
  const second = await control.rotateApiKey({ workspaceId: workspace.id, userId: user.id });

  expect(first.api_key).not.toBe(second.api_key);
  expect(await control.authorizeApiKey({ apiKey: first.api_key })).toBeNull();
  expect(await control.authorizeApiKey({ apiKey: second.api_key })).toMatchObject({ id: workspace.id, has_api_key: true });
});

test("in-app invitations are created without mail, then cancelled, declined and accepted over HTTP", async () => {
  const { application, control, signIn, mailCount } = await harness();
  const owner = await signIn("ada@example.com", "Ada");
  const invitee = await signIn("grace@example.com", "Grace");
  const workspace = (await control.listAcceptedWorkspaces({ userId: owner.session.id, userName: owner.session.name }))[0]!;
  const invitations = `${ORIGIN}/v1/workspaces/${workspace.id}/invitations`;
  const mailBeforeInvite = mailCount();

  const invite = async (body: { email: string; role?: string }) => {
    const created = await application(
      new Request(invitations, { method: "POST", headers: { "content-type": "application/json", cookie: owner.cookie }, body: JSON.stringify(body) }),
    );

    expect(created.status).toBe(201);

    return (await readTextFieldsResponse(created, "id")).id;
  };

  const managed = async () => await (await application(new Request(invitations, { headers: { cookie: owner.cookie } }))).json();
  const pending = async () => await (await application(new Request(`${ORIGIN}/v1/invitations`, { headers: { cookie: invitee.cookie } }))).json();

  const respond = (invitationId: string, action: "accept" | "decline", cookie: string) =>
    application(new Request(`${ORIGIN}/v1/invitations/${invitationId}/${action}`, { method: "POST", headers: { cookie } }));

  const cancelled = await invite({ email: "grace@example.com", role: "member" });
  const listed = { invitations: [expect.objectContaining({ workspace_id: workspace.id, email: "grace@example.com", status: "pending" })] };

  expect(await managed()).toMatchObject(listed);
  expect(await pending()).toMatchObject(listed);
  expect(mailCount()).toBe(mailBeforeInvite);
  expect((await application(new Request(`${invitations}/${cancelled}`, { method: "DELETE", headers: { cookie: owner.cookie } }))).status).toBe(200);
  expect(await managed()).toEqual({ invitations: [] });
  expect(await pending()).toEqual({ invitations: [] });

  const declined = await invite({ email: "grace@example.com" });
  expect((await respond(declined, "decline", invitee.cookie)).status).toBe(200);
  expect(await pending()).toEqual({ invitations: [] });
  expect(await control.getAcceptedWorkspaceContext({ workspaceId: workspace.id, userId: invitee.session.id })).toBeNull();

  const accepted = await invite({ email: "grace@example.com" });
  expect((await respond("missing", "accept", invitee.cookie)).status).toBe(404);
  expect((await respond(accepted, "accept", owner.cookie)).status).toBe(403);
  expect((await respond(accepted, "accept", invitee.cookie)).status).toBe(200);
  expect((await respond(accepted, "accept", invitee.cookie)).status).toBe(404);

  const context = await application(new Request(`${ORIGIN}/v1/workspaces/${workspace.id}/context`, { headers: { cookie: invitee.cookie } }));
  await expect(context.json()).resolves.toMatchObject({ workspace: { id: workspace.id, role: "member" } });
  expect(await pending()).toEqual({ invitations: [] });
});

const memberRoleCases: Array<[
  actorRole: WorkspaceRole | null,
  targetRole: WorkspaceRole | null,
  isSelf: boolean,
  allowed: Partial<Record<WorkspaceMemberAction, WorkspaceRole | null>> | "not_found",
]> = [
  ["owner", "owner", false, {}],
  ["owner", "admin", false, { remove_user: null, make_member: "member", make_owner: "owner" }],
  ["owner", "member", false, { remove_user: null, make_admin: "admin", make_owner: "owner" }],
  ["owner", null, false, "not_found"],
  ["admin", "owner", false, {}],
  ["admin", "admin", false, {}],
  ["admin", "member", false, { remove_user: null }],
  ["admin", null, false, "not_found"],
  ["member", "owner", false, {}],
  ["member", "admin", false, {}],
  ["member", "member", false, {}],
  ["member", null, false, "not_found"],
  [null, "owner", false, {}],
  [null, "admin", false, {}],
  [null, "member", false, {}],
  [null, null, false, {}],
  ["owner", "owner", true, {}],
  ["admin", "admin", true, {}],
  ["member", "member", true, {}],
  [null, null, true, {}],
];

const forbidden = { code: "forbidden", message: "Workspace member action is not permitted" } as const;

test("the shared member policy decides every role, ownership and self-action case, and the member transaction applies it", async () => {
  const { control, createUser, database } = await harness();
  const actor = await createUser("Ada Lovelace", "ada@example.com");
  const target = await createUser("Grace Hopper", "grace@example.com");
  const workspaceId = (await control.createWorkspace({ userId: actor.id })).workspace_id;

  async function setRole(userId: string, role: WorkspaceRole | null) {
    if (role === null) {
      await database.admin.run("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", workspaceId, userId);
    } else {
      await database.admin.run(`INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role`, workspaceId, userId, role, "2026-01-01");
    }
  }

  for (const [actorRole, targetRole, isSelf, allowed] of memberRoleCases) {
    for (const action of [...WORKSPACE_MEMBER_ACTIONS, "unknown"]) {
      await setRole(actor.id, actorRole);
      await setRole(target.id, targetRole);

      const targetUserId = isSelf ? actor.id : target.id;
      const decision = evaluateWorkspaceMemberAction({ action, actorRole, targetRole, isSelf });
      const apply = async () => await control.applyWorkspaceMemberAction({ workspaceId, actorUserId: actor.id, targetUserId, action });

      const known = WORKSPACE_MEMBER_ACTIONS.find((candidate) => candidate === action);

      if (known && allowed === "not_found") {
        expect(decision).toEqual({ code: "not_found", message: "Workspace member not found" });
      } else {
        const role = known && allowed !== "not_found" ? allowed[known] : undefined;
        expect(decision).toEqual(role === undefined || !known ? forbidden : { action: known, role });
      }

      if ("code" in decision) {
        await expect(apply()).rejects.toThrow(expect.objectContaining(decision));
      } else {
        expect(await apply()).toEqual({ workspace_id: workspaceId, user_id: targetUserId, ...decision });
      }
    }
  }
});

test("member actions persist: promotion, demotion, removal, and transfer leaving the previous owner an admin", async () => {
  const { control, createUser, personalWorkspace, addMember } = await harness();
  const owner = await createUser("Ada Lovelace", "ada@example.com");
  const admin = await createUser("Grace Hopper", "grace@example.com");
  const member = await createUser("Linus Torvalds", "linus@example.com");
  const workspace = await personalWorkspace(owner);

  await addMember(workspace.id, owner.id, admin, "admin");
  await addMember(workspace.id, owner.id, member, "member");

  const act = async (actorUserId: string, targetUserId: string, action: WorkspaceMemberAction) =>
    await control.applyWorkspaceMemberAction({ workspaceId: workspace.id, actorUserId, targetUserId, action });

  const roleOf = async (userId: string) =>
    (await control.listWorkspaceUsers({ workspaceId: workspace.id, userId: admin.id })).find((user) => user.user_id === userId)?.role;

  expect(await act(owner.id, member.id, "make_admin")).toEqual({ workspace_id: workspace.id, user_id: member.id, action: "make_admin", role: "admin" });
  expect(await act(owner.id, member.id, "make_member")).toEqual({ workspace_id: workspace.id, user_id: member.id, action: "make_member", role: "member" });
  expect((await control.getAcceptedWorkspaceContext({ workspaceId: workspace.id, userId: member.id }))?.role).toBe("member");
  expect(await act(owner.id, admin.id, "make_owner")).toEqual({ workspace_id: workspace.id, user_id: admin.id, action: "make_owner", role: "owner" });
  expect(await roleOf(admin.id)).toBe("owner");
  expect(await roleOf(owner.id)).toBe("admin");
  expect(await act(admin.id, member.id, "remove_user")).toEqual({ workspace_id: workspace.id, user_id: member.id, action: "remove_user", role: null });
  expect(await roleOf(member.id)).toBeUndefined();
  expect((await act(admin.id, owner.id, "make_member")).role).toBe("member");
  expect(await roleOf(owner.id)).toBe("member");
});

test("the session-only member adapter lists members and applies actions, invalidating open Workspace contexts", async () => {
  const liveUpdateHub = createLocalLiveUpdateHub();
  const { application, control, signIn, adapter } = await harness({ liveUpdateHub });
  const messages: string[] = [];

  try {
    const owner = await signIn("ada@example.com", "Ada Lovelace");
    const member = await signIn("grace@example.com", "Grace Hopper");
    const stranger = await signIn("linus@example.com", "Linus Torvalds");
    const workspace = (await control.listAcceptedWorkspaces({ userId: owner.session.id, userName: owner.session.name }))[0]!;
    const invitation = await control.createInvitation({ workspaceId: workspace.id, inviterUserId: owner.session.id, email: member.session.email });

    await control.acceptInvitation({ invitationId: invitation.id, userId: member.session.id, userEmail: member.session.email });

    const [ownerAdapter, memberAdapter, strangerAdapter] = [adapter(owner.cookie), adapter(member.cookie), adapter(stranger.cookie)];
    const signal = new AbortController().signal;

    await expect(memberAdapter.listWorkspaceUsers(workspace.id, { signal })).resolves.toEqual([
      expect.objectContaining({ user_id: owner.session.id, name: "Ada Lovelace", email: "ada@example.com", role: "owner" }),
      expect.objectContaining({ user_id: member.session.id, name: "Grace Hopper", email: "grace@example.com", role: "member" }),
    ]);
    await expect(strangerAdapter.listWorkspaceUsers(workspace.id, { signal })).rejects.toMatchObject({ code: "forbidden", status: 403 });

    const apiKey = (await control.rotateApiKey({ workspaceId: workspace.id, userId: owner.session.id })).api_key;
    const apiKeyResponse = await application(new Request(`${ORIGIN}/v1/workspaces/${workspace.id}/users`, { headers: { authorization: `Bearer ${apiKey}` } }));
    expect(apiKeyResponse.status).toBe(401);

    liveUpdateHub.subscribe({ workspaceId: workspace.id, socket: { send: (message) => messages.push(message) } });

    const act = (as: typeof ownerAdapter, targetUserId: string, action: WorkspaceMemberAction) =>
      as.applyWorkspaceMemberAction({ workspaceId: workspace.id, targetUserId, action });

    await expect(act(memberAdapter, owner.session.id, "make_member")).rejects.toMatchObject({ code: "forbidden", status: 403 });
    expect(messages).toEqual([]);
    await expect(act(ownerAdapter, member.session.id, "make_admin")).resolves.toEqual({
      workspace_id: workspace.id, user_id: member.session.id, action: "make_admin", role: "admin",
    });
    expect(messages.map((message) => JSON.parse(message))).toEqual([
      { version: 1, events: [{ type: "workspace_context_invalidated", reason: "workspace_membership_changed", occurred_at: expect.any(String) }] },
    ]);
    expect(messages[0]).not.toContain("grace@example.com");
    expect(messages[0]).not.toContain(member.session.id);
    await expect(act(ownerAdapter, member.session.id, "make_owner")).resolves.toEqual({
      workspace_id: workspace.id, user_id: member.session.id, action: "make_owner", role: "owner",
    });
    await expect(act(memberAdapter, owner.session.id, "remove_user")).resolves.toEqual({
      workspace_id: workspace.id, user_id: owner.session.id, action: "remove_user", role: null,
    });
    await expect(act(strangerAdapter, member.session.id, "remove_user")).rejects.toMatchObject({ code: "forbidden", status: 403 });
  } finally {
    liveUpdateHub.closeAll();
  }
});

test("a member can leave a non-final Workspace through the session-only adapter without erasing its resources", async () => {
  const { application, control, sourceFiles, stateDirectory, signIn, adapter } = await harness();
  const owner = await signIn("ada@example.com", "Ada Lovelace");
  const member = await signIn("grace@example.com", "Grace Hopper");
  const stranger = await signIn("linus@example.com", "Linus Torvalds");
  const workspace = (await control.listAcceptedWorkspaces({ userId: owner.session.id, userName: owner.session.name }))[0]!;
  const memberPersonalWorkspace = (await control.listAcceptedWorkspaces({ userId: member.session.id, userName: member.session.name }))[0]!;
  const invitation = await control.createInvitation({ workspaceId: workspace.id, inviterUserId: owner.session.id, email: member.session.email });

  await control.acceptInvitation({ invitationId: invitation.id, userId: member.session.id, userEmail: member.session.email });
  await control.createInvitation({ workspaceId: workspace.id, inviterUserId: owner.session.id, email: "pending@example.com" });
  const apiKey = (await control.rotateApiKey({ workspaceId: workspace.id, userId: owner.session.id })).api_key;
  const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: workspace.id });

  await productStore.createTemplate({ templateId: "tpl_preserved", name: "Preserved template", description: null, fields: [], createdAt: "2026-07-10T12:00:00.000Z" });
  await productStore.createQueuedExtractionJob({
    jobId: "job_preserved",
    templateId: "tpl_preserved",
    templateVersion: 1,
    sourceFileKey: "source-files/workspaces/placeholder",
    sourceMimeType: "text/plain",
    sourceName: "preserved.txt",
    sourceFilePageCount: null,
    submittedAt: "2026-07-10T12:00:00.000Z",
  });

  const sourceFileKey = await sourceFiles.write({ workspaceId: workspace.id, jobId: "job_source_preserved", mimeType: "image/png", bytes: PNG });

  await expect(adapter(member.cookie).leaveWorkspace(workspace.id)).resolves.toEqual({
    ok: true,
    workspace_id: workspace.id,
    next_workspace: expect.objectContaining({ id: memberPersonalWorkspace.id, has_api_key: false, role: "owner" }),
  });
  expect(await control.listAcceptedWorkspaces({ userId: member.session.id })).toEqual([expect.objectContaining({ id: memberPersonalWorkspace.id })]);
  expect(await control.listWorkspaceUsers({ workspaceId: workspace.id, userId: owner.session.id })).toEqual([
    expect.objectContaining({ user_id: owner.session.id, role: "owner" }),
  ]);
  expect(await control.listWorkspaceInvitations({ workspaceId: workspace.id, userId: owner.session.id })).toEqual([
    expect.objectContaining({ email: "pending@example.com" }),
  ]);
  expect(await control.authorizeApiKey({ apiKey })).toEqual(expect.objectContaining({ id: workspace.id }));
  expect(await productStore.listTemplates()).toEqual([expect.objectContaining({ id: "tpl_preserved" })]);
  expect(await productStore.getExtractionJob("job_preserved")).toEqual(expect.objectContaining({ job_id: "job_preserved" }));
  await expect(sourceFiles.read(sourceFileKey, workspace.id)).resolves.toEqual(PNG);
  await expect(adapter(owner.cookie).leaveWorkspace(workspace.id)).rejects.toMatchObject({ code: "forbidden", status: 403 });
  await expect(adapter(stranger.cookie).leaveWorkspace(workspace.id)).rejects.toMatchObject({ code: "not_found", status: 404 });

  const apiKeyResponse = await application(
    new Request(`${ORIGIN}/v1/workspaces/${workspace.id}/leave`, { method: "POST", headers: { authorization: `Bearer ${apiKey}` } }),
  );

  expect(apiKeyResponse.status).toBe(401);
});

test("leaving a final Workspace creates one bootstrapped replacement without erasing the departed Workspace", async () => {
  const { control, sourceFiles, stateDirectory, signIn, adapter } = await harness();
  const owner = await signIn("ada@example.com", "Ada Lovelace");
  const member = await signIn("grace@example.com", "Grace Hopper");
  const workspace = (await control.listAcceptedWorkspaces({ userId: owner.session.id, userName: owner.session.name }))[0]!;
  const memberPersonalWorkspace = (await control.listAcceptedWorkspaces({ userId: member.session.id, userName: member.session.name }))[0]!;
  const invitation = await control.createInvitation({ workspaceId: workspace.id, inviterUserId: owner.session.id, email: member.session.email });

  await control.acceptInvitation({ invitationId: invitation.id, userId: member.session.id, userEmail: member.session.email });
  await control.deleteWorkspace({ workspaceId: memberPersonalWorkspace.id, userId: member.session.id });

  const pendingInvitationWorkspace = await control.createWorkspace({ userId: owner.session.id, name: "Pending invitation Workspace" });

  await control.createInvitation({ workspaceId: pendingInvitationWorkspace.workspace_id, inviterUserId: owner.session.id, email: member.session.email });
  const apiKey = (await control.rotateApiKey({ workspaceId: workspace.id, userId: owner.session.id })).api_key;
  const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: workspace.id });

  await productStore.createTemplate({
    templateId: "tpl_departed_workspace", name: "Departed workspace template", description: null, fields: [], createdAt: "2026-07-10T12:00:00.000Z",
  });

  const sourceFileKey = await sourceFiles.write({ workspaceId: workspace.id, jobId: "job_departed_workspace", mimeType: "image/png", bytes: PNG });
  const memberAdapter = adapter(member.cookie);
  const result = jsonObject(await memberAdapter.leaveWorkspace(workspace.id));
  const replacement = jsonTextFields(result.replacement_workspace, "workspace_id");

  expect(result).toEqual(
    expect.objectContaining({
      ok: true,
      workspace_id: workspace.id,
      next_workspace: expect.objectContaining({ role: "owner", has_api_key: false }),
      replacement_workspace: expect.objectContaining({ name: "Grace Hopper Workspace", role: "owner", has_api_key: false }),
    }),
  );
  expect(replacement.workspace_id).toBe(jsonTextFields(result.next_workspace, "id").id);
  expect(result.replacement_workspace).not.toHaveProperty("api_key");
  expect(await control.hasPendingStarterTemplateBootstrap({ workspaceId: replacement.workspace_id })).toBe(true);
  expect(await control.listAcceptedWorkspaces({ userId: member.session.id })).toEqual([
    expect.objectContaining({ id: replacement.workspace_id, role: "owner" }),
  ]);
  expect(await control.listPendingInvitations({ email: member.session.email })).toEqual([
    expect.objectContaining({ workspace_id: pendingInvitationWorkspace.workspace_id }),
  ]);
  expect(await control.listWorkspaceUsers({ workspaceId: workspace.id, userId: owner.session.id })).toEqual([
    expect.objectContaining({ user_id: owner.session.id, role: "owner" }),
  ]);
  expect(await control.authorizeApiKey({ apiKey })).toEqual(expect.objectContaining({ id: workspace.id }));
  expect(await productStore.listTemplates()).toEqual([expect.objectContaining({ id: "tpl_departed_workspace" })]);
  await expect(sourceFiles.read(sourceFileKey, workspace.id)).resolves.toEqual(PNG);
  await expect(memberAdapter.leaveWorkspace(workspace.id)).rejects.toMatchObject({ code: "not_found", status: 404 });
  expect(await control.listAcceptedWorkspaces({ userId: member.session.id })).toHaveLength(1);
});
