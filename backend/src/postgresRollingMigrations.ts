import { packetOperationsMigration } from "./postgresPacketOperationsMigration";
import { submissionMigration } from "./postgresSubmissionMigration";
import { documentOperationsMigration } from "./postgresDocumentOperationsMigration";
import { readSourceStorageConfiguration } from "./localConfiguration";
import { eventChannels } from "./installationEvents";
import { postgresUtcTimestamp } from "./postgresConnection";
import { firstRollingMigrationVersion, hourlyCostIndexes, type RollingPostgresMigration } from "./postgresMigrationCompatibility";

export function postgresRollingMigrations(environment: NodeJS.ProcessEnv): readonly RollingPostgresMigration[] {
  return [{
    version: firstRollingMigrationVersion,
    kind: "expand",
    statements: ["ALTER TABLE installation_runtime ADD COLUMN oldest_supported_release text"],
  }, {
    version: 27,
    kind: "expand",
    get statements() {
      const { originalRetentionEnabled, workspaceOverridesEnabled } = readSourceStorageConfiguration(environment);

      // Only missing keys are seeded. Both interpolated values are validated booleans.
      return [`
        UPDATE installation_settings SET settings = jsonb_build_object(
          'SOURCE_ORIGINAL_RETENTION_ENABLED', '${originalRetentionEnabled}',
          'SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED', '${workspaceOverridesEnabled}'
        ) || settings WHERE id = 1
      `];
    },
  }, {
    version: 28,
    kind: "expand",
    statements: [`
      CREATE TABLE installation_retired_database_receipt (
        singleton boolean PRIMARY KEY CHECK (singleton),
        relocation_id uuid NOT NULL
      )
    `],
  }, {
    version: 30,
    kind: "expand",
    statements: [
      "ALTER TABLE mcp_operations ADD COLUMN claimed_by uuid",
      "ALTER TABLE mcp_operations ADD COLUMN lease_expires_at timestamptz",
      "CREATE INDEX mcp_operations_executing ON mcp_operations (lease_expires_at) WHERE status = 'executing'",
    ],
    replaceOperation: {
      signature: "recover_interrupted_mcp_operations(text)",
      returns: "void",
      sql: `
        WITH abandoned AS (
          SELECT workspace_id, id FROM mcp_operations o WHERE status = 'executing'
            AND (lease_expires_at <= clock_timestamp()
              OR (claimed_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM machines WHERE id = o.claimed_by))
              OR (claimed_by IS NULL AND expires_at <= to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
          ORDER BY lease_expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
        )
        UPDATE mcp_operations o SET status = 'failed', result_json = $1, claimed_by = NULL, lease_expires_at = NULL
        FROM abandoned a WHERE (o.workspace_id, o.id) = (a.workspace_id, a.id)`,
    },
  }, {
    version: 31,
    kind: "expand",
    workspaceTables: [
      { table: "evaluation_action_runs", erase: "rows" },
      { table: "evaluation_actions", erase: "rows" },
    ],
    statements: [
      `CREATE TABLE evaluation_actions (
         workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
         id text NOT NULL,
         session_id text NOT NULL,
         evaluation_id text NOT NULL,
         gateway_url text NOT NULL,
         credential_ciphertext text NOT NULL,
         sequential_calls boolean NOT NULL,
         created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
         expires_at timestamptz NOT NULL,
         PRIMARY KEY (workspace_id, id)
       )`,
      "CREATE INDEX evaluation_actions_by_session ON evaluation_actions (workspace_id, session_id, created_at DESC, id)",
      "CREATE INDEX evaluation_actions_expiry ON evaluation_actions (expires_at)",
      `CREATE TABLE evaluation_action_runs (
         workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
         id uuid NOT NULL,
         action_id text NOT NULL,
         expires_at timestamptz NOT NULL,
         PRIMARY KEY (workspace_id, id)
       )`,
      "CREATE INDEX evaluation_action_runs_by_action ON evaluation_action_runs (workspace_id, action_id, expires_at)",
      "CREATE INDEX evaluation_action_runs_expiry ON evaluation_action_runs (expires_at)",
    ],
  }, {
    version: 35,
    kind: "expand",
    statements: [
      `CREATE TABLE relocated_postgres_peers AS
        SELECT id AS machine_id, managed_postgres_peer AS peer, NULL::timestamptz AS revoked_at, true AS admitted
        FROM machines WHERE managed_postgres_peer IS NOT NULL`,
      "CREATE INDEX relocated_postgres_peers_machine_id ON relocated_postgres_peers (machine_id)",
    ],
  }, {
    version: 36,
    kind: "expand",
    statements: [
      "ALTER TABLE workspace_deletion_intents ADD COLUMN database_rows_erased boolean NOT NULL DEFAULT false",
      "ALTER TABLE workspace_deletion_intents ADD COLUMN pending_vacuum_tables text[] NOT NULL DEFAULT '{}'",
    ],
  }, {
    version: 37,
    kind: "expand",
    statements: [
      "CREATE INDEX idx_job_field_values_text_digest ON job_field_values (workspace_id, template_id, field_id, md5(text_norm))",
      "CREATE INDEX idx_jobs_completed_id ON jobs (workspace_id, completed_at DESC NULLS LAST, id DESC) WHERE status = 'completed'",
    ],
    replaceIndex: { oldIndex: "idx_job_field_values_text", newIndex: "idx_job_field_values_text_digest" },
  }, {
    version: 38,
    kind: "expand",
    workspaceTables: [
      // Publication acknowledgements, rather than the row eraser, settle these entries.
      { table: "source_object_publications", erase: "retain" },
    ],
    statements: [`
      CREATE TABLE source_object_publications (
        workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
        id uuid NOT NULL DEFAULT gen_random_uuid(),
        object_key text NOT NULL,
        started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (workspace_id, id)
      )
    `],
  }, {
    version: 39,
    kind: "expand",
    statements: [
      "ALTER TABLE installation_relocation_receipts ADD COLUMN retired_at timestamptz",
      "ALTER TABLE installation_runtime ADD COLUMN restored_archive text",
      `CREATE TABLE installation_machine_membership (
        machine_id uuid PRIMARY KEY,
        services_ca boolean NOT NULL DEFAULT false,
        retired_at timestamptz
      )`,
      `CREATE TABLE installation_move_copies (
        singleton boolean PRIMARY KEY CHECK (singleton),
        relocation_id uuid NOT NULL,
        destination text NOT NULL
      )`,
      "CREATE TABLE installation_retirement_attempts (relocation_id uuid PRIMARY KEY, published_at timestamptz)",
    ],
  }, {
    version: 40,
    kind: "expand",
    statements: ["ALTER TABLE source_file_deletion_intents ADD COLUMN publication_expires_at timestamptz"],
  }, {
    version: 41,
    kind: "expand",
    // The default also protects preparations inserted by a machine that still supplies its own created_at.
    statements: ["ALTER TABLE source_object_manifest ADD COLUMN prepared_at timestamptz DEFAULT statement_timestamp()"],
    replaceOperation: {
      signature: "list_stale_source_preparations(text, integer)",
      returns: "SETOF source_object_manifest",
      sql: `
        WITH cutoff AS (SELECT statement_timestamp() - interval '15 minutes' AS at)
        SELECT m.* FROM source_object_manifest m CROSS JOIN cutoff
        WHERE m.phase = 'preparing'
          AND COALESCE(${postgresUtcTimestamp("m.prepared_at")}, m.created_at) <= LEAST($1, ${postgresUtcTimestamp("cutoff.at")})
          AND NOT EXISTS (SELECT 1 FROM source_object_move_items i WHERE i.new_key = m.object_key)
        ORDER BY m.created_at, m.object_key LIMIT $2`,
    },
  }, {
    version: 42,
    kind: "expand",
    statements: [`
      CREATE TABLE installation_object_delete_reservations (
        object_key text PRIMARY KEY,
        token uuid NOT NULL,
        retry_at timestamptz NOT NULL
      )
    `],
  }, {
    version: 43,
    kind: "expand",
    workspaceTables: [{ table: "evaluation_run_reservations", erase: "rows" }],
    statements: [
      `CREATE TABLE evaluation_run_reservations (
         workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
         session_id text NOT NULL,
         kind text NOT NULL CHECK (kind IN ('submission', 'candidate')),
         identity text NOT NULL,
         token uuid NOT NULL,
         expires_at timestamptz NOT NULL,
         PRIMARY KEY (workspace_id, session_id, kind, identity)
       )`,
      "CREATE INDEX evaluation_run_reservations_expiry ON evaluation_run_reservations (expires_at)",
    ],
  }, {
    version: 44,
    kind: "expand",
    workspaceTables: [{ table: "workspace_parallel_evaluation_leases", erase: "rows" }],
    statements: [
      `CREATE TABLE workspace_parallel_evaluation_leases (
         workspace_id text NOT NULL,
         claim_token uuid NOT NULL,
         claimed_by uuid NOT NULL,
         lease_expires_at timestamptz NOT NULL,
         PRIMARY KEY (workspace_id, claim_token)
       )`,
      "CREATE INDEX workspace_parallel_evaluation_leases_expiry ON workspace_parallel_evaluation_leases (lease_expires_at)",
    ],
  }, {
    version: 45,
    kind: "expand",
    statements: [],
    addOperation: {
      signature: "revoke_user_mcp_grants(text, text)",
      returns: "void",
      sql: `
        SELECT pg_advisory_xact_lock(hashtextextended('mcp-grants:' || $1, 0));
        SELECT w.id FROM workspaces w WHERE EXISTS (
          SELECT 1 FROM mcp_grants g WHERE g.user_id = $1 AND g.workspace_id = w.id AND g.revoked_at IS NULL
        ) ORDER BY w.id FOR KEY SHARE;
        WITH revoked AS (
          UPDATE mcp_grants SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL
          RETURNING id, user_id, client_id, workspace_id
        )
        INSERT INTO mcp_security_activity
          (id, user_id, client_id, grant_id, workspace_id, action, request_id, outcome, created_at)
        SELECT gen_random_uuid()::text, r.user_id, r.client_id, r.id, r.workspace_id,
          'connection.revoke', gen_random_uuid()::text, 'completed', $2
        FROM revoked r JOIN workspaces w ON w.id = r.workspace_id
        WHERE NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = r.workspace_id);
        DELETE FROM "oauthRefreshToken" t WHERE t."userId" = $1 OR EXISTS (
          SELECT 1 FROM mcp_grants g WHERE g.user_id = $1 AND g.id = t."referenceId"
        );
        DELETE FROM "oauthAccessToken" t WHERE t."userId" = $1 OR EXISTS (
          SELECT 1 FROM mcp_grants g WHERE g.user_id = $1 AND g.id = t."referenceId"
        );
        DELETE FROM "oauthConsent" t WHERE t."userId" = $1 OR EXISTS (
          SELECT 1 FROM mcp_grants g WHERE g.user_id = $1 AND g.id = t."referenceId"
        )`,
    },
  }, {
    version: 46,
    kind: "expand",
    // Older runtimes require the plaintext fields this migration removes.
    requiresExclusiveRuntime: true,
    statements: ["ALTER TABLE installation_settings ADD COLUMN provider_secrets_ciphertext jsonb NOT NULL DEFAULT '{}'"],
  }, {
    version: 47,
    kind: "expand",
    statements: [
      `CREATE TRIGGER installation_readiness_changed AFTER UPDATE ON installation_runtime
         FOR EACH ROW WHEN (OLD.maintenance IS DISTINCT FROM NEW.maintenance
           OR OLD.maintenance_id IS DISTINCT FROM NEW.maintenance_id
           OR OLD.schema_release IS DISTINCT FROM NEW.schema_release
           OR OLD.oldest_supported_release IS DISTINCT FROM NEW.oldest_supported_release)
         EXECUTE FUNCTION notify_installation_event('${eventChannels.readiness}')`,
      `CREATE TRIGGER machine_readiness_update AFTER UPDATE ON machines
         FOR EACH ROW WHEN (OLD.draining IS DISTINCT FROM NEW.draining OR OLD.release IS DISTINCT FROM NEW.release)
         EXECUTE FUNCTION notify_installation_event('${eventChannels.readiness}', 'machineId', 'id')`,
      `CREATE TRIGGER machine_readiness_insert_delete AFTER INSERT OR DELETE ON machines
         FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.readiness}', 'machineId', 'id')`,
    ],
  }, {
    version: 48,
    kind: "expand",
    statements: [
      ...["jobs", "document_packets"].map((table) => `CREATE TRIGGER notify_processing_release AFTER UPDATE OF claim_token ON ${table}
         FOR EACH ROW WHEN (OLD.claim_token IS NOT NULL AND NEW.claim_token IS NULL)
         EXECUTE FUNCTION notify_installation_event('${eventChannels.work}')`),
      ...["workspace_processing_slots", "workspace_parallel_evaluation_leases"].map((table) =>
        `CREATE TRIGGER notify_processing_slot_release AFTER DELETE ON ${table}
           FOR EACH ROW EXECUTE FUNCTION notify_installation_event('${eventChannels.work}')`),
    ],
  }, {
    version: 49,
    kind: "expand",
    statements: [
      `CREATE OR REPLACE TRIGGER packets_cost_dirty AFTER INSERT ON document_packets
         FOR EACH ROW EXECUTE FUNCTION mark_workspace_cost_dirty()`,
      `CREATE TRIGGER packets_cost_changed AFTER UPDATE OF status, selected_pages, exclusions_json, template_id, source_name, created_at ON document_packets
         FOR EACH ROW WHEN (
           (OLD.status, OLD.selected_pages, OLD.exclusions_json, OLD.template_id, OLD.source_name, OLD.created_at)
           IS DISTINCT FROM
           (NEW.status, NEW.selected_pages, NEW.exclusions_json, NEW.template_id, NEW.source_name, NEW.created_at)
         ) EXECUTE FUNCTION mark_workspace_cost_dirty()`,
    ],
  }, {
    version: 50,
    kind: "expand",
    statements: [
      "ALTER TABLE installation_runtime ADD COLUMN legacy_staging_release text",
      "UPDATE installation_runtime SET legacy_staging_release = schema_release",
    ],
  }, {
    version: 51,
    kind: "contract",
    retirement: hourlyCostIndexes,
    // Any release after the v3.1.0 retirement may drop them.
    contractIn: "v3.1.1",
    // The runner applies migrations in one transaction, so these drops cannot be concurrent.
    statements: [
      "DROP INDEX IF EXISTS cost_uploads_hour_total",
      "DROP INDEX IF EXISTS cost_uploads_hour_page",
      "DROP INDEX IF EXISTS cost_uploads_hour_kind_total",
      "DROP INDEX IF EXISTS cost_uploads_hour_kind_page",
      "DROP INDEX IF EXISTS cost_documents_hour_sample",
    ],
  }, documentOperationsMigration, submissionMigration, packetOperationsMigration];
}
