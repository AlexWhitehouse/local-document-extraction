import { beforeAll, describe, expect, test } from "bun:test";
import { parseConfigurationValues } from "../backend/src/localConfigurationFile";
import { readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inTerminal, passed, pipeInstaller, repository, useInstallerRelease } from "./installerTestSupport";

const installer = useInstallerRelease({ systemPath: true });

const { command } = installer;

let temporary: string;

let archive: string;

let checksum: string;

let installerScript: string;

beforeAll(() => {
  ({ temporary, archive, checksum, installerScript } = installer);
});

describe("interactive installer setup", () => {
  test("pressing Enter through interactive setup starts the app and both managed services", async () => {
    const installRoot = join(temporary, "all defaults", "app");
    const configRoot = join(temporary, "all defaults", "config");
    const stateRoot = join(temporary, "all defaults", "state");
    const installedLauncher = join(installRoot, "document-extraction");
    const status = () => command([installedLauncher, "status"]);

    try {
      const result = await inTerminal(
        pipeInstaller([
          "bash", installerScript, "--archive", archive, "--sha256", checksum,
          "--install-dir", installRoot, "--config-dir", configRoot, "--state-dir", stateRoot,
        ]),
        [
          ["Choose 1 or 2 [1]: ", "\n"],
          ["reverse proxy? [y/N]: ", "\n"],
          ["Google sign-in? [y/N]: ", "\n"],
          ["with Cloudflare? [y/N]: ", "\n"],
          ["Keep original documents? [y/N]: ", "\n"],
          ["Schedule daily exports to a local folder? [y/N]: ", "\n"],
          ["Recovery kit output path (Enter for ", "\n"],
          ["Archive passphrase (hidden): ", "installer-kit-passphrase\n"],
          ["Repeat the passphrase (hidden): ", "installer-kit-passphrase\n"],
        ],
        {
          cwd: repository,
          env: { HOME: process.env.HOME!, PATH: installer.path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm" },
          timeout: 120_000,
        },
      );

      passed(result);
      expect(result.answered).toBe(9);
      const running = JSON.parse(await readFile(join(installRoot, "running.json"), "utf8"));
      const health = await fetch(`${running.origin}/v1/health`);
      const details = await health.json();
      expect(details.ok).toBe(true);
      expect(details.diagnostics.resources.memory.reservedForServicesBytes).toBeGreaterThan(0);
      expect((await status()).output).toContain("PostgreSQL: running");
      expect((await status()).output).toContain("RustFS: running");
      passed(await command([installedLauncher, "doctor"]));
      const settings = parseConfigurationValues(await readFile(join(configRoot, "config.env"), "utf8"));
      const socket = new URL(settings.DOCUMENT_EXTRACTION_POSTGRES_URL!).searchParams.get("host")!;

      const locks = [
        join(stateRoot, "services/postgres/data/postmaster.pid"),
        join(socket, ".s.PGSQL.5432.lock"),
        join(stateRoot, "services/objects/rustfs.pid"),
      ];

      const records = await Promise.all(locks.map(async (file) => (await readFile(file, "utf8")).split("\n")));
      passed(await command([installedLauncher, "stop"]));
      const unrelated = Bun.spawn(["/bin/sleep", "180"]);

      try {
        for (const [index, file] of locks.entries()) {
          const record = records[index]!;
          record[0] = String(unrelated.pid);
          record[2] = String(Math.floor(Date.now() / 1000) - 60);
          await writeFile(file, record.join("\n"), { mode: 0o600 });
        }

        const stopped = await status();
        expect(stopped.code).toBe(3);
        expect(stopped.output).toContain("PostgreSQL: stopped");
        expect(stopped.output).toContain("RustFS: stopped");
        passed(await command([installedLauncher, "start"]));
        passed(await command([installedLauncher, "doctor"]));
        expect(unrelated.exitCode).toBeNull();
      } finally {
        unrelated.kill();
        await unrelated.exited;
      }
    } finally {
      if (await Bun.file(installedLauncher).exists()) passed(await command([installedLauncher, "stop"]));
    }
  }, 180_000);

  test("piped install asks setup questions, saves provider settings privately and upgrades preserve them", async () => {
    const fixture = join(temporary, "interactive");
    const installRoot = join(fixture, "app");
    const configRoot = join(fixture, "config");
    const installedLauncher = join(installRoot, "document-extraction");

    const args = [
      "bash",
      installerScript,
      "--archive",
      archive,
      "--sha256",
      checksum,
      "--install-dir",
      installRoot,
      "--config-dir",
      configRoot,
      "--state-dir",
      join(fixture, "state"),
      "--no-start",
    ];

    const googleSecret = "synthetic-google-$HOME-secret";
    const emailToken = "synthetic-email-$PATH-token";

    try {
      const result = await inTerminal(
        pipeInstaller(args),
        [
          ["Choose 1 or 2 [1]: ", "\n"],
          ["reverse proxy? [y/N]: ", "y\n"],
          ["Public app URL (for example https://documents.example.com): ", "https://docs.example.com\n"],
          ["Google sign-in? [y/N]: ", "y\n"],
          ["Google client ID: ", "synthetic-client\n"],
          ["Google client secret (hidden): ", `${googleSecret}\n`],
          ["email and password login? [Y/n]: ", "y\n"],
          ["with Cloudflare? [y/N]: ", "y\n"],
          ["Cloudflare account ID: ", `${"a".repeat(32)}\n`],
          ["Cloudflare Email API token (hidden): ", `${emailToken}\n`],
          ["From email address (on your onboarded domain): ", "sender@example.com\n"],
          ["From name [Document Extraction]: ", "Installer Test\n"],
          ["email and password? [Y/n]: ", "y\n"],
          ["Keep original documents? [y/N]: ", "y\n"],
          ["Schedule daily exports to a local folder? [y/N]: ", "y\n"],
          ["Start time on this machine (HH:MM) [02:00]: ", "\n"],
          ["Export folder [", "\n"],
          ["Archives to keep [7]: ", "\n"],
          ["Archive passphrase (hidden): ", "installer-schedule-passphrase\n"],
          ["Repeat the passphrase (hidden): ", "installer-schedule-passphrase\n"],
          ["Recovery kit output path (Enter for ", "\n"],
          ["Archive passphrase (hidden): ", "installer-kit-passphrase\n"],
          ["Repeat the passphrase (hidden): ", "installer-kit-passphrase\n"],
        ],
        {
          cwd: repository,
          env: { HOME: process.env.HOME!, PATH: installer.path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm" },
          timeout: 120_000,
        },
      );

      passed(result);
      expect(result.answered).toBe(23);
      expect(result.output).not.toContain(googleSecret);
      expect(result.output).not.toContain(emailToken);
      expect(result.output).not.toContain("installer-schedule-passphrase");
      expect(result.output).toContain("Scheduled exports enabled.");
      const savedPath = join(configRoot, "config.env");
      const saved = await readFile(savedPath, "utf8");
      expect((await stat(savedPath)).mode & 0o777).toBe(0o600);
      expect(saved).not.toContain(googleSecret);
      expect(saved).not.toContain(emailToken);
      const metadata = JSON.parse(await readFile(join(installRoot, "installation.json"), "utf8"));
      passed(await command([installedLauncher, "start"]));

      const configuration = await command([
        metadata.bun,
        `--env-file=${savedPath}`,
        "-e",
        `import {readInstallationConfiguration} from ${JSON.stringify(join(metadata.release, "backend/src/localInstallationSettings.ts"))}; const c=await readInstallationConfiguration(); console.log(JSON.stringify({origin:c.auth.baseURL,google:c.auth.googleEnabled,verify:c.auth.requireEmailVerification,provider:c.email.provider,storage:c.sourceStorage,secret:c.auth.googleClientSecret,token:c.email.cloudflareApiToken}));`,
      ]);

      passed(configuration);
      expect(JSON.parse(configuration.output)).toEqual({
        origin: "https://docs.example.com",
        google: true,
        verify: true,
        provider: "cloudflare",
        storage: { originalRetentionEnabled: true, workspaceOverridesEnabled: true },
        secret: googleSecret,
        token: emailToken,
      });
      // Even --interactive without a terminal skips the wizard when config already exists.
      passed(await command([installedLauncher, "stop"]));
      const upgraded = await command([...args, "--interactive"]);
      passed(upgraded);
      expect(upgraded.output).toContain("setup questions are skipped on upgrades");
      expect(await readFile(savedPath, "utf8")).toBe(saved);
    } finally {
      if (await Bun.file(installedLauncher).exists()) await command([installedLauncher, "stop"]);
    }
  }, 180_000);
});
