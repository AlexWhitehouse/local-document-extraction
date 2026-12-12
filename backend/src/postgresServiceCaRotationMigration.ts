import type { PostgresMigration } from "./postgresMigrationRunner";

export const postgresServiceCaRotationMigration: PostgresMigration = {
  version: 21,
  async up(client) {
    await client.query(`
      CREATE TABLE service_ca_rotation (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        id uuid NOT NULL,
        phase text NOT NULL CHECK (phase IN ('trust', 'reissue', 'reconnect', 'retire', 'abort', 'complete', 'aborted')),
        old_ca text,
        new_ca text NOT NULL,
        CHECK (old_ca IS NOT NULL OR phase = 'complete')
      );
      CREATE TABLE service_ca_confirmations (
        machine_id uuid PRIMARY KEY REFERENCES machines (id) ON DELETE CASCADE,
        rotation_id uuid NOT NULL,
        phase text NOT NULL CHECK (phase IN ('trust', 'reconnect', 'retire', 'abort'))
      );
    `);
  },
};
