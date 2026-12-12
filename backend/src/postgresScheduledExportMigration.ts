import type { PostgresMigration } from "./postgresMigrationRunner";

export const postgresScheduledExportMigration: PostgresMigration = {
  version: 24,
  async up(client) {
    await client.query(`
      CREATE TABLE installation_export_schedule (
        task_name text PRIMARY KEY REFERENCES scheduled_tasks(name) ON DELETE CASCADE
          CHECK (task_name = 'installation-export'),
        destination_id uuid NOT NULL,
        local_folder text,
        encrypted_bucket text,
        CHECK ((local_folder IS NULL) <> (encrypted_bucket IS NULL)),
        encrypted_passphrase text NOT NULL,
        interval_seconds integer NOT NULL CHECK (interval_seconds > 0),
        daily_time time,
        daily_time_zone text,
        CHECK ((daily_time IS NULL) = (daily_time_zone IS NULL)),
        retain integer NOT NULL CHECK (retain > 0),
        configured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        last_success_at timestamptz,
        last_run_failed boolean NOT NULL DEFAULT false
      );
    `);
  },
};
