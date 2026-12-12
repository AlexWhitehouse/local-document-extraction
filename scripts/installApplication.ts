import { installationMachineId } from "../backend/src/installationRelocation";
import { parseConfigurationValues, renderInstallerConfiguration, writePrivateFile } from "../backend/src/localConfigurationFile";
import { hasFilesystemErrorCode } from "../backend/src/localStatePaths";
import { machineConfigurationEnvironment, readLocalConfiguration, readMachineIdentity, requireInstallationSecrets, type LocalConfiguration } from "../backend/src/localConfiguration";
import { createPostgresMaintenanceDatabase, withPostgresDataOperation } from "../backend/src/postgresConnection";
import { resetPostgresApplicationPassword, verifyKitlessRecovery } from "../backend/src/postgresInstallationRecovery";
import { readInstallationRestoreState, writeInstallationRestoreState } from "../backend/src/installationRestoreState";
import { checkS3Bucket } from "../backend/src/s3Client";
import { sourceObjectDestination } from "../backend/src/s3SourceObjectStore";
import { collectDataConfiguration, createSetupTerminal, generateInstallationSecrets, setupQuestions, shouldPromptForConfiguration } from "./installerConfiguration";
import { prepareInstallationRestore, restoreInstallationData, withPreparedInstallationExport, type PreparedInstallationExport } from "./installationExport";
import { askArchivePassphrase, installRecoveryKitTrust, readInstallationRecoveryKit, writeInstallationRecoveryKit } from "./installationRecovery";
import { installationDataBinaries, prepareScheduledExportTools } from "./installationDataBinaries";
import { configureExportSchedule } from "./scheduledExportSetup";
import { postgresMajorToUpgrade, upgradeManagedPostgres } from "./installationPostgresUpgrade";
import { isJsonObject, isString, parseJson } from "../shared/json";
import { isInstallationSetting } from "../backend/src/localInstallationSettings";
import { canonicalInstallationPath, resolveInstallationDirectories } from "./installationDirectories";
import { requireSupportedPlatform } from "./pdfium";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  symlink,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { managedServiceProcess } from "./managedServiceProcesses";
import { hasPendingMachineJoin, pendingMachineJoinDirectory } from "./pendingMachineJoin";
import {
  applicationEnvironment,
  checkInstallationPrerequisites,
  parseInstallation,
  POSTGRES_UPGRADE_INCOMPLETE_FILE,
  privateDirectory,
  runApplicationCommand,
  runServiceCommand,
  runningInstallation,
  startInstallation,
  stopInstallation,
  UPGRADE_INCOMPLETE_FILE,
  withManagementLock,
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

async function joinRecoveryMessage(root: string, configDirectory: string, state: string) {
  const launcher = join(root, "document-extraction");
  const stop = await exists(launcher) ? `Run ${shellQuote(launcher)} stop first. ` : "";

  return `An interrupted machine join was recorded at ${pendingMachineJoinDirectory(state)}. ${stop}` +
    "Request a fresh join code or bundle from a running machine. If the interrupted machine registered with a custom ID, remove it there before reusing that ID. " +
    "Run the new join command with unused directories, for example: " +
    `--install-dir ${shellQuote(root + "-retry")} --config-dir ${shellQuote(configDirectory + "-retry")} --state-dir ${shellQuote(state + "-retry")}`;
}

async function verifyKitlessServices(configuration: LocalConfiguration) {
  const { postgresUrl, objectStorage } = configuration;

  if (!postgresUrl || !objectStorage) throw new Error("Kitless recovery needs the existing PostgreSQL and object services.");
  const destination = sourceObjectDestination(objectStorage);

  await checkS3Bucket(objectStorage);
  await withPostgresDataOperation(postgresUrl, (db) => verifyKitlessRecovery(db, destination));

  return destination;
}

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
  const options = argumentsMap();
  const restore = options.values.get("--restore");
  const recover = options.values.get("--recover") === "true";
  const kitPath = options.values.get("--recovery-kit");

  if (restore || recover) {
    const terminal = createSetupTerminal();

    try {
      if (restore) {
        const passphrase = await askArchivePassphrase(terminal);

        await withPreparedInstallationExport(resolve(restore), passphrase, (archive) => installPrepared(options, { archive }, terminal));
      } else {
        const kit = kitPath ? await readInstallationRecoveryKit(resolve(kitPath), await askArchivePassphrase(terminal)) : undefined;

        await installPrepared(options, kit ? { kit } : { replaceSecrets: true }, terminal);
      }
    } finally {
      terminal.close();
    }
  } else {
    await installPrepared(options);
  }
}

async function installPrepared(
  { values, required }: ReturnType<typeof argumentsMap>,
  importData?: { archive?: PreparedInstallationExport; kit?: Awaited<ReturnType<typeof readInstallationRecoveryKit>>; replaceSecrets?: boolean },
  terminal?: ReturnType<typeof createSetupTerminal>,
) {
  const source = resolve(required("--source"));
  const joinCode = values.get("--join");
  const joinCodeFile = values.get("--join-code-file");
  const joinPrompt = values.get("--join-prompt") === "true";
  const joinFile = values.get("--join-file");
  const joinMethods = [joinCode, joinCodeFile, joinPrompt, joinFile].filter(Boolean).length;
  const joining = joinMethods > 0;
  const setupMode = values.get("--setup-mode") ?? "auto";
  const noStart = values.get("--no-start") === "true";

  if (joinMethods > 1) throw new Error("Choose one machine join method.");

  if (joining && importData) throw new Error("Choose a machine join, restore or recovery.");

  const { root, configDirectory, state } = await resolveInstallationDirectories({
    root: required("--install-dir"),
    configDirectory: required("--config-dir"),
    state: required("--state-dir"),
    source,
  });

  if (await hasPendingMachineJoin(state)) throw new Error(await joinRecoveryMessage(root, configDirectory, state));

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
      if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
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
    const archive = importData?.archive;
    const configFile = join(configDirectory, "config.env");
    let restoreState = await readInstallationRestoreState(state);

    if (restoreState && (restoreState.archive !== archive?.identity || restoreState.installRoot !== root || restoreState.configFile !== configFile)) {
      throw new Error("Installation restore is incomplete. Rerun the installer with the same --restore archive and directories.");
    }

    if (await hasPendingMachineJoin(state)) throw new Error(await joinRecoveryMessage(root, configDirectory, state));

    if (existingConfig && importData && !restoreState) throw new Error("Use a new config directory for restore or recovery.");

    const interruptedPostgresUpgrade = await exists(join(root, POSTGRES_UPGRADE_INCOMPLETE_FILE));

    if (joining && (await exists(join(root, "installation.json")) || (await exists(state) && (await readdir(state)).length)))
      throw new Error("Joining requires fresh installation, config and state directories.");

    const oldConfig = existingConfig ? parseConfigurationValues(await readFile(join(configDirectory, "config.env"), "utf8")) : {};
    const oldServiceState = oldConfig.DOCUMENT_EXTRACTION_SERVICE_STATE_DIR || state;

    const oldServices = (oldConfig.DOCUMENT_EXTRACTION_MANAGED_SERVICES ?? "postgres,objects").split(",");

    const servicesRunning = (["postgres", "objects"] as const).some(
      (service) => oldServices.includes(service) && managedServiceProcess(oldServiceState, service),
    );

    if ((await runningInstallation(root) && restoreState?.phase !== "verified") || (!importData && servicesRunning && !interruptedPostgresUpgrade))
      throw new Error(`Stop the installed application before upgrading: ${join(root, "document-extraction")} stop`);
    const metadataPath = join(root, "installation.json");

    const previous = existingConfig && await exists(metadataPath)
      ? parseInstallation(await readFile(metadataPath, "utf8"))
      : undefined;

    const machine = !joining && !importData && !existingConfig && setupMode === "non-interactive"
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

    async function publishLauncher() {
      const launcher = `#!/bin/sh\nexec ${shellQuote(bun)} --no-env-file ${shellQuote(join(release, "scripts/manageInstallation.ts"))} ${shellQuote(root)} "$@"\n`;
      await writePrivateFile(metadataPath, `${JSON.stringify(installation, null, 2)}\n`);
      await writePrivateFile(join(root, "document-extraction"), launcher, { mode: 0o700 });
    }

    let migrationStarted = false;
    let serviceConfiguration: LocalConfiguration | undefined;
    let joinStarted = false;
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
        const pending = pendingMachineJoinDirectory(state);
        await mkdir(pending, { mode: 0o700 });
        joinStarted = true;

        const temporaryCode = joinCode ? join(pending, "legacy-join-code") : null;

        if (temporaryCode) {
          console.warn("Deprecated: use --join for a hidden prompt or --join-code-file PATH.");
          await writePrivateFile(temporaryCode, joinCode!);
        }

        try {
          const method = joinFile ? "file" : joinPrompt ? "online-prompt" : "online-file";

          const setup = spawnSync(bun, [
            "--no-env-file", join(release, "scripts/installMachineJoin.ts"), installation.configFile, state, installation.sha256,
            setupMode, method, joinFile || joinCodeFile || temporaryCode || "",
          ], { cwd: release, env: applicationEnvironment(installation), stdio: "inherit" });

          if (setup.status !== 0) throw new Error("Machine join did not complete.");
        } finally {
          if (temporaryCode) await rm(temporaryCode, { force: true });
        }
      } else if (importData && !existingConfig) {
        const { archive, kit, replaceSecrets } = importData;
        const environment = machineConfigurationEnvironment();

        const recovered = kit && await installRecoveryKitTrust(kit, state);

        const data = recovered ?? await collectDataConfiguration({
          state, environment, prompt: terminal, prefix: archive?.metadata.prefix, remoteOnly: replaceSecrets,
        });

        const secrets = archive ? {
          BETTER_AUTH_SECRET: archive.metadata.authSecret,
          MODEL_CREDENTIAL_KEY: archive.metadata.modelCredentialKey,
          DOCUMENT_EXTRACTION_S3_PREFIX: archive.metadata.prefix,
        } : recovered ?? generateInstallationSecrets({});

        const settings = { ...data, ...secrets };

        if (environment.HOST !== undefined) Object.assign(settings, { HOST: environment.HOST });

        if (environment.PORT !== undefined) Object.assign(settings, { PORT: environment.PORT });

        if (replaceSecrets) await verifyKitlessServices(readLocalConfiguration({ environment: settings }));

        if (archive && !restoreState) {
          restoreState = { archive: archive.identity, configFile, installRoot: root, phase: "pending" };
          await writeInstallationRestoreState(state, restoreState);
        }

        await writePrivateFile(installation.configFile, renderInstallerConfiguration(
          await readFile(join(release, ".env.example"), "utf8"), settings,
        ));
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
          const identity = previous ? undefined : readMachineIdentity();
          const id = identity?.name ?? identity?.id ?? await installationMachineId(installation.configFile);

          await writePrivateFile(installation.configFile, `${sourceSettings.trimEnd()}
DOCUMENT_EXTRACTION_MACHINE_ID=${id}
`);
        }
      }

      checkInstallationPrerequisites(installation);

      const environment = parseConfigurationValues(await readFile(installation.configFile, "utf8"));
      const dataConfiguration = readLocalConfiguration({ environment: { ...applicationEnvironment(installation), ...environment, DOCUMENT_EXTRACTION_STATE_DIR: state } });

      requireInstallationSecrets(dataConfiguration);
      const { postgresUrl } = dataConfiguration;

      if (!postgresUrl) throw new Error("PostgreSQL must be configured.");

      if (archive && restoreState) {
        if (!dataConfiguration.objectStorage) throw new Error("Restore requires object storage.");

        const destination = new Bun.CryptoHasher("sha256").update(JSON.stringify([
          postgresUrl.href, sourceObjectDestination(dataConfiguration.objectStorage),
        ])).digest("hex");

        if (restoreState.destination && restoreState.destination !== destination) {
          throw new Error("Restore the saved destination configuration before resuming this archive.");
        }

        restoreState.destination = destination;
        await writeInstallationRestoreState(state, restoreState);
      }

      const releaseMetadataPath = join(release, "release.json");
      const suppliedAssets = values.get("--service-assets");
      const assetsDirectory = suppliedAssets ? resolve(suppliedAssets) : undefined;
      let releaseUrl = values.get("--release-url");

      if (releaseUrl && installation.version === "latest") {
        const metadata = parseJson(await Bun.file(releaseMetadataPath).text());

        if (isJsonObject(metadata) && isString(metadata.version) && /^[A-Za-z0-9_.-]+$/.test(metadata.version))
          releaseUrl = `https://github.com/${installation.repo}/releases/download/${metadata.version}`;
      }

      if (!joining && !provisioned) {
        const previousMajor = await postgresMajorToUpgrade(installation, dataConfiguration, releaseMetadataPath);

        if (previousMajor !== undefined) {
          if (!interruptedPostgresUpgrade && await exists(upgradeMarker)) throw new Error("Resolve the incomplete installation update before upgrading PostgreSQL.");
          await upgradeManagedPostgres({ installation, configuration: dataConfiguration, previousMajor, assetsDirectory, releaseUrl });
          migrationStarted = true;
          serviceConfiguration = dataConfiguration;
        }

        runServiceCommand(installation, "install", [
          assetsDirectory ?? "",
          releaseUrl ?? "",
        ]);
        let backup: string | undefined;

        if (previousMajor === undefined && !importData && (await readdir(state)).length) {
          backup = join(root, "backups", `before-${identity}`);
          await privateDirectory(dirname(backup));
          await cp(state, backup, { recursive: true, errorOnExist: true, force: false });
          await chmod(backup, 0o700);
          console.log(`Pre-migration backup: ${backup}`);
        }

        if (previousMajor === undefined) {
          await writePrivateFile(upgradeMarker, `${JSON.stringify({ release, backup, state })}\n`);
          migrationStarted = true;
          serviceConfiguration = dataConfiguration;
        }

        runServiceCommand(installation, "start");

        if (archive && restoreState) {
          const binaries = await installationDataBinaries(installation, ["postgres"], values.get("--service-assets") || undefined, releaseUrl);

          await withPostgresDataOperation(postgresUrl, async (db) => {
            const phase = await prepareInstallationRestore(archive, dataConfiguration, db);

            if (phase === "pending") runApplicationCommand(installation, "backend/src/migrate.ts", [archive.identity]);

            if (phase !== "verified") await restoreInstallationData(archive, dataConfiguration, binaries, db);
          });
          restoreState.phase = "verified";
          await writeInstallationRestoreState(state, restoreState);
        } else if (previousMajor === undefined) {
          if (importData) {
            const database = createPostgresMaintenanceDatabase(postgresUrl);

            try {
              if (!(await database.db.get(`SELECT s.namespace FROM source_storage_installation s
                WHERE s.singleton = 1 AND NOT EXISTS (SELECT 1 FROM installation_runtime r WHERE to_jsonb(r)->>'retired_at' IS NOT NULL)`))) {
                throw new Error("The supplied services do not contain an existing installation.");
              }
            } finally {
              await database.close();
            }
          }

          runApplicationCommand(installation, "backend/src/migrate.ts");

          if (importData?.replaceSecrets) {
            const destination = await verifyKitlessServices(dataConfiguration);

            await withPostgresDataOperation(postgresUrl, () =>
              resetPostgresApplicationPassword(postgresUrl, dataConfiguration.auth.secret, destination));
          }
        }
      }

      if (joining) {
        await prepareScheduledExportTools(dataConfiguration, { assetsDirectory, releaseUrl }).catch(() => {
          console.warn("PostgreSQL client tools could not be prepared. Check scheduled export capability with document-extraction status.");
        });
      }

      const configurationText = await readFile(installation.configFile, "utf8");

      const machineConfiguration = configurationText.split("\n").filter((line) => {
        const name = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line)?.[1];

        return !name || !isInstallationSetting(name) || (provisioned && name === "BETTER_AUTH_URL");
      }).join("\n");

      if (machineConfiguration !== configurationText) await writePrivateFile(installation.configFile, machineConfiguration);

      // Make stop available before the first joined process can be launched.
      if (joining) await publishLauncher();
      const running = provisioned && noStart ? undefined : await startInstallation(installation);

      if (!joining && !provisioned && !existingConfig && shouldPromptForConfiguration(values.get("--setup-mode"))) {
        const kitPrompt = terminal ?? createSetupTerminal();
        const database = createPostgresMaintenanceDatabase(postgresUrl);

        try {
          if (!importData && dataConfiguration.managedServices.length === 2 &&
              await setupQuestions(kitPrompt).yesNo("Schedule daily exports to a local folder?")) {
            await configureExportSchedule(dataConfiguration, kitPrompt, `${root}-exports`, true);
          }

          await writeInstallationRecoveryKit({
            db: database.db, prompt: kitPrompt, defaultPath: join(configDirectory, "recovery.dxa"),
            environment: { DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: state, ...environment },
          });
        } finally {
          if (!terminal) kitPrompt.close();
          await database.close();
        }
      } else if (!joining && !provisioned && !existingConfig) {
        console.log("Create a recovery kit with document-extraction recovery-kit.");
      }

      if (noStart && running) {
        await stopInstallation(root, dataConfiguration.serviceStateDirectory, importData?.kit ? [] : dataConfiguration.managedServices);
      }

      if (!joining) await publishLauncher();
      await rm(upgradeMarker, { force: true });

      if (joining) await rm(pendingMachineJoinDirectory(state), { recursive: true, force: true });

      if (archive) await rm(join(state, "restore-incomplete.json"), { force: true });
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
        await stopInstallation(
          root, serviceConfiguration?.serviceStateDirectory, importData?.kit ? [] : serviceConfiguration?.managedServices,
        ).catch(() => undefined);
        console.error(archive
          ? "Restore did not complete. Rerun the installer with the same --restore archive, passphrase and directories."
          : `Installation did not complete after migration began. State was preserved; no automatic rollback was attempted. Inspect ${upgradeMarker} and the private backup before recovery. Retry the installation after resolving the error.`);
      } else if (!complete && joinStarted) {
        await stopInstallation(root).catch(() => undefined);
        console.error(await joinRecoveryMessage(root, configDirectory, state));
      } else if (!complete) {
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
