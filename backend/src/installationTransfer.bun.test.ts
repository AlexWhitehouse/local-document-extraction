import { expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { escapeIdentifier } from "pg";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { readLocalConfiguration, requireInstallationSecrets } from "./localConfiguration";
import { parseConfigurationValues, renderInstallerConfiguration } from "./localConfigurationFile";
import { checkS3Bucket, ensureS3Bucket } from "./s3Client";
import { migratePostgresInstallation } from "./localPostgresMigrations";
import { createPostgresDeletionJobs } from "./postgresDeletionJobs";
import { createPostgresDocumentPacketStore } from "./postgresDocumentPackets";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { issueMachineJoin, useMachineJoin } from "./postgresMachineJoins";
import { protectInstallationObjectDelete } from "./postgresInstallationObjects";
import {
  bindPostgresWorkspace, checkPostgres, createApplicationPostgresPool, createPostgresMaintenanceDatabase, withPostgresDataOperation, createPostgresPool,
} from "./postgresConnection";
import { resetPostgresApplicationPassword } from "./postgresInstallationRecovery";
import { postgresAdminUser } from "./managedPostgresAccess";
import { sourceObjectDestination } from "./s3SourceObjectStore";
import { createPostgresWorkspaceModelConfigurationStore } from "./workspaceModelConfigurationStore";
import { createWorkspaceCredentialVault, publicModelConfiguration } from "./workspaceModelConfiguration";
import { generateInstallationSecrets, type SetupPrompt } from "../../scripts/installerConfiguration";
import { exportInstallationData, prepareInstallationRestore, restoreInstallationData, withPreparedInstallationExport } from "../../scripts/installationExport";
import { installationObjectStore } from "../../scripts/installationObjects";
import { startManagedServices, managedServiceSettings } from "../../scripts/managedServices";
import { cleanupInstallationMove, installationMoveHistoryPath, installationMoveHistoryVault, moveInstallationData } from "../../scripts/installationMove";
import { finishInstallationMove } from "../../scripts/installationMoveFinish";
import { eraseRetiredInstallationDatabase, parseInstallationDatabaseInventory } from "../../scripts/installationPostgres";
import { inTerminal } from "../../scripts/installerTestSupport";
import type { Installation } from "../../scripts/manageInstallation";
import { stopManagedServices } from "../../scripts/managedServiceProcesses";
import { saveExportSchedule } from "../../scripts/scheduledInstallationExport";

import { requireTestServices } from "./testing/installationObjectStorage";

const development = requireTestServices();

const binaries = join(development.serviceStateDirectory, "services/bin");

const transferTools = join(binaries, "postgres/bin");

function servicesConfiguration(state: string, environment: Record<string, string>) {
  return readLocalConfiguration({ environment: { ...environment, DOCUMENT_EXTRACTION_STATE_DIR: state } });
}

async function waitFor(predicate: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    if (await predicate()) return;

    await Bun.sleep(10);
  }

  throw new Error("Timed out waiting for the export snapshot.");
}

test("online export releases the database snapshot before downloading protected Sources and restores it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installation-transfer-"));
  const sourceState = join(directory, "source");
  const targetState = join(directory, "target");
  const secrets = generateInstallationSecrets({});
  const sourceSettings = await managedServiceSettings(sourceState, ["postgres", "objects"]);
  const targetSettings = await managedServiceSettings(targetState, ["postgres", "objects"]);
  const source = servicesConfiguration(sourceState, { ...sourceSettings, ...secrets });
  const target = servicesConfiguration(targetState, { ...targetSettings, ...secrets });
  const workspace = "ws_export";
  const namespace = "installation_export_fixture";
  const credential = "synthetic-model-key";
  const now = new Date().toISOString();

  requireInstallationSecrets(source);

  if (!source.postgresUrl || !source.objectStorage || !target.postgresUrl || !target.objectStorage) {
    throw new Error("The service fixtures are incomplete.");
  }

  const sourceStore = installationObjectStore(source.objectStorage);
  const objectReadStarted = Promise.withResolvers<void>();
  const resumeObjectRead = Promise.withResolvers<void>();

  const objectProxy = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      objectReadStarted.resolve();
      await resumeObjectRead.promise;
      const key = decodeURIComponent(new URL(request.url).pathname.split("/").slice(2).join("/"));
      const object = await sourceStore.open(key);

      return new Response(request.method === "HEAD" ? null : object.stream(), {
        headers: { "content-length": String(object.size), "content-type": object.mimeType, etag: '"fixture"' },
      });
    },
  });

  const exportConfiguration = { ...source, objectStorage: {
    ...source.objectStorage, endpoint: objectProxy.url.href, caFile: undefined, forcePathStyle: true,
  } };

  const objectPrefix = source.objectStorage.prefix + namespace + "/";
  const sourceKey = "workspaces/ws_export/working/jobs/doc/attempt/source.pdf";
  const libraryKey = "workspaces/ws_export/working/jobs/library/attempt/source.pdf";
  const packetKey = "workspaces/ws_export/working/packets/packet/attempt/source.pdf";
  const childKey = "workspaces/ws_export/working/jobs/child/attempt/source.pdf";
  const stagingKey = "staging/ws_export/mcp-upload/current";
  const legacyStagingKey = "workspaces/ws_export/staging/mcp-upload/legacy";
  const retainedChild = objectPrefix + "workspaces/ws_export/jobs/child/reserved.pdf";

  const objects = new Map([
    [objectPrefix + sourceKey, new Blob([Buffer.alloc(16 * 1024 * 1024, 29)])],
    [objectPrefix + libraryKey, new Blob(["evaluation-source"])],
    [objectPrefix + packetKey, new Blob(["packet-source"])],
    [objectPrefix + stagingKey, new Blob(["staged upload"])],
    [objectPrefix + legacyStagingKey, new Blob(["legacy upload"])],
    [objectPrefix + "workspaces/ws_export/staging/probe/orphan", new Blob(["orphan"])],
  ]);

  const src = createPostgresMaintenanceDatabase(source.postgresUrl);
  const dst = createPostgresMaintenanceDatabase(target.postgresUrl);
  const sourceApp = createApplicationPostgresPool(source.postgresUrl, secrets.BETTER_AUTH_SECRET, 1);
  const targetApp = createApplicationPostgresPool(target.postgresUrl, secrets.BETTER_AUTH_SECRET, 1);
  const origin = "http://localhost:8787";

  const auth = (database: typeof sourceApp, secret = secrets.BETTER_AUTH_SECRET) => betterAuth({
    database, secret, baseURL: origin, emailAndPassword: { enabled: true }, plugins: [jwt()],
  });

  const vault = createWorkspaceCredentialVault({ key: source.modelCredentialKey });
  const path = join(directory, "installation.dxa");

  try {
    await startManagedServices(source, binaries);
    await startManagedServices(target, binaries);
    await migratePostgresInstallation(source.postgresUrl, secrets.BETTER_AUTH_SECRET, {});

    const signedUp = await auth(sourceApp).handler(new Request(origin + "/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Export operator", email: "export@example.test", password: "Fixture-password-123" }),
    }));

    const cookie = signedUp.headers.get("set-cookie")?.split(";")[0];
    const user = await src.db.get<{ id: string }>('SELECT id FROM "user" WHERE email = $1', "export@example.test");

    if (!cookie || !user) throw new Error("Could not create a session for the export fixture.");
    await auth(sourceApp).api.signJWT({ body: { payload: { sub: user.id } } });
    const oldKeys = (await auth(sourceApp).api.getJwks()).keys;
    expect(oldKeys).toHaveLength(1);

    await src.db.run("INSERT INTO source_storage_installation (singleton, namespace, created_at, destination) VALUES (1, $1, $2, $3)",
      namespace, now, sourceObjectDestination(source.objectStorage));
    await src.db.run("INSERT INTO workspaces (id, name, created_at, created_by_user_id) VALUES ($1, 'Export Workspace', $2, $3)", workspace, now, user.id);
    await src.db.run("INSERT INTO workspace_memberships VALUES ($1, $2, 'owner', $3)", workspace, user.id, now);
    await src.db.run(`INSERT INTO "oauthClient" (id, "clientId", "redirectUris") VALUES ('fixture-client', 'fixture-client', '[]')`);
    await src.db.run(`INSERT INTO mcp_grants (id, user_id, client_id, client_name, workspace_id, scopes_json, query_hash, created_at, expires_at)
      VALUES ('fixture-grant', $1, 'fixture-client', 'Export client', $2, '[]', 'fixture-query', $3, $4)`,
    user.id, workspace, now, new Date(Date.now() + 60_000).toISOString());
    await src.db.run(`INSERT INTO mcp_uploads (id, grant_id, workspace_id, scope, status, expires_at, object_key)
      VALUES ('current', 'fixture-grant', $1, 'documents:submit', 'uploaded', $2, $3),
        ('legacy', 'fixture-grant', $1, 'documents:submit', 'uploaded', $2, $4)`,
    workspace, new Date(Date.now() + 60_000).toISOString(), stagingKey, legacyStagingKey);
    await src.db.run(`INSERT INTO "oauthRefreshToken" (id, token, "clientId", "userId", "referenceId", "expiresAt", "createdAt", scopes)
      VALUES ('fixture-refresh', 'fixture-token', 'fixture-client', $1, 'fixture-grant', now() + interval '1 day', now(), '[]')`, user.id);

    await src.db.run("INSERT INTO templates (workspace_id, id, name, current_version, created_at, updated_at) VALUES ($1, 'tpl', 'Invoice', 1, $2, $2)", workspace, now);
    await src.db.run("INSERT INTO source_files (workspace_id, key, job_id, mime_type, created_at) VALUES ($1, $2, 'doc', 'application/pdf', $3)", workspace, sourceKey, now);
    await src.db.run(`INSERT INTO jobs (workspace_id, id, template_id, template_version, status, source_file_key,
      source_mime_type, created_at, updated_at) VALUES ($1, 'doc', 'tpl', 1, 'completed', $2, 'application/pdf', $3, $3)`, workspace, sourceKey, now);
    await src.db.run(`INSERT INTO job_results (workspace_id, job_id, field_id, status, answer_json, created_at, updated_at)
      VALUES ($1, 'doc', 'total', 'answered', '42', $2, $2)`, workspace, now);
    await src.db.run("INSERT INTO source_files (workspace_id, key, job_id, mime_type, created_at) VALUES ($1, $2, 'packet', 'application/pdf', $3)", workspace, packetKey, now);
    await src.db.run(`INSERT INTO document_packets (workspace_id, id, status, source_file_key, source_mime_type, source_file_page_count,
        template_id, template_version, template_tags, selected_pages, processing_policy, groups_json, plan_accepted, created_at, updated_at)
      VALUES ($1, 'packet', 'materializing', $2, 'application/pdf', 1, 'tpl', 1, '[]', '[1]', 'split', '[[1]]', 1, $3, $3)`,
    workspace, packetKey, now);
    await src.db.run("INSERT INTO document_packet_children (workspace_id, packet_id, job_id, position, pages) VALUES ($1, 'packet', 'child', 0, '[1]')", workspace);
    const packetStore = createPostgresDocumentPacketStore(bindPostgresWorkspace(sourceApp, workspace));
    const reservation = { packetId: "packet", jobId: "child", sourceFileKey: childKey, updatedAt: now };
    expect(await packetStore.reservePacketChildSource({
      ...reservation, expectedSourceFileKey: null, retainedObjectKey: retainedChild,
      uploads: [
        { objectKey: objectPrefix + childKey, destinationId: "installation", byteSize: 12 },
        { objectKey: retainedChild, destinationId: "installation", byteSize: 12 },
      ],
    })).toBe(true);
    await src.db.run(`INSERT INTO evaluation_documents (
      workspace_id, id, name, source_mime_type, source_byte_size, source_file_key, reference_json, reference_fields_json, revision,
      created_at, updated_at, created_by_user_id, created_by_name, updated_by_user_id, updated_by_name
    ) VALUES ($1, 'eval', 'Evaluation', 'application/pdf', 17, $2, '{}', '[]', 1, $3, $3, $4, 'Operator', $4, 'Operator')`,
    workspace, libraryKey, now, user.id);
    const models = createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(sourceApp, workspace));
    await models.put({
      expectedRevision: null,
      configuration: {
        gateway_url: "https://models.example.test/v1", model_name: "fixture-model",
        credential_ciphertext: vault.encrypt(workspace, credential), supports_pdf_input: false,
        supports_structured_output: false, sequential_calls: false,
      },
      updatedAt: now,
    });

    for (const [key, file] of objects) await sourceStore.put({ key, file, mimeType: "application/pdf" });

    const machineId = crypto.randomUUID();
    const machineRegistry = createPostgresMachineRegistry(src.db);

    await machineRegistry.register({ id: machineId, address: "fixture", release: source.coordination.release });
    await src.db.run(`INSERT INTO workspace_deletion_intents (workspace_id, requested_at, cleanup_phase)
      VALUES ('ws_erasing', $1, 'working_objects')`, now);
    const deletions = createPostgresDeletionJobs(src.db, machineId, 60_000);
    const exportRun = exportInstallationData(exportConfiguration, transferTools, path, "archive fixture");

    const deleted = (async () => {
      try {
        await Promise.race([objectReadStarted.promise, exportRun]);
        expect(await src.db.get(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND backend_xmin IS NOT NULL AND state = 'idle in transaction'`)).toBeNull();
        expect(await deletions.claim("workspace")).toBeNull();
        await src.db.run("DELETE FROM jobs WHERE workspace_id = $1 AND id = 'doc'", workspace);
        await src.db.run("DELETE FROM source_files WHERE workspace_id = $1 AND key = $2", workspace, sourceKey);
        await protectInstallationObjectDelete(src.db, objectPrefix + sourceKey, () => sourceStore.delete(objectPrefix + sourceKey));
      } finally {
        resumeObjectRead.resolve();
      }
    })();

    const [deletionResult, exportResult] = await Promise.allSettled([deleted, exportRun]);

    if (deletionResult.status === "rejected") throw deletionResult.reason;

    if (exportResult.status === "rejected") throw exportResult.reason;

    expect(await src.db.get("SELECT 1 FROM scheduled_tasks WHERE export_hold_until IS NOT NULL")).toBeNull();
    expect(await src.db.get("SELECT 1 FROM installation_object_deletions WHERE object_key = $1", objectPrefix + sourceKey)).not.toBeNull();
    expect(await src.db.get("SELECT 1 FROM jobs WHERE id = 'doc'")).toBeNull();
    const erasing = await deletions.claim("workspace");

    expect(erasing).toMatchObject({ workspace_id: "ws_erasing", cleanup_phase: "working_objects" });

    if (erasing?.kind !== "workspace") throw new Error("Missing Workspace deletion claim.");
    await src.db.run("UPDATE workspace_deletion_intents SET cleanup_phase = 'database' WHERE workspace_id = $1", erasing.workspace_id);
    await src.db.run("INSERT INTO installation_move_copies VALUES (true, $1, 'fixture')", crypto.randomUUID());
    await expect(deletions.completeWorkspace(erasing, new AbortController().signal)).rejects.toThrow("waiting for data move copies");
    expect(await src.db.get("SELECT 1 FROM workspace_deletion_intents WHERE workspace_id = $1", erasing.workspace_id)).not.toBeNull();
    await src.db.run("DELETE FROM installation_move_copies");
    await deletions.completeWorkspace(erasing, new AbortController().signal);

    const remoteTarget = servicesConfiguration(targetState, { ...targetSettings, ...secrets, DOCUMENT_EXTRACTION_MANAGED_SERVICES: "" });

    await withPreparedInstallationExport(path, "archive fixture", async (archive) => {
      expect(archive.objects.map(({ key }) => key).sort()).toEqual(
        [libraryKey, packetKey, sourceKey, stagingKey, legacyStagingKey].map((key) => objectPrefix + key).sort(),
      );
      const { postgresUrl } = target;

      if (!postgresUrl) throw new Error("The restore fixture has no PostgreSQL URL.");
      expect(await prepareInstallationRestore(archive, remoteTarget, dst.db)).toBe("pending");
      await expect(migratePostgresInstallation(postgresUrl, secrets.BETTER_AUTH_SECRET, {})).rejects.toThrow("restore is incomplete");
      await migratePostgresInstallation(postgresUrl, secrets.BETTER_AUTH_SECRET, {}, { restoreArchive: archive.identity });
      await expect(restoreInstallationData(archive, remoteTarget, binaries, dst.db, async (phase) => {
        if (phase === "object-uploaded") throw new Error("Interrupted after an object upload.");
      })).rejects.toThrow("Interrupted after an object upload.");
      await expect(prepareInstallationRestore({ ...archive, identity: "different" }, remoteTarget, dst.db)).rejects.toThrow("restore is incomplete");
      const store = installationObjectStore(remoteTarget.objectStorage!);
      const object = archive.objects[0]!;

      await store.delete(object.key);
      await store.put({ key: object.key, file: new Blob(["damaged"]), mimeType: "text/plain" });
      await expect(restoreInstallationData(archive, remoteTarget, binaries, dst.db)).rejects.toThrow("size or checksum differs");
      await store.delete(object.key);
      await expect(restoreInstallationData(archive, remoteTarget, binaries, dst.db, async (phase) => {
        if (phase === "database-copied") throw new Error("Interrupted after copying PostgreSQL.");
      })).rejects.toThrow("Interrupted after copying PostgreSQL.");
      expect(await prepareInstallationRestore(archive, remoteTarget, dst.db)).toBe("initialized");
      await expect(migratePostgresInstallation(postgresUrl, secrets.BETTER_AUTH_SECRET, {})).rejects.toThrow("restore is incomplete");

      const early = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "server.ts")], {
        env: {
          ...targetSettings, ...secrets, NODE_ENV: "test", PORT: "0",
          DOCUMENT_EXTRACTION_STATE_DIR: targetState, DOCUMENT_EXTRACTION_MANAGED_SERVICES: "",
        },
        signal: AbortSignal.timeout(3000), stdout: "ignore", stderr: "pipe",
      });

      const [earlyExit, earlyError] = await Promise.all([early.exited, new Response(early.stderr).text()]);

      expect(earlyExit, earlyError).toBe(1);
      expect(earlyError).toContain("Installation restore is incomplete");
      await restoreInstallationData(archive, remoteTarget, binaries, dst.db);
      expect(await prepareInstallationRestore(archive, remoteTarget, dst.db)).toBe("verified");
    });
    const restoredPackets = createPostgresDocumentPacketStore(bindPostgresWorkspace(targetApp, workspace));
    expect(await restoredPackets.getDocumentPacketChild("packet", "child")).toMatchObject({
      status: "materializing", state: "reserved", source_file_key: childKey, retained_object_key: retainedChild, pages: [1],
    });
    const restoredStore = installationObjectStore(target.objectStorage);
    expect((await restoredStore.open(objectPrefix + packetKey)).size).toBe(13);
    expect((await restoredStore.open(objectPrefix + stagingKey)).size).toBe(13);
    expect((await restoredStore.open(objectPrefix + legacyStagingKey)).size).toBe(13);
    const retriedKey = childKey.replace("/attempt/", "/retry/");
    expect(await restoredPackets.reservePacketChildSource({
      ...reservation, expectedSourceFileKey: childKey, sourceFileKey: retriedKey, retainedObjectKey: null,
      uploads: [{ objectKey: objectPrefix + retriedKey, destinationId: "installation", byteSize: 12 }],
    })).toBe(true);
    await restoredStore.put({ key: objectPrefix + retriedKey, file: new Blob(["derived file"]), mimeType: "application/pdf" });
    expect(await restoredPackets.materializePacketChild({
      ...reservation, sourceFileKey: retriedKey, sourceFilePageCount: 1, workingObjectKey: objectPrefix + retriedKey,
    })).not.toBeNull();
    expect(await restoredPackets.finishPacketMaterialization({ packetId: "packet", updatedAt: now })).toBe(true);
    expect(await dst.db.get("SELECT name FROM workspaces WHERE id = $1", workspace)).toEqual({ name: "Export Workspace" });
    expect(await dst.db.get("SELECT name FROM templates WHERE id = 'tpl'")).toEqual({ name: "Invoice" });
    expect(await dst.db.get("SELECT status FROM jobs WHERE id = 'doc'")).toEqual({ status: "completed" });
    expect(await dst.db.get("SELECT answer_json FROM job_results WHERE job_id = 'doc'")).toEqual({ answer_json: "42" });
    expect(await dst.db.get("SELECT name FROM evaluation_documents WHERE id = 'eval'")).toEqual({ name: "Evaluation" });
    expect((await auth(targetApp).api.getSession({ headers: new Headers({ cookie }) }))?.user.email).toBe("export@example.test");
    const stored = await createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(targetApp, workspace)).get();

    expect(stored && vault.decrypt(workspace, stored.credential_ciphertext)).toBe(credential);
    const replacement = generateInstallationSecrets({});
    const destination = sourceObjectDestination(target.objectStorage);
    const registry = createPostgresMachineRegistry(dst.db);
    const live = crypto.randomUUID();
    expect((await auth(targetApp).api.getJwks()).keys).toEqual(oldKeys);

    await expect(resetPostgresApplicationPassword(target.postgresUrl, replacement.BETTER_AUTH_SECRET, "different bucket"))
      .rejects.toThrow("do not match");
    await registry.register({ id: live, address: origin, release: "development" });
    await expect(resetPostgresApplicationPassword(target.postgresUrl, replacement.BETTER_AUTH_SECRET, destination))
      .rejects.toThrow("Stop all machines");
    expect((await auth(targetApp).api.getSession({ headers: new Headers({ cookie }) }))?.user.email).toBe("export@example.test");
    await registry.remove(live);
    await targetApp.end();
    await resetPostgresApplicationPassword(target.postgresUrl, replacement.BETTER_AUTH_SECRET, destination);
    const recovered = createApplicationPostgresPool(target.postgresUrl, replacement.BETTER_AUTH_SECRET, 1);

    try {
      const record = await createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(recovered, workspace)).get();
      const unreadable = createWorkspaceCredentialVault({ key: Buffer.from(replacement.MODEL_CREDENTIAL_KEY, "hex") });

      expect(publicModelConfiguration(record, workspace, true, unreadable)).toMatchObject({ credential_status: "unavailable" });
      expect(await dst.db.get('SELECT 1 FROM "session"')).toBeNull();
      expect(await dst.db.get('SELECT 1 FROM "oauthRefreshToken" WHERE id = $1', "fixture-refresh")).toBeNull();
      expect(await dst.db.get("SELECT 1 FROM mcp_grants WHERE id = $1 AND revoked_at IS NOT NULL", "fixture-grant")).not.toBeNull();
      expect(await dst.db.get("SELECT credential_reentry_required FROM workspace_model_configuration")).toEqual({ credential_reentry_required: true });
      const recoveredAuth = auth(recovered, replacement.BETTER_AUTH_SECRET);
      const replacementKey = await dst.db.get<{ id: string }>("SELECT id FROM jwks");
      expect(replacementKey?.id).toBeString();
      expect(replacementKey?.id).not.toBe(oldKeys[0]?.kid);
      expect((await recoveredAuth.api.signJWT({ body: { payload: { sub: user.id } } })).token).toBeString();
      const newKeys = (await recoveredAuth.api.getJwks()).keys;
      expect(newKeys).toHaveLength(1);
      expect(newKeys[0]?.kid).not.toBe(oldKeys[0]?.kid);
    } finally {
      await recovered.end();
    }
  } finally {
    resumeObjectRead.resolve();
    await objectProxy.stop(true);
    await Promise.allSettled([sourceApp.end(), targetApp.end(), src.close(), dst.close()]);
    await stopManagedServices(sourceState);
    await stopManagedServices(targetState);
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

test("the application pool rejects elevated privileges in a private PostgreSQL cluster", async () => {
  const state = await mkdtemp(join(tmpdir(), "installation-role-"));
  const secrets = generateInstallationSecrets({});
  const configuration = servicesConfiguration(state, { ...await managedServiceSettings(state, ["postgres"]), ...secrets });
  const { postgresUrl } = configuration;

  if (!postgresUrl) throw new Error("Missing fixture PostgreSQL configuration.");
  const adminUrl = new URL(postgresUrl);
  adminUrl.username = postgresAdminUser();
  adminUrl.password = "";
  const admin = createPostgresPool(adminUrl, { max: 1 });
  const application = () => createApplicationPostgresPool(postgresUrl, secrets.BETTER_AUTH_SECRET, 1);

  async function checkout() {
    const pool = application();

    try {
      return (await pool.query<{ role: string }>("SELECT session_user AS role")).rows[0]?.role;
    } finally {
      await pool.end();
    }
  }

  try {
    await startManagedServices(configuration, binaries);
    await migratePostgresInstallation(postgresUrl, secrets.BETTER_AUTH_SECRET, {});
    const login = await checkout();

    if (!login) throw new Error("Expected a fixture application login.");
    const app = escapeIdentifier(login);
    const owner = escapeIdentifier(decodeURIComponent(postgresUrl.username));

    for (const privilege of ["BYPASSRLS", "SUPERUSER"]) {
      await admin.query(`ALTER ROLE ${app} ${privilege}`);

      try {
        await expect(checkout()).rejects.toThrow("restricted application role");
      } finally {
        await admin.query(`ALTER ROLE ${app} NO${privilege}`);
      }
    }

    await admin.query(`CREATE ROLE fixture_effective_role; GRANT fixture_effective_role TO ${app}`);
    const changedRole = new URL(postgresUrl);
    changedRole.searchParams.set("options", "-c role=fixture_effective_role");
    const mismatched = createApplicationPostgresPool(changedRole, secrets.BETTER_AUTH_SECRET, 1);

    try {
      await expect(mismatched.query("SELECT 1")).rejects.toThrow("did not open a session as the restricted application role");
    } finally {
      await mismatched.end();
    }

    await admin.query(`REVOKE ${app} FROM ${owner}`);
    await admin.query(`GRANT ${owner} TO ${app} WITH INHERIT FALSE`);
    await expect(checkout()).rejects.toThrow("owner role membership");
  } finally {
    await admin.end();
    await stopManagedServices(state);
    await rm(state, { recursive: true, force: true });
  }
}, 60_000);

test("failed and cancelled online exports clear their object cleanup hold", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installation-export-cancel-"));
  const state = join(directory, "state");
  const secrets = generateInstallationSecrets({});
  const configuration = servicesConfiguration(state, { ...await managedServiceSettings(state, ["postgres", "objects"]), ...secrets });

  if (!configuration.postgresUrl || !configuration.objectStorage) throw new Error("The service fixture is incomplete.");
  const connection = createPostgresMaintenanceDatabase(configuration.postgresUrl);
  const controller = new AbortController();

  try {
    await mkdir(state);
    await startManagedServices(configuration, binaries);
    await migratePostgresInstallation(configuration.postgresUrl, secrets.BETTER_AUTH_SECRET, {});
    await expect(exportInstallationData(configuration, transferTools, join(directory, "failed.dxa"), "fixture")).rejects.toThrow("namespace");
    expect(await connection.db.get("SELECT 1 FROM scheduled_tasks WHERE export_hold_until IS NOT NULL")).toBeNull();
    await connection.db.run("INSERT INTO source_storage_installation (singleton, namespace, created_at) VALUES (1, 'cancel_fixture', $1)",
      new Date().toISOString());
    const pending = exportInstallationData(configuration, transferTools, join(directory, "cancelled.dxa"), "fixture", controller.signal);

    const cancellation = (async () => {
      await waitFor(async () => Boolean(await connection.db.get("SELECT 1 FROM scheduled_tasks WHERE export_hold_until IS NOT NULL")));
      controller.abort(new Error("fixture cancelled"));
    })();

    await Promise.all([expect(pending).rejects.toThrow("fixture cancelled"), cancellation]);
    expect(await connection.db.get("SELECT 1 FROM scheduled_tasks WHERE export_hold_until IS NOT NULL")).toBeNull();
    expect((await readdir(directory)).sort()).toEqual(["state"]);
  } finally {
    await connection.close();
    await stopManagedServices(state);
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

async function startTransferMachine(file: string, state: string, environment: Record<string, string> = {}) {
  const root = resolve(import.meta.dir, "../..");

  const child = Bun.spawn([
    process.execPath, "--no-env-file", "--env-file=" + file, join(root, "backend/src/server.ts"),
  ], {
    cwd: root,
    env: { NODE_ENV: "test", PORT: "0", DOCUMENT_EXTRACTION_CONFIG_FILE: file, DOCUMENT_EXTRACTION_STATE_DIR: state, ...environment },
    stdout: "pipe", stderr: "pipe",
  });

  const starts: string[] = [];

  async function readStartMessages() {
    let buffered = "";

    for await (const text of child.stdout.pipeThrough(new TextDecoderStream())) {
      buffered += text;
      const lines = buffered.split("\n");

      buffered = lines.pop() ?? "";

      for (const line of lines) {
        const payload = /^LOCAL_RUNTIME_READY (.+)$/.exec(line)?.[1];

        if (!payload) continue;
        const value = parseJson(payload);

        if (isJsonObject(value) && isString(value.origin)) starts.push(value.origin);
      }
    }
  }

  const messages = readStartMessages();
  const diagnostics = new Response(child.stderr).text();

  try {
    await waitFor(async () => starts.length > 0);
  } catch (error) {
    child.kill("SIGTERM");
    await child.exited;
    await messages;
    throw new Error(`Machine did not start: ${await diagnostics}`, { cause: error });
  }

  const origin = starts[0]!;

  return {
    starts, origin,
    async stop() {
      child.kill("SIGTERM");
      await child.exited;
      await messages;
    },
  };
}

test("scheduled exports share a lease, fail over, retain archives and write to RustFS", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scheduled-installation-export-"));
  const settings = await managedServiceSettings(directory, ["postgres", "objects"]);
  const secrets = generateInstallationSecrets({});
  const configuration = servicesConfiguration(directory, { ...settings, ...secrets });
  const { postgresUrl, objectStorage } = configuration;

  if (!postgresUrl || !objectStorage) throw new Error("The scheduled export fixture is incomplete.");

  const { db, close } = createPostgresMaintenanceDatabase(postgresUrl);
  const folder = join(directory, "exports");
  const passphrase = "scheduled export fixture";
  const workers: Awaited<ReturnType<typeof startTransferMachine>>[] = [];
  const archives = async () => (await readdir(folder)).filter((name) => name.endsWith(".dxa") && name !== "manual.dxa").sort();

  async function startWorker(name: string, binaryDirectory: string) {
    const file = join(directory, name + ".env");
    await writeFile(file, renderInstallerConfiguration("", {
      ...settings, ...secrets, DOCUMENT_EXTRACTION_MANAGED_SERVICES: "", DOCUMENT_EXTRACTION_MACHINE_ID: crypto.randomUUID(),
    }), { mode: 0o600 });

    workers.push(await startTransferMachine(file, join(directory, name), {
      DOCUMENT_EXTRACTION_SERVICE_BINARY_DIR: binaryDirectory, TEST_TASK_POLL_MS: "40",
    }));
  }

  async function due() {
    await db.run("UPDATE scheduled_tasks SET next_run_at = clock_timestamp() WHERE name = 'installation-export'");
  }

  async function waitForSuccess(after = new Date(0)) {
    await waitFor(async () => Boolean(await db.get(`
      SELECT 1 FROM installation_export_schedule s JOIN scheduled_tasks t ON t.name = s.task_name
      WHERE s.last_success_at > $1 AND NOT s.last_run_failed AND t.claim_token IS NULL
    `, new Date(after.getTime() + 1))));
    const schedule = await db.get<{ last_success_at: Date }>("SELECT last_success_at FROM installation_export_schedule");

    return schedule!.last_success_at;
  }

  try {
    await startManagedServices(configuration, binaries);
    await migratePostgresInstallation(postgresUrl, secrets.BETTER_AUTH_SECRET, {});
    await db.run(`
      CREATE TABLE test_export_attempts (completed_at timestamptz NOT NULL DEFAULT clock_timestamp());
      CREATE FUNCTION test_export_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO test_export_attempts DEFAULT VALUES;
        RETURN NULL;
      END $$;
      CREATE TRIGGER test_export_attempted AFTER UPDATE ON scheduled_tasks FOR EACH ROW
      WHEN (OLD.name = 'installation-export' AND OLD.claim_token IS NOT NULL AND NEW.claim_token IS NULL)
      EXECUTE FUNCTION test_export_attempt();
    `);
    await startWorker("first", binaries);
    await startWorker("no-tools", join(directory, "no-binaries"));
    await startWorker("second", binaries);
    const firstRun = new Date();
    await withPostgresDataOperation(postgresUrl, async () => {
      await expect(saveExportSchedule(configuration, {
        target: { folder }, intervalSeconds: 60, firstRun, retain: 2, passphrase,
      })).rejects.toThrow("Another installation data operation is in progress.");
    });
    await saveExportSchedule(configuration, {
      target: { folder }, intervalSeconds: 60, firstRun, retain: 2, passphrase,
    });
    await writeFile(join(folder, "manual.dxa"), "unrelated archive");
    const first = await waitForSuccess();
    const initialArchives = await archives();
    expect(initialArchives).toHaveLength(1);
    expect((await db.get<{ next_run_at: Date }>(
      "SELECT next_run_at FROM scheduled_tasks WHERE name = 'installation-export'",
    ))?.next_run_at).toEqual(new Date(firstRun.getTime() + 60_000));

    const firstWorker = workers.shift();
    await firstWorker?.stop();
    await withPostgresDataOperation(postgresUrl, async () => {
      const attempt = await db.get<{ count: number }>("SELECT count(*)::int AS count FROM test_export_attempts");
      await due();
      await waitFor(async () => Boolean(await db.get(
        "SELECT 1 FROM test_export_attempts HAVING count(*) > $1", attempt?.count ?? 0,
      )));
      expect(await archives()).toEqual(initialArchives);
    });
    const second = await waitForSuccess(first);
    expect(await archives()).toHaveLength(2);

    await due();
    await waitForSuccess(second);
    const retained = await archives();
    expect(retained).toHaveLength(2);
    expect(retained).not.toContain(initialArchives[0]!);
    expect(await Bun.file(join(folder, "manual.dxa")).text()).toBe("unrelated archive");
    await withPreparedInstallationExport(join(folder, retained[1]!), passphrase, async (archive) => {
      expect(archive.metadata.modelCredentialKey).toBe(secrets.MODEL_CREDENTIAL_KEY);
    });

    const backupBucket = { ...objectStorage, bucket: "scheduled-backups" };
    const bucket = installationObjectStore(backupBucket);
    await ensureS3Bucket(backupBucket);
    await expect(saveExportSchedule(configuration, {
      target: { bucket: objectStorage }, intervalSeconds: 60, firstRun: new Date(), retain: 1, passphrase,
    })).rejects.toThrow("different bucket");
    await saveExportSchedule(configuration, {
      target: { bucket: backupBucket }, intervalSeconds: 60, firstRun: new Date(), retain: 1, passphrase,
    });
    const bucketFirst = await waitForSuccess();
    await due();
    await waitForSuccess(bucketFirst);
    const keys: string[] = [];

    for await (const { key } of bucket.list("document-extraction-exports/")) keys.push(key);

    expect(keys).toHaveLength(1);
    const output = join(directory, "bucket-export.dxa");
    await Bun.write(output, (await bucket.open(keys[0]!)).stream());
    await withPreparedInstallationExport(output, passphrase, async (archive) => {
      expect(archive.metadata.modelCredentialKey).toBe(secrets.MODEL_CREDENTIAL_KEY);
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.stop()));
    await close();
    await stopManagedServices(directory, configuration.managedServices);
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);

test("two machines move to managed TLS, rotate trust in place, and retain retired data until finish", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installation-move-"));
  const oldState = join(directory, "old");
  const remoteState = join(directory, "remote");
  const returnState = join(directory, "return");
  const file = join(directory, "config.env");
  const peer = join(directory, "peer.env");
  const secrets = generateInstallationSecrets({});
  const sourceSettings = await managedServiceSettings(oldState, ["postgres", "objects"]);
  const remoteSettings = await managedServiceSettings(remoteState, ["postgres", "objects"]);
  const returnSettings = await managedServiceSettings(returnState, ["postgres", "objects"]);
  const source = servicesConfiguration(oldState, { ...sourceSettings, ...secrets });
  const remote = servicesConfiguration(remoteState, remoteSettings);
  const returnServices = servicesConfiguration(returnState, returnSettings);

  const installation: Installation = {
    root: directory, release: resolve(import.meta.dir, "../.."), bun: process.execPath,
    configFile: file, state: oldState, repo: "fixture", version: "fixture", sha256: "fixture",
  };

  if (!source.postgresUrl || !source.objectStorage || !remote.postgresUrl || !remote.objectStorage || !returnServices.postgresUrl || !returnServices.objectStorage) {
    throw new Error("The move fixture is incomplete.");
  }

  const sourceStore = installationObjectStore(source.objectStorage);
  const remoteStore = installationObjectStore(remote.objectStorage);
  const oldDb = createPostgresMaintenanceDatabase(source.postgresUrl);
  const remoteDb = createPostgresMaintenanceDatabase(remote.postgresUrl);
  const returnDb = createPostgresMaintenanceDatabase(returnServices.postgresUrl);
  const machines: Awaited<ReturnType<typeof startTransferMachine>>[] = [];
  const estimate: string[] = [];
  const machineAddress = "127.0.0.1";
  let current = source;
  let movedServiceState: string | undefined;
  const environmentMachines: typeof machines = [];

  const launcher = [process.execPath, "--no-env-file", join(installation.release, "scripts/manageInstallation.ts"), directory, "move-data"];
  const terminal = { cwd: installation.release, env: { PATH: process.env.PATH ?? "", NODE_ENV: "test" }, timeout: 60_000 };

  function prompt(destination: "remote" | "managed", cancellation?: AbortController, failAt = "Maintenance started"): SetupPrompt {
    return {
      say(message) {
        estimate.push(message);

        if (message.startsWith(failAt)) cancellation?.abort(new Error("Pre-switch fixture failure"));
      },
      async ask(question) {
        if (question.startsWith("Choose 1 or 2")) return destination === "remote" ? "2" : "1";

        if (question.startsWith("PostgreSQL URL")) return remoteSettings.DOCUMENT_EXTRACTION_POSTGRES_URL!;

        if (question.startsWith("S3 endpoint")) return remoteSettings.DOCUMENT_EXTRACTION_S3_ENDPOINT!;

        if (question.startsWith("S3 region")) return remoteSettings.DOCUMENT_EXTRACTION_S3_REGION!;

        if (question.startsWith("S3 bucket")) return remoteSettings.DOCUMENT_EXTRACTION_S3_BUCKET!;

        if (question.startsWith("S3 access key ID")) return remoteSettings.DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID!;

        if (question.startsWith("S3 secret access key")) return remoteSettings.DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY!;

        if (question.startsWith("Move installation")) {
          expect(estimate.some((message) => message.includes("Estimated maintenance"))).toBe(true);

          return "y";
        }

        if (question.startsWith("Recovery kit")) return "";

        if (question.startsWith("Delete the previous")) return "y";

        throw new Error("Unexpected prompt: " + question);
      },
    };
  }

  try {
    await startManagedServices(source, binaries);
    await startManagedServices(remote, binaries);
    await startManagedServices(returnServices, binaries);
    await migratePostgresInstallation(source.postgresUrl, secrets.BETTER_AUTH_SECRET, {});
    await symlink(binaries, join(directory, "service-binaries"));
    await writeFile(join(directory, "installation.json"), JSON.stringify(installation), { mode: 0o600 });

    const machineSettings = {
      ...sourceSettings, ...secrets, DOCUMENT_EXTRACTION_MACHINE_ADDRESS: machineAddress,
      DOCUMENT_EXTRACTION_MACHINE_ID: crypto.randomUUID(),
    };

    const peerId = crypto.randomUUID();
    const grant = { id: peerId, issuer: machineSettings.DOCUMENT_EXTRACTION_MACHINE_ID, kind: "online", secret: "hosted-peer", peer: null, now: new Date() } as const;

    await issueMachineJoin(oldDb.db, grant);
    expect(await useMachineJoin(oldDb.db, grant)).toBe(true);
    await writeFile(file, renderInstallerConfiguration("", machineSettings), { mode: 0o600 });
    // The CLI reads the machine ID from config.env; configured IDs no longer write a sidecar file.
    current = { ...current, machineId: machineSettings.DOCUMENT_EXTRACTION_MACHINE_ID };
    await writeFile(peer, renderInstallerConfiguration("", {
      ...machineSettings, DOCUMENT_EXTRACTION_MANAGED_SERVICES: "", DOCUMENT_EXTRACTION_MACHINE_ID: peerId,
    }), { mode: 0o600 });
    machines.push(await startTransferMachine(file, oldState));
    machines.push(await startTransferMachine(peer, join(directory, "peer")));
    const identity = await oldDb.db.get<{ namespace: string }>("SELECT namespace FROM source_storage_installation");

    if (!identity) throw new Error("The source has no object namespace.");
    const key = source.objectStorage.prefix + identity.namespace + "/workspaces/fixture/source.pdf";
    const discarded = key + ".discarded";

    await sourceStore.put({ key, file: new Blob(["immutable Source"]), mimeType: "application/pdf" });
    const cancellation = new AbortController();

    await expect(moveInstallationData(installation, current, prompt("managed", cancellation), cancellation.signal)).rejects.toThrow("Pre-switch fixture failure");
    expect(await oldDb.db.get("SELECT maintenance FROM installation_runtime")).toEqual({ maintenance: false });

    for (const machine of machines) expect((await fetch(machine.origin + "/v1/ready")).ok).toBe(true);
    await sourceStore.put({ key: discarded, file: new Blob(["obsolete Source"]), mimeType: "application/pdf" });
    const remoteFailure = new AbortController();
    await expect(moveInstallationData(installation, current, prompt("remote", remoteFailure, "PostgreSQL copied"), remoteFailure.signal))
      .rejects.toThrow("Pre-switch fixture failure");
    expect(await remoteDb.db.get("SELECT 1 FROM source_storage_installation WHERE namespace = $1", identity.namespace)).not.toBeNull();
    await expect(remoteStore.open(key)).rejects.toThrow();
    await expect(remoteStore.open(discarded)).rejects.toThrow();
    await sourceStore.delete(discarded);
    expect(await oldDb.db.get("SELECT maintenance FROM installation_runtime")).toEqual({ maintenance: false });

    const foreign = key + ".foreign";
    await remoteStore.put({ key: foreign, file: new Blob(["unrelated data"]), mimeType: "text/plain" });
    await expect(moveInstallationData(installation, current, prompt("remote"), new AbortController().signal))
      .rejects.toThrow("object outside this move");
    expect((await remoteStore.open(foreign)).size).toBe(14);
    await remoteStore.delete(foreign);

    await remoteDb.db.run("CREATE TABLE unrelated_data (payload text)");
    await remoteDb.db.run("INSERT INTO unrelated_data VALUES ('unrelated data')");
    await expect(moveInstallationData(installation, current, prompt("remote"), new AbortController().signal))
      .rejects.toThrow("database contains data outside this move");
    expect(await remoteDb.db.get("SELECT payload FROM unrelated_data")).toEqual({ payload: "unrelated data" });
    await remoteDb.db.run("DROP TABLE unrelated_data");

    const interruptedId = crypto.randomUUID();

    const interrupted = Bun.spawn([
      process.execPath, "--no-env-file", "--env-file=" + file, "-e", `
        import { moveInstallationData } from "./scripts/installationMove";
        import { readLocalConfiguration } from "./backend/src/localConfiguration";
        const { installation, id, settings } = await Bun.stdin.json();
        const answers = new Map([
          ["Choose 1 or 2", "2"],
          ["PostgreSQL URL", settings.DOCUMENT_EXTRACTION_POSTGRES_URL],
          ["S3 endpoint", settings.DOCUMENT_EXTRACTION_S3_ENDPOINT],
          ["S3 region", settings.DOCUMENT_EXTRACTION_S3_REGION],
          ["S3 bucket", settings.DOCUMENT_EXTRACTION_S3_BUCKET],
          ["S3 access key ID", settings.DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID],
          ["S3 secret access key", settings.DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY],
          ["Move installation data?", "y"],
        ]);
        await moveInstallationData(installation, readLocalConfiguration(), {
          say() {},
          async ask(question) {
            for (const [prefix, answer] of answers) if (question.startsWith(prefix)) return answer;
            throw new Error("Unexpected move question");
          },
        }, new AbortController().signal, id, async (phase) => {
          if (phase === "retirement-recorded") process.kill(process.pid, "SIGKILL");
        });
      `,
    ], {
      cwd: installation.release,
      env: { ...terminal.env, DOCUMENT_EXTRACTION_MACHINE_ADDRESS: "", DOCUMENT_EXTRACTION_STATE_DIR: oldState },
      stdin: new Blob([JSON.stringify({ installation, id: interruptedId, settings: remoteSettings })]),
      stderr: "pipe", stdout: "ignore",
    });

    const [interruptedExit, interruptedOutput] = await Promise.all([interrupted.exited, new Response(interrupted.stderr).text()]);

    expect(interruptedExit, interruptedOutput).toBe(137);
    expect(await oldDb.db.get("SELECT relocation_id FROM installation_move_copies")).toEqual({ relocation_id: interruptedId });
    expect((await remoteStore.open(key)).size).toBe(16);
    await finishInstallationMove(installation, current, prompt("remote"), new AbortController().signal);
    expect(await Bun.file(installationMoveHistoryPath(file, interruptedId)).exists()).toBe(false);
    await cleanupInstallationMove(installation, current, new AbortController().signal);
    expect(await oldDb.db.get("SELECT relocation_id FROM installation_move_copies")).toBeNull();
    await expect(remoteStore.open(key)).rejects.toThrow();

    const redeployedId = crypto.randomUUID();
    const lostId = crypto.randomUUID();

    for (const id of [redeployedId, lostId]) {
      environmentMachines.push(await startTransferMachine(peer, join(directory, id), {
        DOCUMENT_EXTRACTION_CONFIG_FILE: "", DOCUMENT_EXTRACTION_MACHINE_ID: id,
      }));
    }

    const cutover = moveInstallationData(installation, current, prompt("remote"), new AbortController().signal);

    const reconnectAndRetire = async () => {
      await waitFor(async () => estimate.some((message) => message.includes("Waiting for machines:") && message.includes(lostId)));
      await waitFor(async () => machines[0]!.starts.length === 2);

      const redeployed = await startTransferMachine(file, join(directory, redeployedId), {
        DOCUMENT_EXTRACTION_CONFIG_FILE: "", DOCUMENT_EXTRACTION_MACHINE_ID: redeployedId,
      });

      environmentMachines.push(redeployed);

      const remove = async (...args: string[]) => {
        const child = Bun.spawn([
          process.execPath, "--no-env-file", "--env-file=" + file,
          join(installation.release, "scripts/machineRegistry.ts"), "remove", lostId, ...args,
        ], { cwd: installation.release, env: terminal.env, stdout: "pipe", stderr: "pipe" });

        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);

        return { code, output: stdout + stderr };
      };

      expect(await remove()).toMatchObject({ code: 1, output: expect.stringContaining("--confirm-access-revoked") });
      expect(await remoteDb.db.get("SELECT maintenance FROM installation_runtime")).toEqual({ maintenance: true });
      expect(await remove("--confirm-access-revoked")).toMatchObject({ code: 0, output: expect.stringContaining("fresh join") });
      expect(await remoteDb.db.get("SELECT 1 FROM installation_relocation_receipts WHERE machine_id = $1 AND retired_at IS NOT NULL", lostId)).not.toBeNull();
    };

    await Promise.all([cutover, reconnectAndRetire()]);
    await expect(createPostgresMachineRegistry(remoteDb.db).register({ id: lostId, address: "http://localhost:1", release: "development" }))
      .rejects.toThrow("revoked");
    await Promise.all(environmentMachines.map((machine) => machine.stop()));
    current = servicesConfiguration(oldState, parseConfigurationValues(await readFile(file, "utf8")));
    expect(current.postgresUrl?.href === remote.postgresUrl.href).toBe(true);
    expect(machines.map(({ starts }) => starts.length)).toEqual([2, 2]);
    expect(await oldDb.db.get("SELECT 1 FROM installation_relocations")).toBeNull();
    expect((await sourceStore.open(key)).size).toBe(16);
    expect((await remoteStore.open(key)).size).toBe(16);
    expect(await remoteStore.open(discarded).catch(() => null)).toBeNull();


    const managedMove = await inTerminal(launcher, [
      ["Choose 1 or 2", "1\n"],
      ["Move installation data?", "y\n"],
      ["Recovery kit output path", "\n"],
    ], terminal);

    expect(managedMove.code, managedMove.output).toBe(0);
    current = servicesConfiguration(oldState, parseConfigurationValues(await readFile(file, "utf8")));
    movedServiceState = current.serviceStateDirectory;
    expect(current.managedServices).toEqual(["postgres", "objects"]);
    expect(machines.map(({ starts }) => starts.length)).toEqual([3, 3]);
    expect(current.objectStorage?.endpoint).toStartWith("https://");

    const joined = servicesConfiguration(join(directory, "peer"), parseConfigurationValues(await readFile(peer, "utf8")));

    if (!joined.postgresUrl || !joined.objectStorage) throw new Error("Missing peer TLS settings.");

    expect(joined.managedServices).toEqual([]);
    expect(joined.postgresUrl.searchParams.get("sslmode")).toBe("verify-full");
    expect(joined.postgresUrl.searchParams.get("sslrootcert")).toBe(joined.serviceCaFile);
    expect(joined.objectStorage.caFile).toBe(joined.serviceCaFile);
    await checkS3Bucket(joined.objectStorage);
    const peerDb = createPostgresMaintenanceDatabase(joined.postgresUrl);
    const hostDb = createPostgresMaintenanceDatabase(current.postgresUrl!);

    try {
      expect(await peerDb.db.get("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()")).toEqual({ ssl: true });
      expect(await peerDb.db.get("SELECT host(peer) AS address FROM relocated_postgres_peers WHERE machine_id = $1", peerId))
        .toEqual({ address: machineAddress });
      await machines[1]!.stop();
      expect(await hostDb.db.get("SELECT 1 FROM machines WHERE id = $1", peerId)).toBeNull();
      const stoppedAt = new Date();

      await waitFor(async () => Boolean(await hostDb.db.get(`
        SELECT 1 FROM scheduled_tasks
        WHERE name = 'managed-postgres-access' AND last_finished_at >= $1
      `, stoppedAt)));
    } finally {
      await peerDb.close();
      await hostDb.close();
    }

    const originalCa = await readFile(joined.serviceCaFile, "utf8");
    const rotating = inTerminal([...launcher.slice(0, -1), "rotate-ca"], [], terminal);
    const rotationDb = createPostgresMaintenanceDatabase(current.postgresUrl!);

    try {
      await waitFor(async () => Boolean(await rotationDb.db.get(`
        SELECT 1 FROM service_ca_confirmations c JOIN service_ca_rotation r ON r.id = c.rotation_id
        WHERE c.machine_id = $1 AND c.phase = 'trust'
      `, grant.issuer)));
      expect(await rotationDb.db.get("SELECT phase FROM service_ca_rotation")).toEqual({ phase: "trust" });
      machines[1] = await startTransferMachine(peer, join(directory, "peer"));
    } finally {
      await rotationDb.close();
    }

    const rotation = await rotating;

    expect(rotation.code, rotation.output).toBe(0);
    expect(rotation.output).toContain(`${peerId}  stopped`);
    const renewedCa = await readFile(joined.serviceCaFile, "utf8");

    expect(renewedCa).not.toBe(originalCa);
    expect(await readFile(current.serviceCaFile, "utf8")).toBe(renewedCa);
    await checkPostgres(joined.postgresUrl);
    expect((await installationObjectStore(joined.objectStorage).open(key)).size).toBe(16);


    const returnMove = await inTerminal(launcher, [
      ["Choose 1 or 2", "2\n"],
      ["PostgreSQL URL", returnSettings.DOCUMENT_EXTRACTION_POSTGRES_URL! + "\n"],
      ["S3 endpoint", returnSettings.DOCUMENT_EXTRACTION_S3_ENDPOINT! + "\n"],
      ["S3 region", returnSettings.DOCUMENT_EXTRACTION_S3_REGION! + "\n"],
      ["S3 bucket", returnSettings.DOCUMENT_EXTRACTION_S3_BUCKET! + "\n"],
      ["S3 access key ID", returnSettings.DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID! + "\n"],
      ["S3 secret access key", returnSettings.DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY! + "\n"],
      ["Move installation data?", "y\n"],
      ["Recovery kit output path", "\n"],
    ], terminal);

    expect(returnMove.code, returnMove.output).toBe(0);
    expect(machines.map(({ starts }) => starts.length)).toEqual([4, 2]);
    const returned = servicesConfiguration(oldState, parseConfigurationValues(await readFile(file, "utf8")));

    expect(returned.managedServices).toEqual([]);
    expect(returned.objectStorage?.caFile).toBeUndefined();
    expect(await returnDb.db.get("SELECT 1 FROM service_ca_rotation")).toBeNull();
    expect((await installationObjectStore(returnServices.objectStorage).open(key)).size).toBe(16);

    for (const machine of machines) expect((await fetch(machine.origin + "/v1/ready")).ok).toBe(true);

    const finishMove = () => inTerminal([...launcher, "--finish"], [["Delete the previous data?", "y\n"]], terminal);

    if (!remote.objectStorage.endpoint) throw new Error("The retirement fixture needs an object endpoint.");
    const alias = new URL(remote.objectStorage.endpoint);

    alias.hostname = "localhost";
    await expect(finishInstallationMove(installation, {
      ...returned, objectStorage: { ...remote.objectStorage, endpoint: alias.href.replace(/\/$/, "") },
    }, prompt("remote"), new AbortController().signal)).rejects.toThrow("resolves to the current bucket");
    expect(await remoteDb.db.get("SELECT 1 FROM installation_runtime")).not.toBeNull();
    expect((await remoteStore.open(key)).size).toBe(16);

    await remoteDb.db.run("CREATE TABLE unrelated_after_move (value text); INSERT INTO unrelated_after_move VALUES ('keep me')");
    const unexpected = await finishMove();

    expect(unexpected.code).not.toBe(0);
    expect(unexpected.output).toContain('unexpected or changed relation "public.unrelated_after_move"');
    expect(await remoteDb.db.get("SELECT value FROM unrelated_after_move")).toEqual({ value: "keep me" });
    expect(await remoteDb.db.get("SELECT 1 AS present FROM installation_runtime")).toEqual({ present: 1 });
    expect((await remoteStore.open(key)).size).toBe(16);
    expect((await sourceStore.open(key)).size).toBe(16);
    await remoteDb.db.run("DROP TABLE unrelated_after_move");

    await remoteDb.db.run("UPDATE installation_runtime SET retired_at = NULL WHERE singleton");
    const wrongIdentity = await finishMove();

    expect(wrongIdentity.code).not.toBe(0);
    expect(wrongIdentity.output).toContain("no longer matches the finished move");
    expect((await remoteStore.open(key)).size).toBe(16);
    await remoteDb.db.run("UPDATE installation_runtime SET retired_at = clock_timestamp() WHERE singleton");

    // Resume a finish interrupted after truncating PostgreSQL and before deleting objects.
    const retired = await oldDb.db.get<{ id: string }>("SELECT maintenance_id AS id FROM installation_runtime WHERE singleton");
    const vault = installationMoveHistoryVault(Buffer.from(secrets.MODEL_CREDENTIAL_KEY, "hex"));

    if (!retired) throw new Error("Missing retired PostgreSQL identity in the move fixture.");
    const record = parseJson(vault.decrypt(retired.id, await readFile(installationMoveHistoryPath(file, retired.id), "utf8")));

    if (!isJsonObject(record) || !isString(record.installation)) throw new Error("Missing retirement record in the move fixture.");
    await eraseRetiredInstallationDatabase(oldDb.db, retired.id, {
      installation: record.installation, inventory: parseInstallationDatabaseInventory(record.inventory),
    });
    expect(await oldDb.db.get("SELECT relocation_id FROM installation_retired_database_receipt")).toEqual({ relocation_id: retired.id });
    expect((await sourceStore.open(key)).size).toBe(16);

    const finish = await finishMove();

    expect(finish.code, finish.output).toBe(0);
    expect(finish.output).toContain("this removes the whole data directory");
    expect(await remoteDb.db.get("SELECT 1 FROM installation_runtime")).toBeNull();
    expect(await remoteStore.open(key).catch(() => null)).toBeNull();
  } finally {
    await Promise.allSettled([...machines, ...environmentMachines].map((machine) => machine.stop()));
    await Promise.allSettled([oldDb.close(), remoteDb.close(), returnDb.close()]);

    if (movedServiceState) await stopManagedServices(movedServiceState);
    await stopManagedServices(oldState);
    await stopManagedServices(remoteState);
    await stopManagedServices(returnState);
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);
