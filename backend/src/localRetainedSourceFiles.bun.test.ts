import { createLocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import { createLocalSourceObjectManifest } from "./localSourceObjectManifest";
import { createLocalSourceObjectCleanup } from "./localSourceObjectCleanup";
import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalApplication, createLocalSourceFileRetention } from "./testing/productRuntimeFixture";
import { readObjectResponse, readJobAdmission } from "./testing/responseFixture";

import type { JsonValue } from "../../shared/json";
import { workspaceControlFixture, workspaceFixture } from "./testing/workspaceControlFixture";
import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";

import { createLocalAuth } from "./localAuth";
import type { LocalSourceStorageConfiguration } from "./localConfiguration";
import { createLocalExtractionRunner } from "./testing/processingAdapter";

import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";

import { createFetchRequest, createSignedInUser } from "./testing/localAuthTestClient";
import { configureTestWorkspace } from "./testing/workspaceModelFixture";

const RETAIN_ORIGINALS: LocalSourceStorageConfiguration = { originalRetentionEnabled: true, workspaceOverridesEnabled: false };

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Workspace = ReturnType<typeof workspaceFixture>;

async function apiKeyHarness({
  sourceStorage,
  sourceRetentionDisabled = false,
}: {
  sourceStorage?: LocalSourceStorageConfiguration;
  sourceRetentionDisabled?: boolean;
} = {}) {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "retained-source-files-"));
  cleanups.push(() => rm(stateDirectory, { recursive: true, force: true }));

  const workspaces = new Map<string, Workspace>(
    Object.entries({
      "key-a": workspaceFixture({
        id: "workspace_a",
        name: "A",
        max_source_file_bytes: 1024 * 1024,
        source_retention_disabled: sourceRetentionDisabled,
      }),
      "key-b": workspaceFixture({
        id: "workspace_b",
        name: "B",
        max_source_file_bytes: 1024 * 1024,
        source_retention_disabled: false,
      }),
    }),
  );

  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  cleanups.push(registry.closeAll);

  for (const workspace of workspaces.values()) {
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
    } finally {
      lease.release();
    }
  }

  const { files: sourceFiles, s3, configuration } = createTestSourceStorage(stateDirectory);
  const manifest = createLocalSourceObjectManifest(testProductDatabase(stateDirectory));

  const sourceObjects = createLocalRetainedSourceObjects({
    installation: configuration, manifest, namespace: await manifest.namespace(), installationObjectStore: sourceFiles.objects,
  });

  const workspaceControl = workspaceControlFixture({
    authorizeApiKey: async ({ apiKey }) => workspaces.get(apiKey) ?? null,
    hasPendingStarterTemplateBootstrap: async () => false,
    workspaceExists: async () => true,
  });

  const cleanup = createLocalSourceObjectCleanup({
    manifest, storeFor: sourceObjects.storeFor, productStoreRegistry: registry, workspaceControl,
    now: () => Date.now() + 60 * 60_000,
  });

  const application = createLocalApplication({
    auth: { handler: async () => new Response(null), getSession: async () => null },
    workspaceControl,
    sourceObjects,
    stateDirectory,
    productStoreRegistry: registry,
    sourceFileStore: sourceFiles,
    sourceStorage,
    scheduleQueuedJob: async () => {},
  });

  const call = (path: string, init: RequestInit & { key?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${init.key ?? "key-a"}`);

    return application(new Request(`http://localhost/v1${path}`, { ...init, headers }));
  };

  const submit = async (bytes: Uint8Array, name = "Invoice März.pdf") => {
    const body = new FormData();
    body.set("document", new File([new Uint8Array(bytes)], name, { type: "application/pdf" }));
    body.set("template_id", "tpl_invoice");
    const response = await call("/extract", { method: "POST", body });
    expect(response.status).toBe(202);

    return (await readJobAdmission(response)).job_id;
  };

  return { application, call, registry, sourceFiles, stateDirectory, submit, s3, sourceObjects, manifest, cleanup };
}

async function pdfBytes(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.addPage();

  return pdf.save();
}

test("a retained original is streamed back byte-for-byte with safe download headers", async () => {
  const harness = await apiKeyHarness({ sourceStorage: RETAIN_ORIGINALS });

  const original = await pdfBytes();
  const jobId = await harness.submit(original);

  const detail = await readObjectResponse(await harness.call(`/jobs/${jobId}`));
  expect(detail.source_retained).toBe(true);

  const response = await harness.call(`/jobs/${jobId}/source`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/pdf");
  expect(response.headers.get("content-length")).toBe(String(original.byteLength));
  expect(response.headers.get("cache-control")).toBe("private, max-age=0, must-revalidate");
  expect(response.headers.get("vary")).toBe("Cookie, Authorization, X-Workspace-Id");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("content-disposition")).toBe(
    `attachment; filename="Invoice M_rz.pdf"; filename*=UTF-8''${encodeURIComponent("Invoice März.pdf")}`,
  );
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(original));
  const tag = response.headers.get("etag")!;
  const conditional = { headers: { "if-none-match": tag } };

  expect((await harness.call(`/jobs/${jobId}/source`, conditional)).status).toBe(304);
  expect((await harness.call(`/jobs/${jobId}/source`, { ...conditional, key: "key-b" })).status).toBe(404);
  expect(harness.s3.state.gets).toBe(1);

  const head = await harness.call(`/jobs/${jobId}/source`, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(original.byteLength));
  expect(await head.text()).toBe("");
});

test("originals are not retained when installation retention is disabled or the Workspace opts out", async () => {
  for (const options of [
    {},
    { sourceStorage: RETAIN_ORIGINALS, sourceRetentionDisabled: true },
    { sourceStorage: { originalRetentionEnabled: false, workspaceOverridesEnabled: false } as const },
  ]) {
    const harness = await apiKeyHarness(options);
    const jobId = await harness.submit(await pdfBytes());
    const detail = await readObjectResponse(await harness.call(`/jobs/${jobId}`));
    expect(detail.source_retained).toBe(false);
    const response = await harness.call(`/jobs/${jobId}/source`);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "source_not_retained" } });
  }
});

test("retrieval distinguishes missing and unavailable originals and never crosses Workspaces", async () => {
  const harness = await apiKeyHarness({ sourceStorage: RETAIN_ORIGINALS });

  const jobId = await harness.submit(await pdfBytes());

  const otherWorkspace = await harness.call(`/jobs/${jobId}/source`, { key: "key-b" });
  expect(otherWorkspace.status).toBe(404);
  expect(await otherWorkspace.json()).toMatchObject({ error: { code: "not_found" } });
  expect((await harness.call(`/jobs/${jobId}/source`, { key: "unknown" })).status).toBe(403);

  harness.s3.state.down = true;
  const unavailable = await harness.call(`/jobs/${jobId}/source`);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("retry-after")).toBe("5");
  expect(await unavailable.json()).toMatchObject({ error: { code: "source_unavailable" } });

  harness.s3.state.down = false;
  const lease = harness.registry.acquire({ workspaceId: "workspace_a" })!;
  const key = (await lease.store.getRetainedSourceFile(jobId))!.retained_object_key!;
  lease.release();
  harness.s3.objects.delete(key);
  const missing = await harness.call(`/jobs/${jobId}/source`);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: "source_missing" } });
});

test("processing completion and the terminal sweep keep retained originals; Document deletion removes them", async () => {
  const harness = await apiKeyHarness({ sourceStorage: RETAIN_ORIGINALS });
  const retainedJob = await harness.submit(await pdfBytes());

  const runner = createLocalExtractionRunner({
    extract: async () => [{ field_id: "total", status: "ok", answer: 1, confidence: 0.9, evidence: "Total" }],
    productStoreRegistry: harness.registry,
    sourceFileStore: harness.sourceFiles,
    sourceObjects: harness.sourceObjects,
    stateDirectory: harness.stateDirectory,
  });

  await runner.run({
    job_id: retainedJob,
    workspace_id: "workspace_a",
    template_id: "tpl_invoice",
    template_version: 1,
    enqueued_at: new Date().toISOString(),
  });
  const lease = harness.registry.acquire({ workspaceId: "workspace_a" })!;
  const key = (await lease.store.getRetainedSourceFile(retainedJob))!.retained_object_key!;
  expect(await lease.store.getExtractionJob(retainedJob)).toMatchObject({ status: "completed", source_retained: true });
  lease.release();
  expect(harness.s3.objects.has(key)).toBe(true);

  await createLocalSourceFileRetention({
    failedSourceRetentionMs: 0,
    productStoreRegistry: harness.registry,
    sourceFileStore: harness.sourceFiles,
    stateDirectory: harness.stateDirectory,
    releaseRetainedObject: ({ objectKey }) => harness.manifest.markDeleting({ objectKey }),
  }).run();
  expect(harness.s3.objects.has(key)).toBe(true);

  const deleted = await harness.call(`/jobs/${retainedJob}`, { method: "DELETE" });
  expect(deleted.status).toBe(200);
  await harness.cleanup.run();
  expect(harness.s3.objects.has(key)).toBe(false);
  expect((await harness.call(`/jobs/${retainedJob}/source`)).status).toBe(404);
});

test("Workspace owners and admins control source retention through the session-only settings route", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "retained-source-settings-"));
  cleanups.push(() => rm(stateDirectory, { recursive: true, force: true }));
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

  const build = (sourceStorage?: LocalSourceStorageConfiguration) =>
    createLocalApplication({
      auth,
      sourceStorage,
      stateDirectory,
      workspaceControl,
      sourceFileStore: createTestSourceStorage(stateDirectory).files,
    });

  const application = build(RETAIN_ORIGINALS);

  const owner = await createSignedInUser({
    application,
    auth,
    email: "ada@example.com",
    name: "Ada",
    verificationLinks,
  });

  const member = await createSignedInUser({
    application,
    auth,
    email: "grace@example.com",
    name: "Grace",
    verificationLinks,
  });

  const workspace = (await workspaceControl.listAcceptedWorkspaces({ userId: owner.session.id, userName: "Ada" }))[0]!;

  const invitation = await workspaceControl.createInvitation({
    workspaceId: workspace.id,
    inviterUserId: owner.session.id,
    email: "grace@example.com",
  });

  await workspaceControl.acceptInvitation({
    invitationId: invitation.id,
    userId: member.session.id,
    userEmail: "grace@example.com",
  });
  const path = `/workspaces/${workspace.id}/source-retention`;
  const ownerRequest = createFetchRequest(application, owner.cookie);

  const get = (request: typeof ownerRequest) => request(path);

  const put = (request: typeof ownerRequest, disabled: JsonValue) =>
    request(path, {
      method: "PUT",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:8787" },
      body: JSON.stringify({ disabled }),
    });

  await expect(get(ownerRequest)).resolves.toEqual({
    workspace_id: workspace.id,
    storage_configured: true,
    storage_location: "installation",
    installation_retains_originals: true,
    source_retention_disabled: false,
    retains_new_originals: true,
  });
  await expect(put(ownerRequest, true)).resolves.toMatchObject({
    source_retention_disabled: true,
    retains_new_originals: false,
  });
  expect(
    (await workspaceControl.getAcceptedWorkspaceContext({ workspaceId: workspace.id, userId: owner.session.id }))
      ?.source_retention_disabled,
  ).toBe(true);
  await expect(put(createFetchRequest(application, member.cookie), false)).rejects.toMatchObject({ status: 403 });
  await expect(put(ownerRequest, "no")).rejects.toMatchObject({ status: 400, code: "invalid_source_retention" });
  await expect(put(ownerRequest, false)).resolves.toMatchObject({
    source_retention_disabled: false,
    retains_new_originals: true,
  });

  const withoutRetention = createFetchRequest(build(), owner.cookie);
  await expect(get(withoutRetention)).resolves.toMatchObject({ storage_configured: true, retains_new_originals: false });
  await expect(put(withoutRetention, false)).resolves.toMatchObject({ retains_new_originals: false });
});
