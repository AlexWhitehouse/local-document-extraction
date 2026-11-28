# Lint-enforced ownership rules

Some responsibilities have one owner, and drift from them was easy to reintroduce. ESLint now enforces three of them in backend production code. Tests are exempt.

| Rule | Owner | Exempt | Why |
| --- | --- | --- | --- |
| Operator settings come from `process.env` or `Bun.env` | `localConfiguration.ts` validates them once and returns typed settings | `goProcessor.ts` and `lib/pdfProcessPool.ts` pass environment contracts to child processes. `retireGlobalModelConfiguration.ts` reads retired names to migrate them. | Two modules read `GO_MODEL_CONCURRENCY` with different rules, and another read memory limits at import time. Shared code is runtime-neutral and reads no environment. |
| Product API errors use the `{error:{code,message,...}}` envelope | `errorResponse` and `httpErrorResponse` in `lib/http.ts`. Documented detail fields such as `retry_after_seconds` follow code and message. | `mcp/server.ts` uses JSON-RPC errors. `mcp/authorization.ts` uses OAuth errors. The Evaluation library's envelope is a separate contract rendered through its own helper. | About twenty sites hand-wrote the same envelope and differed only in headers. |
| ExcelJS and value imports of `jobExportWorkbook` | The export worker (`jobExportWorker.ts`) | Type-only imports | The API process loaded ExcelJS through a filename helper. |

Each rule names its owner in the lint message. To add an exemption, the module must own a different protocol or process contract. Record that reason here.
