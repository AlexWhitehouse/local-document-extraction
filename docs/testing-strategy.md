# Testing strategy

Tests must fail when behavior required by a user or operator breaks. They must still pass after refactoring that preserves that behavior. This guide describes test selection and commands.

## Which kind of test to write

Select the broadest level that clearly verifies the behavior:

1. **Browser journeys** (`e2e/`) verify workflows in the app. They run the built frontend, Bun server, Better Auth, PostgreSQL, S3-compatible storage and temporary files together. Only the model gateway uses a fake.
2. **HTTP integration tests** (`backend/src/*.bun.test.ts`) verify API behavior, permissions, and errors. They also cover cases that are difficult to reach in a browser.
3. **Focused tests** verify complex state changes, parsing, security rules, concurrency, and recovery. Use them when a smaller test makes the rule clearer. Frontend component and hook tests use `*.test.js(x)` files beside the code.

Use real databases, files, routes, and sign-in where possible. Replace external dependencies only when they cannot run reliably in a test. Examples include the model gateway, clock, and operating-system memory-pressure signals.

## What the browser journeys cover

| Journey | Spec | Backed up by |
| --- | --- | --- |
| Sign up, verify, edit profile, set up / replace / clear the Workspace model, sign out, reset password, sign in | `accountRecoveryJourney.spec.ts` | Auth and model-settings HTTP tests |
| Create a Workspace, rename it, rotate its API key, invite people, change roles, leave, delete | `workspaceCollaborationJourney.spec.ts` | Workspace permission and storage tests |
| Edit a template, upload, extract, see live updates, export, delete documents and templates | `extractionJourney.spec.ts` | Job queue, storage, and recovery tests |
| Generate a template from a sample, review it, save it | `templateGenerationJourney.spec.ts` | Template generation HTTP tests |
| Request a focused Template edit, review its output key, apply once, then save explicitly | `templateAssistantJourney.spec.ts` | Assistant HTTP, shared contract, diagnostics, and request lifetime tests |
| Create, assign, rename, detach, and delete shared Template tags while preserving field versions | `templateTagsJourney.spec.ts` | Tag HTTP, persistence, multipart validation, and draft lifetime tests |
| Set up, run, and score a model Evaluation | `evaluationJourney.spec.ts` | Evaluation execution and scoring unit tests |
| Save a verified document to the Evaluation library, reuse it in a Batch Evaluation and update its saved answers | `evaluationLibraryJourney.spec.ts` | Library persistence, recovery and batch runner tests; saved answer sets, result cache and controller unit tests |
| Verify date formats and table cell statuses, then save and reuse expected answers | `evaluationExpectedAnswers.spec.ts` | Reference editor, scoring, saved answer set and backend reference validation tests |
| Follow the optional onboarding tour | `onboardingTour.spec.ts` | Onboarding component tests |
| Search users, change roles, ban, and impersonate as an Application admin | `applicationAdminJourney.spec.ts` | Admin permission tests |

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
| `bun run ci:quality` | Tooling tests, typecheck, lint, build and both runtime coverage suites with evidence on Ubuntu and macOS. |
| `bun run ci` | `ci:quality` plus the browser journeys. In GitHub Actions the journeys run separately, on Ubuntu only. |

Before running backend tests, start development PostgreSQL and RustFS with `bun run services` and build the Go binaries with `bun run build:go`. Use `BACKEND_TEST_SERVICES_CONFIG_FILE` to select an existing services configuration. A linked worktree can reuse the main checkout’s default configuration. Missing services fail the integration tests.

The [backend README](../backend/README.md#tests) lists backend commands for quiet output, changed-file tests, and repeated tests that detect intermittent failures.

CI runs quality checks, browser journeys, Go race checks, and release packaging concurrently. Installer checks run on Linux x64, Linux arm64, and macOS arm64 using the same packaged archive. They run independently of quality checks after packaging finishes.

The backend coverage run includes the complete suite, including the three services suites and the real-process smoke test. Its JUnit report must contain zero skipped tests. Frontend coverage also executes the complete frontend suite. Neither needs an additional ordinary test run in CI. GitHub Actions runs tooling tests, typecheck, lint, build, and both coverage suites as separate steps: once dependencies are installed, each runs even if an earlier check failed, unless the job is cancelled. Every failed check still fails the job. Artifact uploads run after successful or failed evidence generation and skip suites that never started. The local `ci:quality` command stops at the first failure.

Worker-count benchmarks and randomized backend repetition run on the weekly schedule or when the CI workflow is dispatched manually. They do not run for PRs or when the Release workflow calls CI, including manual releases.

`bun run test:installer` normally packages a fresh release. To test existing release assets instead, set `INSTALLER_TEST_RELEASE_DIR` to the directory containing `install.sh`, `document-extraction.tar.gz`, and its `.sha256` file. The suite verifies the archive's revision and checksum before exercising installation and upgrades. The directory must contain assets from the current checkout.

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

## Coverage floors

`frontend/coverage-baseline.json` and `backend/coverage-baseline.json` define fixed minimum coverage. These limits do not update automatically.

When coverage improves, increase the limits manually. Decrease them only through a reviewed decision, such as removal of tests for deleted code. Browser journeys do not contribute to these measurements. Actual behavior coverage can therefore exceed the reported minimum.
