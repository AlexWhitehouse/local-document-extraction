import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { readLocalConfiguration } from "../localConfiguration";
import { migratePostgresInstallation } from "../localPostgresMigrations";
import { createApplicationPostgresPool, postgresDatabase } from "../postgresConnection";
import { createPostgresSchemaFixture } from "./postgresFixture";

async function testPostgresConfiguration() {
  const { postgresUrl, serviceStateDirectory, auth } = readLocalConfiguration({
    repositoryRoot: resolve(import.meta.dir, "../../.."),
  });

  if (postgresUrl && auth.secret) return { postgresUrl, secret: auth.secret };
  const configurationFile = Bun.file(join(serviceStateDirectory, "services", "config.env"));

  if (await configurationFile.exists()) {
    const configuration = readLocalConfiguration({ environment: parseEnv(await configurationFile.text()) });

    if (configuration.postgresUrl && configuration.auth.secret) {
      return { postgresUrl: configuration.postgresUrl, secret: configuration.auth.secret };
    }
  }

  throw new Error("Start the development services with bun run services before running PostgreSQL tests.");
}

export type TestControlDatabase = Awaited<ReturnType<typeof createTestControlDatabase>>;

export async function createTestControlDatabase(environment: NodeJS.ProcessEnv = {}, maxConnections = 4) {
  const { postgresUrl, secret } = await testPostgresConfiguration();
  const fixture = await createPostgresSchemaFixture(postgresUrl);

  try {
    await migratePostgresInstallation(fixture.url, secret, environment);
  } catch (error) {
    await fixture.close();
    throw error;
  }

  const pool = createApplicationPostgresPool(fixture.url, secret, maxConnections);

  async function close() {
    try {
      await pool.end();
    } finally {
      await fixture.close();
    }
  }

  return { ...postgresDatabase(pool), admin: postgresDatabase(fixture.pool), pool, url: fixture.url, secret, close, [Symbol.asyncDispose]: close };
}
