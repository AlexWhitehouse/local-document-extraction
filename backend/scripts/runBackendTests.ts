const smokeTest = "localRuntimeSmoke.bun.test.ts";

export function backendTestCommand({
  smoke,
  args,
  noEnvFile = false,
}: {
  smoke: "include" | "exclude" | "only";
  args: string[];
  noEnvFile?: boolean;
}) {
  const command = [process.execPath];

  if (noEnvFile) command.push("--no-env-file");
  command.push("test", "--preload", `${import.meta.dir}/../src/testing/installationSecretsPreload.ts`, "--isolate", "--max-concurrency=1", "--retry=0", "--no-orphans");

  if (smoke === "exclude") command.push(`--path-ignore-patterns=**/${smokeTest}`);

  if (smoke === "only") command.push(`src/${smokeTest}`);
  command.push(...args);

  return command;
}

if (import.meta.main) {
  const [smoke, ...args] = process.argv.slice(2);

  if (smoke !== "include" && smoke !== "exclude" && smoke !== "only") {
    throw new Error("Choose whether to include, exclude, or run only the backend smoke test.");
  }

  const child = Bun.spawn(backendTestCommand({ smoke, args }), {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  process.exitCode = await child.exited;
}
