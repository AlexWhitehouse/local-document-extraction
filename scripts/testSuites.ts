import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Glob } from "bun";

/**
 * Every JS and TypeScript test file belongs to exactly one suite, chosen by its directory and name.
 * A suite's pattern mirrors the files its runner selects, so a test file no suite selects never
 * runs, and one that two suites select runs twice. `--check` reports both.
 *
 * This script runs the installer, tooling and e2e support suites, so a new file that follows their
 * naming joins them without an edit here. The backend, frontend and browser runners discover their
 * own files; their patterns repeat that discovery.
 */
export const testSuites = [
  // bun run test:installer: installation, upgrade, transfer and recovery of an installed release.
  { name: "installer", pattern: /^scripts\/install[^/]*\.bun\.test\.ts$/ },
  // bun run test:tooling: every other development script.
  { name: "tooling", pattern: /^scripts\/(?!install)[^/]+\.bun\.test\.ts$/ },
  // bun run --cwd backend test: Bun's own discovery under backend/, including benchmarks/.
  { name: "backend", pattern: /^backend\/.+[._](test|spec)\.[cm]?[jt]sx?$/ },
  // bun run --cwd frontend test: Vitest's default include under frontend/.
  { name: "frontend", pattern: /^frontend\/.+\.(test|spec)\.[cm]?[jt]sx?$/ },
  // bun run test:e2e: Playwright's testMatch in playwright.config.ts.
  { name: "browser", pattern: /^e2e\/.+\.spec\.ts$/ },
  // bun run test:e2e: Bun tests of the browser journey support code.
  { name: "e2e-support", pattern: /^e2e\/.+\.bun\.test\.ts$/ },
];

type TestSuite = { name: string; pattern: RegExp };

/** Suites this script runs itself. */
const rootSuites = new Set(["installer", "tooling", "e2e-support"]);

/**
 * Backend files selected by name. `bun run test:services` reruns the services files on their own;
 * the backend suite already runs them, so that second run is intended. The backend runner skips
 * them in repeated runs and can run or skip the smoke test.
 */
export const backendServicesTests = [
  "backend/src/managedServicesIntegration.bun.test.ts",
  "backend/src/multiMachineIntegration.bun.test.ts",
  "backend/src/installationTransfer.bun.test.ts",
];

export const backendSmokeTest = "backend/src/localRuntimeSmoke.bun.test.ts";

/** Names any of the runners above could treat as a test, so a misplaced one is still found. */
const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;

const IGNORED_DIRECTORY = /(^|\/)(node_modules|dist|build|coverage|\.local|\.scratch|\.git)\//;

const root = resolve(import.meta.dir, "..");

export function discoverTestFiles(directory: string): string[] {
  // A release archive has no Git metadata, so it lists the files on disk instead.
  const listed = existsSync(resolve(directory, ".git"))
    ? execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: directory, encoding: "utf8" }).split("\0")
    : [...new Glob("**/*").scanSync({ cwd: directory })];

  return listed.filter((path) => TEST_FILE.test(path) && !IGNORED_DIRECTORY.test(path) && existsSync(resolve(directory, path))).sort();
}

export function suiteFiles(paths: string[], suite: string, suites: TestSuite[] = testSuites): string[] {
  const pattern = suites.find((candidate) => candidate.name === suite)?.pattern;

  if (!pattern) throw new Error(`Unknown test suite: ${suite}`);

  return paths.filter((path) => pattern.test(path));
}

/**
 * Packages a development release with this host's managed service archives into `output`, the way
 * the installer tests expect when INSTALLER_TEST_RELEASE_DIR is not set.
 */
export function packageInstallerRelease(output: string) {
  const result = spawnSync(process.execPath, [
    "--no-env-file", join(root, "scripts/packageRelease.ts"), "--service-platform-current", "--output", output,
  ], {
    cwd: root,
    env: { HOME: process.env.HOME!, PATH: process.env.PATH || "/usr/bin:/bin", TMPDIR: tmpdir(), PORT: "0" },
    encoding: "utf8",
  });

  return { code: result.status ?? 1, output: result.stdout + result.stderr };
}

export function testSuiteProblems(paths: string[], suites: TestSuite[] = testSuites): string[] {
  const problems: string[] = [];

  for (const path of paths) {
    const owners = suites.flatMap((suite) => (suite.pattern.test(path) ? [suite.name] : []));

    if (!owners.length) problems.push(`Unclassified test file: ${path} (no suite runs it; see scripts/testSuites.ts)`);

    if (owners.length > 1) problems.push(`Test file runs in more than one suite: ${path} (${owners.join(", ")})`);
  }

  const known = new Set(paths);

  for (const path of [...backendServicesTests, backendSmokeTest]) {
    if (!known.has(path)) problems.push(`Focused backend test does not exist: ${path}`);
  }

  return problems;
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const paths = discoverTestFiles(root);

  if (command === "--check") {
    const problems = testSuiteProblems(paths);

    for (const problem of problems) console.error(problem);

    if (problems.length) process.exit(1);
    const counts = testSuites.map((suite) => `${suite.name} ${suiteFiles(paths, suite.name).length}`);

    console.log(`Every test file runs in exactly one suite: ${counts.join(", ")}.`);
  } else {
    if (command !== "services" && !rootSuites.has(command ?? "")) {
      throw new Error("Choose a test suite to run: installer, tooling, e2e-support or services.");
    }

    const files = command === "services" ? backendServicesTests : suiteFiles(paths, command ?? "");

    if (!files.length) throw new Error(`Test suite ${command} has no test files.`);

    const environment = { ...process.env };
    let packaged: string | undefined;

    // The installer files each install into their own directories and run in parallel. They share
    // one packaged release, so package it once here unless the caller supplies one.
    if (command === "installer" && !environment.INSTALLER_TEST_RELEASE_DIR) {
      packaged = mkdtempSync(join(tmpdir(), "installer-test-release-"));
      console.log("Packaging the release under test for this host");
      const result = packageInstallerRelease(packaged);

      if (result.code !== 0) {
        rmSync(packaged, { recursive: true, force: true });
        throw new Error(`Release packaging failed:\n${result.output.slice(-6000)}`);
      }

      environment.INSTALLER_TEST_RELEASE_DIR = packaged;
    }

    try {
      const parallel = command === "installer" ? ["--parallel"] : [];

      // Explicit ./ paths select exactly these files; bare arguments are substring filters in bun test.
      const child = Bun.spawn([process.execPath, "test", ...parallel, ...args, ...files.map((file) => `./${file}`)], {
        cwd: root,
        env: environment,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });

      process.exitCode = await child.exited;
    } finally {
      if (packaged) rmSync(packaged, { recursive: true, force: true });
    }
  }
}
