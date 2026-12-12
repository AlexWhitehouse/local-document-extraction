import type { PostgresMigration } from "./postgresMigrationRunner";

export const postgresJoinMigration: PostgresMigration = {
  version: 12,
  async up(client) {
    await client.query(`
      CREATE TABLE machine_joins (
        id uuid PRIMARY KEY,
        issuer uuid NOT NULL,
        kind text NOT NULL CHECK (kind IN ('online', 'file')),
        secret_hash text NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL,
        used_at timestamptz,
        peer inet,
        admitted_at timestamptz,
        registered_at timestamptz,
        revoked_at timestamptz
      );
      CREATE TABLE installation_machine_join_log (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        event text NOT NULL,
        join_id uuid,
        machine_id uuid NOT NULL,
        occurred_at timestamptz NOT NULL
      );
    `);
  },
};
