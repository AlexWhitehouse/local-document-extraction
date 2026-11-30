import { readUserResponse } from "./testing/responseFixture";
import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { createLocalAuth } from "./localAuth";
import { createLocalSourceFileStore } from "./testing/localSourceFileStore";
import { createLocalWorkspaceDeletion } from "./localWorkspaceDeletion";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { createLocalWorkspaceProductStore } from "./localWorkspaceProductStore";

test("failed Workspace erasure retains durable cleanup intent that reconciliation completes idempotently", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-delete-recovery-"));
  const database = new Database(":memory:");

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL: "http://127.0.0.1:8787",
    database,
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

    const deletedWorkspace = workspaceControl.listAcceptedWorkspaces({
      userId: user.user.id,
      userName: user.user.name,
    })[0]!;

    workspaceControl.createWorkspace({ userId: user.user.id, name: "Remaining Workspace" });
    const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: deletedWorkspace.id });
    productStore.createTemplate({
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

    expect(workspaceControl.workspaceExists({ workspaceId: deletedWorkspace.id })).toBe(false);
    expect(workspaceControl.listWorkspaceDeletionIntents()).toEqual([deletedWorkspace.id]);
    await expect(stat(join(stateDirectory, "source-files", "workspaces", deletedWorkspace.id))).resolves.toBeDefined();

    workspaceControl.recordWorkspaceDeletionIntent({ workspaceId: "orphan" });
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
    expect(workspaceControl.listWorkspaceDeletionIntents()).toEqual([]);
    await expect(
      stat(join(stateDirectory, "data", "workspaces", `${deletedWorkspace.id}.sqlite`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(stateDirectory, "source-files", "workspaces", deletedWorkspace.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("reconciliation revokes a Workspace whose deletion intent was recorded before a crash", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-delete-revoke-recovery-"));
  const database = new Database(":memory:");

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL: "http://127.0.0.1:8787",
    database,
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

    const deletedWorkspace = workspaceControl.listAcceptedWorkspaces({
      userId: user.user.id,
      userName: user.user.name,
    })[0]!;

    const remainingWorkspace = workspaceControl.createWorkspace({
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

    workspaceControl.recordWorkspaceDeletionIntent({ workspaceId: deletedWorkspace.id });
    await createLocalWorkspaceDeletion({
      sourceFileStore: sourceFiles,
      stateDirectory,
      workspaceControl,
    }).reconcileInterruptedDeletions();

    expect(workspaceControl.workspaceExists({ workspaceId: deletedWorkspace.id })).toBe(false);
    expect(
      workspaceControl
        .listAcceptedWorkspaces({
          userId: user.user.id,
          userName: user.user.name,
        })
        .map((workspace) => workspace.id),
    ).toEqual([remainingWorkspace.workspace_id]);
    expect(workspaceControl.listWorkspaceDeletionIntents()).toEqual([]);
    await expect(
      stat(join(stateDirectory, "data", "workspaces", `${deletedWorkspace.id}.sqlite`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(stateDirectory, "source-files", "workspaces", deletedWorkspace.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("reconciliation erases only explicitly recorded Workspace deletion intents", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-delete-reconcile-scope-"));
  const database = new Database(":memory:");
  const workspaceControl = createLocalWorkspaceControl(database);
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });
  const orphanWorkspaceId = "workspace_orphan";
  const activeWorkspaceId = "workspace_active";

  try {
    for (const workspaceId of [orphanWorkspaceId, activeWorkspaceId]) {
      const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
      productStore.close();
      await sourceFiles.write({
        workspaceId,
        jobId: "job_invoice",
        mimeType: "image/png",
        bytes: new Uint8Array([137, 80, 78, 71]),
      });
    }

    workspaceControl.recordWorkspaceDeletionIntent({ workspaceId: orphanWorkspaceId });

    await createLocalWorkspaceDeletion({
      sourceFileStore: sourceFiles,
      stateDirectory,
      workspaceControl,
    }).reconcileInterruptedDeletions();

    await expect(stat(join(stateDirectory, "data", "workspaces", `${orphanWorkspaceId}.sqlite`))).rejects.toMatchObject(
      { code: "ENOENT" },
    );
    await expect(stat(join(stateDirectory, "source-files", "workspaces", orphanWorkspaceId))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      stat(join(stateDirectory, "data", "workspaces", `${activeWorkspaceId}.sqlite`)),
    ).resolves.toBeDefined();
    await expect(stat(join(stateDirectory, "source-files", "workspaces", activeWorkspaceId))).resolves.toBeDefined();
  } finally {
    database.close();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});
