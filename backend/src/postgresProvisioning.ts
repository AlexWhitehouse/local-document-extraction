import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";

import { postgresIdentifier, postgresLiteral, withPostgresMaintenanceSession } from "./postgresConnection";

function scramVerifier(password: string) {
  const salt = randomBytes(16);
  const iterations = 4096;
  const saltedPassword = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", saltedPassword).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest("base64");
  const serverKey = createHmac("sha256", saltedPassword).update("Server Key").digest("base64");

  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}

const provisioningLogSettings = [
  ["log_statement", "none"],
  ["log_min_duration_statement", "-1"],
  ["log_parameter_max_length", "0"],
  ["log_min_duration_sample", "-1"],
  ["log_transaction_sample_rate", "0"],
  ["log_min_error_statement", "panic"],
] as const;

export async function createPostgresLogin(client: PoolClient, url: URL, installerOwner = false) {
  const role = postgresIdentifier(decodeURIComponent(url.username));
  const verifier = postgresLiteral(scramVerifier(decodeURIComponent(url.password)));

  await client.query(`
    SELECT set_config(setting, value, $3)
    FROM unnest($1::text[], $2::text[]) AS configuration(setting, value)
    WHERE has_parameter_privilege(setting, 'SET')
  `, [provisioningLogSettings.map(([name]) => name), provisioningLogSettings.map(([, value]) => value), !installerOwner]);
  await client.query(`CREATE ROLE ${role} LOGIN ${installerOwner ? "CREATEROLE " : ""}PASSWORD ${verifier}`);
}

/** Call inside a transaction so the logging settings end with it. */
export async function resetPostgresLoginPassword(client: PoolClient, login: URL) {
  const role = postgresIdentifier(login.username);
  const verifier = postgresLiteral(scramVerifier(login.password));

  await client.query(`
    SELECT set_config(setting, value, true)
    FROM unnest($1::text[], $2::text[]) AS configuration(setting, value)
    WHERE has_parameter_privilege(setting, 'SET')
  `, [provisioningLogSettings.map(([name]) => name), provisioningLogSettings.map(([, value]) => value)]);
  await client.query(`ALTER ROLE ${role} PASSWORD ${verifier}`);
}

export async function provisionManagedPostgres(adminUrl: URL, ownerUrl: URL) {
  const user = decodeURIComponent(ownerUrl.username);
  const database = decodeURIComponent(ownerUrl.pathname.slice(1));
  const owner = postgresIdentifier(user);

  await withPostgresMaintenanceSession(adminUrl, { connectionTimeoutMillis: 400 }, async (client) => {
    const existingRole = await client.query<{ rolcreaterole: boolean }>("SELECT rolcreaterole FROM pg_roles WHERE rolname = $1", [user]);

    if (!existingRole.rowCount) {
      await createPostgresLogin(client, ownerUrl, true);
    } else if (!existingRole.rows[0]?.rolcreaterole) {
      await client.query(`ALTER ROLE ${owner} CREATEROLE`);
    }

    const logSettings = provisioningLogSettings.map(([name]) => postgresIdentifier(name)).join(", ");
    await client.query(`GRANT SET ON PARAMETER ${logSettings} TO ${owner}`);
    const existingDatabase = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);

    if (!existingDatabase.rowCount) await client.query(`CREATE DATABASE ${postgresIdentifier(database)} OWNER ${owner}`);
  });
}
