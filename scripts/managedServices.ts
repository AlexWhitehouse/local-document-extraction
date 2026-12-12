import { addressWithPort, localMachineAddress, missingMachineAddresses, waitForMachineAddresses } from "../backend/src/machineAddresses";
import { renewServiceCertificates, serviceCertificateFiles, serviceCertificateWarnings } from "../backend/src/managedServiceCertificates";
import { postgresAdminUser, reconcileManagedPostgresAccess, replaceManagedPostgresHba } from "../backend/src/managedPostgresAccess";
import { reloadManagedPostgres } from "../backend/src/localManagedServiceResources";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { totalmem, userInfo } from "node:os";
import { join } from "node:path";
import { readLocalConfiguration, type LocalConfiguration, type ManagedService } from "../backend/src/localConfiguration";
import { assertRegularStateFile, ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { writePrivateFile } from "../backend/src/localConfigurationFile";
import { managedServicePidFile, readManagedServiceProcess } from "../backend/src/localManagedServiceResources";
import { managedServiceProcess, preparePostgresLocks, stopManagedServices, withManagedServicesLock } from "./managedServiceProcesses";
import { spawnRecordedProcess } from "./recordedProcess";
import { checkPostgres, createPostgresMaintenanceDatabase, postgresRoundTrip } from "../backend/src/postgresConnection";
import { provisionManagedPostgres } from "../backend/src/postgresProvisioning";
import { installManagedBinaries, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import { checkS3Bucket, checkS3BucketPolicy, ensureS3Bucket } from "../backend/src/s3Client";

function postgresDirectory(state: string) {
  return join(state, "services/postgres");
}

const database = "document_extraction";

const defaultPostgresPort = 5432;

function socketDirectory(state: string, port: number) {
  const physical = join(postgresDirectory(state), "socket");

  // sockaddr_un is 104 bytes on macOS, including the final NUL.
  if (Buffer.byteLength(join(physical, `.s.PGSQL.${port}`)) < 104 && !/[\s,"]/.test(physical)) return physical;
  const id = createHash("sha256").update(state).digest("hex").slice(0, 24);

  return `/tmp/document-extraction-pg-${userInfo().uid}-${id}/socket`;
}

async function prepareSocket(state: string, port: number) {
  const physical = join(postgresDirectory(state), "socket");
  const socket = socketDirectory(state, port);
  await ensurePrivateStateDirectory(physical);

  if (socket === physical) return;
  const aliasDirectory = join(socket, "..");
  await mkdir(aliasDirectory, { mode: 0o700, recursive: true });
  const info = await lstat(aliasDirectory);

  if (!info.isDirectory() || info.uid !== userInfo().uid || (info.mode & 0o077))
    throw new Error("The managed PostgreSQL socket alias directory is unsafe.");
  await symlink(physical, socket, "dir").catch(async (error) => {
    if (await readlink(socket).catch(() => null) !== physical) throw error;
  });
}

function postgresUrl(state: string, port: number, username: string, name: string, password?: string) {
  const url = new URL(`postgresql://localhost/${name}`);
  url.username = username;

  if (password) url.password = password;
  url.searchParams.set("host", socketDirectory(state, port));
  url.searchParams.set("port", String(port));

  return url;
}

type ManagedServiceSettings = Record<string, string>;

export async function managedServiceSettings(state: string, services: ManagedService[], { postgresPort = defaultPostgresPort, objectsPort }: {
  postgresPort?: number;
  objectsPort?: number;
} = {}) {
  const settings: ManagedServiceSettings = {};
  settings.DOCUMENT_EXTRACTION_MANAGED_SERVICES = services.join(",");

  if (services.includes("postgres")) {
    const password = randomBytes(32).toString("hex");
    settings.DOCUMENT_EXTRACTION_POSTGRES_URL = postgresUrl(
      state, postgresPort, `de_${randomBytes(8).toString("hex")}`, database, password,
    ).href;
  }

  if (services.includes("objects")) {
    if (objectsPort === undefined) {
      const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
      objectsPort = listener.port;
      await listener.stop(true);
    }

    settings.DOCUMENT_EXTRACTION_S3_ENDPOINT = `http://127.0.0.1:${objectsPort}`;
    settings.DOCUMENT_EXTRACTION_S3_REGION = "us-east-1";
    settings.DOCUMENT_EXTRACTION_S3_BUCKET = "document-extraction";
    settings.DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID = randomBytes(12).toString("hex");
    settings.DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY = randomBytes(32).toString("hex");
  }

  return settings;
}

const MiB = 1024 ** 2;

export function postgresMemorySettings(memoryBytes: number) {
  const memoryMiB = memoryBytes / MiB;
  const sharedBuffers = Math.max(16, Math.min(256, Math.floor(memoryMiB / 32)));
  const maxConnections = Math.max(20, Math.min(100, Math.floor(memoryMiB / 128)));
  const workMem = Math.max(1, Math.min(8, Math.floor(memoryMiB / 16 / maxConnections)));

  return { sharedBuffers, maxConnections, workMem };
}

async function initializePostgres(state: string, binaryDirectory: string, port: number) {
  const directory = postgresDirectory(state);
  const data = join(directory, "data");

  const existing = await lstat(data).catch(() => null);

  if (existing) {
    if (!existing.isDirectory() || !(await Bun.file(join(data, "PG_VERSION")).exists()))
      throw new Error("Managed PostgreSQL data must be an initialised cluster in a real directory.");

    return;
  }

  const stage = await mkdtemp(join(directory, "initdb-"));

  try {
    await initializeManagedPostgresCluster(stage, binaryDirectory, port);
    await rename(stage, data);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function initializeManagedPostgresCluster(data: string, binaryDirectory: string, port: number, checksums?: boolean) {
  const user = postgresAdminUser();

  const result = spawnSync(join(binaryDirectory, "initdb"), [
    "-D", data, "--username", user, "--encoding=UTF8", "--locale=C",
    "--auth-local=peer", "--auth-host=trust",
    ...(checksums === undefined ? [] : [checksums ? "--data-checksums" : "--no-data-checksums"]),
  ], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: "inherit" });

  if (result.status !== 0) throw new Error("Could not initialise managed PostgreSQL.");
  const { sharedBuffers, maxConnections, workMem } = postgresMemorySettings(totalmem());

  await writeFile(join(data, "postgresql.conf"), [
    "listen_addresses = ''",
    "unix_socket_permissions = 0700",
    `port = ${port}`,
    `shared_buffers = '${sharedBuffers}MB'`,
    `work_mem = '${workMem}MB'`,
    `max_connections = ${maxConnections}`,
    "",
  ].join("\n"), { flag: "a" });
  await writeFile(join(data, "pg_hba.conf"), `local all "${user}" peer\nlocal all all scram-sha-256\n`);
}

function managedPostgresSession(url: URL) {
  const session = new URL(url);
  // Explicit startup options keep node-postgres from applying ambient PGOPTIONS.
  session.searchParams.set("options", "-c application_name=document-extraction-managed");

  return session;
}

async function waitForService(probe: () => Promise<void>, log: string, running: () => boolean) {
  const deadline = Date.now() + 25_000;

  while (Date.now() < deadline && running()) {
    try {
      await probe();

      if (running()) return;
    } catch {
      // The service may still be creating its listener.
    }

    await Bun.sleep(150);
  }

  throw new Error(`Managed service did not become ready. Check ${log}.`);
}

type ServiceLaunch = { service: ManagedService; child: ChildProcess; pidFile?: string };

function childRunning(child: ChildProcess) {
  return child.exitCode === null && child.signalCode === null;
}

async function launch(
  launches: ServiceLaunch[],
  service: ManagedService,
  binary: string,
  args: string[],
  log: string,
  { environment, cwd = process.cwd(), pidFile }: { environment: NodeJS.ProcessEnv; cwd?: string; pidFile?: string },
) {
  const file = await open(log, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);

  try {
    if (pidFile) {
      const { child } = await spawnRecordedProcess(binary, args, { cwd, env: environment, log: file.fd }, async (pid, startedAt) => {
        await writePrivateFile(pidFile, `${pid}\n${binary}\n${startedAt}\n`, { replaceExisting: false });
      });

      const started = { child, service, pidFile };
      launches.push(started);

      return started;
    }

    const child = spawn(binary, args, { cwd, env: environment, detached: true, stdio: ["ignore", file.fd, file.fd] });
    const started: ServiceLaunch = { child, service };
    launches.push(started);
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();

    return started;
  } finally {
    await file.close();
  }
}

async function undoServiceLaunch({ child, service, pidFile }: ServiceLaunch) {
  if (child.pid && childRunning(child)) {
    child.ref();
    const exit = once(child, "exit");
    const force = setTimeout(() => child.kill("SIGKILL"), 30_000);

    try {
      child.kill(service === "postgres" ? "SIGINT" : "SIGTERM");
      await exit;
    } finally {
      clearTimeout(force);
    }
  }

  if (pidFile) await rm(pidFile, { force: true });
}

async function launchManagedServices(configuration: LocalConfiguration, binaryDirectory: string, launches: ServiceLaunch[]) {
  const { managedServices, objectStorage, postgresUrl: url, serviceStateDirectory: state } = configuration;

  const networkAddress = configuration.machineAddress;
  const bindAddress = networkAddress ? await localMachineAddress(networkAddress) : undefined;

  if (networkAddress && !bindAddress) throw new Error("The machine-to-machine address is unavailable.");

  if (managedServices.includes("postgres") && url) {
    const port = Number(url.searchParams.get("port"));
    const user = decodeURIComponent(url.username);

    if (!Number.isInteger(port) || port < 1 || port > 65535 || url.searchParams.get("port") !== String(port) ||
        url.searchParams.get("host") !== socketDirectory(state, port) ||
        url.pathname !== `/${database}` || url.hostname !== "localhost" || url.port ||
        !/^de_[a-f0-9]{16}$/.test(user) || !/^[a-f0-9]{64}$/.test(decodeURIComponent(url.password)))
      throw new Error("Managed PostgreSQL requires the Unix-socket URL generated during setup.");

    const directory = postgresDirectory(state);
    const binaries = join(binaryDirectory, "postgres/bin");
    const log = join(directory, "postgres.log");
    await ensurePrivateStateDirectory(directory);
    await prepareSocket(state, port);
    await initializePostgres(state, binaries, port);

    const adminUrl = postgresUrl(state, port, postgresAdminUser(), "postgres");

    if (!managedServiceProcess(state, "postgres")) {
      const socket = socketDirectory(state, port);
      await preparePostgresLocks(state, join(socket, `.s.PGSQL.${port}.lock`));

      const tls = serviceCertificateFiles(state, "postgres");

      if (bindAddress) await replaceManagedPostgresHba(state, []);

      const { child } = await launch(launches, "postgres", join(binaries, "postgres"), [
        "-c", `listen_addresses=${bindAddress ?? ""}`,
        ...(bindAddress ? ["-c", "ssl=on", "-c", `ssl_cert_file=${tls.certificate}`, "-c", `ssl_key_file=${tls.key}`] : []),
        "-p", String(port), "-k", socket, "-D", join(directory, "data"),
      ], log, { environment: { PATH: process.env.PATH, HOME: process.env.HOME } });

      await waitForService(() => provisionManagedPostgres(managedPostgresSession(adminUrl), url), log, () => childRunning(child));
    } else {
      await provisionManagedPostgres(managedPostgresSession(adminUrl), url);
    }

    await checkPostgres(managedPostgresSession(url));

    if (bindAddress) {
      const connection = createPostgresMaintenanceDatabase(managedPostgresSession(url));

      try {
        await reconcileManagedPostgresAccess(connection.db, state, () => reloadManagedPostgres(state));
      } finally {
        await connection.close();
      }
    }
  }

  if (managedServices.includes("objects") && objectStorage) {
    const endpoint = new URL(objectStorage.endpoint ?? "http://unconfigured");

    const expected = new URL(bindAddress ? `https://${addressWithPort(networkAddress ?? bindAddress, endpoint.port || 443)}` : "http://127.0.0.1");

    if (endpoint.protocol !== expected.protocol || endpoint.hostname !== expected.hostname || !endpoint.port || !objectStorage.forcePathStyle)
      throw new Error("Managed RustFS requires its configured local endpoint, a port and path-style addressing.");

    const directory = join(state, "services/objects");
    const data = join(directory, "data");
    const log = join(directory, "rustfs.log");
    await ensurePrivateStateDirectory(directory);
    await ensurePrivateStateDirectory(data);
    const pidFile = managedServicePidFile(state, "objects");
    await assertRegularStateFile(pidFile);

    if (!managedServiceProcess(state, "objects")) {
      if (readManagedServiceProcess(state, "objects")) await rm(pidFile, { force: true });
      const binary = join(binaryDirectory, "objects/rustfs");

      const environment: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        RUSTFS_ACCESS_KEY: objectStorage.accessKeyId,
        RUSTFS_SECRET_KEY: objectStorage.secretAccessKey,
        RUSTFS_REGION: objectStorage.region,
        RUSTFS_CONSOLE_ENABLE: "false",
      };

      if (bindAddress) {
        environment.RUSTFS_TLS_PATH = serviceCertificateFiles(state, "objects").directory;
        environment.RUSTFS_TLS_RELOAD_ENABLE = "true";
        environment.RUSTFS_TLS_RELOAD_INTERVAL = "5";
      }

      // RustFS splits volume expressions on spaces, including within a single argument.
      const started = await launch(launches, "objects", binary, [
        "server", "--address", bindAddress ? addressWithPort(bindAddress, endpoint.port) : endpoint.host,
        "--console-address", "127.0.0.1:0", "./data",
      ], log, { cwd: directory, environment, pidFile });

      const { child } = started;
      await waitForService(() => ensureS3Bucket(objectStorage), log, () => childRunning(child));
    } else {
      await checkS3Bucket(objectStorage);
    }
  }
}

export async function startManagedServices(configuration: LocalConfiguration, binaryDirectory: string) {
  const { managedServices, serviceStateDirectory: state } = configuration;

  if (!managedServices.length) return await startServices(configuration, binaryDirectory);
  await ensurePrivateStateDirectory(state, { recursive: true });
  await ensurePrivateStateDirectory(join(state, "services"));

  await withManagedServicesLock(state, () => startServices(configuration, binaryDirectory));
}

async function startServices(configuration: LocalConfiguration, binaryDirectory: string) {
  const launches: ServiceLaunch[] = [];

  try {
    const { host, machineAddress, managedServices, metrics, serviceStateDirectory } = configuration;
    await waitForMachineAddresses([host, ...(machineAddress ? [machineAddress] : []), ...(metrics ? [metrics.host] : [])]);

    if (machineAddress && managedServices.length) {
      const renewed = await renewServiceCertificates(serviceStateDirectory, managedServices, ["127.0.0.1", host, machineAddress]);

      if (renewed.includes("postgres") && managedServiceProcess(serviceStateDirectory, "postgres")) reloadManagedPostgres(serviceStateDirectory);
    }

    await launchManagedServices(configuration, binaryDirectory, launches);
  } catch (error) {
    const failures: unknown[] = [];

    for (const started of launches.reverse()) {
      try {
        await undoServiceLaunch(started);
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    }

    if (failures.length) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AggregateError([error, ...failures], `${message} Managed service startup cleanup also failed.`, { cause: error });
    }

    throw error;
  }
}

export async function checkServiceConnections({ managedServices, postgresUrl, objectStorage }: LocalConfiguration) {
  if (postgresUrl) {
    await checkPostgres(managedServices.includes("postgres") ? managedPostgresSession(postgresUrl) : postgresUrl);
  }

  if (objectStorage) {
    if (managedServices.includes("objects")) await checkS3Bucket(objectStorage);
    else await checkS3BucketPolicy(objectStorage);
  }
}

async function reportNetworkDiagnostics(configuration: LocalConfiguration, running = true) {
  const { host, machineAddress, managedServices, metrics, postgresUrl, serviceStateDirectory } = configuration;
  const missing = await missingMachineAddresses([host, ...(machineAddress ? [machineAddress] : []), ...(metrics ? [metrics.host] : [])]);

  for (const address of missing) console.warn(`Configured local address is missing: ${address}.`);

  if (machineAddress) {
    for (const warning of await serviceCertificateWarnings(serviceStateDirectory, managedServices)) console.warn(warning);
  }

  if (running && postgresUrl) {
    const latency = await postgresRoundTrip(postgresUrl).catch(() => undefined);

    if (latency !== undefined && latency > 10)
      console.warn(`PostgreSQL round trip is ${latency.toFixed(1)} ms. Check the route between this machine and PostgreSQL.`);
  }
}

if (import.meta.main) {
  const [command, binaries, assetsDirectory, releaseUrl] = process.argv.slice(2);

  try {
    const configuration = readLocalConfiguration();
    const { managedServices, serviceStateDirectory: stateDirectory, postgresUrl, objectStorage } = configuration;

    switch (command) {
      case "install":
        if (!binaries) throw new Error("Managed service binary directory is required.");
        await installManagedBinaries(managedServices, binaries, {
          manifest: join(import.meta.dir, "..", SERVICE_ASSET_MANIFEST), assetsDirectory, releaseUrl,
        });
        break;
      case "start":
        if (!binaries) throw new Error("Managed service binary directory is required.");
        await startManagedServices(configuration, binaries);
        break;
      case "doctor":
        await reportNetworkDiagnostics(configuration);
        await checkServiceConnections(configuration);
        break;
      case "status":
        await reportNetworkDiagnostics(configuration,
          !managedServices.includes("postgres") || Boolean(managedServiceProcess(stateDirectory, "postgres")),
        );

        for (const service of ["postgres", "objects"] as const) {
          const label = service === "postgres" ? "PostgreSQL" : "RustFS";
          const configured = service === "postgres" ? postgresUrl : objectStorage;

          if (managedServices.includes(service)) {
            const pid = managedServiceProcess(stateDirectory, service);
            console.log(pid ? `${label}: running (PID ${pid})` : `${label}: stopped`);

            if (!pid) process.exitCode = 3;
          } else {
            const name = service === "objects" ? "Object storage" : label;
            console.log(configured ? `${name}: external service` : `${name}: not configured`);
          }
        }

        break;
      case "stop":
        await stopManagedServices(stateDirectory);
        break;
      default:
        throw new Error("Select install, start, stop, status or doctor.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
