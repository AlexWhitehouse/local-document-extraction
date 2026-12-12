import { createOwnerWorkspace } from "./testing/localAuthTestClient";
import { createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { createLocalLiveUpdateHub } from "./localLiveUpdateHub";
import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";

test("Workspace deletion emits a privacy-safe Workspace access invalidation after revocation", async () => {
  const { stateDirectory, workspaceControl, user, workspace: deletedWorkspace } = await createOwnerWorkspace("document-extraction-delete-invalidation-");
  const liveUpdateHub = createLocalLiveUpdateHub();
  const messages: string[] = [];

  await workspaceControl.createWorkspace({ userId: user.id, name: "Remaining Workspace" });
  liveUpdateHub.subscribe({
    workspaceId: deletedWorkspace.id,
    socket: { send: (message) => messages.push(message) },
  });

  await createLocalWorkspaceDeletion({
    onWorkspaceAccessRevoked: liveUpdateHub.broadcastWorkspaceContextInvalidation,
    sourceFileStore: createTestSourceStorage(stateDirectory).files,
    stateDirectory,
    workspaceControl,
  }).deleteWorkspace({ workspaceId: deletedWorkspace.id, userId: user.id });

  expect(messages).toHaveLength(1);
  expect(JSON.parse(messages[0]!)).toEqual({
    version: 1,
    events: [
      {
        type: "workspace_context_invalidated",
        reason: "workspace_access",
        occurred_at: expect.any(String),
      },
    ],
  });
  expect(messages[0]).not.toContain("ada@example.com");
  expect(messages[0]).not.toContain("source");
});
