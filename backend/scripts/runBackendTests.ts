import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { backendServicesTests, backendSmokeTest } from "../../scripts/testSuites";

const smokeTest = basename(backendSmokeTest);

const servicesTests = `{${backendServicesTests.map((path) => basename(path, ".bun.test.ts")).join(",")}}.bun.test.ts`;

export async function backendTestSchemaCache() {
  const directory = await mkdtemp(join(tmpdir(), "backend-test-schema-cache-"));

  return { directory, [Symbol.asyncDispose]: () => rm(directory, { recursive: true, force: true }) };
}

export function backendTestCommand({
  smoke,
  args,
  noEnvFile = false,
  repeatServices = true,
}: {
  smoke: "include" | "exclude" | "only";
  args: string[];
  noEnvFile?: boolean;
  repeatServices?: boolean;
}) {
  const command = [process.execPath];

  if (noEnvFile) command.push("--no-env-file");
  command.push("test", "--preload", `${import.meta.dir}/../src/testing/installationSecretsPreload.ts`, "--isolate", "--max-concurrency=1", "--retry=0", "--no-orphans");

  if (smoke === "exclude") command.push(`--path-ignore-patterns=**/${smokeTest}`);

  if (!repeatServices) command.push(`--path-ignore-patterns=**/${servicesTests}`);

  if (smoke === "only") command.push(relative("backend", backendSmokeTest));
  command.push(...args);

  return command;
}

if (import.meta.main) {
  const [smoke, ...args] = process.argv.slice(2);

  if (smoke !== "include" && smoke !== "exclude" && smoke !== "only") {
    throw new Error("Choose whether to include, exclude, or run only the backend smoke test.");
  }

  await using cache = await backendTestSchemaCache();

  const child = Bun.spawn(backendTestCommand({ smoke, args }), {
    env: { ...process.env, BACKEND_TEST_SCHEMA_CACHE_DIR: cache.directory },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  process.exitCode = await child.exited;
}
