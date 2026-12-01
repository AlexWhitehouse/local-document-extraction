import { createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID } from "node:crypto";
import { symmetricEncrypt } from "better-auth/crypto";
import { generateExportedKeyPair } from "better-auth/plugins/jwt";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { checkServerIdentity, connect, type ConnectionOptions } from "node:tls";
import { Client, DatabaseError, escapeIdentifier, escapeLiteral, Pool, type ClientConfig, type PoolClient } from "pg";

import { compareInstallationReleases, type InstallationReleaseTarget } from "./installationRelease";
import { HttpError } from "./lib/http";
import { checkRollingMigration, firstRollingMigrationVersion, type RollingPostgresMigration, type WorkspaceTablePolicy } from "./postgresMigrationCompatibility";

const workerIdleTransactionTimeoutMillis = 2_000;

// pg accepts user and password from the query. The transfer tools also use
// libpq, which can load credentials from a service definition or password file.
const postgresCredentialParameters = new Set(["user", "password", "connectionstring", "service", "servicefile", "passfile"]);

export function isLoopbackDataService(host: string) {
  const address = host.replace(/^\[|\]$/g, "").toLowerCase();

  return address === "localhost" || address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
}

function postgresHost(url: URL) {
  return url.searchParams.get("host") || decodeURIComponent(url.hostname.replace(/^\[|\]$/g, ""));
}

export function requireVerifiedPostgresTransport(url: URL, allowInsecure: boolean) {
  const host = postgresHost(url);

  if (host.startsWith("/") || isLoopbackDataService(host)) return;
  const mode = url.searchParams.get("sslmode");

  if ((mode !== null && mode !== "verify-full") || url.searchParams.has("ssl")) {
    if (allowInsecure) return;
    throw new Error("Remote PostgreSQL requires sslmode=verify-full. For an insecure service, explicitly set DOCUMENT_EXTRACTION_ALLOW_INSECURE_DATA_SERVICES=true.");
  }

  url.searchParams.set("sslmode", "verify-full");
  url.searchParams.set("gssencmode", "disable");
}

export function parsePostgresUrl(value: string): URL {
  let url: URL;

  try {
    url = new URL(value);

    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2 || url.hash)
      throw new Error();
    // Reject malformed escape sequences before passing the URL to the driver.
    decodeURIComponent(value);
  } catch {
    throw new Error("DOCUMENT_EXTRACTION_POSTGRES_URL must be a PostgreSQL URL with a host and database.");
  }

  const routingParameters = new Set<string>();

  for (const name of url.searchParams.keys()) {
    if (postgresCredentialParameters.has(name.toLowerCase())) {
      throw new Error("Put PostgreSQL credentials in the URL authority (user:password@host), without credential query parameters.");
    }

    if (!/^(?:host(?:addr)?|ssl\w*|gssencmode)$/i.test(name)) continue;

    if (name === "hostaddr" || name !== name.toLowerCase() || routingParameters.has(name)) {
      throw new Error("PostgreSQL connection parameters must use a single host and one value per TLS option.");
    }

    routingParameters.add(name);
  }

  if (!postgresHost(url) || postgresHost(url).includes(",")) throw new Error("Configure a single PostgreSQL host.");

  return url;
}

/** One pool per runtime or test database. Call end() when its owner shuts down. */
export function createPostgresPool(
  url: URL,
  {
    max = 10,
    connectionTimeoutMillis = 5_000,
    queryTimeoutMillis = 10_000,
    onIdleError = () => console.warn("An idle PostgreSQL connection was lost."),
    ca,
    idleTransactionTimeoutMillis,
    lockTimeoutMillis = idleTransactionTimeoutMillis === undefined ? undefined : 3_000,
    expectedRole,
  }: {
    max?: number; connectionTimeoutMillis?: number; queryTimeoutMillis?: number;
    onIdleError?: (error: Error) => void; ca?: string; idleTransactionTimeoutMillis?: number;
    lockTimeoutMillis?: number; expectedRole?: { login: string; owner: string };
  } = {},
) {
  // Explicit URL options take precedence over ambient PGOPTIONS.
  const connection = parsePostgresUrl(url.href);
  const options = connection.searchParams.get("options") || "-c client_min_messages=notice";

  // Release locks from a frozen client even when its socket is still open, and
  // bound the caller's wait when PostgreSQL is still executing the holder's query.
  const statementTimeoutMillis = queryTimeoutMillis - Math.min(1_000, Math.floor(queryTimeoutMillis / 2));

  const timeouts = [
    ` -c statement_timeout=${statementTimeoutMillis}`,
    lockTimeoutMillis === undefined ? "" : ` -c lock_timeout=${lockTimeoutMillis}`,
    idleTransactionTimeoutMillis === undefined ? "" : ` -c idle_in_transaction_session_timeout=${idleTransactionTimeoutMillis}`,
  ].join("");

  connection.searchParams.set("options", options + timeouts);

  if (!connection.searchParams.has("application_name")) connection.searchParams.set("application_name", "document-extraction");
  let Connection: typeof Client | undefined;

  if (ca || connection.searchParams.get("sslmode") === "verify-full") {
    const root = connection.searchParams.get("sslrootcert");
    const certificate = connection.searchParams.get("sslcert");
    const privateKey = connection.searchParams.get("sslkey");
    const host = postgresHost(connection);
    const negotiation = connection.searchParams.get("sslnegotiation");

    if (negotiation !== null && negotiation !== "postgres" && negotiation !== "direct") {
      throw new Error("PostgreSQL sslnegotiation must be postgres or direct.");
    }

    const sslnegotiation: ClientConfig["sslnegotiation"] = negotiation ?? undefined;

    // Reload trust for each new connection so a pooled runtime follows CA rotation.
    Connection = class VerifiedPostgresClient extends Client {
      constructor(config?: ClientConfig) {
        super({
          ...config,
          sslnegotiation,
          ssl: {
            ca: ca ?? (root && root !== "system" ? readFileSync(root, "utf8") : undefined),
            cert: certificate ? readFileSync(certificate, "utf8") : undefined,
            key: privateKey ? readFileSync(privateKey, "utf8") : undefined,
            rejectUnauthorized: true,
            checkServerIdentity: (_hostname, peer) => checkServerIdentity(host, peer),
          },
        });
      }
    };

    // Do not let the connection-string parser override the verified TLS options.
    for (const key of ["sslmode", "sslrootcert", "sslcert", "sslkey", "ssl", "sslnegotiation"]) connection.searchParams.delete(key);
  }

  const pool = new Pool({
    connectionString: connection.href, max, connectionTimeoutMillis, query_timeout: queryTimeoutMillis, Client: Connection,
    onConnect: expectedRole === undefined ? undefined : async (client) => {
      const result = await client.query<{ role: string; login: string; restricted: boolean }>(`
        SELECT current_user AS role, session_user AS login,
          NOT r.rolsuper AND NOT r.rolbypassrls
          AND NOT pg_has_role(r.oid, d.datdba, 'MEMBER')
          AND NOT COALESCE(pg_has_role(r.oid, owner.oid, 'MEMBER'), false) AS restricted
        FROM pg_roles r
        JOIN pg_database d ON d.datname = current_database()
        LEFT JOIN pg_roles owner ON owner.rolname = $1
        WHERE r.rolname = current_user
      `, [expectedRole.owner]);

      const identity = result.rows[0];

      if (identity?.role !== expectedRole.login || identity.login !== expectedRole.login || !identity.restricted) {
        throw new Error("PostgreSQL did not open a session as the restricted application role. Remove superuser, BYPASSRLS and owner role membership.");
      }
    },
  });

  pool.on("error", onIdleError);

  if (idleTransactionTimeoutMillis !== undefined) {
    // Better Auth checks out pool clients directly. Its next query will reject
    // if PostgreSQL ended the transaction while no query was active.
    pool.on("connect", (client) => client.on("error", () => {}));
  }

  return pool;
}

export function isPostgresLockUnavailable(error: unknown): error is DatabaseError & { code: "55P03" } {
  return error instanceof DatabaseError && error.code === "55P03";
}

/** Replay only complete transactions whose effects are all transactional. */
export async function retryPostgresTransaction<T>(work: () => Promise<T>): Promise<T> {
  for (let retries = 0; ; retries += 1) {
    try {
      return await work();
    } catch (error) {
      if (retries >= 2 || !(error instanceof DatabaseError) || (error.code !== "40P01" && error.code !== "40001")) throw error;
    }
  }
}

export async function checkPostgres(url: URL, connectionTimeoutMillis?: number, ca?: string) {
  const pool = createPostgresPool(url, { max: 1, connectionTimeoutMillis, ca });

  let version: number;

  try {
    const result = await pool.query<{ server_version_num: string }>("SHOW server_version_num");
    version = Number(result.rows[0]?.server_version_num);
  } catch (error) {
    throw new Error("Could not connect to PostgreSQL. Check the URL, credentials and database permissions.", { cause: error });
  } finally {
    await pool.end();
  }

  if (!(version >= 160000)) throw new Error("PostgreSQL 16 or later is required.");
}

// The services host uses a Unix socket for queries. Check its network listener separately without
// granting the host a network pg_hba entry just for this probe. Managed PostgreSQL supports direct TLS.
export function checkManagedPostgresListener(host: string, port: number, ca: string) {
  return new Promise<void>((resolve, reject) => {
    const options: ConnectionOptions = {
      host, port, ca, ALPNProtocols: ["postgresql"],
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(host, certificate),
    };

    if (!isIP(host)) options.servername = host;
    const socket = connect(options);

    const timer = setTimeout(() => socket.destroy(new Error("Managed PostgreSQL TLS handshake timed out.")), 5_000);

    socket.once("error", reject);
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("Managed PostgreSQL closed the connection before TLS verification."));
    });
    socket.once("secureConnect", () => {
      if (socket.alpnProtocol === "postgresql") resolve();
      else reject(new Error("Managed PostgreSQL did not negotiate its TLS protocol."));
      socket.destroy();
    });
  });
}

export async function postgresRoundTrip(url: URL) {
  const pool = createPostgresPool(url, { max: 1 });

  try {
    const client = await pool.connect();

    try {
      const start = performance.now();
      await client.query("SELECT 1");

      return performance.now() - start;
    } finally {
      client.release();
    }
  } catch (error) {
    throw new Error("Could not connect to PostgreSQL to measure latency.", { cause: error });
  } finally {
    await pool.end();
  }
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

const provisioningLogSettings = [
  ["log_statement", "none"],
  ["log_min_duration_statement", "-1"],
  ["log_parameter_max_length", "0"],
  ["log_min_duration_sample", "-1"],
  ["log_transaction_sample_rate", "0"],
  ["log_min_error_statement", "panic"],
] as const;

async function createPostgresLogin(client: PoolClient, url: URL, installerOwner = false) {
  const role = escapeIdentifier(decodeURIComponent(url.username));
  const verifier = escapeLiteral(scramVerifier(decodeURIComponent(url.password)));

  await client.query(`
    SELECT set_config(setting, value, $3)
    FROM unnest($1::text[], $2::text[]) AS configuration(setting, value)
    WHERE has_parameter_privilege(setting, 'SET')
  `, [provisioningLogSettings.map(([name]) => name), provisioningLogSettings.map(([, value]) => value), !installerOwner]);
  await client.query(`CREATE ROLE ${role} LOGIN ${installerOwner ? "CREATEROLE " : ""}PASSWORD ${verifier}`);
}

export async function provisionManagedPostgres(adminUrl: URL, ownerUrl: URL) {
  const pool = createPostgresPool(adminUrl, { max: 1, connectionTimeoutMillis: 400 });
  const user = decodeURIComponent(ownerUrl.username);
  const database = decodeURIComponent(ownerUrl.pathname.slice(1));
  const owner = escapeIdentifier(user);

  try {
    const client = await pool.connect();

    try {
      const existingRole = await client.query<{ rolcreaterole: boolean }>("SELECT rolcreaterole FROM pg_roles WHERE rolname = $1", [user]);

      if (!existingRole.rowCount) {
        await createPostgresLogin(client, ownerUrl, true);
      } else if (!existingRole.rows[0]?.rolcreaterole) {
        await client.query(`ALTER ROLE ${owner} CREATEROLE`);
      }

      const logSettings = provisioningLogSettings.map(([name]) => escapeIdentifier(name)).join(", ");
      await client.query(`GRANT SET ON PARAMETER ${logSettings} TO ${owner}`);
      const existingDatabase = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);

      if (!existingDatabase.rowCount) await client.query(`CREATE DATABASE ${escapeIdentifier(database)} OWNER ${owner}`);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

export async function withWorkspaceTransaction<T>(
  pool: Pool,
  workspaceId: string,
  operation: (client: PoolClient) => Promise<T>,
  options?: { synchronousCommit?: boolean },
): Promise<T> {
  return scopedWorkspaceTransaction(pool, workspaceId, "write", operation, options);
}

export function withWorkspaceCleanupTransaction<T>(
  pool: Pool, workspaceId: string, operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return scopedWorkspaceTransaction(pool, workspaceId, "cleanup", operation);
}

type WorkspaceTransactionMode = "write" | "read" | "snapshot" | "cleanup";

async function scopedWorkspaceTransaction<T>(
  pool: Pool,
  workspaceId: string,
  mode: WorkspaceTransactionMode,
  operation: (client: PoolClient) => Promise<T>,
  { synchronousCommit = true }: { synchronousCommit?: boolean } = {},
): Promise<T> {
  const durability = synchronousCommit ? "" : "; SET LOCAL synchronous_commit = off";

  const begin = mode === "snapshot" ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
    : mode === "read" ? "BEGIN READ ONLY" : "BEGIN";

  return transact(pool, `${begin}; SET LOCAL app.workspace_id = ${escapeLiteral(workspaceId)}${durability}`, async (client) => {
    if (mode === "write") await assertLivePostgresWorkspace(postgresDatabase(client), workspaceId);

    return operation(client);
  });
}

const workspaceTransaction = new AsyncLocalStorage<{
  pool: Pool; binding: symbol; workspaceId: string; client: PoolClient; active: boolean; mode: WorkspaceTransactionMode;
}>();

export function bindPostgresWorkspace(pool: Pool, workspaceId: string) {
  const binding = Symbol();

  type Options = { synchronousCommit?: boolean; joinWorkspaceTransaction?: boolean; retry?: boolean };

  function run<T>(mode: WorkspaceTransactionMode, operation: (client: PoolClient) => Promise<T>, options?: Options) {
    const current = workspaceTransaction.getStore();

    if (mode !== "snapshot" && current?.active && current.pool === pool && current.workspaceId === workspaceId
      && (current.binding === binding || options?.joinWorkspaceTransaction)) {
      if (mode === "write" && current.mode !== "write") {
        return assertLivePostgresWorkspace(postgresDatabase(current.client), workspaceId).then(() => operation(current.client));
      }

      return operation(current.client);
    }

    const execute = () => scopedWorkspaceTransaction(pool, workspaceId, mode, async (client) => {
      const scope = { pool, binding, workspaceId, client, active: true, mode };

      try {
        return await workspaceTransaction.run(scope, () => operation(client));
      } finally {
        scope.active = false;
      }
    }, options);

    return options?.retry ? retryPostgresTransaction(execute) : execute();
  }

  return {
    transaction: <T>(operation: (client: PoolClient) => Promise<T>, options?: Options) => run("write", operation, options),
    read: <T>(operation: (client: PoolClient) => Promise<T>, options?: Pick<Options, "joinWorkspaceTransaction">) => run("read", operation, options),
    readSnapshot: <T>(operation: (client: PoolClient) => Promise<T>) => run("snapshot", operation),
    cleanupTransaction: <T>(operation: (client: PoolClient) => Promise<T>, options?: Pick<Options, "synchronousCommit">) => run("cleanup", operation, options),
  };
}

async function transact<T>(pool: Pool, begin: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  let discardConnection = false;
  const onConnectionError = (error: Error) => { connectionError = error; };

  // pg-pool's idle error listener is detached while the client is checked out.
  client.on("error", onConnectionError);

  try {
    await client.query(begin);
    const result = await operation(client);
    await client.query("COMMIT");

    return result;
  } catch (error) {
    if (!connectionError) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discardConnection = true;
      }
    }

    throw connectionError ?? error;
  } finally {
    client.off("error", onConnectionError);
    client.release(discardConnection || Boolean(connectionError));
  }
}

function scopedConnection(ownerUrl: URL, installationSecret: string) {
  const identity = `${decodeURIComponent(ownerUrl.username)}\0${decodeURIComponent(ownerUrl.pathname.slice(1))}`;
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 32);
  const url = new URL(ownerUrl);
  url.username = `de_app_${hash}`;
  url.password = createHmac("sha256", installationSecret).update("postgres-app-role\0").update(identity).digest("hex");

  return url;
}

export function postgresMachineUrl(url: URL, machineId: string) {
  const connection = new URL(url);
  connection.searchParams.set("application_name", `de-machine:${machineId}`);

  return connection;
}

export async function withPostgresMachineSessionTermination<T>(
  ownerUrl: URL, secret: string,
  work: (terminate: (machineId: string) => Promise<{ terminated: number; remaining: number }>) => Promise<T>,
) {
  const operatorUrl = new URL(ownerUrl);
  operatorUrl.searchParams.set("application_name", "document-extraction-machine-removal");
  const ownerPool = createPostgresPool(operatorUrl, { max: 1 });
  const appPool = createApplicationPostgresPool(operatorUrl, secret, 1);
  const clients: PoolClient[] = [];

  try {
    // A departing machine may lose admission before the termination query runs.
    // Open both sessions first. Each login may signal its own sessions.
    clients.push(await ownerPool.connect());
    clients.push(await appPool.connect());

    return await work(async (machineId) => {
      const tags = [`de-machine:${machineId}`, `de-events:${machineId}`];
      let terminated = 0;
      let remaining = 0;

      for (const client of clients) {
        const result = await client.query<{ pid: number; terminated: boolean }>(`
          SELECT pid, pg_terminate_backend(pid, 1000) AS terminated
          FROM pg_stat_activity
          WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
            AND usename = session_user AND application_name = ANY($1::text[])
        `, [tags]);

        const unconfirmed: number[] = [];

        for (const session of result.rows) {
          if (!session.terminated) unconfirmed.push(session.pid);
        }

        const active = unconfirmed.length ? (await client.query(
          "SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1::int[]) AND application_name = ANY($2::text[])",
          [unconfirmed, tags],
        )).rows.length : 0;

        terminated += result.rows.length - active;
        remaining += active;
      }

      return { terminated, remaining };
    });
  } finally {
    for (const client of clients) client.release();
    await Promise.all([ownerPool.end(), appPool.end()]);
  }
}

export async function readPostgresApplicationConnectionLimit(ownerUrl: URL, machineLimit: number) {
  const pool = createPostgresPool(ownerUrl, { max: 1 });

  try {
    const result = await pool.query<{ usable: number }>(`
      SELECT current_setting('max_connections')::integer
        - current_setting('superuser_reserved_connections')::integer
        - current_setting('reserved_connections')::integer AS usable
    `);

    const usable = result.rows[0]?.usable ?? 0;
    // Keep the dedicated LISTEN session outside the request and maintenance pools.
    const available = usable - 1 - Math.max(4, Math.ceil(usable * 0.1));

    if (available < 1) throw new Error("PostgreSQL has no connection capacity for the application pool.");

    return Math.min(machineLimit, available);
  } finally {
    await pool.end();
  }
}

export function createApplicationPostgresPool(ownerUrl: URL, installationSecret: string, max: number) {
  const url = scopedConnection(ownerUrl, installationSecret);
  const options = url.searchParams.get("options");
  url.searchParams.set("options", `${options ? `${options} ` : ""}-c synchronous_commit=on`);

  // Better Auth hashes passwords between queries in a sign-up transaction.
  return createPostgresPool(url, {
    max, idleTransactionTimeoutMillis: 8_000,
    expectedRole: { login: url.username, owner: decodeURIComponent(ownerUrl.username) },
  });
}

/** Owns a dedicated restricted session for asynchronous notifications. */
export async function openPostgresListener(
  ownerUrl: URL, secret: string, machineId: string, channels: readonly string[],
  onNotification: (channel: string, payload: string) => void,
) {
  const url = scopedConnection(ownerUrl, secret);
  url.searchParams.set("application_name", `de-events:${machineId}`);
  const pool = createPostgresPool(url, { max: 1, expectedRole: { login: url.username, owner: decodeURIComponent(ownerUrl.username) } });
  const { promise: disconnected, resolve: lost } = Promise.withResolvers<void>();
  let closing: Promise<void> | undefined;

  try {
    const client = await pool.connect();
    client.on("error", () => lost());
    client.on("end", lost);
    client.on("notification", ({ channel, payload }) => {
      if (payload !== undefined) onNotification(channel, payload);
    });

    const close = () => {
      closing ??= (async () => {
        lost();
        client.release(true);
        await pool.end();
      })();

      return closing;
    };

    try {
      await client.query(`BEGIN; ${channels.map((channel) => `LISTEN ${escapeIdentifier(channel)}`).join("; ")}; COMMIT`);
    } catch (error) {
      await close();
      throw error;
    }

    return { disconnected, close };
  } catch (error) {
    if (!pool.ended) await pool.end();
    throw error;
  }
}

async function transaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  return transact(pool, "BEGIN", operation);
}

type PostgresParameter = string | number | boolean | bigint | null | Uint8Array | Date | readonly string[];

export function postgresUtcTimestamp(expression: string) {
  return `to_char((${expression}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

export type PostgresDatabase = {
  all<Row extends object>(sql: string, ...parameters: PostgresParameter[]): Promise<Row[]>;
  get<Row extends object>(sql: string, ...parameters: PostgresParameter[]): Promise<Row | null>;
  run(sql: string, ...parameters: PostgresParameter[]): Promise<number>;
  transaction<T>(work: (database: PostgresDatabase) => Promise<T>): Promise<T>;
  forWorkspace(workspaceId: string): PostgresDatabase;
};

const controlTransaction = new AsyncLocalStorage<{ pool: Pool; client: PoolClient; active: boolean }>();

export function postgresDatabase(poolOrClient: Pool | PoolClient): PostgresDatabase {
  if ("release" in poolOrClient) return postgresQueries(() => poolOrClient);
  const connection = poolOrClient;

  function activeClient() {
    // Commit-time session and authorization checks share the product transaction's client.
    const workspace = workspaceTransaction.getStore();

    if (workspace?.pool === connection && workspace.active) return workspace.client;
    const scope = controlTransaction.getStore();

    return scope?.pool === connection && scope.active ? scope.client : undefined;
  }

  const unscopedClient = () => {
    const scope = controlTransaction.getStore();

    return scope?.pool === connection && scope.active ? scope.client : undefined;
  };

  function forWorkspace(workspaceId: string): PostgresDatabase {
    const binding = bindPostgresWorkspace(connection, workspaceId);

    const scope = <T>(work: (client: PoolClient) => Promise<T>): Promise<T> => {
      const current = workspaceTransaction.getStore();

      if (current?.pool === connection && current.active) {
        if (current.workspaceId !== workspaceId) throw new Error("Cannot change the Workspace of an active transaction");

        return work(current.client);
      }

      const client = unscopedClient();

      // Control stores also scope bootstrap, revocation and post-revocation cleanup.
      // Their accepting transactions take the live lock explicitly.
      if (!client) return binding.cleanupTransaction(work);

      return (async () => {
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [workspaceId]);
        const current = { pool: connection, workspaceId, binding: Symbol(), client, active: true, mode: "cleanup" as const };

        try {
          const result = await workspaceTransaction.run(current, () => work(client));
          await client.query("SELECT set_config('app.workspace_id', '', true)");

          return result;
        } finally {
          current.active = false;
        }
      })();
    };

    const scoped: PostgresDatabase = {
      all: (sql, ...parameters) => scope((client) => postgresDatabase(client).all(sql, ...parameters)),
      get: (sql, ...parameters) => scope((client) => postgresDatabase(client).get(sql, ...parameters)),
      run: (sql, ...parameters) => scope((client) => postgresDatabase(client).run(sql, ...parameters)),
      transaction: (work) => scope(() => work(scoped)),
      forWorkspace,
    };

    return scoped;
  }

  const database = postgresQueries(() => activeClient() ?? connection, async (work) => {
    if (activeClient()) return work(database);

    return transaction(connection, async (client) => {
      const scope = { pool: connection, client, active: true };

      try {
        return await controlTransaction.run(scope, () => work(database));
      } finally {
        scope.active = false;
      }
    });
  }, forWorkspace);

  return database;
}

function postgresQueries(
  connection: () => Pool | PoolClient,
  runInTransaction?: PostgresDatabase["transaction"],
  forWorkspace: PostgresDatabase["forWorkspace"] = () => { throw new Error("Workspace scoping requires a pool"); },
): PostgresDatabase {
  const database: PostgresDatabase = {
    async all<Row extends object>(sql: string, ...parameters: PostgresParameter[]) {
      const result = await connection().query<Row>(sql, parameters);

      return result.rows;
    },
    async get<Row extends object>(sql: string, ...parameters: PostgresParameter[]) {
      const result = await connection().query<Row>(sql, parameters);

      return result.rows[0] ?? null;
    },
    async run(sql, ...parameters) {
      const result = await connection().query(sql, parameters);

      return result.rowCount ?? 0;
    },
    transaction: runInTransaction ?? ((work) => work(database)),
    forWorkspace,
  };

  return database;
}

export async function readCapturedPostgresMail(ownerUrl: URL, filter?: { recipient: string; type: string }) {
  const pool = createPostgresPool(ownerUrl, { max: 1 });

  try {
    const result = await pool.query<{ occurred_at: string; recipient: string; subject: string; action_url: string | null; type: string }>(`
      SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
             recipient, subject, action_url, type
      FROM (
        (SELECT id, occurred_at, recipient, subject, action_url, message->>'type' AS type FROM installation_mail
         WHERE ($1::text IS NULL OR recipient = $1) AND ($2::text IS NULL OR message->>'type' = $2)
         ORDER BY occurred_at DESC, id DESC LIMIT 10)
        UNION ALL
        (SELECT id, occurred_at, recipient, subject, action_url, message->>'type' AS type FROM workspace_mail
         WHERE ($1::text IS NULL OR recipient = $1) AND ($2::text IS NULL OR message->>'type' = $2)
         ORDER BY occurred_at DESC, id DESC LIMIT 10)
      ) recent
      ORDER BY recent.occurred_at DESC, recent.id DESC LIMIT 10
    `, [filter?.recipient, filter?.type]);

    return result.rows.reverse();
  } finally {
    await pool.end();
  }
}

/** The worker's bounded cross-Workspace pool is separate from request transactions. */
export function createPostgresMaintenanceDatabase(ownerUrl: URL, { runtime = false } = {}) {
  const pool = createPostgresPool(ownerUrl, { max: 4, idleTransactionTimeoutMillis: runtime ? workerIdleTransactionTimeoutMillis : undefined });

  return { db: postgresDatabase(pool), close: () => pool.end() };
}

/** Maintenance enumerates scopes, then each store works through the restricted app pool. */
export async function listPostgresProductWorkspaces(ownerUrl: URL, work: "extraction" | "source-cleanup") {
  const pool = createPostgresPool(ownerUrl, { max: 1 });

  const query = work === "extraction"
    ? `SELECT workspace_id FROM jobs WHERE status IN ('queued', 'processing')
       UNION SELECT workspace_id FROM document_packets WHERE status IN ('queued', 'processing', 'materializing')`
    : `SELECT workspace_id FROM source_file_deletion_intents
       UNION SELECT workspace_id FROM source_files WHERE deleted_at IS NULL AND (retained = 0 OR retained_key IS NOT NULL)`;

  try {
    const result = await pool.query<{ workspace_id: string }>(`${query} ORDER BY workspace_id`);

    return result.rows.map((row) => row.workspace_id);
  } finally {
    await pool.end();
  }
}

/** Only maintenance can discover Evaluation cleanup work across Workspaces. */
export async function listEvaluationCleanupWorkspaces(ownerUrl: URL): Promise<string[]> {
  const pool = createPostgresPool(ownerUrl, { max: 1 });

  try {
    const result = await pool.query<{ workspace_id: string }>(
      "SELECT DISTINCT workspace_id FROM evaluation_document_deletion_intents ORDER BY workspace_id",
    );

    return result.rows.map((row) => row.workspace_id);
  } finally {
    await pool.end();
  }
}

export type PostgresWorkspaceDeletionLease = { claimToken: string; signal?: AbortSignal };

export type PostgresWorkspaceCleanupPhase = "prepare" | "retained_objects" | "working_objects" | "database";

/** Call inside the transaction that will use the deletion lease. */
export async function lockPostgresWorkspaceDeletionLease(
  db: PostgresDatabase, workspaceId: string, lease: PostgresWorkspaceDeletionLease, { erasesSources = false } = {},
) {
  lease.signal?.throwIfAborted();
  // Let PostgreSQL release the guard even if the worker dies during a blocked
  // query. Bound the server statement below the client query timeout as well.
  await db.run("SET LOCAL client_connection_check_interval = '100ms'; SET LOCAL statement_timeout = '5s'");

  // Fenced Workspace erasure still holds this row while it deletes each Source.
  if (erasesSources) await db.run("SET LOCAL idle_in_transaction_session_timeout = '75s'");

  const locked = await db.get<{ cleanup_phase: PostgresWorkspaceCleanupPhase }>(
    `WITH locked AS MATERIALIZED (
      SELECT cleanup_phase, lease_expires_at FROM workspace_deletion_intents
      WHERE workspace_id = $1 AND claim_token = $2 FOR UPDATE
    )
    SELECT cleanup_phase FROM locked WHERE lease_expires_at > clock_timestamp()`,
    workspaceId, lease.claimToken,
  );

  if (!locked) throw new Error("Workspace deletion lease expired or was transferred");
  lease.signal?.throwIfAborted();

  return locked.cleanup_phase;
}

/** Removes a deleted Workspace's MCP grants and their OAuth provider references atomically. */
export async function erasePostgresWorkspaceMcpGrants(ownerUrl: URL, workspaceId: string, lease?: PostgresWorkspaceDeletionLease) {
  const pool = createPostgresPool(ownerUrl, { max: 1, idleTransactionTimeoutMillis: lease ? workerIdleTransactionTimeoutMillis : undefined });

  try {
    await transaction(pool, async (client) => {
      if (lease) await lockPostgresWorkspaceDeletionLease(postgresDatabase(client), workspaceId, lease);

      // Delete the provider's grant references before deleting the IDs they use.
      for (const table of ['"oauthRefreshToken"', '"oauthAccessToken"', '"oauthConsent"']) {
        await client.query(`DELETE FROM ${table}
          WHERE "referenceId" IN (SELECT id FROM mcp_grants WHERE workspace_id = $1)
        `, [workspaceId]);
      }

      await client.query("DELETE FROM mcp_grants WHERE workspace_id = $1", [workspaceId]);
    });
  } finally {
    await pool.end();
  }
}

async function vacuumWorkspaceTables(
  ownerUrl: URL, tables: ReadonlySet<string>, signal?: AbortSignal, acknowledge?: (table: string) => Promise<number>,
) {
  if (!tables.size) return;
  signal?.throwIfAborted();
  // VACUUM runs in autocommit, with a server deadline shorter than the client deadline.
  const pool = createPostgresPool(ownerUrl, { max: 1, queryTimeoutMillis: 30 * 60_000 + 5_000 });

  try {
    const client = await pool.connect();
    let cancelled = false;

    const cancel = () => {
      cancelled = true;
      client.release(true);
    };

    signal?.addEventListener("abort", cancel, { once: true });

    try {
      signal?.throwIfAborted();
      await client.query("SET statement_timeout = '30min'; SET lock_timeout = '30s'; SET client_connection_check_interval = '100ms'");

      for (const table of tables) {
        signal?.throwIfAborted();
        await client.query(`VACUUM ${escapeIdentifier(table)}`);
        await acknowledge?.(table);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);

      if (!cancelled) client.release();
    }
  } finally {
    await pool.end();
  }
}

/** Tables are supplied in dependent-first order by the migrations that own them. */
export async function erasePostgresWorkspaceRows(ownerUrl: URL, workspaceId: string, tables: readonly string[], lease?: PostgresWorkspaceDeletionLease) {
  const pool = createPostgresPool(ownerUrl, { max: 1, idleTransactionTimeoutMillis: lease ? workerIdleTransactionTimeoutMillis : undefined });
  const db = postgresDatabase(pool);
  const batchSize = 1000;

  function withLease<T>(work: (db: PostgresDatabase) => Promise<T>) {
    if (!lease) return work(db);

    return db.transaction(async (tx) => {
      await lockPostgresWorkspaceDeletionLease(tx, workspaceId, lease);
      // The progress pool can reconnect while the separate VACUUM session runs.
      await tx.run("SET LOCAL synchronous_commit = on");

      return work(tx);
    });
  }

  try {
    if (!lease) await pool.query("SET synchronous_commit = on");

    const progress = lease ? await withLease(async (tx) => {
      const state = await tx.get<{ database_rows_erased: boolean; pending_vacuum_tables: string[] }>(
        "SELECT database_rows_erased, pending_vacuum_tables FROM workspace_deletion_intents WHERE workspace_id = $1", workspaceId,
      );

      if (!state) throw new Error("Workspace deletion progress is missing");

      return state;
    }) : null;

    const affected = new Set(progress?.pending_vacuum_tables);

    if (!progress?.database_rows_erased) {
      for (const table of tables) {
        const name = escapeIdentifier(table);
        let deleted: number;

        do {
          deleted = await withLease(async (tx) => {
            const rows = await tx.run(`
              WITH batch AS (SELECT ctid FROM ${name} WHERE workspace_id = $1 LIMIT $2 FOR UPDATE)
              DELETE FROM ${name} WHERE ctid IN (SELECT ctid FROM batch)
            `, workspaceId, batchSize);

            if (lease && rows > 0 && !affected.has(table)) {
              await tx.run(`UPDATE workspace_deletion_intents SET pending_vacuum_tables = array_append(pending_vacuum_tables, $2)
                WHERE workspace_id = $1`, workspaceId, table);
            }

            return rows;
          });

          if (deleted > 0) affected.add(table);
        } while (deleted === batchSize);
      }

      if (lease) {
        await withLease((tx) => tx.run(
          "UPDATE workspace_deletion_intents SET database_rows_erased = true WHERE workspace_id = $1", workspaceId,
        ));
      }
    }

    await vacuumWorkspaceTables(ownerUrl, affected, lease?.signal, lease ? (table) => withLease((tx) => tx.run(
      `UPDATE workspace_deletion_intents SET pending_vacuum_tables = array_remove(pending_vacuum_tables, $2)
        WHERE workspace_id = $1`, workspaceId, table,
    )) : undefined);
  } finally {
    await pool.end();
  }
}

/** Hold this lock through a Workspace write so revocation and erasure cannot overtake it. */
export async function lockLivePostgresWorkspace(tx: PostgresDatabase, workspaceId: string): Promise<boolean> {
  return await workspaceWriteBlock(tx, workspaceId) === null;
}

async function workspaceWriteBlock(tx: PostgresDatabase, workspaceId: string) {
  const workspace = await tx.get("SELECT id FROM workspaces WHERE id = $1 FOR KEY SHARE", workspaceId);

  // Use a fresh statement snapshot after waiting on a concurrent deletion request.
  if (await tx.get("SELECT 1 FROM workspace_deletion_intents WHERE workspace_id = $1", workspaceId)) return "workspace_deleting";

  return workspace ? null : "not_found";
}

/** Use inside the accepting transaction for writes to Workspace control records. */
export async function assertLivePostgresWorkspace(tx: PostgresDatabase, workspaceId: string) {
  const blocked = await workspaceWriteBlock(tx, workspaceId);

  if (blocked === "workspace_deleting") throw new HttpError(409, blocked, "Workspace deletion is in progress");

  if (blocked === "not_found") throw new HttpError(404, blocked, "Workspace not found");
}

export type PostgresMigration = {
  version: number;
  workspaceTables?: readonly WorkspaceTablePolicy[];
  up(client: PoolClient, access: {
    grantApplicationAccess(table: string, privileges: readonly ("SELECT" | "INSERT" | "UPDATE" | "DELETE")[]): Promise<void>;
    exposeWorkspaceOperation(signature: string, returns: string, sql: string): Promise<void>;
  }): Promise<void>;
};

const installationMigrationLock = 114758413;

export function lockInstallationMigration(db: PostgresDatabase) {
  return db.run("SELECT pg_advisory_xact_lock($1, 1)", installationMigrationLock);
}

export async function lockPostgresMachineRegistration(db: PostgresDatabase) {
  await db.run("SELECT pg_advisory_xact_lock_shared($1, 1)", installationMigrationLock);
}

export async function assertInstallationRestoreReady(db: PostgresDatabase, archive?: string) {
  if (!await db.get("SELECT 1 WHERE to_regclass('document_extraction_restore.pending') IS NOT NULL")) return;
  const record = await db.get<{ archive: string }>("SELECT archive FROM document_extraction_restore.pending");

  if (!archive || record?.archive !== archive) {
    throw new Error("Installation restore is incomplete. Rerun the installer with the same --restore archive and directories.");
  }
}

export async function runPostgresMigrations(
  ownerUrl: URL,
  installationSecret: string,
  migrations: readonly (PostgresMigration | RollingPostgresMigration)[],
  target?: InstallationReleaseTarget,
  afterMigrate?: (db: PostgresDatabase, fresh: boolean) => Promise<void>,
  restoreArchive?: string,
) {
  // Allow five minutes for each DDL statement, but only five seconds for each lock.
  const pool = createPostgresPool(ownerUrl, { max: 1, queryTimeoutMillis: 301_000, lockTimeoutMillis: 5_000 });

  try {
    await transact(pool, "BEGIN; SET LOCAL synchronous_commit = on", async (client) => {
      const db = postgresDatabase(client);

      await lockInstallationMigration(db);
      await assertInstallationRestoreReady(db, restoreArchive);
      await client.query(`
        CREATE TABLE IF NOT EXISTS installation_schema_migrations (
          version integer PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      const scopedUrl = scopedConnection(ownerUrl, installationSecret);
      const role = escapeIdentifier(scopedUrl.username);
      const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [scopedUrl.username]);

      if (!existing.rowCount) {
        await createPostgresLogin(client, scopedUrl);
      }

      const identities = await client.query<{ schema: string; owner: string; database: string }>(
        "SELECT current_schema() AS schema, current_user AS owner, current_database() AS database",
      );

      const identity = identities.rows[0];

      if (!identity) throw new Error("PostgreSQL connection has no database identity.");

      const schema = escapeIdentifier(identity.schema);
      const owner = escapeIdentifier(identity.owner);
      const database = escapeIdentifier(identity.database);
      await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}; GRANT USAGE ON SCHEMA ${schema} TO ${role}`);

      const grantApplicationAccess: Parameters<PostgresMigration["up"]>[1]["grantApplicationAccess"] = async (table, privileges) => {
        await client.query(`GRANT ${privileges.join(", ")} ON ${schema}.${escapeIdentifier(table)} TO ${role}`);
      };

      async function protectWorkspaceTable(table: string, workspaceColumn = "workspace_id") {
        const name = `${schema}.${escapeIdentifier(table)}`;
        await client.query(`
          ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;
          ALTER TABLE ${name} FORCE ROW LEVEL SECURITY;
          CREATE POLICY workspace_scope ON ${name} TO ${role}
            USING (${escapeIdentifier(workspaceColumn)} = current_setting('app.workspace_id', true))
            WITH CHECK (${escapeIdentifier(workspaceColumn)} = current_setting('app.workspace_id', true));
          CREATE POLICY installation_maintenance ON ${name} TO ${owner} USING (true) WITH CHECK (true)
        `);
        await grantApplicationAccess(table, ["SELECT", "INSERT", "UPDATE", "DELETE"]);
      }

      // Migrations supply fixed SQL. Keep owner privileges inside explicitly granted operations.
      async function exposeWorkspaceOperation(signature: string, returns: string, sql: string, replace = false) {
        const name = `${schema}.${signature}`;
        await client.query(`
          CREATE ${replace ? "OR REPLACE " : ""}FUNCTION ${name} RETURNS ${returns}
            LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, ${schema}, pg_temp
            AS $operation$${sql}$operation$;
          REVOKE ALL ON FUNCTION ${name} FROM PUBLIC;
          GRANT EXECUTE ON FUNCTION ${name} TO ${role}
        `);
      }

      async function retireReplacedIndex(oldIndex: string, newIndex: string) {
        const oldName = `${schema}.${escapeIdentifier(oldIndex)}`;
        const newName = `${schema}.${escapeIdentifier(newIndex)}`;

        const replacement = await client.query(
          `SELECT 1 FROM pg_index original JOIN pg_index replacement USING (indrelid)
           WHERE original.indexrelid = $1::regclass AND replacement.indexrelid = $2::regclass
             AND NOT original.indisunique AND NOT original.indisexclusion AND NOT original.indisreplident
             AND replacement.indisvalid`,
          [oldName, newName],
        );

        if (!replacement.rowCount) throw new Error(`Cannot replace auxiliary index ${oldIndex} with ${newIndex}.`);
        await client.query(`DROP INDEX ${oldName}`);
      }

      const applied = await client.query<{ version: number }>("SELECT version FROM installation_schema_migrations");
      const versions = new Set(applied.rows.map(({ version }) => version));

      const knownVersions = new Set(migrations.map(({ version }) => version));
      const newerSchema = "The installation schema is newer than this release. Update this machine.";

      if (target && applied.rows.some(({ version }) => !knownVersions.has(version))) throw new Error(newerSchema);

      const hasRuntime = versions.has(9);
      const supportsRolling = versions.has(firstRollingMigrationVersion);

      const current = target && hasRuntime
        ? (await client.query<{ schema_release: string; oldest_supported_release: string | null }>(
            `SELECT schema_release, ${supportsRolling ? "oldest_supported_release" : "NULL::text AS oldest_supported_release"}
             FROM installation_runtime WHERE singleton`,
          )).rows[0]
        : undefined;

      let previousRelease: string | undefined;

      if (target && current) {
        if (target.release === current.schema_release) {
          previousRelease = current.oldest_supported_release ?? undefined;
        } else {
          const order = compareInstallationReleases(target.release, current.schema_release);

          if (order !== null && order <= 0) throw new Error(newerSchema);

          if (order === null && compareInstallationReleases(current.schema_release, current.schema_release) === 0) {
            throw new Error("Run migrate from this installation's release or a newer stable release.");
          }

          if (supportsRolling && order === 1 && target.previousRelease === current.schema_release) previousRelease = current.schema_release;
        }
      }

      const pending = migrations.filter(({ version }) => !versions.has(version));

      const exclusiveRuntime = pending.some((migration) =>
        "kind" in migration && migration.kind === "expand" && migration.requiresExclusiveRuntime,
      );

      if (exclusiveRuntime && target && hasRuntime) {
        const incompatible = await client.query(
          "SELECT 1 FROM machines WHERE release <> $1 LIMIT 1", [target.release],
        );

        if (incompatible.rowCount) {
          throw new Error("Stop and remove machines from older releases before migrating installation provider credentials.");
        }

        previousRelease = undefined;
      }

      for (const migration of pending) {
        if (!("kind" in migration)) {
          if (migration.version >= firstRollingMigrationVersion) {
            throw new Error(`Migration ${migration.version} must declare an expand or contract policy.`);
          }

          continue;
        }

        checkRollingMigration(migration, { release: target?.release, previousRelease });
      }

      if (pending.some((migration) => "kind" in migration && migration.kind === "contract")) {
        if (!target) throw new Error("Contract migrations require an installation release.");

        if (hasRuntime) {
          const incompatible = await client.query(
            "SELECT 1 FROM machines WHERE release <> ALL($1::text[]) LIMIT 1",
            [previousRelease ? [target.release, previousRelease] : [target.release]],
          );

          if (incompatible.rowCount) {
            throw new Error("Stop and remove machines outside the target compatibility range before running contract migrations.");
          }
        }
      }

      for (const migration of pending) {
        if ("kind" in migration) {
          for (const statement of migration.statements) await client.query(statement);

          if (migration.kind === "expand" && migration.replaceIndex) {
            await retireReplacedIndex(migration.replaceIndex.oldIndex, migration.replaceIndex.newIndex);
          }

          if (migration.kind === "expand" && migration.addOperation) {
            const { signature, returns, sql } = migration.addOperation;
            await exposeWorkspaceOperation(signature, returns, sql);
          }

          if (migration.kind === "expand" && migration.replaceOperation) {
            const { signature, returns, sql } = migration.replaceOperation;
            // PostgreSQL checks the existing signature and return type on replacement.
            await client.query("SELECT $1::regprocedure", [`${schema}.${signature}`]);
            await exposeWorkspaceOperation(signature, returns, sql, true);
          }
        } else {
          await migration.up(client, { grantApplicationAccess, exposeWorkspaceOperation });
        }

        for (const policy of migration.workspaceTables ?? []) await protectWorkspaceTable(policy.table, policy.workspaceColumn);
        await client.query("INSERT INTO installation_schema_migrations (version) VALUES ($1)", [migration.version]);
      }

      if (target) {
        await client.query(
          `INSERT INTO installation_runtime (singleton, schema_release, oldest_supported_release) VALUES (true, $1, $2)
           ON CONFLICT (singleton) DO UPDATE
           SET schema_release = excluded.schema_release, oldest_supported_release = excluded.oldest_supported_release
           WHERE (installation_runtime.schema_release, installation_runtime.oldest_supported_release)
             IS DISTINCT FROM (excluded.schema_release, excluded.oldest_supported_release)`,
          [target.release, previousRelease ?? null],
        );
      }

      await afterMigrate?.(postgresDatabase(client), !versions.has(1));
    });
  } finally {
    await pool.end();
  }
}

export function restrictPostgresInstallationSettings(db: PostgresDatabase, ownerUrl: URL, secret: string) {
  const role = escapeIdentifier(scopedConnection(ownerUrl, secret).username);

  return db.run(`REVOKE UPDATE ON installation_settings FROM ${role}`);
}

export async function withPostgresInstallationSettingsWrite<T>(ownerUrl: URL, work: (db: PostgresDatabase) => Promise<T>) {
  const pool = createPostgresPool(ownerUrl, { max: 1 });

  try {
    return await transaction(pool, (client) => work(postgresDatabase(client)));
  } finally {
    await pool.end();
  }
}

const installationDataOperationLock = 119000121;

export async function recoverAbandonedInstallationMaintenance(db: PostgresDatabase, id: string) {
  return await db.transaction(async (tx) => {
    const lock = await tx.get<{ acquired: boolean }>(`SELECT pg_try_advisory_xact_lock(${installationDataOperationLock}) AS acquired`);

    if (!lock?.acquired) return false;

    const recovered = await tx.run(
      `UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL
       WHERE maintenance_id = $1 AND retired_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM installation_relocation_receipts WHERE relocation_id = $1)`,
      id,
    );

    if (recovered) await tx.run("DELETE FROM installation_relocations WHERE NOT published");

    return recovered === 1;
  });
}

export class InstallationDataOperationBusy extends Error {
  constructor() {
    super("Another installation data operation is in progress.");
  }
}

export async function withPostgresDataOperation<T>(
  url: URL, work: (db: PostgresDatabase) => Promise<T>, stopPostgres?: () => Promise<void>,
): Promise<T> {
  const pool = createPostgresPool(url, { max: 3 });

  try {
    const client = await pool.connect();

    try {
      const lock = await client.query<{ acquired: boolean }>(`SELECT pg_try_advisory_lock(${installationDataOperationLock}) AS acquired`);

      if (!lock.rows[0]?.acquired) throw new InstallationDataOperationBusy();

      const result = await work(postgresDatabase(pool));

      if (stopPostgres) {
        // Keep the advisory lock until shutdown itself disconnects the session.
        client.on("error", () => {});
        await stopPostgres();
      }

      return result;
    } finally {
      // End the physical session so the operation lock is released even after an error.
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}

export async function openPostgresExportSnapshot(url: URL) {
  const pool = createPostgresPool(url, { max: 1 });

  try {
    const client = await pool.connect();
    // A lost session will reject the next query, including snapshot disposal.
    client.on("error", () => {});

    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await client.query<{ snapshot: string }>("SELECT pg_export_snapshot() AS snapshot");
      const snapshot = result.rows[0]?.snapshot;

      if (!snapshot) throw new Error("PostgreSQL did not export a snapshot.");

      return {
        db: postgresDatabase(client), snapshot,
        async [Symbol.asyncDispose]() {
          try {
            await client.query("ROLLBACK");
          } finally {
            client.release(true);
            await pool.end();
          }
        },
      };
    } catch (error) {
      client.release(true);
      throw error;
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
}

export async function withPostgresExportSnapshot<T>(
  url: URL,
  work: (db: PostgresDatabase, snapshot: string) => Promise<T>,
): Promise<T> {
  await using opened = await openPostgresExportSnapshot(url);

  return await work(opened.db, opened.snapshot);
}

export function postgresIdentifier(name: string) {
  return escapeIdentifier(name);
}

export async function verifyKitlessRecovery(db: PostgresDatabase, destination: string) {
  await assertInstallationRestoreReady(db);

  const identity = await db.get<{ destination: string | null }>(`
    SELECT s.destination FROM source_storage_installation s CROSS JOIN installation_runtime r
    WHERE s.singleton = 1 AND r.singleton AND NOT r.maintenance AND r.retired_at IS NULL FOR SHARE OF r
  `);

  if (identity?.destination !== destination) {
    throw new Error("The database and bucket do not match the recorded installation destination.");
  }

  if (await db.get("SELECT 1 FROM machines WHERE last_seen_at >= clock_timestamp() - interval '45 seconds' LIMIT 1")) {
    throw new Error("Stop all machines before recovering an installation without a recovery kit.");
  }
}

export async function resetPostgresApplicationPassword(ownerUrl: URL, secret: string, destination: string) {
  const pool = createPostgresPool(ownerUrl, { max: 1 });
  const app = scopedConnection(ownerUrl, secret);

  try {
    await transact(pool, "BEGIN", async (client) => {
      const db = postgresDatabase(client);

      await lockInstallationMigration(db);
      await verifyKitlessRecovery(db, destination);

      const role = escapeIdentifier(app.username);
      const verifier = escapeLiteral(scramVerifier(app.password));

      await client.query(`
        SELECT set_config(setting, value, true)
        FROM unnest($1::text[], $2::text[]) AS configuration(setting, value)
        WHERE has_parameter_privilege(setting, 'SET')
      `, [provisioningLogSettings.map(([name]) => name), provisioningLogSettings.map(([, value]) => value)]);
      await client.query(`ALTER ROLE ${role} PASSWORD ${verifier}`);
      await client.query(`
        DELETE FROM "oauthConsent";
        DELETE FROM "oauthAccessToken";
        DELETE FROM "oauthRefreshToken";
        DELETE FROM jwks;
        DELETE FROM verification;
        DELETE FROM "session";
        UPDATE mcp_grants SET revoked_at = COALESCE(revoked_at, ${postgresUtcTimestamp("statement_timestamp()")});
        UPDATE workspace_model_configuration SET credential_reentry_required = true;
        UPDATE source_storage_destinations SET credential_reentry_required = true;
      `);

      // Match Better Auth's encrypted JWK representation before publishing the new credentials.
      const keys = await generateExportedKeyPair(undefined);
      const privateKey = await symmetricEncrypt({ key: secret, data: JSON.stringify(keys.privateWebKey) });

      await db.run(`INSERT INTO jwks (id, "publicKey", "privateKey", "createdAt", alg, crv)
        VALUES ($1, $2, $3, clock_timestamp(), $4, $5)`, randomUUID(), JSON.stringify(keys.publicWebKey),
      JSON.stringify(privateKey), keys.alg, keys.publicWebKey.crv ?? null);

      if (await db.get(`SELECT 1 FROM pg_attribute WHERE attrelid = 'installation_settings'::regclass
        AND attname = 'provider_secrets_ciphertext' AND NOT attisdropped`)) {
        await db.run(`UPDATE installation_settings SET
          settings = CASE WHEN provider_secrets_ciphertext ? 'GOOGLE_CLIENT_SECRET' AND NOT settings ? 'GOOGLE_CLIENT_SECRET'
              THEN (settings - 'GOOGLE_CLIENT_ID') || '{"AUTH_GOOGLE_ENABLED":"false","AUTH_EMAIL_PASSWORD_ENABLED":"true"}'::jsonb
              ELSE settings END
            || CASE WHEN provider_secrets_ciphertext ? 'CLOUDFLARE_EMAIL_API_TOKEN' AND NOT settings ? 'CLOUDFLARE_EMAIL_API_TOKEN'
              THEN '{"EMAIL_PROVIDER":"local"}'::jsonb ELSE '{}'::jsonb END,
          provider_secrets_ciphertext = '{}'::jsonb WHERE id = 1`);
        await db.run(`UPDATE installation_settings SET settings = settings - 'CLOUDFLARE_ACCOUNT_ID'
          WHERE id = 1 AND NOT settings ? 'CLOUDFLARE_EMAIL_API_TOKEN' AND settings->>'EMAIL_PROVIDER' = 'local'`);
      }
    });
  } finally {
    await pool.end();
  }
}
