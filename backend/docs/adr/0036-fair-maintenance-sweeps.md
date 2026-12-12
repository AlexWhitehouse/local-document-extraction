# Fair maintenance sweeps

Status: implemented for issue #136, items 5a, 6a and 7. Revises the cost projection scheduling in [ADR-0018](0018-workspace-cost-dashboard.md) and extends the Source retention sweep in [ADR-0013](0013-retained-source-files.md).

Recurring sweeps are scheduled tasks claimed through PostgreSQL leases (`localScheduledTasks.ts`). An ordered sweep could stop at one failing Workspace, or list the same failing Sources again until its 5,000-Source budget ran out. A backlog also drained slowly: after each pass of up to 50 uploads, the cost projection waited its three-second interval even when work remained.

## Decision

- **Backoff in memory.** Failed items are remembered per process (`maintenanceBackoff.ts`), with no schema change. Each consecutive failure doubles the delay up to a maximum. Another machine that claims the sweep retries sooner. The cost projection backs off uploads and Workspaces from 5 seconds to 5 minutes. Source retention backs off Sources from 1 minute to 6 hours. Diagnostics report the failure and backoff counts.
- **Prompt reschedule only after progress.** A sweep can report that a productive pass left work. The scheduler then marks the task due now and claims it again through the lease, so other tasks and machines still interleave. Lock contention, failures and idle passes keep the normal interval, so the scheduler cannot spin without progress. Only the cost projection reports this today.
- **Savepoint per upload.** The scheduled cost projection gives every dirty Workspace one batch of up to 50 uploads within 250 ms. Each upload refreshes under its own savepoint. A failing upload rolls back alone and is skipped until its retry time or until its dirty generation changes. Bucket deltas from the healthy uploads are then applied together ([ADR-0034](0034-cost-buckets-on-postgresql.md)). If the transaction fails, that Workspace backs off and later Workspaces still run.
- **Retention round-robin.** Each retention pass gives every Workspace with due Sources one batch of up to 500, within a budget of 5,000 Sources per run. When the budget runs out, the next run starts after the last Workspace served. The listing excludes Sources already attempted in the run and Sources backing off, so a failing page is not listed again.
- **One snapshot for the cost overview.** Metadata, current and previous buckets, sample quotas, samples and search receipts are read in one `REPEATABLE READ` read-only transaction. A concurrent refresh is either wholly visible or not visible. Search spend comes from its receipts and is never part of the projected totals. Projected totals can still lag receipts: `pendingUploads` reports the uploads waiting in `cost_dirty`, and `updating` is true while any wait.

## Consequences

- Draining 1,000 dirty uploads with production intervals fell from 88.8 s to 3.2 s for one Workspace, and from 21.2 s to 3.1 s for four Workspaces of 250.
- Backoff is lost on restart and is not shared between machines. A persistent failure is retried at the base delay after a restart.
- `postgresCostProjection.bun.test.ts`, `localSourceFileRetention.bun.test.ts` and `localScheduledTasks.bun.test.ts` in `backend/src` cover a persistent first-row failure, a whole failing page, later Workspaces still progressing, a lost lease and idle passes. `postgresWorkspaceCosts.bun.test.ts` covers a refresh and a search receipt committing during an overview read.
