import { isJsonObject, isNumber, isString, parseJson } from "../../shared/json";
import { costRangeDays, type CostDocument, type CostMetrics, type CostRange, type CostUpload } from "../../shared/workspaceCosts";
import { decodeCost, processPostgresCostUpdates, readPostgresCostDocuments, readPostgresCostUpload } from "./postgresCostProjection";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { addMetrics, emptyMetrics } from "./workspaceCostProjection";
import type { CostListQuery } from "./workspaceCostQueries";
import { readPostgresSearchCosts } from "./workspaceModelCosts";

type Position = { id: string; value: number | string };

type UploadRow = Position & { data: string };

const PAGE_SIZE = 50;


const EXPORT_LIMIT = 25000;

const fingerprint = (query: CostListQuery) =>
  JSON.stringify([query.start, query.end, query.unit, query.sort, query.kind, query.search]);

function readCursor(query: CostListQuery): Position | null {
  if (!query.cursor) return null;

  try {
    if (query.cursor.length > 4000) throw new Error();
    const parsed = parseJson(Buffer.from(query.cursor, "base64url").toString());

    if (
      !isJsonObject(parsed) ||
      parsed.query !== fingerprint(query) ||
      !isString(parsed.id) ||
      parsed.id.length > 200 ||
      (query.sort === "recent"
        ? !isString(parsed.value) || !Number.isFinite(Date.parse(parsed.value))
        : !isNumber(parsed.value) || !Number.isFinite(parsed.value))
    )
      throw new Error();

    if (!isString(parsed.value) && !isNumber(parsed.value)) throw new Error();

    return { id: parsed.id, value: parsed.value };
  } catch {
    throw new RangeError("Invalid cost cursor for this query.");
  }
}

function partitions(range: CostRange) {
  if (range.unit !== "hour") return costRangeDays(range);

  return Array.from({ length: (Date.parse(range.end) - Date.parse(range.start)) / 3600000 }, (_, index) =>
    new Date(Date.parse(range.start) + index * 3600000).toISOString().slice(0, 13),
  );
}

/**
 * Bounds of each bucket for per-bucket index walks. Forced row-level security keeps
 * non-leakproof functions such as `substr` out of index conditions, so hourly walks
 * cannot use an expression on `created_at`. Each walk instead uses the day index and
 * filters by the bucket's leakproof `created_at` range.
 */
function partitionBounds(range: CostRange) {
  const step = range.unit === "hour" ? 3600000 : 86400000;

  return partitions(range).map((key) => {
    const start = range.unit === "hour" ? `${key}:00:00.000Z` : `${key}T00:00:00.000Z`;

    return { bucket: key, day: key.slice(0, 10), start, end: new Date(Date.parse(start) + step).toISOString() };
  });
}

async function bucketRows(db: PostgresDatabase, range: CostRange) {
  const keys = partitions(range);
  const rows = await db.all<{ bucket: string; data: string }>("SELECT bucket, data FROM cost_buckets WHERE bucket = ANY($1)", keys);
  const metrics = new Map(rows.map((row) => [row.bucket, decodeCost<CostMetrics>(row)]));

  return keys.map((key) => {
    const start = range.unit === "hour" ? `${key}:00:00.000Z` : `${key}T00:00:00.000Z`;

    return { ...(metrics.get(key) ?? emptyMetrics()), key, start, date: key.slice(0, 10), hour: new Date(start).getUTCHours() };
  });
}

/**
 * Projected figures lag behind receipts and Documents by the uploads still waiting
 * in `cost_dirty`. `pendingUploads` reports that lag; `updating` is true while any wait.
 */
async function projectionState(db: PostgresDatabase) {
  const row = await db.get<{ earliest: string | null; pending: number }>(
    `SELECT (SELECT created_at FROM cost_uploads ORDER BY created_at, id LIMIT 1) AS earliest,
      (SELECT COUNT(*)::integer FROM cost_dirty) AS pending`,
  );

  const pendingUploads = row?.pending ?? 0;

  return {
    earliest: row?.earliest ?? null, updating: pendingUploads > 0, pendingUploads, historyBuilding: false,
    generatedAt: new Date().toISOString(),
  };
}

async function readCandidates(db: PostgresDatabase, query: CostListQuery, position: Position | null, limit: number) {
  const column = query.sort === "recent" ? "created_at" : query.sort === "total" ? "total_sort" : "page_sort";
  const kind = query.kind === "all" ? null : Number(query.kind === "multi");
  const search = query.search.toLowerCase();
  const pattern = search ? `%${search.replace(/[\\%_]/g, "\\$&")}%` : null;
  const parameters = [query.start, query.end, kind, position?.value ?? null, position?.id ?? null, limit, pattern];

  const conditions = `created_at >= $1 AND created_at < $2 AND ($3::integer IS NULL OR is_multi = $3)
     AND ($7::text IS NULL OR search_text LIKE $7)
     AND ($4::${column === "created_at" ? "text" : "double precision"} IS NULL OR (${column}, id) < ($4, $5))`;

  const select = `SELECT id, ${column} AS value, data FROM cost_uploads`;

  if (query.sort === "recent") {
    return db.all<UploadRow>(`${select} WHERE ${conditions} ORDER BY created_at DESC, id DESC LIMIT $6`, ...parameters);
  }

  return db.all<UploadRow>(
    `SELECT candidate.* FROM jsonb_to_recordset($8::jsonb) AS bucket(day text, start text, "end" text)
     CROSS JOIN LATERAL (
       ${select} WHERE day = bucket.day AND created_at >= bucket.start AND created_at < bucket."end" AND ${conditions}
       ORDER BY ${column} DESC, id DESC LIMIT $6
     ) candidate ORDER BY candidate.value DESC, candidate.id DESC LIMIT $6`,
    ...parameters, JSON.stringify(partitionBounds(query)),
  );
}

export function createPostgresWorkspaceCostStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function transaction<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.transaction((client) => work(postgresDatabase(client)));
  }

  const read = <T>(work: (db: PostgresDatabase) => Promise<T>) =>
    workspace.read((client) => work(postgresDatabase(client)));

  const readSnapshot = <T>(work: (db: PostgresDatabase) => Promise<T>) =>
    workspace.readSnapshot((client) => work(postgresDatabase(client)));

  return {
    processCostUpdates: (maximum?: number, budgetMs?: number) =>
      transaction((db) => processPostgresCostUpdates(db, maximum, budgetMs)),
    // Metadata, buckets, quotas, samples and search receipts share one snapshot, so a
    // concurrent refresh is either wholly visible or not at all. Search spend comes from
    // receipts and is never part of `totals`; projected totals may still lag by `pendingUploads`.
    getCostOverview: (range: CostRange) => readSnapshot(async (db) => {
      const metadata = await projectionState(db);
      const buckets = await bucketRows(db, range);
      const totals = buckets.reduce((sum, bucket) => addMetrics(sum, bucket), emptyMetrics());
      const duration = Date.parse(range.end) - Date.parse(range.start);
      const previousRange = { ...range, start: new Date(Date.parse(range.start) - duration).toISOString(), end: range.start };

      const previous = metadata.earliest && metadata.earliest <= previousRange.start
        ? (await bucketRows(db, previousRange)).reduce((sum, bucket) => addMetrics(sum, bucket), emptyMetrics())
        : null;

      const quotas = new Map<string, number>();
      let remaining = Math.min(512, totals.fullyCostedDocuments);

      while (remaining > 0) {
        for (const bucket of buckets) {
          const count = quotas.get(bucket.key) ?? 0;

          if (count < bucket.fullyCostedDocuments) {
            quotas.set(bucket.key, count + 1);
            remaining -= 1;
          }

          if (!remaining) break;
        }
      }

      const sampled = partitionBounds(range).flatMap((bounds) => {
        const quota = quotas.get(bounds.bucket);

        return quota ? [{ ...bounds, quota }] : [];
      });

      const rows = await db.all<{ bucket: string; data: string }>(
        `SELECT q.bucket, sample.data
         FROM jsonb_to_recordset($1::jsonb) AS q(bucket text, day text, start text, "end" text, quota integer)
         CROSS JOIN LATERAL (
           SELECT d.data FROM cost_documents d
           WHERE d.day = q.day AND d.created_at >= q.start AND d.created_at < q."end" AND d.eligible = 1
           ORDER BY d.sample_key, d.id LIMIT q.quota
         ) sample`,
        JSON.stringify(sampled),
      );

      const counts = new Map(buckets.map((bucket) => [bucket.key, bucket.fullyCostedDocuments]));

      const samples = rows.map((row) => ({
        ...decodeCost<CostDocument>(row),
        weight: (counts.get(row.bucket) ?? 0) / (quotas.get(row.bucket) ?? 1),
      }));

      const searchCosts = await readPostgresSearchCosts(db, range, previous ? previousRange : null);

      return { ...metadata, range, totals, previous, buckets, samples,
        sampled: samples.length < totals.fullyCostedDocuments, ...searchCosts };
    }),
    listCostUploads: (query: CostListQuery) => read(async (db) => {
      const position = readCursor(query);
      const candidates = await readCandidates(db, query, position, PAGE_SIZE + 1);
      const page = candidates.slice(0, PAGE_SIZE);
      const last = page.at(-1);

      const cursor = last && candidates.length > PAGE_SIZE
        ? Buffer.from(JSON.stringify({ id: last.id, value: last.value, query: fingerprint(query) })).toString("base64url")
        : null;

      return { ...await projectionState(db), items: page.map(decodeCost<CostUpload>), cursor, searchContinuing: false };
    }),
    listCostExport: (range: CostRange, limit = EXPORT_LIMIT) => read(async (db) => {
      const rows = await db.all<{ upload: string; document: string | null }>(
        `SELECT u.data AS upload, d.data AS document
         FROM (SELECT workspace_id, id, created_at, data FROM cost_uploads WHERE created_at >= $1 AND created_at < $2
           ORDER BY created_at, id LIMIT $3) u
         LEFT JOIN cost_documents d ON (d.workspace_id, d.upload_id) = (u.workspace_id, u.id)
         ORDER BY u.created_at, u.id, d.id`,
        range.start, range.end, limit + 1,
      );

      const uploads: Array<CostUpload & { children: CostDocument[] }> = [];

      for (const row of rows) {
        const upload = decodeCost<CostUpload>({ data: row.upload });
        let current = uploads.at(-1);

        if (current?.id !== upload.id) {
          current = { ...upload, children: [] };
          uploads.push(current);
        }

        if (row.document) current.children.push(decodeCost<CostDocument>({ data: row.document }));
      }

      const truncated = uploads.length > limit;

      const count = truncated ? await db.get<{ count: number }>(
        "SELECT COUNT(*)::integer AS count FROM cost_uploads WHERE created_at >= $1 AND created_at < $2", range.start, range.end,
      ) : null;

      return { ...await projectionState(db), range, uploads: uploads.slice(0, limit), uploadCount: count?.count ?? uploads.length, truncated };
    }),
    getCostUpload: (id: string) => read(async (db) => {
      const upload = await readPostgresCostUpload(db, id);

      return upload ? { ...upload, children: await readPostgresCostDocuments(db, id) } : null;
    }),
  };
}
