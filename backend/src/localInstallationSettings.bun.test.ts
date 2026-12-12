import { expect, test } from "bun:test";
import { loadInstallationConfiguration, setInstallationSettings } from "./localInstallationSettings";
import { installationPostgresMigrations, migratePostgresInstallation } from "./localPostgresMigrations";
import { runPostgresMigrations } from "./postgresMigrationRunner";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

test("migrations seal old provider settings and the operator can update them", async () => {
  await using database = await createTestControlDatabase();

  const environment = {
    DOCUMENT_EXTRACTION_POSTGRES_URL: database.url.href,
    BETTER_AUTH_SECRET: database.secret,
    MODEL_CREDENTIAL_KEY: "ab".repeat(32),
  };

  await database.admin.run(`UPDATE installation_settings SET settings = '{
    "AUTH_GOOGLE_ENABLED":"true", "GOOGLE_CLIENT_ID":"example.apps.googleusercontent.com",
    "GOOGLE_CLIENT_SECRET":"fixture-google-secret",
    "EMAIL_PROVIDER":"cloudflare", "EMAIL_FROM_ADDRESS":"fixture@example.com",
    "CLOUDFLARE_ACCOUNT_ID":"${"a".repeat(32)}", "CLOUDFLARE_EMAIL_API_TOKEN":"fixture-mail-token"
  }'::jsonb`);
  const read = () => loadInstallationConfiguration(database.pool, environment);
  expect((await read()).auth.googleClientSecret).toBe("fixture-google-secret");
  await migratePostgresInstallation(database.url, database.secret, environment);

  const readRow = () => database.get<{ settings: string; ciphertext: string }>(
    "SELECT settings::text, provider_secrets_ciphertext::text AS ciphertext FROM installation_settings",
  );

  const row = await readRow();

  expect(row?.settings).not.toContain("fixture-google-secret");
  expect(row?.settings).not.toContain("fixture-mail-token");
  expect(row?.ciphertext).toContain("GOOGLE_CLIENT_SECRET");
  expect(row?.ciphertext).toContain("CLOUDFLARE_EMAIL_API_TOKEN");
  expect(row?.ciphertext).not.toContain("fixture-mail-token");
  expect((await read()).auth.googleClientSecret).toBe("fixture-google-secret");
  expect((await read()).email.cloudflareApiToken).toBe("fixture-mail-token");
  await expect(database.run("UPDATE installation_settings SET settings = '{}'")).rejects.toMatchObject({ code: "42501" });

  await setInstallationSettings(["GOOGLE_CLIENT_SECRET=updated-google-secret", "SOURCE_ORIGINAL_RETENTION_ENABLED=true"], environment);
  const updated = await read();
  expect(updated.auth.googleClientSecret).toBe("updated-google-secret");
  expect(updated.sourceStorage.originalRetentionEnabled).toBe(true);
  expect((await readRow())?.settings).not.toContain("updated-google-secret");
});

test("provider encryption waits for old runtime registrations before ending rolling compatibility", async () => {
  await using database = await createTestControlDatabase();
  const environment = { MODEL_CREDENTIAL_KEY: "cd".repeat(32) };
  const machine = crypto.randomUUID();
  const previousRelease = "v3.0.0";
  const target = { release: "v3.0.1", previousRelease };

  // Restore the fixture's pre-encryption schema and migration ledger.
  await database.admin.run("ALTER TABLE installation_settings DROP COLUMN provider_secrets_ciphertext");
  await database.admin.run("DELETE FROM installation_schema_migrations WHERE version = 46");
  await runPostgresMigrations(database.url, database.secret,
    installationPostgresMigrations(environment).filter(({ version }) => version !== 46), { release: previousRelease });
  const registry = createPostgresMachineRegistry(database.admin);
  await registry.register({ id: machine, address: "http://localhost:1", release: previousRelease });

  await expect(migratePostgresInstallation(database.url, database.secret, environment, { target }))
    .rejects.toThrow("Stop and remove machines from older releases");
  expect(await registry.compatibility()).toMatchObject({ schema_release: previousRelease });
  await registry.remove(machine);
  await migratePostgresInstallation(database.url, database.secret, environment, { target });
  expect(await registry.compatibility()).toEqual({ schema_release: target.release, oldest_supported_release: null });
});
