import { timingSafeEqual } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, cpus } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "../../shared/json";
import { createApplicationPostgresPool } from "../src/postgresConnection";
import {
  captureChild,
  createFixture,
  readGatewayReport,
  readSettings,
  startGateway,
  stopCapturedChild,
  waitForHealthy,
} from "./loopbackGatewaySaturation.bench";
import { basePort, address, envelope, targetPicker, token, type Command } from "./multiMachineProtocol";
import { relay } from "./multiMachineRelay";
import { submissionRetryDelayMs } from "./loopbackWorkload";

const loadRetryWindowMs = 10 * 60_000;

const host = address.parse(process.argv[2] ?? "127.0.0.1");

const authorization = Buffer.from("Bearer " + token());

const backend = resolve(import.meta.dir, "..");

const machine = {
  revision: Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: backend }).stdout.toString().trim(),
  bun: Bun.version,
  platform: process.platform,
  architecture: process.arch,
  cores: cpus().length,
};

const fixture = await createFixture("inline-pdf", {
  ...readSettings(),
  fixture: "vector",
  renderPages: 1,
  inlinePayloadBytes: 0,
});

const pdf = new Blob([Uint8Array.from(fixture).buffer], { type: "application/pdf" });

async function gateway(profile: string) {
  const child = await startGateway(resolve(import.meta.dir, "providerProfiles", `${profile}.json`));

  try {
    const server = Bun.serve({
      hostname: host,
      port: basePort + 4,
      fetch(request) {
        const path = new URL(request.url).pathname;

        if (!path.startsWith("/v1/")) return new Response(null, { status: 404 });

        // Forward the gateway's bytes untouched so gzip profiles reach the processor compressed.
        return fetch(child.origin + path, { method: request.method, headers: request.headers, body: request.body, decompress: false });
      },
    });

    return {
      origin: `http://${host}:${server.port}`,
      async stop() {
        await server.stop(true);

        try {
          return await readGatewayReport(child.origin);
        } finally {
          await child.stop();
        }
      },
    };
  } catch (error) {
    await child.stop();
    throw error;
  }
}

// Installation identity includes the S3 origin, so every host uses the same local port.
let objectRelay: Awaited<ReturnType<typeof relay>> | undefined;

async function app({ id, service, workers, modelConcurrency, extraRttMs, port }: Extract<Command, { op: "app" }>) {
  const directory = await mkdtemp(join(tmpdir(), "bench-node-"));
  const cleanup: Array<() => void | Promise<void>> = [() => rm(directory, { recursive: true, force: true })];

  async function close() {
    for (const action of cleanup.reverse()) await action();
  }

  try {
    const options = { send: service.key, delayMs: extraRttMs / 2 };
    const db = await relay("127.0.0.1", { host: service.host, port: service.postgres }, options);
    cleanup.push(db.close);
    objectRelay ??= await relay(
      "127.0.0.1",
      { host: service.host, port: service.s3 },
      { ...options, port: basePort + 1 },
    );
    const url = new URL(service.url);
    url.host = "127.0.0.1:" + db.port;
    const endpoint = "http://127.0.0.1:" + objectRelay.port;
    const pool = createApplicationPostgresPool(url, service.auth, 1);
    cleanup.push(() => pool.end());
    const origin = `http://${host}:${port}`;
    const ready = Promise.withResolvers<void>();

    const child = captureChild(
      Bun.spawn([process.execPath, "--no-env-file", "src/server.ts"], {
        cwd: backend,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH,
          TMPDIR: tmpdir(),
          NO_COLOR: "1",
          PORT: String(port),
          DOCUMENT_EXTRACTION_LISTEN_ADDRESS: host,
          DOCUMENT_EXTRACTION_MACHINE_ADDRESS: host,
          DOCUMENT_EXTRACTION_MACHINE_ID: id,
          // Stands in for the HTTPS load-balancer origin; MCP accepts plain HTTP only on loopback.
          BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
          DOCUMENT_EXTRACTION_STATE_DIR: directory,
          DOCUMENT_EXTRACTION_POSTGRES_URL: url.href,
          DOCUMENT_EXTRACTION_POSTGRES_POOL_MAX: "6",
          DOCUMENT_EXTRACTION_S3_ENDPOINT: endpoint,
          DOCUMENT_EXTRACTION_S3_BUCKET: service.bucket,
          DOCUMENT_EXTRACTION_S3_REGION: service.region,
          DOCUMENT_EXTRACTION_S3_PREFIX: service.prefix,
          DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: service.access,
          DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: service.secret,
          DOCUMENT_EXTRACTION_S3_FORCE_PATH_STYLE: "true",
          BETTER_AUTH_SECRET: service.auth,
          MODEL_CREDENTIAL_KEY: service.model,
          EXTRACTION_ADAPTIVE_CONCURRENCY: "false",
          EXTRACTION_MAX_CONCURRENCY: String(workers),
          EXTRACTION_MAX_CONCURRENCY_LIMIT: String(workers),
          GO_MODEL_CONCURRENCY: String(modelConcurrency),
          LOCAL_DISK_RESERVE_BYTES: "0",
          LOCAL_CPU_LIMIT_RATIO: "1",
          LOCAL_MEMORY_LIMIT_RATIO: "0.25",
          DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS: "10000",
        },
      }),
      (line) => {
        if (line.startsWith("LOCAL_RUNTIME_READY ")) ready.resolve();
      },
    );

    cleanup.push(() =>
      stopCapturedChild(child, 15000).catch(() => {
        console.warn("Unclean exit", id);
      }),
    );
    await Promise.race([
      ready.promise,
      child.child.exited.then(() => {
        throw new Error("Node exited before readiness");
      }),
      Bun.sleep(90000).then(() => {
        throw new Error("Startup timeout");
      }),
    ]).catch((error) => {
      const output = child.output();
      // Keep the tail of both streams: startup failures do not always print an "error:" line.
      const message = [error instanceof Error ? error.message : String(error), ...`${output.stdout}\n${output.stderr}`.trim().split("\n").slice(-12)].join(" | ");

      if (message) {
        let safe = message.replace(/postgres(?:ql)?:\/\/\S+/g, "[database]");

        for (const value of [service.auth, service.model, service.access, service.secret, service.key, url.password]) {
          if (value) safe = safe.replaceAll(value, "[redacted]");
        }

        console.warn(id, safe);
      }

      throw error;
    });
    await waitForHealthy(origin, 10000);

    return {
      id,
      origin,
      async probe() {
        const start = performance.now();
        await pool.query("SELECT 1");
        const next = performance.now();
        const response = await fetch(endpoint + "/health", { method: "HEAD", signal: AbortSignal.timeout(5000) });

        if (!response.ok) throw new Error("S3 unavailable");

        return { id, dbMs: next - start, s3Ms: performance.now() - next };
      },
      async stop() {
        await close();
        const output = child.output();
        const logs = output.stdout.split("\n").filter((line) => line.startsWith("LOCAL_RUNTIME_READY "));

        return {
          id,
          logs,
          stderrBytes: output.stderr.length,
          exit: child.child.exitCode,
          db: db.traffic,
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function load({ targets, routing, apiKey, templateId, documents, submitters, offset }: Extract<Command, { op: "load" }>) {
  let next = 0;
  const results = [];
  const pick = targetPicker(targets, routing);

  const pool = Array.from({ length: submitters }, async () => {
    const rows = [];

    while (next < documents) {
      const index = offset + next++;
      let target: string;
      const body = new FormData();
      body.append("template_id", templateId);
      body.append("document", pdf, `bench-${index}.pdf`);
      const deadline = Date.now() + loadRetryWindowMs;
      let rejected = 0;
      let status: number;
      let ms: number;

      // Capacity rejections are backpressure, not lost documents: retry after the server's delay.
      for (;;) {
        // A balancer routes each retry afresh, so a retry can reach a less busy node.
        const route = pick(index);
        target = route.target;
        const start = performance.now();
        let retryAfter: string | null = null;
        status = 0;

        try {
          const response = await fetch(target + "/v1/extract", {
            method: "POST",
            headers: { authorization: "Bearer " + apiKey },
            body,
            redirect: "error",
            signal: AbortSignal.timeout(30000),
          });

          await response.arrayBuffer();
          status = response.status;
          retryAfter = response.headers.get("retry-after");
        } catch {
          /* Status zero records transport failures. */
        } finally {
          route.release();
        }

        ms = performance.now() - start;

        if (status !== 503 || Date.now() >= deadline) break;
        rejected += 1;
        await Bun.sleep(Math.min(submissionRetryDelayMs(retryAfter) + Math.floor(Math.random() * 250), Math.max(0, deadline - Date.now())));
      }

      rows.push({ target, status, ms, rejected });
    }

    return rows;
  });

  for (const rows of await Promise.all(pool)) results.push(...rows);

  return results;
}

function cpu() {
  let total = 0,
    idle = 0;

  for (const { times } of cpus()) {
    idle += times.idle;

    for (const value of Object.values(times)) total += value;
  }

  return { total, idle };
}

let previous = cpu();

async function resources() {
  const now = cpu();
  const cpuPercent = 100 * (1 - (now.idle - previous.idle) / Math.max(1, now.total - previous.total));
  previous = now;
  const ps = Bun.spawn(["ps", "-axo", "pid=,ppid=,rss="], { stdout: "pipe" });

  const rows = (await new Response(ps.stdout).text())
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));

  if (await ps.exited) throw new Error("ps failed");
  const tree = new Set([process.pid]);
  let before;

  do {
    before = tree.size;

    for (const [pid, parent] of rows) if (tree.has(parent)) tree.add(pid);
  } while (tree.size !== before);

  let rssMiB = 0;

  for (const [pid, , rss] of rows) if (tree.has(pid)) rssMiB += rss / 1024;

  return { at: Date.now(), cpuPercent, rssMiB };
}

const nodes: Awaited<ReturnType<typeof app>>[] = [];

let model: Awaited<ReturnType<typeof gateway>> | undefined;

let active: string | undefined;

let last = 0;

async function execute(command: Command) {
  switch (command.op) {
    case "gateway":
      if (model) throw new Error("Gateway already running");
      model = await gateway(command.profile);

      return model.origin;
    case "app": {
      const node = await app(command);
      nodes.push(node);

      return node.origin;
    }

    case "load":
      return load(command);
    case "sample":
      return { ...(await resources()), probes: await Promise.all(nodes.map((node) => node.probe())) };
    case "stop": {
      const apps = await Promise.all(nodes.splice(0).map((node) => node.stop()));
      const s3 = objectRelay?.traffic;
      objectRelay?.close();
      objectRelay = undefined;
      const child = model;
      model = undefined;

      try {
        return { machine, apps, s3, gateway: await child?.stop() };
      } finally {
        active = undefined;
      }
    }
  }
}

const server = Bun.serve({
  hostname: host,
  port: basePort,
  // A load command holds its request open until the whole batch is admitted.
  idleTimeout: 0,
  maxRequestBodySize: 65536,
  async fetch(request) {
    const header = Buffer.from(request.headers.get("authorization") ?? "");

    if (request.method !== "POST" || header.length !== authorization.length || !timingSafeEqual(header, authorization))
      return new Response(null, { status: 401 });
    const text = await request.text();
    let parsed;

    try {
      parsed = envelope.safeParse(parseJson(text));
    } catch {
      return new Response(null, { status: 400 });
    }

    if (!parsed.success) return new Response(null, { status: 400 });
    const { run, command } = parsed.data;

    if (active && run !== active) return new Response(null, { status: 409 });
    active = run;
    last = Date.now();

    try {
      return Response.json(await execute(command));
    } catch (error) {
      console.warn(command.op, error instanceof Error ? error.name : "failure");

      return new Response(null, { status: 500 });
    }
  },
});

console.log("Benchmark agent", server.url.href);

setInterval(() => {
  if (active && Date.now() - last > 300000) void execute({ op: "stop" });
}, 10000).unref();

for (const signal of ["SIGTERM", "SIGINT"])
  process.once(signal, async () => {
    await server.stop(true);
    await execute({ op: "stop" });
    process.exit();
  });
