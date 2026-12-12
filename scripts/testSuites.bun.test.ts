import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { discoverTestFiles, suiteFiles, testSuiteProblems, testSuites } from "./testSuites";

const root = resolve(import.meta.dir, "..");

test("every repository test file runs in exactly one suite, including installation recovery", () => {
  const paths = discoverTestFiles(root);

  expect(testSuiteProblems(paths)).toEqual([]);
  expect(suiteFiles(paths, "installer")).toContain("scripts/installationRecovery.bun.test.ts");
  expect(suiteFiles(paths, "tooling")).toContain("scripts/testSuites.bun.test.ts");
});

test("new test files join the suite their directory and name select", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "test-suites-"));

  const files = [
    "scripts/installationNewStep.bun.test.ts",
    "scripts/newTool.bun.test.ts",
    "backend/src/newRoute.bun.test.ts",
    "frontend/src/features/NewPanel.test.jsx",
    "e2e/newJourney.spec.ts",
    "e2e/support/newHarness.bun.test.ts",
    "shared/orphan.bun.test.ts",
    "scripts/nested/orphan.bun.test.ts",
    "node_modules/package/ignored.test.ts",
  ];

  try {
    for (const file of files) {
      await mkdir(dirname(join(fixture, file)), { recursive: true });
      await writeFile(join(fixture, file), "");
    }

    await writeFile(join(fixture, ".gitignore"), "node_modules/\n");
    expect(spawnSync("git", ["init", "--quiet"], { cwd: fixture }).status).toBe(0);
    const paths = discoverTestFiles(fixture);

    expect(Object.fromEntries(testSuites.map((suite) => [suite.name, suiteFiles(paths, suite.name)]))).toEqual({
      installer: ["scripts/installationNewStep.bun.test.ts"],
      tooling: ["scripts/newTool.bun.test.ts"],
      backend: ["backend/src/newRoute.bun.test.ts"],
      frontend: ["frontend/src/features/NewPanel.test.jsx"],
      browser: ["e2e/newJourney.spec.ts"],
      "e2e-support": ["e2e/support/newHarness.bun.test.ts"],
    });
    expect(testSuiteProblems(paths).filter((problem) => !problem.startsWith("Focused"))).toEqual([
      "Unclassified test file: scripts/nested/orphan.bun.test.ts (no suite runs it; see scripts/testSuites.ts)",
      "Unclassified test file: shared/orphan.bun.test.ts (no suite runs it; see scripts/testSuites.ts)",
    ]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("overlapping suites and missing focused backend tests fail the check", () => {
  const overlapping = [...testSuites, { name: "scripts", pattern: /^scripts\// }];

  expect(testSuiteProblems(["scripts/installer.bun.test.ts"], overlapping)).toEqual([
    "Test file runs in more than one suite: scripts/installer.bun.test.ts (installer, scripts)",
    "Focused backend test does not exist: backend/src/managedServicesIntegration.bun.test.ts",
    "Focused backend test does not exist: backend/src/multiMachineIntegration.bun.test.ts",
    "Focused backend test does not exist: backend/src/installationTransfer.bun.test.ts",
    "Focused backend test does not exist: backend/src/localRuntimeSmoke.bun.test.ts",
  ]);
});
