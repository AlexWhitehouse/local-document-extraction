# Performance checks

| Concern | Start with |
| --- | --- |
| Upload admission, backpressure and sampling | [Resource controller](../backend/src/localResourceController.ts), [upload limits](configuration.md#uploads-and-extraction) |
| Work claims, retry scheduling and sequential Workspaces | [PostgreSQL leases](../backend/src/postgresProcessingLeases.ts), [Go capacity and resource ordering](../backend/docs/adr/0035-resource-ordering-in-go-processing.md) |
| Indexed job lists, packet hydration and counts | [Architecture ADR](../backend/docs/adr/0026-persisted-packet-completion-and-targeted-reconciliation.md), [search API](../mkdocs/docs/api/overview.md#search-jobs) |
| Writing and cleaning up Sources | [Installation Sources](../backend/src/installationSourceFiles.ts), [shared storage ADR](adr/0005-shared-postgresql-and-object-storage.md), [S3 requests per Document](../backend/src/sourceObjectRequests.bun.test.ts) |
| Browser reconciliation and result caches | [Frontend context](../frontend/CONTEXT.md#documents) |

## Benchmarks

For scaling across hosts, see the [multi-machine benchmark](multi-machine-benchmark.md). It measures shared PostgreSQL claims, service latency and worker throughput.

From the repository root, start development services and build the Go binaries before running the loopback benchmark:

```sh
bun run services
bun run build:go
bun run benchmark:loopback-saturation
```

The [loopback benchmark](../backend/benchmarks/loopbackGatewaySaturation.bench.ts) submits real HTTP uploads against an isolated schema and a simulated model provider. It measures uploads/s, extracted Documents/s, completion latency, CPU, RSS, per-job stage timing and provider outcomes. Split uploads finish when their children settle. Reports and per-run evidence default to `.scratch/loopback-gateway-saturation/runs/`.

- Choose `LOOPBACK_BENCH_SCENARIOS` from `explicit`, `automatic`, `split-explicit` and `split-automatic`. Choose `LOOPBACK_BENCH_MODES` from `inline-pdf` and `rendered-pages`. Both settings accept comma-separated selections.
- Set `LOOPBACK_BENCH_DURATION_SECONDS`, `LOOPBACK_BENCH_RENDER_PAGES` and `LOOPBACK_BENCH_FIXTURE` (`vector` or `scan`) to match the workload.
- Offered load uses `LOOPBACK_BENCH_RUNNER_CONCURRENCY`, `LOOPBACK_BENCH_SUBMITTERS` and `LOOPBACK_BENCH_BACKLOG`. The benchmark fixes local permits while Go continues to adapt provider concurrency. Compare runs with the same fixture, settings, profile and host.
- The benchmark defaults to a 25% host memory threshold and at most 512 MiB for Bun preparation. Adjust with `LOOPBACK_BENCH_MEMORY_LIMIT_RATIO` and `LOOPBACK_BENCH_PREPARATION_MAX_BYTES`. Enable `LOOPBACK_BENCH_CPU_PROFILE=true` for short diagnostics. Keep profiling off for capacity and memory measurements.

### Provider profiles

`LOOPBACK_BENCH_PROVIDER_PROFILE` names a JSON [provider profile](../backend/benchmarks/simulatedProviderProfile.ts). It sets latency from prompt and completion tokens, concurrency slowdown, response transfer (chunked, gzip, Content-Length), fenced answers per stage, the `usage` block and cost, fault rates and a provider capacity model. Unknown keys fail. The scenario directory keeps the resolved profile.

| Profile | Use |
| --- | --- |
| [default.json](../backend/benchmarks/providerProfiles/default.json) | Calibrated from live gateway calls. Replace its numbers when new measurements arrive. |
| [throttled.json](../backend/benchmarks/providerProfiles/throttled.json) | Allows 16 concurrent requests and returns 429 with `Retry-After` above that. |
| [degraded.json](../backend/benchmarks/providerProfiles/degraded.json) | Adds low rates of 429, 500, 503, timeouts, mid-body stalls, connection resets, malformed JSON and schema-invalid answers. |

With faults or a capacity limit, failed Documents and retried calls are reported as outcomes instead of failing validation. `LOOPBACK_BENCH_GATEWAY_LATENCY_MS` still replaces the latency model with a fixed delay. `LOOPBACK_BENCH_RESULT_FIELDS` and `LOOPBACK_BENCH_RESPONSE_ANSWER_BYTES` override the profile's response. `LOOPBACK_BENCH_RETRY_DELAY_MS` sets `EXTRACTION_RETRY_DELAY_MS` (default `1000`).

To run the provider on another machine, start the [simulated gateway](../backend/benchmarks/simulatedGateway.ts) there. It prints a `SIMULATED_GATEWAY_READY` line with its origin. Its control endpoints under `/__benchmark/` return the report and per-request log and require the same token.

```sh
SIMULATED_GATEWAY_TOKEN=<token> bun backend/benchmarks/simulatedGateway.ts --hostname 0.0.0.0 --port 8080 --profile backend/benchmarks/providerProfiles/default.json
```

### Stage timing

The report splits each completed job into stages using persisted acceptance, model-call receipt and completion timestamps. The simulated provider's request log is joined to them by `request_id`. Each stage shows its p50, p95 and share of end-to-end time, the dominant stage and the dominant local stage. [Stage definitions](../backend/benchmarks/loopbackStageTiming.ts) list what each one includes. `queueAndPreparation` includes any wait for a model slot. With a remote gateway, clock offset moves time between `sendWait` and `readValidateCommit`.

### Throughput ceilings

Provider latency should only raise the number of requests in flight. Two settings turn it into a throughput cap:

- `GO_MODEL_CONCURRENCY` (`LOOPBACK_BENCH_MODEL_CONCURRENCY` in the benchmark) defaults to 2,048. At seven seconds per call, the old 96-slot ceiling allowed about 14 calls/s. The new ceiling allows about 293 calls/s before provider quota, admission or local resources become limiting. Suspended jobs have the same allowance. CPU/RAM still determine local permits and the [response budget](../backend-go/README.md#controls) stays at 64–512 MiB by default.
- `LOOPBACK_BENCH_BACKLOG` caps throughput at backlog ÷ end-to-end time. It defaults to the larger of 4 × runner concurrency and 2 × model concurrency.

The Go processor reduces its limit to three quarters of active concurrency on HTTP 429, HTTP 503 or a usable `Retry-After`. Rejections from the same group of in-flight calls cause one reduction. Each full window of successful calls adds one slot up to the ceiling. The benchmark’s `observations.jsonl` includes the current `model_concurrency_limit` and cumulative `model_throttles` under `health.diagnostics.goProcessor`.

HTTP 429 retries use `Retry-After` or jittered exponential backoff. A retry that cannot fit within five minutes of the first 429 ends extraction with `provider_rate_limited`. Each send gets a separate usage receipt in the same durable attempt.

| Command | What it measures |
| --- | --- |
| `bun run benchmark:cost-buckets` | PostgreSQL cost projections and reads |
| `bun run --cwd backend benchmark:document-body-limit` | Oversized and aborted multipart uploads |
| `bun run --cwd backend benchmark:test-parallel` | Backend test worker counts |
| `bun run benchmark:global-store` | [Dependency store reuse](dependency-hygiene.md#measuring-the-global-store) |

For a standalone storage comparison, run [sourceStorage.bench.ts](../backend/benchmarks/sourceStorage.bench.ts) from the root with the development services configuration. It measures writes, reads and cleanup for a fixture. For isolated rendering, use [profile-pdf.ts](../backend-go/benchmarks/profile-pdf.ts). The [Go guide](../backend-go/README.md#benchmarks) links to historical comparisons.
