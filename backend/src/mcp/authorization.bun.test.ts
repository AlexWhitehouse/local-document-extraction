import { createInstallationSourceFiles } from "../installationSourceFiles";
import { testObjectStorage } from "../testing/installationObjectStorage";
import { createLocalWorkspaceProductStoreRegistry } from "../localWorkspaceProductStoreRegistry";
import { createTestControlDatabase } from "../testing/controlDatabaseFixture";
import { createWorkspaceInvitationEmails } from "../workspaceInvitationEmails";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { parseJson, type JsonObject } from "../../../shared/json";
import type { LocalMailMessage } from "../localMailSink";
import { createPostgresMachineRegistry } from "../postgresMachineRegistry";
import { createMcpOperationStore } from "./operations";
import { createMcpUploadStore } from "./uploads";
import { actorFor, createMcpGrantStore } from "./grants";
import { actorCanReadCosts } from "../localActor";
import { bindPostgresWorkspace, postgresDatabase } from "../postgresConnection";
import { lockWorkspaceTemplateWrites, STARTER_INVOICE_FIELDS } from "../workspaceTemplates";
import { createLocalAuth } from "../localAuth";
import { createLocalApplication } from "../localApplication";
import { createLocalWorkspaceControl } from "../localWorkspaceControl";
import { ensureLocalStateDirectories } from "../localRuntime";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture({ maxConnections, beforeWorkspaceRead }: {
  maxConnections?: number;
  beforeWorkspaceRead?: () => Promise<void>;
} = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "mcp-auth-test-"));
  await ensureLocalStateDirectories(stateDirectory);
  const database = await createTestControlDatabase({}, maxConnections);
  let fetchApplication: (request: Request) => Promise<Response> | Response = () => new Response(null, { status: 503 });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => fetchApplication(request) });
  const origin = server.url.origin;
  const callback = "https://client.example/callback";

  const messages: LocalMailMessage[] = [];

  const auth = await createLocalAuth({ pool: database.pool, baseURL: origin,
    secret: randomBytes(32).toString("hex"), mailSink: { capture: async (message) => { messages.push(message); } },
    mcp: { enabled: true, sensitiveActions: true },
  });

  const control = createLocalWorkspaceControl(database, { baseURL: origin });
  const invitationEmails = createWorkspaceInvitationEmails({ database, control, provider: "local", from: { email: "no-reply@example.com", name: "Document Extraction" }, mailSink: { capture: async (message) => { messages.push(message); } } });
  const registry = createLocalWorkspaceProductStoreRegistry({ postgres: database.pool });
  cleanups.push(async () => registry.closeAll());
  const sourceFileStore = createInstallationSourceFiles({ configuration: testObjectStorage(), namespace: crypto.randomUUID(), stateDirectory });

  const workspaceControl = beforeWorkspaceRead ? {
    ...control,
    async getAcceptedWorkspaceContext(input: Parameters<typeof control.getAcceptedWorkspaceContext>[0]) {
      await beforeWorkspaceRead();

      return control.getAcceptedWorkspaceContext(input);
    },
  } : control;

  const machineId = crypto.randomUUID();
  const leases = { machineId, leaseMs: 120_000, renewalMs: 30_000 };
  await createPostgresMachineRegistry(database.admin).register({ id: machineId, address: origin, release: "test" });
  const application = createLocalApplication({ mcpOperationLeases: leases, sourceFileStore, auth, workspaceControl, stateDirectory, invitationEmails, productStoreRegistry: registry });
  fetchApplication = application;
  cleanups.push(async () => { await server.stop(true); await database.close(); await rm(stateDirectory, { recursive: true, force: true }); });

  async function request(path: string, body?: JsonObject, cookie?: string, method = body ? "POST" : "GET") {
    const headers = new Headers({ origin });

    const isTokenRequest = path === "/api/auth/oauth2/token";

    if (body) headers.set("content-type", isTokenRequest ? "application/x-www-form-urlencoded" : "application/json");

    if (cookie) headers.set("cookie", cookie);

    const options: RequestInit = { method, headers, redirect: "manual" };

    if (body) options.body = isTokenRequest ? new URLSearchParams(Object.entries(body).map(([name, value]) => [name, String(value)])) : JSON.stringify(body);

    return fetch(`${origin}${path}`, options);
  }

  const signup = await request("/api/auth/sign-up/email", { name: "Owner", email: "owner@example.com", password: "StrongPass1!" });
  expect(signup.status).toBe(200);
  const cookie = signup.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  const signedUp = z.object({ user: z.object({ id: z.string() }) }).parse(await signup.json());
  const workspace = (await control.listAcceptedWorkspaces({ userId: signedUp.user.id }))[0]!;

  const registered = await request("/api/auth/oauth2/register", { client_name: "Test client", client_uri: "https://declared.example", redirect_uris: [callback],
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });

  expect(registered.status).toBe(201);
  const client = z.object({ client_id: z.string() }).parse(await registered.json());

  async function authorize(scopes: string, acceptedScopes = scopes) {
    const verifier = randomBytes(32).toString("base64url");

    const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: callback, response_type: "code",
      scope: scopes, state: "test-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256", resource: `${origin}/mcp` });

    const authorize = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    expect(authorize.status).toBe(302);
    const consentLocation = new URL(authorize.headers.get("location")!, origin);
    expect(consentLocation.pathname).toBe("/mcp/connect");
    const oauthQuery = consentLocation.search.slice(1);
    const info = await request(`/v1/mcp/consent?oauth_query=${encodeURIComponent(oauthQuery)}`, undefined, cookie);
    expect(info.status, await info.clone().text()).toBe(200);
    const accepted = await request("/v1/mcp/consent", { oauth_query: oauthQuery, accept: true, workspace_id: workspace.id, scopes: acceptedScopes.split(" ") }, cookie);
    expect(accepted.status).toBe(200);
    const redirect = z.object({ redirect_uri: z.string() }).parse(await accepted.json());
    const code = new URL(redirect.redirect_uri).searchParams.get("code");
    expect(code).not.toBeNull();

    return { code, verifier, oauthQuery, info: await info.json() };
  }

  async function connect(scopes = "workspace:read documents:read offline_access", acceptedScopes = scopes) {
    const { code, verifier } = await authorize(scopes, acceptedScopes);

    const token = await request("/api/auth/oauth2/token", { grant_type: "authorization_code", client_id: client.client_id,
      code, code_verifier: verifier, redirect_uri: callback, resource: `${origin}/mcp` });

    expect(token.status).toBe(200);

    return z.object({ access_token: z.string(), refresh_token: z.string().optional(), expires_in: z.number(), scope: z.string() }).parse(await token.json());
  }

  async function mcp(token?: string, name = "workspace_context", args: JsonObject = {}) {
    const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream" });

    if (token) headers.set("authorization", `Bearer ${token}`);

    return fetch(`${origin}/mcp`, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  }

  return { sourceFileStore, auth, control, database, leases, messages, request, authorize, connect, mcp, cookie, origin, client, callback, workspace, stateDirectory, registry, userId: signedUp.user.id };
}

test("real OAuth PKCE flow grants one workspace, rotates refresh, and revokes issued tokens immediately", async () => {
  const app = await fixture();
  const token = await app.connect();
  const read = await app.mcp(token.access_token);
  expect(read.status).toBe(200);
  expect(await read.text()).toContain(app.workspace.id);

  const refreshed = await app.request("/api/auth/oauth2/token", { grant_type: "refresh_token", client_id: app.client.client_id,
    refresh_token: token.refresh_token, resource: `${app.origin}/mcp` });

  expect(refreshed.status).toBe(200);
  const next = z.object({ access_token: z.string(), refresh_token: z.string() }).parse(await refreshed.json());
  const grants = await app.auth.mcp!.grants.list(app.userId);
  expect(grants).toHaveLength(1);
  const grantId = grants[0]!.id;
  const revoke = () => app.request(`/v1/mcp/connections/${grantId}`, undefined, app.cookie, "DELETE");
  const revoked = await Promise.all([revoke(), revoke()]);
  expect(revoked.map(({ status }) => status)).toEqual([200, 200]);
  expect(await app.database.admin.get(`
    SELECT count(*)::integer AS count FROM mcp_security_activity WHERE grant_id = $1 AND action = 'connection.revoke'
  `, grantId)).toEqual({ count: 1 });
  expect((await app.mcp(token.access_token)).status).toBe(403);
  expect((await app.mcp(next.access_token)).status).toBe(403);

  const failedRefresh = await app.request("/api/auth/oauth2/token", { grant_type: "refresh_token", client_id: app.client.client_id,
    refresh_token: next.refresh_token, resource: `${app.origin}/mcp` });

  expect(failedRefresh.ok).toBe(false);
  expect((await app.request("/v1/workspaces", undefined, app.cookie)).status).toBe(200);
});

test("MCP discovery challenges have no workspace data and bearer tokens cannot become browser sessions", async () => {
  const app = await fixture();
  const probe = await app.mcp();
  expect(probe.status).toBe(401);
  expect(probe.headers.get("www-authenticate")).toContain("resource_metadata");
  const metadata = await app.request("/.well-known/oauth-protected-resource/mcp");
  expect(metadata.status).toBe(200);
  expect(metadata.headers.get("content-type")).toContain("application/json");
  expect(await metadata.text()).not.toContain(app.workspace.id);
  const token = await app.connect();
  const session = await app.auth.getSession(new Request(app.origin, { headers: { cookie: app.cookie, authorization: `Bearer ${token.access_token}` } }));
  expect(session).toBeNull();
  const [original] = await app.auth.mcp!.grants.list(app.userId);
  const other = await app.connect();
  await app.auth.mcp!.grants.revoke(original!.id, app.userId);
  expect((await app.mcp(other.access_token)).status).toBe(200);
});

const toolResponse = z.object({ result: z.object({ structuredContent: z.record(z.string(), z.json()).optional(), isError: z.boolean().optional() }) });

async function readToolResult(response: Response) {
  expect(response.status).toBe(200);
  const text = await response.text();

  const payload = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data: ")).at(-1)!.slice(6)
    : text;

  return toolResponse.parse(parseJson(payload)).result;
}

async function output(response: Response) {
  const result = await readToolResult(response);
  expect(result.isError, JSON.stringify(result)).not.toBe(true);

  return result.structuredContent!;
}

test("scopes are enforced on direct calls and a reduced grant cannot replay prior results", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read templates:write templates:read");
  const args = { operation_id: "create-template-once", template: { name: "Invoice", fields: [{ name: "number", data_type: "string", description: "Invoice number" }] } };
  const first = await output(await app.mcp(token.access_token, "create_template", args));
  const again = await output(await app.mcp(token.access_token, "create_template", args));
  expect(z.string().parse(again.template_id)).toBe(z.string().parse(first.template_id));
  const conflict = await app.mcp(token.access_token, "create_template", { ...args, template: { ...args.template, name: "Changed" } });
  expect(await conflict.text()).toContain("mcp_idempotency_conflict");
  const denied = await app.mcp(token.access_token, "list_documents");
  expect(denied.status).toBe(403);
  expect(denied.headers.get("www-authenticate")).toContain('scope="documents:read"');
  await app.database.admin.run("UPDATE mcp_grants SET scopes_json = $1 WHERE user_id = $2", '["workspace:read"]', app.userId);
  expect((await app.mcp(token.access_token, "create_template", args)).status).toBe(403);
  expect((await app.mcp(token.access_token, "workspace_context", { workspace_id: "forged" })).status).toBe(200);
  const forged = await app.mcp(token.access_token, "workspace_context", { workspace_id: "forged" });
  expect(await forged.text()).toContain("Unrecognized key");
});

test("logout ends session-bound grants while explicitly offline grants survive", async () => {
  const app = await fixture();
  const online = await app.connect("workspace:read");
  const offline = await app.connect();
  expect((await app.request("/api/auth/sign-out", {}, app.cookie)).status).toBe(200);
  expect((await app.mcp(online.access_token)).status).toBe(403);
  expect((await app.mcp(offline.access_token)).status).toBe(200);

  const refreshed = await app.request("/api/auth/oauth2/token", { grant_type: "refresh_token", client_id: app.client.client_id,
    refresh_token: offline.refresh_token!, resource: `${app.origin}/mcp` });

  expect(refreshed.status).toBe(200);
});

test("declining offline access issues only a five-minute token without widening consent", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read offline_access", "workspace:read");
  expect(token.refresh_token).toBeUndefined();
  expect(token.expires_in).toBeLessThanOrEqual(300);
  expect(token.expires_in).toBeGreaterThan(0);
  expect(token.scope).toBe("workspace:read");
  expect((await app.auth.mcp!.grants.list(app.userId))[0]!.scopes).toEqual(["workspace:read"]);
});

test("expired persisted browser sessions stop session-bound tokens and captured browser authority", async () => {
  const app = await fixture();
  const online = await app.connect("workspace:read");
  const offline = await app.connect();
  const session = await app.auth.getSession(new Request(app.origin, { headers: { cookie: app.cookie } }));
  expect(await session?.isActive?.()).toBe(true);
  expect((await app.mcp(online.access_token)).status).toBe(200);
  expect((await app.database.get<{ storage: string }>("SELECT pg_typeof(\"expiresAt\")::text AS storage FROM \"session\" LIMIT 1"))!.storage).toBe("timestamp with time zone");
  await app.database.run("UPDATE \"session\" SET \"expiresAt\" = $1 WHERE \"userId\" = $2", new Date(Date.now() - 1000).toISOString(), app.userId);
  expect(await session?.isActive?.()).toBe(false);
  expect((await app.mcp(online.access_token)).status).toBe(403);
  expect((await app.mcp(offline.access_token)).status).toBe(200);
});

test("timed bans block offline tokens, refresh and captured browser authority until the ban expires", async () => {
  const app = await fixture();
  const token = await app.connect();
  const session = await app.auth.getSession(new Request(app.origin, { headers: { cookie: app.cookie } }));
  expect(await session?.isActive?.()).toBe(true);
  await app.database.run("UPDATE \"user\" SET banned = true, \"banExpires\" = $1 WHERE id = $2", new Date(Date.now() + 60_000).toISOString(), app.userId);
  expect(await session?.isActive?.()).toBe(false);
  expect((await app.mcp(token.access_token)).status).toBe(403);

  const refresh = await app.request("/api/auth/oauth2/token", { grant_type: "refresh_token", client_id: app.client.client_id,
    refresh_token: token.refresh_token!, resource: `${app.origin}/mcp` });

  expect(refresh.ok).toBe(false);
  await app.database.run("UPDATE \"user\" SET \"banExpires\" = $1 WHERE id = $2", new Date(Date.now() - 1000).toISOString(), app.userId);
  expect(await session?.isActive?.()).toBe(true);
  expect((await app.mcp(token.access_token)).status).toBe(200);
});

test("consent exposes the signed callback separately from unverified client website metadata", async () => {
  const app = await fixture();
  const authorization = await app.authorize("workspace:read");
  expect(authorization.info).toMatchObject({ redirect_uri: app.callback, client: { uri: "https://declared.example" } });
  const tampered = new URLSearchParams(authorization.oauthQuery);
  tampered.set("redirect_uri", "https://forged.example/callback");
  const response = await app.request(`/v1/mcp/consent?oauth_query=${encodeURIComponent(tampered.toString())}`, undefined, app.cookie);
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("mcp_authorization_expired");
});

test("impersonated sessions cannot deny consent, approve or deny actions, or upload files", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read workspace:api-key documents:submit");

  const proposal = await output(await app.mcp(token.access_token, "request_action_approval", {
    operation_id: "impersonated-action", request: { action: "workspace.rotate_api_key" },
  }));

  const upload = await output(await app.mcp(token.access_token, "request_document_upload"));
  const authorization = await app.authorize("workspace:read");
  await app.database.run("UPDATE \"session\" SET \"impersonatedBy\" = $1 WHERE \"userId\" = $2", "admin-reviewer", app.userId);

  for (const decision of ["approve", "deny"]) {
    const response = await app.request(`/v1/mcp/approvals/${z.string().parse(proposal.request_id)}`, { decision }, app.cookie);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("mcp_impersonation_not_allowed");
  }

  const deniedConsent = await app.request("/v1/mcp/consent", { oauth_query: authorization.oauthQuery, accept: false }, app.cookie);
  expect(deniedConsent.status).toBe(403);
  const uploadResponse = await app.request(`/v1/mcp/uploads/${z.string().parse(upload.source_ref)}`, {}, app.cookie);
  expect(uploadResponse.status).toBe(403);
  expect(await uploadResponse.text()).toContain("mcp_impersonation_not_allowed");
});

test("live bans, membership loss and the off switch reject already-issued tokens", async () => {
  const app = await fixture();
  const token = await app.connect();
  await app.database.run("UPDATE \"user\" SET banned = true WHERE id = $1", app.userId);
  expect((await app.mcp(token.access_token)).status).toBe(403);
  await app.database.run("UPDATE \"user\" SET banned = false WHERE id = $1", app.userId);
  expect((await app.mcp(token.access_token)).status).toBe(200);
  await app.database.admin.run("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  expect((await app.mcp(token.access_token)).status).toBe(403);
  app.auth.mcp!.configuration.enabled = false;
  expect((await app.mcp(token.access_token)).status).toBe(404);
  expect((await app.request("/api/auth/oauth2/register", { redirect_uris: [app.callback] })).status).toBe(404);
  const connections = await app.request("/v1/mcp/connections", undefined, app.cookie);
  expect(connections.status).toBe(200);
  expect(z.object({ enabled: z.boolean() }).parse(await connections.json()).enabled).toBe(false);
  const grant = (await app.auth.mcp!.grants.list(app.userId))[0]!;
  expect((await app.request(`/v1/mcp/connections/${grant.id}`, undefined, app.cookie, "DELETE")).status).toBe(200);
});

test("exact-action approval executes once, rejects stale inputs, and never persists a rotated key", async () => {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pauseNextRead = false;

  const app = await fixture({
    beforeWorkspaceRead: async () => {
      if (!pauseNextRead) return;
      pauseNextRead = false;
      paused.resolve();
      await resume.promise;
    },
  });

  const token = await app.connect("workspace:read workspace:api-key workspace:settings");
  const args = { operation_id: "rotate-api-key-once", request: { action: "workspace.rotate_api_key" } };
  const proposal = await output(await app.mcp(token.access_token, "request_action_approval", args));
  const approvalId = z.string().parse(proposal.request_id);
  const path = `/v1/mcp/approvals/${approvalId}`;
  const approve = () => app.request(path, { decision: "approve" }, app.cookie);
  // The retry has read a pending operation, but the other request commits before its snapshot.
  pauseNextRead = true;
  const retrying = approve();
  let secret: string;

  try {
    await Promise.race([paused.promise, retrying.then(() => { throw new Error("Approval finished before reaching the Workspace read"); })]);
    const approved = await approve();
    expect(approved.status, await approved.clone().text()).toBe(200);
    const result = z.object({ status: z.literal("completed"), result: z.object({ api_key: z.string() }) }).parse(await approved.json());
    secret = result.result.api_key;
  } finally {
    resume.resolve();
    await retrying;
  }

  const replay = await retrying;
  expect(replay.status, await replay.clone().text()).toBe(200);
  const replayed = z.object({ status: z.literal("completed"), result: z.json() }).parse(await replay.json());
  expect(replayed.result).toEqual({ workspace_id: app.workspace.id, rotated: true });
  const status = await app.mcp(token.access_token, "get_operation", { request_id: approvalId });
  const statusText = await status.text();
  expect(statusText).toContain("completed");
  expect(statusText).not.toContain(secret);
  expect(await (await app.request(path, undefined, app.cookie)).text()).not.toContain(secret);
  const retry = await output(await app.mcp(token.access_token, "request_action_approval", args));
  expect(retry.request_id).toBe(approvalId);
  expect(retry.status).toBe("completed");
  const changed = await app.mcp(token.access_token, "request_action_approval", { operation_id: "rename-exact-input", request: { action: "workspace.rename", name: "Approved name" } });
  const staleId = z.string().parse((await output(changed)).request_id);
  await app.control.renameWorkspace({ workspaceId: app.workspace.id, userId: app.userId, name: "Someone else's edit" });
  expect((await app.request(`/v1/mcp/approvals/${staleId}`, { decision: "approve" }, app.cookie)).status).toBe(409);
  const audit = JSON.stringify(await app.database.admin.all("SELECT * FROM mcp_security_activity"));
  expect(audit).not.toContain(secret);
  expect(audit).not.toContain(token.access_token);
});

test.each(["template", "tag"] as const)("destructive approval rechecks the %s after a concurrent edit commits", async (target) => {
  const app = await fixture();
  const token = await app.connect("workspace:read templates:delete");
  const workspaceId = app.workspace.id;
  const lease = app.registry.acquire({ workspaceId })!;
  const { store } = lease;
  const templateId = "approval-target";

  try {
    await store.createTemplate({ templateId, name: "Original", description: null, fields: STARTER_INVOICE_FIELDS, tags: ["original"], createdAt: "2026-01-01" });
    const tag = (await store.listTemplateTags()).find(({ name }) => name === "original")!;

    const request = target === "template"
      ? { action: "template.delete", template_id: templateId, expected_version: 1 }
      : { action: "tag.delete", tag_id: tag.id, expected_name: tag.name };

    const proposal = await output(await app.mcp(token.access_token, "request_action_approval", { operation_id: "delete-edited-target", request }));
    const approvalId = z.string().parse(proposal.request_id);
    const approval = Promise.withResolvers<Response>();

    await bindPostgresWorkspace(app.database.pool, workspaceId).transaction(async (client) => {
      const db = postgresDatabase(client);
      await lockWorkspaceTemplateWrites(db);
      approval.resolve(app.request(`/v1/mcp/approvals/${approvalId}`, { decision: "approve" }, app.cookie));
      const deadline = performance.now() + 2_000;

      while (true) {
        if (await db.get("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))")) break;

        if (performance.now() >= deadline) throw new Error("Approval did not wait for the Template write lock");
        await Bun.sleep(5);
      }

      if (target === "template") await db.run("UPDATE templates SET name = 'Edited', updated_at = '2026-01-02' WHERE id = $1", templateId);
      else await db.run("UPDATE template_tags SET name = 'renamed' WHERE id = $1", tag.id);
    });

    const response = await approval.promise;
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.text()).toContain("mcp_approval_stale");
    expect(await store.getMcpOperationReceipt(approvalId)).toBeNull();
    expect(await store.getTemplate(templateId)).toMatchObject({ name: target === "template" ? "Edited" : "Original", current_version: 1 });
    expect(await store.listTemplateTags()).toContainEqual(expect.objectContaining({ id: tag.id, name: target === "tag" ? "renamed" : "original" }));
  } finally {
    lease.release();
  }
});

test("Document deletion approval commits the receipt and erases the Document with a one-client pool", async () => {
  const app = await fixture({ maxConnections: 1 });
  const token = await app.connect("workspace:read documents:delete");
  const jobId = "job_approved_deletion";
  const { workspace: { id: workspaceId } } = app;
  const files = app.sourceFileStore;
  const sourceFileKey = await files.write({ workspaceId, jobId, mimeType: "image/png", bytes: new Uint8Array([137, 80, 78, 71]) });
  const lease = app.registry.acquire({ workspaceId })!;
  const { store } = lease;

  try {
    await store.createQueuedExtractionJob({ jobId, templateId: null, templateVersion: null,
      sourceFileKey, sourceMimeType: "image/png", sourceName: "approved.png",
      sourceFilePageCount: 1, submittedAt: new Date().toISOString() });

    const proposal = await output(await app.mcp(token.access_token, "request_action_approval", {
      operation_id: "delete-document-once", request: { action: "document.delete", document_id: jobId },
    }));

    const approvalId = z.string().parse(proposal.request_id);
    const path = `/v1/mcp/approvals/${approvalId}`;
    const receipt = { deleted: true, job_id: jobId };
    expect(await store.getExtractionJob(jobId)).not.toBeNull();
    expect(await store.getMcpOperationReceipt(approvalId)).toBeNull();

    const approval = await app.request(path, { decision: "approve" }, app.cookie);
    expect(approval.status, await approval.clone().text()).toBe(200);
    expect(await approval.json()).toMatchObject({ status: "completed", result: receipt });
    expect(await store.getExtractionJob(jobId)).toBeNull();
    expect(await store.getMcpOperationReceipt(approvalId)).toEqual(receipt);
    await expect(files.read(sourceFileKey, workspaceId)).resolves.toBeNull();
  } finally {
    lease.release();
  }
}, 10_000);

test("member approval preflight returns control errors and preserves successful approval retries", async () => {
  const app = await fixture();
  const { access_token } = await app.connect("workspace:read workspace:members workspace:ownership");
  const workspaceId = app.workspace.id;
  const actorUserId = app.userId;

  async function addMember(name: string, role: "admin" | "member") {
    const email = `${role}@example.com`;
    const signup = await app.request("/api/auth/sign-up/email", { name, email, password: "StrongPass1!" });
    expect(signup.status).toBe(200);
    const { user } = z.object({ user: z.object({ id: z.string() }) }).parse(await signup.json());
    const invitation = await app.control.createInvitation({ workspaceId, inviterUserId: actorUserId, email, role });
    await app.control.acceptInvitation({ invitationId: invitation.id, userId: user.id, userEmail: email });

    return user.id;
  }

  const newOwner = await addMember("New owner", "admin");
  const member = await addMember("Ordinary member", "member");

  const requestApproval = (operationId: string, targetUserId: string, action: string) => app.mcp(access_token, "request_action_approval", {
    operation_id: operationId,
    request: action === "make_owner"
      ? { action: "workspace.transfer_ownership", user_id: targetUserId }
      : { action: "workspace.member", user_id: targetUserId, change: action },
  });

  async function expectRefusal(operationId: string, targetUserId: string, action: string, code: string, message: string) {
    const result = await readToolResult(await requestApproval(operationId, targetUserId, action));
    expect(result).toMatchObject({ isError: true, structuredContent: { error: { code, message } } });
    expect(await app.database.admin.get("SELECT 1 FROM mcp_operations WHERE idempotency_key = $1", operationId)).toBeNull();
  }

  const forbidden = "Workspace member action is not permitted";
  await expectRefusal("remove-myself", actorUserId, "remove_user", "forbidden", forbidden);
  await expectRefusal("promote-missing", "missing", "make_admin", "not_found", "Workspace member not found");

  const transfer = await output(await requestApproval("transfer-to-admin", newOwner, "make_owner"));
  const transferred = await app.request(`/v1/mcp/approvals/${transfer.request_id}`, { decision: "approve" }, app.cookie);
  expect(transferred.status).toBe(200);
  expect(await transferred.json()).toMatchObject({ status: "completed", result: { role: "owner" } });

  const ownerAction = async (targetUserId: string, action: string) => await app.control.applyWorkspaceMemberAction({ workspaceId, actorUserId: newOwner, targetUserId, action });
  await ownerAction(member, "make_admin");
  await expectRefusal("remove-peer-admin", member, "remove_user", "forbidden", forbidden);
  await ownerAction(member, "make_member");
  await expectRefusal("promote-as-admin", member, "make_admin", "forbidden", forbidden);
  await expectRefusal("transfer-as-admin", member, "make_owner", "forbidden", forbidden);

  const stale = await output(await requestApproval("remove-stale-member", member, "remove_user"));
  await ownerAction(member, "make_admin");
  expect((await app.request(`/v1/mcp/approvals/${stale.request_id}`, { decision: "approve" }, app.cookie)).status).toBe(409);
  await ownerAction(member, "make_member");

  const proposal = await output(await requestApproval("remove-member", member, "remove_user"));
  const removed = await app.request(`/v1/mcp/approvals/${proposal.request_id}`, { decision: "approve" }, app.cookie);
  expect(removed.status).toBe(200);
  expect(await removed.json()).toMatchObject({ status: "completed", result: { role: null } });
  expect(await output(await requestApproval("remove-member", member, "remove_user"))).toMatchObject({ status: "completed", request_id: proposal.request_id });

  await ownerAction(actorUserId, "make_member");
  await expectRefusal("remove-as-member", newOwner, "remove_user", "forbidden", forbidden);
  expect(await output(await app.mcp(access_token, "list_members"))).toMatchObject({ members: expect.arrayContaining([
    expect.objectContaining({ user_id: actorUserId, role: "member" }),
  ]) });
});

test("approval details and repeated decisions require current grant, scope and workspace authority", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read workspace:settings");

  const approval = await output(await app.mcp(token.access_token, "request_action_approval", {
    operation_id: "approval-read-authority", request: { action: "workspace.rename", name: "Confidential project" },
  }));

  const path = `/v1/mcp/approvals/${approval.request_id}`;
  expect((await app.request(path, undefined, app.cookie)).status).toBe(200);
  expect((await app.request(path, { decision: "approve" }, app.cookie)).status).toBe(200);
  const grant = (await app.auth.mcp!.grants.list(app.userId))[0]!;

  async function assertDenied() {
    for (const body of [undefined, { decision: "approve" }]) {
      const response = await app.request(path, body, app.cookie);

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("Confidential project");
    }
  }

  await app.database.admin.run("UPDATE workspace_memberships SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  await assertDenied();
  await app.database.admin.run("UPDATE workspace_memberships SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  await app.database.admin.run("UPDATE mcp_grants SET scopes_json = $1 WHERE id = $2", JSON.stringify(["workspace:read"]), grant.id);
  await assertDenied();
  await app.database.admin.run("UPDATE mcp_grants SET scopes_json = $1 WHERE id = $2", JSON.stringify(grant.scopes), grant.id);
  await app.auth.mcp!.grants.revoke(grant.id, app.userId);
  await assertDenied();
});

test("pending approval details are unavailable after workspace membership ends", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read workspace:settings");

  const approval = await output(await app.mcp(token.access_token, "request_action_approval", {
    operation_id: "approval-removed-member", request: { action: "workspace.rename", name: "Confidential project" },
  }));

  await app.database.admin.run("DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  const response = await app.request(`/v1/mcp/approvals/${approval.request_id}`, undefined, app.cookie);
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("Confidential project");
});

test("clients register HTTPS and loopback callbacks without an operator allowlist", async () => {
  const app = await fixture();

  for (const callback of ["https://new-client.example/oauth/callback", "http://localhost:54321/callback", "http://127.0.0.1:54321/callback", "http://[::1]:54321/callback"]) {
    const response = await fetch(`${app.origin}/api/auth/oauth2/register`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "New client", redirect_uris: [callback], token_endpoint_auth_method: "none",
        application_type: callback.startsWith("http:") ? "native" : "web", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    });

    expect(response.status, await response.clone().text()).toBe(201);
    expect(z.object({ redirect_uris: z.array(z.string()) }).parse(await response.json()).redirect_uris).toEqual([callback]);
  }

  const rateLimited = await app.request("/api/auth/oauth2/register", { redirect_uris: ["https://another-client.example/callback"] });
  expect(rateLimited.status).toBe(429);
});

test("registration rejects unsafe callback URLs and invalid callback lists", async () => {
  const app = await fixture();

  const callbacks = [
    "http://client.example/callback", "http://localhost.evil.example/callback", "https://client.example/callback#fragment",
    "https://client.example/callback#", "https://user:password@client.example/callback", "https://*.example/callback",
    "https://client.example/*", "javascript:alert(1)", "file:///callback", "/callback", "https:client.example/callback",
    " https://client.example/callback", "https://client.example/call\nback", "https://client.example/call\u0001back", "https://client.example/call\\back",
  ];

  const invalidLists = [...callbacks.map((callback) => [callback]), [], Array(9).fill("https://client.example/callback"),
    ["https://client.example/callback", "http://client.example/callback"]];

  for (const redirectUris of invalidLists) {
    const response = await app.request("/api/auth/oauth2/register", { redirect_uris: redirectUris });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_redirect_uri" });
  }

  expect((await app.database.get<{ count: number }>("SELECT COUNT(*)::integer AS count FROM \"oauthClient\""))!.count).toBe(1);
});

test("OAuth requires the client's exact registered callback and PKCE after open registration", async () => {
  const app = await fixture();
  const verifier = randomBytes(32).toString("base64url");

  for (const redirectUri of ["https://other-client.example/callback", `${app.callback}/`, `${app.callback}?extra=1`]) {
    const query = new URLSearchParams({ client_id: app.client.client_id, redirect_uri: redirectUri, response_type: "code",
      scope: "workspace:read", state: "test-state", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256", resource: `${app.origin}/mcp` });

    const response = await app.request(`/api/auth/oauth2/authorize?${query}`, undefined, app.cookie);

    expect(response.status).toBe(302);
    const errorLocation = new URL(response.headers.get("location")!);
    expect(errorLocation.origin).toBe(app.origin);
    expect(errorLocation.searchParams.get("error")).toBe("invalid_redirect");
  }

  for (const invalidField of ["redirect_uri", "code_verifier"]) {
    const authorization = await app.authorize("workspace:read");

    const response = await app.request("/api/auth/oauth2/token", {
      grant_type: "authorization_code", client_id: app.client.client_id, code: authorization.code,
      code_verifier: authorization.verifier, redirect_uri: app.callback, resource: `${app.origin}/mcp`,
      [invalidField]: invalidField === "redirect_uri" ? "https://other-client.example/callback" : verifier,
    });

    // RFC 7636 section 4.6: a failed PKCE check is invalid_grant, like a redirect mismatch.
    expect(response.status).toBe(400);
    const error = await response.json();
    expect(error).toMatchObject({ error: "invalid_grant" });
    expect(error).not.toHaveProperty("access_token");
  }

  const token = await app.connect();
  expect((await app.mcp(token.access_token)).status).toBe(200);
});

test("forged tokens, unknown OAuth resources and hostile origins are rejected", async () => {
  const app = await fixture();
  expect((await app.mcp("not-a-token")).status).toBe(401);
  const token = await app.connect();
  const parts = token.access_token.split(".");
  parts[1] = Buffer.from(JSON.stringify({ sub: app.userId, aud: "https://elsewhere/mcp", exp: 1 })).toString("base64url");
  expect((await app.mcp(parts.join("."))).status).toBe(401);
  const origin = await fetch(`${app.origin}/mcp`, { method: "POST", headers: { origin: "https://evil.example", authorization: `Bearer ${token.access_token}`, "content-type": "application/json" }, body: "{}" });
  expect(origin.status).toBe(403);
  const clientInfo = z.object({ connections: z.array(z.object({ client: z.object({ provenance: z.string() }) })) }).parse(await (await app.request("/v1/mcp/connections", undefined, app.cookie)).json());
  expect(clientInfo.connections[0]!.client.provenance).toBe("dynamic");
});

test("password recovery revokes offline grants and refresh replay cannot mint more tokens", async () => {
  const app = await fixture();
  const token = await app.connect();

  const refreshed = await app.request("/api/auth/oauth2/token", { grant_type: "refresh_token", client_id: app.client.client_id,
    refresh_token: token.refresh_token!, resource: `${app.origin}/mcp` });

  expect(refreshed.status).toBe(200);
  const rotated = z.object({ refresh_token: z.string() }).parse(await refreshed.json());

  const replay = await app.request("/api/auth/oauth2/token", { grant_type: "refresh_token", client_id: app.client.client_id,
    refresh_token: token.refresh_token!, resource: `${app.origin}/mcp` });

  expect(replay.ok).toBe(false);
  const fresh = await app.connect();
  await app.database.admin.run(`
    INSERT INTO mcp_grants (id, user_id, client_id, client_name, workspace_id, scopes_json, query_hash, created_at, expires_at)
    SELECT 'older-grant-' || n, $1, $2, 'Fixture', $3, '[]', 'older-query-' || n,
      '2000-01-01T00:00:00.000Z', '2000-02-01T00:00:00.000Z'
    FROM generate_series(1, 101) n
  `, app.userId, app.client.client_id, app.workspace.id);
  await app.database.admin.run(`
    INSERT INTO "oauthAccessToken" (id, token, "clientId", "referenceId", "expiresAt", "createdAt", scopes)
    VALUES ('older-access', 'older-test-token', $1, 'older-grant-1', now() + interval '1 day', now(), '[]')
  `, app.client.client_id);
  await app.request("/api/auth/request-password-reset", { email: "owner@example.com", redirectTo: "/reset-password" });
  const link = app.messages.find((message) => message.type === "account_password_reset")!.text.match(/https?:\/\/\S+/)![0];
  const reset = await app.request("/api/auth/reset-password", { token: new URL(link).pathname.split("/").at(-1)!, newPassword: "ChangedStrongPass1!" });
  expect(reset.status).toBe(200);
  expect((await app.mcp(fresh.access_token)).status).toBe(403);
  expect(await app.database.admin.get("SELECT 1 FROM mcp_grants WHERE user_id = $1 AND revoked_at IS NULL", app.userId)).toBeNull();
  expect(await app.database.admin.get('SELECT 1 FROM "oauthAccessToken" WHERE id = $1', "older-access")).toBeNull();

  const rejected = await app.request("/api/auth/oauth2/token", { grant_type: "refresh_token", client_id: app.client.client_id,
    refresh_token: rotated.refresh_token, resource: `${app.origin}/mcp` });

  expect(rejected.ok).toBe(false);
});

test("concurrent grants for one user cannot both take the last connection slot", async () => {
  const app = await fixture();
  const session = await app.database.admin.get<{ id: string }>('SELECT id FROM "session" WHERE "userId" = $1', app.userId);

  if (!session) throw new Error("Missing fixture session");
  await app.database.admin.run(`
    INSERT INTO mcp_grants (id, user_id, client_id, client_name, workspace_id, scopes_json, query_hash, created_at, expires_at)
    SELECT 'grant-' || n, $1, $2, 'Fixture', $3, '[]', 'query-' || n, $4, $5
    FROM generate_series(1, 99) n
  `, app.userId, app.client.client_id, app.workspace.id, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
  const grants = createMcpGrantStore(app.database);

  const create = (oauthQuery: string) => grants.create({
    userId: app.userId, sessionId: session.id, clientId: app.client.client_id, clientName: "Fixture", clientUri: null,
    workspaceId: app.workspace.id, scopes: ["offline_access"], oauthQuery,
  });

  const attempts = await Promise.allSettled([create("first"), create("second")]);
  const rejected = attempts.find((attempt) => attempt.status === "rejected");

  expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
  expect(rejected?.reason).toMatchObject({ code: "mcp_connection_limit" });
});

test("two users and two workspaces cannot substitute grants, objects or approval authority", async () => {
  const app = await fixture();
  const owner = await app.connect("workspace:read templates:read workspace:api-key");
  const signup = await app.request("/api/auth/sign-up/email", { name: "Other", email: "other@example.com", password: "StrongPass1!" });
  const otherCookie = signup.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  const otherUser = z.object({ user: z.object({ id: z.string() }) }).parse(await signup.json()).user;
  const otherWorkspace = (await app.control.listAcceptedWorkspaces({ userId: otherUser.id }))[0]!;

  const created = await fetch(`${app.origin}/v1/templates`, { method: "POST", headers: { cookie: otherCookie, origin: app.origin,
    "x-workspace-id": otherWorkspace.id, "content-type": "application/json" }, body: JSON.stringify({ name: "Private template", fields: [{ name: "amount", data_type: "number", description: "Amount" }] }) });

  expect(created.status).toBe(201);
  const template = z.object({ template_id: z.string() }).parse(await created.json());
  expect(await (await app.mcp(owner.access_token, "get_template", { template_id: template.template_id })).text()).toContain("not_found");
  const proposal = await output(await app.mcp(owner.access_token, "request_action_approval", { operation_id: "owner-key-only", request: { action: "workspace.rotate_api_key" } }));
  const approval = `/v1/mcp/approvals/${z.string().parse(proposal.request_id)}`;
  expect((await app.request(approval, { decision: "approve" }, otherCookie)).status).toBe(404);
  const grant = (await app.auth.mcp!.grants.list(app.userId))[0]!;
  expect((await app.request(`/v1/mcp/connections/${grant.id}`, undefined, otherCookie, "DELETE")).status).toBe(404);
  await app.database.admin.run("UPDATE workspace_memberships SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  expect((await app.request(approval, { decision: "approve" }, app.cookie)).status).toBe(403);
  await app.database.admin.run("UPDATE workspace_memberships SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  await app.database.admin.run("UPDATE mcp_operations SET expires_at = $1 WHERE id = $2", "2000-01-01T00:00:00.000Z", z.string().parse(proposal.request_id));
  expect(await (await app.request(approval, { decision: "approve" }, app.cookie)).text()).toContain("expired");
});

test("a product commit survives a lost control completion and a restarted operation store", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read templates:read templates:write");
  const args = { operation_id: "restart-template-once", template: { name: "Receipt", fields: [{ name: "total", data_type: "number", description: "Total" }] } };
  const created = await output(await app.mcp(token.access_token, "create_template", args));
  await app.database.admin.run("UPDATE mcp_operations SET status = 'executing', result_json = NULL, claimed_by = $1, lease_expires_at = clock_timestamp() WHERE action = 'template.create'", app.leases.machineId);
  await createMcpOperationStore(app.database).recoverInterrupted();
  const recovered = await output(await app.mcp(token.access_token, "create_template", args));
  expect(z.string().parse(recovered.template_id)).toBe(z.string().parse(created.template_id));
  const templates = await output(await app.mcp(token.access_token, "list_templates"));
  expect(z.array(z.object({ id: z.string() })).parse(templates.templates)).toHaveLength(1);
  expect((await app.database.admin.get<{ count: number }>("SELECT COUNT(*)::integer AS count FROM mcp_security_activity WHERE outcome = 'recovered_commit'"))!.count).toBe(1);
});

test("concurrent upload reservations enforce grant and installation quotas", async () => {
  const app = await fixture();
  await app.connect("workspace:read documents:submit");
  const grant = (await app.auth.mcp!.grants.list(app.userId))[0]!;
  const uploads = createMcpUploadStore(app.database, app.sourceFileStore.staging);
  const reserve = () => uploads.create(actorFor(grant), "documents:submit");
  const grantResults = await Promise.allSettled(Array.from({ length: 12 }, reserve));

  expect(grantResults.filter(({ status }) => status === "fulfilled")).toHaveLength(10);

  await app.database.admin.run("UPDATE mcp_uploads SET status = 'consumed'");
  await app.database.admin.run(`INSERT INTO mcp_uploads (id,grant_id,workspace_id,scope,status,expires_at)
    SELECT 'used-' || number, $1, $2, 'documents:submit', 'consumed', $3 FROM generate_series(1, 489) AS number`,
    grant.id, grant.workspace_id, new Date(Date.now() + 60_000).toISOString());
  const installationResults = await Promise.allSettled(Array.from({ length: 4 }, reserve));

  expect(installationResults.filter(({ status }) => status === "fulfilled")).toHaveLength(1);

  for (const result of [...grantResults, ...installationResults]) {
    if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "mcp_upload_limit" });
  }
});

test("concurrent operation preparation replays identical inputs and rejects changed inputs", async () => {
  const app = await fixture();
  await app.connect("workspace:read documents:submit");
  const grant = (await app.auth.mcp!.grants.list(app.userId))[0]!;
  const operations = createMcpOperationStore(app.database.forWorkspace(app.workspace.id));

  const prepare = (source: string) =>
    operations.prepare(actorFor(grant), "document.submit", "concurrent-retry", { source_ref: source }, false);

  const results = await Promise.all(Array.from({ length: 8 }, () => prepare("same-source")));

  expect(new Set(results.map(({ id }) => id)).size).toBe(1);
  await expect(prepare("different-source")).rejects.toMatchObject({ code: "mcp_idempotency_conflict" });
});

test("operation status recovers an accepted submission after restart without submitting again", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read documents:submit");
  const grant = (await app.auth.mcp!.grants.list(app.userId))[0]!;
  const operations = createMcpOperationStore(app.database.forWorkspace(app.workspace.id), app.leases);
  const operation = await operations.prepare(actorFor(grant), "document.submit", "accepted-before-restart", { source_ref: "uploaded-source" }, false);
  const stopRenewal = await operations.claim(operation.id);
  expect(stopRenewal).not.toBeNull();
  stopRenewal?.();
  await createPostgresMachineRegistry(app.database.admin).remove(app.leases.machineId);
  const lease = app.registry.acquire({ workspaceId: app.workspace.id })!;
  const { store } = lease;

  try {
    await store.createQueuedExtractionJob({ jobId: operation.id, templateId: null, templateVersion: null,
      sourceFileKey: "private-source-key", sourceMimeType: "image/png", sourceName: "private-name.png",
      sourceFilePageCount: 1, submittedAt: new Date().toISOString() });
  } finally { lease.release(); }

  await createMcpOperationStore(app.database).recoverInterrupted();
  const recovered = await output(await app.mcp(token.access_token, "get_operation", { request_id: operation.id }));
  expect(recovered.status).toBe("completed");
  expect(recovered.result).toEqual({ job_id: operation.id, status: "queued" });
  expect(JSON.stringify(recovered)).not.toContain("private-");
  expect((await app.database.admin.get<{ count: number }>("SELECT COUNT(*)::integer AS count FROM mcp_security_activity WHERE outcome = 'recovered_commit'"))!.count).toBe(1);
  await app.database.admin.run("UPDATE mcp_grants SET scopes_json = $1 WHERE id = $2", JSON.stringify(["workspace:read"]), grant.id);
  expect(await (await app.mcp(token.access_token, "get_operation", { request_id: operation.id })).text()).toContain("mcp_scope_required");
});

test("discovery, modern protocol and request limits use protocol responses", async () => {
  const app = await fixture();
  const discovery = await app.request("/.well-known/oauth-authorization-server/api/auth");
  expect(discovery.status).toBe(200);
  const metadata = z.object({ issuer: z.string(), authorization_endpoint: z.string(), token_endpoint: z.string(), registration_endpoint: z.string() }).parse(await discovery.json());
  expect(metadata.issuer).toBe(`${app.origin}/api/auth`);
  expect(metadata.authorization_endpoint).toBe(`${app.origin}/api/auth/oauth2/authorize`);
  expect(metadata.token_endpoint).toBe(`${app.origin}/api/auth/oauth2/token`);
  expect(metadata.registration_endpoint).toBe(`${app.origin}/api/auth/oauth2/register`);
  const token = await app.connect();
  const headers = { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "workspace_context" };

  const modern = await fetch(`${app.origin}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "workspace_context", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
  } }) });

  expect(modern.headers.get("content-type")).toContain("application/json");
  expect(modern.status, await modern.clone().text()).toBe(200);
  const read = await output(modern);
  expect(z.object({ id: z.string() }).parse(read.workspace).id).toBe(app.workspace.id);
  const large = await fetch(`${app.origin}/mcp`, { method: "POST", headers, body: JSON.stringify({ padding: "x".repeat(270_000) }) });
  expect(large.status).toBe(413);
  expect((await app.request("/mcp")).status).toBe(405);
});

test("a delegated connection may read costs for search only with the costs scope and an owner or admin role", async () => {
  const app = await fixture();
  await app.connect("workspace:read workspace:costs offline_access");
  const grants = app.auth.mcp!.grants;
  const grant = (await grants.list(app.userId))[0]!;

  const canRead = async (scopes?: string[]) => {
    const actor = actorFor(grant, scopes);

    return await actorCanReadCosts({
      actor,
      workspaceId: app.workspace.id,
      workspaceControl: app.control,
      delegation: { actor, grants, scope: "workspace:read" },
    });
  };

  expect(await canRead()).toBe(true);
  // The token in use doesn't carry the costs scope.
  expect(await canRead(["workspace:read", "offline_access"])).toBe(false);
  await app.database.admin.run("UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  expect(await canRead()).toBe(true);
  await app.database.admin.run("UPDATE workspace_memberships SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", app.workspace.id, app.userId);
  expect(await canRead()).toBe(false);
});

test("MCP workspace invite returns email delivery and an inviter-safe URL", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read workspace:invitations");

  const proposal = await output(await app.mcp(token.access_token, "request_action_approval", {
    operation_id: "invitation-email", request: { action: "workspace.invite", email: "invited@example.com", role: "member" },
  }));

  const response = await app.request(`/v1/mcp/approvals/${proposal.request_id}`, { decision: "approve" }, app.cookie);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(JSON.stringify(result)).toContain('"email_delivery":{"status":"captured"}');
  const mail = app.messages.find((message) => message.type === "workspace_invitation");
  expect(mail?.text).toContain("auth=signup");
  const status = await app.mcp(token.access_token, "get_operation", { request_id: z.string().parse(proposal.request_id) });
  const statusText = await status.text();
  expect(statusText).toContain("email_delivery");
  expect(statusText).not.toContain("auth=signup");
});

test("MCP invitation creation errors propagate without attempting delivery", async () => {
  const app = await fixture();
  const token = await app.connect("workspace:read workspace:invitations");

  for (const operationId of ["first-invite", "duplicate-invite"]) {
    const proposal = await output(await app.mcp(token.access_token, "request_action_approval", {
      operation_id: operationId, request: { action: "workspace.invite", email: "duplicate@example.com", role: "member" },
    }));

    const response = await app.request(`/v1/mcp/approvals/${proposal.request_id}`, { decision: "approve" }, app.cookie);

    if (operationId === "first-invite") expect(response.status).toBe(200);
    else {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "mcp_request_failed", message: "The request could not be completed. Try again." } });
    }
  }

  expect(app.messages.filter((message) => message.type === "workspace_invitation")).toHaveLength(1);
});
