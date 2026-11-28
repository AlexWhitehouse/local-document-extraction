# Cross-runtime contracts are pinned by one fixture

The Bun runtime and the Go processor run as separate processes and talk over a loopback HTTP bridge. Both runtimes launch the PDF worker over a framed stdin/stdout protocol. Some rules must agree on both sides: PDF worker frame bounds and status codes, provider Retry-After parsing, and the usage fields projected into accounting receipts. When each side declared them separately, they drifted. Bun honoured unbounded Retry-After values, Go accepted forms Bun rejected, and a usage field added on one side could be dropped silently by the other.

Each such contract now has one checked-in JSON fixture beside the Go package that owns the protocol:

| Contract | Fixture | Go check | Bun check |
| --- | --- | --- | --- |
| PDF worker wire format | `backend-go/internal/pdf/testdata/worker_wire.json` | `internal/pdf/wire_test.go` checks the constants in `internal/pdfwire` and the encoded frames | `backend/src/lib/pdfWorkerWire.bun.test.ts` checks `pdfWorkerWire.ts` and the Bun encoder |
| Retry-After | `backend-go/internal/pipeline/testdata/retry_after.json` | `TestRetryAfter` | `backend/src/consumer/retryAfter.bun.test.ts` |
| Usage receipts | `backend-go/internal/pipeline/testdata/usage_receipt.json` | Projected body fields and header allowlist | The Bun parser yields identical receipts from raw and projected responses |

The fixture is the single source of truth. Each runtime keeps its own declaration so production code needs no generated file or cross-runtime import, and both test suites fail when a declaration departs from the fixture. Generating TypeScript from Go, or reading the fixture at runtime, would add a build step and ship test data in releases, while protecting nothing more.

To change one of these contracts, edit the fixture first. Then update both declarations until both suites pass. A new rule shared by both runtimes gets a fixture of its own. Rules that only one side owns stay local, for example Bun's durable retry schedule or Go's in-attempt backoff.
