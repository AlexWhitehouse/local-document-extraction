import { expect } from "bun:test";
import type { CostMetrics } from "../../../shared/workspaceCosts";
import type { PostgresDatabase } from "../postgresConnection";
import { decodeCost } from "../postgresCostProjection";
import { addMetrics, emptyMetrics } from "../workspaceCostProjection";

type Queries = Pick<PostgresDatabase, "all">;

type UploadMetrics = { created_at: string; metrics: CostMetrics };

/** Upload snapshots and stored buckets of the Workspace the queries are scoped to. */
export async function readCostAccounting(db: Queries) {
  const uploads = await db.all<{ created_at: string; metrics: string }>(
    "SELECT created_at, metrics FROM cost_uploads WHERE workspace_id = current_setting('app.workspace_id')",
  );

  const buckets = await db.all<{ bucket: string; data: string }>(
    "SELECT bucket, data FROM cost_buckets WHERE workspace_id = current_setting('app.workspace_id')",
  );

  return {
    uploads: uploads.map((row): UploadMetrics => ({ created_at: row.created_at, metrics: decodeCost<CostMetrics>({ data: row.metrics }) })),
    buckets: new Map(buckets.map((row) => [row.bucket, decodeCost<CostMetrics>(row)])),
  };
}

/** Re-aggregates upload snapshots created in [start, end), as SQL aggregation without buckets would. */
export function sumUploadMetrics(uploads: readonly UploadMetrics[], start: string, end: string) {
  return uploads.reduce((sum, upload) =>
    upload.created_at >= start && upload.created_at < end ? addMetrics(sum, upload.metrics) : sum, emptyMetrics());
}

/** Counts match exactly, unknown amounts stay unknown and known amounts match to 1e-12 USD. */
export function expectSameMetrics(actual: CostMetrics, expected: CostMetrics, label: string) {
  const counts = ({ documents, pages, fullyCostedDocuments, fullyCostedPages }: CostMetrics) =>
    ({ label, documents, pages, fullyCostedDocuments, fullyCostedPages });

  expect(counts(actual)).toEqual(counts(expected));
  expect(actual.fullyCostedAmount).toBeCloseTo(expected.fullyCostedAmount, 12);

  for (const stage of ["split", "auto_template", "extraction", "total"] as const) {
    const { amount, ...calls } = actual.costs[stage];
    const { amount: expectedStageAmount, ...expectedCalls } = expected.costs[stage];
    expect({ label, stage, ...calls, unknown: amount === null }).toEqual({ label, stage, ...expectedCalls, unknown: expectedStageAmount === null });
    expect(amount ?? 0).toBeCloseTo(expectedStageAmount ?? 0, 12);
  }
}

/**
 * Every stored hourly and daily bucket equals the sum of its uploads' snapshots. A bucket
 * whose uploads all left keeps a zero row, which must equal an absent one. Returns the bucket count.
 */
export async function expectBucketsMatchUploads(db: Queries) {
  const { uploads, buckets } = await readCostAccounting(db);
  const expected = new Map<string, CostMetrics>();

  for (const upload of uploads) {
    for (const bucket of [upload.created_at.slice(0, 10), upload.created_at.slice(0, 13)])
      expected.set(bucket, addMetrics(expected.get(bucket) ?? emptyMetrics(), upload.metrics));
  }

  for (const bucket of new Set([...expected.keys(), ...buckets.keys()]))
    expectSameMetrics(buckets.get(bucket) ?? emptyMetrics(), expected.get(bucket) ?? emptyMetrics(), bucket);

  return expected.size;
}
