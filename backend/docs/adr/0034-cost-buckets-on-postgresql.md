# Cost buckets on PostgreSQL

Status: proposed. Reassesses the hourly and daily summaries in [ADR-0018](./0018-workspace-cost-dashboard.md) for issue #136, item 5b.

ADR-0018 chose rebuildable hourly and daily summaries in `cost_buckets` because SQLite could not scan a year of uploads quickly. PostgreSQL ([ROOT-0005](../../../docs/adr/0005-shared-postgresql-and-object-storage.md)) has parallel and index-only scans, so this ADR checks whether indexed SQL aggregation over typed per-upload metrics can replace the summaries. Historical accounting is not in question. `cost_uploads`, `cost_documents` and the retained receipts stay whatever the outcome.

## Acceptance thresholds

These thresholds were set before any measurement. Replacing buckets is viable only if the replacement meets every threshold below. Otherwise buckets stay.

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

## Decision

Pending measurement.
