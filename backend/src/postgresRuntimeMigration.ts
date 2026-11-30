import type { PostgresMigration } from "./postgresConnection";

export const postgresRuntimeMigration: PostgresMigration = {
  version: 9,
  async up(client, access) {
    for (const table of ["jobs", "document_packets"]) {
      await client.query(`
        ALTER TABLE ${table}
          ADD COLUMN claimed_by uuid,
          ADD COLUMN claim_token uuid,
          ADD COLUMN lease_expires_at timestamptz,
          ADD COLUMN deletion_requested boolean NOT NULL DEFAULT false;
        CREATE INDEX ${table}_live_leases ON ${table}(workspace_id, lease_expires_at)
          WHERE claim_token IS NOT NULL;
        CREATE INDEX ${table}_machine_leases ON ${table}(claimed_by) WHERE claimed_by IS NOT NULL;
      `);
    }

    await client.query(`
      CREATE TABLE installation_runtime (
        singleton boolean PRIMARY KEY CHECK (singleton),
        schema_release text NOT NULL,
        maintenance boolean NOT NULL DEFAULT false
      );
      CREATE TABLE machines (
        id uuid PRIMARY KEY,
        address text NOT NULL,
        release text NOT NULL,
        started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        draining boolean NOT NULL DEFAULT false
      );
      CREATE TABLE workspace_processing_slots (
        workspace_id text PRIMARY KEY,
        claimed_by uuid NOT NULL,
        claim_token uuid NOT NULL,
        lease_expires_at timestamptz NOT NULL
      );
      CREATE TABLE scheduled_tasks (
        name text PRIMARY KEY,
        next_run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        claimed_by uuid,
        claim_token uuid,
        claim_expires_at timestamptz,
        last_finished_at timestamptz
      );
      ALTER TABLE workspace_deletion_intents
        ADD COLUMN claimed_by uuid,
        ADD COLUMN claim_token uuid,
        ADD COLUMN lease_expires_at timestamptz,
        ADD COLUMN next_run_at timestamptz NOT NULL DEFAULT clock_timestamp();
      CREATE TABLE document_deletion_jobs (
        workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
        id text NOT NULL,
        packet boolean NOT NULL,
        requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        next_run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        claimed_by uuid,
        claim_token uuid,
        lease_expires_at timestamptz,
        PRIMARY KEY (workspace_id, id, packet)
      );
    `);
    await access.grantApplicationAccess("installation_runtime", ["SELECT"]);
    await access.protectWorkspaceTable("document_deletion_jobs");
  },
};
