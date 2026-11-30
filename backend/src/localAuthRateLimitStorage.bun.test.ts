import { expect, test } from "bun:test";
import { createLocalAuthRateLimitStorage } from "./localAuthRateLimit";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { expirePostgresRateLimits } from "./postgresRateLimits";

test("an exhausted authentication budget recovers only after its fixed window", async () => {
  await using database = await createTestControlDatabase();
  const storage = createLocalAuthRateLimitStorage(database);
  const consume = () => storage.consume!("client-and-endpoint", { max: 3, window: 10 });
  expect((await consume()).allowed).toBe(true);
  expect((await consume()).allowed).toBe(true);
  expect((await consume()).allowed).toBe(true);
  expect(await consume()).toEqual({ allowed: false, retryAfter: 10 });
  await database.admin.run("UPDATE request_rate_limits SET expires_at = clock_timestamp() + interval '1 second'");
  expect(await consume()).toEqual({ allowed: false, retryAfter: 1 });
  await database.admin.run("UPDATE request_rate_limits SET expires_at = clock_timestamp()");
  expect(await consume()).toEqual({ allowed: true, retryAfter: null });
});

test("identity churn cannot evict active limits or grow storage without a bound", async () => {
  await using database = await createTestControlDatabase();
  const storage = createLocalAuthRateLimitStorage(database, 2);
  const consume = (key: string) => storage.consume!(key, { max: 1, window: 10 });
  expect((await consume("first")).allowed).toBe(true);
  expect((await consume("second")).allowed).toBe(true);

  for (let index = 0; index < 10; index++) expect((await consume(`new-${index}`)).allowed).toBe(false);
  expect((await consume("first")).allowed).toBe(false);
  await database.admin.run("UPDATE request_rate_limits SET expires_at = clock_timestamp()");
  await expirePostgresRateLimits(database.admin);
  expect(await database.admin.all("SELECT 1 FROM request_rate_limits")).toEqual([]);
  expect((await consume("new-after-expiry")).allowed).toBe(true);
  expect((await consume("another-after-expiry")).allowed).toBe(true);
  expect((await consume("capacity-again")).allowed).toBe(false);
});
