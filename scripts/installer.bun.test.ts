import { isJsonObject, isString, parseJson } from "../shared/json";
import { bindPostgresWorkspace, createApplicationPostgresPool, createPostgresMaintenanceDatabase, postgresDatabase } from "../backend/src/postgresConnection";
import { beforeAll, describe, expect, test } from "bun:test";
import { dataConfigurationValues, parseConfigurationValues, renderInstallerConfiguration } from "../backend/src/localConfigurationFile";
import { requireSupportedPlatform } from "./pdfium";
import { installManagedBinaries, packageManagedServices, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import { managedServiceSettings } from "./managedServices";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createLocalWorkspaceControl } from "../backend/src/localWorkspaceControl";
import { createPostgresWorkspaceModelConfigurationStore } from "../backend/src/workspaceModelConfigurationStore";
import { createWorkspaceCredentialVault } from "../backend/src/workspaceModelConfiguration";
import { inTerminal, joinPaths, passed, pipeInstaller, repository, useInstallerRelease } from "./installerTestSupport";

function installerPool(configuration: string) {
  const values = parseConfigurationValues(configuration);

  return createApplicationPostgresPool(new URL(values.DOCUMENT_EXTRACTION_POSTGRES_URL!), values.BETTER_AUTH_SECRET!, 1);
}

const installer = useInstallerRelease({
  beforeCleanup: async () => {
    if (launcher && (await Bun.file(launcher).exists())) await command([launcher, "stop"]);
  },
});

const { command, joinInstallArgs } = installer;

let temporary: string;

let archive: string;

let checksum: string;

let installerScript: string;

let root: string;

let state: string;

let config: string;

let launcher: string;

let installerVerificationLink: string;

beforeAll(() => {
  ({ temporary, archive, checksum, installerScript } = installer);
  root = join(temporary, "application with spaces");
  config = join(temporary, "configuration with spaces");
  state = join(temporary, "state with spaces");
  launcher = join(root, "document-extraction");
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
      config,
      "--state-dir",
      state,
      ...extra,
    ],
    environment,
  );
}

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
    const result = await command(["bash", installerScript], { PATH: `${mock}:${installer.path}` });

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
    installer.path = `${join(metadata.bun, "..")}:/usr/bin:/bin:/usr/sbin:/sbin`;
    const pinned = JSON.parse(await readFile(join(repository, "package.json"), "utf8")).packageManager.slice(4);
    expect((await command([metadata.bun, "--version"])).output.trim()).toBe(pinned);
    passed(await command([metadata.bun, "run", "--cwd", metadata.release, "typecheck"]));
    passed(await command([metadata.bun, "run", "--cwd", metadata.release, "lint"]));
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
          env: { PATH: installer.path, PORT: "invalid", DOCUMENT_EXTRACTION_MACHINE_ID: "vm-provisioned-test" },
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
      passed(await command([process.execPath, "--no-env-file", stopScript], { PATH: `${shimDirectory}:${installer.path}` }));
      expect(await Bun.file(signalled).exists()).toBe(true);
      expect(Number(await readFile(observations, "utf8"))).toBeGreaterThanOrEqual(2);
      expect(await child.exited).toBe(0);
      expect(await Bun.file(join(fixture, "running.json")).exists()).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 15_000);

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
      env: { HOME: process.env.HOME!, PATH: installer.path, TMPDIR: tmpdir(), PORT: "0", TERM: "xterm" },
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
    const environment = { PATH: `${shimDirectory}:${installer.path}` };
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
