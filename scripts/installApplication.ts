import { isJsonObject, isString, parseJson } from "../shared/json";
import { isInstallationSetting } from "../backend/src/localInstallationSettings";
import { machineConfigurationEnvironment, readLocalConfiguration } from "../backend/src/localConfiguration";
import { canonicalInstallationPath, resolveInstallationDirectories } from "./installationDirectories";
import { requireSupportedPlatform } from "./pdfium";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  open,
  readFile,
  readdir,
  rm,
  symlink,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { managedServiceProcess } from "./managedServiceProcesses";
import {
  applicationEnvironment,
  checkInstallationPrerequisites,
  hasSystemErrorCode,
  parseInstallation,
  privateDirectory,
  runApplicationCommand,
  runServiceCommand,
  runningInstallation,
  startInstallation,
  stopInstallation,
  UPGRADE_INCOMPLETE_FILE,
  withManagementLock,
  writePrivateFile,
  type Installation,
} from "./manageInstallation";

function argumentsMap() {
  const entries = process.argv.slice(2);
  const values = new Map<string, string>();

  for (let index = 0; index < entries.length; index += 2) values.set(entries[index]!, entries[index + 1]!);

  const required = (key: string) => {
    const value = values.get(key);

    if (!value) throw new Error(`Missing ${key}`);

    return value;
  };

  return { values, required };
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const exists = async (path: string) => Boolean(await lstat(path).catch(() => null));

async function ensureArchiveSafe(directory: string) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (
      item.name === "node_modules" ||
      item.name === ".local" ||
      item.name === ".git" ||
      item.name === ".env" ||
      (item.name.startsWith(".env.") && item.name !== ".env.example")
    ) {
      throw new Error("Release archive contains local state, dependencies, or private configuration.");
    }

    if (item.isSymbolicLink()) throw new Error("Release archives must not contain symbolic links.");

    if (item.isDirectory()) await ensureArchiveSafe(join(directory, item.name));
  }
}

async function install() {
  const { values, required } = argumentsMap();
  const source = resolve(required("--source"));
  const joinCode = values.get("--join");
  const joinFile = values.get("--join-file");
  const joining = Boolean(joinCode || joinFile);
  const setupMode = values.get("--setup-mode") ?? "auto";
  const noStart = values.get("--no-start") === "true";

  const { root, configDirectory, state } = await resolveInstallationDirectories({
    root: required("--install-dir"),
    configDirectory: required("--config-dir"),
    state: required("--state-dir"),
    source,
  });

  for (const ownedPath of [
    join(root, "runtimes"),
    join(root, "releases"),
    join(root, "backups"),
    join(root, "service-binaries"),
    join(configDirectory, "config.env"),
  ]) {
    if ((await lstat(ownedPath).catch(() => null))?.isSymbolicLink())
      throw new Error("Installer-managed files and directories must not be symbolic links.");
  }

  const existingConfig = await lstat(join(configDirectory, "config.env")).catch(() => null);

  if (joining && existingConfig) throw new Error("Joining requires fresh installation, config and state directories.");

  if (existingConfig && !existingConfig.isFile()) throw new Error("Existing config.env must be a regular file.");

  for (const marker of ["data/better-auth-secret", "secrets/model-gateway.key"]) {
    const legacySecret = await lstat(join(state, marker)).catch((error) => {
      if (!hasSystemErrorCode(error, "ENOENT")) throw error;
    });

    if (legacySecret) {
      throw new Error(
        "This state directory belongs to an older installation that cannot be upgraded. Run a fresh install with new directories for --state-dir, --config-dir, and --install-dir.",
      );
    }
  }

  const releases = join(root, "releases");
  const upgradeMarker = join(root, UPGRADE_INCOMPLETE_FILE);
  await ensureArchiveSafe(source);
  await withManagementLock(root, async () => {
    if (joining && (await exists(join(root, "installation.json")) || (await exists(state) && (await readdir(state)).length)))
      throw new Error("Joining requires fresh installation, config and state directories.");

    if (await runningInstallation(root) || managedServiceProcess(state, "postgres") || managedServiceProcess(state, "objects"))
      throw new Error(`Stop the installed application before upgrading: ${join(root, "document-extraction")} stop`);
    const metadataPath = join(root, "installation.json");

    const previous = existingConfig && await exists(metadataPath)
      ? parseInstallation(await readFile(metadataPath, "utf8"))
      : undefined;

    const machine = !joining && !existingConfig && setupMode === "non-interactive"
      ? readLocalConfiguration({ environment: machineConfigurationEnvironment() })
      : undefined;

    const provisioned = Boolean(previous?.provisioned || (
      machine?.remoteServices && machine.auth.baseURL && machine.auth.secret && machine.modelCredentialKey
    ));

    const packageJson = parseJson(await readFile(join(source, "package.json"), "utf8"));

    if (!isJsonObject(packageJson) || !isString(packageJson.packageManager))
      throw new Error("Release packageManager pin is missing.");
    const bunVersion = packageJson.packageManager.replace(/^bun@/, "");
    const runtimeBin = join(root, "runtimes", `bun-${bunVersion}`, "bin");

    if ((await canonicalInstallationPath(runtimeBin)) !== runtimeBin)
      throw new Error("The application runtime directory must not contain symbolic links.");
    await privateDirectory(runtimeBin);
    const bun = join(runtimeBin, "bun");

    if (!(await exists(bun))) {
      await copyFile(required("--bun"), bun);
      await chmod(bun, 0o700);
    }

    const runtimeVersion = spawnSync(bun, ["--version"], { encoding: "utf8" });

    if (runtimeVersion.status !== 0 || runtimeVersion.stdout.trim() !== bunVersion)
      throw new Error("Application-owned Bun does not match the packageManager pin.");

    if (!(await exists(join(runtimeBin, "bunx")))) await symlink("bun", join(runtimeBin, "bunx"));
    const identity = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${required("--sha256").slice(0, 12)}-${crypto.randomUUID().slice(0, 8)}`;
    const release = join(releases, identity);
    await privateDirectory(releases);
    await cp(source, release, { recursive: true, errorOnExist: true, force: false });
    await chmod(release, 0o700);

    const installation: Installation = {
      root,
      release,
      bun,
      configFile: join(configDirectory, "config.env"),
      state,
      repo: required("--repo"),
      version: required("--version"),
      sha256: required("--sha256"),
    };

    if (provisioned) installation.provisioned = true;

    let migrationStarted = false;
    let complete = false;

    try {
      const dependencyEnvironment = {
        ...process.env,
        PATH: `${runtimeBin}${sep === "/" ? ":" : ";"}${process.env.PATH || ""}`,
      };

      const lockBefore = await Bun.file(join(release, "bun.lock")).text();

      for (const args of [
        ["install", "--frozen-lockfile"],
        ["run", "build"],
      ]) {
        const result = spawnSync(bun, args, { cwd: release, env: dependencyEnvironment, stdio: "inherit" });

        if (result.status !== 0) throw new Error(`Installation command failed: bun ${args.join(" ")}`);
      }

      if ((await Bun.file(join(release, "bun.lock")).text()) !== lockBefore)
        throw new Error("Dependency installation changed the frozen lockfile.");
      await privateDirectory(configDirectory);
      await privateDirectory(state);

      if (joining) {
        const setup = spawnSync(bun, [
          "--no-env-file", join(release, "scripts/installMachineJoin.ts"), installation.configFile, state, installation.sha256,
          setupMode, joinFile ? "file" : "online", joinFile || joinCode || "",
        ], { cwd: release, env: applicationEnvironment(installation), stdio: "inherit" });

        if (setup.status !== 0) throw new Error("Machine join did not complete.");
      } else if (!(await exists(installation.configFile))) {
        const setup = spawnSync(bun, [
          "--no-env-file", join(release, "scripts/installSetup.ts"), installation.configFile, state,
          setupMode, ...(provisioned ? ["provisioned"] : []),
        ], { cwd: release, stdio: "inherit" });

        if (setup.status !== 0) throw new Error("First-time setup did not complete.");
      } else {
        console.log("Keeping existing config.env; setup questions are skipped on upgrades.");
      }

      const configuration = await open(installation.configFile, constants.O_RDONLY | constants.O_NOFOLLOW);

      try {
        if (!(await configuration.stat()).isFile()) throw new Error("Existing config.env must be a regular file.");
        await configuration.chmod(0o600);
      } finally {
        await configuration.close();
      }

      if (!joining && !provisioned) {
        const sourceSettings = await readFile(installation.configFile, "utf8");

        if (!/^DOCUMENT_EXTRACTION_MACHINE_ID=/m.test(sourceSettings)) {
          await writePrivateFile(installation.configFile, `${sourceSettings.trimEnd()}
DOCUMENT_EXTRACTION_MACHINE_ID=${crypto.randomUUID()}
`);
        }
      }

      checkInstallationPrerequisites(installation);

      if (!joining && !provisioned) {
        let releaseUrl = values.get("--release-url");

        if (releaseUrl && installation.version === "latest") {
          const metadata = parseJson(await Bun.file(join(release, "release.json")).text());

          if (isJsonObject(metadata) && isString(metadata.version) && /^[A-Za-z0-9_.-]+$/.test(metadata.version))
            releaseUrl = `https://github.com/${installation.repo}/releases/download/${metadata.version}`;
        }

        runServiceCommand(installation, "install", [
          values.get("--service-assets") ? resolve(values.get("--service-assets")!) : "",
          releaseUrl ?? "",
        ]);
        let backup: string | undefined;

        if ((await readdir(state)).length) {
          backup = join(root, "backups", `before-${identity}`);
          await privateDirectory(dirname(backup));
          await cp(state, backup, { recursive: true, errorOnExist: true, force: false });
          await chmod(backup, 0o700);
          console.log(`Pre-migration backup: ${backup}`);
        }

        await writePrivateFile(upgradeMarker, `${JSON.stringify({ release, backup, state })}\n`);
        migrationStarted = true;
        runServiceCommand(installation, "start");
        runApplicationCommand(installation, "backend/src/migrate.ts");
      }

      const configurationText = await readFile(installation.configFile, "utf8");

      const machineConfiguration = configurationText.split("\n").filter((line) => {
        const name = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1];

        return !name || !isInstallationSetting(name) || (provisioned && name === "BETTER_AUTH_URL");
      }).join("\n");

      if (machineConfiguration !== configurationText) await writePrivateFile(installation.configFile, machineConfiguration);
      const running = provisioned && noStart ? undefined : await startInstallation(installation);

      if (noStart && running) await stopInstallation(root, state);
      const launcher = `#!/bin/sh\nexec ${shellQuote(bun)} --no-env-file ${shellQuote(join(release, "scripts/manageInstallation.ts"))} ${shellQuote(root)} "$@"\n`;
      await writePrivateFile(metadataPath, `${JSON.stringify(installation, null, 2)}\n`);
      await writePrivateFile(join(root, "document-extraction"), launcher, 0o700);
      await rm(upgradeMarker, { force: true });
      complete = true;

      if (joining && running) console.log(`Add ${new URL(running.origin).host} to your load balancer.`);

      const result = provisioned && !running
        ? "Installation provisioned (stopped)"
        : `Installation verified${noStart ? " (stopped)" : `: ${running?.origin}`}`;

      console.log(
        `\n${result}\nLauncher: ${join(root, "document-extraction")}\nConfig: ${installation.configFile}\nState: ${state}\nFor local account verification: ${shellQuote(join(root, "document-extraction"))} mail\nOptional PATH for this shell: export PATH=${shellQuote(root)}:"$PATH"`,
      );
    } finally {
      if (!complete && migrationStarted) {
        await stopInstallation(root, state).catch(() => undefined);
        console.error(
          `Installation did not complete after migration began. State was preserved; no automatic rollback was attempted. Inspect ${upgradeMarker} and the private backup before recovery. Retry the installation after resolving the error.`,
        );
      } else if (!complete) {
        if (joining) {
          await stopInstallation(root, state).catch(() => undefined);
          await rm(installation.configFile, { force: true });
          await rm(join(state, "tls"), { force: true, recursive: true });
        }

        if (provisioned && !existingConfig) await rm(installation.configFile, { force: true });
        await rm(release, { recursive: true, force: true });
      }
    }
  });
}

try {
  requireSupportedPlatform(process.platform, process.arch);
  await install();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
