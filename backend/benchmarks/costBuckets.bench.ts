/**
 * Compares the hourly and daily `cost_buckets` summaries with indexed SQL aggregation
 * over typed per-upload metrics on PostgreSQL. See backend ADR 0034 for the thresholds.
 *
 * Runs in a private schema on the development PostgreSQL service and drops it afterwards.
 * Settings: COST_BENCH_MONTHS (13), COST_BENCH_DOCUMENTS_PER_MONTH (100000),
 * COST_BENCH_ITERATIONS (40), COST_BENCH_WRITE_UPLOADS (500), COST_BENCH_OUTPUT (Markdown path) and
 * COST_BENCH_INGEST_RATE (25 uploads/s) and COST_BENCH_PHASES (reads,writes,candidates).
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { allocateCost, COST_STAGE_IDS, costAmount, sumCosts, totalStageCost, type CostAmount, type ProcessingCosts } from "../../shared/processingCosts";
import { costRangeDays, fullyCosted, type CostDocument, type CostMetrics, type CostRange, type CostUpload } from "../../shared/workspaceCosts";
import { createPostgresModelCostStore } from "../src/localModelCosts";
import { bindPostgresWorkspace, createApplicationPostgresPool, postgresDatabase, type PostgresDatabase } from "../src/postgresConnection";
import { decodeCost, processPostgresCostUpdates } from "../src/postgresCostProjection";
import { createPostgresExtractionQueueStore } from "../src/postgresExtractionQueue";
import { createPostgresWorkspaceCostStore } from "../src/postgresWorkspaceCosts";
import { createTestControlDatabase, type TestControlDatabase } from "../src/testing/controlDatabaseFixture";
import { addMetrics, emptyCosts, emptyMetrics } from "../src/workspaceCostProjection";
import { createPostgresWorkspaceTemplateStore, STARTER_INVOICE_FIELDS } from "../src/workspaceTemplates";

const HOUR = 3_600_000;

const DAY = 24 * HOUR;

const WORKSPACE = "bench";

const END = Date.parse("2026-12-01T00:00:00.000Z");

const settings = {
  months: positiveNumber(process.env.COST_BENCH_MONTHS, 13),
  documentsPerMonth: positiveNumber(process.env.COST_BENCH_DOCUMENTS_PER_MONTH, 100_000),
  iterations: positiveNumber(process.env.COST_BENCH_ITERATIONS, 40),
  writeUploads: positiveNumber(process.env.COST_BENCH_WRITE_UPLOADS, 500),
  ingestRate: positiveNumber(process.env.COST_BENCH_INGEST_RATE, 25),
  output: resolve(import.meta.dir, "../..", process.env.COST_BENCH_OUTPUT ?? ".scratch/cost-buckets/results.md"),
};

type Preset = { name: string; range: CostRange; shift: number };

const presets: Preset[] = [
  { name: "Hourly (24 h)", range: window(24 * HOUR, "hour"), shift: DAY },
  { name: "Daily (7 d)", range: window(7 * DAY, "day"), shift: DAY },
  { name: "30-day", range: window(30 * DAY, "day"), shift: DAY },
  { name: "366-day", range: window(366 * DAY, "day"), shift: DAY },
];

function window(length: number, unit: CostRange["unit"], end = END): CostRange {
  return { start: new Date(end - length).toISOString(), end: new Date(end).toISOString(), unit };
}

function shifted(range: CostRange, by: number): CostRange {
  return { ...range, start: new Date(Date.parse(range.start) - by).toISOString(), end: new Date(Date.parse(range.end) - by).toISOString() };
}

function previousWindow(range: CostRange): CostRange {
  const duration = Date.parse(range.end) - Date.parse(range.start);

  return shifted(range, duration);
}

function positiveNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value);

  return value && Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Deterministic seeded generator, so every run seeds the same history. */
function random(seed: number) {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;

    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Typed metrics shared by the candidate reader, writer and backfill.

const typedStages = [...COST_STAGE_IDS, "total"] as const;

const typedColumns = [
  "m_documents", "m_pages", "m_fc_documents", "m_fc_pages", "m_fc_amount",
  ...typedStages.flatMap((stage) => [`m_${stage}_amount`, `m_${stage}_reported`, `m_${stage}_unreported`]),
];

function typedExpressions(json: string) {
  const integer = (path: string) => `COALESCE((${json} #>> '{${path}}')::integer, 0)`;
  const amount = (path: string) => `COALESCE((${json} #>> '{${path}}')::double precision, 0)`;

  return [
    integer("documents"), integer("pages"), integer("fullyCostedDocuments"), integer("fullyCostedPages"), amount("fullyCostedAmount"),
    ...typedStages.flatMap((stage) => [
      amount(`costs,${stage},amount`), integer(`costs,${stage},reported_calls`), integer(`costs,${stage},unreported_calls`),
    ]),
  ];
}

const candidateUpsert = `INSERT INTO cost_uploads (id, day, created_at, is_multi, total_sort, page_sort, data, metrics, search_text, ${typedColumns.join(", ")})
  SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, ${typedExpressions("source.m").join(", ")} FROM (SELECT $8::jsonb AS m OFFSET 0) source
  ON CONFLICT (workspace_id, id) DO UPDATE SET is_multi = excluded.is_multi, total_sort = excluded.total_sort,
  page_sort = excluded.page_sort, data = excluded.data, metrics = excluded.metrics, search_text = excluded.search_text,
  ${typedColumns.map((column) => `${column} = excluded.${column}`).join(", ")}`;

/** Typed metric values in `typedColumns` order. */
function typedValues(metrics: CostMetrics) {
  return [
    metrics.documents, metrics.pages, metrics.fullyCostedDocuments, metrics.fullyCostedPages, metrics.fullyCostedAmount,
    ...typedStages.flatMap((stage) => [metrics.costs[stage].amount ?? 0, metrics.costs[stage].reported_calls, metrics.costs[stage].unreported_calls]),
  ];
}

const typedColumnType = (column: string) => (/amount$/.test(column) ? "double precision" : "integer");

type AggregateRow = { bucket: string } & Record<string, number>;

type Aggregate = (unit: CostRange["unit"]) => string;

/**
 * Daily ranges group by the stored day, which the candidate index keeps in order. Hourly
 * ranges read one or two days and group by hour. `$3` and `$4` are the first and last day.
 */
const aggregate = (sums: readonly string[], source: string): Aggregate => (unit) =>
  `SELECT ${unit === "hour" ? "substr(created_at, 1, 13)" : "day"} AS bucket,
  ${sums.map((sum, index) => `SUM(${sum})::double precision AS ${typedColumns[index]}`).join(", ")}
  FROM ${source} WHERE day >= $3 AND day <= $4 AND created_at >= $1 AND created_at < $2 GROUP BY 1`;

const typedAggregate = aggregate(typedColumns, "cost_uploads");

const jsonAggregate = aggregate(typedExpressions("m"), "cost_uploads CROSS JOIN LATERAL (SELECT metrics::jsonb AS m OFFSET 0) parsed");

const aggregateParameters = (range: CostRange) =>
  [range.start, range.end, range.start.slice(0, 10), new Date(Date.parse(range.end) - 1).toISOString().slice(0, 10)];

function metricsFromRow(row: AggregateRow): CostMetrics {
  const metrics = emptyMetrics();

  for (const stage of typedStages) {
    metrics.costs[stage] = costAmount(row[`m_${stage}_amount`], row[`m_${stage}_reported`], row[`m_${stage}_unreported`]);
  }

  return {
    ...metrics,
    documents: row.m_documents ?? 0, pages: row.m_pages ?? 0, fullyCostedDocuments: row.m_fc_documents ?? 0,
    fullyCostedPages: row.m_fc_pages ?? 0, fullyCostedAmount: row.m_fc_amount ?? 0,
  };
}

function bucketKeys(range: CostRange) {
  if (range.unit !== "hour") return costRangeDays(range);

  return Array.from({ length: (Date.parse(range.end) - Date.parse(range.start)) / HOUR }, (_, index) =>
    new Date(Date.parse(range.start) + index * HOUR).toISOString().slice(0, 13));
}

type Reader = (db: PostgresDatabase, range: CostRange) => Promise<Map<string, CostMetrics>>;

/** The production overview's bucket read: one keyed lookup per window. */
const readBuckets: Reader = async (db, range) => {
  const rows = await db.all<{ bucket: string; data: string }>("SELECT bucket, data FROM cost_buckets WHERE bucket = ANY($1)", bucketKeys(range));

  return new Map(rows.map((row) => [row.bucket, decodeCost<CostMetrics>(row)]));
};

const aggregateReader = (sql: Aggregate): Reader => async (db, range) => {
  const rows = await db.all<AggregateRow>(sql(range.unit), ...aggregateParameters(range));

  return new Map(rows.map((row) => [row.bucket, metricsFromRow(row)]));
};

/** What differs between designs: per-bucket metrics and totals for the current and prior windows. */
async function readOverviewMetrics(db: PostgresDatabase, reader: Reader, range: CostRange) {
  const results = [];

  for (const part of [range, previousWindow(range)]) {
    const metrics = await reader(db, part);
    const buckets = bucketKeys(part).map((key) => metrics.get(key) ?? emptyMetrics());
    results.push({ buckets, totals: buckets.reduce((sum, bucket) => addMetrics(sum, bucket), emptyMetrics()) });
  }

  return results;
}

// ---------------------------------------------------------------------------
// Seeding

type Seeded = { upload: CostUpload; documents: CostDocument[]; metrics: CostMetrics };

type UploadRow = {
  id: string; day: string; created_at: string; is_multi: number; total_sort: number; page_sort: number;
  data: string; metrics: string; search_text: string; typed: number[];
};

type DocumentRow = { id: string; upload_id: string; day: string; created_at: string; eligible: number; sample_key: string; data: string };

function receipt(next: () => number, low: number, spread: number, unreportedRate: number): CostAmount {
  if (next() < unreportedRate) return costAmount(0, 0, 1);

  return costAmount(next() < 0.05 ? 0 : low + next() * spread, 1, 0);
}

/** Mirrors the projection's refresh for a generated upload: same allocation, totals and metrics rules. */
function seedUpload(index: number, total: number, start: number, span: number, next: () => number): Seeded {
  const id = `u${index.toString(36).padStart(5, "0")}`;
  const created_at = new Date(Math.floor(start + ((index + next()) / total) * span)).toISOString();
  const packet = next() < 1 / 17;
  const childCount = packet ? 2 + Math.floor(next() * 5) : 1;
  const deleted = next() < 0.05;
  const owners = new Map<string, ProcessingCosts>();
  const children: Array<{ id: string; pages: number[]; status: string }> = [];
  let page = 1;

  for (let child = 0; child < childCount; child++) {
    const childId = packet ? `${id}-${child}` : id;
    const pages = Array.from({ length: 1 + Math.floor(next() ** 2 * 12) }, () => page++);
    const roll = next();
    const status = roll < 0.96 ? "completed" : roll < 0.985 ? "failed" : "queued";
    const costs = emptyCosts();
    const calls = Array.from({ length: next() < 0.1 ? 2 : 1 }, () => receipt(next, 0.002, 0.03, 0.03));
    costs.extraction = sumCosts(calls);

    if (next() < 0.08) costs.auto_template = receipt(next, 0.005, 0.01, 0.03);
    owners.set(childId, costs);
    children.push({ id: childId, pages, status });
  }

  const excluded = packet ? Array.from({ length: Math.floor(next() * 3) }, () => page++) : [];
  const pageNumbers = Array.from({ length: page - 1 }, (_, number) => number + 1);

  if (packet) owners.set(id, { ...emptyCosts(), split: sumCosts(Array.from({ length: next() < 0.2 ? 2 : 1 }, () => receipt(next, 0.01, 0.03, 0.04))) });
  const packetSplit = owners.get(id)?.split ?? costAmount();

  const documents: CostDocument[] = children.map((child) => {
    const costs = { ...(owners.get(child.id) ?? emptyCosts()) };

    if (packet) {
      costs.split = allocateCost(packetSplit, child.pages.length, pageNumbers.length || 1);
      costs.split_allocation = { document_pages: child.pages.length, packet_pages: pageNumbers.length };
    }

    costs.total = totalStageCost(costs);

    return {
      id: child.id, kind: "document", name: `${child.id}.pdf`, templateId: "tpl", template: "Invoice",
      pages: child.pages.length, pageNumbers: child.pages, created_at, status: child.status, deleted,
      retried: costs.extraction.reported_calls + costs.extraction.unreported_calls > 1, costs,
    };
  });

  const costs = emptyCosts();

  if (packet) {
    for (const stage of COST_STAGE_IDS) costs[stage] = sumCosts([...owners.values()].map((owner) => owner[stage]));
    costs.split = packetSplit;
    costs.excluded_pages_cost = allocateCost(packetSplit, excluded.length, pageNumbers.length || 1);
  } else Object.assign(costs, documents[0]!.costs);
  costs.total = totalStageCost(costs);

  const upload: CostUpload = {
    id, kind: packet ? "packet" : "document", name: `${id}.pdf`, created_at,
    status: packet ? "completed" : documents[0]!.status, pages: pageNumbers.length, pageNumbers,
    excludedPages: excluded.length, excludedPageNumbers: excluded, deleted, documentCount: documents.length, costs,
  };

  const metrics = { ...emptyMetrics(), costs };

  for (const document of documents) {
    metrics.documents += 1;
    metrics.pages += document.pages;

    if (fullyCosted(document)) {
      metrics.fullyCostedDocuments += 1;
      metrics.fullyCostedPages += document.pages;
      metrics.fullyCostedAmount += document.costs.total.amount ?? 0;
    }
  }

  return { upload, documents, metrics };
}

async function seed(database: TestControlDatabase) {
  const days = Math.round(settings.months * 30.44);
  const start = END - days * DAY;
  const documentsPerUpload = (16 + 4) / 17;
  const total = Math.round((settings.documentsPerMonth * 12 / 365) * days / documentsPerUpload);
  const next = random(136);
  const buckets = new Map<string, CostMetrics>();
  const chunk = 5_000;
  let documents = 0;

  for (let first = 0; first < total; first += chunk) {
    const uploads: UploadRow[] = [];
    const children: DocumentRow[] = [];

    for (let index = first; index < Math.min(total, first + chunk); index++) {
      const seeded = seedUpload(index, total, start, days * DAY, next);
      const { upload } = seeded;

      for (const key of [upload.created_at.slice(0, 10), upload.created_at.slice(0, 13)])
        buckets.set(key, addMetrics(buckets.get(key) ?? emptyMetrics(), seeded.metrics));

      uploads.push({
        id: upload.id, day: upload.created_at.slice(0, 10), created_at: upload.created_at, is_multi: Number(seeded.documents.length > 1),
        total_sort: upload.costs.total.amount ?? -1,
        page_sort: upload.costs.total.amount === null || !upload.pages ? -1 : upload.costs.total.amount / upload.pages,
        data: JSON.stringify(upload), metrics: JSON.stringify(seeded.metrics),
        search_text: [upload.name, ...seeded.documents.map((document) => `${document.name} ${document.template}`)].join(" ").toLowerCase(),
        typed: typedValues(seeded.metrics),
      });

      for (const document of seeded.documents) {
        children.push({
          id: document.id, upload_id: upload.id, day: upload.created_at.slice(0, 10), created_at: upload.created_at,
          eligible: Number(fullyCosted(document)), sample_key: createHash("sha256").update(document.id).digest("hex").slice(0, 16),
          data: JSON.stringify(document),
        });
      }
    }

    documents += children.length;
    await database.admin.transaction(async (db) => {
      await db.run("SELECT set_config('app.workspace_id', $1, true)", WORKSPACE);
      await db.run(`INSERT INTO cost_uploads (id, day, created_at, is_multi, total_sort, page_sort, data, metrics, search_text, ${typedColumns.join(", ")})
        SELECT id, day, created_at, is_multi, total_sort, page_sort, data, metrics, search_text,
          ${typedColumns.map((column, index) => `(typed->>${index})::${typedColumnType(column)}`).join(", ")}
        FROM jsonb_to_recordset($1::jsonb) AS u(id text, day text, created_at text, is_multi integer,
          total_sort double precision, page_sort double precision, data text, metrics text, search_text text, typed jsonb)`, JSON.stringify(uploads));
      await db.run(`INSERT INTO cost_documents (id, upload_id, day, created_at, eligible, sample_key, data)
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(id text, upload_id text, day text, created_at text,
          eligible integer, sample_key text, data text)`, JSON.stringify(children));
    });
  }

  await database.admin.transaction(async (db) => {
    await db.run("SELECT set_config('app.workspace_id', $1, true)", WORKSPACE);
    await db.run("INSERT INTO cost_buckets (bucket, data) SELECT key, value FROM jsonb_each_text($1::jsonb)",
      JSON.stringify(Object.fromEntries([...buckets].map(([key, metrics]) => [key, JSON.stringify(metrics)]))));
  });

  return { uploads: total, documents, buckets: buckets.size, days };
}

// ---------------------------------------------------------------------------
// Measurement helpers

function percentile(values: readonly number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);

  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
}

type Latency = { p50: number; p95: number; max: number };

function latency(samples: readonly number[]): Latency {
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), max: Math.max(...samples) };
}

async function timed<T>(work: () => Promise<T>) {
  const started = performance.now();
  await work();

  return performance.now() - started;
}

function snapshotRead(pool: TestControlDatabase["pool"]) {
  const workspace = bindPostgresWorkspace(pool, WORKSPACE);

  return (reader: Reader, range: CostRange) => workspace.readSnapshot((client) => readOverviewMetrics(postgresDatabase(client), reader, range));
}

async function measureWarm(database: TestControlDatabase, reader: Reader, preset: Preset, iterations = settings.iterations) {
  const read = snapshotRead(database.pool);

  for (let warmup = 0; warmup < 3; warmup++) await read(reader, preset.range);
  const samples = [];

  for (let iteration = 0; iteration < iterations; iteration++) samples.push(await timed(() => read(reader, preset.range)));

  return latency(samples);
}

/** New connection and DISCARD ALL before each read, using a window this run has not read before. */
async function measureCold(database: TestControlDatabase, reader: Reader, preset: Preset, offset: number, iterations = 10) {
  const samples = [];

  for (let iteration = 0; iteration < iterations; iteration++) {
    const pool = createApplicationPostgresPool(new URL(database.url), database.secret, 1);

    try {
      await pool.query("DISCARD ALL");
      const range = shifted(preset.range, preset.shift * (offset + iteration + 1));
      samples.push(await timed(() => snapshotRead(pool)(reader, range)));
    } finally {
      await pool.end();
    }
  }

  return latency(samples);
}

function processCpuMs(pid: number) {
  const output = Bun.spawnSync(["ps", "-o", "time=", "-p", String(pid)]).stdout.toString().trim();
  const parts = output.split(":").map(Number);

  if (parts.length < 2 || parts.some((part) => !Number.isFinite(part))) throw new Error(`Cannot read CPU time for PostgreSQL backend ${pid}`);

  return parts.reduce((sum, part) => sum * 60 + part, 0) * 1000;
}

/** Serial execution, so the one backend process does all the work and its CPU time is the whole cost. */
async function measureCpu(database: TestControlDatabase, reader: Reader, preset: Preset) {
  const url = new URL(database.url);
  url.searchParams.set("options", `${url.searchParams.get("options") ?? ""} -c max_parallel_workers_per_gather=0`.trim());
  const pool = createApplicationPostgresPool(url, database.secret, 1);

  try {
    const { rows: [backend] } = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");

    if (!backend) throw new Error("No PostgreSQL backend");
    const read = snapshotRead(pool);
    await read(reader, preset.range);
    const before = processCpuMs(backend.pid);
    const started = performance.now();
    let iterations = 0;

    while (iterations < 500 && (performance.now() - started < 2_000 || iterations < 5)) {
      await read(reader, preset.range);
      iterations += 1;
    }

    return (processCpuMs(backend.pid) - before) / iterations;
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Ingestion and write load

type Interceptor = (sql: string) => { skip: true } | { sql: string };

/** Counts and times statements; the candidate interceptor drops bucket statements and writes typed columns. */
function instrumented(db: PostgresDatabase, intercept: Interceptor | null, counters: { bucket: number; other: number; bucketMs: number }) {
  async function call<T>(sql: string, fallback: T, execute: (sql: string) => Promise<T>) {
    const decision = intercept?.(sql) ?? { sql };

    if ("skip" in decision) return fallback;
    const bucket = decision.sql.includes("cost_buckets");
    const started = performance.now();

    try {
      return await execute(decision.sql);
    } finally {
      if (bucket) {
        counters.bucket += 1;
        counters.bucketMs += performance.now() - started;
      } else counters.other += 1;
    }
  }

  const wrapped: PostgresDatabase = {
    all: <Row extends object>(sql: string, ...parameters: Parameters<PostgresDatabase["all"]>[1][]) =>
      call<Row[]>(sql, [], (statement) => db.all<Row>(statement, ...parameters)),
    get: <Row extends object>(sql: string, ...parameters: Parameters<PostgresDatabase["get"]>[1][]) =>
      call<Row | null>(sql, null, (statement) => db.get<Row>(statement, ...parameters)),
    run: (sql, ...parameters) => call(sql, 0, (statement) => db.run(statement, ...parameters)),
    transaction: (work) => db.transaction(() => work(wrapped)),
    forWorkspace: (id) => db.forWorkspace(id),
  };

  return wrapped;
}

const candidateWriter: Interceptor = (sql) => {
  if (sql.includes("cost_buckets")) return { skip: true };

  return { sql: sql.trimStart().startsWith("INSERT INTO cost_uploads") ? candidateUpsert : sql };
};

function productStores(pool: TestControlDatabase["pool"]) {
  const workspace = bindPostgresWorkspace(pool, WORKSPACE);

  return { workspace, jobs: createPostgresExtractionQueueStore(workspace), calls: createPostgresModelCostStore(workspace) };
}

async function addUpload(stores: ReturnType<typeof productStores>, jobId: string, submittedAt: string) {
  await stores.jobs.createQueuedExtractionJob({
    jobId, templateId: "tpl", templateVersion: 1, sourceFileKey: `${jobId}.pdf`, sourceMimeType: "application/pdf",
    sourceName: `${jobId}.pdf`, sourceFilePageCount: 3, submittedAt,
  });
  await charge(stores, jobId, submittedAt);
}

async function charge(stores: ReturnType<typeof productStores>, ownerId: string, at: string) {
  const observer = stores.calls.modelCallObserver({ ownerId, stage: "extraction", model: "model", configurationRevision: 1, now: () => at });
  const started = await observer.started();
  await observer.finished(started, {
    cost: 0.01, currency: "USD", cost_source: "usage.cost", request_id: null, input_tokens: null, output_tokens: null, cached_input_tokens: null,
  });
}

async function project(workspace: ReturnType<typeof bindPostgresWorkspace>, intercept: Interceptor | null, counters = { bucket: 0, other: 0, bucketMs: 0 }) {
  let transactions = 0;

  while (await workspace.transaction((client) => processPostgresCostUpdates(instrumented(postgresDatabase(client), intercept, counters), 50, 60_000)))
    transactions += 1;

  return { counters, transactions: transactions + 1 };
}

/**
 * Two writers add uploads in the newest hour and project them while reads run. The rate
 * (default 25 uploads/s, several hundred times the average arrival rate) is bounded so that
 * ingested rows do not swamp the measured windows of later phases.
 */
function startIngestion(database: TestControlDatabase, prefix: string, intercept: Interceptor | null) {
  const stores = productStores(database.pool);
  const interval = 2000 / settings.ingestRate;
  let stopped = false;
  let added = 0;
  const started = performance.now();

  const writer = async (lane: number) => {
    for (let index = 0; !stopped; index++) {
      const due = started + (index + lane / 2) * interval;
      await Bun.sleep(Math.max(0, due - performance.now()));
      await addUpload(stores, `${prefix}-${lane}-${index}`, new Date(END - HOUR + (index % 3600) * 1000).toISOString());
      await stores.workspace.transaction((client) => processPostgresCostUpdates(instrumented(postgresDatabase(client), intercept, { bucket: 0, other: 0, bucketMs: 0 }), 50, 250));
      added += 1;
    }
  };

  const writers = [writer(0), writer(1)];

  return async () => {
    stopped = true;
    await Promise.all(writers);

    return added / ((performance.now() - started) / 1000);
  };
}

async function backendWal(pool: TestControlDatabase["pool"]) {
  await pool.query("SELECT pg_stat_force_next_flush()");

  const { rows: [wal] } = await pool.query<{ bytes: string; records: string }>(
    "SELECT wal_bytes::text AS bytes, wal_records::text AS records FROM pg_stat_get_backend_wal(pg_backend_pid())",
  );

  return { bytes: Number(wal?.bytes ?? 0), records: Number(wal?.records ?? 0) };
}

/** Refreshes a set of new uploads, 50 per hour, then a late receipt for each, on one connection. */
async function measureWrites(database: TestControlDatabase, prefix: string, intercept: Interceptor | null) {
  const setup = productStores(database.pool);
  const ids = Array.from({ length: settings.writeUploads }, (_, index) => `${prefix}-${index}`);

  // Finish ingestion left from the read phase, so the measured passes refresh only these uploads.
  await project(setup.workspace, intercept);

  for (const [index, id] of ids.entries()) await addUpload(setup, id, new Date(END - 12 * HOUR + Math.floor(index / 50) * HOUR + (index % 50) * 1000).toISOString());
  const pool = createApplicationPostgresPool(new URL(database.url), database.secret, 1);

  try {
    const workspace = bindPostgresWorkspace(pool, WORKSPACE);
    const passes = [];

    for (const pass of ["new uploads", "late receipts"]) {
      if (pass === "late receipts") for (const id of ids) await charge(setup, id, new Date(END - HOUR).toISOString());
      await backendWal(pool);
      const before = await backendWal(pool);
      const started = performance.now();
      const { counters, transactions } = await project(workspace, intercept);
      const elapsed = performance.now() - started;
      const after = await backendWal(pool);

      passes.push({
        pass, msPerUpload: elapsed / ids.length, transactions,
        statementsPerUpload: (counters.bucket + counters.other) / ids.length, bucketStatementsPerUpload: counters.bucket / ids.length,
        bucketMsPerUpload: counters.bucketMs / ids.length, walBytesPerUpload: (after.bytes - before.bytes) / ids.length,
        walRecordsPerUpload: (after.records - before.records) / ids.length,
      });
    }

    return passes;
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Storage, equivalence and plans

async function relationSizes(database: TestControlDatabase) {
  const rows = await database.admin.all<{ name: string; kind: string; bytes: string }>(
    `SELECT c.relname AS name, c.relkind::text AS kind, pg_relation_size(c.oid)::text AS bytes FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema()
       AND (c.relname LIKE 'cost\\_%' OR c.relname LIKE 'idx\\_cost\\_%')
     UNION ALL SELECT t.relname || ' (toast)', 't', (pg_relation_size(t.reltoastrelid) + COALESCE((
       SELECT SUM(pg_relation_size(i.indexrelid)) FROM pg_index i WHERE i.indrelid = t.reltoastrelid), 0))::text
     FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = current_schema() AND t.relname LIKE 'cost\\_%' AND t.relkind = 'r' AND t.reltoastrelid <> 0
     ORDER BY 1`,
  );

  return new Map(rows.map((row) => [row.name, Number(row.bytes)]));
}

function sumSizes(sizes: Map<string, number>, include: (name: string) => boolean) {
  return [...sizes].reduce((sum, [name, bytes]) => sum + (include(name) ? bytes : 0), 0);
}

const isCostProjection = (name: string) => /^(cost_(uploads|documents|buckets)|idx_cost_uploads)/.test(name);

function compareMetrics(expected: CostMetrics, actual: CostMetrics) {
  let countsMatch = true;
  let amountDifference = 0;

  for (const key of ["documents", "pages", "fullyCostedDocuments", "fullyCostedPages"] as const) countsMatch &&= expected[key] === actual[key];
  amountDifference = Math.max(amountDifference, Math.abs(expected.fullyCostedAmount - actual.fullyCostedAmount));

  for (const stage of typedStages) {
    const [a, b] = [expected.costs[stage], actual.costs[stage]];
    countsMatch &&= a.reported_calls === b.reported_calls && a.unreported_calls === b.unreported_calls && a.complete === b.complete
      && (a.amount === null) === (b.amount === null);
    amountDifference = Math.max(amountDifference, Math.abs((a.amount ?? 0) - (b.amount ?? 0)));
  }

  return { countsMatch, amountDifference };
}

/** Every stored bucket against SQL aggregation of the same snapshot, plus sampling quotas for each preset. */
async function checkEquivalence(database: TestControlDatabase) {
  const read = snapshotRead(database.pool);
  const workspace = bindPostgresWorkspace(database.pool, WORKSPACE);
  const typed = aggregateReader(typedAggregate);

  const all = await workspace.readSnapshot(async (client) => {
    const db = postgresDatabase(client);
    const stored = await db.all<{ bucket: string; data: string }>("SELECT bucket, data FROM cost_buckets");
    const aggregated = new Map<string, CostMetrics>();
    const everything = { start: "0000-01-01T00:00:00.000Z", end: "9999-12-31T00:00:00.000Z" };

    for (const unit of ["hour", "day"] as const) for (const [key, metrics] of await typed(db, { ...everything, unit })) aggregated.set(key, metrics);

    return { stored: new Map(stored.map((row) => [row.bucket, decodeCost<CostMetrics>(row)])), aggregated };
  });

  let mismatched = 0;
  let amountDifference = 0;

  for (const key of new Set([...all.stored.keys(), ...all.aggregated.keys()])) {
    const result = compareMetrics(all.stored.get(key) ?? emptyMetrics(), all.aggregated.get(key) ?? emptyMetrics());

    if (!result.countsMatch) mismatched += 1;
    amountDifference = Math.max(amountDifference, result.amountDifference);
  }

  let quotasMatch = true;

  for (const preset of presets) {
    const [buckets, aggregated] = [await read(readBuckets, preset.range), await read(typed, preset.range)];
    quotasMatch &&= JSON.stringify(quotas(buckets[0]!.buckets)) === JSON.stringify(quotas(aggregated[0]!.buckets));
  }

  return { buckets: all.stored.size, mismatched, amountDifference, quotasMatch };
}

/** The overview's deterministic sample quotas, which depend only on per-bucket fully costed counts. */
function quotas(buckets: readonly CostMetrics[]) {
  const result = buckets.map(() => 0);
  let remaining = Math.min(512, buckets.reduce((sum, bucket) => sum + bucket.fullyCostedDocuments, 0));

  while (remaining > 0) {
    for (const [index, bucket] of buckets.entries()) {
      if (result[index]! < bucket.fullyCostedDocuments) {
        result[index]! += 1;
        remaining -= 1;
      }

      if (!remaining) break;
    }
  }

  return result;
}

async function plan(database: TestControlDatabase, sql: string, parameters: ReadonlyArray<string | number | readonly string[]>) {
  return bindPostgresWorkspace(database.pool, WORKSPACE).readSnapshot(async (client) => {
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${sql}`, [...parameters]);

    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  });
}

// ---------------------------------------------------------------------------

type ReadResult = { design: string; preset: string; warm: Latency; ingesting: Latency; cold: Latency; cpuMs: number };

async function measureReads(
  database: TestControlDatabase, design: string, reader: Reader, ingestPrefix: string, intercept: Interceptor | null,
  { iterations = settings.iterations, coldIterations = 10 } = {},
) {
  const results: ReadResult[] = [];
  let ingestRate = 0;

  for (const [index, preset] of presets.entries()) {
    const warm = await measureWarm(database, reader, preset, iterations);
    const cold = await measureCold(database, reader, preset, index * 10, coldIterations);
    const cpuMs = await measureCpu(database, reader, preset);
    const stop = startIngestion(database, `${ingestPrefix}-${index}`, intercept);
    const ingesting = await measureWarm(database, reader, preset, iterations);
    ingestRate = Math.max(ingestRate, await stop());
    results.push({ design, preset: preset.name, warm, ingesting, cold, cpuMs });
    log(`${design} ${preset.name}: warm p95 ${warm.p95.toFixed(2)} ms, ingesting p95 ${ingesting.p95.toFixed(2)} ms, cold p95 ${cold.p95.toFixed(2)} ms, CPU ${cpuMs.toFixed(2)} ms`);
  }

  return { results, ingestRate };
}

async function measureOverview(database: TestControlDatabase) {
  const costs = createPostgresWorkspaceCostStore(bindPostgresWorkspace(database.pool, WORKSPACE));
  const results = [];

  const iterations = Math.min(settings.iterations, 20);

  for (const preset of presets) {
    const list = () => costs.listCostUploads({ ...preset.range, sort: "total", kind: "all", search: "" });
    await costs.getCostOverview(preset.range);
    await list();
    const overview = [];
    const listing = [];

    for (let iteration = 0; iteration < iterations; iteration++) {
      overview.push(await timed(() => costs.getCostOverview(preset.range)));
      listing.push(await timed(list));
    }

    results.push({ preset: preset.name, overview: latency(overview), listing: latency(listing) });
  }

  return results;
}

function log(message: string) {
  process.stderr.write(`[cost-buckets] ${message}\n`);
}

const ms = (value: number) => `${value.toFixed(value < 10 ? 2 : 1)} ms`;

const mib = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`;

const noResults: ReadResult[] = [];

const skipped = { results: noResults, ingestRate: 0 };

/** Adds typed columns' values to rows written without them, times a full rewrite and builds the covering index. */
async function expand(database: TestControlDatabase, uploads: number) {
  const backfill = (where: string) => database.admin.run(
    `UPDATE cost_uploads SET (${typedColumns.join(", ")}) = (SELECT ${typedExpressions("m").join(", ")} FROM (SELECT metrics::jsonb AS m OFFSET 0) parsed) WHERE ${where}`);

  const pendingBackfill = await timed(() => backfill("m_documents IS NULL"));
  let weekRows = 0;
  const week = await timed(async () => { weekRows = await backfill(`created_at >= '${new Date(END - 7 * DAY).toISOString()}'`); });

  const index = await timed(() => database.admin.transaction(async (db) => {
    await db.run("SET LOCAL maintenance_work_mem = '256MB'");
    await db.run(`CREATE INDEX cost_uploads_metrics ON cost_uploads (workspace_id, day, created_at) INCLUDE (${typedColumns.join(", ")})`);
  }));

  await database.admin.run("VACUUM (ANALYZE) cost_uploads");

  return { pendingBackfill, weekRows, week, fullBackfill: (week / weekRows) * uploads, index };
}

async function measureCandidates(database: TestControlDatabase, uploads: number) {
  const json = await measureReads(database, "JSON aggregation", aggregateReader(jsonAggregate), "ingest-json", null, { iterations: 5, coldIterations: 3 });
  const expansion = await expand(database, uploads);
  const sizes = await relationSizes(database);

  const typedBytes = await database.admin.get<{ bytes: string }>(
    `SELECT SUM(${typedColumns.map((column) => `pg_column_size(${column})`).join(" + ")})::text AS bytes FROM cost_uploads`);

  const equivalence = await checkEquivalence(database);
  log(`equivalence: ${equivalence.mismatched} of ${equivalence.buckets} buckets differ in counts; max amount difference ${equivalence.amountDifference}`);
  const widest = presets[3]!.range;

  const plans = {
    buckets: await plan(database, "SELECT bucket, data FROM cost_buckets WHERE bucket = ANY($1)", [bucketKeys(widest)]),
    typed: await plan(database, typedAggregate("day"), aggregateParameters(widest)),
  };

  const typed = await measureReads(database, "Typed SQL aggregation", aggregateReader(typedAggregate), "ingest-typed", candidateWriter);
  const writes = await measureWrites(database, "write-typed", candidateWriter);

  return { json, typed, writes, expansion, storage: { sizes, typedBytes: Number(typedBytes?.bytes ?? 0) }, equivalence, plans };
}

async function run() {
  const phases = new Set((process.env.COST_BENCH_PHASES ?? "reads,writes,candidates").split(","));
  await using database = await createTestControlDatabase({}, 8);
  await database.seedWorkspaces(WORKSPACE);
  await createPostgresWorkspaceTemplateStore(bindPostgresWorkspace(database.pool, WORKSPACE)).createTemplate({
    templateId: "tpl", name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: new Date(END - 400 * DAY).toISOString(),
  });

  // Typed columns exist from the start but stay unindexed until the candidate phase. Bucket-phase
  // writes leave them unset, as a predecessor release would; the expansion backfills those rows.
  for (const column of typedColumns) await database.admin.run(`ALTER TABLE cost_uploads ADD COLUMN ${column} ${typedColumnType(column)}`);

  log(`seeding ${settings.months} months at ${settings.documentsPerMonth} Documents/month`);
  const seedStarted = performance.now();
  const seeded = await seed(database);

  for (const table of ["cost_uploads", "cost_documents", "cost_buckets"]) await database.admin.run(`VACUUM (ANALYZE) ${table}`);
  log(`seeded ${seeded.uploads} uploads, ${seeded.documents} Documents, ${seeded.buckets} buckets in ${((performance.now() - seedStarted) / 1000).toFixed(0)} s`);

  const bucketReads = phases.has("reads") ? await measureReads(database, "Buckets", readBuckets, "ingest-buckets", null) : skipped;
  const overview = phases.has("reads") ? await measureOverview(database) : [];
  const bucketWrites = phases.has("writes") ? await measureWrites(database, "write-buckets", null) : [];
  const candidates = phases.has("candidates") ? await measureCandidates(database, seeded.uploads) : null;

  const report = render({ seeded, bucketReads, overview, bucketWrites, candidates });
  await mkdir(dirname(settings.output), { recursive: true });
  await writeFile(settings.output, report);
  process.stdout.write(report);
}

type Report = {
  seeded: Awaited<ReturnType<typeof seed>>;
  bucketReads: Awaited<ReturnType<typeof measureReads>>;
  overview: Awaited<ReturnType<typeof measureOverview>>;
  bucketWrites: Awaited<ReturnType<typeof measureWrites>>;
  candidates: Awaited<ReturnType<typeof measureCandidates>> | null;
};

function renderCandidates({ storage: { sizes, typedBytes }, expansion, equivalence, plans }: NonNullable<Report["candidates"]>) {
  const index = sizes.get("cost_uploads_metrics") ?? 0;
  const projection = sumSizes(sizes, isCostProjection) - index;
  const added = typedBytes + index;
  const buckets = sumSizes(sizes, (name) => name.startsWith("cost_buckets"));

  return [
    "## Storage",
    "",
    "| Relation | Size |",
    "| --- | ---: |",
    ...[...sizes].map(([name, bytes]) => `| ${name} | ${mib(bytes)} |`),
    "",
    `Cost projection tables without the candidate index: ${mib(projection)}, including ${mib(typedBytes)} of typed column values. The typed values and covering index add ${mib(added)}; dropping buckets would save ${mib(buckets)}. Net change: ${(((added - buckets) / (projection - typedBytes)) * 100).toFixed(1)}%.`,
    "",
    `Expansion: backfilling rows written without typed values took ${ms(expansion.pendingBackfill)}. Rewriting the newest week (${expansion.weekRows.toLocaleString("en-US")} rows) took ${ms(expansion.week)}, about ${(expansion.fullBackfill / 1000).toFixed(0)} s for every upload. The covering index took ${ms(expansion.index)}.`,
    "",
    "## Equivalence",
    "",
    `${equivalence.mismatched} of ${equivalence.buckets} stored buckets differ from SQL aggregation in counts. Largest amount difference: ${equivalence.amountDifference.toExponential(2)} USD. Sampling quotas ${equivalence.quotasMatch ? "match" : "differ"} for every range.`,
    "",
    "## 366-day plans",
    "",
    "```text",
    "-- buckets",
    plans.buckets,
    "-- typed SQL aggregation",
    plans.typed,
    "```",
    "",
  ];
}

function render(report: Report) {
  const { candidates } = report;
  const reads = [...report.bucketReads.results, ...candidates?.json.results ?? [], ...candidates?.typed.results ?? []];
  const writes = [["Buckets", report.bucketWrites] as const, ["Typed SQL aggregation", candidates?.writes ?? []] as const];

  return [
    "# Cost bucket benchmark",
    "",
    `- PostgreSQL in a private schema; ${report.seeded.uploads.toLocaleString("en-US")} uploads, ${report.seeded.documents.toLocaleString("en-US")} Documents and ${report.seeded.buckets.toLocaleString("en-US")} buckets over ${report.seeded.days} days (${settings.documentsPerMonth.toLocaleString("en-US")} Documents/month).`,
    `- ${settings.iterations} warm iterations and 10 cold iterations (5 and 3 for JSON aggregation). Each read covers the current and prior windows in one REPEATABLE READ Workspace snapshot.`,
    "- Cold: a new connection and DISCARD ALL, with a window not read before. Shared buffers and the OS page cache are not dropped.",
    "- CPU: PostgreSQL backend CPU time per read with parallel query disabled.",
    `- Ingestion: two writers adding uploads in the newest hour at up to ${settings.ingestRate} uploads/s and projecting them (${report.bucketReads.ingestRate.toFixed(0)} uploads/s with buckets, ${(candidates?.typed.ingestRate ?? 0).toFixed(0)} uploads/s with typed columns).`,
    "",
    "## Reads",
    "",
    "| Design | Range | Warm p50 | Warm p95 | Ingesting p95 | Cold p95 | CPU/read |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ...reads.map((row) => `| ${row.design} | ${row.preset} | ${ms(row.warm.p50)} | ${ms(row.warm.p95)} | ${ms(row.ingesting.p95)} | ${ms(row.cold.p95)} | ${ms(row.cpuMs)} |`),
    "",
    "End-to-end store reads with buckets: `getCostOverview` (metadata, buckets, samples and search costs) and the first `listCostUploads` page by total cost:",
    "",
    "| Range | Overview p50 | Overview p95 | List p50 | List p95 |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...report.overview.map((row) => `| ${row.preset} | ${ms(row.overview.p50)} | ${ms(row.overview.p95)} | ${ms(row.listing.p50)} | ${ms(row.listing.p95)} |`),
    "",
    "## Writes",
    "",
    `${settings.writeUploads} uploads, 50 per hour, refreshed in production batches of 50 on one connection.`,
    "",
    "| Design | Pass | ms/upload | Statements/upload | Bucket statements/upload | Bucket ms/upload | WAL bytes/upload | WAL records/upload |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...writes.flatMap(([design, passes]) =>
      passes.map((row) => `| ${design} | ${row.pass} | ${row.msPerUpload.toFixed(3)} | ${row.statementsPerUpload.toFixed(2)} | ${row.bucketStatementsPerUpload.toFixed(2)} | ${row.bucketMsPerUpload.toFixed(3)} | ${row.walBytesPerUpload.toFixed(0)} | ${row.walRecordsPerUpload.toFixed(1)} |`)),
    "",
    ...candidates ? renderCandidates(candidates) : [],
  ].join("\n");
}

await run();
