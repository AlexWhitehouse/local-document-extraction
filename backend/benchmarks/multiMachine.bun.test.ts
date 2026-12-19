import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { once } from "node:events";
import { leaseOwners, percentiles, targetPicker, topology } from "./multiMachineProtocol";
import { relay } from "./multiMachineRelay";

const host = "127.0.0.1";

test("topology accepts repeated app hosts but rejects duplicate loaders, public listeners and credential fields", () => {
  const local = { services: host, gateway: host, apps: [host, host], loaders: [host] };
  expect(topology.parse(local).apps).toHaveLength(2);
  expect(topology.safeParse({ ...local, loaders: [host, host] }).success).toBeFalse();
  expect(topology.safeParse({ ...local, gateway: "8.8.8.8" }).success).toBeFalse();
  expect(topology.safeParse({ ...local, token: "secret" }).success).toBeFalse();
  expect(topology.safeParse({ ...local, balancer: "http://127.0.0.1@evil.com" }).success).toBeFalse();
  expect(topology.safeParse({ ...local, apps: ["100.117.24.47"] }).success).toBeTrue();
});

test("empty polls have no owner and a reclaimed completion belongs only to the final claimant", () => {
  const { owners, repeats } = leaseOwners([
    { node: "one", ids: ["a", "b"] },
    { node: "two", ids: [] },
    { node: "two", ids: ["b"] },
  ]);

  expect([...owners]).toEqual([
    ["a", "one"],
    ["b", "two"],
  ]);
  expect(repeats).toBe(1);
  expect(percentiles([])).toEqual([null, null, null]);
  expect(percentiles([10, 2, 1])).toEqual([2, 10, 10]);
});

test("relay refuses bad credentials and forwards a delayed authenticated request without changing the body", async () => {
  let calls = 0;

  const target = Bun.serve({
    hostname: host,
    port: 0,
    async fetch(req) {
      calls++;

      return new Response(await req.text());
    },
  });

  const key = crypto.randomUUID();
  const outer = await relay(host, { host, port: target.port! }, { accept: key });
  const inner = await relay(host, { host, port: outer.port }, { send: key, delayMs: 5 });

  try {
    const client = createConnection(outer.port, host);
    client.write("x".repeat(key.length));
    await once(client, "close");
    expect(calls).toBe(0);
    expect(outer.traffic.connections).toBe(0);
    const start = performance.now();
    const response = await fetch("http://" + host + ":" + inner.port, { method: "POST", body: "round trip" });
    expect(await response.text()).toBe("round trip");
    expect(performance.now() - start).toBeGreaterThanOrEqual(8);
    expect(calls).toBe(1);
    expect(outer.traffic.received).toBeGreaterThan(0);
  } finally {
    inner.close();
    outer.close();
    await target.stop(true);
  }
});

test("least-outstanding routing sends uploads past a node with requests in flight", () => {
  const targets = ["http://127.0.0.1:9900", "http://127.0.0.1:9901"];
  const roundRobin = targetPicker(targets, "round-robin");
  expect([0, 1, 2].map((index) => roundRobin(index).target)).toEqual([targets[0], targets[1], targets[0]]);

  const leastOutstanding = targetPicker(targets, "least-outstanding");
  const slow = leastOutstanding(0);
  const fast = leastOutstanding(1);
  expect([slow.target, fast.target]).toEqual(targets);
  fast.release();
  expect(leastOutstanding(2).target).toBe(targets[1]);
  // Both nodes now have one upload in flight, so upload 3 breaks the tie at target 3 % 2.
  expect(leastOutstanding(3).target).toBe(targets[1]);
  expect(topology.parse({ services: host, gateway: host, apps: [host], loaders: [host] }).routing).toBe("round-robin");
});
