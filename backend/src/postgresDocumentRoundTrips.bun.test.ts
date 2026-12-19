import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { GO_BRIDGE } from "./goBridgeContract";
import { createGoProcessingSession } from "./goProcessingSession";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import { createLocalApplication } from "./localApplication";
import { createLocalSourceStorageDestinations } from "./localSourceStorageDestinations";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { createPostgresPool, postgresDatabase } from "./postgresConnection";
import { queueInstallationObjectDeletes } from "./postgresInstallationObjects";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createPostgresProcessingLeases } from "./postgresProcessingLeases";
import { protectInstallationSourcePublication } from "./postgresSourcePublications";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { startTestSourceStorage } from "./testing/installationSourceFilesFixture";
import { readJobAdmission } from "./testing/responseFixture";
import { testWorkspaceModelConfiguration } from "./testing/workspaceModelFixture";
import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";

// The driver receives one ReadyForQuery per request, including transaction
// boundaries and batches of statements sent as a single simple query.
function countRoundTrips(...pools: Pool[]) {
  const observed = new WeakSet<PoolClient>();
  let count = 0;

  for (const pool of pools) {
    pool.on("acquire", (client) => {
      if (observed.has(client)) return;
      observed.add(client);
      client.connection.on("readyForQuery", () => { count++; });
    });
  }

  return () => count;
}

test("an explicit Template upload and leased extraction stay within their PostgreSQL round-trip budgets", async () => {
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

  const sourceFiles = createInstallationSourceFiles({
    stateDirectory, configuration: storage.configuration, namespace: storage.namespace,
    protectPublication: (id, key, put) => protectInstallationSourcePublication(database.pool, id, key, put),
    queueDeletes: (keys) => queueInstallationObjectDeletes(worker, keys),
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
  form.set("document", new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" }));

  const trips = countRoundTrips(database.pool, workerPool);

  const response = await app(new Request("http://localhost/v1/extract", {
    method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: form,
  }));

  expect(response.status).toBe(202);
  const { job_id } = await readJobAdmission(response);
  const upload = trips();
  const [job] = await leases.claim("job", 1);

  if (!job) throw new Error("The accepted job was not claimable");
  expect(job.job_id).toBe(job_id);

  const session = createGoProcessingSession({ job, store, signal: new AbortController().signal }, {
    stateDirectory, sourceFiles, timeoutMs: 1000, retryDelayMs: 0, schedule: () => {}, outcome: () => {},
  }, stateDirectory);

  expect((await session("next", null)).stage).toBe("extract");
  const receipt = await session("call/start", null);
  await session("extract/complete" + GO_BRIDGE.usageSuffix, {
    receipt, result: { choices: [{ message: { content: '{"results":[{"field_id":"total","status":"ok","answer":42}]}' } }] },
  });
  await leases.release(job);
  const processing = trips() - upload;
  expect(await store.getExtractionJob(job_id)).toMatchObject({
    status: "completed", results: [{ field_id: "total", status: "ok", answer: 42 }],
  });
  expect(upload).toBeGreaterThan(0);
  expect(upload).toBeLessThanOrEqual(25);
  expect(processing).toBeLessThanOrEqual(44);
});
