import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { betterAuth } from "better-auth";
import { createEmailVerificationToken } from "better-auth/api";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import { configureSourceStorage } from "../../scripts/sourceStorageSetup";
import { managedServiceSettings, startManagedServices } from "../../scripts/managedServices";
import { stopManagedServices } from "../../scripts/managedServiceProcesses";
import { isJsonObject, isString, parseJson, type JsonObject } from "../../shared/json";
import { EXTRACTION_MAX_ATTEMPTS } from "./extractionRetryPolicy";
import { eventChannels } from "./installationEvents";
import type { InstallationReleaseTarget } from "./installationRelease";
import type { RollingPostgresMigration } from "./postgresMigrationCompatibility";
import { createLocalPostgresTelemetry } from "./localPostgresTelemetry";
import { readLocalConfiguration } from "./localConfiguration";
import { migratePostgresInstallation } from "./localPostgresMigrations";
import { hasFilesystemErrorCode } from "./localStatePaths";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createPostgresDeletionJobs } from "./postgresDeletionJobs";
import { createPostgresQueuedExtractionJob } from "./postgresExtractionQueue";
import { createPostgresProcessingLeases, readPostgresScalingQueue } from "./postgresProcessingLeases";
import { bindPostgresWorkspace, createApplicationPostgresPool, parsePostgresUrl, postgresDatabase, type PostgresDatabase } from "./postgresConnection";
import { erasePostgresWorkspaceRows } from "./postgresWorkspaceErasure";
import { createPostgresWorkspaceProductStore } from "./postgresWorkspaceProductStore";
import { createS3SourceObjectStore } from "./s3SourceObjectStore";
import { SOURCE_CACHE_DIRECTORY } from "./sourceScratchCache";
import { createWorkspaceCredentialVault } from "./workspaceModelConfiguration";
import { createPostgresSchemaFixture } from "./testing/postgresFixture";

import { requireTestServices } from "./testing/installationObjectStorage";

const configuration = requireTestServices();

const root = resolve(import.meta.dir, "../..");

const entry = join(root, "backend/src/server.ts");

const cli = join(root, "scripts/document-extraction");

const owner = "lease-owner@example.test";

const authOrigin = "http://localhost:8787";

const workspace = "workspace_leases";

const apiKey = "integration-workspace-api-key";

const template = "tpl_leases";

const leaseMs = 1_400;

const taskIntervalMs = 240;

test.each(["%75ser", "password", "connectionString", "passfile", "service", "servicefile"])(
  "rejects the PostgreSQL credential parameter %s before creating an application pool", (name) => {
    const url = new URL(`postgres://owner@localhost/documents?${name}=fixture`);

    expect(() => parsePostgresUrl(url.href)).toThrow("Put PostgreSQL credentials in the URL authority");
    expect(() => createApplicationPostgresPool(url, "fixture-secret", 1)).toThrow("Put PostgreSQL credentials in the URL authority");
  },
);

async function until<T>(read: () => Promise<T | null | false>, description: string, timeout = 8_000): Promise<T> {
  const deadline = Date.now() + timeout;

  do {
    const value = await read();

    if (value !== null && value !== false) return value;
    await Bun.sleep(25);
  } while (Date.now() < deadline);

  throw new Error(`Timed out waiting for ${description}`);
}

const liveEnvelope = z.object({
  events: z.array(z.object({
    type: z.string(),
    job: z.object({ job_id: z.string(), status: z.string() }).optional(),
  })),
});

type LiveEvent = z.infer<typeof liveEnvelope>["events"][number];

async function openLive(url: string, cookie: string) {
  // SAFETY: Bun supports request headers on its WebSocket constructor. The DOM declaration omits this overload.
  const BunWebSocket = WebSocket as typeof WebSocket & (new (url: string, options: Bun.WebSocketOptions) => WebSocket);

  const socket = new BunWebSocket(url.replace("http:", "ws:") + `/v1/workspaces/${workspace}/live`, {
    headers: { cookie, origin: url },
  });

  const events: LiveEvent[] = [];
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<CloseEvent>();
  socket.onopen = () => opened.resolve();
  socket.onerror = () => opened.reject(new Error("Could not open Workspace live updates"));
  socket.onclose = (event) => closed.resolve(event);
  socket.onmessage = ({ data }) => events.push(...liveEnvelope.parse(parseJson(data)).events);
  await opened.promise;

  return {
    events,
    closed: closed.promise,
    waitFor: (matches: (event: LiveEvent) => boolean, description: string) =>
      until(async () => events.find(matches) ?? null, description),
  };
}

function storageEnvironment(storage: typeof configuration.objectStorage) {
  return {
    DOCUMENT_EXTRACTION_S3_ENDPOINT: storage.endpoint,
    DOCUMENT_EXTRACTION_S3_REGION: storage.region,
    DOCUMENT_EXTRACTION_S3_BUCKET: storage.bucket,
    DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: storage.accessKeyId,
    DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: storage.secretAccessKey,
    DOCUMENT_EXTRACTION_S3_SESSION_TOKEN: storage.sessionToken,
    DOCUMENT_EXTRACTION_S3_FORCE_PATH_STYLE: String(storage.forcePathStyle),
    DOCUMENT_EXTRACTION_S3_PREFIX: storage.prefix,
    DOCUMENT_EXTRACTION_SERVICE_CA_FILE: storage.caFile,
  };
}

async function fixture({
  sequential = false, shutdownMs = 3_000, mcp = false, signupEnabled = true, streamGateway = false, release = "multi-machine-test",
  postgresUrl = configuration.postgresUrl,
} = {}) {
  const { objectStorage, auth, modelCredentialKey } = configuration;

  if (!postgresUrl || !objectStorage || !auth.secret || !modelCredentialKey) {
    throw new Error("Start PostgreSQL and RustFS with bun run services before running the coordination tests.");
  }

  const storage = objectStorage;
  const scratch = await mkdtemp(join(tmpdir(), "document-extraction-multi-machine-"));
  const pg = await createPostgresSchemaFixture(postgresUrl);
  const app = createApplicationPostgresPool(pg.url, auth.secret, 2);
  const db = postgresDatabase(pg.pool);
  const machines = createPostgresMachineRegistry(db);
  const children = new Set<Bun.Subprocess>();
  const calls: Array<ReturnType<typeof Promise.withResolvers<string>>> = [];
  const cancellations = new Map<number, number>();

  const gateway = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      await request.arrayBuffer();
      const call = Promise.withResolvers<string>();
      const index = calls.length;
      request.signal.addEventListener("abort", () => { cancellations.set(index, performance.now()); }, { once: true });
      calls.push(call);

      const payload = (answer: string) => ({ choices: [{ message: { content: JSON.stringify({
        results: [{ field_id: "reference", status: "ok", answer, confidence: 1, evidence: "Reference" }],
      }) } }] });

      const headers = { "content-type": "application/json", "x-litellm-response-cost": String((index + 1) / 100) };

      if (!streamGateway) return Response.json(payload(await call.promise), { headers });

      // Send the known charge before blocking the rest of the response.
      const encoder = new TextEncoder();

      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode("{"));
          const answer = await call.promise;

          if (request.signal.aborted) return;
          controller.enqueue(encoder.encode(JSON.stringify(payload(answer)).slice(1)));
          controller.close();
        },
      }), { headers });
    },
  });

  async function close() {
    for (const child of children) child.kill("SIGKILL");
    await Promise.all(Array.from(children, (child) => child.exited));

    for (const call of calls) call.resolve("closed");
    await gateway.stop(true);

    try {
      const namespace = await db.get<{ namespace: string }>("SELECT namespace FROM source_storage_installation").catch(() => null);

      if (namespace) {
        const store = createS3SourceObjectStore(storage);

        for await (const { key } of store.list(storage.prefix + namespace.namespace + "/")) await store.delete(key);
      }
    } finally {
      await app.end();
      await pg.close();
      await rm(scratch, { recursive: true, force: true });
    }
  }

  const environment = {
    ...process.env,
    NODE_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    ...storageEnvironment(storage),
    DOCUMENT_EXTRACTION_MANAGED_SERVICES: "",
    DOCUMENT_EXTRACTION_POSTGRES_URL: pg.url.href,
    DOCUMENT_EXTRACTION_POSTGRES_POOL_MAX: "6",
    DOCUMENT_EXTRACTION_RELEASE: release,
    MODEL_CREDENTIAL_KEY: modelCredentialKey.toString("hex"),
    BETTER_AUTH_SECRET: auth.secret,
    MCP_ENABLED: String(mcp),
    AUTH_SIGNUP_ENABLED: String(signupEnabled),
    EXTRACTION_ADAPTIVE_CONCURRENCY: "false",
    EXTRACTION_MAX_CONCURRENCY: "2",
    TEST_WORK_LEASE_MS: String(leaseMs),
    TEST_WORK_RENEWAL_MS: "140",
    TEST_WORK_POLL_MS: "35",
    TEST_TASK_POLL_MS: "40",
    TEST_TASK_INTERVAL_MS: String(taskIntervalMs),
    DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS: String(shutdownMs),
  };

  const secret = auth.secret;

  const migrate = (target?: InstallationReleaseTarget, extraMigrations?: readonly RollingPostgresMigration[]) =>
    migratePostgresInstallation(pg.url, secret, environment, { target, extraMigrations });

  try {
    await migrate();
    await db.run(`
      CREATE TABLE test_result_commits (value text);
      CREATE FUNCTION test_result_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO test_result_commits VALUES (NEW.answer_json); RETURN NEW; END $$;
      CREATE TRIGGER test_result_committed AFTER INSERT OR UPDATE ON job_results
        FOR EACH ROW EXECUTE FUNCTION test_result_commit();
      CREATE TABLE test_task_claims (name text, due timestamptz, machine uuid);
      CREATE FUNCTION test_task_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.claim_token IS DISTINCT FROM OLD.claim_token AND NEW.claim_token IS NOT NULL THEN
          INSERT INTO test_task_claims VALUES (NEW.name, NEW.next_run_at, NEW.claimed_by);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_task_claimed AFTER UPDATE ON scheduled_tasks FOR EACH ROW EXECUTE FUNCTION test_task_claim();
    `);
    // Result writes use the restricted role. Keep the audit insert inside its fixture trigger.
    await db.run("ALTER FUNCTION test_result_commit() SECURITY DEFINER");
    const accounts = betterAuth({ database: app, secret: auth.secret, baseURL: authOrigin, emailAndPassword: { enabled: true } });

    async function signUp(email: string) {
      const signedUp = await accounts.handler(new Request(authOrigin + "/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: email, email, password: "Test-password-123" }),
      }));

      const cookie = signedUp.headers.get("set-cookie")?.split(";")[0];
      const user = await db.get<{ id: string }>('SELECT id FROM "user" WHERE email = $1', email);

      if (!cookie || !user) throw new Error("Could not create the integration account.");

      return { cookie, id: user.id };
    }

    async function signIn() {
      const response = await accounts.handler(new Request(authOrigin + "/api/auth/sign-in/email", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: owner, password: "Test-password-123" }),
      }));

      const cookie = response.headers.get("set-cookie")?.split(";")[0];

      if (!cookie) throw new Error(`Could not sign in to the integration account: ${response.status}`);

      return cookie;
    }

    const user = await signUp(owner);

    if (mcp) await db.run('UPDATE "user" SET "emailVerified" = true WHERE id = $1', user.id);

    for (const id of [workspace, "workspace_spare"]) {
      await db.run(`
        INSERT INTO workspaces (id, name, created_at, created_by_user_id, api_key_hash)
        VALUES ($1, $1, $2, $3, $4)
      `, id, new Date().toISOString(), user.id, id === workspace ? createHash("sha256").update(apiKey).digest("hex") : null);
      await db.run(
        "INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'owner', $3)",
        id, user.id, new Date().toISOString(),
      );
    }

    const store = createPostgresWorkspaceProductStore(bindPostgresWorkspace(app, workspace));
    await store.createTemplate({
      templateId: template, name: "Lease test", description: "Lease test", tags: [],
      fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
      createdAt: new Date().toISOString(),
    });
    await store.putModelConfiguration({
      expectedRevision: null,
      updatedAt: new Date().toISOString(),
      configuration: {
        gateway_url: `http://127.0.0.1:${gateway.port}/v1`, model_name: "test/loopback",
        credential_ciphertext: createWorkspaceCredentialVault({ key: modelCredentialKey }).encrypt(workspace, "test-only"),
        sequential_calls: sequential, supports_pdf_input: true, supports_structured_output: true,
      },
    });
    await store.close();
    const doc = await PDFDocument.create();
    doc.addPage().drawText("Coordination fixture");
    const pdf = new Blob([Uint8Array.from(await doc.save())], { type: "application/pdf" });

    async function start(name: string, overrides = {}, launch = [process.execPath, "--no-env-file", entry]) {
      const state = join(scratch, name);

      const child = Bun.spawn(launch, {
        cwd: root, env: { ...environment, DOCUMENT_EXTRACTION_STATE_DIR: state, ...overrides },
        stdout: "pipe", stderr: "pipe",
      });

      children.add(child);
      let origin: string | undefined;
      let metricsPort: string | undefined;
      let output = "";

      const logs = Promise.all([child.stdout, child.stderr].map(async (stream) => {
        for await (const chunk of stream) {
          output = (output + new TextDecoder().decode(chunk)).slice(-5_000);
          const ready = output.match(/LOCAL_RUNTIME_READY \{"origin":"([^"]+)","drainTimeoutMs":\d+(?:,"metricsPort":(\d+))?\}/);
          origin ??= ready?.[1];
          metricsPort ??= ready?.[2];
        }
      }));

      const url = await until(async () => {
        if (child.exitCode !== null) {
          await logs;
          throw new Error(`${name} exited before startup: ${output}`);
        }

        return origin ?? null;
      }, `${name} to start`);

      const id = await until(async () => (await machines.list()).find((machine) => machine.address === url)?.id ?? null, `${name} registration`);

      const signal = (name: "SIGTERM" | "SIGKILL") => child.kill(name);

      const stop = async (name: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
        signal(name);
        const exit = await child.exited;
        children.delete(child);

        return exit;
      };

      async function manage(...command: string[]) {
        await Bun.write(join(state, "config.env"), "");
        await Bun.write(join(state, "installation.json"), JSON.stringify({
          root: state, release: root, bun: process.execPath, configFile: join(state, "config.env"), state,
          repo: "AlexWhitehouse/local-document-extraction", version: "test", sha256: "test",
        }));
        await Bun.write(join(state, "running.json"), JSON.stringify({ origin: url, pid: child.pid, server: entry }));

        const cli = Bun.spawn([process.execPath, "--no-env-file", join(root, "scripts/manageInstallation.ts"), state, ...command], {
          cwd: root,
          env: { ...environment, DOCUMENT_EXTRACTION_MANAGED_SERVICES: "", DOCUMENT_EXTRACTION_MACHINE_ID: id },
          stdout: "pipe", stderr: "pipe",
        });

        const [exit, stdout, stderr] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);

        if (exit !== 0) throw new Error(`${command[0]} failed: ${stderr}\n${output}`);

        return stdout;
      }

      async function leave() {
        await manage("leave");
        expect(await child.exited).toBe(0);
        children.delete(child);
      }

      function pause() {
        process.kill(child.pid, "SIGSTOP");

        return () => process.kill(child.pid, "SIGCONT");
      }

      const cachedSources = () => readdir(join(state, SOURCE_CACHE_DIRECTORY)).catch((error) => {
        if (hasFilesystemErrorCode(error, "ENOENT")) return [];
        throw error;
      });

      return { url, id, cachedSources, exitCode: () => child.exitCode, metricsUrl: metricsPort ? `http://127.0.0.1:${metricsPort}/metrics` : undefined, signal, stop, leave, manage, pause };
    }

    function uploadRequest(url: string) {
      const form = new FormData();
      form.append("document", pdf, "coordination.pdf");
      form.append("template_id", template);

      return new Request(url + "/v1/extract", { method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: form });
    }

    function evaluate(url: string, { actionId, cookie = user.cookie, workspaceId = workspace, id = crypto.randomUUID() }: {
      actionId?: string; cookie?: string; workspaceId?: string; id?: string;
    } = {}) {
      const form = new FormData();
      form.append("document", pdf, "coordination.pdf");
      form.append("evaluation", JSON.stringify({
        id, evaluationId: "cross-machine", revision: 1, mode: "models", action_id: actionId,
        candidates: [{
          id: "candidate", revision: 1, model: "test/loopback", pdf: true, structured: true,
          fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
        }],
      }));

      return fetch(url + "/v1/evaluations/run", {
        method: "POST", body: form,
        headers: { cookie, origin: url, "x-workspace-id": workspaceId, "x-evaluation-submission": id },
      });
    }

    const submitRequest = (url: string) => fetch(uploadRequest(url));

    async function startUpload(url: string) {
      const request = uploadRequest(url);
      const bytes = Buffer.from(await request.arrayBuffer());
      const uploaded = Promise.withResolvers<number>();

      const stream = httpRequest(request.url, {
        method: request.method,
        headers: { ...Object.fromEntries(request.headers), "content-length": bytes.length },
      }, (response) => {
        response.on("error", uploaded.reject);
        response.on("end", () => uploaded.resolve(response.statusCode ?? 0));
        response.resume();
      });

      stream.on("error", uploaded.reject);
      stream.write(bytes.subarray(0, bytes.length - 32));

      return { finish: () => stream.end(bytes.subarray(bytes.length - 32)), response: uploaded.promise };
    }

    async function submit(url: string) {
      const submitted = await submitRequest(url);
      const body = await submitted.text();
      const response = parseJson(body);

      if (!submitted.ok || !isJsonObject(response) || !isString(response.job_id)) {
        throw new Error(`Could not submit integration job: ${submitted.status} ${body}`);
      }

      return response.job_id;
    }

    const job = (id: string) => db.get<{ status: string; claimed_by: string | null; claim_token: string | null; lease_expires_at: Date; completed_attempt: number }>(
      "SELECT status, claimed_by, claim_token, lease_expires_at, completed_attempt FROM jobs WHERE id = $1", id,
    );

    const completed = (id: string) => until(async () => {
      const current = await job(id);

      return current?.status === "completed" ? current : null;
    }, "a completed job");

    return {
      db, pg, telemetry: createLocalPostgresTelemetry(app), machines, migrate, start, startUpload, evaluate, submit, submitRequest, job, completed, cookie: user.cookie, signIn, signUp, close, environment,
      listener: (machineId: string) => postgresDatabase(app).get<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle'", `de-events:${machineId}`,
      ),
      terminateListener: (pid: number) => postgresDatabase(app).get<{ terminated: boolean }>(
        "SELECT pg_terminate_backend($1) AS terminated", pid,
      ),
      api: { authorization: `Bearer ${apiKey}` },
      waitForCall: (index: number) => until(async () => calls[index] ?? null, `gateway call ${index + 1}`),
      waitForCancellation: (index: number) => until(async () => cancellations.get(index) ?? null, `gateway cancellation ${index + 1}`, 3_000),
      callCount: () => calls.length,
      commits: () => db.all<{ value: string }>("SELECT value FROM test_result_commits ORDER BY value"),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test("the rolling migration seeds the shared Source policy from the upgrading machine once", async () => {
  const pg = await createPostgresSchemaFixture(configuration.postgresUrl!);
  const secret = configuration.auth.secret!;

  try {
    await migratePostgresInstallation(pg.url, secret, {});
    await pg.pool.query(`
      DELETE FROM installation_schema_migrations WHERE version = 27;
      UPDATE installation_settings SET settings = settings - 'SOURCE_ORIGINAL_RETENTION_ENABLED'
        - 'SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED';
    `);

    await migratePostgresInstallation(pg.url, secret, {
      SOURCE_ORIGINAL_RETENTION_ENABLED: "yes", SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED: "off",
    });
    await migratePostgresInstallation(pg.url, secret, {
      SOURCE_ORIGINAL_RETENTION_ENABLED: "false", SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED: "true",
    });

    expect(await postgresDatabase(pg.pool).get(`
      SELECT settings->>'SOURCE_ORIGINAL_RETENTION_ENABLED' AS retention,
        settings->>'SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED' AS overrides FROM installation_settings
    `)).toEqual({ retention: "true", overrides: "false" });
  } finally {
    await pg.close();
  }
});

test("new and running machines use shared original retention and Workspace bucket settings", async () => {
  const f = await fixture();
  const config = z.object({ sourceStorage: z.object({ retainsOriginals: z.boolean() }) });
  const bucket = z.object({ overrides_enabled: z.boolean() });

  const overridesAt = async (url: string) => bucket.parse(await (await fetch(
    url + `/v1/workspaces/${workspace}/source-storage`, { headers: { cookie: f.cookie, origin: url } },
  )).json()).overrides_enabled;

  const retainsAt = async (url: string) => config.parse(await (await fetch(url + "/v1/config")).json()).sourceStorage.retainsOriginals;

  try {
    const a = await f.start("storage-a");
    await until(() => f.listener(a.id), "A's settings listener");
    const answers = ["yes", "no"];
    await configureSourceStorage({ ask: async () => answers.shift() ?? "", say: () => {} }, f.environment);
    await until(() => retainsAt(a.url), "A to enable original retention");

    const b = await f.start("storage-b", {
      SOURCE_ORIGINAL_RETENTION_ENABLED: "false", SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED: "true",
    });

    expect(await retainsAt(b.url)).toBe(true);
    expect(await overridesAt(a.url)).toBe(false);
    expect(await overridesAt(b.url)).toBe(false);

    const kept = await f.submit(b.url);
    (await f.waitForCall(0)).resolve("retained original");
    await f.completed(kept);
    const original = await fetch(b.url + `/v1/jobs/${kept}/source`, { headers: f.api });
    expect(original.status).toBe(200);
    expect(await original.text()).toStartWith("%PDF-");

    await until(() => f.listener(b.id), "B's settings listener");
    await b.manage("config", "set", "SOURCE_ORIGINAL_RETENTION_ENABLED=false", "SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED=true");
    await until(async () => !await retainsAt(a.url) && !await retainsAt(b.url), "both machines to disable retention");
    expect(await overridesAt(a.url)).toBe(true);
    expect(await overridesAt(b.url)).toBe(true);
    const discarded = await f.submit(a.url);
    (await f.waitForCall(1)).resolve("discarded original");
    await f.completed(discarded);
    expect((await fetch(a.url + `/v1/jobs/${discarded}/source`, { headers: f.api })).status).toBe(404);
    const retained = await fetch(a.url + `/v1/jobs/${kept}/source`, { headers: f.api });
    expect(retained.status).toBe(200);
    await retained.body?.cancel();
  } finally {
    await f.close();
  }
}, 30_000);

test("env-only foreground startup leaves migration to the deploy command and registers automatically", async () => {
  const pg = await createPostgresSchemaFixture(configuration.postgresUrl!);
  const scratch = await mkdtemp(join(tmpdir(), "document-extraction-provision-"));
  const storage = configuration.objectStorage!;
  const db = postgresDatabase(pg.pool);

  const environment = {
    PATH: process.env.PATH,
    PORT: "0",
    DOCUMENT_EXTRACTION_POSTGRES_URL: pg.url.href,
    ...storageEnvironment(storage),
    BETTER_AUTH_SECRET: configuration.auth.secret!,
    MODEL_CREDENTIAL_KEY: configuration.modelCredentialKey!.toString("hex"),
    BETTER_AUTH_URL: "https://documents.example.test",
    DOCUMENT_EXTRACTION_STATE_DIR: join(scratch, "state"),
    DOCUMENT_EXTRACTION_MACHINE_ID: "pod-documents-234b5",
    DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS: "15000",
  };

  function command(name: string) {
    const child = Bun.spawn([cli, name], { env: environment, stdout: "pipe", stderr: "pipe" });
    const stderr = new Response(child.stderr).text();

    return {
      child,
      result: async () => {
        const [exit, stdout, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), stderr]);

        return { exit, stdout, errors };
      },
    };
  }

  let running: ReturnType<typeof command> | undefined;

  try {
    const uninitialized = await command("run").result();
    expect(uninitialized.exit).not.toBe(0);
    expect(await db.get("SELECT to_regclass('installation_schema_migrations') AS table")).toEqual({ table: null });

    const [first, second] = await Promise.all([command("migrate").result(), command("migrate").result()]);
    expect(first.exit, first.errors).toBe(0);
    expect(second.exit, second.errors).toBe(0);
    expect(await db.all("SELECT version FROM installation_schema_migrations WHERE version = 22")).toEqual([{ version: 22 }]);
    expect(await db.all("SELECT settings->>'BETTER_AUTH_URL' AS url FROM installation_settings")).toEqual([{ url: environment.BETTER_AUTH_URL }]);

    const machines = createPostgresMachineRegistry(db);
    const staleId = crypto.randomUUID();
    const serviceHost = crypto.randomUUID();
    await machines.register({ id: staleId, address: "stale", release: "development" });
    await machines.register({ id: serviceHost, address: "services", release: "development", hostsManagedServices: true });
    await db.run("UPDATE machines SET last_seen_at = clock_timestamp() - interval '20 seconds' WHERE id IN ($1, $2)", staleId, serviceHost);
    running = command("run");
    const output = running.child.stdout.getReader();
    let logs = "";
    let url: string | undefined;

    while (!url) {
      const chunk = await output.read();

      if (chunk.done) throw new Error(`Foreground runtime exited before readiness: ${logs}`);
      logs += new TextDecoder().decode(chunk.value);
      url = /LOCAL_RUNTIME_READY \{"origin":"([^"]+)"/.exec(logs)?.[1];
    }

    expect((await fetch(url + "/v1/ready")).status).toBe(200);
    await until(async () => (await machines.list()).every(({ id }) => id !== staleId), "configured stale machine removal");
    const status = await command("status").result();
    expect(status.exit, status.errors).toBe(0);
    expect(status.stdout).toContain(environment.DOCUMENT_EXTRACTION_MACHINE_ID);
    expect(status.stdout).not.toContain(staleId);
    running.child.kill("SIGTERM");
    expect(await running.child.exited).toBe(0);
    expect((await machines.list()).map(({ id }) => id)).toEqual([serviceHost]);

    await machines.register({ id: staleId, address: "relocating", release: "development" });
    await db.run("UPDATE machines SET last_seen_at = clock_timestamp() - interval '20 seconds' WHERE id = $1", staleId);
    await db.run("INSERT INTO installation_relocations (machine_id, payload, published) VALUES ($1, 'test preflight', false)", staleId);
    await machines.removeStale(15_000);
    expect((await machines.list()).map(({ id }) => id)).toContain(staleId);
  } finally {
    running?.child.kill("SIGKILL");
    await running?.child.exited;
    await pg.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 25_000);

test("a foreground worker processes jobs and its jobs commit once after a peer takes over", async () => {
  const f = await fixture();

  try {
    // Allow the foreground worker to renew during peer startup under load.
    const a = await f.start("a", { TEST_WORK_LEASE_MS: "4000" }, [cli, "run"]);
    const id = await f.submit(a.url);
    const abandoned = await f.waitForCall(0);
    const original = await f.job(id);
    expect(original?.claimed_by).toBe(a.id);

    const b = await f.start("b");
    await b.stop();
    const restarted = await f.start("b-restarted");
    const active = await f.job(id);

    if (!active) throw new Error("Missing foreground processing lease");
    expect(active).toMatchObject({ status: "processing", claimed_by: a.id, claim_token: original?.claim_token });

    const leaseBeforeKill = await until(async () => {
      const job = await f.job(id);
      expect(job).toMatchObject({ status: "processing", claimed_by: a.id, claim_token: original?.claim_token });

      return job && job.lease_expires_at.getTime() > active.lease_expires_at.getTime() ? job : null;
    }, "foreground worker to renew its lease while its peer is running");

    expect(f.callCount()).toBe(1);
    await a.stop("SIGKILL");

    const second = await f.waitForCall(1);
    expect(Date.now()).toBeGreaterThanOrEqual(leaseBeforeKill.lease_expires_at.getTime());
    expect(await f.job(id)).toMatchObject({ claimed_by: restarted.id });
    second.resolve("survivor");
    abandoned.resolve("abandoned");
    expect((await f.completed(id)).completed_attempt).toBe(1);
    expect(await f.db.all("SELECT 1 FROM processing_attempt_interruptions")).toEqual([]);
    expect(await f.commits()).toEqual([{ value: '"survivor"' }]);
  } finally {
    await f.close();
  }
}, 25_000);

test("the Go bridge rejects an expired lease even before any peer replaces the token", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a", { TEST_WORK_RENEWAL_MS: "30000" });
    const id = await f.submit(a.url);
    const stale = await f.waitForCall(0);
    await f.machines.drain(a.id);
    await f.db.run("UPDATE jobs SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", id);
    stale.resolve("stale");
    await until(async () => (await f.job(id))?.claim_token === null, "the stale Go run to release its lease");
    expect(await f.job(id)).toMatchObject({ status: "processing" });
    expect(await f.commits()).toEqual([]);

    const b = await f.start("b");
    const fresh = await f.waitForCall(1);
    expect(await f.job(id)).toMatchObject({ claimed_by: b.id });
    fresh.resolve("fresh");
    await f.completed(id);
    expect(await f.commits()).toEqual([{ value: '"fresh"' }]);
  } finally {
    await f.close();
  }
}, 25_000);

test("readiness serves repeated requests without querying the installation runtime", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    await f.db.transaction(async (tx) => {
      await tx.run("LOCK TABLE installation_runtime IN ACCESS EXCLUSIVE MODE");

      const replies = await Promise.all(Array.from({ length: 12 }, () =>
        fetch(a.url + "/v1/ready", { signal: AbortSignal.timeout(1_000) })));

      expect(replies.map(({ status }) => status)).toEqual(Array.from({ length: 12 }, () => 200));
    });

    await f.machines.setMaintenance(true);
    await until(async () => (await fetch(a.url + "/v1/ready")).status === 503, "maintenance notification");
    await f.machines.setMaintenance(false);
    await until(async () => (await fetch(a.url + "/v1/ready")).status === 200, "maintenance cleared notification");
  } finally {
    await f.close();
  }
}, 25_000);

test("a remote worker claims extraction and deletion before the fallback poll", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a", { TEST_WORK_POLL_MS: "5000" });
    await f.machines.drain(a.id);
    const b = await f.start("b", { TEST_WORK_POLL_MS: "5000" });
    await until(() => f.listener(b.id), "remote worker listener");
    await Bun.sleep(150);
    const id = await f.submit(a.url);
    const running = await until(async () => f.callCount() ? await f.waitForCall(0) : null, "extraction notification", 2_000);

    expect(await f.job(id)).toMatchObject({ claimed_by: b.id });
    running.resolve("claimed on notification");
    await f.completed(id);
    const response = await fetch(`${a.url}/v1/jobs/${id}`, { method: "DELETE", headers: f.api });

    expect(response.status).toBe(200);
    expect(await f.job(id)).toBeNull();
  } finally {
    await f.close();
  }
}, 25_000);

test("SIGTERM fails readiness while the runtime finishes an upload and delivers live updates", async () => {
  const f = await fixture({ shutdownMs: 5_000 });

  try {
    const a = await f.start("a", { DOCUMENT_EXTRACTION_METRICS_PORT: "0" });
    const id = await f.submit(a.url);
    const running = await f.waitForCall(0);
    const live = await openLive(a.url, f.cookie);
    const upload = await f.startUpload(a.url);

    await until(async () => {
      const metrics = await (await fetch(a.metricsUrl!)).text();

      return metrics.includes("document_extraction_uploads_in_progress 1");
    }, "upload admission");

    const ready = () => fetch(a.url + "/v1/ready");
    expect((await ready()).status).toBe(200);
    const stopped = a.stop();
    await until(async () => (await ready()).status === 503, "SIGTERM readiness failure");
    expect((await fetch(a.url + "/v1/health")).status).toBe(200);
    await until(async () => (await f.machines.list()).find(({ id }) => id === a.id)?.draining ?? false, "the machine drain record");
    const recurring = () => f.db.all("SELECT name, due FROM test_task_claims WHERE machine = $1 ORDER BY name, due", a.id);
    const before = await recurring();
    await f.db.run("UPDATE scheduled_tasks SET next_run_at = clock_timestamp()");

    running.resolve("finished while draining");
    await live.waitFor((event) => event.job?.job_id === id && event.job.status === "completed", "the final event before restart");
    expect(a.exitCode()).toBeNull();

    upload.finish();
    expect(await upload.response).toBe(202);
    expect((await live.closed).code).toBe(1012);
    expect(await stopped).toBe(0);
    expect(await recurring()).toEqual(before);
    expect(f.callCount()).toBe(1);
    expect(await f.machines.list()).toEqual([]);
  } finally {
    await f.close();
  }
}, 25_000);

test("SIGTERM expires an interrupted attempt, preserves its cost, and lets a reconnecting client revalidate", async () => {
  const shutdownMs = 1_250;
  const f = await fixture({ sequential: true, shutdownMs, streamGateway: true });
  const receiptLocked = Promise.withResolvers<void>();
  const unlockReceipt = Promise.withResolvers<void>();
  let receiptLock: Promise<void> | undefined;

  try {
    const a = await f.start("a", { TEST_WORK_LEASE_MS: "60000" });
    await f.machines.drain(a.id);
    const id = await f.submit(a.url);
    await f.db.run("UPDATE jobs SET current_attempt = $2 WHERE id = $1", id, EXTRACTION_MAX_ATTEMPTS - 1);
    await f.db.run("UPDATE machines SET draining = false WHERE id = $1", a.id);
    const held = await f.waitForCall(0);
    const original = await f.job(id);
    expect(original?.claimed_by).toBe(a.id);
    expect(original!.lease_expires_at.getTime() - Date.now()).toBeGreaterThan(30_000);
    const b = await f.start("b");
    const live = await openLive(a.url, f.cookie);
    receiptLock = f.db.transaction(async (tx) => {
      await tx.get("SELECT id FROM model_call_costs WHERE owner_id = $1 FOR UPDATE", id);
      receiptLocked.resolve();
      await unlockReceipt.promise;
    });
    await Promise.race([receiptLocked.promise, receiptLock]);

    const startedAt = performance.now();
    const stopped = a.stop();
    await until(async () => (await fetch(a.url + "/v1/ready")).status === 503, "SIGTERM readiness failure");
    await f.waitForCancellation(0);
    expect(await f.db.get("SELECT claim_token FROM workspace_processing_slots WHERE workspace_id = $1", workspace)).toEqual({
      claim_token: original?.claim_token,
    });
    expect(await createPostgresProcessingLeases(f.db, b.id, leaseMs).claim("job", 1)).toEqual([]);
    expect(f.callCount()).toBe(1);
    unlockReceipt.resolve();
    await receiptLock;

    const retry = await f.waitForCall(1);
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(shutdownMs - 50);
    expect(elapsed).toBeLessThan(4_000);
    expect(await f.job(id)).toMatchObject({ claimed_by: b.id });
    expect(await f.db.all("SELECT owner_id, claim_token, attempt FROM processing_attempt_interruptions")).toEqual([
      { owner_id: id, claim_token: original?.claim_token, attempt: EXTRACTION_MAX_ATTEMPTS },
    ]);
    held.resolve("interrupted");
    expect((await live.closed).code).toBe(1012);
    expect(await stopped).toBe(0);

    // Let the final update land in the gap between connections.
    retry.resolve("recovered");
    expect((await f.completed(id)).completed_attempt).toBe(EXTRACTION_MAX_ATTEMPTS);
    const reconnected = await openLive(b.url, f.cookie);
    const revalidated = await fetch(`${b.url}/v1/jobs/${id}`, { headers: f.api });
    expect(await revalidated.json()).toMatchObject({ job_id: id, status: "completed" });
    expect(await f.db.all("SELECT amount FROM model_call_costs WHERE owner_id = $1 ORDER BY started_at", id)).toEqual([
      { amount: 0.01 }, { amount: 0.02 },
    ]);

    const next = await f.submit(b.url);
    (await f.waitForCall(2)).resolve("live after reconnect");
    await reconnected.waitFor((event) => event.job?.job_id === next && event.job.status === "completed", "the final event after reconnect");
    expect((await f.machines.list()).map(({ id }) => id)).toEqual([b.id]);
  } finally {
    unlockReceipt.resolve();
    await receiptLock;
    await f.close();
  }
}, 25_000);

test("a second SIGTERM exits immediately, leaving the job for lease expiry", async () => {
  const f = await fixture({ shutdownMs: 30_000 });

  try {
    const a = await f.start("a");
    const id = await f.submit(a.url);
    const running = await f.waitForCall(0);
    const b = await f.start("b");
    a.signal("SIGTERM");
    await until(async () => (await fetch(a.url + "/v1/ready")).status === 503, "SIGTERM readiness failure");
    const startedAt = performance.now();
    expect(await a.stop()).toBe(143);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(await f.db.all("SELECT 1 FROM processing_attempt_interruptions")).toEqual([]);
    const retry = await f.waitForCall(1);
    expect(await f.job(id)).toMatchObject({ claimed_by: b.id });
    retry.resolve("resumed after expiry");
    running.resolve("terminated");
    expect((await f.completed(id)).completed_attempt).toBe(1);
  } finally {
    await f.close();
  }
}, 25_000);

test("sequential calls are shared across machines and leave hands off an interrupted attempt", async () => {
  const f = await fixture({ sequential: true, shutdownMs: 2_000 });

  try {
    const a = await f.start("a");
    const first = await f.submit(a.url);
    const held = await f.waitForCall(0);
    const b = await f.start("b");
    const queued = await f.submit(b.url);
    expect(await createPostgresProcessingLeases(f.db, b.id, leaseMs).claim("job", 1)).toEqual([]);
    expect(f.callCount()).toBe(1);
    expect(await f.job(queued)).toMatchObject({ status: "queued", claimed_by: null });

    const departure = a.leave();
    const resumed = await f.waitForCall(1);
    expect(await f.job(first)).toMatchObject({ claimed_by: b.id });
    resumed.resolve("resumed");
    await departure;
    held.resolve("departed");
    expect((await f.completed(first)).completed_attempt).toBe(1);
    const next = await f.waitForCall(2);
    next.resolve("queued");
    await f.completed(queued);
    expect((await f.machines.list()).map(({ id }) => id)).toEqual([b.id]);
    expect(await f.commits()).toEqual([{ value: '"queued"' }, { value: '"resumed"' }]);
  } finally {
    await f.close();
  }
}, 25_000);

test("private metrics expose the same runnable queue across two machines and omit sequentially blocked work", async () => {
  const f = await fixture({ sequential: true });
  const token = crypto.randomUUID();
  const enabled = { DOCUMENT_EXTRACTION_METRICS_PORT: "0" };

  try {
    const a = await f.start("a", { ...enabled, DOCUMENT_EXTRACTION_METRICS_HOST: "0.0.0.0", DOCUMENT_EXTRACTION_METRICS_TOKEN: token });
    const first = await f.submit(a.url);
    const running = await f.waitForCall(0);
    const b = await f.start("b", enabled);
    const waiting = [await f.submit(b.url), await f.submit(b.url)];

    if (!a.metricsUrl || !b.metricsUrl) throw new Error("Expected metrics listeners on both machines.");

    const authorization = { authorization: `Bearer ${token}` };
    const sampleA = new Request(a.metricsUrl, { headers: authorization });
    const sampleB = new Request(b.metricsUrl);

    expect((await fetch(`${a.url}/metrics`, { headers: authorization })).status).toBe(404);
    expect((await fetch(`${b.url}/metrics`)).status).toBe(404);
    expect((await fetch(a.metricsUrl)).status).toBe(401);
    expect((await fetch(a.metricsUrl, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);

    async function scrape(request: Request) {
      const result = await fetch(request);
      expect(result.status).toBe(200);
      expect(result.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      const body = await result.text();
      const samples = body.matchAll(/^document_extraction_(\w+)(\{scope="installation"\})? (\S+)$/gm);
      const installation: Record<string, number> = {};
      const machine: Record<string, number> = {};

      for (const [, name, scope, value] of samples) {
        const gauges = scope ? installation : machine;

        gauges[name] = Number(value);
      }

      return { installation, machine };
    }

    const [blockedA, blockedB] = await Promise.all([scrape(sampleA), scrape(sampleB)]);
    expect(blockedA.installation).toEqual({ runnable_jobs_waiting: 0, oldest_waiting_job_age_seconds: 0, sequential_calls_jobs_held_back: 2 });
    expect(blockedB.installation).toEqual(blockedA.installation);
    expect(blockedA.machine).toMatchObject({ active_jobs: 1, uploads_in_progress: 0, websocket_connections: 0, draining: 0 });
    expect(blockedB.machine.active_jobs).toBe(0);
    expect(blockedA.machine.processing_permits_in_use + blockedA.machine.processing_permits_available).toBe(2);

    // Keep the workers from taking the newly freed slot while both exporters sample it.
    await f.db.transaction(async (tx) => {
      await tx.all("SELECT id FROM jobs WHERE id = ANY($1::text[]) FOR UPDATE", waiting);
      running.resolve("complete");
      await f.completed(first);

      const samples = await until(async () => {
        const pair = await Promise.all([scrape(sampleA), scrape(sampleB)]);

        return pair.every(({ installation }) => installation.runnable_jobs_waiting === 1) ? pair : null;
      }, "both caches to see the released sequential slot");

      for (const { installation } of samples) {
        expect(installation.sequential_calls_jobs_held_back).toBe(1);
        expect(installation.oldest_waiting_job_age_seconds).toBeGreaterThan(0);
      }
    });
  } finally {
    await f.close();
  }
}, 25_000);

test("serial queue age belongs to the due-ordered job that claims the open slot", async () => {
  const f = await fixture({ sequential: true });
  const machine = crypto.randomUUID();

  try {
    await f.machines.register({ id: machine, address: "test", release: "multi-machine-test" });
    await f.db.forWorkspace(workspace).transaction(async (tx) => {
      const work = [
        { id: "first-attempt", created: Date.now() - 3_600_000 },
        { id: "old-retry", created: Date.now() - 3 * 86_400_000 },
      ];

      for (const { id, created } of work) {
        await createPostgresQueuedExtractionJob(tx, {
          jobId: id, templateId: template, templateVersion: 1, sourceFileKey: id, sourceMimeType: "application/pdf",
          sourceName: "test.pdf", sourceFilePageCount: 1, submittedAt: new Date(created).toISOString(),
        });
      }

      await tx.run("UPDATE jobs SET next_retry_at = $1 WHERE id = 'old-retry'", new Date(Date.now() - 2_000).toISOString());
    });
    const snapshot = await readPostgresScalingQueue(f.db);
    const claimed = await createPostgresProcessingLeases(f.db, machine, 10_000).claim("job", 2);

    expect(claimed.map(({ job_id }) => job_id)).toEqual(["first-attempt"]);
    expect(snapshot).toMatchObject({ runnable: 1, held_back: 1 });
    expect(snapshot.oldest_seconds).toBeGreaterThanOrEqual(3_600);
    expect(snapshot.oldest_seconds).toBeLessThan(3_610);
  } finally {
    await f.close();
  }
});

test("a due retry starts even when the machine wall clock is behind PostgreSQL", async () => {
  const f = await fixture();
  const machine = crypto.randomUUID();
  const job = "due-retry";
  const store = createPostgresWorkspaceProductStore(bindPostgresWorkspace(f.pg.pool, workspace));

  try {
    await f.machines.register({ id: machine, address: "test", release: "multi-machine-test" });
    await f.db.forWorkspace(workspace).transaction((tx) => createPostgresQueuedExtractionJob(tx, {
      jobId: job, templateId: template, templateVersion: 1, sourceFileKey: "source", sourceMimeType: "application/pdf",
      sourceName: "test.pdf", sourceFilePageCount: 1, submittedAt: new Date().toISOString(),
    }));
    await f.db.run("UPDATE jobs SET current_attempt = 1, next_retry_at = $2 WHERE id = $1", job, new Date(Date.now() - 5_000).toISOString());
    const [claimed] = await createPostgresProcessingLeases(f.db, machine, 10_000).claim("job", 1);

    if (!claimed) throw new Error("Could not claim the due retry");
    const behind = new Date(Date.now() - 86_400_000).toISOString();
    expect(await store.claimExtractionJobForProcessing({
      jobId: job, attempt: 2, claimedAt: behind, claimToken: claimed.claim_token,
    })).toMatchObject({ job_id: job });
  } finally {
    await store.close();
    await f.close();
  }
});

test("consecutive releases claim jobs, deliver live updates and erase Documents on a shared expanded schema", async () => {
  const older = "v4.9.0 (older)";
  const next = "v4.10.0 (next)";
  const newest = "v4.10.1 (newest)";

  const expand: RollingPostgresMigration = {
    version: 26, kind: "expand", statements: ["ALTER TABLE jobs ADD COLUMN future_detail text"],
  };

  const f = await fixture({ release: older });

  try {
    await f.db.run(`
      CREATE TABLE test_deletion_claims (document_id text, machine_id uuid);
      CREATE FUNCTION test_deletion_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.claimed_by IS NOT NULL AND NEW.claimed_by IS DISTINCT FROM OLD.claimed_by THEN
          INSERT INTO test_deletion_claims VALUES (NEW.id, NEW.claimed_by);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_deletion_claimed AFTER UPDATE ON document_deletion_jobs
        FOR EACH ROW EXECUTE FUNCTION test_deletion_claim();
    `);

    const a = await f.start("older");

    await f.migrate({ release: next, previousRelease: older }, [expand]);
    await f.migrate({ release: next, previousRelease: older }, [expand]);
    expect(await f.machines.compatibility()).toEqual({ schema_release: next, oldest_supported_release: older });
    expect((await fetch(a.url + "/v1/ready")).status).toBe(200);

    const first = await f.submit(a.url);
    const firstCall = await f.waitForCall(0);
    expect(await f.job(first)).toMatchObject({
      claimed_by: a.id, claim_token: expect.any(String), lease_expires_at: expect.any(Date), status: "processing",
    });

    const b = await f.start("next", { DOCUMENT_EXTRACTION_RELEASE: next });
    expect((await fetch(b.url + "/v1/ready")).status).toBe(200);
    await Promise.all([until(() => f.listener(a.id), "the previous release listener"), until(() => f.listener(b.id), "the next release listener")]);
    const [liveA, liveB] = await Promise.all([openLive(a.url, f.cookie), openLive(b.url, f.cookie)]);

    const completed = (id: string) => (event: LiveEvent) => event.type === "extraction_job_lifecycle" &&
      event.job?.job_id === id && event.job.status === "completed";

    await f.db.run("SELECT pg_notify($1, $2)", eventChannels.model, JSON.stringify({
      workspaceId: workspace, futureContext: { release: next },
    }));
    await liveA.waitFor((event) => event.type === "workspace_context_invalidated", "an event with an additional field");

    firstCall.resolve("completed by the previous release");
    await liveB.waitFor(completed(first), "the next release to receive the previous release's completion event");

    async function erase(url: string, id: string, worker: string) {
      const response = await fetch(url + `/v1/jobs/${id}`, { method: "DELETE", headers: f.api });

      expect([200, 202]).toContain(response.status);
      expect(await response.json()).toEqual({ deleted: true, job_id: id });
      await until(async () => !await f.job(id), "the Document erasure");
      expect(await f.db.get("SELECT machine_id FROM test_deletion_claims WHERE document_id = $1", id))
        .toEqual({ machine_id: worker });
    }

    await f.machines.drain(b.id);
    await erase(b.url, first, a.id);
    await liveB.waitFor((event) => event.type === "extraction_jobs_revalidate", "the next release's deletion update");

    await f.db.run("UPDATE machines SET draining = (id = $1)", a.id);
    const second = await f.submit(a.url);
    const secondCall = await f.waitForCall(1);
    expect(await f.job(second)).toMatchObject({ claimed_by: b.id, status: "processing" });
    secondCall.resolve("completed by the next release");
    await liveA.waitFor(completed(second), "the previous release to receive the next release's completion event");
    await erase(a.url, second, b.id);

    await f.db.run("UPDATE machines SET draining = false");
    await f.migrate({ release: newest, previousRelease: next }, [expand]);
    expect((await fetch(b.url + "/v1/ready")).status).toBe(200);
    const status = await b.manage("status");

    expect(status).toContain(`Schema release ${newest}`);
    expect(status).toContain(`Also supports ${next}`);
    expect(status).toContain(`${older} (1 machine)`);
    expect(status).toContain(`${next} (1 machine)`);
    expect(status).toContain("outside the supported release range fail readiness");
    expect(status).toContain("update this machine");

    const stale = await until(async () => {
      const response = await fetch(a.url + "/v1/ready");

      return response.status === 503 ? response : null;
    }, "release compatibility notification");

    expect(stale.status).toBe(503);
    expect(await stale.json()).toMatchObject({ error: { code: "release_mismatch" } });
    await expect(f.migrate({ release: next, previousRelease: older }, [expand])).rejects.toThrow("schema is newer");
    expect(await f.machines.compatibility()).toEqual({ schema_release: newest, oldest_supported_release: next });
  } finally {
    await f.close();
  }
}, 25_000);

test("migrations never admit a skipped release or a different revision of the predecessor", async () => {
  const f = await fixture({ release: "v4.8.0 (installed)" });

  try {
    await f.migrate({ release: "v4.9.0 (next)", previousRelease: "v4.8.0 (other-revision)" });
    expect(await f.machines.compatibility()).toEqual({ schema_release: "v4.9.0 (next)", oldest_supported_release: null });

    await f.migrate({ release: "v4.11.0 (latest)", previousRelease: "v4.10.0 (skipped)" });
    await expect(f.migrate({ release: "development" })).rejects.toThrow("newer stable release");
    expect(await f.machines.compatibility()).toEqual({ schema_release: "v4.11.0 (latest)", oldest_supported_release: null });
  } finally {
    await f.close();
  }
});

async function recordScheduledTaskPolls(db: PostgresDatabase) {
  await db.run(`
    CREATE TABLE test_task_polls (machine text NOT NULL);
    CREATE FUNCTION test_task_poll() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      -- The scheduler's claim UPDATE fires this trigger even if no task was claimed.
      IF current_query() LIKE 'UPDATE scheduled_tasks t SET claimed_by%' THEN
        INSERT INTO test_task_polls VALUES (current_setting('application_name'));
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER test_task_polled AFTER UPDATE ON scheduled_tasks FOR EACH STATEMENT EXECUTE FUNCTION test_task_poll();
  `);

  return async (machineId: string) => (await db.get<{ polls: number }>(
    "SELECT count(*)::int AS polls FROM test_task_polls WHERE machine = $1", `de-machine:${machineId}`,
  ))?.polls ?? 0;
}

test("recurring tasks survive peer loss and respect maintenance and release readiness", async () => {
  const f = await fixture();
  const names = ["cost-projection", "deferred-object-deletes", "evaluation-library", "expired-rows", "original-moves", "rate-limit-expiry", "retained-objects", "source-retention", "source-staging", "stale-machines"];
  const claimedBy = (id: string) => f.db.all<{ name: string }>("SELECT DISTINCT name FROM test_task_claims WHERE machine = $1 ORDER BY name", id);

  try {
    const polls = await recordScheduledTaskPolls(f.db);
    await f.db.run("INSERT INTO request_rate_limits VALUES ('auth', 'expired', 3, clock_timestamp() - interval '1 second')");
    const a = await f.start("a");
    await until(async () => (await claimedBy(a.id)).length === names.length, "all recurring tasks to start");
    await until(async () => !await f.db.get("SELECT 1 FROM request_rate_limits WHERE bucket_key = 'expired'"), "rate-limit row expiry");
    const completedAt = new Date().toISOString();
    await f.db.run(`INSERT INTO source_files (workspace_id, key, job_id, mime_type, created_at)
      VALUES ('workspace_spare', 'dormant/source.pdf', 'dormant', 'application/pdf', $1)`, completedAt);
    await f.db.run(`INSERT INTO jobs (workspace_id, id, status, source_file_key, source_mime_type, created_at, updated_at)
      VALUES ('workspace_spare', 'dormant', 'completed', 'dormant/source.pdf', 'application/pdf', $1, $1)`, completedAt);
    await until(() => f.db.get("SELECT 1 FROM cost_uploads WHERE workspace_id = 'workspace_spare' AND id = 'dormant'"),
      "cost projection of a Workspace with no store requests");
    expect(await f.db.get("SELECT 1 FROM cost_dirty WHERE workspace_id = 'workspace_spare'")).toBeNull();
    const b = await f.start("b");
    await a.stop("SIGKILL");

    const claimed = await until(async () => {
      const tasks = await claimedBy(b.id);

      return tasks.length === names.length ? tasks : null;
    }, "the surviving machine to claim all tasks");

    expect(claimed.map(({ name }) => name)).toEqual(names);

    const mismatch = await f.start("different-release", {
      DOCUMENT_EXTRACTION_RELEASE: "different",
      DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS: "12000",
    });

    expect((await f.machines.list()).find(({ id }) => id === mismatch.id)?.update_required).toBe(true);
    expect((await fetch(b.url + "/v1/ready")).status).toBe(200);
    const status = await b.manage("status");
    expect(status).toContain(a.id);
    expect(status).toContain(b.id);
    expect(status).toContain(mismatch.id);
    expect(status).toContain("update this machine");

    const notReady = await fetch(mismatch.url + "/v1/ready");
    expect(notReady.status).toBe(503);
    expect(await notReady.json()).toMatchObject({ error: { code: "release_mismatch" } });
    expect(await until(async () => mismatch.exitCode(), "the mismatched machine to drain")).toBe(0);
    await b.manage("remove-machine", a.id);
    expect((await f.machines.list()).some(({ id }) => id === a.id)).toBe(false);

    await f.machines.setMaintenance(true);

    const ready = await until(async () => {
      const response = await fetch(b.url + "/v1/ready");

      return response.status === 503 ? response : null;
    }, "maintenance notification");

    expect(ready.status).toBe(503);
    const write = await fetch(b.url + "/v1/extract", { method: "POST", headers: f.api });
    expect(write.status).toBe(503);
    expect(write.headers.get("retry-after")).toBe("15");
    expect(await write.json()).toMatchObject({ error: { code: "maintenance" } });

    const search = await fetch(b.url + "/v1/jobs/search", {
      method: "POST",
      headers: { ...f.api, "content-type": "application/json" },
      body: JSON.stringify({ filter: {} }),
    });

    expect(search.status).toBe(200);
    expect(await (await fetch(b.url + "/v1/config")).json()).toMatchObject({ maintenance: true });
    await f.db.run("UPDATE scheduled_tasks SET next_run_at = clock_timestamp()");
    const during = await f.db.get("SELECT COUNT(*) AS runs FROM test_task_claims");
    const polled = await polls(b.id);
    await until(async () => await polls(b.id) > polled, "the machine to poll due tasks during maintenance");
    expect(await f.db.get("SELECT COUNT(*) AS runs FROM test_task_claims")).toEqual(during);
  } finally {
    await f.close();
  }
}, 25_000);

for (const loss of ["machine_unavailable", "release_mismatch"] as const) {
  test(`a running machine rejects submissions and drains after ${loss}`, async () => {
    const f = await fixture();

    try {
      const a = await f.start("a");
      expect((await fetch(a.url + "/v1/ready")).status).toBe(200);
      const live = await openLive(a.url, f.cookie);

      if (loss === "machine_unavailable") await f.machines.remove(a.id);
      else await f.db.run("UPDATE installation_runtime SET schema_release = 'different'");

      await until(async () => (await fetch(a.url + "/v1/ready")).status === 503, "readiness notification");
      const response = await f.submitRequest(a.url);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("15");
      expect(await response.json()).toMatchObject({ error: { code: loss } });
      expect(await f.db.get("SELECT 1 FROM jobs")).toBeNull();
      await live.closed;
      expect(await until(async () => a.exitCode(), "the invalid machine to drain")).toBe(0);
    } finally {
      await f.close();
    }
  }, 25_000);
}

test("an idle machine drains when its heartbeat discovers its registration was removed", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    await f.machines.remove(a.id);
    expect(await until(async () => a.exitCode(), "the heartbeat to discover removal", 20_000)).toBe(0);
  } finally {
    await f.close();
  }
}, 25_000);

test("deletion rechecks a processing lease renewed before the deletion intent was visible", async () => {
  const f = await fixture();
  const machine = crypto.randomUUID();
  const job = "renewing";
  const token = crypto.randomUUID();
  const reader = await f.pg.pool.connect();
  const observer = await f.pg.pool.connect();

  try {
    await f.machines.register({ id: machine, address: "test", release: "multi-machine-test" });
    await f.db.forWorkspace(workspace).transaction((tx) => createPostgresQueuedExtractionJob(tx, {
      jobId: job, templateId: template, templateVersion: 1, sourceFileKey: "source", sourceMimeType: "application/pdf",
      sourceName: "test.pdf", sourceFilePageCount: 1, submittedAt: new Date().toISOString(),
    }));
    await f.db.run(`UPDATE jobs SET claimed_by = $2, claim_token = $3,
      lease_expires_at = clock_timestamp() + interval '300 milliseconds' WHERE id = $1`, job, machine, token);
    const deletion = createPostgresDeletionJobs(postgresDatabase(reader), machine, 10_000);
    const observations = postgresDatabase(observer);
    const { rows: [connection] } = await reader.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

    if (!connection) throw new Error("Missing deletion connection");
    let claim: ReturnType<typeof deletion.claim> | undefined;

    await f.db.transaction(async (tx) => {
      const leases = createPostgresProcessingLeases(tx, machine, 10_000);
      expect((await leases.renew([token])).has(token)).toBe(true);
      await observations.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at) VALUES ($1, '')", workspace);
      await until(() => observations.get("SELECT 1 FROM jobs WHERE id = $1 AND lease_expires_at <= clock_timestamp()", job), "old lease expiry");
      let finished = false;
      await reader.query("BEGIN");
      claim = deletion.claim("workspace").finally(() => { finished = true; });
      await until(async () => finished || await observations.get(
        "SELECT 1 WHERE cardinality(pg_blocking_pids($1)) > 0", connection.pid,
      ), "deletion to finish or wait for renewal");
    });

    expect(await claim).toBeNull();
  } finally {
    await reader.query("ROLLBACK");
    reader.release();
    observer.release();
    await f.close();
  }
});

test("sequential claim release and renewal take the processing row before the slot", async () => {
  const f = await fixture({ sequential: true });
  const machine = crypto.randomUUID();
  const reader = await f.pg.pool.connect();

  try {
    await f.machines.register({ id: machine, address: "test", release: "multi-machine-test" });
    await f.db.forWorkspace(workspace).transaction((tx) => createPostgresQueuedExtractionJob(tx, {
      jobId: "releasing", templateId: template, templateVersion: 1, sourceFileKey: "source", sourceMimeType: "application/pdf",
      sourceName: "test.pdf", sourceFilePageCount: 1, submittedAt: new Date().toISOString(),
    }));
    const leases = createPostgresProcessingLeases(f.db, machine, 10_000);
    const [claimed] = await leases.claim("job", 1);

    if (!claimed) throw new Error("Could not claim the sequential job");
    const { rows: [connection] } = await reader.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

    if (!connection) throw new Error("Missing renewal connection");
    const concurrent = createPostgresProcessingLeases(postgresDatabase(reader), machine, 10_000);
    let renewed: ReturnType<typeof concurrent.renew> | undefined;

    await reader.query("BEGIN");
    await f.db.transaction(async (tx) => {
      await tx.get("SELECT 1 FROM jobs WHERE id = $1 FOR NO KEY UPDATE", claimed.job_id);
      renewed = concurrent.renew([claimed.claim_token]).finally(async () => { await reader.query("ROLLBACK"); });
      void renewed.catch(() => {});
      await until(() => tx.get("SELECT 1 WHERE cardinality(pg_blocking_pids($1)) > 0", connection.pid), "renewal to wait on the job");
      await leases.release(claimed);
    });
    expect((await renewed)?.has(claimed.claim_token)).toBe(false);
    expect(await f.db.get("SELECT 1 FROM workspace_processing_slots WHERE workspace_id = $1", workspace)).toBeNull();

    const [next] = await leases.claim("job", 1);

    if (!next) throw new Error("Could not reclaim the sequential job");
    await f.db.run(`
      CREATE SEQUENCE release_attempt;
      CREATE FUNCTION fail_first_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('release_attempt') = 1 THEN RAISE serialization_failure; END IF;
        RETURN OLD;
      END $$;
      CREATE TRIGGER fail_first_release BEFORE DELETE ON workspace_processing_slots
        FOR EACH ROW EXECUTE FUNCTION fail_first_release();
    `);
    await leases.release(next);
    expect(await f.job(next.job_id)).toMatchObject({ claim_token: null, status: "queued" });
    expect(await f.db.get("SELECT 1 FROM workspace_processing_slots WHERE workspace_id = $1", workspace)).toBeNull();
  } finally {
    reader.release();
    await f.close();
  }
});

test("failed processing renewals cancel the Go model request before takeover", async () => {
  const f = await fixture({ sequential: true });

  try {
    await f.db.run(`
      CREATE FUNCTION fail_processing_renewal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.claim_token = OLD.claim_token AND NEW.lease_expires_at > OLD.lease_expires_at THEN
          RAISE EXCEPTION 'injected processing renewal failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_processing_renewal BEFORE UPDATE ON jobs
        FOR EACH ROW EXECUTE FUNCTION fail_processing_renewal();
    `);
    const a = await f.start("a");
    const id = await f.submit(a.url);
    await f.waitForCall(0);
    const started = performance.now();

    const lease = await f.db.get<{ remaining: number }>(
      "SELECT EXTRACT(epoch FROM (lease_expires_at - clock_timestamp()))::double precision * 1000 AS remaining FROM jobs WHERE id = $1", id,
    );

    if (!lease) throw new Error("Missing initial processing lease");
    const cancelled = await f.waitForCancellation(0);
    expect(cancelled - started).toBeLessThan(lease.remaining);
  } finally {
    await f.close();
  }
}, 15_000);

test("Workspace deletion cannot transfer ownership during a destructive database batch", async () => {
  const f = await fixture();
  const blocker = await f.pg.pool.connect();
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  let erasing: Promise<void> | undefined;

  try {
    await f.machines.register({ id: first, address: "first", release: "multi-machine-test" });
    await f.machines.register({ id: second, address: "second", release: "multi-machine-test" });
    await f.db.run("CREATE TABLE test_workspace_erasure (workspace_id text)");
    await f.db.run("INSERT INTO test_workspace_erasure VALUES ($1)", workspace);
    await f.db.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at) VALUES ($1, '')", workspace);
    await blocker.query("BEGIN; LOCK TABLE test_workspace_erasure IN SHARE MODE");
    const jobs = createPostgresDeletionJobs(f.db, first, 500);
    const replacement = createPostgresDeletionJobs(f.db, second, 10_000);
    const claim = await jobs.claim("workspace");

    if (!claim) throw new Error("Could not claim Workspace erasure");
    const lease = { claimToken: claim.claim_token };
    erasing = erasePostgresWorkspaceRows(f.pg.url, workspace, ["test_workspace_erasure"], lease);
    void erasing.catch(() => {});
    await until(() => f.db.get(
      "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
      '%DELETE FROM "test_workspace_erasure"%',
    ), "Workspace erasure to block on the table");
    await until(() => f.db.get(
      "SELECT 1 FROM workspace_deletion_intents WHERE workspace_id = $1 AND lease_expires_at <= clock_timestamp()", workspace,
    ), "first deletion lease expiry");
    expect(await replacement.claim("workspace")).toBeNull();
    await blocker.query("COMMIT");
    await expect(erasing).rejects.toThrow("Workspace deletion lease expired or was transferred");
    const successor = await replacement.claim("workspace");

    if (!successor) throw new Error("Could not reclaim Workspace erasure");
    expect(successor.workspace_id).toBe(workspace);
    await erasePostgresWorkspaceRows(f.pg.url, workspace, ["test_workspace_erasure"], { claimToken: successor.claim_token });
    expect(await f.db.get("SELECT 1 FROM test_workspace_erasure")).toBeNull();
    await f.db.run("INSERT INTO test_workspace_erasure VALUES ($1)", workspace);
    await expect(erasePostgresWorkspaceRows(f.pg.url, workspace, ["test_workspace_erasure"], lease))
      .rejects.toThrow("Workspace deletion lease expired or was transferred");
    expect(await f.db.get("SELECT 1 FROM test_workspace_erasure")).not.toBeNull();
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await erasing?.catch(() => {});
    await f.close();
  }
});

test("Workspace vacuum resumes across machines after deleting all rows and skips completed and unaffected tables", async () => {
  const f = await fixture();
  const blocker = await f.pg.pool.connect();
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const abort = new AbortController();
  const tables = ["test_vacuum_first", "test_vacuum_blocked", "test_vacuum_later", "test_vacuum_unaffected"];
  let erasing: Promise<void> | undefined;

  try {
    await f.machines.register({ id: first, address: "first", release: "multi-machine-test" });
    await f.machines.register({ id: second, address: "second", release: "multi-machine-test" });

    for (const table of tables) await f.db.run(`CREATE TABLE ${table} (workspace_id text)`);

    for (const table of tables.slice(0, 3)) await f.db.run(`INSERT INTO ${table} VALUES ($1)`, workspace);

    await f.db.run("INSERT INTO test_vacuum_unaffected VALUES ('other')");
    await f.db.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at) VALUES ($1, '')", workspace);
    await blocker.query("BEGIN; LOCK TABLE test_vacuum_blocked IN SHARE UPDATE EXCLUSIVE MODE");

    const jobs = createPostgresDeletionJobs(f.db, first, 60_000);
    const claim = await jobs.claim("workspace");

    if (!claim) throw new Error("Could not claim Workspace erasure");

    erasing = erasePostgresWorkspaceRows(f.pg.url, workspace, tables, { claimToken: claim.claim_token, signal: abort.signal });
    void erasing.catch(() => {});

    const vacuumWaiting = () => f.db.get(
      "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query = 'VACUUM \"test_vacuum_blocked\"'",
    );

    await until(vacuumWaiting, "VACUUM to wait for a conflicting lock");
    expect(await f.db.get("SELECT 1 FROM test_vacuum_later")).toBeNull();

    const readProgress = () => f.db.get(`
      SELECT database_rows_erased, pending_vacuum_tables FROM workspace_deletion_intents WHERE workspace_id = $1
    `, workspace);

    expect(await readProgress()).toEqual({
      database_rows_erased: true, pending_vacuum_tables: ["test_vacuum_blocked", "test_vacuum_later"],
    });
    await Bun.sleep(10_100);
    expect(await vacuumWaiting()).not.toBeNull();
    abort.abort(new Error("Maintenance interrupted"));
    await expect(erasing).rejects.toThrow("Maintenance interrupted");
    await jobs.retry(claim, 0);

    // A retry would block if it vacuumed either of these tables again.
    await blocker.query("COMMIT; BEGIN; LOCK TABLE test_vacuum_first, test_vacuum_unaffected IN SHARE UPDATE EXCLUSIVE MODE");
    const successor = await createPostgresDeletionJobs(f.db, second, 60_000).claim("workspace");

    if (!successor) throw new Error("Could not reclaim Workspace erasure");
    await erasePostgresWorkspaceRows(f.pg.url, workspace, tables, { claimToken: successor.claim_token });
    expect(await readProgress()).toEqual({ database_rows_erased: true, pending_vacuum_tables: [] });
    expect(await f.db.get("SELECT workspace_id FROM test_vacuum_unaffected")).toEqual({ workspace_id: "other" });
  } finally {
    abort.abort();
    await blocker.query("ROLLBACK");
    blocker.release();
    await erasing?.catch(() => {});
    await f.close();
  }
}, 25_000);

test("a leased Workspace deletion resumes on a different machine after interruption", async () => {
  const f = await fixture();
  const lock = await f.pg.pool.connect();

  try {
    const a = await f.start("a");
    await f.db.run(
      `INSERT INTO workspace_processing_slots (workspace_id, claimed_by, claim_token, lease_expires_at)
       VALUES ($1, $2, gen_random_uuid(), clock_timestamp() - interval '1 second')`,
      workspace, a.id,
    );
    await lock.query("BEGIN; LOCK TABLE product_analytics IN SHARE MODE");

    const requested = await fetch(a.url + `/v1/workspaces/${workspace}`, {
      method: "DELETE", headers: { cookie: f.cookie, origin: a.url },
    });

    expect(requested.status).toBe(200);

    const intent = () => f.db.get<{ claimed_by: string; cleanup_phase: string }>(
      "SELECT claimed_by, cleanup_phase FROM workspace_deletion_intents WHERE workspace_id = $1", workspace,
    );

    await until(async () => {
      const current = await intent();

      return current?.claimed_by === a.id && current.cleanup_phase === "database";
    }, "first Workspace erasure claim to persist completion of Source cleanup");
    await a.stop("SIGKILL");
    const b = await f.start("b");
    await until(async () => (await intent())?.claimed_by === b.id, "Workspace erasure takeover");
    expect(await intent()).toMatchObject({ cleanup_phase: "database" });
    await lock.query("COMMIT");
    // The successor runs all fenced database deletes and VACUUMs. Give that I/O
    // its own budget, while keeping the short takeover deadline above.
    await until(async () => !await intent(), "Workspace erasure completion", 18_000);
    expect(await f.db.get("SELECT 1 FROM workspace_model_configuration WHERE workspace_id = $1", workspace)).toBeNull();
    expect(await f.db.get("SELECT 1 FROM workspace_processing_slots WHERE workspace_id = $1", workspace)).toBeNull();
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await f.close();
  }
}, 25_000);

test("Document deletion waits for a live lease and resumes after the holder is killed", async () => {
  const f = await fixture({ sequential: true });
  const lock = await f.pg.pool.connect();

  try {
    const a = await f.start("a", { TEST_WORK_LEASE_MS: "8000" });
    const id = await f.submit(a.url);
    const held = await f.waitForCall(0);
    const b = await f.start("b");
    await lock.query("BEGIN");
    await lock.query("SELECT workspace_id FROM workspace_processing_slots WHERE workspace_id = $1 FOR UPDATE", [workspace]);
    const { rows: [blocker] } = await lock.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

    if (!blocker) throw new Error("Missing slot lock connection");

    // Renewal already holds the job row when it waits on the sequential slot.
    const renewal = await until(() => f.db.get<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity WHERE query LIKE 'SELECT workspace_id FROM workspace_processing_slots%'
       AND $1 = ANY(pg_blocking_pids(pid))`, blocker.pid,
    ), "A's renewal to hold the job row and wait on the slot");

    a.pause();
    await lock.query("COMMIT");
    await until(() => f.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'idle in transaction'", renewal.pid),
      "the frozen renewal to go idle with the job locked");

    const deleting = fetch(b.url + `/v1/jobs/${id}`, {
      method: "DELETE", headers: f.api, signal: AbortSignal.timeout(6_500),
    });

    void deleting.catch(() => {});
    await until(() => f.db.get(
      "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", renewal.pid,
    ), "B's DELETE to wait on A's PostgreSQL row lock");
    const response = await deleting;
    expect(response.status).toBe(202);
    expect(await f.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1", renewal.pid)).toBeNull();
    expect((await fetch(b.url + `/v1/jobs/${id}`, { headers: f.api })).status).toBe(404);
    expect(await f.job(id)).toMatchObject({ claimed_by: a.id, status: "processing" });
    expect(await f.db.get("SELECT claimed_by FROM document_deletion_jobs WHERE id = $1", id)).toEqual({ claimed_by: null });
    await a.stop("SIGKILL");
    await until(async () => !await f.job(id), "Document erasure after the processing lease expires");
    held.resolve("deleted");
    expect(await f.db.get("SELECT 1 FROM document_deletion_jobs WHERE id = $1", id)).toBeNull();
    expect(await f.commits()).toEqual([]);
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await f.close();
  }
}, 25_000);

test("Document deletion returns a retryable response while a PostgreSQL row stays locked", async () => {
  const f = await fixture();
  const lock = await f.pg.pool.connect();

  try {
    const machine = await f.start("a");
    const id = await f.submit(machine.url);
    const gateway = await f.waitForCall(0);
    gateway.resolve("processed");
    await f.completed(id);
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM jobs WHERE id = $1 FOR NO KEY UPDATE", [id]);

    const remove = () => fetch(machine.url + `/v1/jobs/${id}`, {
      method: "DELETE", headers: f.api, signal: AbortSignal.timeout(6_500),
    });

    const busy = await remove();

    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect(await busy.json()).toMatchObject({ error: { code: "workspace_product_store_busy" } });
    expect(await f.db.get("SELECT 1 FROM document_deletion_jobs WHERE id = $1", id)).toBeNull();

    await lock.query("COMMIT");
    expect((await remove()).status).toBe(200);
    expect(await f.job(id)).toBeNull();
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await f.close();
  }
}, 25_000);

test("Workspace deletion clears another machine's Source cache and startup clears entries left offline", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    await until(() => f.listener(a.id), "A's PostgreSQL listener");
    const first = await f.submit(a.url);
    await f.waitForCall(0);
    expect(await a.cachedSources()).toHaveLength(1);
    await f.machines.drain(a.id);

    const offline = await f.start("offline");
    const second = await f.submit(offline.url);
    await f.waitForCall(1);
    const offlineEntries = await offline.cachedSources();
    expect(offlineEntries).toHaveLength(1);
    await offline.stop("SIGKILL");

    const b = await f.start("b");

    const response = await fetch(b.url + `/v1/workspaces/${workspace}`, {
      method: "DELETE", headers: { cookie: f.cookie, origin: b.url },
    });

    expect(response.status).toBe(200);
    await until(async () => !await f.db.get(
      "SELECT 1 FROM workspace_deletion_intents WHERE workspace_id = $1", workspace,
    ), "Workspace erasure", 18_000);
    expect(await f.job(first)).toBeNull();
    expect(await f.job(second)).toBeNull();
    await until(async () => (await a.cachedSources()).length === 0, "A's Source cache erasure");
    expect(await offline.cachedSources()).toEqual(offlineEntries);

    const restarted = await f.start("offline");
    expect(await restarted.cachedSources()).toEqual([]);
  } finally {
    await f.close();
  }
}, 35_000);

test("Document deletion clears the Source cache of a different machine", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    await until(() => f.listener(a.id), "A's PostgreSQL listener");
    const id = await f.submit(a.url);
    await f.waitForCall(0);
    expect(await a.cachedSources()).toHaveLength(1);
    await f.machines.drain(a.id);

    const b = await f.start("b");
    const response = await fetch(b.url + `/v1/jobs/${id}`, { method: "DELETE", headers: f.api });
    expect(response.ok).toBe(true);
    await until(async () => !await f.job(id), "Document erasure");
    await until(async () => (await a.cachedSources()).length === 0, "A's Source cache erasure");
    expect(await f.commits()).toEqual([]);
  } finally {
    await f.close();
  }
}, 25_000);

test("a job submitted through A and completed on B updates A's Workspace socket", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    const b = await f.start("b");
    await f.machines.drain(a.id);
    await until(() => f.listener(a.id), "A's PostgreSQL listener");
    const live = await openLive(a.url, f.cookie);
    const id = await f.submit(a.url);
    const gateway = await f.waitForCall(0);
    expect(await f.job(id)).toMatchObject({ claimed_by: b.id });
    gateway.resolve("completed on B");

    await live.waitFor((event) => event.type === "extraction_job_lifecycle" &&
      event.job?.job_id === id && event.job.status === "completed", "A's completed-job update");
  } finally {
    await f.close();
  }
}, 25_000);

test("revoking Workspace membership on A closes the member's sockets on A and B", async () => {
  const f = await fixture();

  try {
    const member = await f.signUp("removed-member@example.test");
    await f.db.run("INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'member', $3)",
      workspace, member.id, new Date().toISOString());
    const a = await f.start("a");
    const b = await f.start("b");
    await Promise.all([until(() => f.listener(a.id), "A's listener"), until(() => f.listener(b.id), "B's listener")]);
    const sockets = await Promise.all([openLive(a.url, member.cookie), openLive(b.url, member.cookie)]);

    const response = await fetch(a.url + `/v1/workspaces/${workspace}/users/${member.id}`, {
      method: "POST",
      headers: { cookie: f.cookie, origin: a.url, "content-type": "application/json" },
      body: JSON.stringify({ action: "remove_user" }),
    });

    expect(response.status).toBe(200);
    expect((await Promise.all(sockets.map((live) => live.closed))).map((event) => event.code)).toEqual([1008, 1008]);
  } finally {
    await f.close();
  }
}, 25_000);

test("deleting a Workspace on A cancels B's running job before its next lease renewal", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    await f.machines.drain(a.id);
    const b = await f.start("b", { TEST_WORK_LEASE_MS: "20000", TEST_WORK_RENEWAL_MS: "15000" });
    await until(() => f.listener(b.id), "B's PostgreSQL listener");
    const id = await f.submit(a.url);
    await f.waitForCall(0);
    expect(await f.job(id)).toMatchObject({ claimed_by: b.id, status: "processing" });

    const response = await fetch(a.url + `/v1/workspaces/${workspace}`, {
      method: "DELETE", headers: { cookie: f.cookie, origin: a.url },
    });

    expect(response.status).toBe(200);
    await until(async () => !await f.job(id), "Workspace erasure after B releases its running job");
    expect(await f.commits()).toEqual([]);
  } finally {
    await f.close();
  }
}, 25_000);

test("LISTEN loss and reconnection tell an open socket to recover a missed final job state over HTTP", async () => {
  const state = await mkdtemp(join(tmpdir(), "document-extraction-listener-"));

  try {
    const local = readLocalConfiguration({ environment: {
      ...await managedServiceSettings(state, ["postgres"]), DOCUMENT_EXTRACTION_STATE_DIR: state,
    } });

    if (!local.postgresUrl) throw new Error("PostgreSQL listener fixture is missing its URL.");
    await startManagedServices(local, configuration.serviceBinaryDirectory);
    const f = await fixture({ postgresUrl: local.postgresUrl });

    try {
      const a = await f.start("a");
      const b = await f.start("b");
      await f.machines.drain(a.id);
      const listener = await until(() => f.listener(a.id), "A's PostgreSQL listener");
      const live = await openLive(a.url, f.cookie);
      const id = await f.submit(a.url);
      const gateway = await f.waitForCall(0);
      expect(await f.job(id)).toMatchObject({ claimed_by: b.id });
      expect(await a.cachedSources()).toHaveLength(1);
      await live.waitFor((event) => event.job?.job_id === id && event.job.status === "processing", "an active job update");
      live.events.length = 0;

      // Hold A between disconnection and retry so B commits while A cannot LISTEN.
      const resume = a.pause();

      try {
        expect(await f.terminateListener(listener.pid)).toEqual({ terminated: true });
        await until(async () => !await f.listener(a.id), "the terminated listener to disconnect");
        gateway.resolve("completed during the gap");
        await f.completed(id);
      } finally {
        resume();
      }

      await live.waitFor((event) => event.type === "workspace_live_revalidate", "A's revalidation message");
      await until(async () => (await a.cachedSources()).length === 0, "A's Source cache reset after reconnecting");
      expect(live.events.some((event) => event.job?.status === "completed")).toBe(false);
      const recovered = await fetch(a.url + `/v1/jobs/${id}`, { headers: f.api });
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ job_id: id, status: "completed" });
    } finally {
      await f.close();
    }
  } finally {
    await stopManagedServices(state, ["postgres"]);
    await rm(state, { recursive: true, force: true });
  }
}, 25_000);

async function mcpToken(url: string, cookie: string, scope = "workspace:read") {
  const callback = "https://client.example/callback";
  const resource = authOrigin + "/mcp";
  const publicHeaders = { origin: authOrigin, host: new URL(authOrigin).host };
  const headers = { ...publicHeaders, cookie };
  const jsonHeaders = { ...headers, "content-type": "application/json" };

  const registered = await fetch(url + "/api/auth/oauth2/register", {
    method: "POST", headers: { ...publicHeaders, "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Rate limit test", redirect_uris: [callback],
      token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  });

  expect(registered.status, await registered.clone().text()).toBe(201);
  const { client_id } = z.object({ client_id: z.string() }).parse(await registered.json());
  const verifier = randomBytes(32).toString("base64url");

  const query = new URLSearchParams({
    client_id, redirect_uri: callback, response_type: "code", scope, state: "multi-machine-test",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource,
  });

  const authorization = await fetch(url + `/api/auth/oauth2/authorize?${query}`, { headers, redirect: "manual" });
  expect(authorization.status).toBe(302);
  const oauthQuery = new URL(authorization.headers.get("location")!, authOrigin).search.slice(1);

  const consent = await fetch(url + "/v1/mcp/consent", {
    method: "POST", headers: jsonHeaders,
    body: JSON.stringify({ oauth_query: oauthQuery, accept: true, workspace_id: workspace, scopes: scope.split(" ") }),
  });

  expect(consent.status, await consent.clone().text()).toBe(200);
  const { redirect_uri } = z.object({ redirect_uri: z.string() }).parse(await consent.json());
  const code = new URL(redirect_uri).searchParams.get("code");
  expect(code).not.toBeNull();

  const issued = await fetch(url + "/api/auth/oauth2/token", {
    method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id, code: code!, code_verifier: verifier,
      redirect_uri: callback, resource }),
  });

  expect(issued.status, await issued.clone().text()).toBe(200);

  return z.object({ access_token: z.string() }).parse(await issued.json()).access_token;
}

test("maintenance blocks mutating GETs and serves sessions and Workspaces without writing", async () => {
  const f = await fixture({ mcp: true, signupEnabled: false });

  try {
    const a = await f.start("maintenance", { BETTER_AUTH_URL: authOrigin });
    const token = await mcpToken(a.url, f.cookie);
    const email = "maintenance-invitee@example.test";
    const invitee = await f.signUp(email);

    const invited = await fetch(a.url + `/v1/workspaces/${workspace}/invitations`, {
      method: "POST",
      headers: { cookie: f.cookie, origin: authOrigin, "content-type": "application/json" },
      body: JSON.stringify({ email, role: "member" }),
    });

    expect(invited.status, await invited.clone().text()).toBe(201);

    const verification = await createEmailVerificationToken(configuration.auth.secret!, email);
    const verificationPath = `/api/auth/verify-email?token=${encodeURIComponent(verification)}`;
    const verified = () => f.db.get('SELECT "emailVerified" FROM "user" WHERE id = $1', invitee.id);
    const invitation = () => f.db.get("SELECT status FROM workspace_invitations WHERE email = $1", email);
    const sessions = () => f.db.all('SELECT id, "expiresAt", "updatedAt" FROM "session" WHERE "userId" = $1 ORDER BY id', invitee.id);
    await f.db.run(`UPDATE "session" SET "expiresAt" = clock_timestamp() + interval '1 day' WHERE "userId" = $1`, invitee.id);
    const before = await sessions();
    await f.machines.setMaintenance(true);
    await until(async () => (await fetch(a.url + "/v1/ready")).status === 503, "maintenance readiness");

    const denied = [
      new Request(a.url + verificationPath),
      new Request(a.url + "/api/auth/callback/google?code=example"),
      new Request(a.url + "/v1/mcp/sources/missing", {
        headers: { authorization: `Bearer ${token}`, host: new URL(authOrigin).host },
      }),
    ];

    for (const request of denied) {
      const response = await fetch(request, { redirect: "manual" });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("15");
      expect(await response.json()).toMatchObject({ error: { code: "maintenance" } });
    }

    const headers = { cookie: invitee.cookie };
    const session = await fetch(a.url + "/api/auth/get-session", { headers });
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({ user: { id: invitee.id, emailVerified: false } });
    const workspaces = await fetch(a.url + "/v1/workspaces", { headers });
    expect(workspaces.status).toBe(200);
    expect(await workspaces.json()).toMatchObject({ workspaces: [] });
    expect(await verified()).toEqual({ emailVerified: false });
    expect(await invitation()).toEqual({ status: "pending" });
    expect(await sessions()).toEqual(before);
    expect(await f.db.get("SELECT 1 FROM workspace_memberships WHERE user_id = $1", invitee.id)).toBeNull();
    expect(await f.db.get("SELECT 1 FROM mcp_request_slots")).toBeNull();
    expect(await f.db.get("SELECT 1 FROM request_rate_limits WHERE budget = 'mcp'")).toBeNull();

    await f.machines.setMaintenance(false);
    await until(async () => (await fetch(a.url + "/v1/ready")).status === 200, "resumed readiness");
    expect((await fetch(a.url + verificationPath, { redirect: "manual" })).status).toBe(200);
    expect(await verified()).toEqual({ emailVerified: true });
    expect(await (await fetch(a.url + "/v1/workspaces", { headers })).json()).toMatchObject({
      workspaces: [{ id: workspace, role: "member" }],
    });
    expect(await invitation()).toEqual({ status: "accepted" });
  } finally {
    await f.close();
  }
}, 25_000);

test("auth and MCP attempts consume shared rate limits on A and B", async () => {
  const f = await fixture({ mcp: true });

  try {
    const overrides = { BETTER_AUTH_URL: authOrigin, AUTH_TRUSTED_IP_HEADERS: "x-real-ip" };
    const a = await f.start("a", overrides);
    const b = await f.start("b", overrides);

    const signIn = (url: string) => fetch(url + "/api/auth/sign-in/email", {
      method: "POST", headers: { "content-type": "application/json", origin: authOrigin, "x-real-ip": "192.0.2.10" },
      body: JSON.stringify({ email: owner, password: "wrong-password" }),
    });

    for (const url of [a.url, b.url, a.url]) {
      const response = await signIn(url);
      expect(response.status).toBe(401);
      await response.text();
    }

    expect((await signIn(b.url)).status).toBe(429);

    const token = await mcpToken(a.url, f.cookie);

    const call = (url: string) => fetch(url + "/mcp", {
      method: "POST", headers: {
        authorization: `Bearer ${token}`, host: new URL(authOrigin).host,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    for (let i = 0; i < 120; i += 1) {
      const response = await call(i % 2 ? b.url : a.url);
      expect(response.status, await response.text()).toBe(200);
    }

    const limited = await call(b.url);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "mcp_rate_limited" });
  } finally {
    await f.close();
  }
}, 25_000);

test("a new MCP machine preserves another machine's live operation and recovers expired ones", async () => {
  const f = await fixture({ mcp: true });
  const lock = await f.pg.pool.connect();

  try {
    const overrides = { BETTER_AUTH_URL: authOrigin };
    const a = await f.start("a", overrides);
    const token = await mcpToken(a.url, f.cookie, "workspace:read templates:write");

    const call = (url: string, method: string, params?: JsonObject) => fetch(url + "/mcp", {
      method: "POST", headers: {
        authorization: `Bearer ${token}`, host: new URL(authOrigin).host,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

    await lock.query("BEGIN");
    await lock.query("LOCK TABLE templates IN SHARE MODE");

    const creating = call(a.url, "tools/call", {
      name: "create_template",
      arguments: { operation_id: "active-on-machine-a", template: {
        name: "Shared operation", fields: [{ name: "total", data_type: "number", description: "Total" }],
      } },
    });

    const active = await until(() => f.db.get<{ id: string; claimed_by: string; lease_expires_at: Date }>(
      "SELECT id, claimed_by, lease_expires_at FROM mcp_operations WHERE status = 'executing'",
    ), "A to claim the operation");

    expect(active.claimed_by).toBe(a.id);
    const b = await f.start("b", overrides);
    const list = await call(b.url, "tools/list");
    expect(list.status, await list.text()).toBe(200);
    await until(async () => {
      const current = await f.db.get<{ lease_expires_at: Date }>(
        "SELECT lease_expires_at FROM mcp_operations WHERE id = $1 AND status = 'executing'", active.id,
      );

      return !!current && current.lease_expires_at > active.lease_expires_at;
    }, "A to renew the preserved operation");
    await lock.query("COMMIT");
    const created = await creating;
    expect(created.status, await created.clone().text()).toBe(200);
    await created.text();
    expect(await f.db.get("SELECT status FROM mcp_operations WHERE id = $1", active.id)).toEqual({ status: "completed" });

    await f.db.run(`UPDATE mcp_operations SET status = 'executing', result_json = NULL, claimed_by = $2,
      lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, active.id, a.id);
    await until(() => f.db.get("SELECT 1 FROM mcp_operations WHERE id = $1 AND status = 'failed'", active.id),
      "the scheduled recovery of the expired operation");
  } finally {
    await lock.query("ROLLBACK").catch(() => {});
    lock.release();
    await f.close();
  }
}, 25_000);


test("delayed analytics and mail cannot survive a Workspace deletion", async () => {
  const f = await fixture();

  try {
    const eraser = await f.start("eraser");
    const occurred_at = new Date().toISOString();

    const write = async (workspaceId: string) => {
      await f.telemetry.appendAnalytics(workspaceId, [JSON.stringify({ occurred_at, workspace_id: workspaceId })]);
      await f.telemetry.captureMail({
        occurred_at, type: "workspace_invitation", to: "invitee@example.test",
        from: "sender@example.test", subject: "Invitation", text: "Join this workspace.",
      }, workspaceId);
    };

    const counts = (id: string) => f.db.get(`SELECT
      (SELECT count(*)::int FROM product_analytics WHERE workspace_id = $1) AS analytics,
      (SELECT count(*)::int FROM workspace_mail WHERE workspace_id = $1) AS mail`, id);

    await write(workspace);
    expect(await counts(workspace)).toEqual({ analytics: 1, mail: 1 });

    // A committed intent may precede revocation when recovering a legacy deletion.
    await f.db.run("INSERT INTO workspace_deletion_intents (workspace_id, requested_at, next_run_at) VALUES ($1, $2, 'infinity')", workspace, occurred_at);
    await write(workspace);
    expect(await counts(workspace)).toEqual({ analytics: 1, mail: 1 });
    await f.db.run("DELETE FROM workspace_deletion_intents WHERE workspace_id = $1", workspace);

    const response = await fetch(eraser.url + `/v1/workspaces/${workspace}`, {
      method: "DELETE", headers: { cookie: f.cookie, origin: eraser.url },
    });

    expect(response.status).toBe(200);
    await until(async () => !await f.db.get(
      "SELECT 1 FROM workspace_deletion_intents WHERE workspace_id = $1", workspace,
    ), "Workspace erasure", 18_000);

    await write(workspace);
    await write("workspace_spare");
    expect(await counts(workspace)).toEqual({ analytics: 0, mail: 0 });
    expect(await counts("workspace_spare")).toEqual({ analytics: 1, mail: 1 });
  } finally {
    await f.close();
  }
}, 25_000);


test("Evaluation submissions and candidates are deduplicated across machines", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    const b = await f.start("b");
    const id = crypto.randomUUID();
    const original = await f.evaluate(a.url, { id });
    expect(original.status).toBe(200);
    const first = await f.waitForCall(0);

    const sameSubmission = await f.evaluate(b.url, { id });
    expect(sameSubmission.status).toBe(409);
    expect(await sameSubmission.json()).toMatchObject({ error: { code: "duplicate_submission" } });

    const sameCandidate = await f.evaluate(b.url);
    expect(sameCandidate.status).toBe(200);
    expect(await sameCandidate.text()).toContain('"admission":"duplicate"');
    expect(f.callCount()).toBe(1);

    first.resolve("first");
    expect(await original.text()).toContain('"type":"success"');
    const result = await f.evaluate(b.url, { id });
    (await f.waitForCall(1)).resolve("second");
    expect(await result.text()).toContain('"type":"success"');
  } finally {
    await f.close();
  }
}, 25_000);

test("Evaluation actions can run and be released across machines with the same browser session", async () => {
  const f = await fixture();

  try {
    const a = await f.start("a");
    const b = await f.start("b");
    const headers = (url: string) => ({ cookie: f.cookie, origin: url, "x-workspace-id": workspace });

    const created = await fetch(a.url + "/v1/evaluations/actions", {
      method: "POST", headers: { ...headers(a.url), "content-type": "application/json" },
      body: JSON.stringify({ evaluation_id: "cross-machine", revision: 1 }),
    });

    expect(created.status, await created.clone().text()).toBe(201);
    const { action_id: actionId } = z.object({ action_id: z.string() }).parse(await created.json());

    const snapshot = await f.db.get<{ credential_ciphertext: string }>(
      "SELECT credential_ciphertext FROM evaluation_actions WHERE workspace_id = $1 AND id = $2", workspace, actionId,
    );

    expect(snapshot?.credential_ciphertext).toBeTruthy();
    expect(snapshot?.credential_ciphertext).not.toContain("test-only");
    // The captured gateway and encrypted key stay valid after a settings edit.
    await f.db.run("UPDATE workspace_model_configuration SET gateway_url = 'http://127.0.0.1:1/v1', revision = 2 WHERE workspace_id = $1", workspace);

    const otherCookie = await f.signIn();
    expect(otherCookie).not.toBe(f.cookie);
    const foreignSession = await f.evaluate(b.url, { actionId, cookie: otherCookie });
    expect(foreignSession.status, await foreignSession.clone().text()).toBe(409);
    expect(await foreignSession.text()).toContain("action_expired");
    const foreignWorkspace = await f.evaluate(b.url, { actionId, workspaceId: "workspace_spare" });
    expect(foreignWorkspace.status, await foreignWorkspace.clone().text()).toBe(409);
    expect(await foreignWorkspace.text()).toContain("action_expired");

    const run = await f.evaluate(b.url, { actionId });
    expect(run.status, run.status === 200 ? "" : await run.clone().text()).toBe(200);
    const call = await f.waitForCall(0);
    call.resolve("captured-on-a");
    expect(await run.text()).toContain("captured-on-a");

    const released = await fetch(b.url + "/v1/evaluations/actions/" + actionId, {
      method: "DELETE", headers: headers(b.url),
    });

    expect(released.status).toBe(204);
    const retired = await f.evaluate(a.url, { actionId });
    expect(retired.status, await retired.clone().text()).toBe(409);
    expect(await retired.text()).toContain("action_expired");
  } finally {
    await f.close();
  }
}, 25_000);

test("sequential Document and Evaluation calls share one processing slot across machines", async () => {
  const f = await fixture({ sequential: true });

  try {
    const a = await f.start("a");
    const first = await f.submit(a.url);
    const document = await f.waitForCall(0);
    const b = await f.start("b");
    const evaluation = await f.evaluate(b.url);

    expect(evaluation.status, evaluation.status === 200 ? "" : await evaluation.text()).toBe(200);

    const deadline = (machineId: string) => f.db.get<{ lease_expires_at: Date }>(
      "SELECT lease_expires_at FROM workspace_processing_slots WHERE workspace_id = $1 AND claimed_by = $2", workspace, machineId,
    );

    const assertExclusive = async (machineId: string, calls: number) => {
      const initial = await deadline(machineId);
      expect(initial).not.toBeNull();
      await until(async () => {
        const renewed = await deadline(machineId);

        return !!initial && !!renewed && renewed.lease_expires_at > initial.lease_expires_at;
      }, "the holder to renew the sequential permit");
      expect(f.callCount()).toBe(calls);
    };

    await assertExclusive(a.id, 1);
    document.resolve("first-document");
    await f.completed(first);
    const candidate = await f.waitForCall(1);
    const second = await f.submit(a.url);
    await assertExclusive(b.id, 2);
    expect(await f.job(second)).toMatchObject({ claim_token: null });

    candidate.resolve("evaluation");
    expect(await evaluation.text()).toContain('"type":"success"');
    const nextDocument = await f.waitForCall(2);
    nextDocument.resolve("second-document");
    await f.completed(second);
  } finally {
    await f.close();
  }
}, 25_000);

test("a crashed Evaluation holder stops blocking sequential Documents when its slot expires", async () => {
  const f = await fixture({ sequential: true });

  try {
    const a = await f.start("a");
    const b = await f.start("b");
    const evaluation = await f.evaluate(b.url);

    expect(evaluation.status, evaluation.status === 200 ? "" : await evaluation.text()).toBe(200);
    const streamed = evaluation.text().catch(() => "");
    await f.waitForCall(0);
    expect(await f.db.get("SELECT claimed_by FROM workspace_processing_slots WHERE workspace_id = $1", workspace)).toEqual({ claimed_by: b.id });

    const id = await f.submit(a.url);
    await b.stop("SIGKILL");
    await streamed;
    expect(await f.job(id)).toMatchObject({ claim_token: null });
    const next = await f.waitForCall(1);
    expect(await f.job(id)).toMatchObject({ claimed_by: a.id });
    next.resolve("document-after-expiry");
    await f.completed(id);
  } finally {
    await f.close();
  }
}, 25_000);
