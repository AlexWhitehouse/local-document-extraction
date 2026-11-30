import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { totalmem, userInfo } from "node:os";
import { join } from "node:path";
import { readLocalConfiguration, type LocalConfiguration, type ManagedService } from "../backend/src/localConfiguration";
import { assertRegularStateFile, ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { managedServicePidFile, readManagedServiceProcess } from "../backend/src/localManagedServiceResources";
import { managedServiceProcess, managedServiceStartTime, preparePostgresLocks, stopManagedServices } from "./managedServiceProcesses";
import { checkPostgres, createPostgresPool } from "../backend/src/postgresConnection";
import { installManagedBinaries, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import { checkS3Bucket, checkS3BucketPolicy, ensureS3Bucket } from "../backend/src/s3Client";

function postgresDirectory(state: string) {
  return join(state, "services/postgres");
}

const database = "document_extraction";

const postgresPort = "5432";

function socketDirectory(state: string) {
  const physical = join(postgresDirectory(state), "socket");

  // sockaddr_un is 104 bytes on macOS, including the final NUL.
  if (Buffer.byteLength(join(physical, ".s.PGSQL.5432")) < 104 && !/[\s,"]/.test(physical)) return physical;
  const id = createHash("sha256").update(state).digest("hex").slice(0, 24);

  return `/tmp/document-extraction-pg-${userInfo().uid}-${id}/socket`;
}

async function prepareSocket(state: string) {
  const physical = join(postgresDirectory(state), "socket");
  const socket = socketDirectory(state);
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

function postgresUrl(state: string, username: string, name: string, password?: string) {
  const url = new URL(`postgresql://localhost/${name}`);
  url.username = username;

  if (password) url.password = password;
  url.searchParams.set("host", socketDirectory(state));
  url.searchParams.set("port", postgresPort);

  return url;
}

type ManagedServiceSettings = Record<string, string>;

export async function managedServiceSettings(state: string, services: ManagedService[]) {
  const settings: ManagedServiceSettings = {};
  settings.DOCUMENT_EXTRACTION_MANAGED_SERVICES = services.join(",");

  if (services.includes("postgres")) {
    const password = randomBytes(32).toString("hex");
    settings.DOCUMENT_EXTRACTION_POSTGRES_URL = postgresUrl(
      state, `de_${randomBytes(8).toString("hex")}`, database, password,
    ).href;
  }

  if (services.includes("objects")) {
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
    settings.DOCUMENT_EXTRACTION_S3_ENDPOINT = `http://127.0.0.1:${listener.port}`;
    await listener.stop(true);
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

function postgresAdminUser() {
  // Bun's userInfo().username can be "unknown" when the launcher has no USER environment variable.
  const user = execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();

  if (!/^[\w.-]{1,63}$/.test(user)) throw new Error("The operating-system username is unsupported by managed PostgreSQL.");

  return user;
}

async function initializePostgres(state: string, binaryDirectory: string) {
  const directory = postgresDirectory(state);
  const data = join(directory, "data");

  const existing = await lstat(data).catch(() => null);

  if (existing) {
    if (!existing.isDirectory() || !(await Bun.file(join(data, "PG_VERSION")).exists()))
      throw new Error("Managed PostgreSQL data must be an initialised cluster in a real directory.");

    return;
  }

  const stage = await mkdtemp(join(directory, "initdb-"));
  const user = postgresAdminUser();

  try {

    const result = spawnSync(join(binaryDirectory, "initdb"), [
      "-D", stage, "--username", user, "--encoding=UTF8", "--locale=C",
      "--auth-local=peer", "--auth-host=trust",
    ], { env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: "inherit" });

    if (result.status !== 0) throw new Error("Could not initialise managed PostgreSQL.");
    const { sharedBuffers, maxConnections, workMem } = postgresMemorySettings(totalmem());
    await writeFile(join(stage, "postgresql.conf"), [
      "listen_addresses = ''",
      "unix_socket_permissions = 0700",
      `port = ${postgresPort}`,
      `shared_buffers = '${sharedBuffers}MB'`,
      `work_mem = '${workMem}MB'`,
      `max_connections = ${maxConnections}`,
      "",
    ].join("\n"), { flag: "a" });
    await writeFile(join(stage, "pg_hba.conf"), `local all "${user}" peer\nlocal all all scram-sha-256\n`);
    await rename(stage, data);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function managedPostgresSession(url: URL) {
  const session = new URL(url);
  // Explicit startup options keep node-postgres from applying ambient PGOPTIONS.
  session.searchParams.set("options", "-c application_name=document-extraction-managed");

  return session;
}

function scramVerifier(password: string) {
  const salt = randomBytes(16);
  const iterations = 4096;
  const saltedPassword = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", saltedPassword).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest("base64");
  const serverKey = createHmac("sha256", saltedPassword).update("Server Key").digest("base64");

  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}

async function provisionPostgres(state: string, url: URL) {
  const pool = createPostgresPool(managedPostgresSession(postgresUrl(state, postgresAdminUser(), "postgres")), {
    max: 1, connectionTimeoutMillis: 400,
  });

  try {
    const client = await pool.connect();

    try {
      await client.query("SET log_statement = none; SET log_min_duration_statement = -1; SET log_parameter_max_length = 0");
      const user = decodeURIComponent(url.username);
      const db = decodeURIComponent(url.pathname.slice(1));
      const role = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [user]);

      if (!role.rowCount) {
        const create = await client.query<{ statement: string }>(
          "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS statement",
          [user, scramVerifier(decodeURIComponent(url.password))],
        );

        await client.query(create.rows[0]!.statement);
      }

      const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [db]);

      if (!existing.rowCount) {
        const create = await client.query<{ statement: string }>(
          "SELECT format('CREATE DATABASE %I OWNER %I', $1::text, $2::text) AS statement", [db, user],
        );

        await client.query(create.rows[0]!.statement);
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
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
  { environment, cwd }: { environment: NodeJS.ProcessEnv; cwd?: string },
) {
  const file = await open(log, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);

  try {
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
  const { managedServices, objectStorage, postgresUrl: url, stateDirectory: state } = configuration;

  if (managedServices.length) {
    await ensurePrivateStateDirectory(state, { recursive: true });
    await ensurePrivateStateDirectory(join(state, "services"));
  }

  if (managedServices.includes("postgres") && url) {
    const expected = postgresUrl(state, url.username, database);
    const user = decodeURIComponent(url.username);

    if (url.searchParams.get("host") !== socketDirectory(state) || url.searchParams.get("port") !== postgresPort ||
        url.pathname !== expected.pathname || url.hostname !== "localhost" || url.port ||
        !/^de_[a-f0-9]{16}$/.test(user) || !/^[a-f0-9]{64}$/.test(decodeURIComponent(url.password)))
      throw new Error("Managed PostgreSQL requires the Unix-socket URL generated during setup.");

    const directory = postgresDirectory(state);
    const binaries = join(binaryDirectory, "postgres/bin");
    const log = join(directory, "postgres.log");
    await ensurePrivateStateDirectory(directory);
    await prepareSocket(state);
    await initializePostgres(state, binaries);

    if (!managedServiceProcess(state, "postgres")) {
      await preparePostgresLocks(state, join(socketDirectory(state), `.s.PGSQL.${postgresPort}.lock`));

      const { child } = await launch(launches, "postgres", join(binaries, "postgres"), [
        "-c", "listen_addresses=", "-k", socketDirectory(state), "-D", join(directory, "data"),
      ], log, { environment: { PATH: process.env.PATH, HOME: process.env.HOME } });

      await waitForService(() => provisionPostgres(state, url), log, () => childRunning(child));
    }

    await checkPostgres(managedPostgresSession(url));
  }

  if (managedServices.includes("objects") && objectStorage) {
    const endpoint = new URL(objectStorage.endpoint ?? "http://unconfigured");

    if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port || !objectStorage.forcePathStyle)
      throw new Error("Managed RustFS requires an HTTP endpoint on 127.0.0.1 with a port and path-style addressing.");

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

      // RustFS splits volume expressions on spaces, including within a single argument.
      const started = await launch(launches, "objects", binary, [
        "server", "--address", endpoint.host, "--console-address", "127.0.0.1:0", "./data",
      ], log, {
        cwd: directory,
        environment: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          RUSTFS_ACCESS_KEY: objectStorage.accessKeyId,
          RUSTFS_SECRET_KEY: objectStorage.secretAccessKey,
          RUSTFS_REGION: objectStorage.region,
          RUSTFS_CONSOLE_ENABLE: "false",
        },
      });

      const { child } = started;
      const startedAt = child.pid ? managedServiceStartTime(child.pid) : undefined;

      if (!startedAt) throw new Error("Could not identify the RustFS process.");
      await writeFile(pidFile, `${child.pid}\n${binary}\n${startedAt}\n`, { mode: 0o600 });
      started.pidFile = pidFile;
      await waitForService(() => ensureS3Bucket(objectStorage), log, () => childRunning(child));
    } else {
      await checkS3Bucket(objectStorage);
    }
  }
}

export async function startManagedServices(configuration: LocalConfiguration, binaryDirectory: string) {
  const launches: ServiceLaunch[] = [];

  try {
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

if (import.meta.main) {
  const [command, binaries, assetsDirectory, releaseUrl] = process.argv.slice(2);

  try {
    const configuration = readLocalConfiguration();
    const { managedServices, stateDirectory, postgresUrl, objectStorage } = configuration;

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
        await checkServiceConnections(configuration);
        break;
      case "status":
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
