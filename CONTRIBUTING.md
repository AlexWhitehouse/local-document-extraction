# Contributing

## Set up

Install the Bun version pinned in [package.json](package.json), the Go version in [backend-go/go.mod](backend-go/go.mod) and the Node version in [.node-version](.node-version) (Vite, Vitest and Playwright run on Node), then run from the repo root:

```bash
bun install --frozen-lockfile
cp -n .env.example .env  # keep your existing .env if you already have one
bun run services         # starts local PostgreSQL + RustFS and creates local secrets
bun run migrate          # applies PostgreSQL migrations
```

For service status, connection settings, and custom state folders, see [Running from source](docs/setup.md#running-from-source).

## Run the app for development

| What you want | Command | URL |
| --- | --- | --- |
| Full production build | `bun run build && bun run start` | http://127.0.0.1:8787 |
| Backend dev (auto-restart) | `bun run dev` | http://127.0.0.1:8787 |
| Frontend dev (HMR) | `bun run dev` in one terminal, `bun run dev:frontend` in another | http://127.0.0.1:5173 |

`bun run start` runs the server with `--disallow-code-generation-from-strings=strict`, like a release, so `eval`, `new Function` and the inspector are refused ([BACKEND-0037](backend/docs/adr/0037-refuse-code-generation-from-strings.md)). `bun run dev` leaves the flag off so debuggers can attach.

Vite proxies `/api/auth`, `/v1` (including WebSockets), exact `/mcp`, and `/.well-known` to Bun (`DEV_API_ORIGIN`, or `127.0.0.1:<PORT>` / `8787` by default; see [frontend/vite.config.js](frontend/vite.config.js)). After editing Go code, restart `bun run dev` to rebuild the processor.

New to the codebase? Start with the [context map](CONTEXT-MAP.md).

## Check your work

Run focused tests while iterating:

```bash
bun test backend/src/localJobSearch.bun.test.ts
bun run --cwd frontend test src/features/evaluations
```

Before opening a pull request, run the full root checks:

```bash
bun run typecheck
bun run lint
bun run test
bun run build
```

`bun run lint` uses Bun's built-in linter, once with `eslint.config.mjs` and once with `oxlint.config.ts` ([ADR 0003](docs/adr/0003-lint-enforced-ownership.md)). To run one config by hand, use `bun lint --no-script --config eslint.config.mjs` or `bun lint --no-script --config oxlint.config.ts --deny-warnings`. Without `--no-script`, `bun lint` runs the root `lint` script instead. Editor ESLint and oxlint integrations read the same configs.

If you changed a browser workflow, run the Playwright suite too ([e2e/README.md](e2e/README.md)):

```bash
bun run test:e2e
```

If you changed the installer or release packaging, run `bun run test:installer` (ideally on both macOS and Linux). See [Testing strategy](docs/testing-strategy.md) for all test suites and options.

## Opening a pull request

- Keep each PR focused on one change — skip unrelated refactors.
- Explain *what* changed and *why*, list the checks you ran (local vs. CI), and note whether model tests used a real provider or the fake gateway.
- If you add or change a setting, update `.env.example` and [docs/configuration.md](docs/configuration.md) together (and verify `/v1/config` for frontend-visible settings).
- Update user docs when behavior changes, and update the relevant `CONTEXT.md` or ADR when domain rules or API contracts change.
- Use repo-relative links in docs — never local machine paths.

## Keep secrets and private data out of Git

Never commit `.env`, credentials, `.local/` files, captured email links, or real documents — use synthetic test files only.

Git ignores `.scratch/` (local notes, scratch PRDs, generated reports); keep its contents out of commits.

To report a security issue, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

MIT — see [LICENSE](LICENSE). Contributions are licensed under the same terms; keep existing copyright and third-party license notices intact.
