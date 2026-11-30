# Performance notes

This guide describes performance controls as job, document, and user counts increase. [ADR-0009](../backend/docs/adr/0009-indexed-work-and-resource-admission.md), [ADR-0010](../backend/docs/adr/0010-ram-aware-model-preparation.md) and [ADR-0026](../backend/docs/adr/0026-persisted-packet-completion-and-targeted-reconciliation.md) record the design decisions.

## Job lists and search

- **Paging** uses a cursor, also called keyset pagination. Later pages remain as fast as the first.
- **Totals and per-status counts** update through PostgreSQL triggers. Job lists include `total` and `status_counts`. `/v1/jobs/counts` returns only the counts.
- **Search** uses PostgreSQL trigram indexes for Document and packet metadata and indexed typed values for extracted fields. Metadata searches match literal characters, including `%`, `_`, quotes and backslashes.
- A grouped page loads its jobs, packets and packet children with a fixed number of queries. Page and packet reads leave the stored rows untouched.

## Extraction queue

- By default, extraction starts with 16 simultaneous jobs and can adapt up to 32. Explicit environment settings replace these defaults. Changes apply after server restart.
- Within a Workspace, packet processing and ready extraction alternate when both stages are waiting. FIFO order is preserved within each stage so a packet backlog cannot starve its child Documents.
- Before each job starts, the queue checks the Workspace's sequential-calls setting. The setting is cached in memory, and saving or clearing the model configuration refreshes it. Jobs waiting for a sequential Workspace keep only a small amount of queue metadata in memory.
- An empty Workspace queue refills from PostgreSQL. Queue overflow also uses durable recovery.
- The runtime reconciles the queue with PostgreSQL every minute (`EXTRACTION_RECONCILE_INTERVAL_MS`) to recover missed work. That pass opens only Workspaces that may have queued, retrying or processing work. Startup and the 15-minute sweep discover Workspaces with outstanding work across the installation. Recovery does not take over running attempts. It orders jobs by `COALESCE(next_retry_at, updated_at)`, then ID.
- After a crash or restart, interrupted `processing` work is re-queued immediately at startup. While the server runs, recovery waits until such work has been unchanged for five minutes.
- The diagnostic Source byte total in `/v1/health` is sampled every 15 minutes.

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

## Static files and database durability

- Frontend files with content hashes in their names use permanent caching. HTML and other files require revalidation.
- PostgreSQL uses synchronous commit for product transitions. Each Go stage groups its related writes into a transaction scoped to its Workspace. Working Sources, staging and immutable PDF views use the installation bucket. The per-machine scratch cache supplies local paths. [Shared PostgreSQL and object storage](adr/0005-shared-postgresql-and-object-storage.md)

## Benchmark measurements

From the repository root, start the development services with `bun run services` and run `bun run build:go` before `bun run benchmark:loopback-saturation`. The benchmark creates a private PostgreSQL schema and uses the built processor at `backend-go/bin/document-extraction`. It exercises preparation, automatic selection, splitting, and extraction with simulated model replies. Enable CPU profiling with `LOOPBACK_BENCH_CPU_PROFILE=true` for diagnostics. Use unprofiled runs for capacity and memory comparisons. Reports distinguish API RSS from the sum for its process tree, which includes PDF workers and may count shared pages more than once. [Bun 1.4.2 profiler issue](https://github.com/oven-sh/bun/issues/42377)

### Installation bucket throughput

An explicit-Template job publishes its working Source with one conditional PUT before the job becomes claimable. The upload machine reuses the inspected scratch file. Another machine fetches the Source on a cache miss. With original retention disabled, processing deletes the working object on the completion path. With installation retention enabled, the retained object also supplies processing.

These counts cover the installation bucket with retention disabled and warm scratch. The split regression test verifies the counts against managed RustFS. The two-child figures include the parent packet's operations and are totals for one upload.

| Scenario | PUTs | HEADs | GETs | DELETEs |
| --- | ---: | ---: | ---: | ---: |
| Explicit Template, one job | 1 | 0 | 0 | 1 |
| Two-child split | 3 | 0 | 0 | 3 |

The two-child split averages 1.5 PUTs and 1.5 DELETEs per child job. The PDF worker writes a standalone PDF with the selected pages for each child and warms scratch from the published artifact. On cold scratch, each processor fetches its own packet or child Source once. A renderer processes each child's selected pages from that PDF.

### Model latency and throughput

The explicit-Template benchmark paired the local-files base (`edbcddd`) with strict RustFS 1.0.7 on an Apple M2 Ultra with 24 logical CPUs, 64 GiB of RAM and Bun 1.4.5. Both used SQLite metadata, two-page fixtures and retention disabled. Each setting ran twice with branch order reversed for the second pair. Set `LOOPBACK_BENCH_SCENARIOS=explicit` and `LOOPBACK_BENCH_GATEWAY_LATENCY_MS` to `2000` or `500`.

The 64-runner runs used 128 submitters, a 256-item backlog, a 30-second load and a six-second warm-up. The 16-runner runs used eight submitters, a 32-item backlog, a 20-second load and a five-second warm-up. Steady jobs/s excludes warm-up and drain. Jobs/s including drain counts the entire load, job drain and working Source erasure. The runtime completed every accepted job and erased every working Source.

| Runners | Model delay | PDF mode | Local steady | RustFS steady | Local incl. drain | RustFS incl. drain |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 16 | 2 s | Inline PDF | 7.47 | 7.47–7.53 | 7.50–7.52 | 7.33 |
| 16 | 2 s | Rendered pages | 7.47 | 7.47–7.53 | 7.30–7.45 | 7.25–7.32 |
| 16 | 500 ms | Inline PDF | 29.86–30.91 | 13.67–14.20 | 29.89–30.02 | 14.09–14.23 |
| 16 | 500 ms | Rendered pages | 30.27–30.92 | 16.68–17.24 | 29.88–30.10 | 16.55–17.02 |
| 64 | 2 s | Inline PDF | 31.99 | 12.86–13.54 | 30.74–30.77 | 12.67–12.97 |
| 64 | 2 s | Rendered pages | 31.99–32.00 | 15.12–15.76 | 29.76–29.98 | 15.14–15.71 |
| 64 | 500 ms | Inline PDF | 121.44–122.52 | 11.23–11.69 | 119.13–119.26 | 14.17–14.27 |
| 64 | 500 ms | Rendered pages | 122.48–123.49 | 16.65–17.19 | 120.22–121.13 | 17.72–18.17 |

At 2 s with 16 runners, steady throughput matched within 1% and throughput including drain stayed within 3% of local files in each pair. At 500 ms with the same runner count, the local-files rate rose to about 30 jobs/s and RustFS reached its storage limit. With 64 runners, the 2 s load already exceeded the measured RustFS ceiling. Shortening the delay to 500 ms raised local-files throughput while RustFS stayed near its 2 s rate.

### RustFS write and cleanup investigation

Managed RustFS 1.0.7 uses strict durability on one local data volume. The standalone probes measured the following rates on unversioned buckets. These are host measurements and isolated operations. The app shares the storage device with metadata and issues writes and deletes concurrently. [RustFS durability modes](https://github.com/rustfs/rustfs/blob/1.0.7/docs/operations/durability-modes.md)

| Host | Durable PUTs/s | Durable DELETEs/s |
| --- | ---: | ---: |
| macOS, Apple M2 Ultra | 50–64 at saturation with the 1 MiB PDF | 24–26 |
| Linux x64, eight CPUs, ext4 | 110 with the 1 MiB PDF, up to about 180 in a separate probe | about 71 with the 1 MiB PDF |

Without original retention, one durable PUT and one DELETE per explicit-Template job give an upper bound of about 25 jobs/s on the Mac and 70 jobs/s on Linux. Actual mixed workloads can sustain less. A hosted S3-compatible service configured with **Services I already run** has its own capacity and scales independently of the app machine's disk.

With zero model delay on the Mac, two 30-second runs of the final path measured 13.59–15.13 inline and 18.76–18.78 rendered jobs/s including drain. The local-files base measured 329.80–329.81 inline and 263.05–272.01 rendered jobs/s. In the deferred-delete experiment, 60-second runs accumulated another 99–112 seconds of cleanup after job drain. Batching reduced HTTP calls while each key still required durable erasure.

To reproduce the standalone Source storage probe from the repository root, run `bun --no-env-file --env-file=.local/services/config.env backend/benchmarks/sourceStorage.bench.ts <fixture.pdf> 64 2`. It compares native, conditional and presigned PUTs, reads each object, and deletes the test objects.

### PostgreSQL bridge experiment

On 2026-11-30, Apple M2 Ultra (macOS arm64, 24 logical CPUs, 64 GiB, Bun 1.4.5) ran the explicit-Template inline-PDF scenario from revision `edbcddd`. Runs used a 1 MiB fixture, 24 runners, 48 submitters, a backlog of 96 and 60 seconds with a 10-second warm-up. All accepted uploads completed.

| Database and Source path | Simulated model latency | Completed uploads/s | Upload p95 |
| --- | ---: | ---: | ---: |
| SQLite, local Sources | 100 ms | 176.09 | 695 ms |
| PostgreSQL bridge prototype, local Sources | 100 ms | 213.55 | 567 ms |
| PostgreSQL bridge prototype, RustFS retained originals | 100 ms | 44.44 | 3,044 ms |
| SQLite, RustFS retained originals | 100 ms | 27.75 | 9,010 ms |
| SQLite product stores, PostgreSQL settings and analytics, local Sources | 100 ms | 192.74 | 623 ms |
| SQLite, local Sources | 2 s | 11.04 | 12,827 ms |
| PostgreSQL bridge prototype, RustFS retained originals | 2 s | 7.44 | 24,919 ms |
| SQLite product stores, PostgreSQL settings and analytics, local Sources | 2 s | 12.00 | 12,026 ms |

The PostgreSQL bridge prototype moved job-stage writes to scoped transactions over a Unix socket with synchronous commit. SQLite still handled submission, configuration, metadata and listing publication. The 15% budget requires 149.67 uploads/s with local Sources. The RustFS runs used the retained-original path, which also wrote a local working copy. [Database migration](https://github.com/AlexWhitehouse/local-document-extraction/issues/114) · [Source storage migration](https://github.com/AlexWhitehouse/local-document-extraction/issues/115)

### Store migration checkpoint

Two back-to-back pairs per latency on the same M2 Ultra used the explicit-Template inline PDF scenario, local Sources, 24 runners, 48 submitters, a 96-item backlog, 1 MiB inline payloads, and 60-second runs with a 10-second warm-up. Every accepted upload completed. The baseline was `edbcddd`. The checkpoint used the runtime at `13141ea` and the benchmark launcher at `592892e`.

| Simulated model latency | SQLite baseline uploads/s | Checkpoint uploads/s | Mean change |
| --- | ---: | ---: | ---: |
| 100 ms | 188.42, 190.28 | 191.90, 192.08 | +1.39% |
| 2 s | 12.00, 12.00 | 12.00, 12.00 | 0.00% |

The checkpoint runs put control data, Workspace settings and the Evaluation library in PostgreSQL. The core Go bridge writes, Templates, packet data, search and Document accounting still use SQLite. Both 100 ms repeats cleared 149.67 uploads/s at this checkpoint. [Database migration](https://github.com/AlexWhitehouse/local-document-extraction/issues/114)

### PostgreSQL cutover acceptance

On 2026-11-30, two back-to-back SQLite and PostgreSQL pairs per latency ran on the same M2 Ultra with Bun 1.4.5. The SQLite baseline was `edbcddd` and the PostgreSQL cutover was `b6b32f2`. Both ran the explicit-Template inline PDF scenario with local Sources, 24 runners, 48 submitters, a 96-item backlog, 1 MiB inline payloads, and 60-second runs with a 10-second warm-up. Throughput counts completed uploads during the measurement window. Every accepted upload completed, with zero extraction failures.

| Simulated model latency | SQLite uploads/s | PostgreSQL uploads/s | Mean change |
| --- | ---: | ---: | ---: |
| 100 ms | 197.65, 162.28 | 213.80, 168.76 | +6.29% |
| 2 s | 12.00, 12.00 | 12.00, 12.00 | 0.00% at reported precision |

Both PostgreSQL repeats exceeded the 149.67 uploads/s floor at 100 ms. The application ran the Go processor and the restricted PostgreSQL pool against the managed Unix socket. [Database migration](https://github.com/AlexWhitehouse/local-document-extraction/issues/114)

### Previous baseline

Revision `9491794` records a 2026-10-04 run on Bun 1.4.2, Linux x64, six logical CPUs and 11.4 GiB RAM. It used two-page PDFs, a 1 MiB inline attachment, 100 ms simulated model latency, 24 runners, 48 submitters and a 96-item offered backlog. Each pass ran for 60 seconds with a 10-second warm-up and a separate drain. Preparation was limited to 512 MiB. Eight inspectors and four page-operation workers used a five-second idle timeout.

| Inline PDF scenario | Completed uploads/s | Extracted Documents/s | Upload p95 | Peak API RSS | Peak API + worker RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Explicit template | 55.34 | 55.34 | 297 ms | 530 MiB | 1,012 MiB |
| Smart splitting + automatic selection | 18.04 | 36.09 | 6,912 ms | 352 MiB | 1,025 MiB |

All 4,414 accepted uploads completed, with no failed Documents, network errors, or resource pauses. Capacity rejections were retried as directed. An earlier eight-scenario matrix also completed all 7,884 uploads and 10,134 Documents. It used the shorter one-second worker idle timeout; extending that timeout reduced repeated process startup between upload bursts. Rendered PDFs remained substantially slower because page rendering repeats for model stages.

A final check using the five-second idle timeout, 32 inspectors, 48 runners and 96 submitters reached 500 ms event-loop lag and reduced throughput to 36.91 uploads/s through protective pauses. Peak process-tree RSS rose to 2.51 GiB. The selected eight-inspector configuration retained better throughput and latency. Doubling page-operation workers from four to eight and preparation from 512 MiB to 1 GiB barely improved the split test while raising event-loop lag. These are single-host observations, not real-model service capacity guarantees. The former 7.34 uploads/s run included CPU profiling, so the improvement reflects both pipeline changes and removal of measurement overhead.
