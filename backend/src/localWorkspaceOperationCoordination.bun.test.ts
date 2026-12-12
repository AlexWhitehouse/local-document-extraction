import { createProductAuth, createSignedInUser } from "./testing/localAuthTestClient";
import { testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";
import { configureTestWorkspace } from "./testing/workspaceModelFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";

test("Workspace deletion drains admitted product work and rejects new product HTTP requests", async () => {
  const { stateDirectory, auth, verificationLinks, workspaceControl } = await createProductAuth("document-extraction-operation-coordination-");
  const originalAssertWorkspaceDeletion = workspaceControl.assertWorkspaceDeletion;
  let deletionPolicyChecked: () => void = () => {};

  const deletionPolicyCheckedPromise = new Promise<void>((resolve) => {
    deletionPolicyChecked = resolve;
  });

  workspaceControl.assertWorkspaceDeletion = async (input) => {
    await originalAssertWorkspaceDeletion(input);
    deletionPolicyChecked();
  };

  const { files: localSourceFiles, s3 } = createTestSourceStorage(stateDirectory);
  let sourceWriteReached: () => void = () => {};

  let releaseSourceWrite: () => void = () => {};

  const sourceWriteReachedPromise = new Promise<void>((resolve) => {
    sourceWriteReached = resolve;
  });

  const releaseSourceWritePromise = new Promise<void>((resolve) => {
    releaseSourceWrite = resolve;
  });

  const sourceFiles = {
    ...localSourceFiles,
    promoteTemporary: async (input: Parameters<typeof localSourceFiles.promoteTemporary>[0]) => {
      const sourceFileKey = await localSourceFiles.promoteTemporary(input);
      sourceWriteReached();
      await releaseSourceWritePromise;

      return sourceFileKey;
    },
  };

  const application = createLocalApplication({
    auth,
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
  });

  try {
    const { cookie, session } = await createSignedInUser({
      application, auth, verificationLinks, name: "Ada Lovelace", email: "ada@example.com",
    });

    const deletedWorkspace = (await workspaceControl.listAcceptedWorkspaces({
      userId: session.id,
      userName: session.name,
    }))[0]!;

    await configureTestWorkspace({ stateDirectory, workspaceId: deletedWorkspace.id });
    await workspaceControl.createWorkspace({ userId: session.id, name: "Remaining Workspace" });
    const headers = { cookie, "x-workspace-id": deletedWorkspace.id };
    const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: deletedWorkspace.id });
    await productStore.createTemplate({
      templateId: "tpl_invoice",
      name: "Invoice",
      description: "Extract invoice details.",
      fields: [{ id: "invoice_number", name: "Invoice number", description: "Invoice number.", data_type: "string" }],
      createdAt: "2026-07-10T12:00:00.000Z",
    });
    productStore.close();

    const admittedSubmission = application(
      new Request("http://127.0.0.1:8787/v1/extract", {
        method: "POST",
        headers,
        body: documentFormData("tpl_invoice", "admitted.png"),
      }),
    );

    await sourceWriteReachedPromise;

    const deletion = application(
      new Request(`http://127.0.0.1:8787/v1/workspaces/${deletedWorkspace.id}`, {
        method: "DELETE",
        headers: { cookie },
      }),
    );

    await deletionPolicyCheckedPromise;

    const templateResponse = await application(
      new Request("http://127.0.0.1:8787/v1/templates", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Blocked template",
          fields: [{ name: "Value", description: "A value.", data_type: "string" }],
        }),
      }),
    );

    const jobResponse = await application(new Request("http://127.0.0.1:8787/v1/jobs", { headers }));

    const rejectedSubmission = await application(
      new Request("http://127.0.0.1:8787/v1/extract", {
        method: "POST",
        headers,
        body: documentFormData("tpl_invoice", "rejected.png"),
      }),
    );

    for (const response of [templateResponse, jobResponse, rejectedSubmission]) {
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: { code: "workspace_deleting", message: "Workspace deletion is in progress" },
      });
    }

    releaseSourceWrite();
    // Deletion cancels the pending durable commit before acceptance.
    expect((await admittedSubmission).status).toBe(499);
    expect((await deletion).status).toBe(200);
    expect(await testProductQueries({ stateDirectory, workspaceId: deletedWorkspace.id }).all("SELECT id FROM templates")).toEqual([]);
    expect(s3.objects.size).toBe(0);
  } finally {
    releaseSourceWrite();
  }
});

function documentFormData(templateId: string, name: string): FormData {
  const formData = new FormData();
  formData.append("template_id", templateId);
  formData.append("document", new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" }));

  return formData;
}
