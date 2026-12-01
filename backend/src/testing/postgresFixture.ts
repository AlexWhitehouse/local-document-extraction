import { createPostgresPool } from "../postgresConnection";

/** Private search path and ownership for a fixture's database state. */
export async function createPostgresSchemaFixture(connection: URL, restore?: (schema: string) => string) {
  const admin = createPostgresPool(connection, { max: 1 });
  const schema = `test_${crypto.randomUUID().replaceAll("-", "")}`;

  try {
    await admin.query(restore?.(schema) ?? `CREATE SCHEMA ${schema}`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  const url = new URL(connection);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPostgresPool(url);

  async function close() {
    try {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }

  return { url, schema, pool, close, [Symbol.asyncDispose]: close };
}
