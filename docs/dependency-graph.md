# Internal dependency graph

From the repository root, use the Bun version pinned in `package.json` and a Go toolchain compatible with `backend-go/go.mod`.

```sh
bun install --frozen-lockfile
bun scripts/generateDependencyGraph.ts
```

The generator writes `.scratch/architecture/dependencies.dot`. Git ignores this file. The graph is sorted for diffs between runs with the same source and Go build settings. It includes nodes with no internal edges. Each edge points from the importer to its dependency, and repeated references of the same kind collapse to one edge. Search the DOT text for a file or Go import path to inspect its immediate dependencies and dependents.

```sh
rg -F '"backend/src/localApplication.ts" -> ' .scratch/architecture/dependencies.dot
```

## Coverage

| Scope | Included edges |
| --- | --- |
| JS and TypeScript | File-level edges from Git-tracked and unignored working-tree JS, TS, JSX and TSX files, including module variants, declarations, tests, test support, benchmarks, scripts, lint tools and root configs. The TypeScript parser identifies literal relative references, and its bundler resolver handles extensionless and index imports. Unresolved relative references produce file and line diagnostics. |
| JS and TypeScript edge kinds | `import` covers static imports, including side-effect imports. `re-export` covers exports from another module. `type` covers explicit type imports and exports, import type expressions and JSDoc. Mixed declarations produce both kinds. `dynamic import` and `require` cover literal calls, and `require` also covers TypeScript's external import assignment. These labels describe source syntax. |
| Go | Package-level edges from `go list` with the active Go platform and build settings. `go import`, `go test import` and `go external test import` come from regular source, in-package tests and external test packages. Test edges originate at the package under test. |

Edges stay within the repository. The graph omits third-party and standard-library modules, non-code assets, computed specifiers, and relationships declared as paths in configuration or shell commands. Examples include Vite's test setup file and the Oxlint plugin specifier. Go module metadata may need to be downloaded on the first run. Generating the graph requires no application build, running server, migration, PDFium installation or Graphviz.

## Architecture checks

`bun run lint:architecture` checks the JS and TypeScript graph without writing a graph file or starting Go. The root lint command includes it. Runtime cycles include literal dynamic imports and re-exports. Production modules must also remain acyclic when explicit type dependencies are included. Type edges participate in the production layer checks. Shared contracts must be usable in both runtimes. Production modules can import their own runtime and shared production contracts. This also keeps test adapters, benchmarks and development scripts out of the production graph. Backend and frontend code communicate through protocol boundaries or shared contracts. Test adapters can import either side for integration coverage.

Every runtime export from production code must have an importer in another module. Tests, e2e support, scripts and tools count as importers, and a namespace import or dynamic import counts for every name in the target. A value used only inside its own module stays private, so a module's export list is its interface. Exported types are exempt because they describe that interface, including names that appear in exported signatures. Protocol entry points may be imported only by their composition parent (ADR 0001). The Bun server, the application and the MCP server form one chain, and `main.jsx`, `ApplicationBootstrap.jsx` and `App.jsx` form the other. Production modules cannot use `export *`, because a barrel hides which module owns a name. The check also fails on tracked or unignored `.local/` state and on `.env` files other than `.env.example`.

When the check reports an unused export, remove `export` if the module still uses the value, or delete it.

## Export report

`bun scripts/generateDependencyGraph.ts --exports` lists the production value exports that no production module imports. It is a report for review and always exits 0. Each line gives the category, file, line and name, and the last line counts every category.

| Category | Importers |
| --- | --- |
| `production` | At least one production module in `shared/`, `backend/src/` or `frontend/src/`. Only the count is printed. |
| `test-only` | Only tests and test support: `*.test.*` and `*.spec.*` files, `test/`, `testing/` and `testSupport/` directories, and `e2e/`. |
| `tooling-only` | At least one script, benchmark, lint tool or root configuration, and possibly tests. The installer and operations CLI in `scripts/` count as tooling, so this category includes code an installation runs. |
| `unused` | No importer. The architecture check fails on these unless a re-export reaches them, as described below. |

A re-export counts the modules that import the name from the barrel rather than the barrel itself. This applies to named and renamed re-exports, `export *` and `export * as`, through any number of barrels. A production barrel that only tests import from therefore leaves its source export `test-only`. A re-export nobody imports leaves the source export `unused` in the report even though the architecture check accepts it, because the check counts the re-export as an import.

The report sees module exports only. A method of an object that an exported factory returns belongs to that export. For example, `processCostUpdates` in the store that `createPostgresWorkspaceCostStore` returns ([postgresWorkspaceCosts.ts](../backend/src/postgresWorkspaceCosts.ts)) is called only by tests, but the factory is imported by production code, so the report shows it as `production`. The same applies to class members and to names a namespace import or dynamic import reaches, which count for every export of the target.

A `test-only` export is often a deliberate seam, such as a parser, limit or pure helper a test pins directly. The report does not change what the architecture check accepts.

## Boundaries outside the import graph

| Boundary | Where to inspect it |
| --- | --- |
| Browser → Bun | The SPA uses `/api/auth/*` and `/v1/*` over HTTP, including a WebSocket under `/v1/workspaces/*/live`. Vite proxies these in development. It also proxies the exact `/mcp` protocol endpoint and OAuth discovery routes. [Vite config](../frontend/vite.config.js), [Bun server](../backend/src/server.ts), [context map](../CONTEXT-MAP.md) |
| Bun → built SPA | The Bun runtime reads `frontend/dist` by default and provides an `index.html` fallback for SPA routes. [Runtime handler](../backend/src/localRuntime.ts), [runtime configuration](../backend/src/localConfiguration.ts) |
| Bun ↔ Go processor | Bun spawns `document-extraction` and sends authenticated `/run` requests over loopback HTTP. Go calls back into a private Bun listener for claims, product state and result commits. [Bun supervisor](../backend/src/goProcessor.ts), [Go entry point](../backend-go/cmd/document-extraction/main.go), [Go bridge](../backend-go/internal/pipeline/engine.go) |
| Bun → PostgreSQL | The Bun app uses a restricted login for Better Auth, control data, installation settings, mail, analytics and migrated Workspace stores. Owner-role sessions from the connection owner run migrations, read captured mail, discover cleanup work and erase Workspace data. Managed PostgreSQL uses a Unix socket. [Connection owner](../backend/src/postgresConnection.ts), [migration runner](../backend/src/postgresMigrationRunner.ts), [Workspace erasure](../backend/src/postgresWorkspaceErasure.ts), [shared services ADR](adr/0005-shared-postgresql-and-object-storage.md) |
| Bun and Go → PDF worker → PDFium | Both runtimes launch `document-extraction-pdf` and use a framed protocol over stdin and stdout. The worker loads the PDFium shared library through purego. [Bun pool](../backend/src/lib/pdfProcessPool.ts), [Go pool](../backend-go/internal/pdf/pool.go), [PDFium loader](../backend-go/internal/pdfium/pdfium.go) |
| Bun and Go → model gateway | Both runtimes make model HTTP requests. [Bun model transport](../backend/src/consumer/modelGateway.ts), [Go model transport](../backend-go/internal/pipeline/transport.go) |
| Bun → S3, Go → scratch files | Bun owns S3 requests for working Sources, staging, PDF views and retained originals. It fetches job inputs into machine-local scratch for the Go processor. [S3 owner](../backend/src/s3Client.ts), [installation Source files](../backend/src/installationSourceFiles.ts) |
| Build and test processes | The build script invokes `go build` for both binaries when packaged binaries are unavailable. E2E tests launch a Bun harness that starts the app and provides a loopback test gateway. [Go build script](../scripts/buildGo.ts), [harness client](../e2e/support/runtimeHarnessClient.ts), [harness](../e2e/support/runtimeHarness.ts) |
