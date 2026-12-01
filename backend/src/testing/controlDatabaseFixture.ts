import { createApplicationPostgresPool, postgresDatabase } from "../postgresConnection";
import { readTestServiceConfiguration } from "./installationObjectStorage";
import { testInstallationSecrets } from "./installationSecrets";
import { createMigratedPostgresFixture } from "./migratedPostgresFixture";

export type TestControlDatabase = Awaited<ReturnType<typeof createTestControlDatabase>>;

export async function createTestControlDatabase(environment: NodeJS.ProcessEnv = {}, maxConnections = 4) {
  const { postgresUrl, auth: { secret }, serviceBinaryDirectory } = readTestServiceConfiguration();

  if (!postgresUrl || !secret) {
    throw new Error("Test services configuration requires DOCUMENT_EXTRACTION_POSTGRES_URL and BETTER_AUTH_SECRET.");
  }

  const fixture = await createMigratedPostgresFixture({
    connection: postgresUrl,
    secret,
    binaries: serviceBinaryDirectory,
    // Seal provider secrets with the credential key used by the test runtime.
    environment: { MODEL_CREDENTIAL_KEY: testInstallationSecrets.MODEL_CREDENTIAL_KEY, ...environment },
  });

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
