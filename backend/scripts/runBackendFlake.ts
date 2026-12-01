import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

import { discoverSensitiveValues, sanitizeArtifact, sanitizedTestEnvironment } from "./backendTestEvidence";
import { backendTestCommand, backendTestSchemaCache } from "./runBackendTests";

const backendDirectory = resolve(import.meta.dir, "..");

const workspaceDirectory = resolve(backendDirectory, "..");

const artifactPath = resolve(
  process.env.BACKEND_FLAKE_ARTIFACT ?? resolve(workspaceDirectory, ".scratch/ci/backend/backend-flake.md"),
);

const seed = readPositiveInteger("BUN_TEST_SEED") ?? randomSeed();

const reruns = readPositiveInteger("BUN_TEST_RERUNS") ?? 20;

const reproduction = `BUN_TEST_SEED=${seed} BUN_TEST_RERUNS=${reruns} bun run --cwd backend test:bun:flake`;

console.log(`Backend flake seed: ${seed}`);

console.log(`Reproduce: ${reproduction}`);

await using cache = await backendTestSchemaCache();

const child = Bun.spawn(
  backendTestCommand({
    smoke: "exclude",
    noEnvFile: true,
    repeatServices: false,
    args: ["--only-failures", "--parallel=2", "--randomize", `--seed=${seed}`, `--rerun-each=${reruns}`],
  }),
  {
    cwd: backendDirectory,
    env: sanitizedTestEnvironment({ BACKEND_TEST_SCHEMA_CACHE_DIR: cache.directory }),
    stderr: "pipe",
    stdout: "pipe",
  },
);

const [stdout, stderr, exitCode] = await Promise.all([
  new Response(child.stdout).text(),
  new Response(child.stderr).text(),
  child.exited,
]);

const output = sanitizeArtifact(`${stdout}\n${stderr}`.trim(), discoverSensitiveValues());

const evidence = [
  "# Backend flake-lane evidence",
  "",
  `- Runtime: Bun ${Bun.version} (${Bun.revision})`,
  `- Platform: ${process.platform} ${process.arch}`,
  `- Seed: ${seed}`,
  `- Repetitions per test file: ${reruns}`,
  `- Exit code: ${exitCode}`,
  `- Reproduce: \`${reproduction}\``,
  "",
  "## Test output",
  "",
  "```text",
  output,
  "```",
  "",
].join("\n");

await mkdir(dirname(artifactPath), { recursive: true });

await writeFile(artifactPath, evidence);

if (output) console.log(output);

console.log(`Flake evidence: ${relative(workspaceDirectory, artifactPath)}`);

process.exitCode = exitCode;

function readPositiveInteger(name: string) {
  const value = Number(process.env[name]);

  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function randomSeed() {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);

  return values[0] || 1;
}
