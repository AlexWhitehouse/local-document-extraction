import type { PostgresMigration } from "./postgresMigrationRunner";

export const postgresWorkspaceProductMigration = {
  version: 3,
  // Dependent tables precede referenced tables for batched erasure.
  workspaceTables: [
    { table: "mcp_operation_receipts", erase: "rows" },
    { table: "evaluation_document_deletion_intents", erase: "rows" },
    { table: "evaluation_document_save_receipts", erase: "rows" },
    { table: "evaluation_documents", erase: "rows" },
    { table: "cost_dirty", erase: "rows" },
    { table: "cost_buckets", erase: "rows" },
    { table: "cost_documents", erase: "rows" },
    { table: "cost_uploads", erase: "rows" },
    { table: "model_call_costs", erase: "rows" },
    { table: "workspace_model_costs", erase: "rows" },
    { table: "workspace_document_processing_settings", erase: "rows" },
    { table: "workspace_model_revision", erase: "rows" },
    { table: "workspace_model_configuration", erase: "rows" },
    { table: "document_packet_children", erase: "rows" },
    { table: "document_routing", erase: "rows" },
    { table: "document_packets", erase: "rows" },
    { table: "job_field_values", erase: "rows" },
    { table: "job_results", erase: "rows" },
    { table: "jobs", erase: "rows" },
    { table: "job_status_totals", erase: "rows" },
    { table: "source_file_deletion_intents", erase: "rows" },
    { table: "source_files", erase: "rows" },
    { table: "template_tag_assignments", erase: "rows" },
    { table: "template_tags", erase: "rows" },
    { table: "template_fields", erase: "rows" },
    { table: "templates", erase: "rows" },
  ],
  async up(client) {
    await client.query(workspaceProductSchema);
  },
} satisfies PostgresMigration;

function markWorkspaceCostDirty(onConflict: string) {
  return `
  CREATE OR REPLACE FUNCTION mark_workspace_cost_dirty() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  DECLARE
    upload text;
  BEGIN
    CASE TG_TABLE_NAME
      WHEN 'jobs' THEN
        SELECT parent_packet_id INTO upload FROM document_routing
        WHERE workspace_id = NEW.workspace_id AND job_id = NEW.id;
        upload := COALESCE(upload, NEW.id);
      WHEN 'document_routing' THEN upload := COALESCE(NEW.parent_packet_id, NEW.job_id);
      WHEN 'document_packets' THEN upload := NEW.id;
      WHEN 'document_packet_children' THEN upload := NEW.packet_id;
      WHEN 'model_call_costs' THEN upload := COALESCE(NEW.packet_id, NEW.owner_id);
    END CASE;
    INSERT INTO cost_dirty (workspace_id, id) VALUES (NEW.workspace_id, upload)
      ON CONFLICT (workspace_id, id) ${onConflict};
    RETURN NULL;
  END;
  $$;
`;
}

export const postgresCostGenerationMigration: PostgresMigration = {
  version: 6,
  async up(client) {
    await client.query(`
      ALTER TABLE cost_dirty ADD COLUMN generation bigint NOT NULL DEFAULT 1;
      ${markWorkspaceCostDirty("DO UPDATE SET generation = cost_dirty.generation + 1")}
    `);
  },
};

const workspaceProductSchema = `
  CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

  CREATE TABLE templates (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    name text NOT NULL,
    description text,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted')),
    current_version integer NOT NULL,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    deleted_at text,
    PRIMARY KEY (workspace_id, id)
  );

  CREATE TABLE template_fields (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    template_id text NOT NULL,
    version integer NOT NULL,
    field_id text NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    data_type text NOT NULL CHECK (data_type IN ('string', 'number', 'boolean', 'date', 'object', 'array', 'array<object>')),
    position integer NOT NULL,
    PRIMARY KEY (workspace_id, template_id, version, field_id),
    FOREIGN KEY (workspace_id, template_id) REFERENCES templates (workspace_id, id) ON DELETE CASCADE
  );

  CREATE TABLE template_tags (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    name text NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, name)
  );

  CREATE TABLE template_tag_assignments (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    template_id text NOT NULL,
    tag_id text NOT NULL,
    PRIMARY KEY (workspace_id, template_id, tag_id),
    FOREIGN KEY (workspace_id, template_id) REFERENCES templates (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, tag_id) REFERENCES template_tags (workspace_id, id) ON DELETE CASCADE
  );

  CREATE TABLE source_files (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    key text NOT NULL,
    job_id text NOT NULL,
    mime_type text NOT NULL,
    name text,
    page_count integer CHECK (page_count IS NULL OR page_count > 0),
    created_at text NOT NULL,
    deleted_at text,
    retained integer NOT NULL DEFAULT 0 CHECK (retained IN (0, 1)),
    retained_key text,
    PRIMARY KEY (workspace_id, key),
    UNIQUE (workspace_id, job_id)
  );

  CREATE TABLE source_file_deletion_intents (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    job_id text NOT NULL,
    source_file_key text NOT NULL,
    retained_key text,
    PRIMARY KEY (workspace_id, job_id)
  );

  CREATE TABLE jobs (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    template_id text,
    template_version integer,
    status text NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'awaiting_template')),
    source_file_key text NOT NULL,
    source_mime_type text NOT NULL,
    source_name text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    completed_at text,
    error_code text,
    error_message text,
    current_attempt integer NOT NULL DEFAULT 0,
    completed_attempt integer NOT NULL DEFAULT 0,
    last_failed_attempt integer NOT NULL DEFAULT 0,
    model_name text,
    model_gateway_route text,
    next_retry_at text,
    model_configuration_revision integer,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, template_id) REFERENCES templates (workspace_id, id),
    FOREIGN KEY (workspace_id, source_file_key) REFERENCES source_files (workspace_id, key) DEFERRABLE INITIALLY DEFERRED
  );

  CREATE TABLE job_results (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    job_id text NOT NULL,
    field_id text NOT NULL,
    status text NOT NULL,
    answer_json text,
    normalized_value text,
    confidence double precision,
    evidence_text text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    PRIMARY KEY (workspace_id, job_id, field_id),
    FOREIGN KEY (workspace_id, job_id) REFERENCES jobs (workspace_id, id) ON DELETE CASCADE
  );

  CREATE TABLE job_status_totals (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    status text NOT NULL,
    count integer NOT NULL CHECK (count >= 0),
    PRIMARY KEY (workspace_id, status)
  );

  CREATE TABLE job_field_values (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    job_id text NOT NULL,
    template_id text NOT NULL,
    template_version integer NOT NULL,
    field_id text NOT NULL,
    field_name text NOT NULL,
    data_type text NOT NULL,
    value_state text NOT NULL CHECK (value_state IN ('value', 'missing', 'invalid', 'empty')),
    text_value text,
    text_norm text,
    num_value double precision,
    date_value text,
    bool_value integer,
    PRIMARY KEY (workspace_id, job_id, field_id),
    FOREIGN KEY (workspace_id, job_id) REFERENCES jobs (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, template_id, template_version, field_id) REFERENCES template_fields (workspace_id, template_id, version, field_id)
  );

  CREATE TABLE document_packets (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    status text NOT NULL,
    source_file_key text NOT NULL,
    source_mime_type text NOT NULL,
    source_name text,
    source_file_page_count integer NOT NULL,
    template_id text,
    template_version integer,
    template_tags text NOT NULL,
    selected_pages text NOT NULL,
    processing_policy text NOT NULL,
    plan_revision integer NOT NULL DEFAULT 1,
    plan_accepted integer NOT NULL DEFAULT 0,
    groups_json text NOT NULL DEFAULT '[]',
    exclusions_json text NOT NULL DEFAULT '[]',
    assessment_rounds integer NOT NULL DEFAULT 0,
    reason text,
    evidence text NOT NULL DEFAULT '[]',
    configuration_snapshot text,
    error_code text,
    error_message text,
    outcome text,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, template_id) REFERENCES templates (workspace_id, id),
    FOREIGN KEY (workspace_id, source_file_key) REFERENCES source_files (workspace_id, key) DEFERRABLE INITIALLY DEFERRED
  );

  CREATE TABLE document_routing (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    job_id text NOT NULL,
    template_tags text NOT NULL,
    selection_mode text NOT NULL,
    routing_status text NOT NULL,
    selection_reason text,
    routing_rounds integer NOT NULL DEFAULT 0,
    parent_packet_id text,
    source_pages text,
    candidates text NOT NULL DEFAULT '[]',
    evidence text NOT NULL DEFAULT '[]',
    configuration_snapshot text,
    PRIMARY KEY (workspace_id, job_id),
    FOREIGN KEY (workspace_id, job_id) REFERENCES jobs (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, parent_packet_id) REFERENCES document_packets (workspace_id, id)
  );

  CREATE TABLE document_packet_children (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    packet_id text NOT NULL,
    job_id text NOT NULL,
    position integer NOT NULL,
    pages text NOT NULL,
    state text NOT NULL DEFAULT 'reserved',
    source_file_key text,
    retained_object_key text,
    PRIMARY KEY (workspace_id, job_id),
    FOREIGN KEY (workspace_id, packet_id) REFERENCES document_packets (workspace_id, id) ON DELETE CASCADE,
    materialized_job_id text GENERATED ALWAYS AS (CASE WHEN state = 'materialized' THEN job_id END) STORED,
    FOREIGN KEY (workspace_id, materialized_job_id) REFERENCES jobs (workspace_id, id) DEFERRABLE INITIALLY DEFERRED
  );

  CREATE TABLE workspace_model_configuration (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    singleton integer CHECK (singleton = 1) NOT NULL,
    gateway_url text NOT NULL,
    model_name text NOT NULL,
    credential_ciphertext text NOT NULL,
    sequential_calls integer NOT NULL CHECK (sequential_calls IN (0, 1)),
    supports_pdf_input integer NOT NULL CHECK (supports_pdf_input IN (0, 1)),
    supports_structured_output integer NOT NULL CHECK (supports_structured_output IN (0, 1)),
    revision integer NOT NULL,
    created_at text NOT NULL,
    updated_at text NOT NULL,
    assistant_model_name text,
    assistant_supports_pdf_input integer CHECK (assistant_supports_pdf_input IN (0, 1)),
    assistant_supports_structured_output integer CHECK (assistant_supports_structured_output IN (0, 1)),
    classification_model_name text,
    classification_supports_pdf_input integer,
    classification_supports_structured_output integer,
    PRIMARY KEY (workspace_id, singleton)
  );

  CREATE TABLE workspace_model_revision (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    singleton integer CHECK (singleton = 1) NOT NULL,
    revision integer NOT NULL,
    PRIMARY KEY (workspace_id, singleton)
  );

  CREATE TABLE workspace_document_processing_settings (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    singleton integer CHECK (singleton = 1) NOT NULL,
    enable_smart_splitting integer NOT NULL DEFAULT 0 CHECK (enable_smart_splitting IN (0, 1)),
    exclude_blank_pages integer NOT NULL DEFAULT 0 CHECK (exclude_blank_pages IN (0, 1)),
    PRIMARY KEY (workspace_id, singleton)
  );

  CREATE TABLE workspace_model_costs (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('search')),
    model text,
    configuration_revision integer,
    request_id text,
    amount double precision CHECK (amount IS NULL OR amount >= 0),
    currency text,
    cost_source text,
    input_tokens integer,
    output_tokens integer,
    cached_input_tokens integer,
    started_at text NOT NULL,
    finished_at text,
    PRIMARY KEY (workspace_id, id)
  );

  CREATE TABLE model_call_costs (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    -- Receipts can settle after the Document or packet has been deleted.
    owner_id text NOT NULL,
    packet_id text,
    stage text NOT NULL CHECK (stage IN ('split','auto_template','extraction')),
    model text,
    configuration_revision integer,
    request_id text,
    amount double precision CHECK (amount IS NULL OR amount >= 0),
    currency text,
    cost_source text,
    input_tokens integer,
    output_tokens integer,
    cached_input_tokens integer,
    started_at text NOT NULL,
    finished_at text,
    PRIMARY KEY (workspace_id, id)
  );

  CREATE TABLE cost_uploads (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    day text NOT NULL,
    created_at text NOT NULL,
    is_multi integer NOT NULL,
    total_sort double precision NOT NULL,
    page_sort double precision NOT NULL,
    data text NOT NULL,
    metrics text NOT NULL,
    search_text text NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );

  CREATE TABLE cost_documents (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    upload_id text NOT NULL,
    day text NOT NULL,
    created_at text NOT NULL,
    eligible integer NOT NULL,
    sample_key text NOT NULL,
    data text NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, upload_id) REFERENCES cost_uploads (workspace_id, id) DEFERRABLE INITIALLY DEFERRED
  );

  CREATE TABLE cost_buckets (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    bucket text NOT NULL,
    data text NOT NULL,
    PRIMARY KEY (workspace_id, bucket)
  );

  CREATE TABLE cost_dirty (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );

  CREATE TABLE evaluation_documents (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    name text NOT NULL,
    source_name text,
    source_mime_type text NOT NULL,
    source_byte_size bigint NOT NULL CHECK (source_byte_size > 0),
    source_page_count integer CHECK (source_page_count IS NULL OR source_page_count > 0),
    source_file_key text,
    retained_object_key text,
    reference_json text NOT NULL,
    reference_fields_json text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    created_at text NOT NULL,
    updated_at text NOT NULL,
    created_by_user_id text NOT NULL,
    created_by_name text NOT NULL,
    updated_by_user_id text NOT NULL,
    updated_by_name text NOT NULL,
    CHECK (source_file_key IS NOT NULL OR retained_object_key IS NOT NULL),
    PRIMARY KEY (workspace_id, id)
  );

  CREATE TABLE evaluation_document_save_receipts (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    operation_id text NOT NULL,
    digest text NOT NULL,
    document_id text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('saved', 'deleted')),
    created_at text NOT NULL,
    PRIMARY KEY (workspace_id, operation_id)
  );

  CREATE TABLE evaluation_document_deletion_intents (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    document_id text NOT NULL,
    source_file_key text,
    retained_object_key text,
    created_at text NOT NULL,
    PRIMARY KEY (workspace_id, document_id)
  );

  CREATE TABLE mcp_operation_receipts (
    workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
    id text NOT NULL,
    input_hash text NOT NULL,
    result_json text NOT NULL,
    created_at text NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );

  CREATE INDEX idx_templates_deleted_created ON templates (workspace_id, deleted_at, created_at);

  CREATE INDEX idx_template_fields_template_version_position ON template_fields (workspace_id, template_id, version, position);

  CREATE INDEX idx_sources_uncleaned ON source_files (workspace_id, job_id, key) WHERE deleted_at IS NULL AND (retained = 0 OR retained_key IS NOT NULL);

  CREATE INDEX idx_evaluation_documents_updated_id ON evaluation_documents (workspace_id, updated_at DESC, id DESC);

  CREATE INDEX idx_evaluation_document_save_receipts_document ON evaluation_document_save_receipts (workspace_id, document_id);

  CREATE INDEX idx_template_tag_assignments_tag ON template_tag_assignments (workspace_id, tag_id, template_id);

  CREATE INDEX idx_jobs_active_updated_id ON jobs (workspace_id, status, updated_at, id) WHERE status = 'queued' OR status = 'processing';

  CREATE INDEX idx_jobs_terminal_cleanup_updated_id ON jobs (workspace_id, status, updated_at, id) WHERE status = 'completed' OR status = 'failed';

  CREATE INDEX idx_jobs_created_id ON jobs (workspace_id, created_at DESC, id DESC);

  CREATE INDEX idx_jobs_model_created_id ON jobs (workspace_id, model_name, created_at DESC, id DESC);

  CREATE INDEX idx_jobs_runnable ON jobs (workspace_id, COALESCE(next_retry_at, updated_at), id) WHERE status = 'queued';

  CREATE INDEX idx_document_routing_parent ON document_routing (workspace_id, parent_packet_id);

  CREATE INDEX idx_document_packets_created ON document_packets (workspace_id, created_at DESC,id DESC);

  CREATE INDEX idx_document_packets_runnable ON document_packets (workspace_id, status,updated_at);

  CREATE INDEX idx_document_packet_children_parent ON document_packet_children (workspace_id, packet_id,position);

  CREATE INDEX idx_model_call_costs_owner ON model_call_costs (workspace_id, owner_id,stage);

  CREATE INDEX idx_model_call_costs_packet ON model_call_costs (workspace_id, packet_id,stage);

  CREATE INDEX cost_uploads_recent ON cost_uploads (workspace_id, created_at DESC,id DESC);

  CREATE INDEX cost_uploads_kind_recent ON cost_uploads (workspace_id, is_multi,created_at DESC,id DESC);

  CREATE INDEX cost_uploads_total ON cost_uploads (workspace_id, day,total_sort DESC,id DESC);

  CREATE INDEX cost_uploads_page ON cost_uploads (workspace_id, day,page_sort DESC,id DESC);

  CREATE INDEX cost_uploads_kind_total ON cost_uploads (workspace_id, day,is_multi,total_sort DESC,id DESC);

  CREATE INDEX cost_uploads_kind_page ON cost_uploads (workspace_id, day,is_multi,page_sort DESC,id DESC);

  CREATE INDEX cost_uploads_hour_total ON cost_uploads (workspace_id, substr(created_at,1,13),total_sort DESC,id DESC);

  CREATE INDEX cost_uploads_hour_page ON cost_uploads (workspace_id, substr(created_at,1,13),page_sort DESC,id DESC);

  CREATE INDEX cost_uploads_hour_kind_total ON cost_uploads (workspace_id, substr(created_at,1,13),is_multi,total_sort DESC,id DESC);

  CREATE INDEX cost_uploads_hour_kind_page ON cost_uploads (workspace_id, substr(created_at,1,13),is_multi,page_sort DESC,id DESC);

  CREATE INDEX cost_documents_upload ON cost_documents (workspace_id, upload_id,id);

  CREATE INDEX cost_documents_sample ON cost_documents (workspace_id, day,eligible,sample_key,id);

  CREATE INDEX cost_documents_hour_sample ON cost_documents (workspace_id, substr(created_at,1,13),eligible,sample_key,id);

  CREATE INDEX idx_job_field_values_state ON job_field_values (workspace_id, template_id, field_id, data_type, value_state);

  CREATE INDEX idx_job_field_values_number ON job_field_values (workspace_id, template_id, field_id, num_value);

  CREATE INDEX idx_job_field_values_date ON job_field_values (workspace_id, template_id, field_id, date_value);

  CREATE INDEX idx_job_field_values_text ON job_field_values (workspace_id, template_id, field_id, text_norm);

  CREATE INDEX idx_job_field_values_boolean ON job_field_values (workspace_id, template_id, field_id, bool_value);

  CREATE INDEX idx_workspace_model_costs_started ON workspace_model_costs (workspace_id, started_at);

  CREATE INDEX idx_jobs_source_name_trgm ON jobs USING gin (lower(source_name) public.gin_trgm_ops);
  CREATE INDEX idx_jobs_id_trgm ON jobs USING gin (lower(id) public.gin_trgm_ops);
  CREATE INDEX idx_packets_source_name_trgm ON document_packets USING gin (lower(source_name) public.gin_trgm_ops);
  CREATE INDEX idx_packets_id_trgm ON document_packets USING gin (lower(id) public.gin_trgm_ops);
  CREATE INDEX idx_job_field_values_trgm ON job_field_values USING gin (text_norm public.gin_trgm_ops);
  CREATE INDEX idx_cost_uploads_search_trgm ON cost_uploads USING gin (search_text public.gin_trgm_ops);

  CREATE FUNCTION update_workspace_job_status_totals() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
  DECLARE
    owner_workspace text := COALESCE(NEW.workspace_id, OLD.workspace_id);
  BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status = OLD.status THEN
      RETURN NULL;
    END IF;

    IF TG_OP = 'INSERT' THEN
      INSERT INTO job_status_totals (workspace_id, status, count)
      VALUES (owner_workspace, NEW.status, 1)
      ON CONFLICT (workspace_id, status) DO UPDATE SET count = job_status_totals.count + 1;
    ELSIF TG_OP = 'DELETE' THEN
      UPDATE job_status_totals SET count = count - 1
      WHERE workspace_id = owner_workspace AND status = OLD.status;
    ELSE
      INSERT INTO job_status_totals (workspace_id, status, count)
      SELECT owner_workspace, status, 0 FROM (VALUES (OLD.status), (NEW.status)) AS states(status)
      ORDER BY status
      ON CONFLICT (workspace_id, status) DO NOTHING;
      PERFORM 1 FROM job_status_totals WHERE workspace_id = owner_workspace AND status IN (OLD.status, NEW.status)
        ORDER BY status FOR UPDATE;
      UPDATE job_status_totals SET count = count + CASE WHEN status = NEW.status THEN 1 ELSE -1 END
      WHERE workspace_id = owner_workspace AND status IN (OLD.status, NEW.status);
    END IF;
    RETURN NULL;
  END;
  $$;
  CREATE TRIGGER jobs_status_totals AFTER INSERT OR UPDATE OF status OR DELETE ON jobs
    FOR EACH ROW EXECUTE FUNCTION update_workspace_job_status_totals();

  ${markWorkspaceCostDirty("DO NOTHING")}
  CREATE TRIGGER jobs_cost_dirty AFTER INSERT OR UPDATE OF status, template_id, current_attempt ON jobs
    FOR EACH ROW EXECUTE FUNCTION mark_workspace_cost_dirty();
  CREATE TRIGGER routing_cost_dirty AFTER INSERT OR UPDATE OF source_pages ON document_routing
    FOR EACH ROW EXECUTE FUNCTION mark_workspace_cost_dirty();
  CREATE TRIGGER packets_cost_dirty AFTER INSERT OR UPDATE ON document_packets
    FOR EACH ROW EXECUTE FUNCTION mark_workspace_cost_dirty();
  CREATE TRIGGER children_cost_dirty AFTER INSERT OR UPDATE OF state ON document_packet_children
    FOR EACH ROW EXECUTE FUNCTION mark_workspace_cost_dirty();
  CREATE TRIGGER receipts_cost_dirty AFTER INSERT OR UPDATE ON model_call_costs
    FOR EACH ROW EXECUTE FUNCTION mark_workspace_cost_dirty();
`;


export const postgresSourceLifecycleMigration: PostgresMigration = {
  version: 5,
  async up(client) {
    await client.query(`
    ALTER TABLE source_file_deletion_intents
      ADD COLUMN not_before text,
      DROP CONSTRAINT source_file_deletion_intents_pkey,
      ADD PRIMARY KEY (workspace_id, job_id, source_file_key);
    ALTER TABLE document_packets ADD COLUMN next_retry_at text;
    ALTER TABLE mcp_uploads
      ADD COLUMN object_key text,
      ADD COLUMN cleanup_attempts integer NOT NULL DEFAULT 0,
      ADD COLUMN cleanup_after text;
    `);
  },
};
