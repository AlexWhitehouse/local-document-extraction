import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "../../../shared/json";
import { runExtraction, runViaModelGateway, type ModelGatewayConfiguration } from "./modelGateway";
import { readModelCallUsage, type ModelCallUsage } from "./modelUsage";

const receiptFixture: { cases: Array<{
  name: string;
  status: number;
  body: JsonValue;
  headers: Record<string, string>;
  projected: { body: JsonValue; headers: Record<string, string> };
}> } = JSON.parse(readFileSync(join(import.meta.dir, "../../../backend-go/internal/pipeline/testdata/usage_receipt.json"), "utf8"));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function gateway(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  cleanups.push(() => server.stop(true));
  const receipts: ModelCallUsage[] = [];
  let started = 0;

  const configuration: ModelGatewayConfiguration = {
    workspaceId: "cost-test",
    requestTimeoutMs: 300_000,
    sequential_calls: false,
    supports_pdf_input: false,
    supports_structured_output: false,
    model_name: "any-model",
    gateway_url: server.url.toString(),
    credential: "dummy",
    modelCallObserver: {
      started: () => String(++started),
      finished: (_id, usage) => {
        receipts.push(usage);
      },
    },
  };

  return {
    configuration,
    receipts,
    get started() {
      return started;
    },
  };
}

for (const { name, status, body, headers, projected } of receiptFixture.cases) {
  test(`Bun and Go produce the same usage receipt for ${name}`, async () => {
    const g = gateway(() => Response.json(body, { status, headers }));
    const result = runViaModelGateway(g.configuration, "{}");

    if (status >= 200 && status < 300) expect(await result).toEqual(body);
    else await expect(result).rejects.toThrow(`HTTP ${status}`);

    expect(g.started).toBe(1);
    expect(g.receipts).toEqual([readModelCallUsage(projected.body, new Headers(projected.headers))]);
  });
}

test("records cost before invalid model content can cause an extraction retry", async () => {
  const g = gateway(() =>
    Response.json({ usage: { cost: 0.003 }, choices: [{ message: { content: "invalid JSON" } }] }),
  );

  await expect(
    runExtraction(
      g.configuration,
      [{ id: "total", name: "Total", description: "Total", data_type: "number" }],
      new Uint8Array([1]).buffer,
      "image/png",
    ),
  ).rejects.toThrow("not valid JSON");
  expect(g.started).toBe(1);
  expect(g.receipts).toHaveLength(1);
  expect(g.receipts[0]?.cost).toBe(0.003);
});

test("captures an error response cost header without reading its sensitive body", async () => {
  const g = gateway(
    () => new Response("PRIVATE UPSTREAM ERROR", { status: 503, headers: { "x-litellm-response-cost": "0.002" } }),
  );

  await expect(runViaModelGateway(g.configuration, "{}")).rejects.toThrow("HTTP 503");
  expect(g.receipts[0]?.cost).toBe(0.002);
});

test("an interrupted request finalizes an unknown receipt", async () => {
  const g = gateway(() => new Response("bad gateway", { status: 502 }));
  g.configuration.gateway_url = "http://127.0.0.1:1";
  await expect(runViaModelGateway(g.configuration, "{}")).rejects.toThrow();
  expect(g.started).toBe(1);
  expect(g.receipts[0]?.cost).toBeNull();
});

test("accounting failures after a response do not cause another billable request", async () => {
  let requests = 0;

  const g = gateway(() => {
    requests++;

    return Response.json({ usage: { cost: 0 } });
  });

  g.configuration.modelCallObserver!.finished = () => {
    throw new Error("database busy");
  };

  expect(await runViaModelGateway(g.configuration, "{}")).toEqual({ usage: { cost: 0 } });
  expect(requests).toBe(1);
  g.configuration.modelCallObserver!.started = () => {
    throw new Error("database busy");
  };

  await expect(runViaModelGateway(g.configuration, "{}")).rejects.toThrow("accounting");
  expect(requests).toBe(1);
});
