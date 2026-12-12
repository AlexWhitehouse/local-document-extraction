import { eventChannels } from "./installationEvents";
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

export const postgresEventsMigration: PostgresMigration = {
  version: 11,
  async up(client, { grantApplicationAccess }) {
    await client.query(`
      CREATE TABLE request_rate_limits (
        budget text NOT NULL,
        bucket_key text NOT NULL,
        attempts integer NOT NULL,
        expires_at timestamptz NOT NULL,
        PRIMARY KEY (budget, bucket_key)
      );
      CREATE INDEX request_rate_limits_expiry ON request_rate_limits (expires_at);
      CREATE INDEX request_rate_limits_active_budget ON request_rate_limits (budget, expires_at);

      CREATE TABLE mcp_request_slots (
        bucket_key text NOT NULL,
        id uuid NOT NULL,
        expires_at timestamptz NOT NULL,
        PRIMARY KEY (bucket_key, id)
      );
      CREATE INDEX mcp_request_slots_expiry ON mcp_request_slots (expires_at);

      CREATE FUNCTION notify_installation_event() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog AS $$
      DECLARE
        row_data jsonb;
        payload jsonb := '{}'::jsonb;
        i integer;
      BEGIN
        IF TG_OP = 'DELETE' THEN row_data := to_jsonb(OLD);
        ELSE row_data := to_jsonb(NEW);
        END IF;
        FOR i IN 1..(TG_NARGS - 1) BY 2 LOOP
          payload := payload || jsonb_build_object(TG_ARGV[i], row_data ->> TG_ARGV[i + 1]);
        END LOOP;
        PERFORM pg_notify(TG_ARGV[0], payload::text);
        RETURN NULL;
      END;
      $$;

      CREATE TRIGGER job_lifecycle_insert_delete AFTER INSERT OR DELETE ON jobs
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.job}', 'workspaceId', 'workspace_id', 'jobId', 'id');
      CREATE TRIGGER job_lifecycle_update AFTER UPDATE ON jobs FOR EACH ROW
        WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.updated_at IS DISTINCT FROM NEW.updated_at
          OR OLD.deletion_requested IS DISTINCT FROM NEW.deletion_requested)
        EXECUTE FUNCTION notify_installation_event('${eventChannels.job}', 'workspaceId', 'workspace_id', 'jobId', 'id');

      CREATE TRIGGER deletion_requested_job AFTER UPDATE OF deletion_requested ON jobs FOR EACH ROW
        WHEN (NEW.deletion_requested AND NOT OLD.deletion_requested)
        EXECUTE FUNCTION notify_installation_event('${eventChannels.deletion}', 'workspaceId', 'workspace_id', 'documentId', 'id');
      CREATE TRIGGER packet_lifecycle_insert_delete AFTER INSERT OR DELETE ON document_packets
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.job}', 'workspaceId', 'workspace_id', 'jobId', 'id');
      CREATE TRIGGER packet_lifecycle_update AFTER UPDATE ON document_packets FOR EACH ROW
        WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.updated_at IS DISTINCT FROM NEW.updated_at
          OR OLD.deletion_requested IS DISTINCT FROM NEW.deletion_requested)
        EXECUTE FUNCTION notify_installation_event('${eventChannels.job}', 'workspaceId', 'workspace_id', 'jobId', 'id');

      CREATE TRIGGER workspace_membership_changed AFTER INSERT OR DELETE OR UPDATE OF role ON workspace_memberships
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.workspace}', 'workspaceId', 'workspace_id');
      CREATE TRIGGER workspace_settings_changed AFTER UPDATE ON workspaces
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.workspace}', 'workspaceId', 'id');
      CREATE TRIGGER workspace_model_changed AFTER INSERT OR DELETE OR UPDATE OF revision ON workspace_model_configuration
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.model}', 'workspaceId', 'workspace_id');

      CREATE TRIGGER evaluation_document_changed AFTER INSERT OR DELETE OR UPDATE OF revision ON evaluation_documents
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.evaluation}', 'workspaceId', 'workspace_id', 'documentId', 'id');

      CREATE TRIGGER workspace_deletion_started AFTER INSERT ON workspace_deletion_intents
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.deletion}', 'workspaceId', 'workspace_id');
      CREATE TRIGGER document_deletion_started AFTER INSERT ON document_deletion_jobs
        FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.deletion}', 'workspaceId', 'workspace_id', 'documentId', 'id');
    `);
    await grantApplicationAccess("request_rate_limits", ["SELECT", "INSERT", "UPDATE", "DELETE"]);
    await grantApplicationAccess("mcp_request_slots", ["SELECT", "INSERT", "DELETE"]);
  },
};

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

export const postgresMachineRegistrationMigration: PostgresMigration = {
  version: 22,
  async up(client) {
    await client.query(`
      ALTER TABLE machines ADD COLUMN operator_name text, ADD COLUMN hosts_managed_services boolean;
    `);
  },
};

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
