import type { BetterAuthOptions } from "better-auth";
import type { PostgresDatabase } from "./postgresConnection";
import { consumeRateLimit, rateLimitKey } from "./postgresRateLimits";

type RateLimitStorage = NonNullable<NonNullable<BetterAuthOptions["rateLimit"]>["customStorage"]>;

export function createLocalAuthRateLimitStorage(database: PostgresDatabase, maximumEntries = 10_000): RateLimitStorage {
  return {
    consume: (key, rule) => consumeRateLimit(database, "auth", rateLimitKey([key]), rule, maximumEntries),
  };
}
