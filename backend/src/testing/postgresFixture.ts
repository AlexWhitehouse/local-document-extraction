import { createPostgresPool } from "../postgresConnection";

/** Private search path for a test file. Use one fixture per file and close it after the suite. */
export async function createPostgresSchemaFixture(connection: URL) {
  const admin = createPostgresPool(connection, { max: 1 });
  const schema = `test_${crypto.randomUUID().replaceAll("-", "")}`;

  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  const url = new URL(connection);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = createPostgresPool(url);

  return {
    url,
    pool,
    async close() {
      try {
        await pool.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    },
  };
}
