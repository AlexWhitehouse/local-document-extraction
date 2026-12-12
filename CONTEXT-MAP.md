# Context Map

## Contexts

- [Backend](./backend/CONTEXT.md) - controls durable product rules, workspace access, extraction APIs, and background image processing.
- [Frontend](./frontend/CONTEXT.md) - controls UI language, Workspace selection display, local browser state, and action feedback.

## Relationships

- **Frontend -> Backend**: The frontend calls `/api/auth/*` for authentication. It calls `/v1/*` for Workspace-scoped product APIs.
- **Backend -> Frontend**: The Bun backend serves built frontend assets. It provides SPA fallback for `GET` and `HEAD` requests outside API routes. Exact `/mcp` and OAuth discovery are protocol endpoints; `/mcp/connect`, `/mcp/approvals/:id` and `/mcp/uploads/:id` remain SPA routes.
- **Frontend <-> Backend**: The frontend selects and displays **Workspace context**. The backend controls accepted access and invitation lifecycle rules.

- **Connected MCP client -> Backend**: OAuth authentication resolves a delegated actor for one consented Workspace. Sensitive actions return a browser approval URL; browser Workspace selection is not delegated authority.

## Where state lives

| Concept | Authoritative state and change location | Derived state and lifetime |
| --- | --- | --- |
| Installation | `backend/src/localConfiguration.ts` validates the machine environment and the PostgreSQL-backed installation settings. `publicLocalConfiguration` selects the fields safe for `/v1/config`. | The SPA bootstrap reads this public snapshot. Vite settings cover the development proxy. The installer seeds installation settings during migration. |
| Identity and Workspace access | Better Auth owns accounts and sessions in the installation PostgreSQL database. `localWorkspaceControl` owns memberships, invitations, roles and Workspace API keys. MCP grants bind the delegated account, client, scopes and Workspace. | Browser selection is a local preference. Access is checked again at the server. Session loss and Workspace deletion invalidate scoped work. |
| Extraction and routing | Workspace-scoped PostgreSQL tables hold Template versions and tags, job attempts, results, packet membership, split plans and runnable work. The scoped stores commit job and packet transitions. | The runner claims due work through shared PostgreSQL leases. Local queues and memory permits bound each process. Go claims and completes work through the Bun adapter. |
| Product database access | `postgresConnection.ts` owns the shared pool, Workspace transactions and owner-role sessions. Provisioning, migrations, Workspace erasure, installation recovery and captured mail run their maintenance queries in their own `postgres*` modules. The application pool runs with a restricted role and forced row-level security. | The registry tracks in-flight operations while product access coordinates admission, cancellation and deletion. Maintenance queries find cleanup intents and run cross-Workspace sweeps. Product reads and writes remain Workspace-scoped. |
| Source files | Workspace PostgreSQL rows refer to keys in the installation bucket or a retained-original destination. The control manifest records retained object destinations and publication phases. | Installation S3 holds working Sources and staging. Scratch supplies processing paths. Pending publications, cleanup intents and packet child reservations let recovery finish interrupted uploads and erasure. |
| Model configuration and costs | PostgreSQL stores Workspace model roles, capabilities, revisions, protected credentials, Document processing settings, model-call receipts and accounting snapshots across Document deletion. | Hourly and daily projections, search indexes and live totals serve different query patterns. The canonical processing stages and allocation rules govern each calculation. |
| Evaluation | The active tab owns candidate drafts, results and working Expected answers. Saved Evaluation library documents, revisions, save receipts and cleanup intents live in Workspace-scoped PostgreSQL tables. | IndexedDB holds temporary encrypted results for the tab. A library save is explicit and revision checked. Shared scalar matching preserves the browser's explicit date-order option and strict stored-answer validation. |
| Navigation and live updates | The URL selects the product page. Accepted Workspace and session identity own the live connection. Documents reconcile their lists and selected job over HTTP. | Socket events prompt revalidation. The completed-document cache, remembered Workspace, theme, onboarding and viewing preferences use browser storage with feature-specific lifetimes. |
| Mail, analytics and diagnostics | PostgreSQL stores captured mail and privacy-filtered product analytics. Cloudflare delivery is optional. | Bounded analytics buffers, resource snapshots, logs and test evidence support operations. Accounting and authorization read their own durable records. |

## Responsibility and verification

| Change | Start here | Check |
| --- | --- | --- |
| Public API or MCP | `localApplication` dispatches HTTP. Product handlers, actor authorization and store admission are reused by MCP where the grant permits it. MCP owns protocol registration, approval and uploads. | HTTP integration, MCP authorization and real browser consent journeys |
| Document processing | `localExtractionRunner`, `goProcessingSession` and the Go pipeline. Bun owns durable retry and admission. Go owns a running attempt, model transport and bounded in-attempt retries. | Recovery and retry tests, processor integration, Go race tests |
| PDF processing | Separate inspection, page-operation, rendering and subset pools bound bytes, parallelism and deadlines. The PDF worker owns PDFium calls. | Page-count and page-operation tests, Go PDF tests and native smoke |
| Templates and Evaluations | Shared Template vocabulary, markers, diagnostics, tags, assistant contracts and Expected answer matching. Feature controllers own draft baselines, edits, PATCH omission and save intent. | Template payload and prompt tests, browser editor tests, Evaluation library and scoring journeys |
| UI and user feedback | The shell composes auth, Workspace, Documents, Templates, Evaluations, admin, delegation, palette and onboarding. UI primitives own modal focus and inert state, controls, notifications and tokens. | Scoped Vitest suites, CSS token lint and the UI consistency journey |
| Build, release and developer tools | The root Bun workspace orchestrates Go builds, the Vite SPA, lint and tests. Scripts package the pinned PDFium library, binaries, assets and installer. CI runs platform and browser checks separately. | Root typecheck, lint, test and build, Playwright, Go race/vet, installer and package evidence |

## Decision records

System decisions live in `docs/adr/` and backend decisions in `backend/docs/adr/`. The two series number separately, and both contain 0004 to 0006. A bare number refers to a record in the same directory. Across directories, write ROOT-0005 or BACKEND-0005. Superseded records keep their numbers and carry a scoped status note. The table lists records that the move to PostgreSQL, PDFium and later reviews revised in part.

| Record | Still current | Superseded parts |
| --- | --- | --- |
| BACKEND-0005, 0009, 0011, 0013 | Decisions that do not depend on SQLite or local Source files | Databases, SQLite scheduling and the Source manifest location, by [ROOT-0005](docs/adr/0005-shared-postgresql-and-object-storage.md) |
| [BACKEND-0012](backend/docs/adr/0012-bounded-pdf-page-inspection.md) | None | The pdf-lib inspector, by [BACKEND-0025](backend/docs/adr/0025-pdfium-as-the-only-pdf-engine.md) |
| [BACKEND-0018](backend/docs/adr/0018-workspace-cost-dashboard.md) | Cost attribution, access, deletion snapshots, totals and sampling | SQLite storage, scheduling, backfill and search, by ROOT-0005, [BACKEND-0034](backend/docs/adr/0034-cost-buckets-on-postgresql.md) and [BACKEND-0036](backend/docs/adr/0036-fair-maintenance-sweeps.md) |
| BACKEND-0019, 0021 | Bun's durable authority and the Go execution boundary | Opt-in rollout and prototypes, by BACKEND-0022. Budget ordering, by [BACKEND-0035](backend/docs/adr/0035-resource-ordering-in-go-processing.md) |
| [BACKEND-0022](backend/docs/adr/0022-go-as-the-standard-document-processor.md) | Go as the only background processor | SQLite transactions, by ROOT-0005. PDF.js rendering, by BACKEND-0025 |
| [BACKEND-0026](backend/docs/adr/0026-persisted-packet-completion-and-targeted-reconciliation.md) | Persisted packet completion and batched hydration | SQLite stores, scheduler, reconciliation and telemetry, by ROOT-0005 |

The file and Go package dependency graph includes test and tool imports. Its guide also lists process, HTTP and filesystem dependencies that source imports cannot express. [Generate and inspect the graph](docs/dependency-graph.md) · [Runtime dependency decision](docs/adr/0001-runtime-dependency-direction.md) · [Testing strategy](docs/testing-strategy.md) · [UI guidelines](docs/agents/ui-guidelines.md)
