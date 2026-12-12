# Go as the standard document processor

Status: implemented. Supersedes the opt-in rollout in ADR-0019 and experimental
intake/result handoffs in ADR-0021. Older-version downgrade compatibility is not required.

Partly superseded. Go as the only background processor, the Bun runner's reduced role
and the startup requirement still apply. Historical: Bun's transactions are PostgreSQL
transactions under [ROOT-0005](../../../docs/adr/0005-shared-postgresql-and-object-storage.md),
not SQLite. Rendering uses PDFium, not PDF.js ([BACKEND-0023](0023-pdfium-rendering-and-fewer-adapter-round-trips.md),
[BACKEND-0025](0025-pdfium-as-the-only-pdf-engine.md)). The Bun–Go callbacks are declared
and versioned in [ROOT-0004](../../../docs/adr/0004-cross-runtime-contracts.md). Response and
artifact budgets follow [BACKEND-0035](0035-resource-ordering-in-go-processing.md).

Go is the only background engine for smart splitting, automatic Template selection
and extraction. Bun retains authentication, public APIs, upload acceptance, domain
validation, authoritative SQLite transactions and interactive Template/evaluation APIs.
Rendering still uses the pinned PDF.js/Bun workers to preserve extraction quality.

The Bun extraction runner now owns only recovery and Workspace leases. Its duplicate
extraction, routing and split orchestration is removed. Tests of adapter/domain rules
use controlled responses through the same production adapter; normal backend tests
also run the real Go processor. There is no selectable Bun fallback.

The Go intake and result-normalization prototypes did not improve measured throughput.
Their endpoints, feature flags, duplicate normalizer, prepared-row SQL path and fixture
generator are removed. Historical benchmark evidence remains labeled as historical.

Normal build/dev/test commands build the processor. Startup requires it and reports
a missing binary rather than accepting work with no engine. Release archives bundle
binaries for macOS arm64 and glibc Linux x64 and arm64, as specified in
[ADR-0033](0033-supported-release-platforms.md). Source builds require the Go version in go.mod. The
GO_PROCESSOR_BINARY setting overrides a path, not the processing architecture.

Local concurrency always derives from CPU/RAM unless explicitly overridden. Provider
concurrency remains independently bounded. Source publication barriers, exact rendered
pixels, shared page reuse and response/artifact budgets remain enabled. No migration
or downgrade tooling for older versions is included.
