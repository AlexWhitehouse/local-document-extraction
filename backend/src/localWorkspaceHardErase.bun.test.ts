import { createLocalWorkspaceProductStore, createTestProductDirectory, testProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";
import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// @ts-expect-error The frontend's JavaScript sources are type-checked by its Vite build.
import { createWorkspaceRequestAdapter } from "../../frontend/src/features/workspaces/workspaceRequestAdapter.js";

import { createLocalAuth } from "./localAuth";
import { createLocalPostgresTelemetry } from "./localPostgresTelemetry";
import { installationPostgresMigrations } from "./localPostgresMigrations";
import { createLocalSourceObjectManifest } from "./localSourceObjectManifest";
import { createLocalSourceObjectMoves } from "./localSourceObjectMoves";
import { createLocalWorkspaceDeletion } from "./localWorkspaceDeletion";
import { erasePostgresWorkspaceData } from "./localWorkspacePostgresErasure";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { createLocalProductAnalytics } from "./localProductAnalytics";
import { createLocalSourceFileStore } from "./testing/localSourceFileStore";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import { createMcpOperationStore } from "./mcp/operations";
import { bindPostgresWorkspace, createApplicationPostgresPool, postgresDatabase, withWorkspaceTransaction } from "./postgresConnection";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

import { createFetchRequest } from "./testing/localAuthTestClient";

test("Workspace erasure through the adapter rejects a Template POST authorized on another runtime and leaves no rows", async () => {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-extraction-workspace-delete-"));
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
  const sourceFiles = createLocalSourceFileStore({ stateDirectory });

  const productAnalytics = createLocalProductAnalytics({
    now: () => new Date("2026-07-10T12:00:00.000Z"),
    stateDirectory,
    appendWorkspace: createLocalPostgresTelemetry(database.pool).appendAnalytics,
  });

  const workspaceDeletion = createLocalWorkspaceDeletion({
    sourceFileStore: sourceFiles,
    workspaceControl,
    eraseWorkspaceData: async (workspaceId) => {
      await productAnalytics.flush();
      await erasePostgresWorkspaceData(database.url, workspaceId);
    },
  });

  const application = createLocalApplication({
    auth,
    productAnalytics,
    sourceFileStore: sourceFiles,
    stateDirectory,
    workspaceControl,
    workspaceDeletion,
  });

  await application(
    new Request("http://127.0.0.1:8787/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Ada Lovelace", email: "ada@example.com", password: "Strong1!" }),
    }),
  );
  await application(new Request(verificationLinks[0]!, { redirect: "manual" }));

  const signIn = await application(
    new Request("http://127.0.0.1:8787/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ada@example.com", password: "Strong1!" }),
    }),
  );

  const cookie = signIn.headers.get("set-cookie")?.split(";", 1)[0]!;
  const session = await auth.getSession(new Request("http://127.0.0.1:8787", { headers: { cookie } }));
  const doomedWorkspace = (await workspaceControl.listAcceptedWorkspaces({ userId: session!.id }))[0]!;
  const adapter = createWorkspaceRequestAdapter({ request: createFetchRequest(application, cookie) });

  await expect(adapter.deleteWorkspace(doomedWorkspace.id)).rejects.toMatchObject({
    code: "last_workspace",
    status: 409,
  });

  const remaining = await workspaceControl.createWorkspace({ userId: session!.id, name: "Remaining Workspace" });
  const apiKey = (await workspaceControl.rotateApiKey({ workspaceId: doomedWorkspace.id, userId: session!.id })).api_key;

  const invitation = await workspaceControl.createInvitation({
    workspaceId: doomedWorkspace.id,
    inviterUserId: session!.id,
    email: "grace@example.com",
  });

  await workspaceControl.recordInvitationEmailAttempt({
    id: "retained_attempt", workspace_id: doomedWorkspace.id, invitation_id: invitation.id,
    actor_user_id: session!.id, trigger: "create", outcome: "captured", attempted_at: new Date().toISOString(),
  });
  const productStore = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: doomedWorkspace.id });
  await productStore.createTemplate({
    templateId: "tpl_invoice",
    name: "Invoice",
    description: "Extract invoice details.",
    fields: [{ id: "invoice_number", name: "Invoice number", description: "Invoice number.", data_type: "string" }],
    createdAt: "2026-07-10T12:00:00.000Z",
  });
  productStore.close();

  const sourceFileKey = await sourceFiles.write({
    workspaceId: doomedWorkspace.id,
    jobId: "job_invoice",
    mimeType: "image/png",
    bytes: new Uint8Array([137, 80, 78, 71]),
  });

  productAnalytics.record({
    type: "template_created",
    workspaceId: doomedWorkspace.id,
    templateId: "tpl_invoice",
    templateVersion: 1,
    status: "active",
    fieldCount: 1,
  });
  await productAnalytics.flush();
  const userId = session!.id;
  const workspaceId = doomedWorkspace.id;
  await database.admin.run(`INSERT INTO mcp_grants
    (id, user_id, client_id, client_name, workspace_id, scopes_json, query_hash, created_at, expires_at)
    VALUES ('grant', $1, 'client', 'Client', $2, '[]', 'hash', '', '')`, userId, workspaceId);
  await database.admin.run(`INSERT INTO mcp_uploads (id, grant_id, workspace_id, scope, status, expires_at)
    VALUES ('upload', 'grant', $1, 'documents:submit', 'pending', '')`, workspaceId);
  await database.admin.run(`INSERT INTO mcp_security_activity
    (id, user_id, client_id, grant_id, workspace_id, action, request_id, outcome, created_at)
    VALUES ('activity', $1, 'client', 'grant', $2, 'document.submit', 'request', 'completed', '')`, userId, workspaceId);
  await database.admin.run(`INSERT INTO mcp_operations
    (id, grant_id, workspace_id, action, idempotency_key, input_hash, input_json, status, approval, created_at, expires_at)
    VALUES ('operation', 'grant', $1, 'document.submit', 'key', 'hash', '{}', 'completed', 0, '', '')`, workspaceId);
  await database.admin.run(`INSERT INTO source_storage_revisions (workspace_id, revision) VALUES ($1, 1), ($2, 2)`,
    workspaceId, remaining.workspace_id);
  await database.admin.run(`INSERT INTO "oauthClient" (id, "clientId", "redirectUris") VALUES ('client', 'client', '[]')`);
  await database.admin.run(`INSERT INTO "oauthConsent" (id, "clientId", "userId", "referenceId", scopes, "createdAt", "updatedAt")
    VALUES ('consent', 'client', $1, 'grant', '[]', now(), now())`, userId);

  await workspaceControl.completeStarterTemplateBootstrap({ workspaceId });
  const authorized = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const writerPool = createApplicationPostgresPool(database.url, database.secret, 2);
  const writerRegistry = createLocalWorkspaceProductStoreRegistry({ postgres: writerPool });
  let authorizations = 0;

  const writer = createLocalApplication({
    auth, sourceFileStore: sourceFiles, stateDirectory, productStoreRegistry: writerRegistry,
    workspaceControl: {
      ...createLocalWorkspaceControl(postgresDatabase(writerPool)),
      async authorizeApiKey(input) {
        const workspace = await workspaceControl.authorizeApiKey(input);

        // Discovery and the access wrapper authorize first. The third check is the POST's own check before mutation.
        if (++authorizations === 3) {
          authorized.resolve();
          await resume.promise;
        }

        return workspace;
      },
    },
  });

  const lateTemplate = Promise.resolve(writer(new Request("http://127.0.0.1:8787/v1/templates", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Late template", fields: [{ id: "number", name: "Number", description: "Extract the number", data_type: "string" }] }),
  })));

  try {
    await Promise.race([authorized.promise, lateTemplate.then(() => { throw new Error("Template POST completed before the final authorization check"); })]);
    await expect(adapter.deleteWorkspace(doomedWorkspace.id)).resolves.toEqual({ ok: true, workspace_id: workspaceId });
    resume.resolve();
    const response = await lateTemplate;
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });

    const writerDatabase = postgresDatabase(writerPool);
    const operations = createMcpOperationStore(writerDatabase.forWorkspace(workspaceId));
    const actor = { kind: "delegated", workspaceId, userId, clientId: "client", grantId: "grant", scopes: [] } as const;
    await expect(operations.prepare(actor, "document.submit", "late-operation", {}, false)).rejects.toMatchObject({ code: "not_found" });
    const moves = createLocalSourceObjectMoves({ database: writerDatabase, manifest: createLocalSourceObjectManifest(writerDatabase) });
    await expect(moves.start({ workspaceId, targetId: "installation", userId, total: 1 })).rejects.toMatchObject({ code: "not_found" });
  } finally {
    resume.resolve();
    await lateTemplate.catch(() => {});
    await writerRegistry.closeAll();
    await writerPool.end();
  }

  expect(await workspaceControl.invitationEmailAttempts(invitation.id, workspaceId, 0)).toEqual([]);
  expect(await database.admin.get("SELECT attempts FROM actor_invitation_email_quota WHERE actor_user_id = $1", userId)).toEqual({ attempts: 1 });
  expect(await database.admin.get(`SELECT id FROM "oauthConsent" WHERE "referenceId" = 'grant'`)).toBeNull();
  expect(await database.admin.get("SELECT revision FROM source_storage_revisions WHERE workspace_id = $1", remaining.workspace_id)).toEqual({ revision: 2 });
  expect(await workspaceControl.authorizeApiKey({ apiKey })).toBeNull();
  expect(await workspaceControl.listPendingInvitations({ email: "grace@example.com" })).toEqual([]);
  expect(await workspaceControl.listWorkspaceDeletionIntents()).toEqual([]);
  expect(await sourceFiles.read(sourceFileKey)).toBeNull();
  await expectPathMissing(join(stateDirectory, "source-files", "workspaces", workspaceId));

  const tables = await database.admin.all<{ name: string }>(`
    SELECT quote_ident(c.relname) AS name
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
      AND a.attname = 'workspace_id' AND NOT a.attisdropped ORDER BY name
  `);

  expect(tables.length).toBeGreaterThan(0);

  for (const { name } of tables) {
    const remaining = await database.admin.get(`SELECT 1 FROM ${name} WHERE workspace_id = $1 LIMIT 1`, workspaceId);
    expect(remaining, name).toBeNull();
  }

});

test("every Workspace-scoped table in the migrated PostgreSQL schema declares an erasure policy", async () => {
  await using database = await createTestControlDatabase();

  const tables = await database.admin.all<{ table: string; workspace_column: "id" | "workspace_id" }>(`
    SELECT c.relname AS table, a.attname AS workspace_column
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND NOT a.attisdropped
      AND (a.attname = 'workspace_id' OR (c.relname = 'workspaces' AND a.attname = 'id'))
    ORDER BY c.relname
  `);

  const declared = installationPostgresMigrations({}).flatMap(({ workspaceTables }) =>
    workspaceTables?.map(({ table, workspaceColumn }) => ({ table, workspace_column: workspaceColumn ?? "workspace_id" })) ?? [],
  );

  expect(declared.sort((a, b) => a.table.localeCompare(b.table))).toEqual(tables);
});

test("Workspace reads skip the write lock and cleanup can run with an active deletion intent", async () => {
  await using database = await createTestControlDatabase();
  const workspaceId = "ending";
  await database.seedWorkspaces(workspaceId);
  const workspace = bindPostgresWorkspace(database.pool, workspaceId);

  await database.admin.transaction(async (tx) => {
    await tx.get("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE", workspaceId);
    const readOnly = await workspace.read((client) => postgresDatabase(client).get("SHOW transaction_read_only"));
    expect(readOnly).toEqual({ transaction_read_only: "on" });
  });

  const control = createLocalWorkspaceControl(database);
  await control.recordWorkspaceDeletionIntent({ workspaceId });
  await expect(withWorkspaceTransaction(database.pool, workspaceId, (client) => client.query("SELECT 1")))
    .rejects.toMatchObject({ code: "workspace_deleting" });
  await expect(workspace.cleanupTransaction((client) => postgresDatabase(client).run("DELETE FROM workspace_deletion_intents")))
    .resolves.toBe(1);
});

async function expectPathMissing(path: string): Promise<void> {
  await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
}
