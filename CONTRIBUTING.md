# Contributing

## Set up

Use the Bun version in [package.json](package.json) and Go version in [backend-go/go.mod](backend-go/go.mod). Run these commands from the repository root:

```bash
bun install --frozen-lockfile
cp -n .env.example .env  # preserve an existing local configuration
bun run services         # starts PostgreSQL and RustFS and creates local secrets
bun run migrate          # applies PostgreSQL migrations
```

For service status, connection settings and custom state directories, see [Running from source](docs/setup.md#running-from-source).

## Run the app for development

| Goal | Command | Open |
| --- | --- | --- |
| Run the complete app | `bun run build && bun run start` | http://127.0.0.1:8787 |
| Develop the backend with automatic restart | `bun run dev` | http://127.0.0.1:8787 |
| Develop the frontend with hot reload | `bun run dev` and, in a second terminal, `bun run dev:frontend` | http://127.0.0.1:5173 |

Vite forwards `/api/auth`, `/v1` (including WebSocket upgrades), exact `/mcp` and `/.well-known` to Bun. It uses `DEV_API_ORIGIN` when set and otherwise uses loopback with `PORT` or 8787. Restart `bun run dev` after editing Go to rebuild the processor. [Vite proxy](frontend/vite.config.js)

See the [context map](CONTEXT-MAP.md) for runtime entry points and domain rules.

## Check your work

During development, run focused tests. For example:

```bash
bun test backend/src/localJobSearch.bun.test.ts
bun run --cwd frontend test src/features/evaluations
```

Before opening a pull request, run these checks from the repository root:

```bash
bun run typecheck
bun run lint
bun run test
bun run build
```

If a browser workflow changed, also run the Playwright tests. See [e2e/README.md](e2e/README.md).

```bash
bun run test:e2e
```

If installation or release packaging changed, run `bun run test:installer`. If possible, run it on both macOS and Linux.

[Testing strategy](docs/testing-strategy.md) describes test selection and additional commands.

## Open a pull request

- Keep each pull request focused on one change. Exclude unrelated refactoring.
- Describe the change and its purpose. List the checks and where they ran: locally or in CI. State whether model tests used a real provider or the test fake.
- If a setting changes, update `.env.example` and [docs/configuration.md](docs/configuration.md) together. Verify frontend behavior with the public settings from `/v1/config`.
- If user behavior changes, update the documentation. If a domain rule or API contract changes, update the applicable `CONTEXT.md` or ADR.
- Use repository-relative documentation links. Do not use paths from your machine.

## Keep secrets and data out of Git

Never commit `.env`, credentials, `.local/` content, captured email, or real documents. Use synthetic test files.

`.scratch/` contains local notes, issues, prototypes, and generated test reports. Git ignores this directory. Keep these files out of commits. CI shares reports as workflow artifacts.

To report a security vulnerability, use [SECURITY.md](SECURITY.md). Do not open a public issue with vulnerability details.

## License

The project uses the [MIT License](LICENSE). Contributions use the same license terms. Keep existing copyright and license notices, including notices in third-party code.
