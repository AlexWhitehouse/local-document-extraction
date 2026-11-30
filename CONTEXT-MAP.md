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
| Installation | The operator environment is parsed by `backend/src/localConfiguration.ts`. `server.ts` composes the validated settings. `publicLocalConfiguration` selects the fields safe for `/v1/config`. | The SPA bootstrap reads this public snapshot. Vite settings cover the development proxy. Installer code writes operator settings. |
| Identity and Workspace access | Better Auth owns accounts and sessions in control SQLite. `localWorkspaceControl` owns memberships, invitations, roles and Workspace API keys. MCP grants bind the delegated account, client, scopes and Workspace. | Browser selection is a local preference. Access is checked again at the server. Session loss and Workspace deletion invalidate scoped work. |
| Extraction and routing | Per-Workspace SQLite owns Template versions and tags, job attempts, results, packet membership, split plans and work to recover. `localWorkspaceProductStore` and `localDocumentProcessingStore` commit job and packet transitions. | The runner rebuilds runnable work. The queue, concurrency cache and memory permits are process-local. Go claims and completes work through the Bun adapter. |
| Product database access | `localWorkspaceProductDatabaseFiles` owns path resolution, discovery, private file handling and erasure. The registry owns connections and leases. The server and throughput benchmark retain idle stores and close the registry at shutdown. Standalone HTTP and extraction callers close the store on final release. Product access and operations coordinate admission, cancellation and deletion. | Scans enumerate possible databases. The caller checks control-plane existence and requests an existing-only or creating lease as appropriate. |
| Source files | The installation bucket holds working Sources, staging and immutable PDF page views. The product row records a Source key, and the control manifest records each retained original's destination and publication phase. | Each machine has an evictable scratch cache. A split child reserves its slot before upload. Cleanup resumes from persisted intent after interruption. |
| Model configuration and costs | The Workspace owns model roles, capabilities, revision and protected credentials. Receipts record reported cost and unknown calls. The dashboard retains accounting snapshots across Document deletion. | Hourly and daily projections, search indexes and live totals serve different query patterns. The canonical processing stages and allocation rules govern each calculation. |
| Evaluation | The active tab owns candidate drafts, results and working Expected answers. Evaluation uploads stage in the installation bucket. A separately saved Evaluation library document and revision live in the Workspace database. | IndexedDB holds temporary encrypted results for the tab. A library save is explicit and revision checked. Shared scalar matching preserves the browser's explicit date-order option and strict stored-answer validation. |
| Navigation and live updates | The URL selects the product page. Accepted Workspace and session identity own the live connection. Documents reconcile their lists and selected job over HTTP. | Socket events prompt revalidation. The completed-document cache, remembered Workspace, theme, onboarding and viewing preferences use browser storage with feature-specific lifetimes. |
| Mail, analytics and diagnostics | Local mail capture and optional Cloudflare delivery implement the configured transactional mail service. The product analytics recorder writes privacy-filtered daily JSONL. | Bounded analytics buffers, resource snapshots, logs and test evidence support operations. Accounting and authorization read their own durable records. |

## Responsibility and verification

| Change | Start here | Check |
| --- | --- | --- |
| Public API or MCP | `localApplication` dispatches HTTP. Product handlers, actor authorization and store admission are reused by MCP where the grant permits it. MCP owns protocol registration, approval and uploads. | HTTP integration, MCP authorization and real browser consent journeys |
| Document processing | `localExtractionRunner`, `goProcessingSession` and the Go pipeline. Bun owns durable retry and admission. Go owns a running attempt, model transport and bounded in-attempt retries. | Recovery and retry tests, processor integration, Go race tests |
| PDF processing | Separate inspection, page-operation, rendering and subset pools bound bytes, parallelism and deadlines. The PDF worker owns PDFium calls. | Page-count and page-operation tests, Go PDF tests and native smoke |
| Templates and Evaluations | Shared Template vocabulary, markers, diagnostics, tags, assistant contracts and Expected answer matching. Feature controllers own draft baselines, edits, PATCH omission and save intent. | Template payload and prompt tests, browser editor tests, Evaluation library and scoring journeys |
| UI and user feedback | The shell composes auth, Workspace, Documents, Templates, Evaluations, admin, delegation, palette and onboarding. UI primitives own modal focus and inert state, controls, notifications and tokens. | Scoped Vitest suites, CSS token lint and the UI consistency journey |
| Build, release and developer tools | The root Bun workspace orchestrates Go builds, the Vite SPA, lint and tests. Scripts package the pinned PDFium library, binaries, assets and installer. CI runs platform and browser checks separately. | Root typecheck, lint, test and build, Playwright, Go race/vet, installer and package evidence |

The file and Go package dependency graph includes test and tool imports. Its guide also lists process, HTTP and filesystem dependencies that source imports cannot express. [Generate and inspect the graph](docs/dependency-graph.md) · [Runtime dependency decision](docs/adr/0001-runtime-dependency-direction.md) · [Testing strategy](docs/testing-strategy.md) · [UI guidelines](docs/agents/ui-guidelines.md)
