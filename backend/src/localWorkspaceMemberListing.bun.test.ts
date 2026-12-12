import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { expect, test } from "bun:test";

// @ts-expect-error The frontend's JavaScript sources are type-checked by its Vite build.
import { createWorkspaceRequestAdapter } from "../../frontend/src/features/workspaces/workspaceRequestAdapter.js";
import { createTestLocalApplication as createLocalApplication } from "./testing/localApplicationFixture";
import { createLocalAuth } from "./localAuth";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { createFetchRequest, createSignedInUser } from "./testing/localAuthTestClient";

test("the Workspace member-list adapter uses the real session-only HTTP interface", async () => {
  const database = await createTestControlDatabase();
  const verificationLinks: string[] = [];

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL: "http://127.0.0.1:8787",
    pool: database.pool,
    mailSink: {
      capture: async (message) => {
        const link = message.text.match(/https?:\/\/\S+/)?.[0];

        if (link) verificationLinks.push(link);
      },
    },
    secret: "01234567890123456789012345678901",
  });

  const workspaceControl = createLocalWorkspaceControl(database);
  const application = createLocalApplication({ auth, workspaceControl });

  try {
    const owner = await createSignedInUser({
      application,
      auth,
      email: "ada@example.com",
      name: "Ada Lovelace",
      verificationLinks,
    });

    const member = await createSignedInUser({
      application,
      auth,
      email: "grace@example.com",
      name: "Grace Hopper",
      verificationLinks,
    });

    const stranger = await createSignedInUser({
      application,
      auth,
      email: "linus@example.com",
      name: "Linus Torvalds",
      verificationLinks,
    });

    const workspace = (await workspaceControl.listAcceptedWorkspaces({
      userId: owner.session.id,
      userName: owner.session.name,
    }))[0]!;

    const invitation = await workspaceControl.createInvitation({
      workspaceId: workspace.id,
      inviterUserId: owner.session.id,
      email: member.session.email,
    });

    await workspaceControl.acceptInvitation({
      invitationId: invitation.id,
      userId: member.session.id,
      userEmail: member.session.email,
    });
    const memberAdapter = createWorkspaceRequestAdapter({ request: createFetchRequest(application, member.cookie) });

    await expect(memberAdapter.listWorkspaceUsers(workspace.id, { signal: new AbortController().signal })).resolves.toEqual([
      expect.objectContaining({
        user_id: owner.session.id,
        name: "Ada Lovelace",
        email: "ada@example.com",
        role: "owner",
      }),
      expect.objectContaining({
        user_id: member.session.id,
        name: "Grace Hopper",
        email: "grace@example.com",
        role: "member",
      }),
    ]);

    const strangerAdapter = createWorkspaceRequestAdapter({
      request: createFetchRequest(application, stranger.cookie),
    });

    await expect(strangerAdapter.listWorkspaceUsers(workspace.id, { signal: new AbortController().signal })).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });
    const apiKey = (await workspaceControl.rotateApiKey({ workspaceId: workspace.id, userId: owner.session.id })).api_key;

    const apiKeyResponse = await application(
      new Request(`http://127.0.0.1:8787/v1/workspaces/${workspace.id}/users`, {
        headers: { authorization: `Bearer ${apiKey}` },
      }),
    );

    expect(apiKeyResponse.status).toBe(401);

    const ownerAdapter = createWorkspaceRequestAdapter({ request: createFetchRequest(application, owner.cookie) });
    await expect(
      ownerAdapter.applyWorkspaceMemberAction({
        workspaceId: workspace.id,
        targetUserId: member.session.id,
        action: "make_admin",
      }),
    ).resolves.toEqual({ workspace_id: workspace.id, user_id: member.session.id, action: "make_admin", role: "admin" });
    await expect(
      ownerAdapter.applyWorkspaceMemberAction({
        workspaceId: workspace.id,
        targetUserId: member.session.id,
        action: "make_owner",
      }),
    ).resolves.toEqual({ workspace_id: workspace.id, user_id: member.session.id, action: "make_owner", role: "owner" });
    await expect(
      memberAdapter.applyWorkspaceMemberAction({
        workspaceId: workspace.id,
        targetUserId: owner.session.id,
        action: "remove_user",
      }),
    ).resolves.toEqual({ workspace_id: workspace.id, user_id: owner.session.id, action: "remove_user", role: null });
    await expect(
      strangerAdapter.applyWorkspaceMemberAction({
        workspaceId: workspace.id,
        targetUserId: member.session.id,
        action: "remove_user",
      }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });
  } finally {
    await database.close();
  }
});
