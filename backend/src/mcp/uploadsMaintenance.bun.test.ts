import { createInstallationSourceFiles } from "../installationSourceFiles";
import { testObjectStorage } from "../testing/installationObjectStorage";
import { createLocalWorkspaceProductStore, createTestProductDirectory, testProductDatabase } from "../testing/productDatabaseFixture";
import { createPostgresMachineRegistry } from "../postgresMachineRegistry";
import { createLocalApplication } from "../testing/productRuntimeFixture";
import { afterEach, expect, setSystemTime, spyOn } from "bun:test";
import { fixtureTest as test } from "../testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { parseJson, type JsonObject } from "../../../shared/json";
import { createLocalAuth } from "../localAuth";

import { createLocalWorkspaceControl } from "../localWorkspaceControl";

import { ensureLocalStateDirectories } from "../localRuntime";
import { configureTestWorkspace } from "../testing/workspaceModelFixture";
import { pruneUnusedMcpClients } from "./maintenance";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

const toolResult = z.object({ result: z.object({ structuredContent: z.record(z.string(), z.json()) }) });

const errorResult = z.object({ error: z.object({ code: z.string() }) });

async function fixture() {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "mcp-uploads-test-"));
  await ensureLocalStateDirectories(stateDirectory);
  const database = testProductDatabase(stateDirectory);
  let fetchApplication: (request: Request) => Promise<Response> | Response = () => new Response(null, { status: 503 });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => fetchApplication(request) });
  const origin = server.url.origin;
  const callback = "https://client.example/callback";

  const auth = await createLocalAuth({ pool: database.pool, baseURL: origin, secret: randomBytes(32).toString("hex"),
    mailSink: { capture: async () => {} }, mcp: { enabled: true, sensitiveActions: true } });

  const control = createLocalWorkspaceControl(database);
  const sourceFileStore = createInstallationSourceFiles({ configuration: testObjectStorage(), namespace: crypto.randomUUID(), stateDirectory });
  const machineId = crypto.randomUUID();
  await createPostgresMachineRegistry(database.admin).register({ id: machineId, address: origin, release: "test" });

  const application = createLocalApplication({
    mcpOperationLeases: { machineId, leaseMs: 120_000, renewalMs: 30_000 }, sourceFileStore, auth, workspaceControl: control, stateDirectory });

  fetchApplication = application;
  cleanups.push(async () => { await server.stop(true); await rm(stateDirectory, { recursive: true, force: true }); });

  async function request(path: string, body?: JsonObject, cookie?: string) {
    const headers = new Headers({ origin });
    const form = path === "/api/auth/oauth2/token";

    if (body) headers.set("content-type", form ? "application/x-www-form-urlencoded" : "application/json");

    if (cookie) headers.set("cookie", cookie);
    const options: RequestInit = { method: body ? "POST" : "GET", headers, redirect: "manual" };

    if (body) options.body = form ? new URLSearchParams(Object.entries(body).map(([name, value]) => [name, String(value)])) : JSON.stringify(body);

    return fetch(`${origin}${path}`, options);
  }

  async function register() {
    const registered = await request("/api/auth/oauth2/register", { client_name: "Test client", redirect_uris: [callback],
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });

    expect(registered.status).toBe(201);

    return z.object({ client_id: z.string() }).parse(await registered.json()).client_id;
  }

  const signup = await request("/api/auth/sign-up/email", { name: "Owner", email: "owner@example.com", password: "StrongPass1!" });
  expect(signup.status).toBe(200);
  const cookie = signup.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  const userId = z.object({ user: z.object({ id: z.string() }) }).parse(await signup.json()).user.id;
  const workspace = (await control.listAcceptedWorkspaces({ userId }))[0]!;

  async function connect(clientId: string, scopes = "workspace:read documents:submit documents:read offline_access") {
    const verifier = randomBytes(32).toString("base64url");

    const query = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: "code", scope: scopes,
      state: "s", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${origin}/mcp` });

    const authorize = await request(`/api/auth/oauth2/authorize?${query}`, undefined, cookie);
    const oauthQuery = new URL(authorize.headers.get("location")!, origin).search.slice(1);
    const accepted = await request("/v1/mcp/consent", { oauth_query: oauthQuery, accept: true, workspace_id: workspace.id, scopes: scopes.split(" ") }, cookie);
    const code = new URL(z.object({ redirect_uri: z.string() }).parse(await accepted.json()).redirect_uri).searchParams.get("code")!;

    const token = await request("/api/auth/oauth2/token", { grant_type: "authorization_code", client_id: clientId, code,
      code_verifier: verifier, redirect_uri: callback, resource: `${origin}/mcp` });

    expect(token.status).toBe(200);

    return z.object({ access_token: z.string() }).parse(await token.json()).access_token;
  }

  async function call(token: string, name: string, args: JsonObject = {}) {
    const response = await fetch(`${origin}/mcp`, { method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });

    const body = await response.text();
    const data = body.split("\n").filter((line) => line.startsWith("data: ")).at(-1)?.slice(6) ?? body;

    return toolResult.parse(parseJson(data)).result.structuredContent;
  }

  async function upload(token: string) {
    const sourceRef = z.string().parse((await call(token, "request_document_upload")).source_ref);
    const form = new FormData();
    form.append("file", new File([PNG], "one.png", { type: "image/png" }));
    const uploaded = await fetch(`${origin}/v1/mcp/uploads/${sourceRef}`, { method: "POST", headers: { origin, cookie }, body: form });
    expect(uploaded.status).toBe(200);

    return sourceRef;
  }

  async function jobCount() {
    const store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: workspace.id });

    try { return (await store.getExtractionJobCounts()).total; }
    finally { store.close(); }
  }

  const uploadStatus = async (id: string) => (await database.admin.get<{ status: string }>("SELECT status FROM mcp_uploads WHERE id = $1", id))?.status;
  const configure = async () => await configureTestWorkspace({ stateDirectory, workspaceId: workspace.id });

  return { sourceFileStore, database, register, connect, call, upload, jobCount, uploadStatus, configure, stateDirectory, maintain: application.maintainMcp };
}

test("a submission rejected before admission keeps the upload and key for a retry", async () => {
  const app = await fixture();
  const token = await app.connect(await app.register());
  const sourceRef = await app.upload(token);
  const submit = (operation_id: string) => app.call(token, "submit_document", { source_ref: sourceRef, operation_id, template_tags: ["invoice"] });

  expect(errorResult.parse(await submit("submit-key-1")).error.code).toBe("workspace_model_not_configured");
  expect(await app.uploadStatus(sourceRef)).toBe("uploaded");

  const uploaded = await app.database.admin.get<{ object_key: string; workspace_id: string }>(
    "SELECT object_key, workspace_id FROM mcp_uploads WHERE id = $1", sourceRef,
  );

  if (!uploaded) throw new Error("Expected stored upload");
  expect(await app.sourceFileStore.staging.open(uploaded.object_key, uploaded.workspace_id)).not.toBeNull();
  expect(errorResult.parse(await submit("submit-key-1")).error.code).toBe("workspace_model_not_configured");

  await app.configure();
  const accepted = await submit("submit-key-1");
  expect(accepted.job_id).toBeString();
  expect(await app.uploadStatus(sourceRef)).toBe("consumed");
  expect(await app.sourceFileStore.staging.open(uploaded.object_key, uploaded.workspace_id)).toBeNull();

  expect((await submit("submit-key-1")).job_id).toBe(accepted.job_id);
  expect(errorResult.parse(await submit("submit-key-2")).error.code).toBe("mcp_upload_used");
  expect(await app.jobCount()).toBe(1);
});

test("a new key can submit an upload after a rejected attempt, and the old key cannot duplicate it", async () => {
  const app = await fixture();
  const token = await app.connect(await app.register());
  const sourceRef = await app.upload(token);
  const submit = (operation_id: string, extra: JsonObject = { template_tags: ["invoice"] }) => app.call(token, "submit_document", { source_ref: sourceRef, operation_id, ...extra });

  expect(errorResult.parse(await submit("submit-key-1", { template_id: "tpl_missing" })).error.code).toBe("workspace_model_not_configured");
  await app.configure();
  expect(errorResult.parse(await submit("submit-key-1", { template_id: "tpl_missing" })).error.code).toBe("template_not_found");

  expect((await submit("submit-key-2")).job_id).toBeString();
  expect(errorResult.parse(await submit("submit-key-1", { template_id: "tpl_missing" })).error.code).toBe("mcp_upload_used");
  expect(await app.jobCount()).toBe(1);
});

test("concurrent submissions of one upload admit exactly one Document", async () => {
  const app = await fixture();
  const token = await app.connect(await app.register());
  const sourceRef = await app.upload(token);
  await app.configure();

  const results = await Promise.all(["key-a-0001", "key-b-0001", "key-a-0001", "key-c-0001"]
    .map((operation_id) => app.call(token, "submit_document", { source_ref: sourceRef, operation_id, template_tags: ["invoice"] })));

  const jobs = new Set(results.flatMap((result) => {
    const accepted = z.object({ job_id: z.string() }).safeParse(result);

    return accepted.success ? [accepted.data.job_id] : [];
  }));

  expect(jobs.size).toBe(1);
  expect(await app.jobCount()).toBe(1);
});

test("maintenance prunes only old clients that no grant, token or consent references", async () => {
  const app = await fixture();
  const connected = await app.register();
  await app.connect(connected, "workspace:read offline_access");
  const revoked = await app.register();
  await app.connect(revoked, "workspace:read");
  await app.database.admin.run("UPDATE mcp_grants SET revoked_at = $1 WHERE client_id = $2", new Date().toISOString(), revoked);
  await app.database.run("DELETE FROM \"oauthConsent\" WHERE \"clientId\" = $1", revoked);
  const unused = await app.register();
  const recent = await app.register();

  // Backdate clients with their PostgreSQL timestamp type.
  const createdAt = await app.database.get<{ type: string }>("SELECT pg_typeof(\"createdAt\")::text AS type FROM \"oauthClient\" WHERE \"clientId\" = $1", unused);
  expect(createdAt?.type).toBe("timestamp with time zone");
  const old = new Date(Date.now() - 2 * 86400_000).toISOString();
  await app.database.run("UPDATE \"oauthClient\" SET \"createdAt\" = $1 WHERE \"clientId\" != $2", old, recent);

  await pruneUnusedMcpClients(app.database);
  const remaining = (await app.database.all<{ clientId: string }>("SELECT \"clientId\" FROM \"oauthClient\"")).map((row) => row.clientId);
  expect(remaining.sort()).toEqual([connected, revoked, recent].sort());
});

test("maintenance expires provider tokens by their stored timestamps", async () => {
  const app = await fixture();
  const clientId = await app.register();
  await app.connect(clientId, "workspace:read offline_access");
  const stored = await app.database.all<{ id: string; type: string; expiresAt: Date }>("SELECT pg_typeof(\"expiresAt\")::text AS type, id, \"expiresAt\" FROM \"oauthRefreshToken\"");
  expect(stored).toHaveLength(1);
  expect(stored[0]!.type).toBe("timestamp with time zone");
  expect(new Date(stored[0]!.expiresAt).getTime()).toBeGreaterThan(Date.now());

  await app.connect(clientId, "workspace:read offline_access");
  await app.database.run("UPDATE \"oauthRefreshToken\" SET \"expiresAt\" = $1 WHERE id = $2", new Date(Date.now() - 1000), stored[0]!.id);
  setSystemTime(new Date(Date.now() + 61_000));

  try { await app.maintain(); }
  finally { setSystemTime(); }

  const remaining = await app.database.all<{ expiresAt: string }>("SELECT \"expiresAt\" FROM \"oauthRefreshToken\"");
  expect(remaining).toHaveLength(1);
  expect(new Date(remaining[0]!.expiresAt).getTime()).toBeGreaterThan(Date.now());
});

test("an expired upload with unavailable storage cannot block unrelated MCP requests", async () => {
  const app = await fixture();
  const token = await app.connect(await app.register());
  const first = await app.upload(token);
  const second = await app.upload(token);
  const failed = await app.database.admin.get<{ object_key: string }>("SELECT object_key FROM mcp_uploads WHERE id = $1", first);

  if (!failed) throw new Error("Expected stored upload");
  const staging = app.sourceFileStore.staging;
  const remove = staging.delete;

  const deletes = spyOn(staging, "delete").mockImplementation(async (key, workspaceId) => {
    if (key === failed.object_key) throw new Error("storage unavailable");
    await remove(key, workspaceId);
  });

  await app.database.admin.run("UPDATE mcp_uploads SET expires_at = $1", new Date(Date.now() - 1000).toISOString());
  setSystemTime(new Date(Date.now() + 61_000));

  try {
    expect(await app.call(token, "workspace_context")).toBeObject();
    expect(deletes).not.toHaveBeenCalled();
    expect((await app.call(token, "request_document_upload")).source_ref).toBeString();
    expect(deletes).not.toHaveBeenCalled();

    await app.maintain();
    expect(await app.uploadStatus(first)).toBe("uploaded");
    expect(await app.uploadStatus(second)).toBeUndefined();
    expect(deletes).toHaveBeenCalledTimes(2);

    await app.maintain();
    expect(deletes).toHaveBeenCalledTimes(2);
    deletes.mockImplementation(remove);
    setSystemTime(new Date(Date.now() + 61_000));
    await app.maintain();
    expect(await app.uploadStatus(first)).toBeUndefined();
  } finally {
    deletes.mockRestore();
    setSystemTime();
  }
});
