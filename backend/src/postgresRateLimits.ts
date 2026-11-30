import { createHash } from "node:crypto";
import type { PostgresDatabase } from "./postgresConnection";

type RateLimitRule = { max: number; window: number };

type Budget = "auth" | "mcp";

export function rateLimitKey(values: readonly string[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

async function upsertAttempt(db: PostgresDatabase, budget: Budget, key: string, rule: RateLimitRule) {
  const row = await db.get<{ attempts: number; retry_after: number }>(
    `INSERT INTO request_rate_limits AS bucket (budget, bucket_key, attempts, expires_at)
     VALUES ($1, $2, 1, clock_timestamp() + $3 * interval '1 second')
     ON CONFLICT (budget, bucket_key) DO UPDATE SET
       attempts = CASE WHEN bucket.expires_at <= clock_timestamp() THEN 1
         ELSE LEAST(bucket.attempts + 1, $4 + 1) END,
       expires_at = CASE WHEN bucket.expires_at <= clock_timestamp()
         THEN clock_timestamp() + $3 * interval '1 second' ELSE bucket.expires_at END
     RETURNING attempts, GREATEST(1, ceil(extract(epoch FROM expires_at - clock_timestamp())))::integer AS retry_after`,
    budget, key, rule.window, rule.max,
  );

  if (!row) throw new Error("The rate limit attempt could not be recorded.");

  return row.attempts <= rule.max
    ? { allowed: true, retryAfter: null }
    : { allowed: false, retryAfter: row.retry_after };
}

export function consumeRateLimit(db: PostgresDatabase, budget: Budget, key: string, rule: RateLimitRule, maximumEntries: number) {
  return db.transaction(async (tx) => {
    const existing = () => tx.get(
      "SELECT 1 FROM request_rate_limits WHERE budget = $1 AND bucket_key = $2 FOR UPDATE",
      budget, key,
    );

    // Serialize first use of a bucket so new identities cannot exhaust storage.
    if (!await existing()) {
      await tx.run("SELECT pg_advisory_xact_lock(hashtextextended('de-rate-budget:' || $1, 0))", budget);

      if (!await existing()) {
        const full = await tx.get(
          "SELECT 1 FROM request_rate_limits WHERE budget = $1 OFFSET $2 LIMIT 1",
          budget, maximumEntries - 1,
        );

        if (full && !await tx.run(`WITH expired AS (
          SELECT ctid FROM request_rate_limits WHERE budget = $1 AND expires_at <= clock_timestamp()
          ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED
        ) DELETE FROM request_rate_limits WHERE ctid IN (SELECT ctid FROM expired)`, budget)) {
          return { allowed: false, retryAfter: 1 };
        }
      }
    }

    return upsertAttempt(tx, budget, key, rule);
  });
}

export function createPostgresMcpLimiter(database: PostgresDatabase, timeoutMs: number) {
  return async (identity: readonly string[]) => {
    const key = rateLimitKey(identity);
    const slot = crypto.randomUUID();

    const result = await database.transaction(async (tx) => {
      await tx.run("SELECT pg_advisory_xact_lock(hashtextextended('de-mcp-actor:' || $1, 0))", key);

      const full = await tx.get(
        "SELECT 1 FROM mcp_request_slots WHERE bucket_key = $1 AND expires_at > clock_timestamp() OFFSET 3 LIMIT 1", key,
      );

      if (full) return { allowed: false, retryAfter: 5 };
      const result = await consumeRateLimit(tx, "mcp", key, { max: 120, window: 60 }, 1000);

      if (result.allowed) {
        await tx.run(
          "INSERT INTO mcp_request_slots (bucket_key, id, expires_at) VALUES ($1, $2, clock_timestamp() + $3 * interval '1 millisecond')",
          key, slot, timeoutMs,
        );
      }

      return result;
    });

    if (!result.allowed) return { retryAfter: result.retryAfter ?? 5 };

    return { release: () => {
      void database.run("DELETE FROM mcp_request_slots WHERE bucket_key = $1 AND id = $2", key, slot)
        .catch(() => console.warn("Could not release an MCP request slot. It will expire."));
    } };
  };
}

export async function expirePostgresRateLimits(database: PostgresDatabase) {
  await database.run(`WITH expired AS (
    SELECT ctid FROM request_rate_limits WHERE expires_at <= clock_timestamp()
    ORDER BY expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ) DELETE FROM request_rate_limits WHERE ctid IN (SELECT ctid FROM expired)`);
  await database.run(`WITH expired AS (
    SELECT ctid FROM mcp_request_slots WHERE expires_at <= clock_timestamp()
    ORDER BY expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ) DELETE FROM mcp_request_slots WHERE ctid IN (SELECT ctid FROM expired)`);
}
