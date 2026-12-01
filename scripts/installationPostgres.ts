import { join } from "node:path";
import { parsePostgresUrl, postgresIdentifier, type PostgresDatabase } from "../backend/src/postgresConnection";
import { isJsonArray, isJsonObject, isString, type JsonValue } from "../shared/json";

type TableCount = { name: string; rows: string };

async function requirePublicSchema(db: PostgresDatabase) {
  const schema = await db.get<{ name: string }>("SELECT current_schema() AS name");

  if (schema?.name !== "public") throw new Error("Installation data operations require the public PostgreSQL schema.");
}

async function listTables(db: PostgresDatabase) {
  await requirePublicSchema(db);

  return await db.all<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename COLLATE \"C\"",
  );
}

export async function installationTableCounts(db: PostgresDatabase): Promise<TableCount[]> {
  const counts: TableCount[] = [];

  for (const { name } of await listTables(db)) {
    const count = await db.get<{ rows: string }>(`SELECT count(*)::text AS rows FROM public.${postgresIdentifier(name)}`);

    if (!count) throw new Error("Could not count PostgreSQL rows.");

    counts.push({ name, rows: count.rows });
  }

  return counts;
}

export async function requireEmptyInstallationDatabase(db: PostgresDatabase) {
  await requirePublicSchema(db);

  if ((await databaseInventory(db)).relations.length) {
    throw new Error("The destination PostgreSQL database must be empty. Supply a new database.");
  }
}

const moveDestination = "document_extraction_move.destination";

// The move record is outside public so an installation archive never copies it.
const publicTables = `ARRAY(SELECT oid FROM pg_class
  WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY oid)`;

export async function inspectMovePostgresDestination(db: PostgresDatabase, identity: string) {
  if (await db.get("SELECT 1 WHERE to_regclass($1) IS NOT NULL", moveDestination)) {
    const record = await db.get<{ ready: boolean; owns_tables: boolean }>(
      `SELECT tables IS NOT NULL AS ready, tables = ${publicTables} AS owns_tables
       FROM ${moveDestination} WHERE identity = $1`, identity,
    );

    if (!record || (record.ready && !record.owns_tables)) throw new Error("The destination PostgreSQL database contains data outside this move.");

    if (record.ready) return "ready";
    await requireEmptyInstallationDatabase(db);

    return "claimed";
  }

  await requireEmptyInstallationDatabase(db);

  return "empty";
}

export async function claimMovePostgresDestination(db: PostgresDatabase, identity: string) {
  await db.transaction(async (tx) => {
    await requireEmptyInstallationDatabase(tx);
    await tx.run("CREATE SCHEMA document_extraction_move");
    await tx.run(`CREATE TABLE ${moveDestination} (identity text PRIMARY KEY, tables oid[], writers text[])`);
    await tx.run(`INSERT INTO ${moveDestination} (identity) VALUES ($1)`, identity);
  });
}

export async function initializeMovePostgresDestination(db: PostgresDatabase) {
  await db.run(`UPDATE ${moveDestination}
    SET tables = ${publicTables}, writers = ARRAY[pg_current_xact_id()::xid::text]`);
}

const markMovePostgresWriter = `UPDATE ${moveDestination}
  SET writers = array_append(writers, pg_current_xact_id()::xid::text)`;

export async function recordMovePostgresChanges(db: PostgresDatabase) {
  await db.run(markMovePostgresWriter);
}

function movePostgresFence(tables: string[]) {
  return [
    `LOCK TABLE ${tables.join(", ")} IN ACCESS EXCLUSIVE MODE;`,
    `DO $move$
      DECLARE target record;
      DECLARE relation oid;
      DECLARE foreign_rows boolean;
      BEGIN
        SELECT tables, writers INTO STRICT target FROM ${moveDestination};
        IF target.tables IS DISTINCT FROM ${publicTables} THEN
          RAISE EXCEPTION 'The destination tables changed during the move';
        END IF;
        FOREACH relation IN ARRAY target.tables LOOP
          EXECUTE format('SELECT EXISTS (SELECT 1 FROM ONLY %s WHERE xmin::text <> ALL($1))', relation::regclass)
            INTO foreign_rows USING target.writers;
          IF foreign_rows THEN
            RAISE EXCEPTION 'The destination has rows written outside the move';
          END IF;
        END LOOP;
      END
    $move$;`,
  ];
}

export function verifyInstallationTableCounts(expected: TableCount[], actual: TableCount[]) {
  if (expected.length !== actual.length) throw new Error("The restored PostgreSQL table count differs.");

  for (const [index, table] of expected.entries()) {
    const restored = actual[index];

    if (restored?.name !== table.name || restored.rows !== table.rows) {
      throw new Error(`PostgreSQL row verification failed for ${table.name}.`);
    }
  }
}

function postgresTool(binaryDirectory: string, name: string) {
  const path = join(binaryDirectory, name);

  if (!Bun.file(path).size) throw new Error("The installation's PostgreSQL transfer tools are missing.");

  return path;
}

// Keep credentials in the child environment and suppress libpq diagnostics.
function postgresInvocation(connection: URL) {
  const url = parsePostgresUrl(connection.href);
  const password = decodeURIComponent(url.password);
  const user = decodeURIComponent(url.username);

  url.username = "";
  url.password = "";

  return { dbname: url.href, env: { PGUSER: user, PGPASSWORD: password, PGAPPNAME: "document-extraction-data" } };
}

export async function* dumpInstallationPostgres(
  binaryDirectory: string, connection: URL, snapshot: string, signal?: AbortSignal,
) {
  const { dbname, env } = postgresInvocation(connection);

  const child = Bun.spawn([
    postgresTool(binaryDirectory, "pg_dump"), "--data-only", "--schema=public", "--enable-row-security",
    "--format=custom", "--snapshot", snapshot, "--no-password", "--dbname", dbname,
  ], { env, stdout: "pipe", stderr: "ignore", signal });

  try {
    yield* child.stdout;

    if (await child.exited !== 0) throw new Error("PostgreSQL snapshot dump failed.");
  } finally {
    child.kill();
    await child.exited;
  }
}

async function restoreStatements(db: PostgresDatabase, moving: boolean) {
  const tables = (await listTables(db)).map(({ name }) => `public.${postgresIdentifier(name)}`);

  const forcePolicies = await db.all<{ table_name: string }>(
    `SELECT relname AS table_name FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relforcerowsecurity`,
  );

  const constraints = await db.all<{ table_name: string; name: string; definition: string }>(
    `SELECT t.relname AS table_name, c.conname AS name, pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
     WHERE c.connamespace = 'public'::regnamespace AND c.contype = 'f'`,
  );

  const triggers = await db.all<{ table_name: string; name: string; enabled: string }>(
    `SELECT c.relname AS table_name, t.tgname AS name, t.tgenabled AS enabled
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal AND t.tgenabled <> 'D'`,
  );

  const before = ["BEGIN;"];
  const after = ["SET LOCAL search_path = pg_catalog, public;"];

  if (moving) before.push(...movePostgresFence(tables));

  for (const { table_name: tableName, name, definition } of constraints) {
    const table = `public.${postgresIdentifier(tableName)}`;
    const constraint = postgresIdentifier(name);

    before.push(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint};`);
    after.push(`ALTER TABLE ${table} ADD CONSTRAINT ${constraint} ${definition};`);
  }

  for (const { table_name: name } of forcePolicies) {
    const table = `public.${postgresIdentifier(name)}`;

    before.push(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY;`);
    after.push(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
  }

  for (const { table_name: tableName, name, enabled } of triggers) {
    const table = `public.${postgresIdentifier(tableName)}`;
    const trigger = postgresIdentifier(name);
    const command = enabled === "A" ? "ENABLE ALWAYS" : enabled === "R" ? "ENABLE REPLICA" : "ENABLE";

    before.push(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger};`);
    after.push(`ALTER TABLE ${table} ${command} TRIGGER ${trigger};`);
  }

  before.push(`TRUNCATE ${tables.join(", ")};`);

  // TRUNCATE and restore replaced every row, so only this transaction owns the new rows.
  if (moving) after.push(`UPDATE ${moveDestination} SET writers = ARRAY[pg_current_xact_id()::xid::text];`);
  after.push("COMMIT;");

  return { before, after };
}

function streamBytes(bytes: AsyncIterable<Uint8Array>) {
  const iterator = bytes[Symbol.asyncIterator]();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();

      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

// pg_restore supplies the COPY statements. Applying these inside a transaction
// against the migrated destination preserves its own role names, RLS and ACLs.
export async function restoreInstallationPostgres(
  binaryDirectory: string,
  connection: URL,
  db: PostgresDatabase,
  dump: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
  moving = false,
) {
  const { before, after } = await restoreStatements(db, moving);
  const tools = join(binaryDirectory, "postgres/bin");

  const restore = Bun.spawn([
    postgresTool(tools, "pg_restore"), "--data-only", "--no-owner", "--no-privileges", "--file=-",
  ], { stdin: streamBytes(dump), stdout: "pipe", stderr: "ignore", signal });

  async function* script() {
    yield Buffer.from(before.join("\n") + "\n");

    // A newer packaged pg_restore can emit settings PostgreSQL 16 does not
    // recognize. Only its preamble contains these lines. COPY data is untouched.
    const decoder = new TextDecoder();
    let header = "";

    let inPreamble = true;

    for await (const chunk of restore.stdout) {
      if (!inPreamble) {
        yield Buffer.from(decoder.decode(chunk, { stream: true }));
        continue;
      }

      header += decoder.decode(chunk, { stream: true });
      const data = header.indexOf("\n--\n-- Data for Name:");

      if (data !== -1) {
        yield Buffer.from(header.slice(0, data).replace(/^SET (?:transaction_timeout|idle_transaction_timeout) = .*;\n/gm, "") + header.slice(data));
        inPreamble = false;
      } else if (header.length > 64 * 1024) {
        throw new Error("Unexpected PostgreSQL dump preamble.");
      }
    }

    if (inPreamble) throw new Error("PostgreSQL dump has no table data.");

    yield Buffer.from(decoder.decode());

    if (await restore.exited !== 0) throw new Error("PostgreSQL archive extraction failed.");

    yield Buffer.from("\n" + after.join("\n") + "\n");
  }

  try {
    const { dbname, env } = postgresInvocation(connection);

    const apply = Bun.spawn([
      postgresTool(tools, "psql"), "--no-psqlrc", "--quiet", "--set=ON_ERROR_STOP=1", "--no-password", "--dbname", dbname,
    ], { env, stdin: streamBytes(script()), stdout: "ignore", stderr: "ignore", signal });

    if (await apply.exited !== 0 || await restore.exited !== 0) {
      throw new Error("Could not restore the PostgreSQL snapshot.");
    }
  } finally {
    restore.kill();
    await restore.exited;
  }
}

type DatabaseRelation = { schema: string; name: string; kind: string; oid: string };

type DatabaseInventory = { database: string; oid: string; relations: DatabaseRelation[] };

type Retirement = { installation: string; inventory: DatabaseInventory };

async function databaseInventory(db: PostgresDatabase): Promise<DatabaseInventory> {
  const identity = await db.get<{ database: string; oid: string }>(`
    SELECT datname AS database, oid::text FROM pg_catalog.pg_database WHERE datname = current_database()
  `);

  if (!identity) throw new Error("Could not verify the retired PostgreSQL database identity. Data was retained.");

  const relations = await db.all<DatabaseRelation>(`
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.oid::text
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema'
    ORDER BY n.nspname::text COLLATE "C", c.relname::text COLLATE "C"
  `);

  return { ...identity, relations };
}

function relationKey({ schema, name, kind }: DatabaseRelation) {
  return JSON.stringify([schema, name, kind]);
}

export async function captureInstallationDatabaseInventory(source: PostgresDatabase, destination: PostgresDatabase) {
  const inventory = await databaseInventory(source);
  // The destination was created by our migrations. Record only its application
  // relations, using the original database's identities from the export snapshot.
  const applicationRelations = new Set((await databaseInventory(destination)).relations.map(relationKey));

  return { ...inventory, relations: inventory.relations.filter((relation) => applicationRelations.has(relationKey(relation))) };
}

export function parseInstallationDatabaseInventory(value: JsonValue | undefined): DatabaseInventory {
  if (!isJsonObject(value) || !isString(value.database) || !isString(value.oid) ||
      !isJsonArray(value.relations) || !value.relations.length) {
    throw new Error("The old service record has no valid PostgreSQL inventory. Data was retained.");
  }

  const relations = value.relations.map((entry) => {
    if (!isJsonObject(entry) || !isString(entry.schema) || !isString(entry.name) ||
        !isString(entry.kind) || !isString(entry.oid)) {
      throw new Error("The old service record has an invalid PostgreSQL relation. Data was retained.");
    }

    return { schema: entry.schema, name: entry.name, kind: entry.kind, oid: entry.oid };
  });

  return { database: value.database, oid: value.oid, relations };
}

export async function verifyRetiredInstallationDatabase(db: PostgresDatabase, id: string, record: Retirement) {
  const expected = record.inventory;
  const actual = await databaseInventory(db);

  if (actual.database !== expected.database || actual.oid !== expected.oid) {
    throw new Error("Previous PostgreSQL database no longer matches the finished move. Data was retained.");
  }

  const relations = new Map(expected.relations.map((relation) => [relationKey(relation), relation.oid]));

  for (const relation of actual.relations) {
    const key = relationKey(relation);

    if (relations.get(key) !== relation.oid) {
      throw new Error(`Previous PostgreSQL database has an unexpected or changed relation ${JSON.stringify(relation.schema + "." + relation.name)}. Data was retained.`);
    }

    relations.delete(key);
  }

  if (relations.size) throw new Error("Previous PostgreSQL database is missing recorded relations. Data was retained.");
  const receipt = await db.get<{ relocation_id: string }>("SELECT relocation_id FROM public.installation_retired_database_receipt WHERE singleton");

  if (receipt?.relocation_id === id) return { erased: true };

  const identity = await db.get<{ matches: boolean }>(`
    SELECT r.maintenance AND r.retired_at IS NOT NULL AND r.maintenance_id = $1 AND s.namespace = $2 AS matches
    FROM public.source_storage_installation s CROSS JOIN public.installation_runtime r
    WHERE s.singleton = 1 AND r.singleton
  `, id, record.installation);

  if (receipt || !identity?.matches) {
    throw new Error("Previous PostgreSQL database no longer matches the finished move. Data was retained.");
  }

  return { erased: false };
}

export async function retirementWasPublished(db: PostgresDatabase, id: string, record: Retirement) {
  const actual = await db.get<{ database: string; oid: string }>(`
    SELECT datname AS database, oid::text FROM pg_catalog.pg_database WHERE datname = current_database()
  `);

  if (actual?.database !== record.inventory.database || actual.oid !== record.inventory.oid) {
    throw new Error("Previous PostgreSQL database no longer matches the finished move. Data was retained.");
  }

  const receipt = await db.get<{ relocation_id: string }>("SELECT relocation_id FROM public.installation_retired_database_receipt WHERE singleton");

  if (receipt?.relocation_id === id) return true;

  const source = await db.get<{ namespace: string; retired_at: Date | null; maintenance_id: string | null }>(`
    SELECT s.namespace, r.retired_at, r.maintenance_id
    FROM public.source_storage_installation s CROSS JOIN public.installation_runtime r
    WHERE s.singleton = 1 AND r.singleton
  `);

  if (source?.namespace !== record.installation) {
    throw new Error("Previous PostgreSQL database no longer matches the finished move. Data was retained.");
  }

  if (source.retired_at && source.maintenance_id === id) return true;

  const attempt = await db.get<{ published: boolean }>(
    "SELECT published_at IS NOT NULL AS published FROM installation_retirement_attempts WHERE relocation_id = $1", id,
  );

  if (attempt) return attempt.published;

  throw new Error("Could not prove which database owns the unpublished retirement record. Data was retained.");
}

export async function eraseRetiredInstallationDatabase(db: PostgresDatabase, id: string, record: Retirement) {
  const tables = record.inventory.relations.flatMap(({ schema, name, kind }) =>
    kind === "r" || kind === "p" ? [`ONLY ${postgresIdentifier(schema)}.${postgresIdentifier(name)}`] : [],
  ).join(", ");

  await db.transaction(async (tx) => {
    if ((await verifyRetiredInstallationDatabase(tx, id, record)).erased) return;
    await tx.run(`LOCK TABLE ${tables} IN ACCESS EXCLUSIVE MODE`);

    // Check again after taking locks so a replacement of a recorded table
    // cannot race with truncation. ONLY and RESTRICT exclude other tables.
    if ((await verifyRetiredInstallationDatabase(tx, id, record)).erased) return;
    await tx.run("SET LOCAL synchronous_commit = on");
    await tx.run(`TRUNCATE ${tables} RESTART IDENTITY RESTRICT`);
    // Keep a durable receipt so retries can finish deleting objects after truncation.
    await tx.run("INSERT INTO public.installation_retired_database_receipt (singleton, relocation_id) VALUES (true, $1)", id);
  });
}
