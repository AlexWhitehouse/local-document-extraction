import { readLocalConfiguration, type ManagedService } from "../backend/src/localConfiguration";
import { dataConfigurationValues, parseConfigurationValues, writePrivateFile } from "../backend/src/localConfigurationFile";

export { writePrivateFile } from "../backend/src/localConfigurationFile";

import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants, existsSync, readFileSync } from "node:fs";
import { ensureServicesCa } from "../backend/src/managedServiceCertificates";
import { chmod, mkdir, open, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { isNumber } from "../shared/json";
import { managedServiceProcess, stopManagedServices } from "./managedServiceProcesses";
import { withInstallationFileLock } from "./installationLock";
import { hasPendingMachineJoin, pendingMachineJoinDirectory } from "./pendingMachineJoin";
import { processStatus, spawnRecordedProcess } from "./recordedProcess";

export type Installation = {
  root: string;
  release: string;
  bun: string;
  configFile: string;
  state: string;
  repo: string;
  version: string;
  sha256: string;
  provisioned?: boolean;
};

type Running = { pid: number; server: string; startedAt?: number; origin?: string; drainTimeoutMs?: number };

type Readiness = { origin: string; drainTimeoutMs?: number };

export const UPGRADE_INCOMPLETE_FILE = "upgrade-incomplete.json";

export const POSTGRES_UPGRADE_INCOMPLETE_FILE = "postgres-upgrade-incomplete.json";

export function parseInstallation(contents: string): Installation {
  const value = JSON.parse(contents);

  if (!isInstallation(value)) throw new Error("Installation metadata is invalid.");

  return value;
}

function isInstallation(value: unknown): value is Installation {
  return (
    value !== null &&
    typeof value === "object" &&
    "root" in value &&
    typeof value.root === "string" &&
    "release" in value &&
    typeof value.release === "string" &&
    "bun" in value &&
    typeof value.bun === "string" &&
    "configFile" in value &&
    typeof value.configFile === "string" &&
    "state" in value &&
    typeof value.state === "string" &&
    "repo" in value &&
    typeof value.repo === "string" &&
    "version" in value &&
    typeof value.version === "string" &&
    "sha256" in value &&
    typeof value.sha256 === "string" &&
    (!("provisioned" in value) || typeof value.provisioned === "boolean")
  );
}

function isRunning(value: unknown): value is Running {
  return (
    value !== null && typeof value === "object" &&
    "pid" in value &&
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    "server" in value &&
    typeof value.server === "string" &&
    value.server.length > 0 &&
    (!("startedAt" in value) || (isNumber(value.startedAt) && Number.isSafeInteger(value.startedAt) && value.startedAt > 0)) &&
    (!("origin" in value) || (isReadiness(value) && value.origin.length > 0)) &&
    ("startedAt" in value || "origin" in value) &&
    isDrainTimeout(value)
  );
}

function isDrainTimeout(value: unknown): value is Pick<Readiness, "drainTimeoutMs"> {
  return value !== null && typeof value === "object" &&
    (!("drainTimeoutMs" in value) || (isNumber(value.drainTimeoutMs) && Number.isSafeInteger(value.drainTimeoutMs) && value.drainTimeoutMs > 0));
}

function isReadiness(value: unknown): value is Readiness {
  return value !== null && typeof value === "object" && "origin" in value && typeof value.origin === "string" && isDrainTimeout(value);
}

function isHealthyService(value: unknown): value is { ok: true; service: "document-extraction-api" } {
  return (
    value !== null &&
    typeof value === "object" &&
    "ok" in value &&
    value.ok === true &&
    "service" in value &&
    value.service === "document-extraction-api"
  );
}

export function hasSystemErrorCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

export async function withManagementLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  await privateDirectory(root);

  return await withInstallationFileLock(join(root, "management.flock"),
    "Could not acquire the installation lock. Another installation or management command may be running.", action);
}

function processExists(pid: number) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

function processFinished(pid: number) {
  if (!processExists(pid)) return true;
  const result = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
  const state = result.stdout.trim();

  return result.status !== 0 || !state || /[ZEX]/.test(state);
}

export async function runningInstallation(root: string): Promise<Running | null> {
  const running = await readFile(join(root, "running.json"), "utf8")
    .then((value) => JSON.parse(value))
    .catch(() => null);

  if (!isRunning(running) || !processExists(running.pid)) return null;
  const current = processStatus(running.pid);

  if (!current || current.exited || (running.startedAt !== undefined && current.startedAt !== running.startedAt)) return null;

  if (!current.command.endsWith(` ${running.server}`))
    throw new Error("Saved process ID belongs to a different process; refusing to signal it. Inspect running.json.");

  return running;
}

export function applicationEnvironment(installation: Installation): NodeJS.ProcessEnv {
  const inherited = { ...process.env };
  const saved = existsSync(installation.configFile) ? parseConfigurationValues(readFileSync(installation.configFile, "utf8")) : {};

  if (saved.DOCUMENT_EXTRACTION_POSTGRES_URL || saved.DOCUMENT_EXTRACTION_S3_BUCKET) {
    for (const key of Object.keys(dataConfigurationValues(inherited))) delete inherited[key];
  }

  for (const key of Object.keys(saved)) delete inherited[key];

  return {
    ...inherited,
    DOCUMENT_EXTRACTION_STATE_DIR: installation.state,
    DOCUMENT_EXTRACTION_SERVICE_BINARY_DIR: join(installation.root, "service-binaries"),
    DOCUMENT_EXTRACTION_CONFIG_FILE: installation.configFile,
    DOCUMENT_EXTRACTION_ASSETS_DIR: join(installation.release, "frontend/dist"),
  };
}

export function runApplicationCommand(
  installation: Installation, script: string, args: string[] = [], environment = applicationEnvironment(installation),
  cwd = installation.release,
) {
  const result = spawnSync(
    installation.bun,
    ["--no-env-file", `--env-file=${installation.configFile}`, join(installation.release, script), ...args],
    {
      cwd,
      env: environment,
      stdio: "inherit",
    },
  );

  if (result.status !== 0) throw new Error(`Application check failed: ${script}`);
}

export function runServiceCommand(
  installation: Installation,
  command: "install" | "start" | "status" | "doctor",
  args: string[] = [],
) {
  const result = spawnSync(installation.bun, [
    "--no-env-file", `--env-file=${installation.configFile}`, join(installation.release, "scripts/managedServices.ts"),
    command, join(installation.root, "service-binaries"), ...args,
  ], { cwd: installation.release, env: applicationEnvironment(installation), stdio: "inherit" });

  if (command === "status" && result.status === 3) return false;

  if (result.status !== 0) throw new Error(`Managed services ${command} failed.`);

  return true;
}

export function checkInstallationPrerequisites(installation: Installation) {
  runApplicationCommand(installation, "backend/src/checkConfiguration.ts");
  runApplicationCommand(installation, "scripts/nativeSmoke.ts");
}

async function assertReady(origin: string) {
  const health = await fetch(`${origin}/v1/health`, { redirect: "error", signal: AbortSignal.timeout(3_000) });
  const details = await health.json();

  if (!health.ok || !isHealthyService(details)) throw new Error("Health check failed.");
  const page = await fetch(origin, { redirect: "error", signal: AbortSignal.timeout(3_000) });

  if (
    !page.ok ||
    !page.headers.get("content-type")?.includes("text/html") ||
    !(await page.text()).includes('id="root"')
  ) {
    throw new Error("Built application page is unavailable.");
  }
}

export async function startInstallation(installation: Installation): Promise<Running & Readiness> {
  const existing = await runningInstallation(installation.root);
  runApplicationCommand(installation, "backend/src/checkConfiguration.ts");

  const managed = await installationManagedServices(installation);
  const stoppedServices = managed.services.filter((service) => !managedServiceProcess(managed.state, service));

  runServiceCommand(installation, "start");

  try {
    return await startApplication(installation);
  } catch (error) {
    if (!existing) await stopManagedServices(managed.state, stoppedServices);
    throw error;
  }
}

async function startApplication(installation: Installation): Promise<Running & Readiness> {
  const existing = await runningInstallation(installation.root);

  if (existing?.origin) {
    await assertReady(existing.origin);

    return { ...existing, origin: existing.origin };
  }

  const logPath = join(installation.root, "server.log");
  // A previous launcher can die while the application is still starting.
  const { saved: running, child } = existing ? { saved: existing, child: undefined } : await launchApplication(installation, logPath);
  let ready = false;

  try {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (!await runningInstallation(installation.root)) {
        throw new Error(
          `Server did not start. Check ${logPath}; another application may already use the configured port.`,
        );
      }

      const logText = await readFile(logPath, "utf8");
      const match = logText.match(/^LOCAL_RUNTIME_READY (.+)$/m);

      if (match) {
        const readiness = JSON.parse(match[1]!);

        if (!isReadiness(readiness)) throw new Error("Server readiness message is invalid.");
        await assertReady(readiness.origin);
        const completed = { ...running, origin: readiness.origin };

        if (readiness.drainTimeoutMs !== undefined) completed.drainTimeoutMs = readiness.drainTimeoutMs;
        await writePrivateFile(join(installation.root, "running.json"), `${JSON.stringify(completed)}\n`);
        ready = true;

        return completed;
      }

      await pause(200);
    }

    throw new Error(`Server readiness timed out. Check ${logPath}.`);
  } finally {
    if (!ready) child?.kill("SIGTERM");
  }
}

async function launchApplication(installation: Installation, logPath: string) {
  const server = join(installation.release, "backend/src/server.ts");
  const env = applicationEnvironment(installation);
  const configured = parseConfigurationValues(await readFile(installation.configFile, "utf8"));
  const { drainTimeoutMs } = readLocalConfiguration({ environment: { ...env, ...configured } });
  const log = await open(logPath, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);

  try {
    return await spawnRecordedProcess(installation.bun, ["--no-env-file", `--env-file=${installation.configFile}`, server],
      { cwd: installation.release, env, log: log.fd }, async (pid, startedAt) => {
        const pending = { pid, server, startedAt, drainTimeoutMs };
        await writePrivateFile(join(installation.root, "running.json"), `${JSON.stringify(pending)}\n`);

        return pending;
      });
  } finally {
    await log.close();
  }
}

export async function stopInstallation(root: string, state?: string, services?: readonly ManagedService[]) {
  await stopApplication(root);

  if (state) await stopManagedServices(state, services);
}

export async function stopApplication(root: string) {
  const running = await runningInstallation(root);

  if (!running) {
    await rm(join(root, "running.json"), { force: true });

    return;
  }

  try {
    process.kill(running.pid, "SIGTERM");
  } catch (error) {
    if (!hasSystemErrorCode(error, "ESRCH")) throw error;
    await rm(join(root, "running.json"), { force: true });

    return;
  }

  const deadline = performance.now() + (running.drainTimeoutMs ?? 0) + 30_000;

  while (performance.now() < deadline) {
    // Identity was verified before our only signal. Linux may clear argv while
    // exiting, so command text is no longer a reliable shutdown observation.
    if (processFinished(running.pid) || (running.startedAt !== undefined && processStatus(running.pid)?.startedAt !== running.startedAt)) {
      await rm(join(root, "running.json"), { force: true });

      return;
    }

    await pause(200);
  }

  throw new Error("Graceful shutdown is still pending; inspect the server log. No forced shutdown was performed.");
}

async function installationManagedServices(installation: Installation) {
  const values = parseConfigurationValues(await readFile(installation.configFile, "utf8"));
  const chosen = (values.DOCUMENT_EXTRACTION_MANAGED_SERVICES ?? "").split(",");

  return {
    state: values.DOCUMENT_EXTRACTION_SERVICE_STATE_DIR || installation.state,
    services: (["postgres", "objects"] as const).filter((service) => chosen.includes(service)),
  };
}

async function runMoveDataCommand(installation: Installation, args: string[]) {
  const script = "scripts/runInstallationDataCommand.ts";
  const command = [join(installation.root, "installation.json"), "move-data"];
  const environment = applicationEnvironment(installation);
  const saved = parseConfigurationValues(await readFile(installation.configFile, "utf8"));
  const configuration = readLocalConfiguration({ environment: { ...saved, ...environment } });
  const id = crypto.randomUUID();
  const servicesRoot = join(installation.state, "data-services");
  const serviceState = join(servicesRoot, id);

  try {
    const prepareDestination = !args.length && Boolean(configuration.machineAddress);

    if (prepareDestination) {
      await ensurePrivateStateDirectory(servicesRoot);
      await ensurePrivateStateDirectory(serviceState);
      await ensureServicesCa(serviceState);
    }

    runApplicationCommand(installation, script, [...command, prepareDestination ? id : "", ...args], environment);
  } finally {
    if (!existsSync(join(serviceState, "services"))) await rm(serviceState, { force: true, recursive: true });
  }
}

async function manage() {
  const [rootArgument, command = "status", ...args] = process.argv.slice(2);

  if (!rootArgument) throw new Error("Use the installed document-extraction launcher.");
  const root = resolve(rootArgument);
  const installation = parseInstallation(await readFile(join(root, "installation.json"), "utf8"));

  if ((command === "start" || command === "run") && await hasPendingMachineJoin(installation.state)) {
    throw new Error(`Machine join did not complete. See ${pendingMachineJoinDirectory(installation.state)} and rerun the installer for recovery instructions.`);
  }

  const postgresUpgradePending = await Bun.file(join(root, POSTGRES_UPGRADE_INCOMPLETE_FILE)).exists();

  if (["start", "run", "doctor", "migrate"].includes(command) && postgresUpgradePending) {
    throw new Error("A PostgreSQL upgrade was interrupted. Rerun the installer for the same release and directories.");
  }

  if (
    (command === "start" || command === "run" || command === "doctor" || command === "migrate") &&
    (await Bun.file(join(root, UPGRADE_INCOMPLETE_FILE)).exists())
  ) {
    throw new Error(
      "An installation failed after migration began. Retry installation or restore the documented backup before starting an older release.",
    );
  }

  if (command === "run" || command === "migrate") {
    if (args.length) throw new Error(`Usage: document-extraction ${command}`);

    if (command === "run" && await runningInstallation(root))
      throw new Error("The background application is already running. Stop it before running in the foreground.");

    if (!process.execve) throw new Error("This Bun runtime cannot launch the application in the foreground.");
    const script = command === "run" ? "backend/src/server.ts" : "backend/src/migrate.ts";
    process.execve(installation.bun, [
      installation.bun, "--no-env-file", `--env-file=${installation.configFile}`, join(installation.release, script),
    ], applicationEnvironment(installation));
  }

  if (command === "update") {
    if (args.length === 1 && args[0] === "--finish-postgres-upgrade") {
      await withManagementLock(root, async () => {
        runApplicationCommand(installation, "scripts/installationPostgresUpgrade.ts", [join(root, "installation.json")]);
      });

      return;
    }

    if (args.length > 1 || (args[0] && !/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(args[0])))
      throw new Error("Usage: document-extraction update [release-tag | --finish-postgres-upgrade]");

    const managed = await installationManagedServices(installation);

    if (await runningInstallation(root) || (!postgresUpgradePending && managed.services.some((service) => managedServiceProcess(managed.state, service))))
      throw new Error("Stop the application before updating: document-extraction stop");

    const result = spawnSync(
      "bash",
      [
        join(installation.release, "scripts/install.sh"),
        "--repo",
        installation.repo,
        "--version",
        args[0] || "latest",
        "--install-dir",
        root,
        "--config-dir",
        resolve(installation.configFile, ".."),
        "--state-dir",
        installation.state,
        ...(installation.provisioned ? ["--non-interactive", "--no-start"] : []),
      ],
      { stdio: "inherit" },
    );

    process.exitCode = result.status ?? 1;

    return;
  }

  if (command === "storage") {
    const [action, ...flags] = args;

    if (action !== "configure" || flags.length) {
      throw new Error("Usage: document-extraction storage configure");
    }

    runApplicationCommand(installation, "scripts/sourceStorageSetup.ts");

    return;
  }

  if (command === "rotate-ca") {
    const child = spawn(installation.bun, [
      "--no-env-file", `--env-file=${installation.configFile}`, join(installation.release, "scripts/rotateServicesCa.ts"), ...args,
    ], { cwd: installation.release, env: applicationEnvironment(installation), stdio: "inherit" });

    const interrupt = () => child.kill("SIGINT");
    const terminate = () => child.kill("SIGTERM");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);

    try {
      const [status, signal] = await once(child, "exit");
      process.exitCode = status ?? (signal === "SIGINT" ? 130 : 143);
    } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
    }

    return;
  }

  await withManagementLock(root, async () => {
    switch (command) {
      case "start":
        console.log(`Application ready: ${(await startInstallation(installation)).origin}`);
        break;
      case "stop": {
        const managed = await installationManagedServices(installation);

        await stopInstallation(root, managed.state, managed.services);
        console.log("Application and managed services stopped.");
        break;
      }

      case "add-machine": {
        if (args[0] === "--help") {
          console.log("Usage: document-extraction add-machine [--file PATH]");
          break;
        }

        if (args[0] === "--file" && args[1]) args[1] = resolve(args[1]);

        const command = spawn(installation.bun, [
          "--no-env-file", `--env-file=${installation.configFile}`, join(installation.release, "scripts/addMachine.ts"),
          root, JSON.stringify(Object.keys(process.env)), ...args,
        ], { cwd: installation.release, env: applicationEnvironment(installation), stdio: "inherit" });

        const [status] = await once(command, "exit");

        if (status !== 0) throw new Error("Could not add a machine.");
        break;
      }

      case "leave":
        runApplicationCommand(installation, "scripts/machineRegistry.ts", ["check-leave", (await runningInstallation(root))?.origin ?? "", ...args]);
        await stopApplication(root);
        runApplicationCommand(installation, "scripts/machineRegistry.ts", ["leave"]);
        console.log("Application left the installation.");
        break;
      case "remove-machine":
        runApplicationCommand(installation, "scripts/machineRegistry.ts", ["remove", ...args]);
        break;
      case "status": {
        if (installation.provisioned) {
          runApplicationCommand(installation, "scripts/machineRegistry.ts", ["status"]);
          break;
        }

        const running = await runningInstallation(root);

        if (runServiceCommand(installation, "status")) {
          runApplicationCommand(installation, "scripts/machineRegistry.ts", ["status"]);
        } else process.exitCode = 3;

        if (running?.origin) console.log(`Running: ${running.origin} (PID ${running.pid})`);
        else if (running) console.log(`Application starting (PID ${running.pid}).`);
        else {
          console.log("Application stopped.");
          process.exitCode = 3;
        }

        break;
      }

      case "doctor": {
        checkInstallationPrerequisites(installation);
        runServiceCommand(installation, "doctor");
        runApplicationCommand(installation, "scripts/machineRegistry.ts", ["export-health"]);
        const running = await runningInstallation(root);

        if (running?.origin) await assertReady(running.origin);
        console.log(
          `Installation checks passed. Application ${running?.origin ? "running" : running ? "starting" : "stopped"}.\nConfig: ${installation.configFile}\nState: ${installation.state}`,
        );
        break;
      }

      case "move-data":
        await runMoveDataCommand(installation, args);
        break;
      case "export":
      case "recovery-kit":
        if (command === "export" && args[0] === "--output" && args[1]) args[1] = resolve(args[1]);
        runApplicationCommand(installation, "scripts/runInstallationDataCommand.ts", [join(root, "installation.json"), command, "", ...args],
          applicationEnvironment(installation), process.cwd());
        break;
      case "mail":
        runApplicationCommand(installation, "backend/src/showCapturedMail.ts");
        break;
      case "config":
        if (args[0] !== "set") throw new Error("Usage: document-extraction config set NAME=value [NAME=value ...]");
        runApplicationCommand(installation, "backend/src/setInstallationSettings.ts", args.slice(1));
        break;
      default:
        throw new Error("Commands: start, run, stop, status, migrate, add-machine, leave, remove-machine <id> [--confirm-access-revoked], rotate-ca, doctor, mail, config set, update [release-tag | --finish-postgres-upgrade], storage configure, export --output FILE, export schedule, recovery-kit, move-data [--finish | --cleanup]");
    }
  });
}

if (import.meta.main) {
  try {
    await manage();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
