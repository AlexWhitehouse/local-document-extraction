import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { withWorkspaceTransaction } from "./postgresConnection";
import { readCapturedPostgresMail } from "./postgresCapturedMail";
import type { JsonObject } from "../../shared/json";
import { jsonArray, jsonPath, jsonText } from "./testing/jsonFixture";
import { readObjectResponse } from "./testing/responseFixture";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { AsyncCleanupStack, startLocalRuntimeSmokeProcess } from "./testSupport/localRuntimeProcess";

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("the Bun server supports the complete local product path", async () => {
  const cleanup = new AsyncCleanupStack();

  try {
    const stateDirectory = await mkdtemp(join(tmpdir(), "document-extraction-local-smoke-"));
    cleanup.defer(() => rm(stateDirectory, { recursive: true, force: true }));

    const modelGateway = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        if (new URL(request.url).pathname !== "/chat/completions") {
          return new Response("Not found", { status: 404 });
        }

        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  results: [{ field_id: "invoice_number", status: "ok", answer: "INV-SMOKE-001" }],
                }),
              },
            },
          ],
        });
      },
    });

    cleanup.defer(() => modelGateway.stop(true));

    const database = await createTestControlDatabase({ AUTH_REQUIRE_EMAIL_VERIFICATION: "true" });
    cleanup.defer(database.close);

    const runtime = await startLocalRuntimeSmokeProcess({
      backendDirectory,
      env: {
        ...process.env,
        DOCUMENT_EXTRACTION_POSTGRES_URL: database.url.href,
        BETTER_AUTH_SECRET: database.secret,
        DOCUMENT_EXTRACTION_STATE_DIR: stateDirectory,
        DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS: "50",
        LOCAL_MEMORY_LIMIT_RATIO: "0.5",
        MODEL_PREPARATION_MAX_BYTES: String(512 * 1024 * 1024),
      },
    });

    cleanup.defer(async () => {
      await runtime.stop();
    });
    const origin = runtime.origin;
    const port = Number(new URL(origin).port);

    const health = await fetchJsonObject(`${origin}/v1/health`);

    expect(jsonPath(health, "diagnostics", "runtime")).toMatchObject({
      documentProcessor: "go",
      bunVersion: Bun.version,
      nodeVersion: process.versions.node,
    });
    expect(jsonPath(health, "diagnostics", "runtime", "bunRevision")).toBe(Bun.revision);
    expect(jsonPath(health, "diagnostics", "modelPreparation")).toEqual({
      maxBytes: 512 * 1024 * 1024,
      reservedBytes: 0,
      waiting: 0,
    });
    expect(jsonPath(health, "diagnostics", "resources", "limits", "memoryRatio")).toBe(0.5);
    expect(jsonPath(health, "diagnostics", "liveUpdates")).toMatchObject({
      connections: { open: 0, pending: 0 },
      runtimePendingWebSockets: 0,
      workspaces: { total: 0, totalSubscribers: 0 },
    });

    const signUp = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Smoke User", email: "smoke@example.com", password: "Strong1!" }),
    });

    expect(signUp.status).toBe(200);

    const verificationMail = await waitForMail(database.url);
    expect(verificationMail.type).toBe("account_email_verification");
    expect(verificationMail.action_url).toContain("/api/auth/verify-email?");
    const verified = await fetch(verificationMail.action_url, { redirect: "manual" });
    expect(verified.status).toBe(302);

    const signIn = await fetch(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "smoke@example.com", password: "Strong1!" }),
    });

    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.get("set-cookie")?.split(";", 1)[0];
    expect(cookie).toBeTruthy();

    const workspaces = await fetchJsonObject(`${origin}/v1/workspaces`, { headers: { cookie: cookie! } });
    const workspaceId = jsonText(jsonPath(workspaces, "workspaces", 0, "id"));
    expect(workspaceId).toBeTruthy();
    const sessionHeaders = { cookie: cookie!, "x-workspace-id": workspaceId! };
    await fetchJsonObject(
      `${origin}/v1/workspaces/${workspaceId}/model-configuration`,
      {
        method: "PUT",
        headers: { cookie: cookie!, "content-type": "application/json", "if-none-match": "*" },
        body: JSON.stringify({
          gateway_url: `http://127.0.0.1:${modelGateway.port}`,
          model_name: "smoke/model",
          credential: "smoke-test-key",
          sequential_calls: false,
          supports_pdf_input: true,
          supports_structured_output: true,
        }),
      },
      201,
    );

    const templates = await fetchJsonObject(`${origin}/v1/templates`, { headers: sessionHeaders });
    const starterTemplateId = jsonText(jsonPath(templates, "templates", 0, "id"));
    expect(starterTemplateId).toBeTruthy();

    const createdTemplate = await fetchJsonObject(
      `${origin}/v1/templates`,
      {
        method: "POST",
        headers: { ...sessionHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Smoke Invoice",
          description: "Extract the invoice number.",
          fields: [{ name: "Invoice Number", description: "The visible invoice identifier.", data_type: "string" }],
        }),
      },
      201,
    );

    const liveSocket = await openAuthenticatedLiveSocket({ cookie: cookie!, port, workspaceId: workspaceId! });
    cleanup.defer(async () => {
      liveSocket.close();
      await liveSocket.closed;
    });
    const lifecycleMessages: string[] = [];
    liveSocket.onMessage = (message) => lifecycleMessages.push(message);

    const liveHealth = await fetchJsonObject(`${origin}/v1/health`);

    expect(jsonPath(liveHealth, "diagnostics", "liveUpdates")).toMatchObject({
      connections: { open: 1, pending: 0 },
      runtimePendingWebSockets: 1,
      workspaces: { total: 1, totalSubscribers: 1 },
    });
    expect(JSON.stringify(jsonPath(liveHealth, "diagnostics", "liveUpdates"))).not.toContain(workspaceId!);

    const form = new FormData();
    form.append("template_id", jsonText(createdTemplate.template_id));
    form.append("document", new File([new Uint8Array([137, 80, 78, 71])], "smoke.png", { type: "image/png" }));

    const submitted = await fetchJsonObject(
      `${origin}/v1/extract`,
      {
        method: "POST",
        headers: sessionHeaders,
        body: form,
      },
      202,
    );

    expect(submitted.status).toBe("queued");

    const completed = await waitForCompletedJob(origin, sessionHeaders, jsonText(submitted.job_id));
    expect(completed).toMatchObject({
      status: "completed",
      results: [expect.objectContaining({ field_id: "invoice_number", answer: "INV-SMOKE-001" })],
    });
    await waitFor(() => lifecycleMessages.some((message) => message.includes('"status":"completed"')));
    expect(lifecycleMessages.join("\n")).not.toContain("smoke.png");
    expect(lifecycleMessages.join("\n")).not.toContain("INV-SMOKE-001");

    const key = await fetchJsonObject(`${origin}/v1/workspaces/${workspaceId}/api-key`, {
      method: "POST",
      headers: { cookie: cookie! },
    });

    const apiKey = jsonText(key.api_key);
    expect(apiKey).toMatch(/^key_/);

    const apiTemplates = await fetchJsonObject(`${origin}/v1/templates`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });

    expect(jsonArray(apiTemplates.templates).map((template) => jsonText(jsonPath(template, "id")))).toContain(
      jsonText(createdTemplate.template_id),
    );

    const analytics = await waitFor(async () => {
      const result = await withWorkspaceTransaction(database.pool, workspaceId!, (client) => client.query("SELECT event FROM product_analytics"));
      const events = result.rows.map(({ event }) => JSON.stringify(event)).join("\n");

      return events.includes("extraction_completed") ? events : null;
    });

    expect(analytics).toContain("template_created");
    expect(analytics).toContain("document_submitted");
    expect(analytics).toContain("extraction_completed");
    expect(analytics).not.toContain("smoke.png");
    expect(analytics).not.toContain("INV-SMOKE-001");

    expect(await runtime.stop()).toBe(0);
    await liveSocket.closed;
  } finally {
    await cleanup.dispose();
  }
}, 30_000);

async function waitForMail(postgresUrl: URL) {
  return waitFor(async () => {
    const [mail] = await readCapturedPostgresMail(postgresUrl, { type: "account_email_verification", recipient: "smoke@example.com" });

    return mail?.action_url ? { ...mail, action_url: mail.action_url } : null;
  });
}

async function waitForCompletedJob(origin: string, headers: HeadersInit, jobId: string): Promise<JsonObject> {
  return waitFor(async () => {
    const response = await fetch(`${origin}/v1/jobs/${jobId}`, { headers });
    const job = await readObjectResponse(response);

    return job.status === "completed" ? job : null;
  });
}

async function fetchJsonObject(url: string, init: RequestInit = {}, expectedStatus = 200): Promise<JsonObject> {
  const response = await fetch(url, init);
  expect(response.status).toBe(expectedStatus);

  return readObjectResponse(response);
}

async function waitFor<T>(read: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await read();

    if (value) {
      return value;
    }

    await Bun.sleep(25);
  }

  throw new Error("Timed out waiting for local runtime state");
}

type LiveSocket = {
  close(): void;
  closed: Promise<void>;
  onMessage: (message: string) => void;
};

async function openAuthenticatedLiveSocket({ cookie, port, workspaceId }: { cookie: string; port: number; workspaceId: string }): Promise<LiveSocket> {
  // SAFETY: Bun's WebSocket accepts request headers (bun-types/globals.d.ts); lib.dom shadows that overload.
  const BunWebSocket = WebSocket as typeof WebSocket & { new (url: string, options: Bun.WebSocketOptions): WebSocket };
  const socket = new BunWebSocket(`ws://127.0.0.1:${port}/v1/workspaces/${workspaceId}/live`, { headers: { cookie } });
  const closed = Promise.withResolvers<void>();

  const liveSocket: LiveSocket = { close: () => socket.close(), closed: closed.promise, onMessage: () => {} };

  socket.onclose = () => closed.resolve();
  socket.onmessage = (event) => liveSocket.onMessage(String(event.data));
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("Live update upgrade failed"));
  });

  return liveSocket;
}
