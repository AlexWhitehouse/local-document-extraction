import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalApplication, createLocalSourceFileRetention, createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { readTextFieldsResponse, readJobAdmission } from "./testing/responseFixture";

import { workspaceControlFixture, workspaceFixture } from "./testing/workspaceControlFixture";
import { afterEach, expect, test } from "bun:test";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";

import type { S3SourceStorageConfiguration } from "./localConfiguration";
import { createLocalExtractionRunner } from "./testing/processingAdapter";

import { createLocalSourceFileStore } from "./testing/localSourceFileStore";
import { createLocalSourceObjectCleanup } from "./localSourceObjectCleanup";
import { createLocalSourceObjectManifest, INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import { createLocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";

import { createS3SourceObjectStore } from "./s3SourceObjectStore";
import { startFakeS3Server } from "./testing/fakeS3Server";
import { configureTestWorkspace } from "./testing/workspaceModelFixture";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const LATER = 60 * 60_000;

async function s3Harness({ failLink = false, maxConcurrentReads }: {
  failLink?: boolean;
  maxConcurrentReads?: number;
} = {}) {
  const s3 = startFakeS3Server();
  cleanups.push(s3.stop);
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "retained-source-objects-"));
  cleanups.push(() => rm(stateDirectory, { recursive: true, force: true }));

  const workspace = workspaceFixture({
    id: "workspace_a",
    name: "A",
    max_source_file_bytes: 1024 * 1024,
    source_retention_disabled: false,
  });

  let workspaceExists = true;
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  cleanups.push(registry.closeAll);
  await configureTestWorkspace({ stateDirectory, workspaceId: workspace.id });
  const lease = registry.acquire({ workspaceId: workspace.id, mode: "existing" })!;

  try {
    await lease.store.createTemplate({
      templateId: "tpl_invoice",
      name: "Invoice",
      description: null,
      fields: [{ id: "total", name: "Total", data_type: "number", description: "Invoice total" }],
      createdAt: new Date().toISOString(),
    });
  } finally {
    lease.release();
  }

  const controlDatabase = await createTestControlDatabase();
  cleanups.push(async () => await controlDatabase.close());
  const manifest = createLocalSourceObjectManifest(controlDatabase);

  const configuration: S3SourceStorageConfiguration = {
    bucket: "documents",
    region: "us-east-1",
    endpoint: s3.endpoint,
    forcePathStyle: true,
    prefix: "document-extraction/",
    accessKeyId: "test-access",
    secretAccessKey: "test-secret",
  };

  const store = createS3SourceObjectStore(configuration, { writeDeadlineMs: 2_000, readDeadlineMs: 2_000 });
  const namespace = await manifest.namespace();
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });

  const workspaceControl = workspaceControlFixture({
    authorizeApiKey: async ({ apiKey }: { apiKey: string }) => (apiKey === "key-a" ? workspace : null),
    hasPendingStarterTemplateBootstrap: async () => false,
    workspaceExists: async () => workspaceExists,
  });

  const application = createLocalApplication({
    auth: { handler: async () => new Response(null), getSession: async () => null },
    workspaceControl,
    stateDirectory,
    productStoreRegistry: registry,
    sourceFileStore: sourceFiles,
    sourceStorage: { provider: "s3", originalRetentionEnabled: true, workspaceOverridesEnabled: false, s3: configuration },
    sourceObjects: createLocalRetainedSourceObjects({
      manifest: failLink
        ? {
            ...manifest,
            link: async () => {
              throw new Error("control database I/O error");
            },
          }
        : manifest,
      installation: configuration,
      namespace,
      createStore: () => store,
      maxConcurrentReads,
    }),
    scheduleQueuedJob: async () => {},
  });

  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", "Bearer key-a");

    return application(new Request(`http://localhost/v1${path}`, { ...init, headers }));
  };

  const submit = async (bytes: Uint8Array) => {
    const body = new FormData();
    body.set("document", new File([new Uint8Array(bytes)], "invoice.pdf", { type: "application/pdf" }));
    body.set("template_id", "tpl_invoice");

    return call("/extract", { method: "POST", body });
  };

  const cleanupAt = (at: number) =>
    createLocalSourceObjectCleanup({
      manifest,
      storeFor: async () => store,
      productStoreRegistry: registry,
      workspaceControl,
      now: () => at,
      random: () => 0.5,
    });

  const retained = async (jobId: string) => {
    const current = registry.acquire({ workspaceId: workspace.id, mode: "existing" })!;

    try {
      return await current.store.getRetainedSourceFile(jobId);
    } finally {
      current.release();
    }
  };

  const workingFiles = async () =>
    (await readdir(join(stateDirectory, "source-files"), { recursive: true }).catch(() => new Array<string>())).filter(
      (name) => /source\.[a-z]+$/.test(String(name)),
    );

  return {
    s3,
    manifest,
    store,
    registry,
    sourceFiles,
    stateDirectory,
    workspace,
    call,
    submit,
    cleanupAt,
    retained,
    workingFiles,
    setWorkspaceExists: (value: boolean) => {
      workspaceExists = value;
    },
  };
}

async function pdfBytes(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.addPage();

  return pdf.save();
}

test("an S3-retained original is saved with a single PUT before acceptance and survives working-copy cleanup", async () => {
  const harness = await s3Harness();
  const original = await pdfBytes();
  const response = await harness.submit(original);
  expect(response.status).toBe(202);
  const { job_id: jobId } = await readJobAdmission(response);

  const retained = (await harness.retained(jobId))!;
  expect(retained.retained_object_key).toMatch(
    new RegExp(
      `^document-extraction/${await harness.manifest.namespace()}/workspaces/workspace_a/jobs/${jobId}/[0-9a-f-]{36}\\.pdf$`,
    ),
  );
  expect(harness.s3.objects.get(retained.retained_object_key!)?.bytes).toEqual(new Uint8Array(original));
  expect(harness.s3.objects.get(retained.retained_object_key!)?.type).toBe("application/pdf");
  expect(harness.s3.state.multipartRequests).toBe(0);
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 1, deleting: 0 });

  await createLocalExtractionRunner({
    extract: async () => [{ field_id: "total", status: "ok", answer: 1, confidence: 0.9, evidence: "Total" }],
    productStoreRegistry: harness.registry,
    sourceFileStore: harness.sourceFiles,
    stateDirectory: harness.stateDirectory,
  }).run({
    job_id: jobId,
    workspace_id: "workspace_a",
    template_id: "tpl_invoice",
    template_version: 1,
    enqueued_at: new Date().toISOString(),
  });
  expect(await harness.workingFiles()).toEqual([]);

  const detail = await readTextFieldsResponse(await harness.call(`/jobs/${jobId}`), "status");
  expect(detail).toMatchObject({ status: "completed", source_retained: true });
  const download = await harness.call(`/jobs/${jobId}/source`);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-length")).toBe(String(original.byteLength));
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(new Uint8Array(original));
});

test("failed extraction releases its S3 working copy through the sweep while keeping the original", async () => {
  const harness = await s3Harness();
  const { job_id: jobId } = await readJobAdmission(await harness.submit(await pdfBytes()));
  const lease = harness.registry.acquire({ workspaceId: "workspace_a", mode: "existing" })!;
  await lease.store.failQueuedExtractionJob({
    jobId,
    failedAt: new Date().toISOString(),
    errorCode: "test_failure",
    errorMessage: "Test failure",
  });
  lease.release();
  await createLocalSourceFileRetention({
    productStoreRegistry: harness.registry,
    sourceFileStore: harness.sourceFiles,
    stateDirectory: harness.stateDirectory,
  }).run();
  expect(await harness.workingFiles()).toEqual([]);
  expect((await harness.call(`/jobs/${jobId}/source`)).status).toBe(200);
});

test("a storage outage rejects the upload without accepting a job and leaves only recoverable cleanup", async () => {
  const harness = await s3Harness();
  harness.s3.state.down = true;
  const response = await harness.submit(await pdfBytes());
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("5");
  expect(await response.json()).toMatchObject({ error: { code: "source_storage_unavailable" } });
  const lease = harness.registry.acquire({ workspaceId: "workspace_a", mode: "existing" })!;
  expect(await lease.store.listExtractionJobs({ limit: 10 })).toEqual([]);
  lease.release();
  expect(await harness.workingFiles()).toEqual([]);
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 0, deleting: 1 });

  // Cleanup waits out the late-write window, then confirms absence and forgets the attempt.
  harness.s3.state.down = false;
  await harness.cleanupAt(Date.now()).run();
  expect((await harness.manifest.counts()).deleting).toBe(1);
  await harness.cleanupAt(Date.now() + LATER).run();
  expect((await harness.manifest.counts()).deleting).toBe(0);
});

test("retrieval reports a confirmed missing object separately from an unreachable store", async () => {
  const harness = await s3Harness({ maxConcurrentReads: 1 });
  const { job_id: jobId } = await readJobAdmission(await harness.submit(await pdfBytes()));
  const key = (await harness.retained(jobId))!.retained_object_key!;
  const object = harness.s3.objects.get(key)!;
  harness.s3.state.down = true;
  const unavailable = await harness.call(`/jobs/${jobId}/source`);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("retry-after")).toBe("5");
  expect(await unavailable.json()).toMatchObject({ error: { code: "source_unavailable" } });
  harness.s3.state.down = false;
  harness.s3.objects.clear();
  const missing = await harness.call(`/jobs/${jobId}/source`);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: "source_missing" } });
  harness.s3.objects.set(key, object);
  expect((await harness.call(`/jobs/${jobId}/source`, { method: "HEAD" })).status).toBe(200);
  expect((await harness.call(`/jobs/${jobId}`)).status).toBe(200);
});

test("cancelling an original download releases the read slot, and HEAD leaves it free", async () => {
  const harness = await s3Harness({ maxConcurrentReads: 1 });
  const original = await pdfBytes();
  const { job_id: jobId } = await readJobAdmission(await harness.submit(original));
  const path = `/jobs/${jobId}/source`;
  const download = await harness.call(path);
  expect(download.status).toBe(200);
  expect((await harness.call(path, { method: "HEAD" })).status).toBe(503);
  await download.body!.cancel();

  const head = await harness.call(path, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(original.byteLength));
  expect(head.body).toBeNull();
  expect((await harness.call(path, { method: "HEAD" })).status).toBe(200);
});

test("Document deletion hands the S3 original to background cleanup that retries until removal is confirmed", async () => {
  const harness = await s3Harness();
  const { job_id: jobId } = await readJobAdmission(await harness.submit(await pdfBytes()));
  const key = (await harness.retained(jobId))!.retained_object_key!;
  harness.s3.state.down = true;
  expect((await harness.call(`/jobs/${jobId}`, { method: "DELETE" })).status).toBe(200);
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 0, deleting: 1 });
  expect((await harness.call(`/jobs/${jobId}/source`)).status).toBe(404);

  await harness.cleanupAt(Date.now() + LATER).run();
  expect((await harness.manifest.counts()).deleting).toBe(1);
  expect(harness.s3.objects.has(key)).toBe(true);

  harness.s3.state.down = false;
  await harness.cleanupAt(Date.now() + 2 * LATER).run();
  expect(harness.s3.objects.has(key)).toBe(false);
  expect((await harness.manifest.counts()).deleting).toBe(0);
});

test("recovery links stale uploads an accepted job references and releases unreferenced ones", async () => {
  const harness = await s3Harness();
  const { job_id: jobId } = await readJobAdmission(await harness.submit(await pdfBytes()));
  const key = (await harness.retained(jobId))!.retained_object_key!;
  // Simulate a crash between the job commit and the manifest link, plus an orphaned attempt.
  const database = await createTestControlDatabase();
  cleanups.push(async () => await database.close());
  const crashed = createLocalSourceObjectManifest(database);
  await crashed.prepare({
    objectKey: key,
    destinationId: INSTALLATION_DESTINATION_ID,
    workspaceId: "workspace_a",
    ownerKind: "job",
    ownerId: jobId,
  });
  await crashed.prepare({
    objectKey: `${key}.orphan`,
    destinationId: INSTALLATION_DESTINATION_ID,
    workspaceId: "workspace_a",
    ownerKind: "job",
    ownerId: "job_never_accepted",
  });

  const recovery = (at: number) =>
    createLocalSourceObjectCleanup({
      manifest: crashed,
      storeFor: async () => harness.store,
      productStoreRegistry: harness.registry,
      workspaceControl: { workspaceExists: async () => true },
      now: () => at,
    });

  await recovery(Date.now()).run();
  expect(await crashed.counts()).toEqual({ preparing: 2, linked: 0, deleting: 0 });
  // The referenced upload is linked and kept; the orphan is released and, once absent, forgotten.
  await recovery(Date.now() + LATER).run();
  expect(await crashed.counts()).toEqual({ preparing: 0, linked: 1, deleting: 0 });
  expect(harness.s3.objects.has(key)).toBe(true);
});

test("Workspace deletion releases every remote original without waiting on object storage", async () => {
  const harness = await s3Harness();

  for (let index = 0; index < 2; index += 1) expect((await harness.submit(await pdfBytes())).status).toBe(202);
  harness.s3.state.down = true;
  let revoked = false;

  const deletion = createLocalWorkspaceDeletion({
    sourceFileStore: harness.sourceFiles,
    stateDirectory: harness.stateDirectory,
    productStoreRegistry: harness.registry,
    sourceObjectManifest: harness.manifest,
    workspaceControl: workspaceControlFixture({
      assertWorkspaceDeletion: async () => {},
      recordWorkspaceDeletionIntent: async () => {},
      deleteWorkspace: async () => {
        revoked = true;
      },
      completeWorkspaceDeletionIntent: async () => {},
    }),
  });

  await deletion.deleteWorkspace({ workspaceId: "workspace_a", userId: "owner" });
  expect(revoked).toBe(true);
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 0, deleting: 2 });

  harness.s3.state.down = false;
  harness.setWorkspaceExists(false);
  await harness.cleanupAt(Date.now() + LATER).run();
  expect(harness.s3.objects.size).toBe(0);
  expect((await harness.manifest.counts()).deleting).toBe(0);
});

test("the S3 destination is recorded and cannot change while objects or cleanup depend on it", async () => {
  const database = await createTestControlDatabase();
  cleanups.push(async () => await database.close());
  const manifest = createLocalSourceObjectManifest(database);
  await manifest.assertDestination(null);
  expect(await manifest.recordedDestination()).toBeNull();
  await manifest.assertDestination("s3|http://rustfs:9000|documents|app/|path");
  const namespace = await manifest.namespace();
  // Nothing depends on it yet, so a different destination may replace it.
  await manifest.assertDestination("s3|aws|documents|app/|virtual-hosted");
  expect(await manifest.recordedDestination()).toBe("s3|aws|documents|app/|virtual-hosted");

  // Objects in a Workspace's own bucket never pin the installation's destination.
  await manifest.prepare({
    objectKey: "tenant/key.pdf",
    destinationId: "dst_tenant",
    workspaceId: "workspace_a",
    ownerKind: "job",
    ownerId: "job_tenant",
  });
  await manifest.assertDestination("s3|aws|documents|app/|virtual-hosted");

  await manifest.prepare({
    objectKey: "app/key.pdf",
    destinationId: INSTALLATION_DESTINATION_ID,
    workspaceId: "workspace_a",
    ownerKind: "job",
    ownerId: "job_a",
  });
  expect(async () => await manifest.assertDestination("s3|aws|other-bucket|app/|virtual-hosted")).toThrow("1 retained original(s)");
  expect(async () => await manifest.assertDestination(null)).toThrow("still depend on the previous destination");
  await manifest.assertDestination("s3|aws|documents|app/|virtual-hosted");

  await manifest.markDeleting({ objectKey: "app/key.pdf" });
  expect(async () => await manifest.assertDestination("s3|aws|other-bucket|app/|virtual-hosted")).toThrow("unfinished deletion");
  await manifest.remove({ objectKey: "app/key.pdf" });
  await manifest.assertDestination("s3|aws|other-bucket|app/|virtual-hosted");
  expect(await manifest.namespace()).toBe(namespace);
});

test("a bookkeeping failure after the job commits keeps the accepted job and its working copy", async () => {
  const harness = await s3Harness({ failLink: true });
  const response = await harness.submit(await pdfBytes());
  expect(response.status).toBe(202);
  const { job_id: jobId } = await readJobAdmission(response);
  expect(await harness.workingFiles()).toHaveLength(1);
  expect(harness.s3.objects.has((await harness.retained(jobId))!.retained_object_key!)).toBe(true);
  // Recovery later links the stale entry because the accepted job references it.
  expect(await harness.manifest.counts()).toEqual({ preparing: 1, linked: 0, deleting: 0 });
  await harness.cleanupAt(Date.now() + LATER).run();
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 1, deleting: 0 });
});
