# AGENTS

## Repo shape

- The repository is a Bun workspace. `backend` contains the local API and runtime. `frontend` contains the Vite and React SPA.
- `backend/src/server.ts` starts the Bun server. `frontend/src/main.jsx` starts the SPA.
- For normal local use, the Bun server serves `frontend/dist`. It uses SPA fallback for frontend routes.

## Commands that matter

- Install dependencies once from the repository root: `bun install`.
- Start the development data services with `bun run services`, then initialize local state with `bun run migrate`. Repeated runs are safe.
- Run the complete app from the root: `bun run build && bun run start`.
- Run the Bun server with reload: `bun run dev`.
- Run the Vite UI separately: `bun run dev:frontend`.
- Run the root checks: `bun run typecheck`, `bun run lint`, `bun run test`, and `bun run build`.

## Local dev wiring and prerequisites

- The frontend development server forwards `/api/auth` and `/v1` to `http://127.0.0.1:8787`. See `frontend/vite.config.js`. Keep the Bun server running for most frontend work.
- Local runtime state uses `.local/` by default. To use another location, set `DOCUMENT_EXTRACTION_STATE_DIR`.
- `bun run migrate` applies versioned PostgreSQL migrations for Better Auth, control data and the shared Workspace product schema. Repeated initialization is safe.

## Auth, API, and routing quirks

- Better Auth routes use `/api/auth/*`. App API routes use `/v1/*`.
- The Bun server serves built assets for `GET` and `HEAD` requests outside `/v1`. It uses SPA fallback when necessary.
- Workspace-scoped API routes require a Better Auth session with `x-workspace-id`, or `Authorization: Bearer <workspace-api-key>`.

## Safety / gotchas

- Treat `.env` files and `LITELLM_KEY` as sensitive local secrets. Never commit them.
- Local state includes managed service data and Source files. PostgreSQL holds control data, Workspace product data, captured transactional mail and privacy-filtered analytics. Never commit `.local/`.
- First, run focused checks for the change. Before finishing broad runtime work, run the root Bun commands.

## Agent skills

### Code quality

Follow the enforced anti-slop policy in `docs/agents/anti-slop.md`. `bun run lint` checks both existing ESLint rules and the vendored anti-slop rules.

`bun run lint` also enforces architecture rules. Production modules must not form import cycles, cross runtime layers or export values that no other module imports. See `docs/dependency-graph.md` and ADR 0002. Environment reads, product API errors, spreadsheet generation, PostgreSQL connections, and browser network access each have one owner. See `docs/adr/0003-lint-enforced-ownership.md`.

### UI guidelines

Frontend changes follow `docs/agents/ui-guidelines.md`, which covers the feedback policy, shared components, tokens, copy rules and terminology. Lint enforces some of it: no native dialogs, no `sonner` imports outside `lib/notify.js`, no raw `error.message` in JSX, and no colour or z-index literals outside `:root`.

### Issue tracker

By default, create issues and PRDs as GitHub issues in `AlexWhitehouse/local-document-extraction` with `gh issue create`. Use local Markdown under `.scratch/` only when the user asks for local or private planning. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default canonical triage labels and `completed`. See `docs/agents/triage-labels.md`.

### Domain docs

`CONTEXT-MAP.md` links to each context's `CONTEXT.md`. ADRs use root or context-specific `docs/adr/` directories. See `docs/agents/domain.md`.
