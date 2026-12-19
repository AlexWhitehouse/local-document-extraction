import type { WorkspaceSourceStorageDestination } from "./localSourceStorageDestinations";
import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalApplication, createLocalSourceFileRetention, createLocalWorkspaceDeletion } from "./testing/productRuntimeFixture";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { readTextFieldsResponse, readJobAdmission } from "./testing/responseFixture";

import { workspaceControlFixture, workspaceFixture } from "./testing/workspaceControlFixture";
import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { PDFDocument } from "pdf-lib";

import type { S3SourceStorageConfiguration } from "./localConfiguration";
import { createLocalExtractionRunner } from "./testing/processingAdapter";

import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { createLocalSourceObjectCleanup } from "./localSourceObjectCleanup";
import { createLocalSourceObjectManifest, INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import { createLocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";

import { createS3SourceObjectStore } from "./s3SourceObjectStore";
import { snapshotObjectReferences } from "../../scripts/installationObjects";
import { startFakeS3Server } from "./testing/fakeS3Server";
import { configureTestWorkspace } from "./testing/workspaceModelFixture";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const LATER = 60 * 60_000;

async function s3Harness({ maxConcurrentReads, afterWorkingWrite, afterOriginalPut }: {
  maxConcurrentReads?: number;
  afterWorkingWrite?: (jobId: string, sourceFileKey: string) => Promise<void>;
  afterOriginalPut?: (objectKey: string) => Promise<void>;
} = {}) {
  const s3 = startFakeS3Server();
  cleanups.push(s3.stop);
  const stateDirectory = await createTestProductDirectory("retained-source-objects-");

  const workspace = workspaceFixture({
    id: "workspace_a",
    name: "A",
    max_source_file_bytes: 1024 * 1024,
    source_retention_disabled: false,
  });

  let workspaceExists = true;
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  await configureTestWorkspace({ stateDirectory, workspaceId: workspace.id });
  const lease = registry.acquire({ workspaceId: workspace.id })!;

  try {
    await lease.store.createTemplate({
      templateId: "tpl_invoice",
      name: "Invoice",
      description: null,
      fields: [{ id: "total", name: "Total", data_type: "number", description: "Invoice total" }],
      createdAt: new Date().toISOString(),
    });
    await lease.store.putDocumentProcessingSettings({ enable_smart_splitting: true, exclude_blank_pages: false });
  } finally {
    lease.release();
  }

  const manifest = createLocalSourceObjectManifest(testProductDatabase(stateDirectory));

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
  const { files: sourceFiles, s3: workingS3 } = createTestSourceStorage(stateDirectory);

  const workspaceDestination: WorkspaceSourceStorageDestination = {
    id: "fixture_bucket", workspaceId: workspace.id, location: configuration,
    accessKeyIdHint: "test", revision: 1, createdAt: "", updatedAt: "", retiredAt: null,
  };

  const destinations = afterWorkingWrite ? {
    current: async () => workspaceDestination,
    get: async (id: string) => id === workspaceDestination.id ? workspaceDestination : null,
    configuration: async () => configuration,
  } : undefined;

  const sourceObjects = createLocalRetainedSourceObjects({
    manifest, destinations, installation: configuration, namespace, maxConcurrentReads,
    createStore: () => afterOriginalPut ? {
      ...store,
      put: async (input) => {
        await store.put(input);
        await afterOriginalPut(input.key);
      },
    } : store,
  });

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
    sourceFileStore: afterWorkingWrite ? {
      ...sourceFiles,
      promoteTemporary: async (input) => {
        const key = await sourceFiles.promoteTemporary(input);
        await afterWorkingWrite(input.jobId, key);

        return key;
      },
    } : sourceFiles,
    sourceStorage: { originalRetentionEnabled: true, workspaceOverridesEnabled: Boolean(destinations) },
    sourceObjects,
    sourceStorageDestinations: destinations,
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
    const current = registry.acquire({ workspaceId: workspace.id })!;

    try {
      return await current.store.getRetainedSourceFile(jobId);
    } finally {
      current.release();
    }
  };

  const workingFiles = () => Array.from(workingS3.objects.keys());

  return {
    s3,
    manifest,
    registry,
    sourceFiles,
    sourceObjects,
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

async function pdfBytes(pageCount = 1): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();

  for (let page = 0; page < pageCount; page += 1) pdf.addPage();

  return pdf.save();
}

test.each([1, 2])("an expired working publication leaves no owner for a %i-page submission", async (pageCount) => {
  const h = await s3Harness({ afterWorkingWrite: async (jobId, sourceFileKey): Promise<void> => {
    const db = testProductDatabase(h.stateDirectory);
    await db.admin.run("UPDATE source_file_deletion_intents SET publication_expires_at = statement_timestamp() - interval '1 minute'");
    const lease = h.registry.acquire({ workspaceId: h.workspace.id })!;

    try {
      expect(await lease.store.claimSourceFileCleanup({ jobId, sourceFileKey, cleanedAt: "2000-01-01T00:00:00.000Z" })).toBe(true);
      expect(await db.admin.get("SELECT not_before, publication_expires_at FROM source_file_deletion_intents")).toEqual({
        not_before: null, publication_expires_at: null,
      });
    } finally {
      lease.release();
    }
  } });

  expect((await h.submit(await pdfBytes(pageCount))).status).toBe(503);
  const { admin } = testProductDatabase(h.stateDirectory);
  expect(await admin.all("SELECT id FROM jobs UNION ALL SELECT id FROM document_packets")).toEqual([]);
  expect(await admin.all("SELECT job_id FROM source_files")).toEqual([]);

  const retention = createLocalSourceFileRetention({
    stateDirectory: h.stateDirectory,
    productStoreRegistry: h.registry,
    sourceFileStore: h.sourceFiles,
  });

  await retention.run();
  expect(h.workingFiles()).toEqual([]);
});

test.each([1, 2])("a %i-page submission rolls back when cleanup has claimed the retained original", async (pageCount) => {
  const h = await s3Harness({ afterOriginalPut: async (objectKey): Promise<void> => {
    await h.manifest.markDeleting({ objectKey, ifPreparing: true });
  } });

  expect((await h.submit(await pdfBytes(pageCount))).status).toBe(503);
  const { admin } = testProductDatabase(h.stateDirectory);
  expect(await admin.all("SELECT id FROM jobs UNION ALL SELECT id FROM document_packets")).toEqual([]);
  expect(await admin.all("SELECT job_id FROM source_files")).toEqual([]);
});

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
    sourceObjects: harness.sourceObjects,
    stateDirectory: harness.stateDirectory,
  }).run({
    job_id: jobId,
    workspace_id: "workspace_a",
    template_id: "tpl_invoice",
    template_version: 1,
    enqueued_at: new Date().toISOString(),
  });
  expect(harness.workingFiles()).toEqual([]);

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
  const lease = harness.registry.acquire({ workspaceId: "workspace_a" })!;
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
  expect(harness.workingFiles()).toEqual([]);
  expect((await harness.call(`/jobs/${jobId}/source`)).status).toBe(200);
});

test("a storage outage rejects the upload without accepting a job and leaves only recoverable cleanup", async () => {
  const harness = await s3Harness();
  harness.s3.state.down = true;
  const response = await harness.submit(await pdfBytes());
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("5");
  expect(await response.json()).toMatchObject({ error: { code: "source_storage_unavailable" } });
  const lease = harness.registry.acquire({ workspaceId: "workspace_a" })!;
  expect(await lease.store.listExtractionJobs({ limit: 10 })).toEqual([]);
  lease.release();
  expect(harness.workingFiles()).toEqual([]);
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

test("one cleanup run drains a bucket backlog larger than one page", async () => {
  const harness = await s3Harness();
  const keys = Array.from({ length: 250 }, (_, index) => `document-extraction/released/original-${index}`);

  for (const [index, objectKey] of keys.entries()) {
    harness.s3.objects.set(objectKey, { bytes: new Uint8Array(), type: "application/pdf" });
    await harness.manifest.prepare({
      objectKey, destinationId: INSTALLATION_DESTINATION_ID, workspaceId: "workspace_a", ownerKind: "job", ownerId: `job_${index}`,
    });
    await harness.manifest.markDeleting({ objectKey, workspaceId: "workspace_a" });
  }

  // Past the late-write grace, so a confirmed delete also forgets the entry.
  await testProductDatabase(harness.stateDirectory).admin.run("UPDATE source_object_manifest SET created_at = '2000-01-01T00:00:00.000Z'");
  expect(await harness.cleanupAt(Date.now() + LATER).run()).toEqual({ moreWork: false });
  expect(harness.s3.objects.size).toBe(0);
  expect(harness.s3.state.deleteRequests).toBe(250);
  expect((await harness.manifest.counts()).deleting).toBe(0);
});

test("recovery links stale uploads an accepted job references and releases unreferenced ones", async () => {
  const harness = await s3Harness();
  const { job_id: jobId } = await readJobAdmission(await harness.submit(await pdfBytes()));
  const key = (await harness.retained(jobId))!.retained_object_key!;
  // Older machines could commit the owner without linking the preparation.
  const { admin } = testProductDatabase(harness.stateDirectory);
  await admin.run("UPDATE source_object_manifest SET phase = 'preparing' WHERE object_key = $1", key);
  await harness.manifest.prepare({
    objectKey: `${key}.orphan`,
    destinationId: INSTALLATION_DESTINATION_ID,
    workspaceId: "workspace_a",
    ownerKind: "job",
    ownerId: "job_never_accepted",
  });

  await harness.cleanupAt(Date.now()).run();
  expect(await harness.manifest.counts()).toEqual({ preparing: 2, linked: 0, deleting: 0 });
  // The referenced upload is linked and kept; the orphan is released and, once absent, forgotten.
  await admin.run("UPDATE source_object_manifest SET created_at = '2000-01-01T00:00:00.000Z', prepared_at = NULL");
  await harness.cleanupAt(Date.now() + LATER).run();
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 1, deleting: 0 });
  expect(harness.s3.objects.has(key)).toBe(true);
});

test("Workspace deletion releases every remote original without waiting on object storage", async () => {
  const harness = await s3Harness();

  for (let index = 0; index < 2; index += 1) {
    const response = await harness.submit(await pdfBytes());
    expect(response.status, await response.text()).toBe(202);
  }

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

test("a backup snapshot never lists originals that deletion has released, even within the late-write grace", async () => {
  const harness = await s3Harness();
  const { job_id: deletedJob } = await readJobAdmission(await harness.submit(await pdfBytes()));
  const { job_id: keptJob } = await readJobAdmission(await harness.submit(await pdfBytes()));
  const deletedKey = (await harness.retained(deletedJob))!.retained_object_key!;
  const keptKey = (await harness.retained(keptJob))!.retained_object_key!;
  const { admin } = testProductDatabase(harness.stateDirectory);
  const prefix = "document-extraction/" + await harness.manifest.namespace() + "/";
  const snapshot = async () => [...await snapshotObjectReferences(admin, prefix)].sort();

  expect(await snapshot()).toEqual([deletedKey, keptKey].sort());

  // Cleanup deletes the object at once but keeps the entry while a late write could still land.
  expect((await harness.call(`/jobs/${deletedJob}`, { method: "DELETE" })).status).toBe(200);
  await harness.cleanupAt(Date.now()).run();
  expect(harness.s3.objects.has(deletedKey)).toBe(false);
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 1, deleting: 1 });
  expect(await snapshot()).toEqual([keptKey]);

  // A Workspace deletion intent excludes retained originals as it excludes working Sources.
  await admin.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at) VALUES ($1, $2)", harness.workspace.id, new Date().toISOString());
  expect(await snapshot()).toEqual([]);
  await harness.manifest.markWorkspaceDeleting({ workspaceId: harness.workspace.id });
  harness.setWorkspaceExists(false);
  await harness.cleanupAt(Date.now()).run();
  expect(harness.s3.objects.has(keptKey)).toBe(false);
  expect(await harness.retained(keptJob)).toMatchObject({ retained_object_key: keptKey });
  expect(await harness.manifest.counts()).toEqual({ preparing: 0, linked: 0, deleting: 2 });
  // Product rows still name both objects, yet neither entry is eligible once it is deleting.
  await admin.run("DELETE FROM workspace_deletion_intents WHERE workspace_id = $1", harness.workspace.id);
  expect(await snapshot()).toEqual([]);
});

test("the first S3 destination is recorded and its location cannot change afterwards", async () => {
  const database = await createTestControlDatabase();
  cleanups.push(async () => await database.close());
  const manifest = createLocalSourceObjectManifest(database);

  const recorded = async () =>
    (await database.get<{ destination: string | null }>("SELECT destination FROM source_storage_installation WHERE singleton = 1"))?.destination ?? null;

  await manifest.assertDestination(null);
  expect(await recorded()).toBeNull();
  const namespace = await manifest.namespace();
  await manifest.assertDestination("s3|aws|documents|app/|virtual-hosted");
  expect(await recorded()).toBe("s3|aws|documents|app/|virtual-hosted");
  await manifest.assertDestination("s3|aws|documents|app/|virtual-hosted");

  for (const changed of ["s3|aws|other-bucket|app/|virtual-hosted", null])
    await expect(async () => await manifest.assertDestination(changed)).toThrow("The installation bucket location changed");
  expect(await recorded()).toBe("s3|aws|documents|app/|virtual-hosted");
  expect(await manifest.namespace()).toBe(namespace);
});

test.each([1, 2])("a fresh retained original survives a fast cleanup clock during a %i-page submission", async (pageCount) => {
  const h = await s3Harness({
    afterWorkingWrite: async (jobId, sourceFileKey): Promise<void> => {
      const { admin } = testProductDatabase(h.stateDirectory);
      expect(await admin.all("SELECT job_id FROM source_file_deletion_intents WHERE not_before IS NULL OR not_before <= $1", "2099-01-01T00:00:00.000Z")).toEqual([]);
      const lease = h.registry.acquire({ workspaceId: h.workspace.id })!;

      try {
        expect(await lease.store.claimSourceFileCleanup({ jobId, sourceFileKey, cleanedAt: "2099-01-01T00:00:00.000Z" })).toBe(false);
      } finally {
        lease.release();
      }
    },
    afterOriginalPut: async (objectKey): Promise<void> => {
      const db = testProductDatabase(h.stateDirectory);
      // A predecessor can still write its own (incorrect) created_at.
      await db.admin.run("UPDATE source_object_manifest SET created_at = '2000-01-01T00:00:00.000Z' WHERE object_key = $1", objectKey);
      expect(await db.all("SELECT * FROM list_stale_source_preparations('2099-01-01T00:00:00.000Z', 100)")).toEqual([]);
      await h.cleanupAt(Date.now() + LATER).run();
      expect(await h.manifest.entry(objectKey)).toMatchObject({ phase: "preparing" });
      expect(h.s3.objects.has(objectKey)).toBe(true);
    },
  });

  expect((await h.submit(await pdfBytes(pageCount))).status).toBe(202);
  expect(h.workingFiles()).toHaveLength(1);
  expect(h.s3.objects.size).toBe(1);
  expect(await h.manifest.counts()).toEqual({ preparing: 0, linked: 1, deleting: 0 });
  expect(await testProductDatabase(h.stateDirectory).admin.all("SELECT job_id FROM source_file_deletion_intents")).toEqual([]);
});
