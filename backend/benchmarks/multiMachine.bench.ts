import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { parseJson } from "../../shared/json";
import { requireTestServices } from "../src/testing/installationObjectStorage";
import { createPostgresSchemaFixture } from "../src/testing/postgresFixture";
import { migratePostgresInstallation } from "../src/localPostgresMigrations";
import { createS3SourceObjectStore } from "../src/s3SourceObjectStore";
import { readFileSync } from "node:fs";
import { setupWorkspace, gatewayToken } from "./loopbackGatewaySaturation.bench";
import { parseProviderProfile } from "./simulatedProviderProfile";
import { benchmarkModelName } from "./loopbackWorkload";
import {
  basePort,
  leaseOwners,
  admission,
  percentiles,
  sample,
  token,
  topology,
  type Command,
} from "./multiMachineProtocol";
import { relay } from "./multiMachineRelay";

// Remote nodes far from the shared services can take many minutes to load and drain a batch.
const phaseTimeoutMs = 30 * 60_000;

const config = topology.parse(parseJson(await Bun.file(process.argv[2]).text()));

// The Template must request every field the simulated provider answers.
const profileFields = parseProviderProfile(
  readFileSync(resolve(import.meta.dir, "providerProfiles", `${config.gatewayProfile}.json`), "utf8"),
).response.fields;

const auth = "Bearer " + token();

const {
  postgresUrl,
  objectStorage,
  auth: { secret },
  modelCredentialKey,
} = requireTestServices();

const socket = postgresUrl.searchParams.get("host");

const endpoint = new URL(objectStorage.endpoint ?? "");

if (!socket?.startsWith("/") || endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1")
  throw new Error("Expected dev PostgreSQL Unix socket and loopback RustFS");

const pgPath = join(socket, ".s.PGSQL." + (postgresUrl.searchParams.get("port") ?? "5432"));

const directory = resolve(
  import.meta.dir,
  "../../.scratch/multi-machine",
  new Date().toISOString().replaceAll(":", "-"),
);

await mkdir(directory, { recursive: true });

console.log(directory);

// The production claim statement updates zero or more rows. Record even empty
// attempts and retain the last owner after the application releases its lease.
const instrumentation = `
CREATE TABLE bench_claims (node text, ids text[], ms double precision, seq bigint GENERATED ALWAYS AS IDENTITY, recorded_at timestamptz DEFAULT clock_timestamp());
CREATE FUNCTION bench_track() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
BEGIN
  IF current_query() LIKE '%WITH admission AS MATERIALIZED%' THEN
    INSERT INTO bench_claims (node,ids,ms) SELECT replace(current_setting('application_name'),'de-machine:', ''),
      ARRAY(SELECT id::text FROM changed),
      extract(epoch FROM clock_timestamp()-statement_timestamp())*1000;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER bench_claim AFTER UPDATE ON jobs REFERENCING NEW TABLE AS changed
FOR EACH STATEMENT EXECUTE FUNCTION bench_track();`;

async function point(hosts: string[], extraRttMs: number) {
  const run = crypto.randomUUID();
  const agents = Array.from(new Set([...hosts, ...config.loaders, config.gateway, config.services]));
  const pg = await createPostgresSchemaFixture(postgresUrl);
  const prefix = objectStorage.prefix + pg.schema + "/";
  const store = createS3SourceObjectStore(objectStorage);
  const key = randomBytes(32).toString("hex");
  const cleanup: Array<() => void> = [];
  const samples: Array<{ host: string } & z.infer<typeof sample>> = [];
  let failedSamples = 0;
  const locks: Record<string, number> = {};
  let sampling = true;
  let monitor: Promise<void> | undefined;
  let monitorError: unknown;

  async function call(host: string, command: Command) {
    const response = await fetch("http://" + host + ":" + basePort, {
      method: "POST",
      headers: { authorization: auth },
      body: JSON.stringify({ run, command }),
      signal: AbortSignal.timeout(command.op === "load" ? phaseTimeoutMs : 110000),
      redirect: "error",
    });

    if (!response.ok) throw new Error(`${host} ${command.op} returned ${response.status}`);

    return parseJson(await response.text());
  }

  async function observe() {
    while (sampling) {
      const rows = await pg.pool.query<{ node: string; waiting: number }>(
        `
        SELECT replace(application_name,'de-machine:', '') node, count(*)::int waiting
        FROM pg_stat_activity WHERE wait_event_type='Lock' AND application_name=ANY($1::text[])
        GROUP BY application_name`,
        [nodes.map((n) => "de-machine:" + n.id)],
      );

      for (const row of rows.rows) locks[row.node] = (locks[row.node] ?? 0) + row.waiting;
      // A slow service probe is a measurement, not a failed run: count it and keep sampling.
      await Promise.all(
        agents.map(async (host) => {
          try {
            samples.push({ host, ...sample.parse(await call(host, { op: "sample" })) });
          } catch {
            failedSamples += 1;
          }
        }),
      );
      await Bun.sleep(250);
    }
  }

  const nodes: Array<{ host: string; id: string; origin: string }> = [];

  try {
    console.log("Starting", run, pg.schema, hosts.length, "nodes,", extraRttMs, "ms extra RTT");
    const db = await relay(config.services, { path: pgPath }, { accept: key, port: basePort + 2 });
    cleanup.push(db.close);

    const s3 = await relay(
      config.services,
      { host: endpoint.hostname, port: Number(endpoint.port) || 80 },
      { accept: key, port: basePort + 3 },
    );

    cleanup.push(s3.close);
    const url = new URL(pg.url);
    url.searchParams.delete("host");
    url.searchParams.delete("port");

    const service = {
      host: config.services,
      postgres: db.port,
      s3: s3.port,
      key,
      url: url.href,
      region: objectStorage.region,
      bucket: objectStorage.bucket,
      access: objectStorage.accessKeyId,
      secret: objectStorage.secretAccessKey,
      prefix,
      auth: secret,
      model: modelCredentialKey.toString("hex"),
    };

    await migratePostgresInstallation(pg.url, secret, {
      BETTER_AUTH_SECRET: secret,
      MODEL_CREDENTIAL_KEY: service.model,
      EXTRACTION_ADAPTIVE_CONCURRENCY: "false",
      EXTRACTION_MAX_CONCURRENCY: String(config.workers),
      EXTRACTION_MAX_CONCURRENCY_LIMIT: String(config.workers),
      FAILED_SOURCE_RETENTION_MS: "0",
      LOCAL_DISK_RESERVE_BYTES: "0",
    });
    await pg.pool.query(instrumentation);
    const gateway = z.string().parse(await call(config.gateway, { op: "gateway", profile: config.gatewayProfile }));

    for (const [i, host] of hosts.entries()) {
      const id = crypto.randomUUID();

      const origin = z
        .string()
        .parse(
          await call(host, { op: "app", id, service, port: basePort + 24 + i, extraRttMs, workers: config.workers, modelConcurrency: config.modelConcurrency }),
        );

      nodes.push({ host, id, origin });
    }

    const state = await mkdtemp(join(tmpdir(), "bench-workspace-"));

    const workspace = await setupWorkspace(state, "inline-pdf", profileFields, secret, pg.url).finally(() =>
      rm(state, { recursive: true, force: true }),
    );

    const origin = nodes[0].origin;

    const response = await fetch(origin + "/v1/workspaces/" + workspace.workspaceId + "/model-configuration", {
      method: "PUT",
      headers: { cookie: workspace.sessionCookie, origin: `http://127.0.0.1:${new URL(origin).port}`, "content-type": "application/json", "if-none-match": "*" },
      body: JSON.stringify({
        gateway_url: gateway + "/v1/",
        model_name: benchmarkModelName,
        credential: gatewayToken,
        sequential_calls: false,
        supports_pdf_input: true,
        supports_structured_output: true,
      }),
    });

    if (response.status !== 201) throw new Error("Model configuration HTTP " + response.status);
    // Warm the separate probe connections and reset host CPU baselines.
    await Promise.all(agents.map((host) => call(host, { op: "sample" })));
    await pg.pool.query("TRUNCATE bench_claims");
    monitor = observe().catch((error) => {
      monitorError = error;
    });
    const started = performance.now();

    const batches = await Promise.all(
      config.loaders.map(async (host, i) => {
        const offset = Math.floor((config.documents * i) / config.loaders.length);
        const documents = Math.floor((config.documents * (i + 1)) / config.loaders.length) - offset;

        return z.array(admission).parse(
          await call(host, {
            op: "load",
            targets: config.balancer ? [config.balancer] : nodes.map((n) => n.origin),
            routing: config.routing,
            apiKey: workspace.apiKey,
            templateId: workspace.templateId,
            documents,
            offset,
            submitters: config.submitters,
          }),
        );
      }),
    );

    const uploads = batches.flat();
    const accepted = uploads.filter((row) => row.status === 202).length;

    while (performance.now() - started < phaseTimeoutMs) {
      const result = await pg.pool.query<{ done: number }>(
        "SELECT count(*)::int done FROM jobs WHERE status IN ('completed','failed')",
      );

      if (result.rows[0].done >= accepted) break;
      await Bun.sleep(25);
    }

    const seconds = (performance.now() - started) / 1000;
    sampling = false;
    await monitor;

    if (monitorError) throw monitorError;

    const claims = (
      await pg.pool.query<{ node: string; ids: string[]; ms: number }>("SELECT * FROM bench_claims ORDER BY seq")
    ).rows;

    const jobs = (
      await pg.pool.query<{ id: string; status: string; ms: number }>(`
      SELECT id,status,extract(epoch FROM completed_at::timestamptz-created_at::timestamptz)::float8*1000 ms FROM jobs`)
    ).rows;

    const completed = jobs.filter((j) => j.status === "completed");

    const { owners, repeats } = leaseOwners(claims);

    const workers = nodes.map((node) => {
      const attempts = claims.filter((c) => c.node === node.id);
      const results = completed.filter((j) => owners.get(j.id) === node.id);
      const probes = samples.flatMap((s) => s.probes).filter((p) => p.id === node.id);

      return {
        ...node,
        docs: results.length,
        dps: results.length / seconds,
        latency: percentiles(results.map((j) => j.ms)),
        attempts: attempts.length,
        empty: attempts.filter((c) => !c.ids.length).length,
        claimMs: percentiles(attempts.map((c) => c.ms)),
        locks: locks[node.id] ?? 0,
        dbMs: percentiles(probes.map((p) => p.dbMs)),
        s3Ms: percentiles(probes.map((p) => p.s3Ms)),
      };
    });

    const resources = agents.map((host) => {
      const rows = samples.filter((s) => s.host === host);

      return { host, cpu: percentiles(rows.map((s) => s.cpuPercent)), rss: Math.max(...rows.map((s) => s.rssMiB)) };
    });

    const valid =
      jobs.length === config.documents &&
      completed.length === config.documents &&
      accepted === config.documents &&
      workers.reduce((sum, w) => sum + w.docs, 0) === completed.length;

    const summary = {
      extraRttMs,
      seconds,
      accepted,
      repeatedClaims: repeats,
      run,
      completed: completed.length,
      dps: completed.length / seconds,
      latency: percentiles(completed.map((j) => j.ms)),
      admission: percentiles(uploads.map((u) => u.ms)),
      rejectedUploads: uploads.reduce((sum, u) => sum + u.rejected, 0),
      failedSamples,
      workers,
      resources,
      valid,
    };

    console.log(JSON.stringify(summary));
    await Bun.write(
      join(directory, run + ".json"),
      JSON.stringify({ config, basePort, schema: pg.schema, summary, uploads, claims, jobs, samples }, null, 2),
    );

    return summary;
  } finally {
    sampling = false;
    await monitor;

    const logs = await Promise.allSettled(
      agents.map(async (host) => ({ host, logs: await call(host, { op: "stop" }) })),
    );

    for (const close of cleanup) close();

    try {
      await Bun.write(join(directory, run + "-logs.json"), JSON.stringify(logs, null, 2));

      for await (const object of store.list(prefix)) await store.delete(object.key);
    } finally {
      await pg.close();
    }

    if (logs.some((log) => log.status === "rejected")) {
      console.error("Agent shutdown failed");
      process.exitCode = 1;
    }
  }
}

const report = [
  "# Multi-machine fixed batch",
  "",
  `${config.documents} one-page PDFs, ${config.submitters} submitters per loader, ${config.workers} local permits and ${config.modelConcurrency} model slots per node, provider profile \`${config.gatewayProfile}\`. Throughput includes admission and drain.`,
  "",
  "| Nodes | Added RTT ms | Completed | Docs/s | Lifecycle p50/95/99 ms | Valid |",
  "|---|---|---|---|---|---|",
];

const details: string[] = [];

function format(values: (number | null)[]) {
  return values.map((n) => n?.toFixed(2) ?? "–").join("/");
}

for (const latency of config.extraRttMs) {
  for (let n = 1; n <= config.apps.length; n++) {
    const result = await point(config.apps.slice(0, n), latency);
    report.push(
      `| ${n} | ${latency} | ${result.completed} | ${result.dps.toFixed(2)} | ${format(result.latency)} | ${result.valid} |`,
    );
    details.push(
      "",
      `## ${n} ${n === 1 ? "node" : "nodes"}, ${latency} ms added RTT`,
      "",
      `[Evidence](./${result.run}.json) · [Agent logs](./${result.run}-logs.json) · ${result.repeatedClaims} repeated claims · admission ${format(result.admission)} ms · ${result.rejectedUploads} capacity retries · ${result.failedSamples} timed-out samples`,
      "",
      "| Worker | Docs/s | Attempts | Empty | Lock samples | Claim ms | DB ms | S3 ms |",
      "|---|---|---|---|---|---|---|---|",
    );

    for (const w of result.workers)
      details.push(
        `| ${w.origin} | ${w.dps.toFixed(2)} | ${w.attempts} | ${w.empty} | ${w.locks} | ${format(w.claimMs)} | ${format(w.dbMs)} | ${format(w.s3Ms)} |`,
      );
    details.push("");

    for (const h of result.resources)
      details.push(`- ${h.host} CPU ${format(h.cpu)}%, peak agent tree RSS ${h.rss.toFixed(1)} MiB`);
    await Bun.write(
      join(directory, "report.md"),
      [...report, "", "All distributions show p50/95/99.", ...details, ""].join("\n"),
    );

    if (!result.valid) process.exitCode = 1;
  }
}
