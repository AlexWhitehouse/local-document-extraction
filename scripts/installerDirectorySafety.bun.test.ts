import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useInstallerRelease } from "./installerTestSupport";

const installer = useInstallerRelease({ systemPath: true });

const { command } = installer;

let temporary: string;

let archive: string;

let checksum: string;

let installerScript: string;

let root: string;

beforeAll(() => {
  ({ temporary, archive, checksum, installerScript } = installer);
  root = join(temporary, "application with spaces");
});


async function install(extra: string[] = [], environment: Record<string, string> = {}) {
  return command(
    [
      "bash",
      installerScript,
      "--archive",
      archive,
      "--sha256",
      checksum,
      "--install-dir",
      root,
      "--config-dir",
      join(temporary, "configuration with spaces"),
      "--state-dir",
      join(temporary, "state with spaces"),
      ...extra,
    ],
    environment,
  );
}

describe("installer directory safety", () => {
  for (const directory of ["data", "secrets"]) {
    test(`refuses legacy state with a per-machine secret in ${directory} before changing the installation`, async () => {
      const legacy = await mkdtemp(join(temporary, "legacy-"));

      try {
        const legacyState = join(legacy, "state");
        const legacyConfig = join(legacy, "config");
        const legacyRoot = join(legacy, "app");
        const marker = join(legacyState, directory, directory === "data" ? "better-auth-secret" : "model-gateway.key");
        const envFile = join(legacyConfig, "config.env");
        const original = "PORT=8787\n";
        await mkdir(join(legacyState, directory), { recursive: true });
        await mkdir(legacyConfig);
        await mkdir(legacyRoot);
        await writeFile(marker, "legacy secret");
        await writeFile(envFile, original, { mode: 0o640 });

        const result = await install(["--state-dir", legacyState, "--config-dir", legacyConfig, "--install-dir", legacyRoot]);

        expect(result.code).toBe(1);
        expect(result.output).toContain("Run a fresh install with new directories for --state-dir, --config-dir, and --install-dir.");
        expect(await readdir(legacyRoot)).toEqual([]);
        expect(await readFile(marker, "utf8")).toBe("legacy secret");
        expect(await readFile(envFile, "utf8")).toBe(original);
        expect((await stat(envFile)).mode & 0o777).toBe(0o640);
      } finally {
        await rm(legacy, { recursive: true, force: true });
      }
    });
  }

  test("rejects broad, overlapping and symlink-disguised paths before changing their permissions", async () => {
    await mkdir(root);
    const homeMode = (await stat(process.env.HOME!)).mode;
    const sharedMode = (await stat(temporary)).mode;
    const alias = join(temporary, "home-alias");
    await symlink(process.env.HOME!, alias);

    for (const options of [
      ["--install-dir", "/"],
      ["--install-dir", "/home"],
      ["--config-dir", process.env.HOME!],
      ["--state-dir", tmpdir()],
      ["--config-dir", alias],
      ["--config-dir", temporary],
      ["--state-dir", join(root, "nested-state")],
    ]) {
      const result = await install(options);
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(/dedicated|non-overlapping/);
    }

    if (process.platform === "darwin") {
      const dataVolumeAlias = join("/System/Volumes/Data", await realpath(root));
      const aliasStats = await stat(dataVolumeAlias).catch(() => null);
      const rootStats = await stat(root);

      if (aliasStats?.dev === rootStats.dev && aliasStats.ino === rootStats.ino) {
        const result = await install(["--state-dir", join(dataVolumeAlias, "nested-state")]);
        expect(result.output).toContain("non-overlapping");
        expect(result.code).not.toBe(0);
      }
    }

    expect((await stat(process.env.HOME!)).mode).toBe(homeMode);
    expect((await stat(temporary)).mode).toBe(sharedMode);
  }, 60_000);

});
