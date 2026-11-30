# Lint-enforced ownership rules

Some responsibilities have one owner, and drift from them was easy to reintroduce. ESLint enforces these boundaries in production code. Tests are exempt.

| Rule | Owner | Exempt | Why |
| --- | --- | --- | --- |
| Operator settings come from `process.env` or `Bun.env` | `localConfiguration.ts` validates them once and returns typed settings | `goProcessor.ts` and `lib/pdfProcessPool.ts` pass environment contracts to child processes. `retireGlobalModelConfiguration.ts` reads retired names to migrate them. | Two modules read `GO_MODEL_CONCURRENCY` with different rules, and another read memory limits at import time. Shared code is runtime-neutral and reads no environment. |
| Product API errors use the `{error:{code,message,...}}` envelope | `errorResponse` and `httpErrorResponse` in `lib/http.ts`. Documented detail fields such as `retry_after_seconds` follow code and message. | `mcp/server.ts` uses JSON-RPC errors. `mcp/authorization.ts` uses OAuth errors. The Evaluation library's envelope is a separate contract rendered through its own helper. | About twenty sites hand-wrote the same envelope and differed only in headers. |
| ExcelJS and value imports of `jobExportWorkbook` | The export worker (`jobExportWorker.ts`) | Type-only imports | The API process loaded ExcelJS through a filename helper. |
| SQLite connections (`new Database`) | `localWorkspaceProductStore.ts` opens Workspace databases for the store registry. `localAuthRuntime.ts` opens the control database. | Test support under `backend/src/testing` | Connection lifetime, leases, WAL settings and erasure depend on one owner. Previous rounds fixed late writes from connections opened outside the registry. |
| PostgreSQL pools and connections | `postgresConnection.ts` | Tests and test fixtures | Setup and runtime code use the same URL and connection handling. |
| Bun S3 clients and request signing | `s3Client.ts` | Tests and test fixtures | Installation and Workspace operations share addressing and credential handling. Conditional installation PUTs use the same owner. |
| Browser `fetch`, `WebSocket`, `XMLHttpRequest` and `EventSource` | `lib/appRuntime.js` (session, 304 and 401 rechecks), `lib/runtimeConfiguration.js` (public bootstrap), `useEvaluations.js` (streaming and best-effort retirement) and `useWorkspaceLiveUpdates.js` (the live socket) | None | Features call the request function they are given, so session recovery and Workspace scoping apply to every product request. |

Shared contracts may not use host globals such as `Bun`, `process`, `window`, `document` or browser storage; callers pass host values in. Browser network rules also cover `window.fetch`, `globalThis.fetch` and `self.fetch`. Protocol modules exempt from the error envelope remain subject to the SQLite and workbook rules.

In the frontend, clipboard writes go through `copyWithFeedback`, and App may import only `Toaster` from Sonner while every toast goes through `lib/notify.js`. The CSS token check also rejects `!important` and doubled class selectors. An exception needs a `token-exempt` comment that gives the reason.

`lint:docs` checks that relative links and backticked repository paths in the guides, context maps and ADRs name files that exist, so agents don't follow stale paths. Release notes are historical and exempt.

Each rule names its owner in the lint message. To add an exemption, the module must own a different protocol or process contract. Record that reason here.
