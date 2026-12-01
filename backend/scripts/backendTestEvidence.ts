import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { testServiceConfigurationFile } from "../src/testing/testServicesConfigPath";

export interface CoverageBaseline {
  functions: number;
  lines: number;
}

interface CoverageMetric {
  found: number;
  hit: number;
  percentage: number;
}

export interface LcovSummary {
  functions: CoverageMetric;
  lines: CoverageMetric;
  loadedModules: string[];
}

interface ParseLcovSummaryOptions {
  includedModules?: readonly string[];
  normalizeModule?: (module: string) => string;
}

export function parseLcovSummary(lcov: string, options: ParseLcovSummaryOptions = {}): LcovSummary {
  let functionsFound = 0;
  let functionsHit = 0;
  let linesFound = 0;
  let linesHit = 0;

  const includedModules =
    options.includedModules === undefined ? undefined : new Set(options.includedModules.map(normalizePath));

  const loadedModules: string[] = [];
  let includeCurrentModule = includedModules === undefined;

  for (const line of lcov.split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      const rawModule = normalizePath(line.slice(3));
      const module = normalizePath(options.normalizeModule?.(rawModule) ?? rawModule);
      loadedModules.push(module);
      includeCurrentModule = includedModules === undefined || includedModules.has(module);
    }

    if (!includeCurrentModule) continue;

    if (line.startsWith("FNF:")) functionsFound += parseCount(line.slice(4));

    if (line.startsWith("FNH:")) functionsHit += parseCount(line.slice(4));

    if (line.startsWith("LF:")) linesFound += parseCount(line.slice(3));

    if (line.startsWith("LH:")) linesHit += parseCount(line.slice(3));
  }

  return {
    functions: metric(functionsFound, functionsHit),
    lines: metric(linesFound, linesHit),
    loadedModules: [...new Set(loadedModules)].sort(),
  };
}

export function findMissingProductionModules(productionModules: string[], loadedModules: string[]) {
  const loaded = new Set(loadedModules.map(normalizePath));

  return productionModules
    .flatMap((value) => {
      const module = normalizePath(value);

      return loaded.has(module) ? [] : [module];
    })
    .sort();
}

export function assertCoverageBaseline(summary: LcovSummary, baseline: CoverageBaseline) {
  const regressions: string[] = [];

  if (summary.lines.percentage + Number.EPSILON < baseline.lines) {
    regressions.push(
      `line coverage ${summary.lines.percentage.toFixed(2)}% is below baseline ${baseline.lines.toFixed(2)}%`,
    );
  }

  if (summary.functions.percentage + Number.EPSILON < baseline.functions) {
    regressions.push(
      `function coverage ${summary.functions.percentage.toFixed(2)}% is below baseline ${baseline.functions.toFixed(2)}%`,
    );
  }

  if (regressions.length > 0) throw new Error(regressions.join("; "));
}

export function junitSkippedTests(junit: string) {
  const summary = /<testsuites\b[^>]*\bskipped="(\d+)"/.exec(junit);

  const testCases = junit.match(/<skipped(?=[\s/>])/g);

  return Math.max(Number(summary?.[1] ?? 0), testCases?.length ?? 0);
}

export function sanitizeArtifact(text: string, sensitiveValues: string[]) {
  let sanitized = text;

  const values = [...new Set(sensitiveValues)]
    .filter((value) => value.length >= 4)
    .sort((left, right) => right.length - left.length);

  for (const value of values) sanitized = sanitized.replaceAll(value, "[REDACTED]");

  return sanitized;
}

/** Environment for Bun test children: an allowlist of host variables and no credentials. */
export function sanitizedTestEnvironment(overrides: Record<string, string> = {}) {
  const serviceState = process.env.DOCUMENT_EXTRACTION_SERVICE_STATE_DIR?.trim() ||
    process.env.DOCUMENT_EXTRACTION_STATE_DIR?.trim() || ".local";

  const environment: Record<string, string> = {};
  Object.assign(environment, {
    NODE_ENV: "test",
    DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: resolve(import.meta.dir, "../..", serviceState),
    BACKEND_TEST_SERVICES_CONFIG_FILE: testServiceConfigurationFile(),
    ...overrides,
  });

  for (const name of [
    "CI",
    "COMSPEC",
    "GITHUB_ACTIONS",
    "HOME",
    "LANG",
    "LC_ALL",
    "PATH",
    "PATHEXT",
    "RUNNER_OS",
    "SHELL",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "TZ",
    "WINDIR",
  ]) {
    const value = process.env[name];

    if (value !== undefined) environment[name] = value;
  }

  return environment;
}

export function discoverSensitiveValues() {
  const file = testServiceConfigurationFile();
  const services = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  const postgres = services.DOCUMENT_EXTRACTION_POSTGRES_URL;
  const password = postgres && URL.parse(postgres)?.password;

  return [
    "litellm-secret",
    "synthetic-test-key",
    ...(postgres ? [postgres] : []),
    ...(password ? [decodeURIComponent(password)] : []),
    ...[...Object.entries(process.env), ...Object.entries(services)].flatMap(([name, value]) =>
      /(AUTH|COOKIE|CREDENTIAL|KEY|PASSWORD|SECRET|TOKEN)/i.test(name) && value ? [value] : [],
    ),
  ];
}

export function normalizePath(path: string) {
  return path.replaceAll("\\", "/");
}

function metric(found: number, hit: number): CoverageMetric {
  return {
    found,
    hit,
    percentage: found === 0 ? 100 : (hit / found) * 100,
  };
}

function parseCount(value: string) {
  const count = Number(value);

  return Number.isFinite(count) ? count : 0;
}
