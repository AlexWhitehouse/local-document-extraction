import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { migratePostgresInstallation } from "../localPostgresMigrations";
import { createPostgresPool, postgresDatabase } from "../postgresConnection";
import { postgresServerMajor, postgresTransferToolDirectory } from "../postgresTransferTools";
import { createPostgresSchemaFixture } from "./postgresFixture";

const templateSchema = "test_schema_placeholder";

const templates = new Map<string, Promise<string>>();

type MigrationInput = { connection: URL; secret: string; environment: NodeJS.ProcessEnv; binaries: string };

async function dumpMigratedSchema({ connection, secret, environment, binaries }: MigrationInput) {
  await using template = await createPostgresSchemaFixture(connection);
  await migratePostgresInstallation(template.url, secret, environment);
  const major = await postgresServerMajor(postgresDatabase(template.pool));
  const bin = postgresTransferToolDirectory(binaries, major);
  const dump = bin ? join(bin, "pg_dump") : Bun.which("pg_dump");

  if (!dump) throw new Error(`Install pg_dump for PostgreSQL ${major} or start the managed development services.`);
  const url = new URL(connection);
  const env = { PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password) };
  url.username = "";
  url.password = "";

  // Keep the migrated ACLs, foreign keys, routines and RLS policies. INSERTs
  // let node-postgres replay seeded data without psql's COPY input protocol.
  const child = Bun.spawn([
    dump, "--no-password", "--schema", template.schema, "--enable-row-security",
    "--inserts", "--dbname", url.href,
  ], { env, stdout: "pipe", stderr: "ignore" });

  const [sql, exit] = await Promise.all([new Response(child.stdout).text(), child.exited]);

  if (exit !== 0) throw new Error(`pg_dump failed to snapshot the PostgreSQL test schema (exit ${exit}).`);

  return sql.replaceAll(/^\\(?:un)?restrict [^\n]*\n/gm, "").replaceAll(template.schema, templateSchema);
}

async function readOrGenerateTemplate(input: MigrationInput, key: string) {
  const directory = process.env.BACKEND_TEST_SCHEMA_CACHE_DIR;

  if (!directory) return dumpMigratedSchema(input);
  const path = join(directory, key + ".sql");
  const snapshot = Bun.file(path);

  if (await snapshot.exists()) return snapshot.text();
  const pool = createPostgresPool(input.connection, { max: 1, queryTimeoutMillis: 60_000 });

  try {
    // Bun isolates each test file, including the module cache. One worker
    // builds each variant while concurrent workers wait for the atomic rename.
    return await postgresDatabase(pool).transaction(async (db) => {
      await db.run("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", path);

      if (await snapshot.exists()) return readFile(path, "utf8");
      const sql = await dumpMigratedSchema(input);
      const temporary = path + ".tmp";
      await writeFile(temporary, sql, { mode: 0o600 });
      await rename(temporary, path);

      return sql;
    });
  } finally {
    await pool.end();
  }
}

export async function createMigratedPostgresFixture(input: MigrationInput) {
  const key = createHash("sha256").update(JSON.stringify([
    input.connection.href, input.secret, Object.entries(input.environment).sort(),
  ])).digest("hex");

  let sql = templates.get(key);

  if (!sql) {
    sql = readOrGenerateTemplate(input, key).catch((error) => {
      templates.delete(key);
      throw error;
    });
    templates.set(key, sql);
  }

  const template = await sql;

  return createPostgresSchemaFixture(input.connection, (schema) => template.replaceAll(templateSchema, schema));
}
