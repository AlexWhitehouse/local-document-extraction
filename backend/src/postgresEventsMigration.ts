import { eventChannels } from "./installationEvents";
import type { PostgresMigration } from "./postgresMigrationRunner";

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
