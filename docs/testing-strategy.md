# Testing strategy

Tests must fail when behavior required by a user or operator breaks. They must still pass after refactoring that preserves that behavior. This guide describes test selection and commands.

## Which kind of test to write

Select the broadest level that clearly verifies the behavior:

1. **Browser journeys** (`e2e/`) verify workflows in the app. They run the built frontend, Bun server, Better Auth, PostgreSQL, S3-compatible storage and temporary files together. Only the model gateway uses a fake.
2. **HTTP integration tests** (`backend/src/*.bun.test.ts`) verify API behavior, permissions, and errors. They also cover cases that are difficult to reach in a browser.
3. **Focused tests** verify complex state changes, parsing, security rules, concurrency, and recovery. Use them when a smaller test makes the rule clearer. Frontend component and hook tests use `*.test.js(x)` files beside the code.

Use real databases, files, routes, and sign-in where possible. Replace external dependencies only when they cannot run reliably in a test. Examples include the model gateway, clock, and operating-system memory-pressure signals.

## Tests to avoid

- Tests of source text, `package.json` script text, or exact CSS when visible behavior can be verified instead.
- Assertions about internal call order or mock-call counts when visible behavior can be verified instead.
- Tests that only confirm the absence of an exception.
- Tests that only verify the mock's configured behavior.
- Component tests that repeat a browser journey or a clearer higher-level test.

Negative checks remain useful for security and validation rules. For example, invalid input must never reach the model gateway.

## Commands

| Command (from the root) | What it runs |
| --- | --- |
| `bun run test:tooling` | Tests of the development scripts, such as the CSS token policy, production dependency boundaries, test suite classification and Source storage setup. |
| `bun run test` | Tooling, backend and frontend test suites. |
| `bun run test:services` | Managed PostgreSQL and RustFS, multi-machine coordination and installation export, restore and moves. |
| `bun run test:installer` | Installation, upgrade and recovery of a packaged release. |
| `bun run --cwd frontend test:coverage` | Frontend tests, failing if coverage drops below `frontend/coverage-baseline.json`. |
| `bun run test:e2e` | Builds the frontend and runs the browser journeys (see [e2e/README.md](../e2e/README.md)). |
| `bun run ci:quality` | Tooling tests, typecheck, lint, build and both runtime coverage suites with evidence. |
| `bun run ci` | `ci:quality` plus the browser journeys. In GitHub Actions the journeys run separately, on Ubuntu only. |

Before running backend tests, start development PostgreSQL and RustFS with `bun run services` and build the Go binaries with `bun run build:go`. Use `BACKEND_TEST_SERVICES_CONFIG_FILE` to select an existing services configuration. A linked worktree can reuse the main checkout’s default configuration. Missing services fail the integration tests.

Run these backend commands from the root after starting services and building Go:

| Command | Purpose |
| --- | --- |
| `bun run --cwd backend test:agent [file] [-t name]` | Show failures and summary |
| `bun run --cwd backend test:target <filter>` | Stop on the first matching failure |
| `bun run --cwd backend test:bun:changed` | Select changes since `HEAD` or `BUN_CHANGED_BASE`, excluding smoke |
| `bun run --cwd backend test:bun:flake` | Repeat in randomized order, excluding smoke and services suites |
| `bun run --cwd backend test:evidence` | Run the complete suite and write CI evidence |
| `bun run check:agent` | Build Go, then run typecheck, lint and backend and frontend tests concurrently |

For individual journey specs and output paths, see [Browser tests](../e2e/README.md).

The backend evidence run includes services and real-process smoke. It writes JUnit, timing and coverage reports under `.scratch/ci/backend/` by default.

The backend runners cap Bun at two test workers (`--parallel=2`). The weekly `Backend worker benchmark` job compares two and four workers on GitHub's 4-vCPU Linux runner and the self-hosted Mac. To measure a change before moving the cap, start the CI workflow manually (Actions, CI, Run workflow), which runs the benchmark and the randomized repetition lane, then compare the `backend-test-parallel-*` artifacts. Timings from a developer machine with more cores do not predict the CI runners.

`bun run test:installer` packages a fresh release once, then runs the installer test files in parallel. Each file installs into its own temporary directories, and `bun run test:installer` passes every file the same release. Tests that build on the main installation's state stay in order in `scripts/installer.bun.test.ts`; put independent installer tests in another `scripts/installer*.bun.test.ts` file. Set `INSTALLER_TEST_RELEASE_DIR` to matching existing release assets to skip packaging. That directory needs the application archive, its checksum, `install.sh`, and this host's PostgreSQL and RustFS archives, which `bun scripts/managedServiceAssets.ts --previous-postgres-major --output DIR` adds. The suite checks the archive checksum and checkout revision.

## Continuous integration

The [CI workflow](../.github/workflows/ci.yml) runs quality checks on Linux x64, Linux arm64 and macOS arm64, plus browser journeys, Go race checks and release packaging, concurrently. The Linux x64 quality job runs the backend evidence run and enforces `backend/coverage-baseline.json`. The Linux arm64 and macOS jobs run the same backend tests with `bun run --cwd backend test`, without coverage. All three run frontend coverage. Vite, Vitest and Playwright run on the Node version in [.node-version](../.node-version).

Installer checks run on Linux x64, Linux arm64 and macOS arm64 as soon as packaging finishes, independently of the quality checks. They download only the application archive, its checksum and `install.sh`, and require the checksum that packaging recorded. They then add their own platform's PostgreSQL and RustFS archives with `bun scripts/managedServiceAssets.ts`, which takes each archive from `.local/service-downloads` or downloads it, and rejects it unless its SHA-256 matches the pin in [scripts/managedServiceAssets.ts](../scripts/managedServiceAssets.ts). Packaging verifies the same pins, so these are the bytes a release publishes.

Jobs that start PostgreSQL and RustFS restore `.local/service-downloads` from the GitHub Actions cache. The installer jobs save it, and [warm-caches.yml](../.github/workflows/warm-caches.yml) saves it on `main` so pull requests start warm. The self-hosted Mac keeps the directory in its runner tool cache instead, and its Go caches stay on disk.

Jobs on the self-hosted Mac first point `HOME` at a directory owned by their runner, with [runner-home](../.github/actions/runner-home/action.yml). `setup-bun` always installs Bun into `~/.bun/bin`, and Go, Bun and Playwright keep their caches under `HOME`. Without it a job would replace the Mac owner's Bun with the branch's pinned version, and two runners on the Mac would replace each other's Bun mid-job. Go and Node install into each runner's own tool cache. The Mac can run more than one runner because each job's PostgreSQL socket, RustFS port and state live under that job's directories.

A pull request that changes only Markdown files or files under `docs/` and `mkdocs/` runs the secret scan and `bun run lint` (which includes `lint:docs`) instead of the full matrix. Any other file, including workflows, scripts, package files and lockfiles, runs everything. Releases, the weekly schedule and manual runs always run everything. The `CI result` job passes only when every job the change needs has passed, and fails for fork pull requests, which CI skips. Require that one check in branch protection.

## Which suite runs a test file

Suites find their test files by directory and name, so a new test file needs no list entry. [scripts/testSuites.ts](../scripts/testSuites.ts) assigns every JS and TypeScript test file to exactly one suite:

| Test files | Suite | Run by |
| --- | --- | --- |
| `scripts/install*.bun.test.ts` | installer | `bun run test:installer` |
| Other `scripts/*.bun.test.ts` | tooling | `bun run test:tooling` |
| `*.test.*`, `*.spec.*`, `*_test.*` and `*_spec.*` under `backend/` | backend | `bun run --cwd backend test` and `test:evidence` |
| `*.test.*` and `*.spec.*` under `frontend/` | frontend | `bun run --cwd frontend test` and `test:coverage` |
| `e2e/**/*.spec.ts` | browser | Playwright in `bun run test:e2e` |
| `e2e/**/*.bun.test.ts` | e2e support | `bun run test:e2e` |

The backend suite already includes the files `bun run test:services` reruns and the real-process smoke test. They are listed by name in the same script. `bun run lint` fails when a test file matches no suite, such as one under `shared/` or in a subdirectory of `scripts/`. It also fails when a file matches two suites and would run twice, or when a named backend file no longer exists.

## Async assertions

Await every assertion that returns a promise: `.resolves`, `.rejects`, `expect.poll`, Playwright's web-first matchers and, under Bun 1.5, `expect(fn).toThrow()` when `fn` returns a promise. A dropped one times out or passes without checking anything. Bun's types still declare `toThrow()` as synchronous, so typecheck and lint rules cannot see the missing `await`. `bun run lint:async-assertions` ([scripts/checkAsyncAssertions.ts](../scripts/checkAsyncAssertions.ts)) asks the TypeScript checker for the matcher's and the subject's return types in the backend, scripts and e2e projects, and reports an assertion statement that is neither awaited nor returned. `bun run lint` includes it. Frontend Vitest files are JavaScript and are not covered.

## Coverage floors

`frontend/coverage-baseline.json` and `backend/coverage-baseline.json` define fixed minimum coverage. These limits do not update automatically.

When coverage improves, increase the limits manually. Decrease them only through a reviewed decision, such as removal of tests for deleted code. Browser journeys do not contribute to these measurements. Actual behavior coverage can therefore exceed the reported minimum.
