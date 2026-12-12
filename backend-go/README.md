# Go document processor

Go runs document processing stages. Bun owns authentication, durable claims and
retries, Source storage, result validation and accounting. For the runtime
interfaces and their shared fixtures, see
[the contract ADR](../docs/adr/0004-cross-runtime-contracts.md).

## Run and verify

See [source development](../CONTRIBUTING.md) for prerequisites and starting both runtimes.
`bun run build:go` builds the processor and PDF worker and verifies the PDFium download's SHA-256.
`bun run test:go` runs Go race tests and vet, then the Bun integration tests for the processor.

The Bun supervisor starts `document-extraction` on private loopback with a
capability token and restarts it after process loss. The Go tests cover
resource ordering, framing and PDFium. The Bun integration tests exercise the
real processor and durable adapter.

## Where to start

| Concern | Entry point |
| --- | --- |
| HTTP readiness, run cancellation, health and shutdown | [Processor command](cmd/document-extraction/main.go) |
| Claims, stage order, in-attempt retries and commits | [Engine](internal/pipeline/engine.go), [Bun session](../backend/src/goProcessingSession.ts) |
| Provider concurrency, request upload and response limits | [Transport](internal/pipeline/transport.go), [streamed Source parts](internal/pipeline/source.go) |
| PDF admission, workers and artifacts | [Preparation](internal/pipeline/preparation.go), [pools](internal/pdf/pool.go), [PDF worker](cmd/pdf-worker/serve.go) |
| Page identity, packet handoff and hard links | [Page cache](internal/pipeline/pages.go), [Source views ADR](../backend/docs/adr/0020-logical-pdf-sources-and-shared-pages.md) |
| Durable scheduling and crash recovery | [Bun runner](../backend/src/localExtractionRunner.ts) |

A stage claims work through `next` and commits through the adapter. Waiting for a
PDF slot, model slot, Workspace turn, byte credit or retry timer releases the
local permit while keeping durable ownership. `call/start` releases the permit
while recording the usage receipt. The next adapter operation that needs capacity
reacquires it. Response credit stays held through validation and commit.
[ADR-0035](../backend/docs/adr/0035-resource-ordering-in-go-processing.md)
explains the artifact reservation order, the response reserve and their deadlines.

Separate pools handle rendering and materialization. Each queues two continuation
turns per new-document turn, with FIFO within each class. Materialization has a
20-second deadline. Rendering is cancellable throughout the run and uses ordered
eight-page chunks. Encoders write lossless grayscale or RGB PNG, with one page's
encoding overlapping the next page's rasterization. The renderer retries an
oversized payload at maximum compression. For PDFium isolation, page operations
and memory ceilings, see
[ADR-0025](../backend/docs/adr/0025-pdfium-as-the-only-pdf-engine.md).

An artifact is limited to 32 MiB and a rendered document or materialization
operation to 64 MiB. A reservation shrinks to actual file sizes, and a stage
discards an obsolete representation before reserving another. The shared page
cache uses up to one third of the artifact allowance, capped at 512 MiB. Readers
own private hard links. Abandoned entries expire after one idle minute, checked
every five seconds. Durable Sources have their own lifetime.

Model requests stream base64 with exact Content-Length. Upload encoding uses
twice Go's available CPU parallelism. Final extraction frees prepared files
after upload. Model responses have a 192 KiB assessment limit or 32 MiB
extraction limit. HTTP/2 uses bounded receive windows when negotiated.

## Controls

| Variable | Default | Purpose |
| --- | --- | --- |
| `GO_PROCESSOR_BINARY` | `backend-go/bin/document-extraction` | Override the processor binary path. |
| `GO_PDF_WORKERS` | CPUs, capped by one quarter of RAM at 384 MiB/worker | Concurrent rendering processes. |
| `GO_PDF_WORKER_DOCUMENTS` | 128 | PDFium worker operation recycling threshold; the RSS threshold still applies. |
| `GO_PDF_WORKER_BINARY` | `document-extraction-pdf` beside the processor | Override the PDFium worker binary. |
| `PDFIUM_LIBRARY` | `libpdfium` beside the renderer | Override the PDFium shared library. |
| `GO_RESPONSE_BUFFER_MIB` | 1/16 of host RAM, 64–512 MiB | Response-body allowance held through validation and commit. Half of it, at most 32 MiB, is reserved for one response of unknown length at a time. |
| `GO_PREPARED_ARTIFACT_MIB` | Quarter of free disk, 96–4096 MiB | Global prepared-artifact byte allowance. |
| `GO_PDF_PREPARATION_WORKERS` | 4 | Concurrent PDF materialization processes. |

See [upload and extraction settings](../docs/configuration.md#uploads-and-extraction) for model concurrency and local permits. Bun sets defaults from host resources. Standalone Go defaults to
512 MiB of response credit and 1024 MiB of artifact credit. Bun's local
preparation limit is configured separately through
`MODEL_PREPARATION_MAX_BYTES`.

## Benchmarks

See [performance checks](../docs/performance.md#benchmarks) for the current
loopback workload and profiling commands. Historical comparisons cover the
[Bun-to-Go migration](BENCHMARKS.md),
[stage capacity and PDF encoding](STAGE-BENCHMARKS.md),
[Source views](SOURCE-VIEW-BENCHMARKS.md) and
[rendering overlap](OPTIMIZATION-BENCHMARKS.md).
