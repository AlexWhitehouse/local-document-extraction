# Performance checks

| Concern | Start with |
| --- | --- |
| Upload admission, backpressure and sampling | [Resource controller](../backend/src/localResourceController.ts), [upload limits](configuration.md#uploads-and-extraction) |
| Work claims, retry scheduling and sequential Workspaces | [PostgreSQL leases](../backend/src/postgresProcessingLeases.ts), [Go capacity and resource ordering](../backend/docs/adr/0035-resource-ordering-in-go-processing.md) |
| Indexed job lists, packet hydration and counts | [Architecture ADR](../backend/docs/adr/0026-persisted-packet-completion-and-targeted-reconciliation.md), [search API](../mkdocs/docs/api/overview.md#search-jobs) |
| Writing and cleaning up Sources | [Installation Sources](../backend/src/installationSourceFiles.ts), [shared storage ADR](adr/0005-shared-postgresql-and-object-storage.md) |
| Browser reconciliation and result caches | [Frontend context](../frontend/CONTEXT.md#documents) |

## Benchmarks

For scaling across hosts, see the [multi-machine benchmark](multi-machine-benchmark.md). It measures shared PostgreSQL claims, service latency and worker throughput.

From the repository root, start development services and build the Go binaries before running the loopback benchmark:

```sh
bun run services
bun run build:go
bun run benchmark:loopback-saturation
```

The [loopback benchmark](../backend/benchmarks/loopbackGatewaySaturation.bench.ts) submits real HTTP uploads against an isolated schema and simulated model. It measures uploads/s, extracted Documents/s, completion latency, CPU, RSS and stage calls. Split uploads finish when their children settle. Reports and per-run evidence default to `.scratch/loopback-gateway-saturation/runs/`.

- Choose `LOOPBACK_BENCH_SCENARIOS` from `explicit`, `automatic`, `split-explicit` and `split-automatic`. Choose `LOOPBACK_BENCH_MODES` from `inline-pdf` and `rendered-pages`. Both settings accept comma-separated selections.
- Set `LOOPBACK_BENCH_DURATION_SECONDS`, `LOOPBACK_BENCH_GATEWAY_LATENCY_MS`, `LOOPBACK_BENCH_RENDER_PAGES` and `LOOPBACK_BENCH_FIXTURE` (`vector` or `scan`) to match the workload.
- Offered load uses `LOOPBACK_BENCH_RUNNER_CONCURRENCY`, `LOOPBACK_BENCH_SUBMITTERS` and `LOOPBACK_BENCH_BACKLOG`. The benchmark disables adaptive concurrency. Compare runs with the same fixture, settings and host.
- The benchmark defaults to a 25% host memory threshold and at most 512 MiB for Bun preparation. Adjust with `LOOPBACK_BENCH_MEMORY_LIMIT_RATIO` and `LOOPBACK_BENCH_PREPARATION_MAX_BYTES`. Enable `LOOPBACK_BENCH_CPU_PROFILE=true` for short diagnostics. Keep profiling off for capacity and memory measurements.

| Command | What it measures |
| --- | --- |
| `bun run benchmark:cost-buckets` | PostgreSQL cost projections and reads |
| `bun run --cwd backend benchmark:document-body-limit` | Oversized and aborted multipart uploads |
| `bun run --cwd backend benchmark:test-parallel` | Backend test worker counts |
| `bun run benchmark:global-store` | [Dependency store reuse](dependency-hygiene.md#measuring-the-global-store) |

For a standalone storage comparison, run [sourceStorage.bench.ts](../backend/benchmarks/sourceStorage.bench.ts) from the root with the development services configuration. It measures writes, reads and cleanup for a fixture. For isolated rendering, use [profile-pdf.ts](../backend-go/benchmarks/profile-pdf.ts). The [Go guide](../backend-go/README.md#benchmarks) links to historical comparisons.
