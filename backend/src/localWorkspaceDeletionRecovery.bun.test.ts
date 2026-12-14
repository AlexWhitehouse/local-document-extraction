import { createOwnerWorkspace } from "./testing/localAuthTestClient";
import { testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";

import { createLocalWorkspaceControl } from "./localWorkspaceControl";

test("failed Workspace erasure retains durable cleanup intent that reconciliation completes idempotently", async () => {
  const { stateDirectory, workspaceControl, user, workspace: deletedWorkspace } = await createOwnerWorkspace("document-extraction-delete-recovery-");
  const { files: localSourceFiles, s3 } = createTestSourceStorage(stateDirectory);
  let failSourceErasure = true;
  let now = Date.now();
  let failedAttempts = 0;

  const sourceFiles = {
    ...localSourceFiles,
    eraseWorkspace: async (workspaceId: string) => {
      if (failSourceErasure && workspaceId !== "orphan") {
        failedAttempts += 1;
        throw new Error("Source storage is temporarily unavailable");
      }

      await localSourceFiles.eraseWorkspace(workspaceId);
    },
  };

  await workspaceControl.createWorkspace({ userId: user.id, name: "Remaining Workspace" });
  const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: deletedWorkspace.id });
  await productStore.createTemplate({
    templateId: "tpl_invoice",
    name: "Invoice",
    description: "Extract invoice details.",
    fields: [{ id: "invoice_number", name: "Invoice number", description: "Invoice number.", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });
  productStore.close();
  await localSourceFiles.write({
    workspaceId: deletedWorkspace.id,
    jobId: "job_invoice",
    mimeType: "image/png",
    bytes: new Uint8Array([137, 80, 78, 71]),
  });
  const erased: string[] = [];

  const deletion = createLocalWorkspaceDeletion({
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
    onWorkspaceErased: (workspaceId) => erased.push(workspaceId),
    now: () => now,
  });

  await expect(deletion.deleteWorkspace({ workspaceId: deletedWorkspace.id, userId: user.id })).rejects.toThrow(
    "Source storage is temporarily unavailable",
  );
  // Runtime caches are released only once erasure has completed.
  expect(erased).toEqual([]);

  expect(await workspaceControl.workspaceExists({ workspaceId: deletedWorkspace.id })).toBe(false);
  expect(await workspaceControl.listWorkspaceDeletionIntents()).toEqual([deletedWorkspace.id]);
  expect(Array.from(s3.objects.keys()).some((key) => key.includes(`/workspaces/${deletedWorkspace.id}/working/`))).toBe(true);

  await workspaceControl.recordWorkspaceDeletionIntent({ workspaceId: "orphan" });
  await deletion.reconcileInterruptedDeletions();
  expect(erased).toEqual(["orphan"]);
  expect(failedAttempts).toBe(2);

  failSourceErasure = false;
  await deletion.reconcileInterruptedDeletions();
  expect(erased).toEqual(["orphan"]);
  now += 60_000;
  await deletion.reconcileInterruptedDeletions();
  await deletion.reconcileInterruptedDeletions();

  expect(erased).toEqual(["orphan", deletedWorkspace.id]);
  expect(await workspaceControl.listWorkspaceDeletionIntents()).toEqual([]);
  expect(await testProductQueries({ stateDirectory, workspaceId: deletedWorkspace.id }).all("SELECT id FROM templates")).toEqual([]);
  expect(Array.from(s3.objects.keys()).some((key) => key.includes(`/workspaces/${deletedWorkspace.id}/working/`))).toBe(false);
});

test("reconciliation revokes a Workspace whose deletion intent was recorded before a crash", async () => {
  const { stateDirectory, workspaceControl, user, workspace: deletedWorkspace } = await createOwnerWorkspace("document-extraction-delete-revoke-recovery-");
  const { files: sourceFiles, s3 } = createTestSourceStorage(stateDirectory);

  const remainingWorkspace = await workspaceControl.createWorkspace({
    userId: user.id,
    name: "Remaining Workspace",
  });

  const productStore = createLocalWorkspaceProductStore({
    stateDirectory,
    workspaceId: deletedWorkspace.id,
  });

  productStore.close();
  await sourceFiles.write({
    workspaceId: deletedWorkspace.id,
    jobId: "job_invoice",
    mimeType: "image/png",
    bytes: new Uint8Array([137, 80, 78, 71]),
  });

  await workspaceControl.recordWorkspaceDeletionIntent({ workspaceId: deletedWorkspace.id });
  await createLocalWorkspaceDeletion({
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
  }).reconcileInterruptedDeletions();

  expect(await workspaceControl.workspaceExists({ workspaceId: deletedWorkspace.id })).toBe(false);
  expect(
    (await workspaceControl
      .listAcceptedWorkspaces({
        userId: user.id,
        userName: user.name,
      }))
      .map((workspace) => workspace.id),
  ).toEqual([remainingWorkspace.workspace_id]);
  expect(await workspaceControl.listWorkspaceDeletionIntents()).toEqual([]);
  expect(await testProductQueries({ stateDirectory, workspaceId: deletedWorkspace.id }).all("SELECT id FROM templates")).toEqual([]);
  expect(Array.from(s3.objects.keys()).some((key) => key.includes(`/workspaces/${deletedWorkspace.id}/working/`))).toBe(false);
});

test("reconciliation erases only explicitly recorded Workspace deletion intents", async () => {
  const stateDirectory = await createTestProductDirectory("document-extraction-delete-reconcile-scope-", ["workspace_orphan", "workspace_active"]);
  const database = testProductDatabase(stateDirectory);
  const workspaceControl = createLocalWorkspaceControl(database);
  const { files: sourceFiles, s3 } = createTestSourceStorage(stateDirectory);
  const orphanWorkspaceId = "workspace_orphan";
  const activeWorkspaceId = "workspace_active";

  for (const workspaceId of [orphanWorkspaceId, activeWorkspaceId]) {
    const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
    await productStore.createTemplate({
      templateId: "tpl", name: "Invoice", description: null, createdAt: "2026-01-01T00:00:00.000Z",
      fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    });
    productStore.close();
    await sourceFiles.write({
      workspaceId,
      jobId: "job_invoice",
      mimeType: "image/png",
      bytes: new Uint8Array([137, 80, 78, 71]),
    });
  }

  await workspaceControl.recordWorkspaceDeletionIntent({ workspaceId: orphanWorkspaceId });

  await createLocalWorkspaceDeletion({
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
  }).reconcileInterruptedDeletions();

  expect(await testProductQueries({ stateDirectory, workspaceId: orphanWorkspaceId }).all("SELECT id FROM templates")).toEqual([]);
  expect(Array.from(s3.objects.keys()).some((key) => key.includes(`/workspaces/${orphanWorkspaceId}/working/`))).toBe(false);
  expect(await testProductQueries({ stateDirectory, workspaceId: activeWorkspaceId }).all("SELECT id FROM templates")).not.toEqual([]);
  expect(Array.from(s3.objects.keys()).some((key) => key.includes(`/workspaces/${activeWorkspaceId}/working/`))).toBe(true);
});
