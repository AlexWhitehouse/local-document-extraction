# Backend

Use the [source setup and run commands](../CONTRIBUTING.md) for development. The [backend context](CONTEXT.md) defines durable product rules. The [Workspace API specification](../mkdocs/docs/api/overview.md) documents integration endpoints.

| Change | Start here |
| --- | --- |
| HTTP, static files and process lifecycle | [src/server.ts](src/server.ts) starts Bun. [src/localApplication.ts](src/localApplication.ts) dispatches `/v1`, `/api/auth`, exact `/mcp` and OAuth discovery. The static handler serves the built SPA for page and asset `GET` and `HEAD` requests. |
| Sign-in and Workspace access | [src/localAuth.ts](src/localAuth.ts), [src/localWorkspaceControl.ts](src/localWorkspaceControl.ts) and [src/localActor.ts](src/localActor.ts) |
| Settings and migration ordering | [src/localConfiguration.ts](src/localConfiguration.ts) validates configuration. [src/localPostgresMigrations.ts](src/localPostgresMigrations.ts) lists migrations. Installation runtime migrations are defined in [src/postgresRuntimeMigration.ts](src/postgresRuntimeMigration.ts). |
| Accepted uploads and queue leases | [src/localMultipartSubmission.ts](src/localMultipartSubmission.ts), [src/localExtractionRunner.ts](src/localExtractionRunner.ts) and [src/postgresProcessingLeases.ts](src/postgresProcessingLeases.ts) |
| Background model calls and commits | [src/goProcessingSession.ts](src/goProcessingSession.ts) adapts durable stages for the [Go processor](../backend-go/README.md). Synchronous model operations such as Template assistance use [src/consumer](src/consumer/). |
| PDF inspection, previews and framing | [src/lib/sourceFilePageCount.ts](src/lib/sourceFilePageCount.ts), [src/lib/pdfPageOperations.ts](src/lib/pdfPageOperations.ts) and [src/lib/pdfProcessPool.ts](src/lib/pdfProcessPool.ts) |
| Live updates | [src/localLiveUpdateUpgrade.ts](src/localLiveUpdateUpgrade.ts) authorizes browser subscriptions. [src/localLiveUpdateHub.ts](src/localLiveUpdateHub.ts) delivers invalidations. API clients use polling. |
| Installation database and objects | [src/postgresConnection.ts](src/postgresConnection.ts) owns PostgreSQL connections. [src/installationSourceFiles.ts](src/installationSourceFiles.ts) owns Source file lifecycle orchestration. |

See the [configuration reference](../docs/configuration.md) for operational limits, email and retention. See [testing strategy](../docs/testing-strategy.md) and [performance checks](../docs/performance.md) for verification.
