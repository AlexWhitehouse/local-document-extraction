import { createRunnerInvoice, queueRunnerJob } from "./testing/runnerJobFixture";
import { testProductQueries } from "./testing/productDatabaseFixture";
import { createTestProductDirectory } from "./testing/productDatabaseFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { createLocalExtractionRunner } from "./testing/processingAdapter";
import type { LocalProductAnalytics, LocalWorkspaceProductAnalyticsEvent } from "./localProductAnalytics";
import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";
import {
  createConfiguredTestProductStore as createLocalWorkspaceProductStore,
  configureTestWorkspace,
} from "./testing/workspaceModelFixture";

test("the local extraction runner completes a queued job with normalized results and Source file cleanup", async () => {
  const stateDirectory = await createTestProductDirectory("document-extraction-local-runner-", ["workspace_research"]);
  const workspaceId = "workspace_research";
  const productStore = await createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const sourceFiles = createTestSourceStorage(stateDirectory).files;

  await createRunnerInvoice(productStore, "total");

  const { job, sourceFileKey } = await queueRunnerJob(productStore, workspaceId, "job_invoice", { sourceFiles });

  const runner = createLocalExtractionRunner({
    extract: async () => [
      { field_id: "total_amount", status: "ok", answer: "£12.50", confidence: 0.9, evidence: "Total due" },
    ],
    sourceFileStore: sourceFiles,
    stateDirectory,
  });

  await runner.run(job);

  expect(await productStore.getExtractionJob("job_invoice")).toMatchObject({
    job_id: "job_invoice",
    status: "completed",
    completed_attempt: 1,
    results: [
      {
        field_id: "total_amount",
        name: "Total Amount",
        data_type: "number",
        status: "ok",
        answer: 12.5,
        confidence: 0.9,
        evidence: "Total due",
      },
    ],
  });
  expect(await sourceFiles.read(sourceFileKey, workspaceId)).toBeNull();
});

test("the local extraction runner resolves current model settings for each extraction attempt", async () => {
  const stateDirectory = await createTestProductDirectory("document-extraction-dynamic-model-");
  const workspaceId = "workspace_dynamic_model";
  const productStore = await createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const analyticsEvents: LocalWorkspaceProductAnalyticsEvent[] = [];
  await configureTestWorkspace({
    stateDirectory,
    workspaceId,
    modelName: "initial/model",
    gatewayUrl: "https://initial-gateway.example/v1",
  });

  await productStore.createTemplate({
    templateId: "tpl_dynamic",
    name: "Dynamic model",
    description: null,
    fields: [{ id: "reference", name: "Reference", description: "Document reference.", data_type: "string" }],
    createdAt: "2026-07-09T12:00:00.000Z",
  });

  const { job } = await queueRunnerJob(productStore, workspaceId, "job_dynamic", {
    sourceFiles,
    templateId: "tpl_dynamic",
    sourceName: "dynamic.png",
  });

  const runner = createLocalExtractionRunner({
    extract: async () => [{ field_id: "reference", status: "ok", answer: "REF-1", confidence: 1, evidence: "REF-1" }],
    productAnalytics: {
      flush: async () => {},
      record: (event) => analyticsEvents.push(event),
    },
    sourceFileStore: sourceFiles,
    stateDirectory,
  });

  await configureTestWorkspace({
    stateDirectory,
    workspaceId,
    modelName: "updated/model",
    gatewayUrl: "http://127.0.0.1:11434/v1",
  });
  await runner.run(job);

  expect(analyticsEvents).toEqual([
    expect.objectContaining({
      type: "extraction_completed",
      extractionJobId: "job_dynamic",
      modelName: "updated/model",
    }),
  ]);
  expect(await productStore.getExtractionJob("job_dynamic")).toMatchObject({
    model_name: "updated/model",
  });

  const database = testProductQueries({ stateDirectory, workspaceId });

  expect(
    await database.get("SELECT model_name, model_gateway_route FROM jobs WHERE id = $1", "job_dynamic"),
  ).toEqual({
    model_name: "updated/model",
    model_gateway_route: "127.0.0.1",
  });
});

test("the local extraction runner records durable failures for missing Source files and model errors", async () => {
  const stateDirectory = await createTestProductDirectory("document-extraction-local-runner-failures-", ["workspace_research"]);
  const workspaceId = "workspace_research";
  const productStore = await createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const analyticsEvents: LocalWorkspaceProductAnalyticsEvent[] = [];

  const productAnalytics: LocalProductAnalytics = {
    flush: async () => {},
    record: (event) => analyticsEvents.push(event),
  };

  await createRunnerInvoice(productStore, "total");

  const { job: missingJob } = await queueRunnerJob(productStore, workspaceId, "job_missing_source", {
    missingKey: sourceFiles.newJobKey({ workspaceId, jobId: "job_missing_source", extension: "png" }),
    sourceName: "missing.png",
  });

  const { job, sourceFileKey: modelSourceFileKey } = await queueRunnerJob(productStore, workspaceId, "job_model_failure", {
    sourceFiles,
    submittedAt: "2026-07-09T12:02:00.000Z",
  });

  await configureTestWorkspace({
    stateDirectory,
    workspaceId,
    modelName: "failure/model",
    gatewayUrl: "https://failure-gateway.example/v1",
  });

  const runner = createLocalExtractionRunner({
    extract: async () => {
      throw new Error("LiteLLM is unavailable");
    },
    productAnalytics,
    sourceFileStore: sourceFiles,
    stateDirectory,
  });

  await runner.run(missingJob);
  await runner.run(job);

  expect(await productStore.getExtractionJob("job_missing_source")).toMatchObject({
    status: "failed",
    error_code: "missing_source_file",
    error_message: "Source file is missing from storage",
    model_name: "failure/model",
    results: [],
  });
  expect(await productStore.getExtractionJob("job_model_failure")).toMatchObject({
    status: "failed",
    error_code: "processing_error",
    error_message: "LiteLLM is unavailable",
    model_name: "failure/model",
    results: [],
  });
  expect(await sourceFiles.read(modelSourceFileKey, workspaceId)).not.toBeNull();
  expect(analyticsEvents).toEqual([
    expect.objectContaining({
      type: "extraction_failed",
      extractionJobId: "job_missing_source",
      errorCode: "missing_source_file",
    }),
    expect.objectContaining({
      type: "extraction_failed",
      extractionJobId: "job_model_failure",
      errorCode: "processing_error",
    }),
  ]);
});

test("a Source file cleanup failure leaves completed results intact", async () => {
  const stateDirectory = await createTestProductDirectory("document-extraction-local-runner-cleanup-", ["workspace_research"]);
  const workspaceId = "workspace_research";
  const productStore = await createLocalWorkspaceProductStore({ stateDirectory, workspaceId });
  const sourceFiles = createTestSourceStorage(stateDirectory).files;
  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    await createRunnerInvoice(productStore, "total");

    const { job, sourceFileKey } = await queueRunnerJob(productStore, workspaceId, "job_cleanup_failure", { sourceFiles });

    const runner = createLocalExtractionRunner({
      extract: async () => [{ field_id: "total_amount", status: "ok", answer: 12.5 }],
      sourceFileStore: {
        ...sourceFiles,
        deferDelete: async () => {
          throw new Error("Object storage unavailable");
        },
      },
      stateDirectory,
    });

    await runner.run(job);

    expect(await productStore.getExtractionJob("job_cleanup_failure")).toMatchObject({
      status: "completed",
      results: [expect.objectContaining({ field_id: "total_amount", answer: 12.5 })],
    });
    expect(await sourceFiles.read(sourceFileKey, workspaceId)).not.toBeNull();
  } finally {
    console.error = originalConsoleError;
  }
});
