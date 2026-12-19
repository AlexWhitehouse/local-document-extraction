import type { RollingPostgresMigration } from "./postgresMigrationCompatibility";

export const submissionMigration: RollingPostgresMigration = {
  version: 53,
  kind: "expand",
  statements: [],
  invokerOperations: [{
    signature: "lock_api_submission(text, text)",
    returns: "void",
    sql: `
      BEGIN
        PERFORM lock_document_workspace($1);
        IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id = $1 AND api_key_hash = $2) THEN
          RAISE SQLSTATE 'DX004';
        END IF;
      END`,
  }, {
    signature: "reserve_document_upload(text, text, text, text, text, text)",
    returns: "jsonb",
    sql: `
      DECLARE version_id integer; publication uuid;
      BEGIN
        PERFORM lock_api_submission($1, $2);
        IF $6 IS NOT NULL THEN
          SELECT p.current_version INTO version_id FROM templates p
            WHERE p.id = $6 AND p.status = 'active' AND p.deleted_at IS NULL AND EXISTS (
              SELECT 1 FROM template_fields f WHERE (f.workspace_id, f.template_id, f.version) =
                (p.workspace_id, p.id, p.current_version)
            );
          IF NOT FOUND THEN RAISE SQLSTATE 'DX005'; END IF;
        END IF;
        INSERT INTO source_file_deletion_intents (job_id, source_file_key, not_before, publication_expires_at)
          VALUES ($3, $4, 'infinity', clock_timestamp() + interval '15 minutes');
        INSERT INTO source_object_publications (object_key) VALUES ($5) RETURNING id INTO publication;
        RETURN jsonb_build_object('id', publication, 'objectKey', $5, 'version', version_id);
      END`,
  }, {
    signature: "accept_document_upload(text, text, uuid, text, text, text, text, text, integer, text, text, integer, text, text, text, text)",
    returns: "jsonb",
    sql: `
      DECLARE packet document_packets; expires timestamptz;
      BEGIN
        PERFORM lock_api_submission($1, $2);
        DELETE FROM source_object_publications WHERE id = $3 AND object_key = $4
          AND right(object_key, length($6) + 1) = '/' || $6;
        IF NOT FOUND THEN RAISE SQLSTATE 'DX006'; END IF;
        DELETE FROM source_file_deletion_intents WHERE job_id = $5 AND source_file_key = $6
          RETURNING publication_expires_at INTO expires;
        IF NOT FOUND OR expires IS NULL OR expires <= clock_timestamp() THEN RAISE SQLSTATE 'DX006'; END IF;
        INSERT INTO source_files (key, job_id, mime_type, name, page_count, created_at) VALUES ($6, $5, $7, $8, $9, $10);
        IF $15 IS NOT NULL THEN
          INSERT INTO document_packets (id, status, source_file_key, source_mime_type, source_name, source_file_page_count,
            template_id, template_version, template_tags, selected_pages, processing_policy, created_at, updated_at)
            VALUES ($5, 'queued', $6, $7, $8, $9, $11, $12, $13, $15, $16, $10, $10) RETURNING * INTO packet;
          RETURN to_jsonb(packet);
        END IF;
        INSERT INTO jobs (id, template_id, template_version, status, source_file_key, source_mime_type, source_name, created_at, updated_at)
          VALUES ($5, $11, $12, 'queued', $6, $7, $8, $10, $10);
        IF $11 IS NULL OR $13 IS NOT NULL OR $14 IS NOT NULL THEN
          INSERT INTO document_routing (job_id, template_tags, selection_mode, routing_status, source_pages)
            VALUES ($5, COALESCE($13, '[]'), CASE WHEN $11 IS NULL THEN 'automatic' ELSE 'explicit' END,
              CASE WHEN $11 IS NULL THEN 'pending' ELSE 'resolved' END, $14);
        END IF;
        RETURN jsonb_build_object('job_id', $5, 'status', 'queued', 'source_name', $8,
          'template_id', $11, 'template_version', $12);
      END`,
  }],
};
