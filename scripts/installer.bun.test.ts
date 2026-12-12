import { isJsonObject, isString, parseJson } from "../shared/json";
import { bindPostgresWorkspace, createApplicationPostgresPool, createPostgresMaintenanceDatabase, checkPostgres, createPostgresPool, postgresDatabase, postgresMachineUrl } from "../backend/src/postgresConnection";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dataConfigurationValues, parseConfigurationValues, renderInstallerConfiguration } from "../backend/src/localConfigurationFile";
import { createHash, X509Certificate } from "node:crypto";
import { inTerminal } from "./installerTestSupport";
import { detectedMachineAddress, waitForMachineAddresses } from "../backend/src/machineAddresses";
import { serviceCertificateFiles, writeJoinCertificate } from "../backend/src/managedServiceCertificates";
import { servicesCaFile } from "../backend/src/managedServiceTrustPath";
import { parseMachineIdentity, readLocalConfiguration, requireInstallationSecrets } from "../backend/src/localConfiguration";
import { checkS3Bucket, ensureS3Bucket } from "../backend/src/s3Client";
import { postgresServerMajor, postgresTransferToolDirectory } from "../backend/src/postgresTransferTools";
import { createPostgresWorkspaceProductStore } from "../backend/src/postgresWorkspaceProductStore";
import { issueMachineJoin, revokeMachineJoin, useMachineJoin } from "../backend/src/postgresMachineJoins";
import { fetchJoinBundle, openJoinListener } from "./machineJoinTransport";
import { managedPostgresNetworkUrl, readJoinFile } from "./machineJoinBundle";
import { generateInstallationSecrets } from "./installerConfiguration";
import { installationObjectStore } from "./installationObjects";
import { withPreparedInstallationExport } from "./installationExport";
import { rollBackPostgresUpgradeSwitch, switchPostgresUpgrade } from "./postgresUpgradeSwitch";

import { requireSupportedPlatform } from "./pdfium";
import { installManagedBinaries, packageManagedServices, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import { managedServiceSettings } from "./managedServices";
import { saveExportSchedule } from "./scheduledInstallationExport";

import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createLocalWorkspaceControl } from "../backend/src/localWorkspaceControl";
import { createPostgresWorkspaceModelConfigurationStore } from "../backend/src/workspaceModelConfigurationStore";
import { createWorkspaceCredentialVault } from "../backend/src/workspaceModelConfiguration";

function installerPool(configuration: string) {
  const values = parseConfigurationValues(configuration);

  return createApplicationPostgresPool(new URL(values.DOCUMENT_EXTRACTION_POSTGRES_URL!), values.BETTER_AUTH_SECRET!, 1);
}

const repository = resolve(import.meta.dir, "..");

let temporary: string;

let archive: string;

let checksum: string;

let installerScript: string;

let root: string;

let state: string;

let config: string;

let launcher: string;

let installerVerificationLink: string;

let path = process.env.PATH || "/usr/bin:/bin";

type Result = { code: number; output: string };

async function command(args: string[], extra: Record<string, string> = {}): Promise<Result> {
  const child = Bun.spawn(args, {
    cwd: repository,
    env: { HOME: process.env.HOME!, PATH: path, TMPDIR: tmpdir(), PORT: "0", ...extra },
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

function passed(result: Result) {
  if (result.code !== 0) throw new Error(`Command exited ${result.code}:\n${result.output.slice(-6000)}`);
}

function pipeInstaller(args: string[]) {
  return ["bash", "-o", "pipefail", "-c", 'cat "$1" | bash -s -- "${@:2}"', "installer-pipe", ...args.slice(1)];
}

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
      config,
      "--state-dir",
      state,
      ...extra,
    ],
    environment,
  );
}

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "document extraction installer "));
  root = join(temporary, "application with spaces");
  config = join(temporary, "configuration with spaces");
  state = join(temporary, "state with spaces");
  launcher = join(root, "document-extraction");
  const suppliedRelease = process.env.INSTALLER_TEST_RELEASE_DIR;
  const output = suppliedRelease ? resolve(suppliedRelease) : join(temporary, "release");

  if (!suppliedRelease) {
    passed(
      await command([
        process.execPath,
        "--no-env-file",
        join(repository, "scripts/packageRelease.ts"),
        "--service-platform-current",
        "--output",
        output,
      ]),
    );
  }

  installerScript = join(output, "install.sh");
  archive = join(output, "document-extraction.tar.gz");
  checksum = (await readFile(`${archive}.sha256`, "utf8")).split(" ")[0]!;
  const noCompiler = join(temporary, "without-go-compiler");
  await mkdir(noCompiler);
  await writeFile(join(noCompiler, "go"), "#!/bin/sh\necho Installation must use the bundled processor >&2\nexit 99\n", { mode: 0o755 });
  path = `${noCompiler}:${path}`;
}, 180_000);

afterAll(async () => {
  if (launcher && (await Bun.file(launcher).exists())) await command([launcher, "stop"]);

  if (temporary) await rm(temporary, { recursive: true, force: true });
}, 40_000);

describe("macOS/Linux release installer", () => {
  test("missing CLI values and unexpected arguments never echo credentials", async () => {
    const credential = "fixture-value-for-secret-access-key";
    const missing = await command(["bash", installerScript, "--s3-bucket", "--s3-secret-access-key", credential]);
    expect(missing.code).toBe(1);
    expect(missing.output).toContain("Missing value for --s3-bucket");
    expect(missing.output).not.toContain(credential);

    const unexpected = await command(["bash", installerScript, credential]);
    expect(unexpected.code).toBe(1);
    expect(unexpected.output).toContain("Unexpected argument");
    expect(unexpected.output).not.toContain(credential);
  });

  test("rejects a corrupt cached service archive before extracting or publishing it", async () => {
    const fixture = await mkdtemp(join(temporary, "corrupt-assets-"));

    try {
      const releaseOutput = resolve(archive, "..");
      const archives = (await readdir(releaseOutput)).filter((name) => name.startsWith("postgresql-"));
      expect(archives.length).toBeGreaterThan(0);
      const cache = join(fixture, "cache");
      const output = join(fixture, "output");
      const binaries = join(fixture, "bin");
      await mkdir(cache);
      await mkdir(output);

      for (const name of archives) await writeFile(join(cache, name), "corrupt service archive");

      await expect(packageManagedServices({ output, cache, currentOnly: true })).rejects.toThrow("archive checksum mismatch");
      await expect(installManagedBinaries(["postgres"], binaries, { developmentCache: cache })).rejects.toThrow("archive checksum mismatch");
      expect(await readdir(output)).toEqual([]);
      expect(await readdir(binaries)).toEqual([]);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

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

  test("the release matches the checkout and includes every supported native platform", async () => {
    const metadataResult = await command(["tar", "-xOf", archive, "./release.json"]);
    passed(metadataResult);
    const metadata = parseJson(metadataResult.output);
    const revision = await command(["git", "rev-parse", "HEAD"]);
    passed(revision);
    expect(metadata).toMatchObject({ revision: revision.output.trim() });
    expect(new Bun.CryptoHasher("sha256").update(await readFile(archive)).digest("hex")).toBe(checksum);
    expect(await readFile(installerScript, "utf8")).toBe(await readFile(join(repository, "scripts/install.sh"), "utf8"));
    const serviceManifest = await command(["tar", "-xOf", archive, `./${SERVICE_ASSET_MANIFEST}`]);
    passed(serviceManifest);
    const checksums = parseJson(serviceManifest.output);

    expect(isJsonObject(checksums)).toBe(true);
    expect(serviceManifest.output).not.toContain("x86_64-apple-darwin");
    expect(serviceManifest.output).not.toContain("macos-x86_64");

    const listing = await command(["tar", "-tzf", archive]);
    passed(listing);
    const entries = new Set(listing.output.trim().split("\n"));

    expect(entries.has("./backend-go/internal/pdfwire/contract.json")).toBe(true);
    expect(entries.has("./backend-go/internal/pipeline/usage_receipt.json")).toBe(true);
    expect(entries.has("./backend-go/internal/pipeline/bridge_contract.json")).toBe(true);

    const nativeDirectories = listing.output.trim().split("\n").filter((entry) => /^\.\/backend-go\/bin\/[^/]+\/$/.test(entry));
    expect(nativeDirectories.sort()).toEqual([
      "./backend-go/bin/darwin-arm64/",
      "./backend-go/bin/linux-arm64/",
      "./backend-go/bin/linux-x64/",
    ]);

    for (const directory of nativeDirectories) {
      const library = directory.includes("darwin") ? "libpdfium.dylib" : "libpdfium.so";

      for (const binary of ["document-extraction", "document-extraction-pdf", library, "pdfium-licenses/pdfium-binaries.txt"]) {
        expect(entries.has(`${directory}${binary}`)).toBe(true);
      }
    }
  });

  test("refuses Intel macOS before downloading or inspecting a release", async () => {
    const mock = join(temporary, "intel-macos");
    await mkdir(mock);
    await writeFile(join(mock, "uname"), '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n', { mode: 0o755 });
    await writeFile(join(mock, "curl"), "#!/bin/sh\necho Unexpected download >&2\nexit 99\n", { mode: 0o755 });
    const result = await command(["bash", installerScript], { PATH: `${mock}:${path}` });

    expect(result.code).toBe(1);
    expect(result.output).toBe("Installation failed: Intel macOS is unsupported. Supported platforms are macOS arm64 and glibc Linux x64 or arm64\n");
    expect(() => requireSupportedPlatform("darwin", "x64")).toThrow("Supported platforms are macOS arm64 and glibc Linux x64 or arm64.");
  });

  test("an incomplete piped script executes no installer commands", async () => {
    const script = await readFile(installerScript, "utf8");
    const partial = join(temporary, "incomplete-install.sh");
    await writeFile(partial, script.slice(0, script.indexOf("work=$(mktemp")));
    const result = await command(pipeInstaller(["bash", partial, "--help"]));
    expect(result.code).not.toBe(0);
    expect(result.output).not.toContain("Usage:");
    expect(result.output).toContain("syntax error");
  });

  test("piped install without a terminal uses defaults, renders a PDF, starts the SPA and protects persistent files", async () => {
    passed(
      await command(
        pipeInstaller([
          "bash",
          installerScript,
          "--archive",
          archive,
          "--sha256",
          checksum,
          "--install-dir",
          root,
          "--config-dir",
          config,
          "--state-dir",
          state,
        ]),
        { PGOPTIONS: "-c log_statement=all" },
      ),
    );
    const settings = parseConfigurationValues(await readFile(join(config, "config.env"), "utf8"));
    const password = new URL(settings.DOCUMENT_EXTRACTION_POSTGRES_URL!).password;
    const postgresLog = await readFile(join(state, "services/postgres/postgres.log"), "utf8");
    expect(password.length).toBe(64);
    expect(postgresLog.includes(password)).toBe(false);
    expect(postgresLog).not.toContain("CREATE ROLE");
    const metadata = JSON.parse(await readFile(join(root, "installation.json"), "utf8"));
    let running = JSON.parse(await readFile(join(root, "running.json"), "utf8"));
    const response = await fetch(`${running.origin}/v1/health`);
    expect(await response.json()).toMatchObject({ ok: true });
    expect(await (await fetch(running.origin)).text()).toContain('id="root"');
    expect(await (await fetch(`${running.origin}/v1/config`)).json()).toMatchObject({
      auth: { requireEmailVerification: true },
    });

    // The remaining installation and backup checks need an unverified account with an immediate session.
    passed(await command([launcher, "config", "set", "AUTH_REQUIRE_EMAIL_VERIFICATION=false"]));
    passed(await command([launcher, "stop"]));
    passed(await command([launcher, "start"]));
    running = JSON.parse(await readFile(join(root, "running.json"), "utf8"));

    const signup = await fetch(`${running.origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: running.origin },
      body: JSON.stringify({ email: "installer@example.test", name: "Installer test", password: "Strong1!" }),
    });

    expect(signup.ok).toBe(true);

    const cookie = signup.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");

    expect(cookie).not.toBe("");
    const workspaces = await fetch(`${running.origin}/v1/workspaces`, { headers: { cookie } });
    expect(workspaces.status).toBe(200);
    expect(await workspaces.json()).toMatchObject({ workspaces: [expect.objectContaining({ role: "owner" })] });
    // Captured mail lives in PostgreSQL; nothing has been sent before the explicit request below.
    const noMail = await command([launcher, "mail"]);
    passed(noMail);
    expect(noMail.output).not.toContain("/api/auth/verify-email");

    // Request an optional link explicitly so backup/restore still verifies signed-token preservation.
    const verification = await fetch(`${running.origin}/api/auth/send-verification-email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: running.origin },
      body: JSON.stringify({ email: "installer@example.test", callbackURL: "/" }),
    });

    expect(verification.ok).toBe(true);
    expect((await stat(state)).mode & 0o777).toBe(0o700);
    expect((await stat(join(config, "config.env"))).mode & 0o777).toBe(0o600);
    passed(await command([launcher, "doctor"]));
    const mail = await command([launcher, "mail"]);
    passed(mail);
    expect(mail.output).toContain("installer@example.test");
    installerVerificationLink = mail.output.match(/https?:\/\/\S+/)?.[0] ?? "";
    expect(installerVerificationLink).toContain("/api/auth/verify-email");
    path = `${join(metadata.bun, "..")}:/usr/bin:/bin:/usr/sbin:/sbin`;
    const pinned = JSON.parse(await readFile(join(repository, "package.json"), "utf8")).packageManager.slice(4);
    expect((await command([metadata.bun, "--version"])).output.trim()).toBe(pinned);
    passed(await command([metadata.bun, "run", "--cwd", metadata.release, "typecheck"]));
    passed(await command([metadata.bun, "run", "--cwd", metadata.release, "lint"]));
  }, 180_000);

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
          env: { HOME: process.env.HOME!, PATH: path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm" },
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

  test("a conflicting PID record keeps RustFS behind its startup gate and leaves existing PostgreSQL running", async () => {
    const fixture = await mkdtemp(join(temporary, "service-rollback-"));
    const binaryDirectory = join(fixture, "bin");
    const objectDirectory = join(fixture, "services/objects");

    const settings = {
      ...(await managedServiceSettings(fixture, ["postgres", "objects"])),
      DOCUMENT_EXTRACTION_STATE_DIR: fixture,
    };

    const serviceCommand = (action: string, managed = "postgres,objects") => command(
      [process.execPath, "--no-env-file", join(repository, "scripts/managedServices.ts"), action, binaryDirectory],
      { ...settings, DOCUMENT_EXTRACTION_MANAGED_SERVICES: managed },
    );

    try {
      await mkdir(join(binaryDirectory, "objects"), { recursive: true });
      await symlink(join(root, "service-binaries/postgres"), join(binaryDirectory, "postgres"));
      const duration = `10.${crypto.getRandomValues(new Uint32Array(1))[0]}`;
      await writeFile(join(binaryDirectory, "objects/rustfs"), `#!/bin/sh\nexec /bin/sleep ${duration}\n`, { mode: 0o700 });
      passed(await serviceCommand("start", "postgres"));
      await mkdir(objectDirectory);
      await writeFile(join(objectDirectory, "rustfs.pid"), "invalid PID record\n", { mode: 0o400 });

      const result = await serviceCommand("start");
      expect(result.code).toBe(1);
      expect(result.output).toContain("EEXIST");
      expect(result.output).toContain("rustfs.pid");
      expect((await serviceCommand("status", "postgres")).output).toContain("PostgreSQL: running");
      await Bun.sleep(100);
      const processes = await command(["ps", "-axww", "-o", "command="]);
      passed(processes);
      expect(processes.output.includes(`/bin/sleep ${duration}`)).toBe(false);
    } finally {
      await serviceCommand("stop");
      await rm(fixture, { recursive: true, force: true });
    }
  });

  test("remote services are checked before saving and install without local service binaries", async () => {
    const runningConfig = parseConfigurationValues(await readFile(join(config, "config.env"), "utf8"));

    const remoteSettings = Object.fromEntries(Object.entries(runningConfig).filter(([key]) =>
      key.startsWith("DOCUMENT_EXTRACTION_S3_") || ["DOCUMENT_EXTRACTION_POSTGRES_URL", "BETTER_AUTH_SECRET", "MODEL_CREDENTIAL_KEY"].includes(key)
    ));

    const fixture = join(temporary, "remote");
    const installRoot = join(fixture, "app");
    const configRoot = join(fixture, "config");
    const installedLauncher = join(installRoot, "document-extraction");

    const commandArgs = [
      "bash", installerScript, "--archive", archive, "--sha256", checksum,
      "--install-dir", installRoot, "--config-dir", configRoot, "--state-dir", join(fixture, "state"),
      "--non-interactive",
    ];

    try {
      const refused = await command([...commandArgs, "--postgres-url", "postgresql://example@127.0.0.1:1/extraction"], remoteSettings);
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain("Could not connect to PostgreSQL");
      expect(refused.output).toContain("Deprecated: use --data-config-file");
      expect(await Bun.file(join(configRoot, "config.env")).exists()).toBe(false);
      await mkdir(fixture, { recursive: true });
      const dataFile = join(fixture, "private-data.env");
      await writeFile(dataFile, renderInstallerConfiguration("", remoteSettings), { mode: 0o600 });

      passed(await command(["bash", "-c", 'exec 3<"$1"; shift; exec "$@"', "read-config-fd", dataFile, ...commandArgs,
        "--data-config-fd", "3"]));
      const saved = parseConfigurationValues(await readFile(join(configRoot, "config.env"), "utf8"));
      expect(saved.DOCUMENT_EXTRACTION_MANAGED_SERVICES).toBe("");
      expect(await stat(join(installRoot, "service-binaries")).catch(() => null)).toBeNull();
      passed(await command([installedLauncher, "doctor"]));
    } finally {
      if (await Bun.file(installedLauncher).exists()) passed(await command([installedLauncher, "stop"]));
    }
  }, 180_000);

  test("non-interactive remote provisioning installs the foreground launcher without starting or migrating", async () => {
    const source = parseConfigurationValues(await readFile(join(config, "config.env"), "utf8"));

    const remote = Object.fromEntries(Object.entries(source).filter(([key]) =>
      key.startsWith("DOCUMENT_EXTRACTION_S3_") || ["DOCUMENT_EXTRACTION_POSTGRES_URL", "BETTER_AUTH_SECRET", "MODEL_CREDENTIAL_KEY"].includes(key)
    ));

    const provision = joinPaths(temporary, "provisioned");
    const database = createPostgresMaintenanceDatabase(new URL(source.DOCUMENT_EXTRACTION_POSTGRES_URL!));
    const schema = `test_${crypto.randomUUID().replaceAll("-", "")}`;
    const postgres = new URL(source.DOCUMENT_EXTRACTION_POSTGRES_URL!);
    postgres.searchParams.set("options", `-c search_path=${schema}`);

    try {
      await database.db.run(`CREATE SCHEMA ${schema}`);
      const schemaDatabase = createPostgresMaintenanceDatabase(postgres);

      try {
        const result = await command(joinInstallArgs(provision, ["--non-interactive", "--no-start"]), {
          ...remote,
          DOCUMENT_EXTRACTION_POSTGRES_URL: postgres.href,
          BETTER_AUTH_URL: "https://documents.example.test",
        });

        passed(result);
        expect(result.output).toContain("Installation provisioned (stopped)");
        expect(result.output).not.toContain("First-time setup");
        expect(await Bun.file(join(provision.root, "running.json")).exists()).toBe(false);
        expect(await schemaDatabase.db.get("SELECT to_regclass('installation_schema_migrations') AS table")).toEqual({ table: null });

        const settings = parseConfigurationValues(await readFile(join(provision.config, "config.env"), "utf8"));
        expect(settings.BETTER_AUTH_URL).toBe("https://documents.example.test");
        expect(settings.DOCUMENT_EXTRACTION_MACHINE_ID).toBeUndefined();
        passed(await command([provision.launcher, "migrate"]));

        const child = Bun.spawn([provision.launcher, "run"], {
          env: { PATH: path, PORT: "invalid", DOCUMENT_EXTRACTION_MACHINE_ID: "vm-provisioned-test" },
          stdout: "pipe", stderr: "inherit",
        });

        const reader = child.stdout.getReader();

        try {
          let output = "";

          while (!output.includes("LOCAL_RUNTIME_READY ")) {
            const chunk = await reader.read();

            if (chunk.done) throw new Error(`Foreground runtime exited before readiness: ${output}`);
            output += new TextDecoder().decode(chunk.value);
          }

          const status = await command([provision.launcher, "status"]);
          passed(status);
          expect(status.output).toContain("vm-provisioned-test");
          child.kill("SIGTERM");
          expect(await child.exited).toBe(0);
          const stopped = await command([provision.launcher, "status"]);
          passed(stopped);
          expect(stopped.output).not.toContain("vm-provisioned-test");
        } finally {
          child.kill("SIGKILL");
          await child.exited;
        }
      } finally {
        await schemaDatabase.close();
      }
    } finally {
      await database.db.run(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await database.close();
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
          env: { HOME: process.env.HOME!, PATH: path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm" },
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

  test("refuses to upgrade a running instance", async () => {
    const before = await readFile(join(root, "installation.json"), "utf8");
    const result = await install();
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Stop the installed application");
    expect(await readFile(join(root, "installation.json"), "utf8")).toBe(before);
    passed(await command([launcher, "stop"]));
  }, 60_000);

  test("waits for a signalled process even when its command text disappears during shutdown", async () => {
    const fixture = join(temporary, "shutdown transition");
    const shimDirectory = join(fixture, "bin");
    await mkdir(shimDirectory, { recursive: true });
    const server = join(fixture, "delayed-exit.ts");
    const ready = join(fixture, "ready");
    const signalled = join(fixture, "signalled");
    const observations = join(fixture, "ps-count");
    const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    await writeFile(
      server,
      `process.on("SIGTERM", () => { Bun.write(${JSON.stringify(signalled)}, "yes"); setTimeout(() => process.exit(0), 1000); });\nawait Bun.write(${JSON.stringify(ready)}, "yes");\nsetInterval(() => {}, 100);\n`,
    );

    const child = Bun.spawn([process.execPath, "--no-env-file", server], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });

    try {
      for (let attempt = 0; attempt < 100 && !(await Bun.file(ready).exists()); attempt += 1) await Bun.sleep(20);
      expect(await Bun.file(ready).exists()).toBe(true);
      await writeFile(
        join(fixture, "running.json"),
        JSON.stringify({ pid: child.pid, server, origin: "http://127.0.0.1:1" }),
      );
      await writeFile(
        join(shimDirectory, "ps"),
        `#!/bin/sh
set -eu
count=0
if [ -f ${shellQuote(observations)} ]; then count=$(cat ${shellQuote(observations)}); fi
count=$((count + 1))
printf '%s' "$count" > ${shellQuote(observations)}
if [ "$count" = 2 ]; then printf 'S [bun]\\n'; else exec /bin/ps "$@"; fi
`,
        { mode: 0o700 },
      );
      const stopScript = join(fixture, "stop.ts");
      await writeFile(
        stopScript,
        `import { stopInstallation } from ${JSON.stringify(join(repository, "scripts/manageInstallation.ts"))};\nawait stopInstallation(${JSON.stringify(fixture)});\n`,
      );
      passed(await command([process.execPath, "--no-env-file", stopScript], { PATH: `${shimDirectory}:${path}` }));
      expect(await Bun.file(signalled).exists()).toBe(true);
      expect(Number(await readFile(observations, "utf8"))).toBeGreaterThanOrEqual(2);
      expect(await child.exited).toBe(0);
      expect(await Bun.file(join(fixture, "running.json")).exists()).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 15_000);

  test("rejects broad, overlapping and symlink-disguised paths before changing their permissions", async () => {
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

  test("rejects linked and nonregular config files without changing an outside file", async () => {
    const target = join(temporary, "outside-config.env");
    await writeFile(target, "outside configuration must stay unchanged", { mode: 0o644 });
    const targetMode = (await stat(target)).mode;
    const configFile = join(config, "config.env");
    const savedConfig = join(config, "saved-config.env");
    await rename(configFile, savedConfig);

    try {
      await symlink(target, configFile);
      const linked = await install();
      expect(linked.code).not.toBe(0);
      expect(linked.output).toContain("must not be symbolic links");
      expect(await readFile(target, "utf8")).toBe("outside configuration must stay unchanged");
      expect((await stat(target)).mode).toBe(targetMode);
      await rm(configFile);
      await mkdir(configFile, { mode: 0o755 });
      const directoryMode = (await stat(configFile)).mode;
      const directory = await install();
      expect(directory.code).not.toBe(0);
      expect(directory.output).toContain("config.env must be a regular file");
      expect((await stat(configFile)).mode).toBe(directoryMode);
    } finally {
      await rm(configFile, { force: true, recursive: true });
      await rename(savedConfig, configFile);
    }
  }, 60_000);

  test("preserves config and state, backs up before migration, and can leave the app stopped", async () => {
    passed(await command([launcher, "start"]));
    passed(await command([launcher, "config", "set", "AUTH_REQUIRE_EMAIL_VERIFICATION=true"]));
    await appendFile(join(config, "config.env"), "\n# preserved custom configuration\n");
    await writeFile(join(state, "operator-marker"), "preserve me");
    const original = await readFile(join(config, "config.env"), "utf8");
    const modelKey = Buffer.from(parseConfigurationValues(original).MODEL_CREDENTIAL_KEY!, "hex");
    const pool = installerPool(original);
    const control = postgresDatabase(pool);
    let workspaceId: string;
    const credential = "installer-backup-dummy-credential";

    try {
      const account = await control.get<{ id: string }>('SELECT id FROM "user" WHERE email = $1', "installer@example.test");
      workspaceId = (await createLocalWorkspaceControl(control).createWorkspace({
        userId: account!.id,
        name: "Backup preservation",
      })).workspace_id;

      const productStore = createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(pool, workspaceId));
      const vault = createWorkspaceCredentialVault({ key: modelKey });

      const saved = await productStore.put({
        expectedRevision: null,
        configuration: {
          gateway_url: "http://127.0.0.1:1/v1",
          model_name: "installer/test-model",
          credential_ciphertext: vault.encrypt(workspaceId, credential),
          sequential_calls: false,
          supports_pdf_input: false,
          supports_structured_output: false,
        },
        updatedAt: new Date().toISOString(),
      });

      expect(saved).not.toBeNull();
      expect(saved!.credential_ciphertext).not.toContain(credential);
    } finally {
      await pool.end();
      passed(await command([launcher, "stop"]));
    }

    expect(installerVerificationLink).toBeTruthy();
    passed(await install(["--no-start"]));
    expect(await readFile(join(config, "config.env"), "utf8")).toBe(original);
    expect(await readFile(join(state, "operator-marker"), "utf8")).toBe("preserve me");
    expect(await Bun.file(join(state, "data/better-auth-secret")).exists()).toBe(false);
    expect(await Bun.file(join(state, "secrets/model-gateway.key")).exists()).toBe(false);
    passed(await command([launcher, "start"]));
    const database = installerPool(original);

    try {
      const upgradedStore = createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(database, workspaceId));
      const saved = await upgradedStore.get();
      expect(saved).not.toBeNull();
      expect(createWorkspaceCredentialVault({ key: modelKey }).decrypt(workspaceId, saved!.credential_ciphertext)).toBe(credential);
      expect(await postgresDatabase(database).get('SELECT email FROM "user" WHERE email = $1', "installer@example.test")).toEqual({
        email: "installer@example.test",
      });
    } finally {
      await database.end();
      passed(await command([launcher, "stop"]));
    }

    const backups = (await readdir(join(root, "backups"))).sort();
    expect(backups.length).toBeGreaterThan(0);
    const backup = join(root, "backups", backups.at(-1)!);
    expect(await readFile(join(backup, "operator-marker"), "utf8")).toBe("preserve me");
    expect((await command([launcher, "status"])).code).toBe(3);

    const exported = join(temporary, "installer-snapshot.dxa");
    const automaticFolder = join(temporary, "automatic exports");
    const passphrase = "synthetic-export-passphrase";
    let scheduledArchive: string;

    const terminalOptions = {
      cwd: repository,
      env: { HOME: process.env.HOME!, PATH: path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm" },
      timeout: 90_000,
    };

    passed(await command([launcher, "start"]));

    try {
      const result = await inTerminal([launcher, "export", "--output", exported], [
        ["Archive passphrase (hidden): ", passphrase + "\n"],
        ["Repeat the passphrase (hidden): ", passphrase + "\n"],
      ], terminalOptions);

      passed(result);
      expect(result.output).not.toContain(passphrase);
      expect((await stat(exported)).mode & 0o777).toBe(0o600);

      const scheduled = await inTerminal([launcher, "export", "schedule"], [
        ["Export interval in hours (24 for daily) [24]: ", "\n"],
        ["Start time on this machine (HH:MM) [02:00]: ", "\n"],
        ["Destination (1 for local folder, 2 for S3-compatible bucket) [1]: ", "\n"],
        ["Export folder [", automaticFolder + "\n"],
        ["Archives to keep [7]: ", "\n"],
        ["Archive passphrase (hidden): ", passphrase + "\n"],
        ["Repeat the passphrase (hidden): ", passphrase + "\n"],
      ], terminalOptions);

      passed(scheduled);
      expect(scheduled.output).not.toContain(passphrase);
      const { db, close } = createPostgresMaintenanceDatabase(new URL(parseConfigurationValues(original).DOCUMENT_EXTRACTION_POSTGRES_URL!));

      try {
        const schedule = await db.get<{ encrypted_passphrase: string }>("SELECT encrypted_passphrase FROM installation_export_schedule");

        if (!schedule) throw new Error("The launcher did not save the schedule.");
        expect(schedule.encrypted_passphrase).not.toContain(passphrase);

        await db.run(`UPDATE installation_export_schedule SET configured_at = clock_timestamp() - interval '3 days',
          encrypted_passphrase = 'invalid'`);
        await db.run("UPDATE scheduled_tasks SET next_run_at = clock_timestamp() WHERE name = 'installation-export'");
        const failedDeadline = Date.now() + 15_000;

        while (!await db.get("SELECT 1 FROM installation_export_schedule WHERE last_run_failed")) {
          if (Date.now() >= failedDeadline) throw new Error("The export worker did not record the failure.");
          await Bun.sleep(100);
        }

        for (const diagnostic of ["status", "doctor"]) {
          const health = await command([launcher, diagnostic]);
          passed(health);
          expect(health.output).toContain("scheduled export is overdue");
          expect(health.output).toContain("last scheduled export run failed");
        }

        await db.run("UPDATE installation_export_schedule SET encrypted_passphrase = $1", schedule.encrypted_passphrase);
        await db.run("UPDATE scheduled_tasks SET next_run_at = clock_timestamp() WHERE name = 'installation-export'");
        const deadline = Date.now() + 15_000;

        while (!await db.get("SELECT 1 FROM installation_export_schedule WHERE last_success_at IS NOT NULL AND NOT last_run_failed")) {
          if (Date.now() >= deadline) throw new Error("The scheduled archive did not complete.");
          await Bun.sleep(100);
        }

        const health = await command([launcher, "status"]);
        passed(health);
        expect(health.output).toContain("Scheduled exports: last successful export");
        expect(health.output).not.toContain("scheduled export is overdue");
        expect(health.output).not.toContain("last scheduled export run failed");
        const saved = (await readdir(automaticFolder)).filter((name) => name.endsWith(".dxa"));
        expect(saved).toHaveLength(1);
        scheduledArchive = join(automaticFolder, saved[0]!);
        expect((await stat(scheduledArchive)).mode & 0o777).toBe(0o600);
      } finally {
        await close();
      }
    } finally {
      passed(await command([launcher, "stop"]));
    }

    const restoredRoot = join(temporary, "restored runtime");
    const restoredState = join(temporary, "restored state");
    const restoredConfigDirectory = join(temporary, "restored config");
    const restoredLauncher = join(restoredRoot, "document-extraction");

    const restore = [
      "bash", installerScript, "--archive", archive, "--sha256", checksum,
      "--restore", scheduledArchive, "--install-dir", restoredRoot, "--state-dir", restoredState, "--config-dir", restoredConfigDirectory,
    ];

    const rejected = await inTerminal([...restore, "--non-interactive"], [
      ["Archive passphrase (hidden): ", "incorrect passphrase\n"],
    ], terminalOptions);

    expect(rejected.code).not.toBe(0);
    expect(rejected.output).toContain("The passphrase is wrong or the installation archive was changed.");
    expect(await stat(restoredRoot).catch(() => null)).toBeNull();
    expect(await stat(restoredConfigDirectory).catch(() => null)).toBeNull();
    expect(await stat(restoredState).catch(() => null)).toBeNull();

    try {
      passed(await inTerminal(restore, [
        ["Archive passphrase (hidden): ", passphrase + "\n"],
        ["Choose 1 or 2 [1]: ", "\n"],
        ["Recovery kit output path (Enter for ", "\n"],
        ["Archive passphrase (hidden): ", passphrase + "\n"],
        ["Repeat the passphrase (hidden): ", passphrase + "\n"],
      ], { ...terminalOptions, env: { ...terminalOptions.env, DOCUMENT_EXTRACTION_MACHINE_ID: "restored-machine" } }));

      const restoredConfig = await readFile(join(restoredConfigDirectory, "config.env"), "utf8");
      expect(parseConfigurationValues(restoredConfig).DOCUMENT_EXTRACTION_MACHINE_ID).toBe("restored-machine");
      const restoredDatabase = installerPool(restoredConfig);

      try {
        const workspace = bindPostgresWorkspace(restoredDatabase, workspaceId);
        const saved = await createPostgresWorkspaceModelConfigurationStore(workspace).get();

        expect(saved).not.toBeNull();
        expect(createWorkspaceCredentialVault({ key: modelKey }).decrypt(workspaceId, saved!.credential_ciphertext)).toBe(credential);
      } finally {
        await restoredDatabase.end();
      }

      const details = parseJson(await readFile(join(restoredRoot, "running.json"), "utf8"));

      if (!isJsonObject(details) || !isString(details.origin)) throw new Error("Restored runtime origin is missing.");
      const originalVerification = new URL(installerVerificationLink);
      const verified = await fetch(details.origin + originalVerification.pathname + originalVerification.search, { redirect: "manual" });

      expect(verified.status).toBe(302);

      const signIn = await fetch(details.origin + "/api/auth/sign-in/email", {
        method: "POST", headers: { "content-type": "application/json", origin: details.origin },
        body: JSON.stringify({ email: "installer@example.test", password: "Strong1!" }),
      });

      expect(signIn.ok).toBe(true);
      const sessionCookie = signIn.headers.get("set-cookie")?.split(";")[0];

      if (!sessionCookie) throw new Error("The restored account did not receive a session.");
      const sessionHeaders = new Headers({ cookie: sessionCookie });
      const recoveryKit = join(restoredConfigDirectory, "recovery.dxa");

      expect(await Bun.file(recoveryKit).exists()).toBe(true);
      passed(await command([restoredLauncher, "leave", "--confirm-recovery-kit"]));

      async function recover(label: string, withKit: boolean) {
        const workspaceRoot = join(temporary, label);
        const recoveryRoot = join(workspaceRoot, "app");
        const configurationRoot = join(workspaceRoot, "config");
        const recoveryLauncher = join(recoveryRoot, "document-extraction");

        const questions: [string, string][] = [
          ["Archive passphrase (hidden): ", passphrase + "\n"],
          ["Repeat the passphrase (hidden): ", passphrase + "\n"],
        ];

        const args = ["bash", installerScript, "--archive", archive, "--sha256", checksum, "--recover"];

        if (withKit) args.push(recoveryKit, "--non-interactive");
        args.push("--install-dir", recoveryRoot, "--state-dir", join(workspaceRoot, "state"), "--config-dir", configurationRoot);

        const { env } = terminalOptions;
        const serviceSettings = dataConfigurationValues(parseConfigurationValues(restoredConfig));
        const recoveryMachineId = withKit ? "recovered-with-kit" : "recovered-without-kit";
        const recoveryEnvironment = { ...env, DOCUMENT_EXTRACTION_MACHINE_ID: recoveryMachineId };

        if (!withKit) Object.assign(recoveryEnvironment, serviceSettings);

        const result = await inTerminal(args, [
          ...(withKit ? questions.slice(0, 1) : []),
          ...(withKit ? [] : [["Recovery kit output path (Enter for ", "\n"], ...questions] satisfies [string, string][]),
        ], { ...terminalOptions, env: recoveryEnvironment });

        try {
          passed(result);
          expect(result.output).not.toContain(passphrase);
          const running = parseJson(await readFile(join(recoveryRoot, "running.json"), "utf8"));

          if (!isJsonObject(running) || !isString(running.origin)) throw new Error("Recovered runtime origin is missing.");
          const session = await fetch(running.origin + "/api/auth/get-session", { headers: sessionHeaders });

          expect(session.ok).toBe(true);

          if (withKit) {
            expect(await session.json()).toMatchObject({ user: { email: "installer@example.test" } });
          } else {
            expect(await session.json()).toBeNull();
          }

          const recoveredConfig = await readFile(join(configurationRoot, "config.env"), "utf8");
          expect(parseConfigurationValues(recoveredConfig).DOCUMENT_EXTRACTION_MACHINE_ID).toBe(recoveryMachineId);
          const pool = installerPool(recoveredConfig);

          try {
            const store = createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(pool, workspaceId));
            const model = await store.get();
            const key = Buffer.from(parseConfigurationValues(recoveredConfig).MODEL_CREDENTIAL_KEY!, "hex");
            const vault = createWorkspaceCredentialVault({ key });

            expect(model).not.toBeNull();

            if (withKit) expect(vault.decrypt(workspaceId, model!.credential_ciphertext)).toBe(credential);
            else expect(() => vault.decrypt(workspaceId, model!.credential_ciphertext)).toThrow("Workspace model credentials are unavailable");
          } finally {
            await pool.end();
          }
        } finally {
          if (await Bun.file(recoveryLauncher).exists()) passed(await command([recoveryLauncher, "leave", "--confirm-recovery-kit"]));
        }
      }

      await recover("recover with kit", true);
      await recover("recover without kit", false);
    } finally {
      if (await Bun.file(restoredLauncher).exists()) passed(await command([restoredLauncher, "stop"]));
    }
  }, 180_000);

  test("rejects checksum and download failures without changing the active installation", async () => {
    const before = await readFile(join(root, "installation.json"), "utf8");
    expect((await install(["--sha256", "0".repeat(64)])).code).not.toBe(0);

    const missing = await command([
      "bash",
      installerScript,
      "--repo",
      "document-extraction-installer-test/missing-repository",
      "--install-dir",
      root,
    ]);

    expect(missing.code).not.toBe(0);
    expect(await readFile(join(root, "installation.json"), "utf8")).toBe(before);
  }, 60_000);

  test("does not select or migrate a release whose build fails", async () => {
    const before = await readFile(join(root, "installation.json"), "utf8");
    const broken = join(temporary, "broken-source");
    passed(await command(["mkdir", "-p", broken]));
    passed(await command(["tar", "-xzf", archive, "-C", broken]));
    const manifest = JSON.parse(await readFile(join(broken, "package.json"), "utf8"));
    manifest.scripts.build = "bun -e 'process.exit(42)'";
    await writeFile(join(broken, "package.json"), JSON.stringify(manifest));
    const brokenArchive = join(temporary, "broken.tar.gz");
    passed(await command(["tar", "-czf", brokenArchive, "-C", broken, "."], { COPYFILE_DISABLE: "1" }));
    const hash = new Bun.CryptoHasher("sha256").update(await readFile(brokenArchive)).digest("hex");
    const result = await install(["--archive", brokenArchive, "--sha256", hash]);
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Installation command failed: bun run build");
    expect(await readFile(join(root, "installation.json"), "utf8")).toBe(before);
    expect(await Bun.file(join(root, "upgrade-incomplete.json")).exists()).toBe(false);
  }, 180_000);

  test("detects occupied ports and blocks unsafe old-release startup after migration", async () => {
    const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("occupied") });
    const configFile = join(config, "config.env");
    const saved = await readFile(configFile, "utf8");

    try {
      await writeFile(configFile, saved.replace(/^PORT=.*$/m, `PORT=${occupied.port}`));
      const result = await install(["--no-start"]);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("another application may already use");
      expect(await Bun.file(join(root, "upgrade-incomplete.json")).exists()).toBe(true);
      expect((await command([launcher, "start"])).code).not.toBe(0);
    } finally {
      await writeFile(configFile, saved);
      await occupied.stop(true);
    }

    passed(await install(["--no-start"]));
    expect(await Bun.file(join(root, "upgrade-incomplete.json")).exists()).toBe(false);
    passed(await command([launcher, "start"]));
    passed(await command([launcher, "stop"]));
  }, 180_000);

  test("downloads a fork release and updates using its saved repository without losing private state", async () => {
    const shimDirectory = join(temporary, "download fixture bin");
    const requests = join(temporary, "download requests.txt");
    await mkdir(shimDirectory);
    const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    // Exercise the production HTTPS URL selection unchanged; only curl's transport
    // is replaced. Unknown URLs fail, including an accidental upstream/default repo.
    await writeFile(
      join(shimDirectory, "curl"),
      `#!/bin/sh
set -eu
url=
output=
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://*) url=$1 ;;
    -o) shift; output=$1 ;;
  esac
  shift
done
printf '%s\\n' "$url" >> ${shellQuote(requests)}
case "$url" in
  https://github.com/installer-fixture/public-fork/releases/download/v1.2.3/document-extraction.tar.gz|https://github.com/installer-fixture/public-fork/releases/download/v1.2.4/document-extraction.tar.gz)
    cp ${shellQuote(archive)} "$output" ;;
  https://github.com/installer-fixture/public-fork/releases/download/v1.2.3/document-extraction.tar.gz.sha256|https://github.com/installer-fixture/public-fork/releases/download/v1.2.4/document-extraction.tar.gz.sha256)
    cp ${shellQuote(`${archive}.sha256`)} "$output" ;;
  *) printf 'Unexpected download URL: %s\\n' "$url" >&2; exit 22 ;;
esac
`,
      { mode: 0o700 },
    );
    const environment = { PATH: `${shimDirectory}:${path}` };
    const originalConfig = await readFile(join(config, "config.env"), "utf8");
    passed(
      await command(
        [
          "bash",
          installerScript,
          "--repo",
          "installer-fixture/public-fork",
          "--version",
          "v1.2.3",
          "--install-dir",
          root,
          "--config-dir",
          config,
          "--state-dir",
          state,
          "--no-start",
        ],
        environment,
      ),
    );
    const installed = JSON.parse(await readFile(join(root, "installation.json"), "utf8"));
    expect(installed.repo).toBe("installer-fixture/public-fork");
    expect(installed.version).toBe("v1.2.3");
    passed(await command([launcher, "update", "v1.2.4"], environment));
    const updated = JSON.parse(await readFile(join(root, "installation.json"), "utf8"));
    expect(updated.repo).toBe("installer-fixture/public-fork");
    expect(updated.version).toBe("v1.2.4");
    expect(updated.release).not.toBe(installed.release);
    expect((await readFile(requests, "utf8")).trim().split("\n")).toEqual([
      "https://github.com/installer-fixture/public-fork/releases/download/v1.2.3/document-extraction.tar.gz",
      "https://github.com/installer-fixture/public-fork/releases/download/v1.2.3/document-extraction.tar.gz.sha256",
      "https://github.com/installer-fixture/public-fork/releases/download/v1.2.4/document-extraction.tar.gz",
      "https://github.com/installer-fixture/public-fork/releases/download/v1.2.4/document-extraction.tar.gz.sha256",
    ]);
    passed(await command([launcher, "doctor"]));
    passed(await command([launcher, "stop"]));
    expect(await readFile(join(config, "config.env"), "utf8")).toBe(originalConfig);
    expect(await readFile(join(state, "operator-marker"), "utf8")).toBe("preserve me");
    passed(await command([launcher, "start"]));
    const database = installerPool(originalConfig);

    try {
      expect(await postgresDatabase(database).get('SELECT email FROM "user" WHERE email = $1', "installer@example.test")).toEqual({
        email: "installer@example.test",
      });
    } finally {
      await database.end();
      passed(await command([launcher, "stop"]));
    }
  }, 180_000);
});


async function previousPostgresRelease(fixture: string) {
  const targets = [
    ["darwin-arm64", "aarch64-apple-darwin", "86456c0ed99d2466524eaa074db6580cf7d748b91042e252c83eaca9a9d216e7"],
    ["linux-arm64", "aarch64-unknown-linux-gnu", "6fcf45163aa044fe58597885b0e27c4b1614c53ad088d4d0ebbbfdf5df510eaf"],
    ["linux-x64", "x86_64-unknown-linux-gnu", "53ca01952cb581145e4fb16b6b3b675da345a82879f350707b9f65863a0642f4"],
  ] as const;

  const platform = `${process.platform}-${process.arch}`;
  const target = targets.find(([name]) => name === platform);

  if (!target) throw new Error(`No previous PostgreSQL release asset for ${platform}`);
  const [, suffix, digest] = target;
  const previousAsset = `postgresql-18.7.0-${suffix}.tar.gz`;
  const cached = join(repository, ".local", "service-downloads", previousAsset);
  const asset = join(fixture, previousAsset);
  const source = join(fixture, "source");
  await mkdir(source, { recursive: true });

  if (await Bun.file(cached).exists()) await symlink(cached, asset);
  else passed(await command(["curl", "-fsSL", "--retry", "2", "--max-time", "120",
    `https://github.com/theseus-rs/postgresql-binaries/releases/download/18.7.0/${previousAsset}`, "-o", asset]));

  passed(await command(["tar", "-xzf", archive, "-C", source]));
  const manifest = join(source, SERVICE_ASSET_MANIFEST);
  const checksums = parseJson(await readFile(manifest, "utf8"));
  const currentAsset = `postgresql-19.0.0-${suffix}.tar.gz`;
  const currentDigest = isJsonObject(checksums) ? checksums[currentAsset] : null;

  if (!isJsonObject(checksums) || !isString(currentDigest)) throw new Error("Current PostgreSQL fixture checksum is missing.");

  for (const name of Object.keys(checksums)) {
    if (name.startsWith("rustfs-")) await symlink(resolve(archive, "..", name), join(fixture, name));
  }

  const pins = join(source, "scripts/managedServiceAssets.ts");
  await writeFile(pins, (await readFile(pins, "utf8")).replace("19.0.0", "18.7.0").replace(currentDigest, digest));
  await writeFile(manifest, JSON.stringify({ ...checksums, [previousAsset]: digest }));
  await writeFile(join(source, "release.json"), JSON.stringify({ version: "v18-fixture", revision: "fixture", postgresMajor: 18 }));
  const previousArchive = join(fixture, "document-extraction-18.tar.gz");
  passed(await command(["tar", "-czf", previousArchive, "-C", source, "."]));

  return { previousArchive, sha: new Bun.CryptoHasher("sha256").update(await readFile(previousArchive)).digest("hex") };
}

async function majorUpgradeTransport(fixture: string) {
  const shims = join(fixture, "shims");
  await mkdir(shims);
  await writeFile(join(shims, "curl"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://github.com/installer-fixture/major-upgrade/releases/download/v19-fixture/*) name=$(basename "$1") ;;
    -o) shift; output=$1 ;;
  esac
  shift
done
cp "$FIXTURE_ASSETS/$name" "$output"
`, { mode: 0o700 });
  await writeFile(join(shims, "tar"), `#!/bin/sh
set -eu
/usr/bin/tar "$@"
if [ "$FIXTURE_FAIL_PG_UPGRADE" = 1 ] && [ "$1" = -xzf ]; then
  case "$2" in
    */postgresql-19.0.0-*.tar.gz) cp "$FIXTURE_FAILURE_SCRIPT" "$6/bin/pg_upgrade" ;;
  esac
fi
`, { mode: 0o700 });
  const failure = join(shims, "fail-pg-upgrade");
  await writeFile(failure, `#!/bin/sh
set -eu
data=$3
state=$(dirname "$(dirname "$(dirname "$data")")")
test "$(cat "$data/PG_VERSION")" = 18
test ! -e "$data/postmaster.pid"
test ! -e "$data/../data-before-upgrade"
set -- "$state"/before-postgres-18-to-19-*.dxa
test "$#" = 1
test -s "$1"
echo 'Injected pg_upgrade failure with the original cluster stopped and export present'
exit 42
`, { mode: 0o700 });

  return {
    PATH: `${shims}:${path}`, FIXTURE_ASSETS: resolve(archive, ".."), FIXTURE_FAILURE_SCRIPT: failure, FIXTURE_FAIL_PG_UPGRADE: "0",
  };
}

const upgradeEmail = "postgres-upgrade@example.test";

const upgradeSourceKey = "workspaces/upgrade/jobs/document/source.retained";

async function upgradeFixtureConfiguration(machine: ReturnType<typeof joinPaths>) {
  const environment = parseConfigurationValues(await readFile(join(machine.config, "config.env"), "utf8"));
  const configuration = readLocalConfiguration({ environment: { ...environment, DOCUMENT_EXTRACTION_STATE_DIR: machine.state } });

  if (!configuration.postgresUrl || !configuration.objectStorage) throw new Error("PostgreSQL upgrade fixture services are missing.");

  return { postgresUrl: configuration.postgresUrl, objectStorage: configuration.objectStorage };
}

async function recordPostgresUpgradeData(machine: ReturnType<typeof joinPaths>) {
  const running = JSON.parse(await readFile(join(machine.root, "running.json"), "utf8"));

  const signup = await fetch(running.origin + "/api/auth/sign-up/email", {
    method: "POST", headers: { "content-type": "application/json", origin: running.origin },
    body: JSON.stringify({ email: upgradeEmail, name: "Upgrade Operator", password: "Upgrade-passphrase-123" }),
  });

  expect(signup.ok).toBe(true);
  const { postgresUrl, objectStorage } = await upgradeFixtureConfiguration(machine);
  const connection = createPostgresMaintenanceDatabase(postgresUrl);
  const now = new Date().toISOString();

  try {
    const user = await connection.db.get<{ id: string }>('SELECT id FROM "user" WHERE email = $1', upgradeEmail);
    const storage = await connection.db.get<{ namespace: string }>("SELECT namespace FROM source_storage_installation WHERE singleton = 1");

    if (!user || !storage) throw new Error("Account or Source storage was not initialized.");
    const retainedKey = objectStorage.prefix + storage.namespace + "/" + upgradeSourceKey;

    await installationObjectStore(objectStorage).put({
      key: retainedKey, file: new Blob(["upgrade Source"]), mimeType: "application/pdf",
    });
    await connection.db.transaction(async (db) => {
      await db.run("INSERT INTO workspaces (id, name, created_at, created_by_user_id) VALUES ('upgrade', 'Upgrade Workspace', $1, $2)", now, user.id);
      await db.run("INSERT INTO workspace_memberships VALUES ('upgrade', $1, 'owner', $2)", user.id, now);
      await db.run(`INSERT INTO source_object_manifest (object_key, workspace_id, owner_id, phase, created_at, updated_at)
        VALUES ($1, 'upgrade', 'document', 'linked', $2, $2)`, retainedKey, now);
      await db.run(`INSERT INTO source_files (workspace_id, key, job_id, mime_type, created_at, retained, retained_key)
        VALUES ('upgrade', $1, 'document', 'application/pdf', $2, 1, $3)`, upgradeSourceKey, now, retainedKey);
      await db.run(`INSERT INTO jobs (workspace_id, id, status, source_file_key, source_mime_type, created_at, updated_at)
        VALUES ('upgrade', 'document', 'completed', $1, 'application/pdf', $2, $2)`, upgradeSourceKey, now);
      await db.run(`INSERT INTO job_results (workspace_id, job_id, field_id, status, answer_json, created_at, updated_at)
        VALUES ('upgrade', 'document', 'total', 'answered', '42', $1, $1)`, now);
    });
  } finally {
    await connection.close();
  }
}

async function verifyPostgresUpgradeData(machine: ReturnType<typeof joinPaths>, major: number) {
  const { postgresUrl, objectStorage } = await upgradeFixtureConfiguration(machine);
  const connection = createPostgresMaintenanceDatabase(postgresUrl);

  try {
    const record = await connection.db.get<{ retained_key: string; schema_release: string }>(`
      SELECT u.email, w.name, j.status, r.answer_json, s.retained_key, i.schema_release, i.maintenance,
        current_setting('server_version_num')::int / 10000 AS major
      FROM "user" u
      JOIN workspaces w ON w.created_by_user_id = u.id
      JOIN jobs j ON j.workspace_id = w.id
      JOIN job_results r ON r.workspace_id = w.id AND r.job_id = j.id
      JOIN source_files s ON s.workspace_id = w.id AND s.job_id = j.id
      CROSS JOIN installation_runtime i
      WHERE u.email = $1 AND j.id = 'document' AND r.field_id = 'total'`, upgradeEmail);

    expect(record).toMatchObject({
      email: upgradeEmail, name: "Upgrade Workspace", status: "completed", answer_json: "42", major, maintenance: false,
    });

    if (!record) throw new Error("Upgrade fixture data is missing.");
    const source = await installationObjectStore(objectStorage).open(record.retained_key);
    expect(source.size).toBe(14);

    return record.schema_release;
  } finally {
    await connection.close();
  }
}

test("each interrupted PostgreSQL rename can roll back to the retained cluster and binaries", async () => {
  for (const interruption of [1, 2, 3, 4]) {
    const fixture = join(temporary, `interrupted switch ${interruption}`);

    const paths = {
      data: join(fixture, "data"), postgres: join(fixture, "postgres"),
      oldData: join(fixture, "retained-data"), oldPostgres: join(fixture, "retained-postgres"),
    };

    const newData = join(fixture, "new-data");
    const newPostgres = join(fixture, "new-postgres");

    for (const [directory, version] of [[paths.data, "18"], [paths.postgres, "18"], [newData, "19"], [newPostgres, "19"]] as const) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "version"), version);
    }

    await expect(switchPostgresUpgrade(paths, newData, newPostgres, async (step) => {
      if (step === interruption) throw new Error("Interrupted before the next journal write.");
    })).rejects.toThrow("Interrupted before the next journal write.");
    await rollBackPostgresUpgradeSwitch(paths);
    await rollBackPostgresUpgradeSwitch(paths);
    expect(await readFile(join(paths.data, "version"), "utf8")).toBe("18");
    expect(await readFile(join(paths.postgres, "version"), "utf8")).toBe("18");
    expect(await stat(paths.oldData).catch(() => null)).toBeNull();
    expect(await stat(paths.oldPostgres).catch(() => null)).toBeNull();
  }
});

test("a managed PostgreSQL major update rolls back on failure, restores from export, and retains data until confirmed", async () => {
  const fixture = join(temporary, "major upgrade");
  const machine = joinPaths(fixture, "old");
  const restored = joinPaths(fixture, "restored");
  const peer = joinPaths(fixture, "peer");
  const { previousArchive, sha } = await previousPostgresRelease(fixture);
  const transport = await majorUpgradeTransport(fixture);
  const upgrade = [machine.launcher, "update", "v19-fixture"];
  const finish = [machine.launcher, "update", "--finish-postgres-upgrade"];
  const passphrase = "synthetic-postgres-upgrade-passphrase\n";

  const exportQuestions: [string, string][] = [
    ["Archive passphrase (hidden): ", passphrase], ["Repeat the passphrase (hidden): ", passphrase],
  ];

  const previousData = join(machine.state, "services/postgres/data-before-upgrade");
  const previousBinaries = join(machine.root, "service-binaries/postgres-before-upgrade");
  const metadata = join(machine.root, "installation.json");

  const install18 = (target: ReturnType<typeof joinPaths>) => [
    "bash", installerScript, "--archive", previousArchive, "--sha256", sha, "--repo", "installer-fixture/major-upgrade",
    "--install-dir", target.root, "--config-dir", target.config, "--state-dir", target.state,
  ];

  try {
    passed(await command([...install18(machine), "--non-interactive"], { AUTH_REQUIRE_EMAIL_VERIFICATION: "false" }));
    await recordPostgresUpgradeData(machine);
    const oldRelease = await verifyPostgresUpgradeData(machine, 18);
    const original = await readFile(metadata, "utf8");
    passed(await command([machine.launcher, "stop"]));

    const failed = await joinTerminal(upgrade, exportQuestions, { ...transport, FIXTURE_FAIL_PG_UPGRADE: "1" });
    expect(failed.code).not.toBe(0);
    expect(failed.output).toContain("Injected pg_upgrade failure with the original cluster stopped and export present");
    expect(failed.output).toContain("The previous PostgreSQL cluster, binaries and application release are ready to start.");
    const [backup] = (await readdir(machine.state)).filter((file) => file.endsWith(".dxa"));

    if (!backup) throw new Error("The automatic export is missing.");
    const restoredFrom = join(await realpath(machine.state), backup);
    expect(failed.output).toContain(`Pre-upgrade export: ${restoredFrom}`);
    expect((await stat(restoredFrom)).mode & 0o777).toBe(0o600);
    expect(await readFile(metadata, "utf8")).toBe(original);
    expect(await stat(previousData).catch(() => null)).toBeNull();
    await withPreparedInstallationExport(restoredFrom, passphrase.trim(), async ({ dump }) => {
      const result = await command([
        join(machine.root, "service-binaries/postgres/bin/pg_restore"), "--data-only", "--table=installation_runtime", "--file=-", dump,
      ]);

      passed(result);
      const snapshot = /^COPY public\.installation_runtime \(([^)]+)\) FROM stdin;\n([^\n]+)/m.exec(result.output);
      const columns = snapshot?.[1]?.split(", ") ?? [];
      const row = snapshot?.[2]?.split("\t") ?? [];

      expect(row[columns.indexOf("maintenance")]).toBe("t");
      expect(row[columns.indexOf("maintenance_id")]).toMatch(/^[0-9a-f-]{36}$/);
    });
    passed(await command([machine.launcher, "start"]));
    expect(await verifyPostgresUpgradeData(machine, 18)).toBe(oldRelease);
    passed(await command([machine.launcher, "stop"]));

    passed(await joinTerminal(joinInstallArgs(restored, ["--restore", restoredFrom]), [
      exportQuestions[0]!,
      ["Choose 1 or 2 [1]: ", "\n"],
      ["Recovery kit output path (Enter for ", "\n"],
      ...exportQuestions,
    ]));
    await verifyPostgresUpgradeData(restored, 19);
    passed(await command([restored.launcher, "stop"]));

    passed(await command([machine.launcher, "start"]));
    const address = process.env.INSTALLER_TEST_MACHINE_ADDRESS ?? detectedMachineAddress();

    const issued = await joinTerminal([machine.launcher, "add-machine"], [
      ["Public URL of your load balancer: ", "https://upgrade.example.test\n"],
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", address + "\n"],
    ], await testJoinPort());

    passed(issued);
    const certificate = serviceCertificateFiles(machine.state, "postgres").certificate;
    const oldCertificate = await readFile(certificate);
    passed(await joinTerminal([...install18(peer), "--join", printedJoinCode(issued.output)], [
      ["Load balancer address [", "127.0.0.1\n"],
    ]));
    passed(await command([peer.launcher, "stop"]));
    const earlyPeerUpdate = await command([peer.launcher, "update", "v19-fixture"], transport);
    expect(earlyPeerUpdate.code).not.toBe(0);
    expect(earlyPeerUpdate.output).toContain("Update PostgreSQL on the managed services host to this release");
    passed(await command([peer.launcher, "start"]));
    const peerRuntime = JSON.parse(await readFile(join(peer.root, "running.json"), "utf8"));
    const peerReadiness = new URL("/v1/ready", peerRuntime.origin);
    expect((await fetch(peerReadiness)).status).toBe(200);
    passed(await command([machine.launcher, "stop"]));

    const state = await realpath(machine.state);
    const upgradeJournal = join(machine.root, "postgres-upgrade-incomplete.json");

    await writeFile(upgradeJournal, JSON.stringify({
      state, output: restoredFrom, previousMajor: 18, id: crypto.randomUUID(), releaseSha: checksum, phase: "switching", renamed: 0,
    }));
    await rename(join(state, "services/postgres/data"), previousData);
    expect((await command([machine.launcher, "start"])).output).toContain("A PostgreSQL upgrade was interrupted");
    expect((await command([machine.launcher, "migrate"])).output).toContain("A PostgreSQL upgrade was interrupted");

    const upgraded = await joinTerminal(upgrade, exportQuestions, transport);

    if (upgraded.code !== 0) {
      const log = await readFile(join(machine.state, "services/postgres/postgres.log"), "utf8").catch(() => "");
      upgraded.output += "\n" + log.split("\n").slice(-20).join("\n");
    }

    passed(upgraded);
    expect(await verifyPostgresUpgradeData(machine, 19)).not.toBe(oldRelease);
    expect(await readFile(metadata, "utf8")).not.toBe(original);
    expect(await readFile(certificate)).toEqual(oldCertificate);
    const peerConfig = parseConfigurationValues(await readFile(join(peer.config, "config.env"), "utf8"));
    const { postgresUrl } = await upgradeFixtureConfiguration(machine);
    const database = createPostgresMaintenanceDatabase(postgresUrl);

    try {
      const drained = await database.db.get<{ maintenance_ack: string | null }>(
        "SELECT maintenance_ack FROM machines WHERE id = $1", peerConfig.DOCUMENT_EXTRACTION_MACHINE_ID,
      );

      if (drained) expect(drained.maintenance_ack).toBeTruthy();
    } finally {
      await database.close();
    }

    const stalePeer = await fetch(peerReadiness).catch(() => undefined);
    expect(stalePeer?.status ?? 503).toBe(503);
    passed(await command([peer.launcher, "stop"]));
    passed(await command([peer.launcher, "update", "v19-fixture"], transport));
    expect(await verifyPostgresUpgradeData(peer, 19)).toBe(await verifyPostgresUpgradeData(machine, 19));
    expect((await readFile(join(previousData, "PG_VERSION"), "utf8")).trim()).toBe("18");
    expect(await Bun.file(join(previousBinaries, "bin/postgres")).exists()).toBe(true);
    expect((await command(finish)).code).not.toBe(0);

    const confirmation = "Permanently delete previous PostgreSQL data? [y/N]: ";
    passed(await joinTerminal(finish, [[confirmation, "n\n"]]));
    expect(await Bun.file(join(previousData, "PG_VERSION")).exists()).toBe(true);
    passed(await joinTerminal(finish, [[confirmation, "yes\n"]]));
    expect(await stat(previousData).catch(() => null)).toBeNull();
    expect(await stat(previousBinaries).catch(() => null)).toBeNull();
    expect((await readdir(machine.state)).filter((file) => file.endsWith(".dxa"))).toHaveLength(2);
    await verifyPostgresUpgradeData(machine, 19);
  } finally {
    for (const installed of [peer, machine, restored]) {
      if (await Bun.file(installed.launcher).exists()) await command([installed.launcher, "stop"]);
    }
  }
}, 300_000);

test("installed machines join with managed TLS on a separate interface, admit only joined peers, and revoke on removal", async () => {
  const peer = process.env.INSTALLER_TEST_MACHINE_ADDRESS ?? detectedMachineAddress();

  if (peer === "127.0.0.1") throw new Error("This test requires a non-loopback interface.");

  const fixture = join(temporary, "managed-machine-join");
  const first = joinPaths(fixture, "first");
  const second = joinPaths(fixture, "second");
  const third = joinPaths(fixture, "third");
  const fileJoin = joinPaths(fixture, "file");
  const interrupted = joinPaths(fixture, "interrupted");
  const bundlePath = join(fixture, "join.bundle");
  const publicAddress = "https://documents.example.test";

  try {
    const reservePort = () => Bun.serve({ hostname: peer, port: 0, fetch: () => new Response(null) });
    using postgresListener = reservePort();
    using objectsListener = reservePort();
    const postgresPort = postgresListener.port;
    const objectsPort = objectsListener.port;

    await mkdir(first.state, { recursive: true, mode: 0o700 });

    const settings = await managedServiceSettings(await realpath(first.state), ["postgres", "objects"], {
      postgresPort,
      objectsPort,
    });

    await mkdir(first.config, { recursive: true, mode: 0o700 });
    await writeFile(join(first.config, "config.env"), renderInstallerConfiguration("", {
      ...settings, ...generateInstallationSecrets({}), PORT: "0",
    }), { mode: 0o600 });

    passed(await command(joinInstallArgs(first, ["--non-interactive"])));
    await Promise.all([postgresListener.stop(true), objectsListener.stop(true)]);

    const issued = await joinTerminal([first.launcher, "add-machine"], [
      ["Public URL of your load balancer: ", publicAddress + "\n"],
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    if (issued.code !== 0) {
      for (const [directory, file] of [["postgres", "postgres.log"], ["objects", "rustfs.log"]]) {
        const log = await readFile(join(first.state, "services", directory!, file!), "utf8").catch(() => "");
        issued.output += log.split("\n").slice(-12).join("\n");
      }
    }

    passed(issued);
    const code = printedJoinCode(issued.output);
    expect(issued.output.split("\n").find((line) => line.includes("curl -fsSL"))?.trim()).toEndWith("--join");
    const details = parseJson(Buffer.from(code, "base64url").toString("utf8"));

    if (!isJsonObject(details)) throw new Error("Expected a join code object.");
    expect(Object.keys(details).sort()).toEqual(["address", "fingerprint", "id", "port", "secret", "serviceCaFingerprint"]);
    const firstSettings = parseConfigurationValues(await readFile(join(first.config, "config.env"), "utf8"));
    const pg = managedPostgresNetworkUrl(new URL(firstSettings.DOCUMENT_EXTRACTION_POSTGRES_URL!), peer);
    expect(pg.port).toBe(String(postgresPort));
    expect(new URL(firstSettings.DOCUMENT_EXTRACTION_S3_ENDPOINT!).port).toBe(String(objectsPort));
    pg.searchParams.set("sslrootcert", join(first.state, "tls/services-ca.pem"));
    await expect(checkPostgres(pg)).rejects.toThrow("Could not connect to PostgreSQL");
    const mismatch = Buffer.from(JSON.stringify({ ...details, fingerprint: "0".repeat(64) })).toString("base64url");
    await expect(fetchJoinBundle(mismatch)).rejects.toThrow("fingerprint");

    const installed = await joinTerminal(joinInstallArgs(second, ["--join"]), [
      ["Machine join code (hidden)", code + "\n"],
      ["Load balancer address [", "127.0.0.1\n"],
    ]);

    passed(installed);
    expect(installed.answered).toBe(2);
    expect(installed.output).not.toContain(code);
    expect(installed.output).toMatch(/Add 127\.0\.0\.1:[1-9]\d* to your load balancer/);
    await expect(checkPostgres(pg)).resolves.toBeUndefined();
    await verifyCertificateRenewal(first, peer, pg);
    const rotatedCaFingerprint = await verifyCertificateRotation(first, second, peer, pg);
    await expect(fetchJoinBundle(code)).rejects.toThrow();
    expect(await Bun.file(join(second.state, "tls/services-ca.key")).exists()).toBe(false);
    expect((await command([first.launcher, "leave", "--confirm-recovery-kit"])).output).toContain("Run move-data");

    const interruptedInvitation = await joinTerminal([first.launcher, "add-machine"], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    passed(interruptedInvitation);
    const interruptedCode = printedJoinCode(interruptedInvitation.output);
    const interruptedArgs = joinInstallArgs(interrupted, ["--join", interruptedCode]);
    const cancelled = await joinTerminal(interruptedArgs, [["Load balancer address [", "\x03"]]);
    expect(cancelled.answered).toBe(1);
    expect(cancelled.code).not.toBe(0);
    expect(await readdir(interrupted.state)).toEqual([".pending-machine-join"]);
    expect(await Bun.file(join(interrupted.config, "config.env")).exists()).toBe(false);
    const repeated = await command(interruptedArgs);
    expect(repeated.code).toBe(1);
    expect(repeated.output).toContain("An interrupted machine join was recorded");
    expect(repeated.output).toContain("Request a fresh join code or bundle");
    await expect(fetchJoinBundle(interruptedCode)).rejects.toThrow();
    const interruptedGrant = parseJson(Buffer.from(interruptedCode, "base64url").toString("utf8"));

    if (!isJsonObject(interruptedGrant) || !isString(interruptedGrant.id)) throw new Error("Expected the abandoned join grant ID.");
    passed(await command([first.launcher, "remove-machine", interruptedGrant.id]));

    const forwarded = await joinTerminal([second.launcher, "add-machine"], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    passed(forwarded);
    expect(parseJson(Buffer.from(printedJoinCode(forwarded.output), "base64url").toString("utf8")))
      .toMatchObject({ serviceCaFingerprint: rotatedCaFingerprint });
    passed(await command(joinInstallArgs(third, ["--non-interactive", "--join", printedJoinCode(forwarded.output)])));
    const thirdSettings = parseConfigurationValues(await readFile(join(third.config, "config.env"), "utf8"));
    const status = await command([second.launcher, "status"]);
    passed(status);
    expect(status.output).toContain(thirdSettings.DOCUMENT_EXTRACTION_MACHINE_ID);
    passed(await command([second.launcher, "remove-machine", thirdSettings.DOCUMENT_EXTRACTION_MACHINE_ID!]));
    await expect(checkPostgres(pg)).resolves.toBeUndefined();

    if (!isString(details.id)) throw new Error("Expected the joined machine ID.");
    const machineUrl = postgresMachineUrl(pg, details.id);
    const appSession = createApplicationPostgresPool(machineUrl, firstSettings.BETTER_AUTH_SECRET!, 1);
    const session = createPostgresPool(machineUrl, { max: 1, onIdleError: () => {} });
    const survivor = createPostgresPool(pg, { max: 1 });
    const host = createPostgresMaintenanceDatabase(new URL(firstSettings.DOCUMENT_EXTRACTION_POSTGRES_URL!));

    try {
      const backend = await postgresDatabase(session).get<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      const appBackend = await postgresDatabase(appSession).get<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      if (!backend || !appBackend) throw new Error("Expected both admitted PostgreSQL sessions.");
      const survivingBackend = await postgresDatabase(survivor).get<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      if (!survivingBackend) throw new Error("Expected an unrelated PostgreSQL session.");
      const left = await command([second.launcher, "leave"]);
      passed(left);
      expect(left.output).toMatch(/Closed [1-9][0-9]* PostgreSQL session/);
      expect(left.output).toContain("S3 access keys and installation secrets are still valid");
      expect(await host.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1", backend.pid)).toBeNull();
      expect(await host.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1", appBackend.pid)).toBeNull();
      expect(await host.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1", survivingBackend.pid)).not.toBeNull();
    } finally {
      await Promise.all([appSession.end(), session.end(), survivor.end(), host.close()]);
    }

    await expect(checkPostgres(pg)).rejects.toThrow("Could not connect to PostgreSQL");

    const offline = await joinTerminal([first.launcher, "add-machine", "--file", bundlePath], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
      ["New machine's PostgreSQL source IP address: ", peer + "\n"],
    ]);

    passed(offline);
    const passphrase = /Passphrase: ([A-Za-z0-9_-]+)/.exec(offline.output)?.[1];

    if (!passphrase) throw new Error("Expected an offline join passphrase.");
    await expect(readJoinFile(bundlePath, "wrong passphrase")).rejects.toThrow();
    const opened = await readJoinFile(bundlePath, passphrase);
    expect(opened.bundle.serviceCa).toContain("BEGIN CERTIFICATE");
    expect(opened.bundle.serviceCa).not.toContain("PRIVATE KEY");
    expect(opened.bundle.serviceCaFingerprint).toBe(rotatedCaFingerprint);

    passed(await joinTerminal(joinInstallArgs(fileJoin, ["--non-interactive", "--join-file", bundlePath]), [
      ["Join bundle passphrase: ", passphrase + "\n"],
    ], { DOCUMENT_EXTRACTION_MACHINE_ID: "offline-peer" }));
    const offlineId = parseMachineIdentity("offline-peer").id;
    const database = createPostgresMaintenanceDatabase(new URL(firstSettings.DOCUMENT_EXTRACTION_POSTGRES_URL!));

    try {
      expect(await database.db.get(`SELECT operator_name FROM machines WHERE id = $1`, offlineId)).toEqual({ operator_name: "offline-peer" });
      expect(await useMachineJoin(database.db, {
        id: offlineId, kind: "file", peer: null, secret: opened.secret, now: new Date(),
      })).toBe(false);
      await verifyExpiredJoins(database.db, opened.bundle, first.state);
      passed(await command([fileJoin.launcher, "leave"]));
      expect(await database.db.get(`SELECT revoked_at IS NOT NULL AS revoked, admitted_at IS NOT NULL AS admitted
        FROM machine_joins WHERE id = $1`, offlineId)).toEqual({ revoked: true, admitted: false });
    } finally {
      await database.close();
    }

    expect((await command([first.launcher, "leave"])).output).toContain("current recovery kit");
    passed(await command([first.launcher, "leave", "--confirm-recovery-kit"]));
  } finally {
    for (const machine of [fileJoin, interrupted, third, second, first]) {
      if (await Bun.file(machine.launcher).exists()) await command([machine.launcher, "stop"]);
    }
  }
}, 220_000);

async function verifyCertificateRenewal(first: ReturnType<typeof joinPaths>, peer: string, pg: URL) {
  const config = join(first.config, "config.env");
  const old = await readFile(config, "utf8");
  await appendFile(config, "\nDOCUMENT_EXTRACTION_MACHINE_ADDRESS=192.0.2.123\n");

  try {
    const doctor = await command([first.launcher, "doctor"]);
    expect(doctor.output).toContain("Configured local address is missing: 192.0.2.123");
  } finally {
    await writeFile(config, old);
  }

  const testCa = join(first.state, "tls/services-ca.pem");
  const testKey = join(first.state, "tls/services-ca.key");
  const database = createPostgresMaintenanceDatabase(pg);
  const services = ["postgres", "objects"] as const;
  const certificates = services.map((service) => serviceCertificateFiles(first.state, service));

  async function shortenCertificates() {
    for (const certificate of certificates) {
      const request = join(certificate.directory, "short.csr");
      const extension = join(certificate.directory, "short.conf");
      const replacement = join(certificate.directory, "short.pem");
      await writeFile(extension, `subjectAltName=IP:127.0.0.1,IP:${peer}\nextendedKeyUsage=serverAuth\n`);
      passed(await command(["openssl", "req", "-new", "-key", certificate.key,
        "-subj", "/CN=Certificate renewal fixture", "-out", request]));
      passed(await command(["openssl", "x509", "-req", "-in", request, "-CA", testCa, "-CAkey", testKey,
        "-set_serial", `0x${crypto.randomUUID().replaceAll("-", "")}`, "-days", "5", "-sha256",
        "-extfile", extension, "-out", replacement]));
      await rename(replacement, certificate.certificate);
    }
  }

  async function currentCertificateLifetimes() {
    return Promise.all(certificates.map(async ({ certificate }) =>
      (Date.parse(new X509Certificate(await readFile(certificate)).validTo) - Date.now()) / (24 * 60 * 60_000),
    ));
  }

  try {
    await database.db.run(`
      UPDATE scheduled_tasks SET next_run_at = clock_timestamp() + interval '1 day'
      WHERE name = 'managed-service-certificates'`);
    await shortenCertificates();
    expect((await command([first.launcher, "status"])).output).toContain("TLS certificate expires");
    expect((await command([first.launcher, "doctor"])).output).toContain("TLS certificate expires");
    passed(await command([first.launcher, "start"]));
    expect((await currentCertificateLifetimes()).every((days) => days > 350)).toBe(true);
    await expect(checkPostgres(pg)).resolves.toBeUndefined();

    await shortenCertificates();
    await database.db.run(`
      UPDATE scheduled_tasks SET next_run_at = clock_timestamp()
      WHERE name = 'managed-service-certificates'`);

    for (let attempt = 0; attempt < 60; attempt++) {
      if ((await currentCertificateLifetimes()).every((days) => days > 350)) break;
      await Bun.sleep(200);
    }

    expect((await currentCertificateLifetimes()).every((days) => days > 350)).toBe(true);
    await expect(checkPostgres(pg)).resolves.toBeUndefined();
    passed(await command([first.launcher, "doctor"]));
  } finally {
    await database.close();
  }
}

async function waitForRotationTest<T>(probe: () => Promise<T | false>, description: string): Promise<T> {
  const deadline = Date.now() + 20_000;

  do {
    const value = await probe();

    if (value) return value;
    await Bun.sleep(100);
  } while (Date.now() < deadline);

  throw new Error(`Timed out waiting for ${description}.`);
}

async function interruptRotation(machine: ReturnType<typeof joinPaths>, marker: string, args: string[] = []) {
  const child = Bun.spawn([machine.launcher, "rotate-ca", ...args], {
    cwd: repository,
    env: { HOME: process.env.HOME!, PATH: path, TMPDIR: tmpdir() },
    stdout: "pipe",
    stderr: "pipe",
  });

  const errors = new Response(child.stderr).text();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const timer = setTimeout(() => child.kill("SIGTERM"), 24_000);
  let output = "";

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;
      output += chunk.value;

      if (output.includes(marker)) child.kill("SIGTERM");
    }

    if (!output.includes(marker) || await child.exited !== 143)
      throw new Error(`Could not interrupt CA rotation at ${marker}:\n${output}\n${await errors}`);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
    await reader.cancel();
    await child.exited;
  }
}

async function verifyCertificateRotation(
  first: ReturnType<typeof joinPaths>, second: ReturnType<typeof joinPaths>, peer: string, pg: URL,
) {
  const originalCa = await readFile(servicesCaFile(first.state), "utf8");
  const oldCaPath = join(first.state, "original-ca.pem");
  await writeFile(oldCaPath, originalCa, { mode: 0o600 });
  const originalPg = new URL(pg);
  originalPg.searchParams.set("sslrootcert", oldCaPath);
  const settings = parseConfigurationValues(await readFile(join(first.config, "config.env"), "utf8"));
  const local = readLocalConfiguration({ environment: { ...settings, DOCUMENT_EXTRACTION_STATE_DIR: first.state } });
  requireInstallationSecrets(local);

  if (!local.postgresUrl || !local.objectStorage) throw new Error("Missing managed service test configuration.");
  const storage = local.objectStorage;
  const initialKey = await readFile(join(first.state, "tls/services-ca.key"), "utf8");
  const firstApp = JSON.parse(await readFile(join(first.root, "running.json"), "utf8"));
  const secondApp = JSON.parse(await readFile(join(second.root, "running.json"), "utf8"));
  const apps = [firstApp, secondApp];
  const database = createPostgresMaintenanceDatabase(local.postgresUrl);
  const pool = createApplicationPostgresPool(local.postgresUrl, local.auth.secret, 1);
  const release = Promise.withResolvers<void>();
  let gatewayCalls = 0;

  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    await request.arrayBuffer();
    gatewayCalls += 1;
    await release.promise;

    return Response.json({ choices: [{ message: { content: JSON.stringify({
      results: [{ field_id: "reference", status: "ok", answer: "rotated", confidence: 1, evidence: "Reference" }],
    }) } }] });
  } });

  let traffic: Promise<void> | undefined;
  let stopTraffic = false;
  const errors: string[] = [];

  try {
    await interruptRotation(first, "Waiting for machines to install");
    await waitForRotationTest(async () => (await readFile(servicesCaFile(second.state), "utf8")) !== originalCa, "the overlap bundle");
    await checkPostgres(originalPg);
    await checkS3Bucket(storage, originalCa);

    await interruptRotation(first, "Waiting for machines to restore", ["--abort"]);
    passed(await command([first.launcher, "rotate-ca", "--abort"]));
    expect(await readFile(servicesCaFile(first.state), "utf8")).toBe(originalCa);
    expect(await readFile(servicesCaFile(second.state), "utf8")).toBe(originalCa);
    expect(await readFile(join(first.state, "tls/services-ca.key"), "utf8") === initialKey).toBe(true);
    await checkPostgres(originalPg);
    await checkS3Bucket(storage, originalCa);

    const workspace = "rotation-workspace";
    const user = "rotation-user";
    const apiKey = "rotation-workspace-api-key";
    const template = "rotation-template";
    const timestamp = new Date().toISOString();
    await database.db.run('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $1, $2, true)', user, "rotation@example.test");
    await database.db.run(`
      INSERT INTO workspaces (id, name, created_at, created_by_user_id, api_key_hash) VALUES ($1, $1, $2, $3, $4)
    `, workspace, timestamp, user, createHash("sha256").update(apiKey).digest("hex"));
    await database.db.run("INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'owner', $3)",
      workspace, user, timestamp);
    const store = createPostgresWorkspaceProductStore(bindPostgresWorkspace(pool, workspace));

    try {
      await store.createTemplate({
        templateId: template, name: template, description: template, tags: [], createdAt: timestamp,
        fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
      });
      await store.postgresModelConfiguration.put({
        expectedRevision: null,
        updatedAt: timestamp,
        configuration: {
          gateway_url: `http://127.0.0.1:${gateway.port}/v1`, model_name: "test/rotation",
          credential_ciphertext: createWorkspaceCredentialVault({ key: local.modelCredentialKey }).encrypt(workspace, "test-only"),
          sequential_calls: false, supports_pdf_input: true, supports_structured_output: true,
        },
      });
    } finally {
      await store.close();
    }

    const image = new Blob([Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64",
    )], { type: "image/png" });

    const authorization = `Bearer ${apiKey}`;

    const submit = async (origin: string) => {
      const body = new FormData();
      body.append("document", image, "rotation.png");
      body.append("template_id", template);
      const response = await fetch(origin + "/v1/extract", { method: "POST", body, headers: { authorization } });
      const result = parseJson(await response.text());

      if (!response.ok || !isJsonObject(result) || !isString(result.job_id))
        throw new Error(`Could not submit a job during rotation: ${response.status} ${JSON.stringify(result)}`);

      return result.job_id;
    };

    const job = await submit(secondApp.origin);
    await waitForRotationTest(() => Promise.resolve(gatewayCalls > 0), "the first job to reach the gateway");

    traffic = (async () => {
      while (!stopTraffic) {
        await Promise.all(apps.map(async ({ origin }) => {
          try {
            const [ready, status] = await Promise.all([
              fetch(origin + "/v1/ready"),
              fetch(origin + `/v1/jobs/${job}`, { headers: { authorization } }),
            ]);

            if (!ready.ok || !status.ok) errors.push(`${origin}: readiness ${ready.status}, job ${status.status}`);
            await Promise.all([ready.body?.cancel(), status.body?.cancel()]);
          } catch (error) {
            errors.push(String(error));
          }
        }));
        await Bun.sleep(50);
      }
    })();

    await interruptRotation(first, "Waiting for machines to install");
    const replacement = await database.db.get<{ new_ca: string }>("SELECT new_ca FROM service_ca_rotation");

    if (!replacement) throw new Error("The replacement CA was not published.");
    const fingerprint = new X509Certificate(replacement.new_ca).fingerprint256.replaceAll(":", "").toLowerCase();

    const issued = await joinTerminal([first.launcher, "add-machine"], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    passed(issued);
    const code = printedJoinCode(issued.output);

    expect(parseJson(Buffer.from(code, "base64url").toString("utf8"))).toMatchObject({ serviceCaFingerprint: fingerprint });
    const overlapJoin = await fetchJoinBundle(code);

    expect(overlapJoin.serviceCa).toBe(`${replacement.new_ca.trimEnd()}\n${originalCa}`);
    await revokeMachineJoin(database.db, overlapJoin.id);

    await interruptRotation(first, "Reissuing the managed service certificates");
    const rejected = await command([first.launcher, "rotate-ca", "--abort"]);
    expect(rejected.code).toBe(1);
    expect(rejected.output).toContain("Server certificate reissue has started");

    await interruptRotation(first, "Waiting for machines to verify connections");
    const secondJob = await submit(secondApp.origin);
    release.resolve();
    await interruptRotation(first, "Waiting for machines to remove the old CA");
    passed(await command([first.launcher, "rotate-ca"]));

    for (const jobId of [job, secondJob]) {
      await waitForRotationTest(async () => {
        const row = await database.db.get<{ status: string; completed_attempt: number }>(
          "SELECT status, completed_attempt FROM jobs WHERE id = $1", jobId,
        );

        if (row?.status === "failed") throw new Error(`Job ${jobId} failed during CA rotation.`);

        return row?.status === "completed" && row.completed_attempt === 1;
      }, `job ${jobId} to complete on its first attempt`);
    }

    expect(gatewayCalls).toBe(2);
    expect(errors).toEqual([]);
    expect(await readFile(servicesCaFile(first.state), "utf8")).toBe(replacement.new_ca);
    expect(await readFile(servicesCaFile(second.state), "utf8")).toBe(replacement.new_ca);
    expect(await readFile(join(first.state, "tls/services-ca.key"), "utf8") === initialKey).toBe(false);
    expect(await database.db.get("SELECT phase, old_ca FROM service_ca_rotation")).toEqual({ phase: "complete", old_ca: null });
    await expect(checkPostgres(originalPg)).rejects.toThrow("Could not connect to PostgreSQL");
    await expect(checkS3Bucket(storage, originalCa)).rejects.toThrow("Could not reach the S3 bucket");
    await checkPostgres(pg);
    await checkS3Bucket(storage, replacement.new_ca);

    for (const [index, machine] of [first, second].entries()) {
      const current = JSON.parse(await readFile(join(machine.root, "running.json"), "utf8"));
      expect(current.pid).toBe(apps[index].pid);
    }

    return fingerprint;
  } finally {
    stopTraffic = true;
    release.resolve();
    await traffic;
    await gateway.stop(true);
    await pool.end();
    await database.close();
  }
}

function joinPaths(fixture: string, name: string) {
  const base = join(fixture, name);
  const root = join(base, "app");

  return { root, config: join(base, "config"), state: join(base, "state"), launcher: join(root, "document-extraction") };
}

function joinInstallArgs(machine: ReturnType<typeof joinPaths>, extra: string[]) {
  return [
    "bash", installerScript, "--archive", archive, "--sha256", checksum, "--install-dir", machine.root,
    "--config-dir", machine.config, "--state-dir", machine.state, ...extra,
  ];
}

function joinTerminal(args: string[], steps: [string, string][], extra = {}) {
  return inTerminal(args, steps, {
    cwd: repository,
    env: { HOME: process.env.HOME!, PATH: path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm", ...extra },
    timeout: 100_000,
  });
}

async function testJoinPort() {
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = listener.port;
  await listener.stop(true);

  return { DOCUMENT_EXTRACTION_JOIN_PORT: String(port) };
}

function printedJoinCode(output: string) {
  const code = /Join code \(enter when prompted\): ([A-Za-z0-9_-]+)/.exec(output)?.[1];

  if (!code) throw new Error("Expected an online join code.");

  return code;
}

async function verifyExpiredJoins(
  db: import("../backend/src/postgresConnection").PostgresDatabase,
  original: import("./machineJoinBundle").JoinBundle,
  state: string,
) {
  const now = new Date();
  const id = crypto.randomUUID();
  const issuer = crypto.randomUUID();
  const secret = crypto.randomUUID();

  await issueMachineJoin(db, { id, issuer, kind: "file", secret, peer: null, now });
  expect(await useMachineJoin(db, {
    id, kind: "file", secret, peer: null, now: new Date(now.getTime() + 24 * 60 * 60_000),
  })).toBe(false);
  await revokeMachineJoin(db, id);
  const directory = await mkdtemp(join(state, "expiry-"));

  try {
    let clock = now;
    const tls = await writeJoinCertificate(directory, "127.0.0.1");

    const onlineId = crypto.randomUUID();

    const listener = await openJoinListener({
      db, bundle: { ...original, id: onlineId }, issuer, address: "127.0.0.1", port: 0, ...tls, now: () => clock,
    });

    try {
      clock = new Date(now.getTime() + 30 * 60_000);
      await expect(fetchJoinBundle(listener.code)).rejects.toThrow("expired");
      await Bun.sleep(100);
      await expect(fetchJoinBundle(listener.code)).rejects.toThrow("Could not reach");
    } finally {
      listener.stop();
      await revokeMachineJoin(db, onlineId);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("with external services, a joined peer can back up and issue a join after its issuer leaves", async () => {
  const fixture = join(temporary, "external-machine-join");
  const provider = joinPaths(fixture, "providers");
  const first = joinPaths(fixture, "first");
  const second = joinPaths(fixture, "second");
  const third = joinPaths(fixture, "third");

  try {
    passed(await command(joinInstallArgs(provider, ["--non-interactive"])));
    const providerConfig = parseConfigurationValues(await readFile(join(provider.config, "config.env"), "utf8"));

    const external = Object.fromEntries(Object.entries(providerConfig).filter(([key]) =>
      key.startsWith("DOCUMENT_EXTRACTION_S3_") ||
      ["DOCUMENT_EXTRACTION_POSTGRES_URL", "BETTER_AUTH_SECRET", "MODEL_CREDENTIAL_KEY"].includes(key),
    ));

    passed(await command(joinInstallArgs(first, ["--non-interactive"]), { ...external, DOCUMENT_EXTRACTION_MACHINE_ID: "issuing-machine" }));
    const firstSettings = parseConfigurationValues(await readFile(join(first.config, "config.env"), "utf8"));
    expect(firstSettings.DOCUMENT_EXTRACTION_MACHINE_ID).toBe("issuing-machine");
    passed(await command([first.launcher, "remove-machine", providerConfig.DOCUMENT_EXTRACTION_MACHINE_ID!]));
    const loopback = ["Machine-to-machine address [", "127.0.0.1\n"] satisfies [string, string];
    const loadBalancer = ["Load balancer address [", "127.0.0.1\n"] satisfies [string, string];

    const invitation = await joinTerminal([first.launcher, "add-machine"], [
      ["Public URL of your load balancer: ", "https://documents.example.test\n"], loadBalancer, loopback,
    ], await testJoinPort());

    passed(invitation);
    const codeFile = join(fixture, "join-code");
    await writeFile(codeFile, printedJoinCode(invitation.output), { mode: 0o600 });
    passed(await command(joinInstallArgs(second, ["--non-interactive", "--join-code-file", codeFile]), {
      DOCUMENT_EXTRACTION_LISTEN_ADDRESS: "127.0.0.1", DOCUMENT_EXTRACTION_MACHINE_ID: "mac-studio",
    }));
    const secondSettings = parseConfigurationValues(await readFile(join(second.config, "config.env"), "utf8"));
    expect(secondSettings.DOCUMENT_EXTRACTION_MACHINE_ID).toBe("mac-studio");
    const status = await command([first.launcher, "status"]);
    passed(status);
    expect(status.output).toMatch(/mac-studio\s+http:\/\//);
    passed(await command([second.launcher, "stop"]));

    const foreground = await joinTerminal([second.launcher, "run"], [["LOCAL_RUNTIME_READY ", "\x03"]], {
      DOCUMENT_EXTRACTION_MACHINE_ID: "invalid/override",
    });

    passed(foreground);
    expect(foreground.answered).toBe(1);
    passed(await command([second.launcher, "start"]));
    const installation = readLocalConfiguration({ environment: firstSettings });
    const { postgresUrl, objectStorage } = installation;

    if (!postgresUrl || !objectStorage) throw new Error("The external join fixture is incomplete.");
    const connection = createPostgresMaintenanceDatabase(postgresUrl);

    try {
      const peerBinaries = join(second.root, "service-binaries");
      const major = await postgresServerMajor(connection.db);
      expect(postgresTransferToolDirectory(peerBinaries, major)).toBe(join(peerBinaries, `postgres-${major}`, "bin"));
      const bucket = { ...objectStorage, bucket: "joined-peer-backups" };
      await ensureS3Bucket(bucket);
      await saveExportSchedule(installation, {
        target: { bucket }, intervalSeconds: 60, firstRun: new Date(Date.now() + 60_000), retain: 1,
        passphrase: "joined peer backup fixture",
      });
      passed(await command([first.launcher, "leave"]));
      await connection.db.run("UPDATE scheduled_tasks SET next_run_at = clock_timestamp() WHERE name = 'installation-export'");
      const deadline = Date.now() + 20_000;

      while (Date.now() < deadline && !await connection.db.get("SELECT 1 FROM installation_export_schedule WHERE last_success_at IS NOT NULL")) {
        await Bun.sleep(100);
      }

      expect(await connection.db.get("SELECT 1 FROM installation_export_schedule WHERE last_success_at IS NOT NULL")).not.toBeNull();
      const backupStore = installationObjectStore(bucket);
      const backup = await backupStore.list("document-extraction-exports/").next();
      expect(backup.done).toBe(false);

      if (backup.done) throw new Error("The scheduled export did not publish an archive.");

      const completed = await connection.db.get<{ destination_id: string; last_success_at: Date }>(
        "SELECT destination_id, last_success_at FROM installation_export_schedule",
      );

      if (!completed) throw new Error("The scheduled export was not recorded.");
      const due = new Date(Date.now() - 1_000);
      const id = completed.destination_id;
      const damaged = `document-extraction-exports/${id}/document-extraction-${id}-${due.toISOString().replaceAll(":", "-")}.dxa`;
      const bytes = await backupStore.bytes(backup.value.key);
      await backupStore.put({ key: damaged, file: new Blob([bytes.slice(0, -1)]), mimeType: "application/octet-stream" });
      await connection.db.run("UPDATE scheduled_tasks SET next_run_at = $1 WHERE name = 'installation-export'", due);
      const failureDeadline = Date.now() + 20_000;

      while (Date.now() < failureDeadline && !await connection.db.get("SELECT 1 FROM installation_export_schedule WHERE last_run_failed")) {
        await Bun.sleep(100);
      }

      expect(await connection.db.get("SELECT last_success_at, last_run_failed FROM installation_export_schedule")).toEqual({
        last_success_at: completed.last_success_at, last_run_failed: true,
      });
      expect(await backupStore.bytes(backup.value.key)).toEqual(bytes);
      const client = join(peerBinaries, `postgres-${major}`);
      await rename(client, `${client}-offline`);

      try {
        const unavailable = await command([second.launcher, "status"]);
        passed(unavailable);
        expect(unavailable.output).toContain(`this machine cannot run scheduled exports without PostgreSQL ${major} client tools`);
      } finally {
        await rename(`${client}-offline`, client);
      }
    } finally {
      await connection.close();
    }

    const next = await joinTerminal([second.launcher, "add-machine"], [loopback], await testJoinPort());
    passed(next);
    passed(await command(joinInstallArgs(third, ["--non-interactive", "--join", printedJoinCode(next.output)])));
    expect(await Bun.file(join(third.state, "tls/services-ca.pem")).exists()).toBe(false);
    const running = JSON.parse(await readFile(join(third.root, "running.json"), "utf8"));
    expect((await fetch(`${running.origin}/v1/ready`)).status).toBe(200);
  } finally {
    for (const machine of [third, second, first, provider]) {
      if (await Bun.file(machine.launcher).exists()) await command([machine.launcher, "stop"]);
    }
  }
}, 180_000);


test("startup retries until its overlay address appears", async () => {
  const addresses = ["overlay.machine.test"];
  let checks = 0;
  await waitForMachineAddresses(addresses, 2_000, async (configured) => {
    expect(configured).toEqual(addresses);
    checks += 1;

    return checks === 1 ? addresses : [];
  });
  expect(checks).toBe(2);
});
