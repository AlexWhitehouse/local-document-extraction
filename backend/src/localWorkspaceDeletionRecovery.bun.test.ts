import { testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { readUserResponse } from "./testing/responseFixture";
import { expect, test } from "bun:test";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLocalAuth } from "./localAuth";
import { createLocalSourceFileStore } from "./testing/localSourceFileStore";

import { createLocalWorkspaceControl } from "./localWorkspaceControl";

test("failed Workspace erasure retains durable cleanup intent that reconciliation completes idempotently", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-delete-recovery-"));
  const database = await createTestControlDatabase();

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL: "http://127.0.0.1:8787",
    pool: database.pool,
    mailSink: { capture: async () => undefined },
    secret: "01234567890123456789012345678901",
  });

  const workspaceControl = createLocalWorkspaceControl(database);
  const localSourceFiles = createLocalSourceFileStore({ stateDirectory });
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

  try {
    const signUp = await auth.handler(
      new Request("http://127.0.0.1:8787/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada Lovelace", email: "ada@example.com", password: "Strong1!" }),
      }),
    );

    const user = await readUserResponse(signUp);

    const deletedWorkspace = (await workspaceControl.listAcceptedWorkspaces({
      userId: user.user.id,
      userName: user.user.name,
    }))[0]!;

    await workspaceControl.createWorkspace({ userId: user.user.id, name: "Remaining Workspace" });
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

    await expect(deletion.deleteWorkspace({ workspaceId: deletedWorkspace.id, userId: user.user.id })).rejects.toThrow(
      "Source storage is temporarily unavailable",
    );
    // Runtime caches are released only once erasure has completed.
    expect(erased).toEqual([]);

    expect(await workspaceControl.workspaceExists({ workspaceId: deletedWorkspace.id })).toBe(false);
    expect(await workspaceControl.listWorkspaceDeletionIntents()).toEqual([deletedWorkspace.id]);
    await expect(stat(join(stateDirectory, "source-files", "workspaces", deletedWorkspace.id))).resolves.toBeDefined();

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
    await expect(stat(join(stateDirectory, "source-files", "workspaces", deletedWorkspace.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("reconciliation revokes a Workspace whose deletion intent was recorded before a crash", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-delete-revoke-recovery-"));
  const database = await createTestControlDatabase();

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL: "http://127.0.0.1:8787",
    pool: database.pool,
    mailSink: { capture: async () => undefined },
    secret: "01234567890123456789012345678901",
  });

  const workspaceControl = createLocalWorkspaceControl(database);
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });

  try {
    const signUp = await auth.handler(
      new Request("http://127.0.0.1:8787/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada Lovelace", email: "ada@example.com", password: "Strong1!" }),
      }),
    );

    const user = await readUserResponse(signUp);

    const deletedWorkspace = (await workspaceControl.listAcceptedWorkspaces({
      userId: user.user.id,
      userName: user.user.name,
    }))[0]!;

    const remainingWorkspace = await workspaceControl.createWorkspace({
      userId: user.user.id,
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
          userId: user.user.id,
          userName: user.user.name,
        }))
        .map((workspace) => workspace.id),
    ).toEqual([remainingWorkspace.workspace_id]);
    expect(await workspaceControl.listWorkspaceDeletionIntents()).toEqual([]);
    expect(await testProductQueries({ stateDirectory, workspaceId: deletedWorkspace.id }).all("SELECT id FROM templates")).toEqual([]);
    await expect(stat(join(stateDirectory, "source-files", "workspaces", deletedWorkspace.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("reconciliation erases only explicitly recorded Workspace deletion intents", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-delete-reconcile-scope-"));
  const database = await createTestControlDatabase();
  const workspaceControl = createLocalWorkspaceControl(database);
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });
  const orphanWorkspaceId = "workspace_orphan";
  const activeWorkspaceId = "workspace_active";

  try {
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
    await expect(stat(join(stateDirectory, "source-files", "workspaces", orphanWorkspaceId))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await testProductQueries({ stateDirectory, workspaceId: activeWorkspaceId }).all("SELECT id FROM templates")).not.toEqual([]);
    await expect(stat(join(stateDirectory, "source-files", "workspaces", activeWorkspaceId))).resolves.toBeDefined();
  } finally {
    await database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
