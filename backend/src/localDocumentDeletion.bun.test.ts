import { testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, createLocalWorkspaceProductStore as openLocalWorkspaceProductStore, createLocalWorkspaceProductStoreRegistry, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalApplication, createLocalSourceFileRetention } from "./testing/productRuntimeFixture";
import { readObjectResponse, readUserResponse } from "./testing/responseFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @ts-expect-error The frontend's JavaScript sources are type-checked by its Vite build.
import { createDocumentRequestAdapter } from "../../frontend/src/features/documents/documentRequestAdapter.js";

import { createLocalAuth } from "./localAuth";
import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";

import { createFetchRequest, createSignedInUser } from "./testing/localAuthTestClient";

test("terminal Document deletion crosses the adapter and Fetch application without affecting other product data", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-document-delete-"));
  const database = testProductDatabase(stateDirectory);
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
  const sourceFiles = createTestSourceStorage(stateDirectory).files;

  const application = createLocalApplication({
    auth,
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
  });

  try {
    const owner = await createSignedInUser({
      application,
      auth,
      email: "ada@example.com",
      name: "Ada Lovelace",
      verificationLinks,
    });

    const stranger = await createSignedInUser({
      application,
      auth,
      email: "grace@example.com",
      name: "Grace Hopper",
      verificationLinks,
    });

    const workspace = (await workspaceControl.listAcceptedWorkspaces({
      userId: owner.session.id,
      userName: owner.session.name,
    }))[0]!;

    const sourceKeys = await createTerminalJobs({ sourceFiles, stateDirectory, workspaceId: workspace.id });
    const beforeDeletion = openLocalWorkspaceProductStore({ stateDirectory, workspaceId: workspace.id })!;
    expect(await beforeDeletion.getExtractionJob("job_completed")).toEqual(expect.objectContaining({ status: "completed" }));
    beforeDeletion.close();

    const ownerAdapter = createDocumentRequestAdapter({
      request: createFetchRequest(application, owner.cookie, workspace.id),
    });

    const completedDeletion = await ownerAdapter.deleteDocument("job_completed");
    expect(completedDeletion).toEqual({
      deleted: true,
      job_id: "job_completed",
    });
    await expect(sourceFiles.read(sourceKeys.completed, workspace.id)).resolves.toBeNull();
    const afterCompleted = openLocalWorkspaceProductStore({ stateDirectory, workspaceId: workspace.id })!;
    expect(await afterCompleted.getExtractionJob("job_completed")).toBeNull();
    expect(await afterCompleted.getExtractionJob("job_failed")).toEqual(expect.objectContaining({ status: "failed" }));
    expect(await afterCompleted.getExtractionJob("job_queued")).toEqual(expect.objectContaining({ status: "queued" }));
    expect(await afterCompleted.getTemplate("tpl_invoice")).toEqual(expect.objectContaining({ id: "tpl_invoice" }));
    afterCompleted.close();
    const productDatabase = testProductQueries({ stateDirectory, workspaceId: workspace.id });

    expect(await productDatabase.all("SELECT job_id FROM job_results WHERE job_id = $1", "job_completed")).toEqual([]);
    expect(await productDatabase.all("SELECT job_id FROM source_files WHERE job_id = $1", "job_completed")).toEqual(
      [],
    );

    await expect(ownerAdapter.deleteDocument("job_failed")).resolves.toEqual({
      deleted: true,
      job_id: "job_failed",
    });
    await expect(sourceFiles.read(sourceKeys.failed, workspace.id)).resolves.toBeNull();
    await expect(ownerAdapter.deleteDocument("job_completed")).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
    await expect(ownerAdapter.deleteDocument("job_queued")).resolves.toEqual({
      deleted: true,
      job_id: "job_queued",
    });
    await expect(sourceFiles.read(sourceKeys.queued, workspace.id)).resolves.toBeNull();

    const strangerAdapter = createDocumentRequestAdapter({
      request: createFetchRequest(application, stranger.cookie, workspace.id),
    });

    await expect(strangerAdapter.deleteDocument("job_api_key")).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
    });

    const apiKey = (await workspaceControl.rotateApiKey({ workspaceId: workspace.id, userId: owner.session.id })).api_key;
    const collectionUrl = "http://127.0.0.1:8787/v1/jobs";

    const anonymousCollectionDeletion = await application(new Request(collectionUrl, { method: "DELETE" }));
    expect(anonymousCollectionDeletion.status).toBe(401);

    const collectionDeletion = await application(
      new Request(collectionUrl, { method: "DELETE", headers: { authorization: `Bearer ${apiKey}` } }),
    );

    expect(collectionDeletion.status).toBe(404);
    expect(await readObjectResponse(collectionDeletion)).toEqual({ error: { code: "not_found", message: "Job not found" } });

    const apiKeyResponse = await application(
      new Request("http://127.0.0.1:8787/v1/jobs/job_api_key", {
        method: "DELETE",
        headers: { authorization: `Bearer ${apiKey}` },
      }),
    );

    expect(apiKeyResponse.status).toBe(200);
    await expect(sourceFiles.read(sourceKeys.apiKey, workspace.id)).resolves.toBeNull();
  } finally {
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test.each(["failed unlink", "interrupted deletion"])("Source cleanup survives restart after %s", async (failure) => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-delete-recovery-"));
  const database = testProductDatabase(stateDirectory);

  const auth = await createLocalAuth({
    pool: database.pool,
    baseURL: "http://127.0.0.1:8787",
    requireEmailVerification: false,
    secret: "01234567890123456789012345678901",
    mailSink: { capture: async () => {} },
  });

  const control = createLocalWorkspaceControl(database);
  const files = createTestSourceStorage(stateDirectory).files;
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  let restarted: ReturnType<typeof createLocalWorkspaceProductStoreRegistry> | undefined;

  try {
    const signup = await auth.handler(
      new Request("http://127.0.0.1:8787/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Owner", email: "owner@example.org", password: "Strong1!" }),
      }),
    );

    const { user } = await readUserResponse(signup);
    const workspace = await control.createWorkspace({ userId: user.id, name: "Recovery" });
    const apiKey = (await control.rotateApiKey({ workspaceId: workspace.workspace_id, userId: user.id })).api_key;
    const keys = await createTerminalJobs({ sourceFiles: files, stateDirectory, workspaceId: workspace.workspace_id });

    if (failure === "failed unlink") {
      const application = createLocalApplication({
        auth,
        stateDirectory,
        workspaceControl: control,
        productStoreRegistry: registry,
        sourceFileStore: {
          ...files,
          delete: async () => {
            throw new Error("simulated EIO");
          },
        },
      });

      const response = await application(
        new Request("http://127.0.0.1:8787/v1/jobs/job_failed", {
          method: "DELETE",
          headers: { authorization: `Bearer ${apiKey}`, origin: "https://external-client.example.org" },
        }),
      );

      expect(response.status).toBe(200);
    } else {
      const lease = registry.acquire({ workspaceId: workspace.workspace_id })!;
      await lease.store.deleteExtractionJob({ jobId: "job_failed" });
      lease.release(); // Simulate process exit after committing metadata deletion.
    }

    registry.closeAll();
    expect(await files.read(keys.failed, workspace.workspace_id)).not.toBeNull();
    restarted = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
    const lease = restarted.acquire({ workspaceId: workspace.workspace_id })!;

    try {
      expect(await lease.store.getExtractionJob("job_failed")).toBeNull();
      expect(await lease.store.listRetainedTerminalSourceFiles({ failedBefore: "2000-01-01T00:00:00.000Z" })).toContainEqual({
        job_id: "job_failed",
        source_file_key: keys.failed,
        retained_object_key: null,
      });
    } finally {
      lease.release();
    }

    const retention = createLocalSourceFileRetention({
      stateDirectory,
      productStoreRegistry: restarted,
      sourceFileStore: files,
    });

    await retention.run();
    await retention.run();
    expect(await files.read(keys.failed, workspace.workspace_id)).toBeNull();
    expect(retention.snapshot().failures).toBe(0);
  } finally {
    registry.closeAll();
    restarted?.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

async function createTerminalJobs({
  sourceFiles,
  stateDirectory,
  workspaceId,
}: {
  sourceFiles: ReturnType<typeof createTestSourceStorage>["files"];
  stateDirectory: string;
  workspaceId: string;
}) {
  const sourceKeys = {
    completed: await writeSource(sourceFiles, workspaceId, "job_completed"),
    failed: await writeSource(sourceFiles, workspaceId, "job_failed"),
    queued: await writeSource(sourceFiles, workspaceId, "job_queued"),
    apiKey: await writeSource(sourceFiles, workspaceId, "job_api_key"),
  };

  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });

  try {
    await store.createTemplate({
      templateId: "tpl_invoice",
      name: "Invoice",
      description: null,
      fields: [{ id: "invoice_number", name: "Invoice number", description: "Invoice number", data_type: "string" }],
      createdAt: "2026-07-10T12:00:00.000Z",
    });

    for (const [jobId, sourceFileKey] of [
      ["job_completed", sourceKeys.completed],
      ["job_failed", sourceKeys.failed],
      ["job_queued", sourceKeys.queued],
      ["job_api_key", sourceKeys.apiKey],
    ]) {
      await store.createQueuedExtractionJob({
        jobId,
        templateId: "tpl_invoice",
        templateVersion: 1,
        sourceFileKey,
        sourceMimeType: "image/png",
        sourceName: `${jobId}.png`,
        sourceFilePageCount: null,
        submittedAt: "2026-07-10T12:00:00.000Z",
      });
    }

    await store.claimExtractionJobForProcessing({
      jobId: "job_completed",
      attempt: 1,
      claimedAt: "2026-07-10T12:01:00.000Z",
    });
    await store.completeExtractionJob({
      jobId: "job_completed",
      attempt: 1,
      completedAt: "2026-07-10T12:02:00.000Z",
      modelName: "test-model",
      route: "test-route",
      results: [
        {
          field_id: "invoice_number",
          status: "ok",
          answer: "INV-001",
          normalized_value: "INV-001",
          confidence: 1,
          evidence: null,
        },
      ],
    });

    for (const jobId of ["job_failed", "job_api_key"]) {
      await store.claimExtractionJobForProcessing({
        jobId,
        attempt: 1,
        claimedAt: "2026-07-10T12:01:00.000Z",
      });
      await store.failExtractionJob({
        jobId,
        attempt: 1,
        failedAt: "2026-07-10T12:02:00.000Z",
        errorCode: "test_failure",
        errorMessage: "Test failure",
      });
    }
  } finally {
    store.close();
  }

  return sourceKeys;
}

async function writeSource(
  sourceFiles: ReturnType<typeof createTestSourceStorage>["files"],
  workspaceId: string,
  jobId: string,
) {
  return sourceFiles.write({
    workspaceId,
    jobId,
    mimeType: "image/png",
    bytes: new Uint8Array([137, 80, 78, 71]),
  });
}
