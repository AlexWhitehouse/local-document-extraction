# Cross-runtime contracts share runtime declarations

The Bun runtime and the Go processor run as separate processes and talk over a loopback HTTP bridge. Both runtimes launch the PDF worker over a framed stdin/stdout protocol. Frame limits, status codes, and the usage fields projected into accounting receipts must agree on both sides. Provider Retry-After parsing is also shared behavior.

| Contract | Runtime declaration | Shared examples |
| --- | --- | --- |
| PDF worker wire format | `backend-go/internal/pdfwire/contract.json` | `backend-go/internal/pdf/testdata/worker_wire.json` |
| Usage receipts | `backend-go/internal/pipeline/usage_receipt.json` | `backend-go/internal/pipeline/testdata/usage_receipt.json` |
| Retry-After | The Bun and Go parsers implement the same rules locally. | `backend-go/internal/pipeline/testdata/retry_after.json` |
| Model gateway Source attachments | Bun builds content parts from bytes; Go streams the same shape for bounded memory. | `backend-go/internal/pipeline/testdata/model_gateway_attachments.json` |

The Go packages embed their JSON contracts and validate them at initialization. Bun imports the same files as JSON modules. The release archive retains their paths relative to the Bun sources. This requires no generation or build step. Both runtimes test the resulting frames and receipts with the shared examples.

Edit the owning JSON file to change a wire value or a projected name. Update the shared examples when the resulting frames or receipts change. Retry-After parsing and attachment encoding remain specified by shared examples, because each runtime needs its own implementation. Rules owned by one runtime stay local, such as Bun's durable retry schedule and Go's in-attempt backoff.
