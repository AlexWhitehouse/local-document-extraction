import { createHash, createHmac } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { isIP, Socket } from "node:net";
import { checkServerIdentity, connect, type ConnectionOptions } from "node:tls";
import { Client, DatabaseError, escapeIdentifier, escapeLiteral, Pool, type ClientConfig, type PoolClient, type QueryResult } from "pg";

import { HttpError } from "./lib/http";
import { isString } from "../../shared/json";

export const workerIdleTransactionTimeoutMillis = 2_000;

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

const SOCKET_WRITE_SLICE_BYTES = 64 * 1024;

type WriteCallback = (error?: Error | null) => void;

/**
 * Bun copies a Unix socket's whole unsent buffer after each partial send. With
 * macOS's 8 KiB socket buffer, one 32 MiB Bind message took 1.3 s and 64 MiB took
 * 5 s. Handing the socket one slice per drain keeps large parameters linear.
 */
function pacedUnixSocket() {
  const socket = new Socket();
  const backlog: { bytes: Uint8Array; offset: number; done?: WriteCallback }[] = [];
  let draining = false;

  // Bun installs its Unix socket writer in connect(); pg first writes after this event.
  socket.once("connect", () => {
    const write = socket.write;

    const send = () => {
      for (let entry = backlog[0]; entry; entry = backlog[0]) {
        const end = Math.min(entry.offset + SOCKET_WRITE_SLICE_BYTES, entry.bytes.byteLength);
        const slice = entry.bytes.subarray(entry.offset, end);
        const last = end === entry.bytes.byteLength;

        entry.offset = end;

        if (last) backlog.shift();

        if (!write.call(socket, slice, undefined, last ? entry.done : undefined)) {
          draining = true;
          socket.once("drain", () => {
            draining = false;
            send();
          });

          return;
        }
      }
    };

    socket.write = (chunk: Uint8Array | string, encoding?: BufferEncoding | WriteCallback, callback?: WriteCallback) => {
      const done = encoding instanceof Function ? encoding : callback;
      const bytes = isString(chunk) ? Buffer.from(chunk, isString(encoding) ? encoding : "utf8") : chunk;

      backlog.push(done ? { bytes, offset: 0, done } : { bytes, offset: 0 });

      if (!draining) send();

      return !draining;
    };
  });

  socket.once("close", () => {
    for (const { done } of backlog.splice(0)) done?.(new Error("The PostgreSQL connection closed before the query was sent."));
  });

  return socket;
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
    stream: postgresHost(connection).startsWith("/") ? pacedUnixSocket : undefined,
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

export function withWorkspaceTransaction<T>(pool: Pool, workspaceId: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  return scopedWorkspaceTransaction(pool, workspaceId, "write", operation);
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

  const setup = `${begin}; SET LOCAL app.workspace_id = ${escapeLiteral(workspaceId)}${durability}`;

  if (mode !== "write") return transact(pool, setup, operation);

  // One simple-query message, but separate statements: READ COMMITTED must
  // take a fresh snapshot after the Workspace lock has finished waiting.
  const checks = workspaceWriteChecks("current_setting('app.workspace_id')");

  return transact(pool, `${setup}; ${checks.lock}; ${checks.deletion}`, async (client, results) => {
    if (!Array.isArray(results)) throw new Error("Missing Workspace write checks");
    const workspace = results.at(-2);
    const deletion = results.at(-1);

    if (workspace?.command !== "SELECT" || deletion?.command !== "SELECT") throw new Error("Incomplete Workspace write checks");
    assertWorkspaceWritable(workspace.rowCount === 1, deletion.rowCount !== 0);

    return operation(client);
  });
}

const workspaceTransaction = new AsyncLocalStorage<{
  pool: Pool; binding: symbol; workspaceId: string; client: PoolClient; active: boolean; mode: WorkspaceTransactionMode;
}>();

export function bindPostgresWorkspace(pool: Pool, workspaceId: string) {
  const binding = Symbol();

  type Options = { synchronousCommit?: boolean; joinWorkspaceTransaction?: boolean; retry?: boolean };

  function run<T>(mode: WorkspaceTransactionMode, operation: (database: PostgresDatabase) => Promise<T>, options?: Options) {
    const current = workspaceTransaction.getStore();

    if (mode !== "snapshot" && current?.active && current.pool === pool && current.workspaceId === workspaceId
      && (current.binding === binding || options?.joinWorkspaceTransaction)) {
      const database = postgresDatabase(current.client);

      if (mode === "write" && current.mode !== "write") {
        return assertLivePostgresWorkspace(database, workspaceId).then(() => operation(database));
      }

      return operation(database);
    }

    const execute = () => scopedWorkspaceTransaction(pool, workspaceId, mode, async (client) => {
      const scope = { pool, binding, workspaceId, client, active: true, mode };

      try {
        return await workspaceTransaction.run(scope, () => operation(postgresDatabase(client)));
      } finally {
        scope.active = false;
      }
    }, options);

    return options?.retry ? retryPostgresTransaction(execute) : execute();
  }

  // Each operation is an independent implicit transaction. The invoker function
  // sets local RLS scope before touching product rows and fences its own writes.
  async function invoke<T>(name: string, ...parameters: PostgresParameter[]): Promise<T> {
    if (workspaceTransaction.getStore()?.active) throw new Error("Cannot start a document operation inside a Workspace transaction");
    const values = [workspaceId, ...parameters];
    const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");

    try {
      const result = await pool.query<{ value: T }>(`SELECT ${escapeIdentifier(name)}(${placeholders}) AS value`, values);

      return result.rows[0]!.value;
    } catch (error) {
      if (error instanceof DatabaseError) {
        if (error.code === "DX004") throw new HttpError(403, "forbidden", "Workspace access denied.");

        if (error.code === "DX005") throw new HttpError(404, "template_not_found", "Template not found");

        if (error.code === "DX006") throw new HttpError(503, "source_storage_unavailable", "The working Source publication expired. Please try again.");

        if (error.code === "DX001") assertWorkspaceWritable(true, true);

        if (error.code === "DX002") assertWorkspaceWritable(false, false);

        if (error.code === "DX003") throw new HttpError(409, "processing_lease_lost", "Processing lease expired or was transferred");
      }

      throw error;
    }
  }

  return {
    invoke,
    transaction: <T>(operation: (database: PostgresDatabase) => Promise<T>, options?: Options) => run("write", operation, options),
    read: <T>(operation: (database: PostgresDatabase) => Promise<T>, options?: Pick<Options, "joinWorkspaceTransaction">) => run("read", operation, options),
    readSnapshot: <T>(operation: (database: PostgresDatabase) => Promise<T>) => run("snapshot", operation),
    cleanupTransaction: <T>(operation: (database: PostgresDatabase) => Promise<T>, options?: Pick<Options, "synchronousCommit">) => run("cleanup", operation, options),
  };
}

async function transact<T>(
  pool: Pool, begin: string, operation: (client: PoolClient, results: QueryResult | QueryResult[]) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  let discardConnection = false;
  const onConnectionError = (error: Error) => { connectionError = error; };

  // pg-pool's idle error listener is detached while the client is checked out.
  client.on("error", onConnectionError);

  try {
    const results = await client.query(begin);
    const result = await operation(client, results);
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

/** The restricted login that migrations grant and the application pools use. */
export function applicationPostgresLogin(ownerUrl: URL, installationSecret: string) {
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
  const url = applicationPostgresLogin(ownerUrl, installationSecret);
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
  const url = applicationPostgresLogin(ownerUrl, secret);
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

  const unscopedClient = () => {
    const scope = controlTransaction.getStore();

    return scope?.pool === connection && scope.active ? scope.client : undefined;
  };

  function activeClient() {
    // Commit-time session and authorization checks share the product transaction's client.
    const workspace = workspaceTransaction.getStore();

    return workspace?.pool === connection && workspace.active ? workspace.client : unscopedClient();
  }

  function forWorkspace(workspaceId: string): PostgresDatabase {
    const binding = bindPostgresWorkspace(connection, workspaceId);

    const scope = <T>(work: (database: PostgresDatabase) => Promise<T>): Promise<T> => {
      const current = workspaceTransaction.getStore();

      if (current?.pool === connection && current.active) {
        if (current.workspaceId !== workspaceId) throw new Error("Cannot change the Workspace of an active transaction");

        return work(postgresDatabase(current.client));
      }

      const client = unscopedClient();

      // Control stores also scope bootstrap, revocation and post-revocation cleanup.
      // Their accepting transactions take the live lock explicitly.
      if (!client) return binding.cleanupTransaction(work);

      return (async () => {
        await client.query("SELECT set_config('app.workspace_id', $1, true)", [workspaceId]);
        const current = { pool: connection, workspaceId, binding: Symbol(), client, active: true, mode: "cleanup" as const };

        try {
          const result = await workspaceTransaction.run(current, () => work(postgresDatabase(client)));
          await client.query("SELECT set_config('app.workspace_id', '', true)");

          return result;
        } finally {
          current.active = false;
        }
      })();
    };

    const scoped: PostgresDatabase = {
      all: (sql, ...parameters) => scope((database) => database.all(sql, ...parameters)),
      get: (sql, ...parameters) => scope((database) => database.get(sql, ...parameters)),
      run: (sql, ...parameters) => scope((database) => database.run(sql, ...parameters)),
      transaction: (work) => scope(() => work(scoped)),
      forWorkspace,
    };

    return scoped;
  }

  const database = postgresQueries(() => activeClient() ?? connection, async (work) => {
    if (activeClient()) return work(database);

    return transact(connection, "BEGIN", async (client) => {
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

/** The worker's bounded cross-Workspace pool is separate from request transactions. */
export function createPostgresMaintenanceDatabase(ownerUrl: URL, { runtime = false } = {}) {
  const pool = createPostgresPool(ownerUrl, { max: 4, idleTransactionTimeoutMillis: runtime ? workerIdleTransactionTimeoutMillis : undefined });

  return { db: postgresDatabase(pool), close: () => pool.end() };
}

/** Timeouts for one owner session. Infrastructure modules receive the session, never its pool. */
type PostgresMaintenanceSessionOptions = {
  connectionTimeoutMillis?: number; queryTimeoutMillis?: number; lockTimeoutMillis?: number; idleTransactionTimeoutMillis?: number;
};

async function withMaintenanceConnection<T>(url: URL, options: PostgresMaintenanceSessionOptions, work: (pool: Pool) => Promise<T>) {
  const pool = createPostgresPool(url, { ...options, max: 1 });

  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

/** Runs provisioning work outside a transaction on one owner session. */
export function withPostgresMaintenanceSession<T>(
  url: URL, options: PostgresMaintenanceSessionOptions, work: (client: PoolClient) => Promise<T>,
) {
  return withMaintenanceConnection(url, options, async (pool) => {
    const client = await pool.connect();

    try {
      return await work(client);
    } finally {
      client.release();
    }
  });
}

/** Runs one owner transaction, such as a migration, on its own session. */
export function withPostgresMaintenanceTransaction<T>(
  url: URL, { synchronousCommit = false, ...options }: PostgresMaintenanceSessionOptions & { synchronousCommit?: boolean },
  work: (client: PoolClient) => Promise<T>,
) {
  return withMaintenanceConnection(url, options, (pool) => transact(pool, synchronousCommit ? "BEGIN; SET LOCAL synchronous_commit = on" : "BEGIN", work));
}

/** Gives batched work, such as Workspace erasure, its own transactions on one owner session. */
export function withPostgresMaintenanceDatabase<T>(
  url: URL, options: PostgresMaintenanceSessionOptions, work: (db: PostgresDatabase) => Promise<T>,
) {
  return withMaintenanceConnection(url, options, (pool) => work(postgresDatabase(pool)));
}

/** Abort closes the VACUUM session itself, so erasure calls this instead of holding the client. */
export async function vacuumPostgresWorkspaceTables(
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

function workspaceWriteChecks(id: "$1" | "current_setting('app.workspace_id')") {
  return {
    lock: `SELECT id FROM workspaces WHERE id = ${id} FOR KEY SHARE`,
    deletion: `SELECT 1 FROM workspace_deletion_intents WHERE workspace_id = ${id}`,
  };
}

async function workspaceWriteState(tx: PostgresDatabase, workspaceId: string) {
  const checks = workspaceWriteChecks("$1");
  const workspace = await tx.get(checks.lock, workspaceId);
  const deletion = await tx.get(checks.deletion, workspaceId);

  return { exists: Boolean(workspace), deleting: Boolean(deletion) };
}

/** Hold this lock through a Workspace write so revocation and erasure cannot overtake it. */
export async function lockLivePostgresWorkspace(tx: PostgresDatabase, workspaceId: string): Promise<boolean> {
  const { exists, deleting } = await workspaceWriteState(tx, workspaceId);

  return exists && !deleting;
}

function assertWorkspaceWritable(exists: boolean, deleting: boolean) {
  if (deleting) throw new HttpError(409, "workspace_deleting", "Workspace deletion is in progress");

  if (!exists) throw new HttpError(404, "not_found", "Workspace not found");
}

/** Use inside the accepting transaction for writes to Workspace control records. */
export async function assertLivePostgresWorkspace(tx: PostgresDatabase, workspaceId: string) {
  const { exists, deleting } = await workspaceWriteState(tx, workspaceId);
  assertWorkspaceWritable(exists, deleting);
}

export function withPostgresInstallationSettingsWrite<T>(ownerUrl: URL, work: (db: PostgresDatabase) => Promise<T>) {
  return withPostgresMaintenanceTransaction(ownerUrl, {}, (client) => work(postgresDatabase(client)));
}

const installationDataOperationLock = 119000121;

/** Recovery takes this lock only when no installation data operation holds it. */
export async function tryLockInstallationDataOperation(tx: PostgresDatabase) {
  const lock = await tx.get<{ acquired: boolean }>(`SELECT pg_try_advisory_xact_lock(${installationDataOperationLock}) AS acquired`);

  return lock?.acquired === true;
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

export function postgresIdentifier(name: string) {
  return escapeIdentifier(name);
}

export function postgresLiteral(value: string) {
  return escapeLiteral(value);
}
