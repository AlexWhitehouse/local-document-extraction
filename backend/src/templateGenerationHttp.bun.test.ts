import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { createTemplateHttpFixture } from "./testing/templateHttpFixture";

const proposal = {
  name: "Invoice",
  description: "Invoice details",
  fields: [{ name: "Total", description: "Total due", data_type: "number" }],
};

const respondWithProposal = () => Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });

async function fixture(configured = true, assistantModel?: string) {
  const shared = await createTemplateHttpFixture({
    configured,
    gatewayResponse: respondWithProposal,
    workspaceControl: { hasPendingStarterTemplateBootstrap: async () => false },
    ...(assistantModel && {
      assistantModel: {
        model_name: assistantModel,
        supports_pdf_input: true,
        supports_structured_output: true,
      },
    }),
  });

  const { application, workspace } = shared;

  const submit = (
    options: { headers?: Record<string, string>; size?: number; mime?: string; signal?: AbortSignal } = {},
  ) => {
    const body = new FormData();
    body.set(
      "document",
      new File([new Uint8Array(options.size ?? 4)], "sample", { type: options.mime ?? "image/png" }),
    );
    body.set("instructions", "Capture totals");

    return application(
      new Request("http://localhost/v1/templates/generate", {
        method: "POST",
        body,
        signal: options.signal,
        headers: { cookie: "member", "x-workspace-id": workspace.id, ...options.headers },
      }),
    );
  };

  return { ...shared, submit };
}

test("generates under workspace credentials with no saved template/job and deletes its sample", async () => {
  const f = await fixture();
  const response = await f.submit();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject(proposal);
  expect(f.files()).toEqual([]);
  const body = JSON.parse(f.gateway.requests[0].body);
  expect(body.model).toBe("workspace-model");
  expect(f.gateway.requests[0].headers.get("authorization")).toBe("Bearer dummy-test-key");
  const lease = f.registry.acquire({ workspaceId: "workspace_a", mode: "existing" })!;

  try {
    expect(await lease.store.listTemplates()).toEqual([]);
    expect(await lease.store.listExtractionJobs({ limit: 10 })).toEqual([]);
  } finally {
    lease.release();
  }
});

test("Auto generate uses the Template assistant model when one is configured", async () => {
  const f = await fixture(true, "assistant-model");
  expect((await f.submit()).status).toBe(200);
  expect(JSON.parse(f.gateway.requests[0].body).model).toBe("assistant-model");
});

test("checks workspace access and configuration before uploading a sample", async () => {
  const f = await fixture(false);
  expect((await f.submit()).status).toBe(409);
  expect((await f.submit({ headers: { cookie: "outsider" } })).status).toBe(403);
  expect((await f.submit({ headers: { "x-workspace-id": "other" } })).status).toBe(403);
  expect(f.gateway.requests).toHaveLength(0);
  expect(f.files()).toEqual([]);
});

test("rejects oversized, empty, unsupported, and unreadable PDF samples with cleanup", async () => {
  const f = await fixture();

  for (const options of [{ size: 101 }, { size: 0 }, { mime: "text/plain" }, { mime: "application/pdf" }]) {
    expect((await f.submit(options)).status).toBe(400);
    expect(f.files()).toEqual([]);
  }

  expect(f.gateway.requests).toHaveLength(0);
});

test("four invalid responses produce a validation failure and remove the sample", async () => {
  const f = await fixture();
  f.gateway.respondWith(() => Response.json({ choices: [{ message: { content: "null" } }] }));
  const response = await f.submit();
  expect(response.status).toBe(422);
  expect(f.gateway.requests).toHaveLength(4);
  expect(f.files()).toEqual([]);
});

test("gateway failures do not leak upstream bodies and remove the sample", async () => {
  const f = await fixture();
  f.gateway.respondWith(() => new Response("sensitive provider details", { status: 401 }));
  const response = await f.submit();
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("sensitive provider");
  expect(f.gateway.requests).toHaveLength(1);
  expect(f.files()).toEqual([]);
});

test("aborting generation cancels the model request and removes the sample", async () => {
  const f = await fixture();
  const controller = new AbortController();
  f.gateway.respondWith((request) => {
    const response = new Promise<Response>((resolve) => {
      request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), { once: true });
    });

    controller.abort();

    return response;
  });
  expect((await f.submit({ signal: controller.signal })).status).toBe(499);
  expect(f.files()).toEqual([]);
});

test("workspace API keys authorize generation without a session", async () => {
  const f = await fixture();
  expect(
    (await f.submit({ headers: { cookie: "", authorization: "Bearer inbound", "x-workspace-id": "" } })).status,
  ).toBe(200);
  expect((await f.submit({ headers: { authorization: "Bearer invalid" } })).status).toBe(403);
});

test("workspace deletion drains generation and its temporary sample", async () => {
  const f = await fixture();
  let deletion: Promise<void> | undefined;
  f.gateway.respondWith(() => {
    deletion = f.operations.beginDeletion({ workspaceId: "workspace_a" });

    return respondWithProposal();
  });
  expect((await f.submit()).status).toBe(499);
  await deletion;
  expect(f.files()).toEqual([]);
  f.operations.completeDeletion({ workspaceId: "workspace_a" });
});
