# Refuse code generation from strings in the server

Status: implemented. Builds on [ADR-0007](0007-pin-bun-1-4-runtime.md), which pins Bun 1.5.

Bun 1.5 enforces `--disallow-code-generation-from-strings`; Bun 1.4 accepted the flag and ignored it. With no value it refuses `eval()` and the `Function` constructors, as in Node.js. With `=strict` Bun runs only static code: its built-in modules, the module files its loader reads from disk (`node_modules` included) and the entry point. It also refuses `node:vm` source text, `data:` and `blob:` code imports, plugins that return `contents`, `module._compile()`, workers started from a string, and the inspector.

## Decision

The server runs with `--disallow-code-generation-from-strings=strict`. `serverRuntimeFlags` in `serverRuntimeFlags.ts` holds the flag for the TypeScript launchers. Every launch of `server.ts` outside development passes it:

| Launch | Where |
| --- | --- |
| Container entry point, the systemd unit and a foreground release run | `run` in `scripts/document-extraction` |
| Managed installation start and `document-extraction run` | `launchApplication` and `run` in `scripts/manageInstallation.ts` |
| Restart after a machine relocation | `restartRelocatedMachine` in `installationRelocation.ts` |
| Source checkout production run | `bun run start` at the root and in `backend/` |
| Smoke, signal and browser journey tests | `startLocalRuntimeSmokeProcess` in `testSupport/localRuntimeProcess.ts` |

The export workbook `Worker` inherits the level of the server process.

`/v1/health` reports the level as `diagnostics.runtime.codeGenerationFromStrings`: `strict`, `disallowed` or `allowed`. The smoke test requires `strict`.

## Evidence

- The backend suite, with the flag in `BUN_OPTIONS` for every Bun process, passed 1,151 of 1,155 tests. The four failures were PostgreSQL `out of shared memory` and lost connections on the shared test services. Their three files then passed twice with and twice without the flag.
- `bun run test:e2e` passed all 26 journeys with the flag in `BUN_OPTIONS`, so the built app, the harness and the server all ran under `=strict`.
- No application module uses `eval`, `Function`, `node:vm`, `node:inspector` or `Bun.plugin`. Zod 4 probes `new Function` inside `try` and falls back to its interpreter. The MCP server bundles an Ajv provider that compiles with `new Function`, but it only runs for `fromJsonSchema`, and the MCP tools register Zod schemas. ExcelJS's Node entry point generates no code; only its browser bundles do. Better Auth loads and runs under `=strict`.

## Consequences

- A dependency that starts generating code from strings fails in the smoke test and browser journeys, not first in production. A failure is a synchronous `EvalError` at the call.
- `--inspect`, `--inspect-wait`, `--inspect-brk` and `BUN_INSPECT` stop the server at startup. To debug, run `bun run dev`, which does not pass the flag, or start `server.ts` without it.
- `bun run dev` does not pass the flag, so the inspector and editor debuggers keep working.
- Operator commands keep their current flags: `migrate`, `status`, the management CLI, installer scripts and the scheduled export children the server spawns. They run fixed scripts from the release, accept no network input and are covered by `bun run test:installer`, which this change did not run under the flag.
- Rolling back means removing the flag from the launchers in the table and the smoke expectation. No data changes.
