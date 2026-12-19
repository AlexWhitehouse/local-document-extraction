import type { RollingPostgresMigration } from "./postgresMigrationCompatibility";

// The application login cannot insert arbitrary keys into the installation queue.
// Verify both the Workspace-relative path and its terminal owner under the row lock.
export const documentOperationsMigration: RollingPostgresMigration = {
  version: 52,
  kind: "expand",
  statements: [],
  addOperation: {
    signature: "queue_finished_source(text, text)",
    returns: "boolean",
    sql: `
      WITH eligible AS (
        SELECT s.key FROM source_files s CROSS JOIN source_storage_installation installation
        WHERE s.workspace_id = current_setting('app.workspace_id') AND s.job_id = $1
          AND s.deleted_at IS NOT NULL AND (s.retained = 0 OR s.retained_key IS NOT NULL)
          AND starts_with(s.key, 'workspaces/' || s.workspace_id || '/working/jobs/' || s.job_id || '/')
          AND s.key ~ '^workspaces/[a-zA-Z0-9_-]+/working/jobs/[a-zA-Z0-9_-]+/[a-zA-Z0-9_-]+/source[.][a-z]+$'
          AND s.key NOT LIKE '%/source.retained'
          -- sourceObjectDestination records the validated prefix before the addressing style.
          AND $2 = split_part(installation.destination, '|', -2) || installation.namespace || '/' || s.key
          AND (EXISTS (SELECT 1 FROM jobs j WHERE (j.workspace_id, j.id) = (s.workspace_id, s.job_id) AND j.status = 'completed')
            OR EXISTS (SELECT 1 FROM document_packets p WHERE (p.workspace_id, p.id) = (s.workspace_id, s.job_id)
              AND p.status IN ('processing_children', 'completed', 'failed')))
      ), queued AS (
        INSERT INTO installation_object_deletions (object_key)
        SELECT $2 FROM eligible ON CONFLICT DO NOTHING
      )
      SELECT EXISTS (SELECT 1 FROM eligible)`,
  },
  invokerOperations: [{
    signature: "lock_document_workspace(text)",
    returns: "void",
    sql: `
      DECLARE live boolean;
      BEGIN
        PERFORM set_config('app.workspace_id', $1, true);
        PERFORM id FROM workspaces WHERE id = $1 FOR KEY SHARE;
        live := FOUND;
        -- Separate statement for a fresh snapshot after waiting for revocation.
        IF EXISTS (SELECT 1 FROM workspace_deletion_intents WHERE workspace_id = $1) THEN
          RAISE SQLSTATE 'DX001';
        END IF;
        IF NOT live THEN RAISE SQLSTATE 'DX002'; END IF;
      END`,
  }, {
    signature: "lock_document_attempt(text, text, uuid, boolean)",
    returns: "text",
    sql: `
      DECLARE parent text; expires timestamptz; deleting boolean;
      BEGIN
        PERFORM lock_document_workspace($1);
        IF $4 THEN
          SELECT deletion_requested, lease_expires_at INTO deleting, expires FROM document_packets
            WHERE id = $2 AND claim_token = $3 FOR NO KEY UPDATE;
        ELSE
          SELECT p.id INTO parent FROM document_packet_children c
            JOIN document_packets p ON (p.workspace_id, p.id) = (c.workspace_id, c.packet_id)
            WHERE c.job_id = $2 FOR NO KEY UPDATE OF p;
          SELECT deletion_requested, lease_expires_at INTO deleting, expires FROM jobs
            WHERE id = $2 AND claim_token = $3 FOR NO KEY UPDATE;
        END IF;
        IF NOT FOUND OR deleting OR expires IS NULL OR expires <= clock_timestamp() THEN
          RAISE SQLSTATE 'DX003';
        END IF;
        RETURN parent;
      END`,
  }, {
    signature: "start_document_call(text, text, uuid, text, text, text, integer, text)",
    returns: "void",
    sql: `
      DECLARE parent text;
      BEGIN
        parent := lock_document_attempt($1, $2, $3, $5 = 'split');
        INSERT INTO model_call_costs (id, owner_id, packet_id, stage, model, configuration_revision, started_at)
          VALUES ($4, $2, CASE WHEN $5 = 'split' THEN $2 ELSE parent END, $5, $6, $7, $8);
      END`,
  }, {
    signature: "settle_document_call(text, jsonb, text)",
    returns: "void",
    sql: `
      BEGIN
        UPDATE model_call_costs SET amount = u.cost, currency = u.currency, cost_source = u.cost_source,
          request_id = u.request_id, input_tokens = u.input_tokens, output_tokens = u.output_tokens,
          cached_input_tokens = u.cached_input_tokens, finished_at = $3
        FROM jsonb_to_record($2) AS u(id text, cost double precision, currency text, cost_source text,
          request_id text, input_tokens integer, output_tokens integer, cached_input_tokens integer)
        WHERE model_call_costs.id = u.id AND owner_id = $1 AND finished_at IS NULL;
      END`,
  }, {
    signature: "finish_document_call(text, text, jsonb, text)",
    returns: "void",
    sql: `
      BEGIN
        -- A paid receipt may settle after lease loss, but never after Workspace revocation.
        PERFORM lock_document_workspace($1);
        PERFORM settle_document_call($2, $3, $4);
      END`,
  }, {
    signature: "document_admission_context(text)",
    returns: "jsonb",
    sql: `
      BEGIN
        PERFORM set_config('app.workspace_id', $1, true);
        RETURN jsonb_build_object(
          'configuration', (SELECT to_jsonb(m) FROM workspace_model_configuration m WHERE singleton = 1),
          'bootstrap', EXISTS (SELECT 1 FROM workspace_product_bootstraps),
          'destination', EXISTS (SELECT 1 FROM source_storage_destinations WHERE retired_at IS NULL),
          'settings', (SELECT jsonb_build_object('enable_smart_splitting', enable_smart_splitting = 1,
            'exclude_blank_pages', exclude_blank_pages = 1) FROM workspace_document_processing_settings WHERE singleton = 1));
      END`,
  }, {
    signature: "claim_document_extraction(text, text, uuid, integer, text, integer, text, text, text, text, integer)",
    returns: "jsonb",
    sql: `
      DECLARE config workspace_model_configuration; claimed jobs; source source_files; fields jsonb;
      BEGIN
        PERFORM lock_document_attempt($1, $2, $3, false);
        SELECT * INTO config FROM workspace_model_configuration WHERE singleton = 1;
        IF config.revision IS DISTINCT FROM $6 OR config.credential_ciphertext IS DISTINCT FROM $7 THEN
          RETURN jsonb_build_object('stale', true);
        END IF;
        SELECT * INTO source FROM source_files WHERE job_id = $2;
        IF NOT FOUND THEN RETURN NULL; END IF;
        UPDATE jobs SET status = 'processing', updated_at = $5, error_code = NULL, error_message = NULL,
          next_retry_at = NULL, current_attempt = $4, model_name = $8, model_gateway_route = $9,
          model_configuration_revision = CASE WHEN $8 IS NOT NULL THEN $6 END
        WHERE id = $2 AND template_id IS NOT NULL AND template_version IS NOT NULL
          AND ((status = 'queued' AND current_attempt < $4) OR (status = 'processing' AND current_attempt = $4))
          AND (next_retry_at IS NULL OR next_retry_at <= to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        RETURNING * INTO claimed;
        IF NOT FOUND THEN RETURN NULL; END IF;
        IF (claimed.template_id, claimed.template_version) IS DISTINCT FROM ($10, $11) THEN
          SELECT COALESCE(jsonb_agg(jsonb_build_object('id', field_id, 'name', name,
            'description', description, 'data_type', data_type) ORDER BY position), '[]'::jsonb)
            INTO fields FROM template_fields WHERE template_id = claimed.template_id AND version = claimed.template_version;
        END IF;
        RETURN jsonb_build_object('job_id', claimed.id, 'template_id', claimed.template_id,
          'template_version', claimed.template_version, 'fields', fields, 'source_file_key', source.key,
          'source_mime_type', source.mime_type, 'source_name', source.name, 'source_file_page_count', source.page_count,
          'source_retained', source.retained = 1, 'source_retained_remotely', source.retained_key IS NOT NULL,
          'retained_object_key', source.retained_key);
      END`,
  }, {
    signature: "settle_document_parent(text, text)",
    returns: "void",
    sql: `
      BEGIN
        -- Same terminal states as finishedPacketStatus. The parent is already locked.
        UPDATE document_packets SET status = CASE WHEN EXISTS (
          SELECT 1 FROM document_packet_children c JOIN jobs j ON (j.workspace_id, j.id) = (c.workspace_id, c.job_id)
          WHERE c.packet_id = $1 AND c.state <> 'deleted' AND j.status = 'failed'
        ) THEN 'failed' ELSE 'completed' END, updated_at = $2
        WHERE id = $1 AND status = 'processing_children' AND NOT EXISTS (
          SELECT 1 FROM document_packet_children c JOIN jobs j ON (j.workspace_id, j.id) = (c.workspace_id, c.job_id)
          WHERE c.packet_id = $1 AND c.state <> 'deleted' AND j.status NOT IN ('failed', 'completed')
        );
      END`,
  }, {
    signature: "finish_document_source(text, text, text, text)",
    returns: "boolean",
    sql: `
      BEGIN
        UPDATE source_files SET deleted_at = COALESCE(deleted_at, $3)
          WHERE job_id = $1 AND key = $2 AND (retained = 0 OR retained_key IS NOT NULL);
        IF NOT FOUND THEN RETURN false; END IF;
        IF $4 IS NOT NULL AND NOT queue_finished_source($1, $4) THEN
          RAISE EXCEPTION 'Working Source did not match the completed Document';
        END IF;
        DELETE FROM source_file_deletion_intents WHERE job_id = $1 AND source_file_key = $2 AND retained_key IS NULL;
        RETURN true;
      END`,
  }, {
    signature: "finish_document_extraction(text, text, uuid, integer, text, text, text, jsonb, jsonb, text, text)",
    returns: "boolean",
    sql: `
      DECLARE parent text; completed jobs;
      BEGIN
        parent := lock_document_attempt($1, $2, $3, false);
        PERFORM settle_document_call($2, $8, $5);
        UPDATE jobs SET status = 'completed', completed_at = $5, updated_at = $5, completed_attempt = $4,
          model_name = $6, model_gateway_route = $7, claimed_by = NULL, claim_token = NULL, lease_expires_at = NULL
          WHERE id = $2 AND status = 'processing' AND current_attempt = $4 RETURNING * INTO completed;
        IF NOT FOUND THEN RETURN false; END IF;
        INSERT INTO job_results (job_id, field_id, status, answer_json, normalized_value, confidence, evidence_text, created_at, updated_at)
          SELECT $2, field_id, status, answer_json, normalized_value, confidence, evidence_text, $5, $5
          FROM jsonb_to_recordset($9) AS results(field_id text, status text, answer_json text, normalized_value text,
            confidence double precision, evidence_text text)
          ON CONFLICT (workspace_id, job_id, field_id) DO UPDATE SET status = excluded.status,
            answer_json = excluded.answer_json, normalized_value = excluded.normalized_value, confidence = excluded.confidence,
            evidence_text = excluded.evidence_text, updated_at = excluded.updated_at;
        DELETE FROM job_field_values WHERE job_id = $2;
        INSERT INTO job_field_values (job_id, template_id, template_version, field_id, field_name, data_type, value_state,
            text_value, text_norm, num_value, date_value, bool_value)
          SELECT $2, f.template_id, f.version, f.field_id, f.name, f.data_type, i.value_state,
            CASE WHEN i.value_state = 'value' AND i.text_norm IS NOT NULL THEN i.normalized_value END,
            i.text_norm, i.num_value, i.date_value, i.bool_value
          FROM jsonb_to_recordset($9) AS i(field_id text, value_state text, normalized_value text, text_norm text,
            num_value double precision, date_value text, bool_value integer)
          JOIN template_fields f ON (f.template_id, f.version, f.field_id) =
            (completed.template_id, completed.template_version, i.field_id)
          WHERE i.value_state IS NOT NULL;
        IF parent IS NOT NULL THEN PERFORM settle_document_parent(parent, $5); END IF;
        IF $10 IS NOT NULL THEN PERFORM finish_document_source($2, $10, $5, $11); END IF;
        DELETE FROM workspace_processing_slots WHERE claim_token = $3;
        RETURN true;
      END`,
  }],
};
