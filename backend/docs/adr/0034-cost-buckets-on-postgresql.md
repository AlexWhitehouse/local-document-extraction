# Cost buckets on PostgreSQL

Status: accepted. Keeps the hourly and daily summaries from [ADR-0018](./0018-workspace-cost-dashboard.md) for issue #136, item 5b. This ADR revises how the summaries are written (item 6b) and how hourly ranges are read.

ADR-0018 chose rebuildable hourly and daily summaries in `cost_buckets` because SQLite could not scan a year of uploads quickly. PostgreSQL ([ROOT-0005](../../../docs/adr/0005-shared-postgresql-and-object-storage.md)) has parallel and index-only scans. This ADR therefore checked whether indexed SQL aggregation over typed per-upload metrics can replace the summaries. Historical accounting was not in question. `cost_uploads`, `cost_documents` and the retained receipts stay whatever the outcome.

## Acceptance thresholds

These thresholds were committed before any measurement. Replacing buckets is viable only if the replacement meets every threshold below. Otherwise buckets stay.

The workload is one Workspace processing 100,000 Documents a month with 13 months of history. Uploads are mostly single Documents, with some packets. The query shapes are the dashboard presets: hourly (24 hourly buckets), daily (7 daily buckets), 30-day and 366-day. Each overview reads the current window and the prior window of equal length, so the timed part is the per-bucket metrics for both windows. It runs inside the same Workspace `REPEATABLE READ` snapshot transaction, with row-level security, that `getCostOverview` uses. Sampling, search costs and HTTP are identical for both designs and are excluded from the comparison. End-to-end overview latency is reported for context.

| Shape | Warm p95 | Warm p95 during ingestion | Cold p95 | Database CPU per read |
| --- | ---: | ---: | ---: | ---: |
| Hourly (24 h) | ≤ 15 ms | ≤ 25 ms | ≤ 50 ms | ≤ 5 ms |
| Daily (7 d) | ≤ 15 ms | ≤ 25 ms | ≤ 50 ms | ≤ 5 ms |
| 30-day | ≤ 30 ms | ≤ 50 ms | ≤ 100 ms | ≤ 20 ms |
| 366-day | ≤ 100 ms | ≤ 150 ms | ≤ 300 ms | ≤ 100 ms |

- **Latency.** The whole overview endpoint has a 250 ms p95 interactive budget. Sampling, search costs and serialisation also need part of that budget, so the aggregate gets at most 100 ms on the widest range.
- **CPU.** CPU is measured with parallel query disabled, so the backend process does all the work. Visible dashboards refresh every 30 seconds. Ten open 366-day dashboards at 100 ms each use about 3% of one core.
- **Cold.** A cold read uses a new connection after `DISCARD ALL`, with a window that has not yet been read. The benchmark cannot evict PostgreSQL shared buffers or the operating-system page cache without restarting services or using superuser access, so cold figures exclude disk reads.
- **Storage.** Added storage, after subtracting the dropped `cost_buckets`, must be at most 10% of the cost projection tables, including their indexes and TOAST.
- **Write load.** Per-upload projection refresh must not regress by more than 5% in wall time or WAL bytes. The comparison runs against the current refresh, which includes its four bucket statements.
- **Equivalence.** For every bucket in the measured windows, aggregated metrics must match the bucket totals. Call and document counts must match exactly, and amounts must match within 1e-9 USD. Sampling quotas and weights must also be identical. The check covers deletion history, late receipts, UTC attribution, packet overhead, unknown versus zero cost and prior-period comparisons.
- **Migration.** Removal must follow expand-and-contract ([ROOT-0006](../../../docs/adr/0006-expand-and-contract-migrations.md)). A predecessor release that still reads or writes buckets must keep working throughout the rolling window.

## Method

Run `bun run benchmark:cost-buckets` ([`costBuckets.bench.ts`](../../benchmarks/costBuckets.bench.ts)). It migrates a private schema on the development PostgreSQL service and drops the schema afterwards. It seeds 396 days at 100,000 Documents a month: 1,106,630 uploads, 1,301,380 Documents and 9,900 buckets. One upload in 17 is a packet with 2 to 6 children. Five percent of uploads are deleted, 3% of calls report no cost and 5% report zero. The bucket rows are the sums the projection would have written. Projection refreshes during the run use the production code.

The benchmark compares three designs:

- **Buckets:** the current design.
- **JSON aggregation:** `SUM` over the existing `cost_uploads.metrics` text, with no schema change.
- **Typed SQL aggregation:** 17 typed metric columns on `cost_uploads`, read through a `(workspace_id, day, created_at) INCLUDE (...)` covering index. Daily ranges group by the stored day, so PostgreSQL streams an index-only scan without sorting. An earlier version grouped by `substr(created_at, 1, 10)` and spilled a sort of a million rows to disk, taking about 600 ms for 366 days. That result is excluded.

Ingestion runs two writers that add uploads to the newest hour at up to 25 uploads/s and project them while reads run. That rate is several hundred times the average arrival rate. The measurements come from PostgreSQL 19.0 on an Apple silicon Mac Studio with `shared_buffers` 256 MB, `work_mem` 8 MB and two parallel workers per gather. Other local test runs shared the machine, so small differences are within noise.

## Results

Read p95 for the current and prior windows, in milliseconds. ✗ marks a failed threshold.

| Shape | Design | Warm | Ingesting | Cold | CPU/read |
| --- | --- | ---: | ---: | ---: | ---: |
| Hourly | Buckets | 0.65 | 0.38 | 0.58 | 0.10 |
| Hourly | Typed SQL | 4.6 | 4.7 | 4.3 | 3.8 |
| Hourly | JSON | 35 ✗ | 34 ✗ | 35 | 33 ✗ |
| Daily | Buckets | 0.14 | 0.18 | 0.47 | 0.08 |
| Daily | Typed SQL | 7.5 | 7.4 | 8.7 | 6.5 ✗ |
| Daily | JSON | 236 ✗ | 237 ✗ | 242 ✗ | 231 ✗ |
| 30-day | Buckets | 0.28 | 0.32 | 0.65 | 0.14 |
| 30-day | Typed SQL | 29 | 28 | 31 | 27 ✗ |
| 30-day | JSON | 965 ✗ | 999 ✗ | 1,005 ✗ | 954 ✗ |
| 366-day | Buckets | 1.8 | 2.6 | 2.5 | 1.0 |
| 366-day | Typed SQL | 181 ✗ | 182 ✗ | 178 | 178 ✗ |
| 366-day | JSON | 5,983 ✗ | 6,089 ✗ | 5,492 ✗ | 5,982 ✗ |

With 13 months of history, the 366-day prior window holds only 30 days of uploads. With a full prior year, the typed 366-day read covers about twice as many rows, which also fails the cold threshold. Its 366-day plan is a serial index-only scan of 1,024,777 index tuples, with no heap fetches, that runs in 166 ms.

- **Storage.** At this scale, the typed columns hold 93 MiB and the covering index 179 MiB. Dropping `cost_buckets` would save 8 MiB, a net change of +7.1% of the 3.8 GiB projection tables. This is within the threshold.
- **Writes.** Each upload refresh took 0.88 ms and 14.1 statements with the four bucket statements, against 0.75 ms and 10.1 statements without them. WAL fell from 27 to 23 records per upload. WAL bytes vary mostly with full-page images after checkpoints. This is within the threshold.
- **Equivalence.** All 9,900 stored buckets matched SQL aggregation of the same snapshot exactly in counts, with amounts within 1.1e-12 USD. Sampling quotas matched for every shape. Real refreshes from concurrent ingestion were included. The product-flow test in `workspaceCosts.bun.test.ts` covers the semantic cases.
- **Migration.** The expand check rejects generated columns. Typed columns therefore need application writes and a backfill. In the predecessor's rolling window, its refreshes would leave typed values stale, so readers could not switch in the release that adds the columns. Rewriting one week of uploads took about 1 s, so a full backfill takes about a minute for each Workspace of this size. The rewrite updates every index on `cost_uploads` and doubles the heap until vacuum.

## Decision

Keep the hourly and daily buckets. Typed SQL aggregation fails the 366-day latency and CPU thresholds, and the CPU thresholds for daily and 30-day reads. Its failures grow with history. Bucket reads stay within 3 ms for every shape and cost at most 1 ms of CPU. JSON aggregation without a schema change fails by one to two orders of magnitude.

A hybrid that keeps daily buckets and aggregates hourly ranges from typed columns would meet the hourly thresholds. It would still keep the delta projection and its locking. It would only remove hourly bucket rows, which batching (below) already makes almost free, and it would add about 7% storage and a multi-release migration. It is not worth doing.

Historical accounting is unchanged: `cost_uploads`, `cost_documents`, receipts and deletion snapshots remain authoritative. Buckets stay rebuildable summaries of the upload snapshots. `workspaceCosts.bun.test.ts` and `postgresCostProjection.bun.test.ts` check that every bucket equals the sum of its uploads' snapshots.

## Batched bucket writes

Each projection batch now combines bucket deltas. Every successfully refreshed upload contributes its previous and new metrics to its hourly and daily buckets. After the per-upload savepoints, the batch reads all affected buckets with one statement and upserts them with one more. For 50 uploads in one hour, bucket statements fall from 200 to 2. Refresh time fell from 0.88 to 0.70 ms per upload and statements from 14.1 to 10.1 (`benchmark:cost-buckets`, 500 uploads, 50 per hour).

- **Savepoints.** A failed upload rolls back to its savepoint and contributes no delta. Healthy uploads still commit, as item 7 requires.
- **Batch failure.** If the combined bucket write fails, the whole batch rolls back. Committing snapshots and clearing dirty rows without their bucket deltas would break the bucket invariant. The sweep backs off that Workspace as it does any other transaction failure.
- **Locking and generations.** Advisory locking and generation fences are unchanged. The Workspace projection lock is held until commit. A dirty row is deleted only at the generation that was read, so a receipt that commits during the refresh keeps the upload dirty for the next pass.
- **Deletion retention.** Deletion retention refreshes one upload and applies its delta immediately.
- **Arithmetic.** Combining subtracts every previous contribution and adds every new one. Sequential application does the same, apart from floating-point summation order.

## Hourly reads under row-level security

The benchmark showed that an hourly overview took 6.7 s at p95, compared with 2 to 7 ms for the other presets. Forced row-level security evaluates the Workspace policy before any function that is not leakproof. `substr` is not leakproof, so a predicate on `substr(created_at, 1, 13)` cannot be an index condition. Before this change, each hourly sample and listing walk scanned every cost row in the Workspace. Both now walk the day index with a leakproof `created_at` range, which returns the same rows in the same order. The hourly overview p95 is now 5 ms, and the first hourly listing page is 8 ms.

Neither release can use the five hourly expression indexes, `cost_uploads_hour_{total,page,kind_total,kind_page}` and `cost_documents_hour_sample`. They took about 450 MiB at benchmark scale and slowed every projection write. Contract migration 51 drops them. Its retirement is recorded against v3.1.0: at benchmark scale, neither v3.1.0 nor this release scanned them on the application role, and the v3.1.0 hourly sample read scanned the table even with the index in place. Migration 51 therefore needs v3.1.0 or later as the supported predecessor. Fresh installations still create the indexes in the original Workspace schema migration, because historical migrations are immutable, and migration 51 then drops them.

## Migration and rollback

- **Schema.** No schema change is needed. Batching and the hourly predicates are code-only.
- **Rolling window.** A predecessor applies one upload's delta at a time, and this release applies a combined delta. Both do so under the same Workspace advisory lock and relative to the stored bucket value, so either release can follow the other. Hourly reads use existing columns and the day indexes.
- **Rollback.** Deploy the predecessor. No data repair is needed, because both releases write identical bucket values.
- **Removing buckets later.** Removal would take four releases:
  1. Expand with typed columns and a covering index, and write them alongside buckets.
  2. Once the predecessor writes typed columns, backfill stale rows and switch readers.
  3. Stop writing buckets once no supported release reads them, and record the retirement.
  4. Contract-drop `cost_buckets`.

  Rollback before step 3 means redeploying. After step 3, rollback must rebuild buckets from `cost_uploads.metrics` before an older reader returns.
