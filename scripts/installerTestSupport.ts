import { afterAll, beforeAll } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { packageInstallerRelease } from "./testSuites";

/** Drive actual terminal input; process completion and a deadline bound every fixture. */
export async function inTerminal(
  args: string[],
  steps: [string, string][],
  options: { cwd: string; env: Record<string, string>; timeout?: number },
) {
  let output = "";
  let offset = 0;
  let step = 0;
  let expired = false;

  const child = Bun.spawn(args, {
    cwd: options.cwd,
    env: options.env,
    terminal: {
      cols: 140,
      rows: 40,
      data(terminal, data) {
        output += Buffer.from(data).toString();
        const next = steps[step];
        const index = next ? output.indexOf(next[0], offset) : -1;

        if (next && index !== -1) {
          offset = index + next[0].length;
          step++;
          terminal.write(next[1]);
        }
      },
    },
  });

  const timeout = setTimeout(() => {
    expired = true;
    child.kill("SIGKILL");
  }, options.timeout ?? 10_000);

  try {
    const code = await child.exited;
    // Drain the final PTY bytes after process exit before closing the terminal.
    await Bun.sleep(30);

    if (expired) throw new Error(`Terminal fixture timed out at question ${step + 1}: ${output.slice(-2000)}`);

    return { code, output, answered: step };
  } finally {
    clearTimeout(timeout);
    child.terminal?.close();
  }
}

export const repository = resolve(import.meta.dir, "..");

export type Result = { code: number; output: string };

export type Machine = ReturnType<typeof joinPaths>;

export function passed(result: Result) {
  if (result.code !== 0) throw new Error(`Command exited ${result.code}:\n${result.output.slice(-6000)}`);
}

export function pipeInstaller(args: string[]) {
  return ["bash", "-o", "pipefail", "-c", 'cat "$1" | bash -s -- "${@:2}"', "installer-pipe", ...args.slice(1)];
}

export function joinPaths(fixture: string, name: string) {
  const base = join(fixture, name);
  const root = join(base, "app");

  return { root, config: join(base, "config"), state: join(base, "state"), launcher: join(root, "document-extraction") };
}

export async function testJoinPort() {
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = listener.port;
  await listener.stop(true);

  return { DOCUMENT_EXTRACTION_JOIN_PORT: String(port) };
}

export function printedJoinCode(output: string) {
  const code = /Join code \(enter when prompted\): ([A-Za-z0-9_-]+)/.exec(output)?.[1];

  if (!code) throw new Error("Expected an online join code.");

  return code;
}

/**
 * Gives one installer test file the release under test and its own temporary directory. Each file
 * installs into its own directories, so `bun run test:installer` runs the files in parallel.
 *
 * The release comes from INSTALLER_TEST_RELEASE_DIR, which `bun run test:installer` sets after
 * packaging once, or is packaged here for this host when the file runs on its own.
 *
 * `systemPath` starts installer commands with the PATH they had after the first installation in the
 * original single file: this Bun and the system directories, without development tools.
 */
export function useInstallerRelease({ systemPath = false, beforeCleanup }: {
  systemPath?: boolean;
  beforeCleanup?: () => Promise<void>;
} = {}) {
  const release = {
    temporary: "",
    archive: "",
    checksum: "",
    installerScript: "",
    /** PATH for installer commands. Its first entry is a `go` that fails, so installs must use the bundled processor. */
    path: process.env.PATH || "/usr/bin:/bin",
    command,
    joinInstallArgs,
    joinTerminal,
  };

  async function command(args: string[], extra: Record<string, string> = {}): Promise<Result> {
    const child = Bun.spawn(args, {
      cwd: repository,
      env: { HOME: process.env.HOME!, PATH: release.path, TMPDIR: tmpdir(), PORT: "0", ...extra },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    return { code, output: stdout + stderr };
  }

  function joinInstallArgs(machine: Machine, extra: string[]) {
    return [
      "bash", release.installerScript, "--archive", release.archive, "--sha256", release.checksum, "--install-dir", machine.root,
      "--config-dir", machine.config, "--state-dir", machine.state, ...extra,
    ];
  }

  function joinTerminal(args: string[], steps: [string, string][], extra = {}) {
    return inTerminal(args, steps, {
      cwd: repository,
      env: { HOME: process.env.HOME!, PATH: release.path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm", ...extra },
      timeout: 100_000,
    });
  }

  beforeAll(async () => {
    release.temporary = await mkdtemp(join(tmpdir(), "document extraction installer "));
    const suppliedRelease = process.env.INSTALLER_TEST_RELEASE_DIR;
    const output = suppliedRelease ? resolve(suppliedRelease) : join(release.temporary, "release");

    if (!suppliedRelease) passed(packageInstallerRelease(output));

    release.installerScript = join(output, "install.sh");
    release.archive = join(output, "document-extraction.tar.gz");
    release.checksum = (await readFile(`${release.archive}.sha256`, "utf8")).split(" ")[0]!;
    const noCompiler = join(release.temporary, "without-go-compiler");
    await mkdir(noCompiler);
    await writeFile(join(noCompiler, "go"), "#!/bin/sh\necho Installation must use the bundled processor >&2\nexit 99\n", { mode: 0o755 });
    release.path = `${noCompiler}:${systemPath ? `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin` : release.path}`;
  }, 180_000);

  afterAll(async () => {
    if (!release.temporary) return;

    try {
      await beforeCleanup?.();
    } finally {
      await rm(release.temporary, { recursive: true, force: true });
    }
  }, 40_000);

  return release;
}
