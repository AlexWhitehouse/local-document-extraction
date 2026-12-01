import { isJsonObject, isNumber, parseJson } from "../../shared/json";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

import {
  assertCoverageBaseline,
  discoverSensitiveValues,
  findMissingProductionModules,
  junitSkippedTests,
  normalizePath,
  parseLcovSummary,
  sanitizeArtifact,
  sanitizedTestEnvironment,
  type CoverageBaseline,
  type LcovSummary,
} from "./backendTestEvidence";
import { backendTestCommand } from "./runBackendTests";

const backendDirectory = resolve(import.meta.dir, "..");

const workspaceDirectory = resolve(backendDirectory, "..");

const artifactDirectory = resolve(
  process.env.BACKEND_TEST_ARTIFACT_DIR ?? resolve(workspaceDirectory, ".scratch/ci/backend"),
);

const coverageDirectory = resolve(artifactDirectory, "coverage");

const junitPath = resolve(artifactDirectory, "backend-junit-merged.xml");

const timingsPath = resolve(artifactDirectory, "backend-test-timings.json");

const outputPath = resolve(artifactDirectory, "backend-test-output.txt");

const summaryPath = resolve(artifactDirectory, "backend-coverage-summary.md");

const lcovPath = resolve(coverageDirectory, "lcov.info");

const deterministicSeed = 9_140_001;

const testTimeoutMinutes = 15;

const testTimeoutMs = testTimeoutMinutes * 60_000;

await mkdir(artifactDirectory, { recursive: true });

await Promise.all([
  rm(coverageDirectory, { recursive: true, force: true }),
  rm(junitPath, { force: true }),
  rm(timingsPath, { force: true }),
  rm(outputPath, { force: true }),
  rm(summaryPath, { force: true }),
]);

await mkdir(coverageDirectory, { recursive: true });

const { stdout, stderr, testExitCode, timedOut, junit, timings } = await runEvidenceTests();

const skippedTests = junit === undefined ? 0 : junitSkippedTests(junit);

const testTimeoutMessage = timedOut ? `Backend tests exceeded the ${testTimeoutMinutes}-minute time limit and were killed.` : undefined;

const sensitiveValues = discoverSensitiveValues();

const testOutput = sanitizeArtifact(`${stdout}\n${stderr}`.trim(), sensitiveValues);

await writeFile(outputPath, `${testOutput}\n`);

await writeFile(
  junitPath,
  junit === undefined
    ? fallbackJunit(testTimeoutMessage ?? `Bun exited ${testExitCode}`, testOutput)
    : sanitizeArtifact(junit, sensitiveValues).replaceAll(/hostname="[^"]*"/g, 'hostname="synthetic-test-host"'),
);

await writeFile(timingsPath, timings ?? JSON.stringify({ error: "Bun did not emit timings" }, null, 2));

if (!(await Bun.file(lcovPath).exists())) await writeFile(lcovPath, "");

let coverageExitCode = 0;

let coverageFailure: string | undefined;

const lcov = await readFile(lcovPath, "utf8");

const productionModules = await discoverProductionModules();

const coverageSummary = parseLcovSummary(lcov, {
  includedModules: productionModules,
  normalizeModule: (module) =>
    module.startsWith("/") ? normalizePath(relative(backendDirectory, module)) : normalizePath(module),
});

const missingModules = findMissingProductionModules(productionModules, coverageSummary.loadedModules);

const baseline = parseJson(await readFile(resolve(backendDirectory, "coverage-baseline.json"), "utf8"));

if (!isJsonObject(baseline) || !isNumber(baseline.lines) || !isNumber(baseline.functions)) {
  throw new Error("Coverage baseline requires numeric lines and functions percentages.");
}

const baselineValues: CoverageBaseline = { lines: baseline.lines, functions: baseline.functions };

try {
  assertCoverageBaseline(coverageSummary, baselineValues);
} catch (error) {
  coverageExitCode = 1;
  coverageFailure = error instanceof Error ? error.message : String(error);
}

const summary = coverageMarkdown({
  baseline: baselineValues,
  coverageFailure,
  coverageSummary,
  missingModules,
  skippedTests,
  testExitCode,
  testTimeoutMessage,
});

await writeFile(summaryPath, sanitizeArtifact(summary, sensitiveValues));

console.log(summary);

console.log(`Artifacts: ${relative(workspaceDirectory, artifactDirectory)}`);

if (testExitCode !== 0 && testOutput) console.log(testOutput);

process.exitCode = testExitCode === 0 && junit !== undefined && skippedTests === 0 && coverageExitCode === 0 ? 0 : 1;

async function runEvidenceTests() {
  const reportDirectory = await mkdtemp(resolve(artifactDirectory, ".backend-reports-"));
  const junit = Bun.file(resolve(reportDirectory, "junit.xml"));
  const timings = Bun.file(resolve(reportDirectory, "timings.json"));

  try {
    const child = Bun.spawn(
      backendTestCommand({
        smoke: "include",
        noEnvFile: true,
        args: [
          "--parallel=2",
          "--randomize",
          `--seed=${deterministicSeed}`,
          "--coverage",
          "--coverage-reporter=text",
          "--coverage-reporter=lcov",
          `--coverage-dir=${coverageDirectory}`,
          "--reporter=junit",
          `--reporter-outfile=${junit.name}`,
          `--timings=${timings.name}`,
          "--update-timings",
        ],
      }),
      {
        cwd: backendDirectory,
        env: sanitizedTestEnvironment({
          DOCUMENT_EXTRACTION_STATE_DIR: resolve(artifactDirectory, "synthetic-state"),
          BACKEND_TEST_SCHEMA_CACHE_DIR: reportDirectory,
        }),
        stderr: "pipe",
        stdout: "pipe",
      },
    );

    let timedOut = false;

    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      child.kill("SIGKILL");
    }, testTimeoutMs);

    const [stdout, stderr, testExitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited.finally(() => clearTimeout(timer)),
    ]);

    return {
      stdout,
      stderr,
      testExitCode,
      timedOut,
      junit: (await junit.exists()) ? await junit.text() : undefined,
      timings: (await timings.exists()) ? await timings.text() : undefined,
    };
  } finally {
    await rm(reportDirectory, { recursive: true, force: true });
  }
}

async function discoverProductionModules() {
  const modules: string[] = [];
  const glob = new Bun.Glob("src/**/*.ts");

  for await (const path of glob.scan({ cwd: backendDirectory, onlyFiles: true })) {
    const normalized = normalizePath(path);

    if (normalized.includes("/testSupport/")) continue;

    if (normalized.endsWith(".test.ts") || normalized.endsWith(".bun.test.ts")) continue;
    modules.push(normalized);
  }

  return modules.sort();
}

function coverageMarkdown(options: {
  baseline: CoverageBaseline;
  coverageFailure?: string;
  coverageSummary: LcovSummary;
  missingModules: string[];
  skippedTests: number;
  testExitCode: number;
  testTimeoutMessage?: string;
}) {
  const { baseline, coverageFailure, coverageSummary, missingModules, skippedTests, testExitCode, testTimeoutMessage } = options;

  return [
    "# Backend coverage evidence",
    "",
    `- Runtime: Bun ${Bun.version} (${Bun.revision})`,
    `- Platform: ${process.platform} ${process.arch}`,
    `- Deterministic test seed: ${deterministicSeed}`,
    `- Test exit code: ${testExitCode}`,
    `- Skipped tests: ${skippedTests}`,
    ...(testTimeoutMessage ? [`- Test timeout: ${testTimeoutMessage}`] : []),
    `- Coverage gate: ${coverageFailure ? `FAIL — ${coverageFailure}` : "PASS"}`,
    "",
    "| Metric | Hit / found | Current | Checked baseline |",
    "| --- | ---: | ---: | ---: |",
    `| Lines | ${coverageSummary.lines.hit} / ${coverageSummary.lines.found} | ${coverageSummary.lines.percentage.toFixed(2)}% | ${baseline.lines.toFixed(2)}% |`,
    `| Functions | ${coverageSummary.functions.hit} / ${coverageSummary.functions.found} | ${coverageSummary.functions.percentage.toFixed(2)}% | ${baseline.functions.toFixed(2)}% |`,
    "",
    `## Production modules absent from LCOV (${missingModules.length})`,
    "",
    ...(missingModules.length > 0 ? missingModules.map((module) => `- \`${module}\``) : ["None."]),
    "",
    "The baseline is read-only during test execution. Raising it requires a reviewed edit to `backend/coverage-baseline.json`; lower measured coverage fails this command.",
    "",
  ].join("\n");
}

function fallbackJunit(message: string, output: string) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="1" failures="1"><testsuite name="backend-evidence" tests="1" failures="1"><testcase name="Bun evidence process"><failure message="${escapeXml(message)}">${escapeXml(output)}</failure></testcase></testsuite></testsuites>`,
    "",
  ].join("\n");
}

function escapeXml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
