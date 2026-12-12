import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  assertCoverageBaseline,
  findMissingProductionModules,
  parseLcovSummary,
  sanitizeArtifact,
} from "../../scripts/backendTestEvidence";

describe("backend test evidence", () => {
  test("summarizes loaded LCOV modules and names production modules with no record", () => {
    const summary = parseLcovSummary([
      "SF:src/loaded.ts",
      "FNF:4",
      "FNH:3",
      "LF:10",
      "LH:8",
      "end_of_record",
      "",
    ].join("\n"));

    expect(summary).toEqual({
      functions: { found: 4, hit: 3, percentage: 75 },
      lines: { found: 10, hit: 8, percentage: 80 },
      loadedModules: ["src/loaded.ts"],
    });
    expect(findMissingProductionModules(
      ["src/loaded.ts", "src/not-loaded.ts"],
      summary.loadedModules,
    )).toEqual(["src/not-loaded.ts"]);
  });

  test("excludes non-production LCOV records from the production coverage gate", () => {
    const summary = parseLcovSummary([
      "SF:src/covered.ts",
      "FNF:2",
      "FNH:2",
      "LF:4",
      "LH:4",
      "end_of_record",
      "SF:benchmarks/uncovered.ts",
      "FNF:8",
      "FNH:0",
      "LF:16",
      "LH:0",
      "end_of_record",
      "",
    ].join("\n"), {
      includedModules: ["src/covered.ts"],
    });

    expect(summary).toEqual({
      functions: { found: 2, hit: 2, percentage: 100 },
      lines: { found: 4, hit: 4, percentage: 100 },
      loadedModules: ["benchmarks/uncovered.ts", "src/covered.ts"],
    });
  });

  test("rejects coverage below the checked line or function baseline", () => {
    expect(() => assertCoverageBaseline(
      {
        functions: { found: 4, hit: 2, percentage: 50 },
        lines: { found: 10, hit: 8, percentage: 80 },
        loadedModules: ["src/loaded.ts"],
      },
      { functions: 50, lines: 80 },
    )).not.toThrow();
    expect(() => assertCoverageBaseline(
      {
        functions: { found: 4, hit: 2, percentage: 50 },
        lines: { found: 10, hit: 7, percentage: 70 },
        loadedModules: ["src/loaded.ts"],
      },
      { functions: 50, lines: 80 },
    )).toThrow("line coverage 70.00% is below baseline 80.00%");
  });

  test("redacts sensitive values before diagnostics become artifacts", () => {
    expect(sanitizeArtifact(
      "Authorization: Bearer real-secret-value; password=hunter22",
      ["real-secret-value", "hunter22"],
    )).toBe("Authorization: Bearer [REDACTED]; password=[REDACTED]");
  });

  test("an early failure replaces reports from the previous run", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "backend-evidence-"));
    const backend = join(fixture, "backend");
    const artifacts = join(fixture, "artifacts");
    const junit = Bun.file(join(artifacts, "backend-junit-merged.xml"));
    const timings = Bun.file(join(artifacts, "backend-test-timings.json"));

    function runEvidence() {
      return Bun.spawnSync([process.execPath, "--no-env-file", "scripts/runBackendTestEvidence.ts"], {
        cwd: backend,
        env: { ...process.env, BACKEND_TEST_ARTIFACT_DIR: artifacts },
      });
    }

    try {
      for (const file of [
        "backend/scripts/runBackendTestEvidence.ts",
        "backend/scripts/backendTestEvidence.ts",
        "backend/scripts/runBackendTests.ts",
        "backend/src/testing/installationSecrets.ts",
        "backend/src/testing/installationSecretsPreload.ts",
        "backend/src/testing/testServicesConfigPath.ts",
        "scripts/testSuites.ts",
        "shared/json.ts",
      ]) {
        const destination = join(fixture, file);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(resolve(import.meta.dir, "../../..", file), destination);
      }

      await Bun.write(join(backend, "coverage-baseline.json"), '{"lines":0,"functions":0}');
      await Bun.write(join(backend, "fixture.bun.test.ts"), 'import { test } from "bun:test"; test("first run", () => {});');

      const first = runEvidence();
      expect(first.exitCode, first.stderr.toString()).toBe(0);
      expect(await junit.text()).toContain("first run");
      expect(await timings.text()).toContain("fixture.bun.test.ts");

      await Bun.write(join(backend, "fixture.bun.test.ts"), 'import { test } from "bun:test"; test.skip("intentional skip", () => {});');

      const skipped = runEvidence();
      expect(skipped.exitCode).toBe(1);
      expect(skipped.stdout.toString()).toContain("Skipped tests: 1");
      expect(await junit.text()).toContain("intentional skip");

      await Bun.write(join(backend, "bunfig.toml"), '[test]\npreload = ["./missing.ts"]\n');

      const second = runEvidence();
      expect(second.exitCode).toBe(1);
      expect(await junit.text()).toContain("preload not found");
      expect(await timings.json()).toEqual({ error: "Bun did not emit timings" });
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
