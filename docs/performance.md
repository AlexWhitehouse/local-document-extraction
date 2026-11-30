# Performance notes

This guide describes performance controls as job, document, and user counts increase. [ADR-0009](../backend/docs/adr/0009-indexed-work-and-resource-admission.md), [ADR-0010](../backend/docs/adr/0010-ram-aware-model-preparation.md) and [ADR-0026](../backend/docs/adr/0026-persisted-packet-completion-and-targeted-reconciliation.md) record the design decisions.

## Job lists and search

- **Paging** uses a cursor, also called keyset pagination. Later pages remain as fast as the first.
- **Totals and per-status counts** update through SQLite triggers. The server does not recount them for every request. Job lists include `total` and `status_counts`. `/v1/jobs/counts` returns only the counts.
- **Search** uses a SQLite FTS5 trigram index to find candidates. Each candidate must then match a literal substring without case sensitivity. Results match a plain substring search, including `%`, `_`, quotes, and backslashes. Searches shorter than three characters and very broad searches use an ordered scan. The grouped Document list (`group_packets=true`) uses the same candidate step for jobs and a matching index of packet names and IDs.
- A grouped page loads its jobs, packets and packet children with a fixed number of queries. Reading a page or a packet never writes to SQLite.
- The migration fills these indexes from existing jobs. On large databases, the first start after an upgrade takes longer and requires more disk space.

## Extraction queue

- By default, extraction starts with 16 simultaneous jobs and can adapt up to 32. Explicit environment settings replace these defaults. Changes apply after server restart.
- Within a Workspace, packet processing and ready extraction alternate when both stages are waiting. FIFO order is preserved within each stage so a packet backlog cannot starve its child Documents.
- Before each job starts, the queue checks the Workspace's sequential-calls setting. The setting is cached in memory, and saving or clearing the model configuration refreshes it. Jobs waiting for a sequential Workspace keep only a small amount of queue metadata in memory.
- An empty Workspace queue refills from SQLite. Queue overflow also causes recovery from SQLite.
- The runtime reconciles the queue with SQLite every minute (`EXTRACTION_RECONCILE_INTERVAL_MS`) to recover missed work. That pass opens only Workspaces that may have queued, retrying or processing work. A full sweep of every Workspace runs at startup and then every 15 minutes. Recovery does not take over running attempts. It orders jobs by `COALESCE(next_retry_at, updated_at)`, then ID.
- After a crash or restart, interrupted `processing` work is re-queued immediately at startup. While the server runs, recovery waits until such work has been unchanged for five minutes.
- Opening a Workspace database whose schema is current runs no schema statements.
- The diagnostic Source byte total in `/v1/health` is sampled every 15 minutes. Database file sizes are still sampled every minute.

## Memory for preparing documents

Preparation renders PDF pages and encodes the model request. A shared budget reserves the required memory:

- The default budget is 90% of the process memory allowance after subtracting the managed service reservation. With `LOCAL_MEMORY_LIMIT_RATIO=0.8` and no on-machine services, this equals 72% of physical RAM. `MODEL_PREPARATION_MAX_BYTES` can decrease it. This replaces the earlier fixed budget of 256 MiB.
- The renderer processes PDF pages one at a time as PNGs at their normal resolution. Encoded images cannot exceed 64 MiB in total.
- Worst-case derivative reservations decrease after materialization to the actual source/artifact size. After model request preparation, they decrease again to the retained request size.
- Large requests can wait for free memory. Reservations are estimates and do not limit actual native-decoder memory use. Memory-pressure controls therefore remain active.
- `/v1/health` shows the budget, reserved amount, and number of waiting requests.

## Uploads

- Upload inspection, previews, blank-page checks and page copies run in isolated PDFium workers (`document-extraction-pdf`), the same engine the Go processor uses. Eight inspectors are reused for up to 2,048 requests and retire at 128 MiB sampled RSS; a breach of 256 MiB during an operation ends the inspector and rejects the upload with `pdf_source_file_limit_exceeded`. Four page-operation workers are reused for up to 128 requests, retire at 384 MiB and stop at 1 GiB. Workers also retire on errors and after five seconds idle. Memory is sampled every 25 milliseconds; it is not an operating-system limit.
- If resource sampling fails, admission drains the upload and returns a retryable `503` before accepting work. A later retry can proceed after sampling recovers.
- A 512 MiB least-recently-used scratch cache keeps reusable Source bytes. The Go processor pins an active file with a hard link so eviction preserves its current input. A slower background task measures local storage totals.
- Browser batch uploads send two files at a time. A file can have at most two retries. Retries apply only when the server reports temporary capacity exhaustion before acceptance.
- Sign-out stops files that have not been sent. A Workspace change during a batch does not change its destination. Remaining files use the original Workspace.

## Exports

- Each export permits at most 500 documents and 32 MiB of stored results. Larger requests receive `413 export_too_large`.
- At most two exports run simultaneously. Additional requests receive `503 export_capacity_unavailable` and `Retry-After: 2`.
- A worker thread builds spreadsheets without blocking other requests. Request cancellation or Workspace removal cancels the build. The build times out after 60 seconds.

## Browser

- Lists with more than 100 documents render only visible rows. Arrow, Home, and End navigation tracks the selection. A selection change does not sort the list again.
- The API response cache permits at most 50 entries and 4 MiB. The completed-document cache between visits permits 2 MiB in total and 50 entries per Workspace. Larger results remain visible but are not cached.
- Cache size estimates use serialized text. They do not measure actual memory use.

## Analytics

Analytics writes use batches of at most 64 KiB. At most 1 MiB can wait for storage. If the disk cannot keep up, the runtime drops events and reports their count in a warning. Extraction data remains unchanged. Shutdown writes all accepted events.

## Static files and SQLite

- Frontend files with content hashes in their names use permanent caching. HTML and other files require revalidation.
- SQLite uses `FULL` durability. WAL requires SQLite 3.51.3 or newer, which includes [the WAL reset fix](https://sqlite.org/wal.html#walreset). Older versions use rollback journaling. On Linux, Bun 1.4.5 bundles SQLite 3.54.1, so WAL is enabled. On macOS, Bun uses the system SQLite instead; macOS 27 reports 3.54.0. The runtime checks the actual SQLite version rather than inferring it from the Bun version.

References: [Bun Workers](https://bun.sh/docs/runtime/workers), [SQLite FTS5 trigram tokenizer](https://sqlite.org/fts5.html#the_trigram_tokenizer).

## Benchmark measurements

From the repository root, run `bun run services` and `bun run build:go` before `bun run benchmark:loopback-saturation`. The benchmark uses the built processor at `backend-go/bin/document-extraction` and exercises preparation, automatic selection, splitting, and extraction with simulated model replies. Set `LOOPBACK_BENCH_KEEP_ORIGINALS=true` to exercise retained uploads. Enable CPU profiling with `LOOPBACK_BENCH_CPU_PROFILE=true` for diagnostics. Use unprofiled runs for capacity and memory comparisons. Reports distinguish API RSS from the sum for its process tree, which includes PDF workers and may count shared pages more than once. [Bun 1.4.2 profiler issue](https://github.com/oven-sh/bun/issues/42377)

### Installation bucket on macOS

The #115 comparison ran on an Apple M2 Ultra with 24 logical CPUs, 64 GiB of RAM and Bun 1.4.5. Both runs used SQLite metadata, the explicit-Template scenario, two-page PDFs, a simulated model with zero delay, 64 runners, 128 submitters and a 256-item offered backlog. Each mode had a 60-second load, a 10-second warm-up and a separate drain. The RustFS 1.0.7 run used its default strict durability and disabled retention, matching the baseline's retention setting.

| PDF mode | Local upload admissions/s | RustFS upload admissions/s | Local jobs/s | RustFS jobs/s | Jobs/s needed for the 15% budget |
| --- | ---: | ---: | ---: | ---: | ---: |
| Inline PDF | 241.42 | 18.68 | 242.01 | 13.36 | 205.71 |
| Rendered pages | 267.90 | 18.46 | 268.36 | 18.34 | 228.11 |

Both RustFS modes missed the performance budget. All 2,483 accepted jobs drained successfully. The inline run reached 500 ms event-loop lag and temporarily paused extraction. The rendered-pages run kept all 64 permits. A separate probe of RustFS with 256 objects of 2,946 bytes measured up to 97 PUTs/s and 25–28 deletes/s, including when deletes were batched. The probe suggests provider-side I/O contributes to the shortfall. The comparison used the same durability rules throughout.

The working Source upload uses a single conditional PUT. The processor reuses the inspected scratch file by hard link on the upload machine and fetches from S3 on a cache miss. With installation retention enabled, the retained object also supplies processing, so that path skips the second object write and preserves the original after successful processing.

Repeating the same run with `LOOPBACK_BENCH_KEEP_ORIGINALS=true` measured 33.58 inline upload admissions/s and 32.97 jobs/s. The rendered-pages run measured 30.74 upload admissions/s and 29.50 jobs/s. Both kept all 64 permits and drained every accepted job. The earlier #114 probe with separate local working files and RustFS originals reported about 27.75 upload admissions/s and an extraction pause. These are separate runs on the same host.

### RustFS write and cleanup investigation

The standalone probe used a 1,052,228-byte PDF and two rounds of 64 writes and reads per variant. Each PUT used a fresh job-like key. Bun's native client and production signer used one PUT each. Presigned requests removed signing from the timed path and isolated the conditional header's cost. Reproduce with `bun --no-env-file --env-file=.local/services/config.env backend/benchmarks/sourceStorage.bench.ts <fixture.pdf> 64 2`.

| Concurrency | Native PUT/s | Signed conditional PUT/s | Presigned PUT/s | Presigned conditional PUT/s | GET/s across variants |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 16–28 | 30–31 | 21–24 | 31–43 | 730–1,012 |
| 8 | 51–61 | 56–60 | 53–66 | 60 | 1,928–2,667 |
| 64 | 50–54 | 52–63 | 48–55 | 50–60 | 1,903–3,631 |

Sustained raw deletion was 23.7 objects/s at concurrency 32. An isolated RustFS process with the same binary and 64 requests in flight measured 32–64 PUTs/s and 24–26 deletes/s on default strict durability. Experimental strict group commit measured 49–60 PUTs/s and 25 deletes/s. Relaxed durability reached 219–272 PUTs/s and 374–491 deletes/s on disposable data. The managed launcher directs RustFS to one local data volume and uses strict durability. On macOS, RustFS's strict path synchronizes data and publication metadata through the filesystem. Relaxed mode can lose acknowledged objects after sudden power loss on a single host. [RustFS 1.0.7 durability modes](https://github.com/rustfs/rustfs/blob/1.0.7/docs/operations/durability-modes.md)

RustFS 1.0.7 already uses zero parity for a single drive. Its default inline threshold is 128 KiB per shard on the unversioned installation bucket. `RUSTFS_STORAGE_CLASS_INLINE_BLOCK` can raise that threshold, with a warning above 128 KiB. Small Sources already fit inline, and the 2,946-byte probe still reached only 25–28 deletes/s. The threshold changes where bytes are stored. Strict durability still applies to publishing and erasing the object. [RustFS 1.0.7 storage classes and inline objects](https://github.com/rustfs/rustfs/blob/1.0.7/docs/operations/cluster-lifecycle-operations.md#43-inline-objects)

The instrumented inline benchmark measured median wall times of 62 ms for multipart processing, 1 ms for PDF inspection, 3.59 s for Source publication and 1.77 s awaiting deletion on Go completion. The CPU profile was led by native SQLite calls under the product write batch. The main limit was the contended durable I/O path. The presigned comparisons showed little difference from native or signed PUT at saturation. Explicit-Template jobs use the inspected scratch file and each writes a single Source. PDF view publication is on the separate packet-splitting path.

The deferred cleanup experiment woke the retention sweep from the Go callback and released the extraction permit after committing the result. The sweep used product write batching for cleanup claims and acknowledgments, and grouped up to 16 Sources into each S3 multi-object delete. The implementation ships one immutable object per new PDF view. Successful processing still waits for deletion before releasing its permit because the deferred sweep fell behind. The installation acknowledges uploads after conditional PUT and metadata commit.

An independent Linux x64 run of revision `40a1a26` on eight CPUs with ext4 also reproduced the regression. Across two pairs, RustFS reached 36–40 versus 82–83 local jobs/s for inline PDFs, and 34–39 versus 54–56 local jobs/s for rendered pages. The real 1 MiB PDF reached 110 PUTs/s and 70.6 deletes/s at concurrency 64. Conditional and unconditional PUT throughput was equivalent. The run reported 4,778 block-device flushes for 500 serial PUTs, versus 13 flushes for 500 GETs.

A loopback HTTP trace counted app requests through shutdown for revision `40a1a26`, the batched experiment and the final build. It observed no HEAD requests and one startup bucket list per run. In the explicit scenario, all three builds reused connections and served the processor from its local scratch copy.

| Per upload | Object PUTs before → final | Object GETs before → final | Keys erased before → final | Delete HTTP requests before → batched → final |
| --- | ---: | ---: | ---: | ---: |
| Explicit Template, one job | 1 → 1 | 0 → 0 | 1 → 1 | 1 → 0.073 → 1 |
| Two-child split | 5 → 3 | 6 → 4 | 5 → 3 | 5 → 0.199 → 3 |

In the batched experiment, the explicit trace erased 289 keys in 20 multi-object requests and one single delete. The split trace erased 633 keys in 42 multi-object requests. The final trace counted 225 explicit uploads and 180 split uploads. S3 acknowledgments stayed on the admission path before job publication so any machine can recover the input.

The short comparisons used 12 seconds of offered load and a 3-second warm-up with the same fixtures, gateway delay and concurrency on each side. Each before/after pair started within 41 seconds, with order reversed in later pairs to reduce the effect of concurrent activity. The first two pairs isolated deferred deletion. The third pair used the final batching and PDF view format.

| Mode | Pair 1 jobs/s | Pair 2 jobs/s | Pair 3 jobs/s |
| --- | ---: | ---: | ---: |
| Inline PDF | 9.52 → 24.46 | 10.00 → 25.43 | 9.39 → 24.20 |
| Rendered pages | 11.82 → 35.10 | 11.52 → 33.43 | 11.60 → 25.75 |

The 60-second runs measured the cleanup tail separately and waited for all working Source records and delete intents to clear. Each reported rate including drain uses the complete load and cleanup duration, including warm-up. The previous 60-second RustFS runs cleaned up within the job drain.

| Mode | Steady jobs/s, prior RustFS → batched cleanup | Upload admissions/s, prior → batched | Extra cleanup after job drain | Jobs/s including drain, prior → batched |
| --- | ---: | ---: | ---: | ---: |
| Inline PDF | 13.36 → 33.87 | 18.68 → 34.64 | 111.73 s | 14.35 → 11.97 |
| Rendered pages | 18.34 → 37.66 | 18.46 → 37.22 | 98.84 s | 18.35 → 14.31 |

The fixed-window completion rate improved while physical erasure accumulated a backlog under strict RustFS. All 4,408 jobs completed and their working objects were erased. Two calls in flight with batches of 16 keys measured 19.06–20.78 deletes/s against 17.74–19.81 for a single call. The overlap in those rates gave no consistent gain from a second batch.

Two fresh comparisons against the local-files base (`edbcddd`) used 30-second loads and six-second warm-ups, with the same fixtures and concurrency as the 60-second runs. The first pair ran local files first and the second ran RustFS first. The deferred RustFS runs drained every job and Source. Their cleanup tail and steady erasure rates explain the gap between completions during load and delivered throughput.

| Mode | Local jobs/s, steady | Local jobs/s including drain | Deferred RustFS jobs/s, steady | Deferred steady cleanups/s | Deferred cleanup after job drain | Deferred RustFS jobs/s including drain |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Inline PDF | 322.28–325.85 | 329.80–329.81 | 28.81–31.57 | 4.30 | 54.70–56.44 s | 11.89–13.39 |
| Rendered pages | 265.14–271.90 | 263.05–272.01 | 33.44–42.02 | 6.68–6.97 | 41.91–44.65 s | 17.10–17.23 |

Two final RustFS runs used the same 30-second settings with packed views and deletion on the processing path. All 3,059 jobs and their working Sources drained. The steady cleanup count comes from persisted Source cleanup timestamps.

| Mode | Final jobs/s, steady | Final steady cleanups/s | Final cleanup after job drain | Final jobs/s including drain |
| --- | ---: | ---: | ---: | ---: |
| Inline PDF | 11.37–12.31 | 13.29–13.67 | 0.95–1.22 s | 13.59–15.13 |
| Rendered pages | 16.93–17.27 | 16.71–17.63 | 0.91–0.93 s | 18.76–18.78 |

The raw strict PUT ceiling is below the 205.71 inline jobs/s required by the original 15% budget even before erasure. Each claimable job needs a durable Source. Bundling HTTP deletes leaves one physical erasure per explicit-Template job.


Revision `9491794` records a 2026-10-04 run on Bun 1.4.2, Linux x64, six logical CPUs and 11.4 GiB RAM. It used two-page PDFs, a 1 MiB inline attachment, 100 ms simulated model latency, 24 runners, 48 submitters and a 96-item offered backlog. Each pass ran for 60 seconds with a 10-second warm-up and a separate drain. Preparation was limited to 512 MiB. Eight inspectors and four page-operation workers used a five-second idle timeout.

| Inline PDF scenario | Completed uploads/s | Extracted Documents/s | Upload p95 | Peak API RSS | Peak API + worker RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Explicit template | 55.34 | 55.34 | 297 ms | 530 MiB | 1,012 MiB |
| Smart splitting + automatic selection | 18.04 | 36.09 | 6,912 ms | 352 MiB | 1,025 MiB |

All 4,414 accepted uploads completed, with no failed Documents, network errors, or resource pauses. Capacity rejections were retried as directed. An earlier eight-scenario matrix also completed all 7,884 uploads and 10,134 Documents. It used the shorter one-second worker idle timeout; extending that timeout reduced repeated process startup between upload bursts. Rendered PDFs remained substantially slower because page rendering repeats for model stages.

A final check using the five-second idle timeout, 32 inspectors, 48 runners and 96 submitters reached 500 ms event-loop lag and reduced throughput to 36.91 uploads/s through protective pauses. Peak process-tree RSS rose to 2.51 GiB. The selected eight-inspector configuration retained better throughput and latency. Doubling page-operation workers from four to eight and preparation from 512 MiB to 1 GiB barely improved the split test while raising event-loop lag. These are single-host observations, not real-model service capacity guarantees. The former 7.34 uploads/s run included CPU profiling, so the improvement reflects both pipeline changes and removal of measurement overhead.
