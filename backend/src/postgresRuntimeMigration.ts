import type { PostgresMigration } from "./postgresMigrationRunner";

export const postgresRuntimeMigration: PostgresMigration = {
  version: 9,
  workspaceTables: [{ table: "document_deletion_jobs", erase: "rows" }],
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
  },
};

export const postgresScheduledItemsMigration: PostgresMigration = {
  version: 10,
  workspaceTables: [{ table: "workspace_processing_slots", erase: "rows" }],
  async up(client) {
    await client.query(`
      CREATE TABLE scheduled_task_items (
        task_name text REFERENCES scheduled_tasks(name) ON DELETE CASCADE,
        item_id text,
        claim_token uuid NOT NULL,
        claim_expires_at timestamptz NOT NULL,
        PRIMARY KEY (task_name, item_id)
      );
      CREATE INDEX jobs_installation_due ON jobs (COALESCE(next_retry_at, created_at), id)
        WHERE status IN ('queued', 'processing') AND NOT deletion_requested;
      CREATE INDEX document_packets_installation_due ON document_packets (COALESCE(next_retry_at, created_at), id)
        WHERE status IN ('queued', 'processing', 'materializing') AND NOT deletion_requested;
      CREATE INDEX jobs_deletion_requested ON jobs (workspace_id, status) WHERE deletion_requested;
      CREATE INDEX scheduled_task_items_expiry ON scheduled_task_items (claim_expires_at);
      ALTER TABLE document_packets ADD COLUMN round_pending boolean NOT NULL DEFAULT false;
      ALTER TABLE document_routing ADD COLUMN round_pending boolean NOT NULL DEFAULT false;
    `);
  },
};

export const postgresDataOperationsMigration: PostgresMigration = {
  version: 14,
  async up(client) {
    await client.query(`
      ALTER TABLE scheduled_tasks ADD COLUMN export_hold_until timestamptz;
      ALTER TABLE machines ADD COLUMN maintenance_ack uuid;
      ALTER TABLE workspace_model_configuration ADD COLUMN credential_reentry_required boolean NOT NULL DEFAULT false;
      ALTER TABLE source_storage_destinations ADD COLUMN credential_reentry_required boolean NOT NULL DEFAULT false;
      CREATE INDEX source_storage_credential_reentry ON source_storage_destinations (id) WHERE credential_reentry_required;
      ALTER TABLE installation_runtime ADD COLUMN maintenance_id uuid;
      CREATE TABLE installation_object_deletions (object_key text PRIMARY KEY);
      DO $$
      BEGIN
        IF to_regclass('installation_machine_join_log') IS NULL THEN
          ALTER TABLE installation_security_log RENAME TO installation_machine_join_log;
          ALTER INDEX installation_security_log_pkey RENAME TO installation_machine_join_log_pkey;
        END IF;
      END $$;
      CREATE TABLE installation_security_log (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        action text NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE TABLE installation_relocations (
        machine_id uuid PRIMARY KEY,
        payload text NOT NULL
      );
      CREATE TABLE installation_relocation_receipts (
        machine_id uuid PRIMARY KEY,
        relocation_id uuid NOT NULL,
        confirmed_at timestamptz
      );
    `);
  },
};

export const postgresRetiredInstallationMigration: PostgresMigration = {
  version: 15,
  async up(client) {
    await client.query("ALTER TABLE installation_runtime ADD COLUMN retired_at timestamptz");
  },
};

export const postgresRelocationPreflightMigration: PostgresMigration = {
  version: 16,
  async up(client) {
    await client.query(`
      ALTER TABLE installation_relocations ADD COLUMN published boolean NOT NULL DEFAULT true;
      ALTER TABLE installation_relocations ADD COLUMN reachable boolean;
    `);
  },
};

export const postgresScheduledItemFenceMigration: PostgresMigration = {
  version: 17,
  async up(_client, { exposeWorkspaceOperation }) {
    await exposeWorkspaceOperation("lock_scheduled_item(text, text, uuid)", "boolean", `
      WITH task_owner AS MATERIALIZED (
        SELECT name FROM scheduled_tasks WHERE name = $1 AND claim_token = $3
          AND claim_expires_at > clock_timestamp() FOR SHARE
      )
      SELECT EXISTS (
        SELECT i.item_id FROM task_owner t JOIN scheduled_task_items i ON i.task_name = t.name
        WHERE i.item_id = $2 AND i.claim_token = $3 AND i.claim_expires_at > clock_timestamp() FOR UPDATE OF i
      )
    `);
  },
};

export const postgresWorkspaceErasureMigration: PostgresMigration = {
  version: 18,
  async up(client) {
    await client.query(`
      ALTER TABLE workspace_deletion_intents
        ADD COLUMN cleanup_phase text NOT NULL DEFAULT 'prepare'
          CHECK (cleanup_phase IN ('prepare', 'retained_objects', 'working_objects', 'database'));
    `);
  },
};

export const postgresMachineNetworkMigration: PostgresMigration = {
  version: 19,
  async up(client) {
    await client.query(`
      ALTER TABLE machines ADD COLUMN machine_address inet;
      ALTER TABLE machines ADD COLUMN managed_postgres_peer inet;
    `);
  },
};

export const postgresProcessingInterruptionsMigration: PostgresMigration = {
  version: 20,
  workspaceTables: [{ table: "processing_attempt_interruptions", erase: "rows" }],
  async up(client) {
    await client.query(`
      CREATE TABLE processing_attempt_interruptions (
        workspace_id text NOT NULL,
        owner_id text NOT NULL,
        packet boolean NOT NULL,
        claim_token uuid NOT NULL,
        attempt integer NOT NULL,
        interrupted_at timestamptz NOT NULL,
        PRIMARY KEY (workspace_id, claim_token)
      );
    `);
  },
};

export const postgresMachineRegistrationMigration: PostgresMigration = {
  version: 22,
  async up(client) {
    await client.query(`
      ALTER TABLE machines ADD COLUMN operator_name text, ADD COLUMN hosts_managed_services boolean;
    `);
  },
};
