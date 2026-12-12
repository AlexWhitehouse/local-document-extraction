# Context map

| Area | Start here |
| --- | --- |
| Bun API, auth, persistence and job scheduling | [Backend entry points](backend/README.md) and [durable product rules](backend/CONTEXT.md) |
| Vite and React SPA, navigation and browser state | [Frontend entry points](frontend/README.md) and [browser behavior](frontend/CONTEXT.md) |
| Go stage execution and PDFium worker | [Processor entry points](backend-go/README.md) |
| Shared HTTP, process and PDF worker contracts | [Cross-runtime contracts](docs/adr/0004-cross-runtime-contracts.md) |
| Developer setup and verification | [Contributing](CONTRIBUTING.md) and [test selection](docs/testing-strategy.md) |

The browser calls the Bun server. Bun owns authorization, durable state and work leases. Go executes processing attempts through Bun's private adapter. PostgreSQL holds installation and Workspace state. The installation object bucket holds working Sources, and retained originals may use a Workspace bucket. See [persistence and isolation](docs/adr/0005-shared-postgresql-and-object-storage.md).

System decisions live in [docs/adr](docs/adr/). Backend decisions live in [backend/docs/adr](backend/docs/adr/). The series number independently. Use ROOT-0005 or BACKEND-0005 when distinguishing records across directories. Supersession notes in the records identify where PostgreSQL, PDFium or later decisions replaced part of an earlier design.
