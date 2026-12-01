import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { readLocalConfiguration } from "../localConfiguration";
import { migratePostgresInstallation } from "../localPostgresMigrations";
import { createApplicationPostgresPool, postgresDatabase } from "../postgresConnection";
import { testInstallationSecrets } from "./installationSecrets";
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
    // Provider secrets are sealed during migration, as the runtime started by the fixture would read them.
    await migratePostgresInstallation(fixture.url, secret, {
      MODEL_CREDENTIAL_KEY: testInstallationSecrets.MODEL_CREDENTIAL_KEY, ...environment,
    });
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

  const admin = postgresDatabase(fixture.pool);

  async function seedWorkspaces(...ids: string[]) {
    await admin.transaction(async (tx) => {
      const owner = "fixture-product-owner";
      await tx.run(`INSERT INTO "user" (id, name, email, "emailVerified")
        SELECT $1, 'Fixture owner', 'product-fixture@example.test', false
        WHERE EXISTS (SELECT unnest($2::text[]) EXCEPT SELECT id FROM workspaces)
        ON CONFLICT (id) DO NOTHING`, owner, ids);
      await tx.run(`INSERT INTO workspaces (id, name, created_at, created_by_user_id)
        SELECT id, id, '', $1 FROM unnest($2::text[]) AS id ON CONFLICT (id) DO NOTHING`, owner, ids);
    });
  }

  return { ...postgresDatabase(pool), admin, pool, url: fixture.url, secret, seedWorkspaces, close, [Symbol.asyncDispose]: close };
}
