import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import type { Pool, PoolClient } from "pg";
import { GO_BRIDGE } from "./goBridgeContract";
import { createGoProcessingSession } from "./goProcessingSession";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import { createLocalApplication } from "./localApplication";
import { createLocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import { createLocalSourceObjectManifest } from "./localSourceObjectManifest";
import { createLocalSourceStorageDestinations } from "./localSourceStorageDestinations";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { createPostgresPool, postgresDatabase } from "./postgresConnection";
import { queueInstallationObjectDeletes } from "./postgresInstallationObjects";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createPostgresProcessingLeases } from "./postgresProcessingLeases";
import { protectInstallationSourcePublication } from "./postgresSourcePublications";
import { sourceObjectDestination } from "./s3SourceObjectStore";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { startTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { readJobAdmission } from "./testing/responseFixture";
import { testWorkspaceModelConfiguration } from "./testing/workspaceModelFixture";
import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";

// The driver receives one ReadyForQuery per request, including transaction
// boundaries and batches of statements sent as a single simple query.
function countRoundTrips(...pools: Pool[]) {
  const observed = new WeakSet<PoolClient>();
  const delay = Number(process.env.POSTGRES_TEST_TRIP_DELAY_MS);
  let count = 0;

  for (const pool of pools) {
    pool.on("acquire", (client) => {
      if (observed.has(client)) return;
      observed.add(client);
      client.connection.on("readyForQuery", () => {
        count++;

        if (delay) Bun.sleepSync(delay);
      });
    });
  }

  return () => count;
}

test.each([false, true])("PostgreSQL round trips for explicit Template submission and leased processing (split=%s)", async (split) => {
  const release = "round-trip-test";
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  await using cleanup = new AsyncDisposableStack();
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-round-trips-"));
  cleanup.defer(() => rm(stateDirectory, { recursive: true, force: true }));
  const workerPool = createPostgresPool(database.url);
  cleanup.defer(() => workerPool.end());
  const worker = postgresDatabase(workerPool);
  const machineId = crypto.randomUUID();
  await createPostgresMachineRegistry(worker).register({ id: machineId, address: "localhost", release });
  const leases = createPostgresProcessingLeases(worker, machineId, 30_000, database);
  const registry = createLocalWorkspaceProductStoreRegistry({ postgres: database.pool });
  cleanup.defer(registry.closeAll);
  const workspaceControl = createLocalWorkspaceControl(database, { signupEnabled: true });
  const userId = "owner";
  await database.admin.run(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, 'Owner', 'owner@example.test', false)`, userId);
  const { workspace_id: workspaceId } = await workspaceControl.createWorkspace({ userId });
  const { api_key: apiKey } = await workspaceControl.rotateApiKey({ userId, workspaceId });
  const { store, release: releaseStore } = registry.acquire({ workspaceId });
  cleanup.defer(releaseStore);
  const createdAt = new Date().toISOString();
  await store.postgresModelConfiguration.put({
    configuration: testWorkspaceModelConfiguration({ workspaceId }), expectedRevision: null, updatedAt: createdAt,
  });
  await store.createTemplate({
    templateId: "invoice", name: "Invoice", description: null, createdAt,
    fields: [{ id: "total", name: "Total", description: "Invoice total", data_type: "number" }],
  });

  const storage = startTestSourceStorage(stateDirectory);
  cleanup.defer(storage.stop);
  await database.admin.run(`INSERT INTO source_storage_installation (singleton, namespace, created_at, destination)
    VALUES (1, $1, $2, $3)`, storage.namespace, createdAt, sourceObjectDestination(storage.configuration));

  const sourceFiles = createInstallationSourceFiles({
    stateDirectory, configuration: storage.configuration, namespace: storage.namespace,
    protectPublication: (id, key, put) => protectInstallationSourcePublication(database.pool, id, key, put),
    queueDeletes: (keys) => queueInstallationObjectDeletes(worker, keys),
  });

  const sourceObjects = createLocalRetainedSourceObjects({
    manifest: createLocalSourceObjectManifest(database), installation: storage.configuration, namespace: storage.namespace,
  });

  const app = createLocalApplication({
    auth: { handler: async () => new Response(null), getSession: async () => null },
    stateDirectory, workspaceControl, productStoreRegistry: registry, sourceFileStore: sourceFiles,
    sourceStorage: { originalRetentionEnabled: false, workspaceOverridesEnabled: true },
    sourceStorageDestinations: createLocalSourceStorageDestinations({
      database, vault: createWorkspaceCredentialVault({ purpose: "source-storage-credential" }),
    }),
  });

  const form = new FormData();
  form.set("template_id", "invoice");
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const child = Uint8Array.from(await pdf.save());
  pdf.addPage();
  const bytes = Uint8Array.from(await pdf.save());

  if (split) await store.putDocumentProcessingSettings({ enable_smart_splitting: true, exclude_blank_pages: false });
  form.set("document", split ? new File([bytes], "packet.pdf", { type: "application/pdf" })
    : new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" }));

  const trips = countRoundTrips(database.pool, workerPool);
  const start = performance.now();

  const response = await app(new Request("http://localhost/v1/extract", {
    method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: form,
  }));

  expect(response.status).toBe(202);
  const upload = trips();
  const accepted = performance.now();

  const options = {
    stateDirectory, sourceFiles, sourceObjects, timeoutMs: 1000, retryDelayMs: 0, schedule: () => {}, outcome: () => {},
  };

  if (split) {
    const [packet] = await leases.claim("packet", 1);

    if (!packet) throw new Error("The accepted packet was not claimable");

    const session = createGoProcessingSession({ job: packet, store, signal: new AbortController().signal }, options, stateDirectory);
    expect((await session("next", null)).stage).toBe("split");
    const receipt = await session("call/start", null);
    const result = { status: "resolved", groups: [[1], [2]], exclusions: [], reason: "Two documents", evidence: ["Distinct references"] };
    await session("split/complete" + GO_BRIDGE.usageSuffix, {
      receipt, result: { choices: [{ message: { content: JSON.stringify(result) } }] },
    });
    expect((await session("next", null)).stage).toBe("materialize");
    const artifacts = ["artifact-first", "artifact-second"];

    for (const name of artifacts) await Bun.write(join(stateDirectory, name), child);
    await session("materialize/complete", { artifacts });
    await leases.release(packet);
  }

  const materialized = performance.now();
  const packetTrips = trips() - upload;
  const jobs = await leases.claim("job", 2);
  expect(jobs).toHaveLength(split ? 2 : 1);

  if (!split) expect(jobs[0]?.job_id).toBe((await readJobAdmission(response)).job_id);

  for (const job of jobs) {
    const directory = await mkdtemp(join(stateDirectory, "attempt-"));
    const session = createGoProcessingSession({ job, store, signal: new AbortController().signal }, options, directory);

    expect((await session("next", null)).stage).toBe("extract");
    const receipt = await session("call/start", null);
    await session("extract/complete" + GO_BRIDGE.usageSuffix, {
      receipt, result: { choices: [{ message: { content: '{"results":[{"field_id":"total","status":"ok","answer":42}]}' } }] },
    });
    await leases.release(job);
  }

  const processing = trips() - upload - packetTrips;

  if (process.env.POSTGRES_TEST_TRIP_DELAY_MS) {
    console.log({
      split, upload, packetTrips, processing, uploadMs: accepted - start,
      packetMs: materialized - accepted, processingMs: performance.now() - materialized,
    });
  }

  expect(await database.admin.all("SELECT object_key FROM installation_object_deletions")).toHaveLength(split ? 3 : 1);
  expect(await database.admin.get("SELECT 1 FROM source_object_publications")).toBeNull();
  expect(await database.admin.get("SELECT 1 FROM source_object_manifest")).toBeNull();
  expect(await database.admin.get("SELECT 1 FROM source_file_deletion_intents")).toBeNull();
  expect(await database.admin.get("SELECT 1 FROM model_call_costs WHERE finished_at IS NULL")).toBeNull();
  expect(await database.admin.all("SELECT num_value FROM job_field_values")).toEqual(jobs.map(() => ({ num_value: 42 })));

  if (split) expect(await database.admin.get("SELECT status, claim_token FROM document_packets")).toEqual({ status: "completed", claim_token: null });

  for (const job of jobs) {
    expect(await store.getExtractionJob(job.job_id)).toMatchObject({
      status: "completed", results: [{ field_id: "total", status: "ok", answer: 42 }],
    });
  }

  expect(upload).toBeGreaterThan(0);
  expect(upload).toBeLessThanOrEqual(4);
  expect(packetTrips).toBeLessThanOrEqual(split ? 8 : 0);
  expect(processing).toBeLessThanOrEqual(split ? 7 : 4);
}, 30_000);
