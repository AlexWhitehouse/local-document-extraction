import { Pool } from "pg";

export function parsePostgresUrl(value: string): URL {
  try {
    const url = new URL(value);

    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.pathname.length < 2 || url.hash)
      throw new Error();
    // Reject malformed escape sequences before passing the URL to the driver.
    decodeURIComponent(value);

    return url;
  } catch {
    throw new Error("DOCUMENT_EXTRACTION_POSTGRES_URL must be a PostgreSQL URL with a host and database.");
  }
}

/** One pool per runtime or test database. Call end() when its owner shuts down. */
export function createPostgresPool(
  url: URL,
  {
    max = 10,
    connectionTimeoutMillis = 5_000,
    onIdleError = () => console.warn("An idle PostgreSQL connection was lost."),
  }: { max?: number; connectionTimeoutMillis?: number; onIdleError?: (error: Error) => void } = {},
) {
  const pool = new Pool({ connectionString: url.href, max, connectionTimeoutMillis, query_timeout: 10_000 });
  pool.on("error", onIdleError);

  return pool;
}

export async function checkPostgres(url: URL, connectionTimeoutMillis?: number) {
  const pool = createPostgresPool(url, { max: 1, connectionTimeoutMillis });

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
