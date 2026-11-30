import { expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalConfiguration, requireInstallationSecrets } from "./localConfiguration";
import { migratePostgresInstallation } from "./localPostgresMigrations";
import { protectInstallationObjectDelete } from "./postgresInstallationObjects";
import {
  bindPostgresWorkspace, createApplicationPostgresPool, createPostgresMaintenanceDatabase, resetPostgresApplicationPassword,
} from "./postgresConnection";
import { sourceObjectDestination } from "./s3SourceObjectStore";
import { createPostgresWorkspaceModelConfigurationStore } from "./workspaceModelConfigurationStore";
import { createWorkspaceCredentialVault, publicModelConfiguration } from "./workspaceModelConfiguration";
import { generateInstallationSecrets } from "../../scripts/installerConfiguration";
import { exportInstallationData, restoreInstallationData, withPreparedInstallationExport } from "../../scripts/installationExport";
import { installationObjectStore } from "../../scripts/installationObjects";
import { startManagedServices, managedServiceSettings } from "../../scripts/managedServices";
import { stopManagedServices } from "../../scripts/managedServiceProcesses";

const development = readLocalConfiguration();

const binaries = join(development.serviceStateDirectory, "services/bin");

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

const integration = test.skipIf(!development.postgresUrl || !development.objectStorage);

integration("online export retains its snapshot across deletion and restores product data to external services", async () => {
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
  const objectPrefix = source.objectStorage.prefix + namespace + "/";
  const sourceKey = "workspaces/ws_export/working/jobs/doc/attempt/source.pdf";
  const libraryKey = "workspaces/ws_export/working/jobs/library/attempt/source.pdf";

  const objects = new Map([
    [objectPrefix + sourceKey, new Blob([Buffer.alloc(16 * 1024 * 1024, 29)])],
    [objectPrefix + libraryKey, new Blob(["evaluation-source"])],
    [objectPrefix + "workspaces/ws_export/staging/probe/orphan", new Blob(["orphan"])],
  ]);

  const src = createPostgresMaintenanceDatabase(source.postgresUrl);
  const dst = createPostgresMaintenanceDatabase(target.postgresUrl);
  const sourceApp = createApplicationPostgresPool(source.postgresUrl, secrets.BETTER_AUTH_SECRET, 1);
  const targetApp = createApplicationPostgresPool(target.postgresUrl, secrets.BETTER_AUTH_SECRET, 1);
  const origin = "http://localhost:8787";

  const auth = (database: typeof sourceApp) => betterAuth({
    database, secret: secrets.BETTER_AUTH_SECRET, baseURL: origin, emailAndPassword: { enabled: true },
  });

  const vault = createWorkspaceCredentialVault({ key: source.modelCredentialKey });
  const path = join(directory, "installation.dxa");

  try {
    await startManagedServices(source, binaries);
    await startManagedServices(target, binaries);
    await migratePostgresInstallation(source.postgresUrl, secrets.BETTER_AUTH_SECRET, {});
    await migratePostgresInstallation(target.postgresUrl, secrets.BETTER_AUTH_SECRET, {});

    const signedUp = await auth(sourceApp).handler(new Request(origin + "/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Export operator", email: "export@example.test", password: "Fixture-password-123" }),
    }));

    const cookie = signedUp.headers.get("set-cookie")?.split(";")[0];
    const user = await src.db.get<{ id: string }>('SELECT id FROM "user" WHERE email = $1', "export@example.test");

    if (!cookie || !user) throw new Error("Could not create a session for the export fixture.");

    await src.db.run("INSERT INTO source_storage_installation (singleton, namespace, created_at, destination) VALUES (1, $1, $2, $3)",
      namespace, now, sourceObjectDestination(source.objectStorage));
    await src.db.run("INSERT INTO workspaces (id, name, created_at, created_by_user_id) VALUES ($1, 'Export Workspace', $2, $3)", workspace, now, user.id);
    await src.db.run("INSERT INTO workspace_memberships VALUES ($1, $2, 'owner', $3)", workspace, user.id, now);
    await src.db.run("INSERT INTO templates (workspace_id, id, name, current_version, created_at, updated_at) VALUES ($1, 'tpl', 'Invoice', 1, $2, $2)", workspace, now);
    await src.db.run("INSERT INTO source_files (workspace_id, key, job_id, mime_type, created_at) VALUES ($1, $2, 'doc', 'application/pdf', $3)", workspace, sourceKey, now);
    await src.db.run(`INSERT INTO jobs (workspace_id, id, template_id, template_version, status, source_file_key,
      source_mime_type, created_at, updated_at) VALUES ($1, 'doc', 'tpl', 1, 'completed', $2, 'application/pdf', $3, $3)`, workspace, sourceKey, now);
    await src.db.run(`INSERT INTO job_results (workspace_id, job_id, field_id, status, answer_json, created_at, updated_at)
      VALUES ($1, 'doc', 'total', 'answered', '42', $2, $2)`, workspace, now);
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

    const exportRun = exportInstallationData(source, binaries, path, "archive fixture");

    const deleted = (async () => {
      await waitFor(async () => (await readdir(directory)).some((entry) => entry.endsWith(".partial")));
      await src.db.run("DELETE FROM jobs WHERE workspace_id = $1 AND id = 'doc'", workspace);
      await src.db.run("DELETE FROM source_files WHERE workspace_id = $1 AND key = $2", workspace, sourceKey);
      await protectInstallationObjectDelete(src.db, objectPrefix + sourceKey, () => sourceStore.delete(objectPrefix + sourceKey));
    })();

    await Promise.all([deleted, exportRun]);

    expect(await src.db.get("SELECT 1 FROM scheduled_tasks WHERE export_hold_until IS NOT NULL")).toBeNull();
    expect(await src.db.get("SELECT 1 FROM installation_object_deletions WHERE object_key = $1", objectPrefix + sourceKey)).not.toBeNull();
    expect(await src.db.get("SELECT 1 FROM jobs WHERE id = 'doc'")).toBeNull();

    const remoteTarget = servicesConfiguration(targetState, { ...targetSettings, ...secrets, DOCUMENT_EXTRACTION_MANAGED_SERVICES: "" });

    await withPreparedInstallationExport(path, "archive fixture", async (archive) => {
      expect(archive.objects.map(({ key }) => key).sort()).toEqual([objectPrefix + libraryKey, objectPrefix + sourceKey].sort());
      await restoreInstallationData(archive, remoteTarget, binaries, dst.db);
    });
    expect(await dst.db.get("SELECT name FROM workspaces WHERE id = $1", workspace)).toEqual({ name: "Export Workspace" });
    expect(await dst.db.get("SELECT name FROM templates WHERE id = 'tpl'")).toEqual({ name: "Invoice" });
    expect(await dst.db.get("SELECT status FROM jobs WHERE id = 'doc'")).toEqual({ status: "completed" });
    expect(await dst.db.get("SELECT answer_json FROM job_results WHERE job_id = 'doc'")).toEqual({ answer_json: "42" });
    expect(await dst.db.get("SELECT name FROM evaluation_documents WHERE id = 'eval'")).toEqual({ name: "Evaluation" });
    expect((await auth(targetApp).api.getSession({ headers: new Headers({ cookie }) }))?.user.email).toBe("export@example.test");
    const stored = await createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(targetApp, workspace)).get();

    expect(stored && vault.decrypt(workspace, stored.credential_ciphertext)).toBe(credential);
    await targetApp.end();
    const replacement = generateInstallationSecrets({});

    await resetPostgresApplicationPassword(target.postgresUrl, replacement.BETTER_AUTH_SECRET);
    const recovered = createApplicationPostgresPool(target.postgresUrl, replacement.BETTER_AUTH_SECRET, 1);

    try {
      const record = await createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(recovered, workspace)).get();
      const unreadable = createWorkspaceCredentialVault({ key: Buffer.from(replacement.MODEL_CREDENTIAL_KEY, "hex") });

      expect(publicModelConfiguration(record, workspace, true, unreadable)).toMatchObject({ credential_status: "unavailable" });
      expect(await dst.db.get('SELECT 1 FROM "session"')).toBeNull();
      expect(await dst.db.get("SELECT credential_reentry_required FROM workspace_model_configuration")).toEqual({ credential_reentry_required: true });
    } finally {
      await recovered.end();
    }
  } finally {
    await Promise.allSettled([sourceApp.end(), targetApp.end(), src.close(), dst.close()]);
    await stopManagedServices(sourceState);
    await stopManagedServices(targetState);
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

integration("failed and cancelled online exports clear their object cleanup hold", async () => {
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
    await expect(exportInstallationData(configuration, binaries, join(directory, "failed.dxa"), "fixture")).rejects.toThrow("namespace");
    expect(await connection.db.get("SELECT 1 FROM scheduled_tasks WHERE export_hold_until IS NOT NULL")).toBeNull();
    await connection.db.run("INSERT INTO source_storage_installation (singleton, namespace, created_at) VALUES (1, 'cancel_fixture', $1)",
      new Date().toISOString());
    const pending = exportInstallationData(configuration, binaries, join(directory, "cancelled.dxa"), "fixture", controller.signal);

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
