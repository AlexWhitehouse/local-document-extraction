import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { createLocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createLocalExtractionRunner } from "./testing/processingAdapter";
import { configureTestWorkspace } from "./testing/workspaceModelFixture";

test("each claimed attempt checks configuration before reading Source bytes, without gateway retries or outcomes", async () => {
  const stateDirectory = await createTestProductDirectory(`${tmpdir()}/workspace-model-attempt-`, ["workspace_a"]);
  const workspaceId = "workspace_a";
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  await store.createTemplate({
    templateId: "tpl", name: "Test", description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: "2026-09-01T00:00:00.000Z",
  });
  let sourceReads = 0;
  let extractions = 0;
  let retries = 0;
  const gatewayOutcomes: string[] = [];

  const runner = createLocalExtractionRunner({
    stateDirectory,
    sourceFileStore: {
      ...createTestSourceStorage(stateDirectory).files,
      resolveProcessingSource: async () => {
        sourceReads += 1;
        throw new Error("Unexpected Source read");
      },
    },
    extract: async () => {
      extractions += 1;

      return [];
    },
    scheduleJob: async () => {
      retries += 1;
    },
    onGatewayOutcome: (outcome) => gatewayOutcomes.push(outcome),
  });

  try {
    for (const [id, errorCode] of [
      ["absent", "workspace_model_not_configured"],
      ["unreadable", "workspace_model_configuration_unavailable"],
    ]) {
      if (id === "unreadable") {
        await configureTestWorkspace({ stateDirectory, workspaceId });
        process.env.MODEL_CREDENTIAL_KEY = "b2".repeat(32);
      }

      await store.createQueuedExtractionJob({
        jobId: id!,
        templateId: "tpl",
        templateVersion: 1,
        sourceFileKey: `source/${id}`,
        sourceMimeType: "image/png",
        sourceName: "source.png",
        sourceFilePageCount: null,
        submittedAt: "2026-09-02T00:00:00Z",
      });
      await runner.run({
        job_id: id!,
        workspace_id: workspaceId,
        template_id: "tpl",
        template_version: 1,
        enqueued_at: "2026-09-02T00:00:00Z",
      });
      expect(await store.getExtractionJob(id!)).toMatchObject({
        status: "failed",
        error_code: errorCode,
        current_attempt: 1,
        model_configuration_revision: null,
      });
    }

    expect({ sourceReads, extractions, retries, gatewayOutcomes }).toEqual({
      sourceReads: 0,
      extractions: 0,
      retries: 0,
      gatewayOutcomes: [],
    });
    expect(await store.listRetainedTerminalSourceFiles({ failedBefore: "9999-01-01" })).toHaveLength(2);
  } finally {
    process.env.MODEL_CREDENTIAL_KEY = "a1".repeat(32);
    store.close();
    rmSync(stateDirectory, { recursive: true, force: true });
  }
});

test("an in-flight attempt keeps its configuration snapshot when the Workspace is cleared", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "workspace-model-snapshot-"));
  const workspaceId = "workspace_a";
  const initial = await configureTestWorkspace({ stateDirectory, workspaceId, modelName: "initial/model" });
  const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  await store.createTemplate({
    templateId: "tpl", name: "Test", description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: "2026-09-01T00:00:00.000Z",
  });

  const { files } = createTestSourceStorage(stateDirectory);

  try {
    const sourceFileKey = await files.write({ workspaceId, jobId: "job", mimeType: "image/png", bytes: new Uint8Array([1]) });
    await store.createQueuedExtractionJob({
      jobId: "job",
      templateId: "tpl",
      templateVersion: 1,
      sourceFileKey,
      sourceMimeType: "image/png",
      sourceName: "source.png",
      sourceFilePageCount: null,
      submittedAt: "2026-09-02T00:00:00Z",
    });

    const runner = createLocalExtractionRunner({
      stateDirectory,
      sourceFileStore: {
        ...files,
        resolveProcessingSource: async (...args) => {
          expect(await store.clearModelConfiguration(initial!.revision)).toBe(true);

          return files.resolveProcessingSource(...args);
        },
      },
      extract: async () => [],
    });

    await runner.run({
      job_id: "job",
      workspace_id: workspaceId,
      template_id: "tpl",
      template_version: 1,
      enqueued_at: "2026-09-02T00:00:00Z",
    });
    expect(await store.getModelConfiguration()).toBeNull();
    expect(await store.getExtractionJob("job")).toMatchObject({
      status: "completed",
      model_name: "initial/model",
      model_configuration_revision: initial!.revision,
    });
  } finally {
    process.env.MODEL_CREDENTIAL_KEY = "a1".repeat(32);
    store.close();
    rmSync(stateDirectory, { recursive: true, force: true });
  }
});
