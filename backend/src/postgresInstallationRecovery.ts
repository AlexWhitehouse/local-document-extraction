import { randomUUID } from "node:crypto";
import { symmetricEncrypt } from "better-auth/crypto";
import { generateExportedKeyPair } from "better-auth/plugins/jwt";

import {
  applicationPostgresLogin, postgresDatabase, postgresUtcTimestamp, tryLockInstallationDataOperation, withPostgresMaintenanceTransaction,
  type PostgresDatabase,
} from "./postgresConnection";
import { assertInstallationRestoreReady, lockInstallationMigration } from "./postgresMigrationRunner";
import { resetPostgresLoginPassword } from "./postgresProvisioning";

export async function recoverAbandonedInstallationMaintenance(db: PostgresDatabase, id: string) {
  return await db.transaction(async (tx) => {
    if (!await tryLockInstallationDataOperation(tx)) return false;

    const recovered = await tx.run(
      `UPDATE installation_runtime SET maintenance = false, maintenance_id = NULL
       WHERE maintenance_id = $1 AND retired_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM installation_relocation_receipts WHERE relocation_id = $1)`,
      id,
    );

    if (recovered) await tx.run("DELETE FROM installation_relocations WHERE NOT published");

    return recovered === 1;
  });
}

export async function verifyKitlessRecovery(db: PostgresDatabase, destination: string) {
  await assertInstallationRestoreReady(db);

  const identity = await db.get<{ destination: string | null }>(`
    SELECT s.destination FROM source_storage_installation s CROSS JOIN installation_runtime r
    WHERE s.singleton = 1 AND r.singleton AND NOT r.maintenance AND r.retired_at IS NULL FOR SHARE OF r
  `);

  if (identity?.destination !== destination) {
    throw new Error("The database and bucket do not match the recorded installation destination.");
  }

  if (await db.get("SELECT 1 FROM machines WHERE last_seen_at >= clock_timestamp() - interval '45 seconds' LIMIT 1")) {
    throw new Error("Stop all machines before recovering an installation without a recovery kit.");
  }
}

export async function resetPostgresApplicationPassword(ownerUrl: URL, secret: string, destination: string) {
  const app = applicationPostgresLogin(ownerUrl, secret);

  await withPostgresMaintenanceTransaction(ownerUrl, {}, async (client) => {
    const db = postgresDatabase(client);

    await lockInstallationMigration(db);
    await verifyKitlessRecovery(db, destination);
    await resetPostgresLoginPassword(client, app);
    await client.query(`
      DELETE FROM "oauthConsent";
      DELETE FROM "oauthAccessToken";
      DELETE FROM "oauthRefreshToken";
      DELETE FROM jwks;
      DELETE FROM verification;
      DELETE FROM "session";
      UPDATE mcp_grants SET revoked_at = COALESCE(revoked_at, ${postgresUtcTimestamp("statement_timestamp()")});
      UPDATE workspace_model_configuration SET credential_reentry_required = true;
      UPDATE source_storage_destinations SET credential_reentry_required = true;
    `);

    // Match Better Auth's encrypted JWK representation before publishing the new credentials.
    const keys = await generateExportedKeyPair(undefined);
    const privateKey = await symmetricEncrypt({ key: secret, data: JSON.stringify(keys.privateWebKey) });

    await db.run(`INSERT INTO jwks (id, "publicKey", "privateKey", "createdAt", alg, crv)
      VALUES ($1, $2, $3, clock_timestamp(), $4, $5)`, randomUUID(), JSON.stringify(keys.publicWebKey),
    JSON.stringify(privateKey), keys.alg, keys.publicWebKey.crv ?? null);

    if (await db.get(`SELECT 1 FROM pg_attribute WHERE attrelid = 'installation_settings'::regclass
      AND attname = 'provider_secrets_ciphertext' AND NOT attisdropped`)) {
      await db.run(`UPDATE installation_settings SET
        settings = CASE WHEN provider_secrets_ciphertext ? 'GOOGLE_CLIENT_SECRET' AND NOT settings ? 'GOOGLE_CLIENT_SECRET'
            THEN (settings - 'GOOGLE_CLIENT_ID') || '{"AUTH_GOOGLE_ENABLED":"false","AUTH_EMAIL_PASSWORD_ENABLED":"true"}'::jsonb
            ELSE settings END
          || CASE WHEN provider_secrets_ciphertext ? 'CLOUDFLARE_EMAIL_API_TOKEN' AND NOT settings ? 'CLOUDFLARE_EMAIL_API_TOKEN'
            THEN '{"EMAIL_PROVIDER":"local"}'::jsonb ELSE '{}'::jsonb END,
        provider_secrets_ciphertext = '{}'::jsonb WHERE id = 1`);
      await db.run(`UPDATE installation_settings SET settings = settings - 'CLOUDFLARE_ACCOUNT_ID'
        WHERE id = 1 AND NOT settings ? 'CLOUDFLARE_EMAIL_API_TOKEN' AND settings->>'EMAIL_PROVIDER' = 'local'`);
    }
  });
}
