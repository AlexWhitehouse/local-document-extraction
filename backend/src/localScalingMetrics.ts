import { createHash, timingSafeEqual } from "node:crypto";
import type { LocalConfiguration } from "./localConfiguration";
import type { PostgresDatabase } from "./postgresConnection";
import { readPostgresScalingQueue } from "./postgresProcessingLeases";

type MachineMetrics = {
  permitsInUse: number;
  permitsAvailable: number;
  activeJobs: number;
  uploadsInProgress: number;
  webSocketConnections: number;
  draining: boolean;
};

const queueCacheMs = 2_000;

function gauge(name: string, help: string, value: number, labels = "") {
  const metric = `document_extraction_${name}`;

  return `# HELP ${metric} ${help}\n# TYPE ${metric} gauge\n${metric}${labels} ${value}\n`;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest();
}

export function startLocalScalingMetrics(
  { host, port, token }: NonNullable<LocalConfiguration["metrics"]>,
  db: PostgresDatabase,
  readMachine: () => MachineMetrics,
) {
  const tokenHash = token ? hash(token) : null;
  let queueSnapshot: ReturnType<typeof readPostgresScalingQueue> | undefined;
  let expiresAt = 0;

  return Bun.serve({
    hostname: host,
    port,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/metrics") return new Response(null, { status: 404 });

      if (tokenHash) {
        const supplied = request.headers.get("authorization")?.match(/^Bearer +([^ ]+)$/i)?.[1];

        if (!supplied || !timingSafeEqual(tokenHash, hash(supplied))) {
          return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
        }
      }

      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });

      if (!queueSnapshot || performance.now() >= expiresAt) {
        // Share one in-flight read and throttle retries when PostgreSQL is unavailable.
        expiresAt = Infinity;
        queueSnapshot = readPostgresScalingQueue(db).finally(() => { expiresAt = performance.now() + queueCacheMs; });
      }

      try {
        const queue = await queueSnapshot;
        const machine = readMachine();
        const installation = '{scope="installation"}';

        const body = [
          gauge("processing_permits_in_use", "Local processing permits currently in use.", machine.permitsInUse),
          gauge("processing_permits_available", "Local processing permits currently available.", machine.permitsAvailable),
          gauge("active_jobs", "Local jobs in flight, including jobs waiting on a model call.", machine.activeJobs),
          gauge("uploads_in_progress", "Admitted multipart upload requests in progress on this machine.", machine.uploadsInProgress),
          gauge("websocket_connections", "Open WebSocket connections on this machine.", machine.webSocketConnections),
          gauge("draining", "Whether this machine is draining (1 for draining, 0 otherwise).", Number(machine.draining)),
          gauge("runnable_jobs_waiting", "Eligible processing work waiting for a claim across the installation.", queue.runnable, installation),
          gauge("oldest_waiting_job_age_seconds", "Age of the oldest runnable job waiting for a claim across the installation.", queue.oldest_seconds, installation),
          gauge("sequential_calls_jobs_held_back", "Waiting jobs held back by sequential calls across the installation.", queue.held_back, installation),
        ].join("");

        return new Response(body, { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" } });
      } catch {
        return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
      }
    },
  });
}
