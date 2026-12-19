import { postgresUtcTimestamp } from "./postgresConnection";
import type { RollingPostgresMigration } from "./postgresMigrationCompatibility";

const now = postgresUtcTimestamp("statement_timestamp()");

export const packetOperationsMigration: RollingPostgresMigration = {
  version: 54,
  kind: "expand",
  statements: [],
  invokerOperations: [{
    signature: "claim_document_split(text, text, uuid, integer, text, text, text)",
    returns: "jsonb",
    sql: `
      DECLARE packet document_packets; source source_files;
      BEGIN
        PERFORM lock_document_attempt($1, $2, $3, true);
        IF NOT EXISTS (SELECT 1 FROM workspace_model_configuration WHERE revision = $4 AND credential_ciphertext = $5)
          THEN RETURN NULL; END IF;
        SELECT * INTO source FROM source_files WHERE job_id = $2 AND deleted_at IS NULL AND retained = 0;
        IF NOT FOUND THEN RETURN NULL; END IF;
        UPDATE document_packets SET status = 'processing',
          assessment_rounds = assessment_rounds + CASE WHEN round_pending THEN 0 ELSE 1 END, round_pending = true,
          configuration_snapshot = $6, updated_at = $7, next_retry_at = NULL
          WHERE id = $2 AND status IN ('queued', 'processing') AND (assessment_rounds < 3 OR round_pending)
            AND plan_accepted = 0 AND (next_retry_at IS NULL OR next_retry_at <= ${now})
          RETURNING * INTO packet;
        IF NOT FOUND THEN RETURN NULL; END IF;
        RETURN to_jsonb(packet);
      END`,
  }, {
    signature: "accept_document_split(text, text, uuid, integer, integer, text, text, text, text, text, jsonb, jsonb)",
    returns: "boolean",
    sql: `
      BEGIN
        PERFORM lock_document_attempt($1, $2, $3, true);
        PERFORM settle_document_call($2, $11, $6);
        UPDATE document_packets SET reason = $7, evidence = $8, round_pending = false, groups_json = $9,
          exclusions_json = $10, updated_at = $6, status = 'materializing', plan_accepted = 1, plan_revision = plan_revision + 1
          WHERE id = $2 AND status = 'processing' AND assessment_rounds = $4 AND plan_revision = $5 AND plan_accepted = 0;
        IF NOT FOUND THEN RETURN false; END IF;
        INSERT INTO document_packet_children (packet_id, job_id, position, pages)
          SELECT $2, id, position, pages FROM jsonb_to_recordset($12) AS children(id text, position integer, pages text);
        RETURN true;
      END`,
  }, {
    signature: "reserve_packet_upload(text, text, uuid, text, text, text, integer)",
    returns: "uuid",
    sql: `
      DECLARE publication uuid;
      BEGIN
        PERFORM lock_document_attempt($1, $2, $3, true);
        UPDATE document_packet_children SET source_file_key = $5
          WHERE packet_id = $2 AND job_id = $4 AND state = 'reserved' AND source_file_key IS NULL
            AND EXISTS (SELECT 1 FROM document_packets WHERE id = $2 AND status = 'materializing');
        IF NOT FOUND THEN RETURN NULL; END IF;
        INSERT INTO source_object_manifest (object_key, destination_id, workspace_id, owner_kind, owner_id,
          phase, created_at, updated_at, attempts, byte_size)
          VALUES ($6, 'installation', $1, 'job', $4, 'preparing', ${now}, ${now}, 0, $7);
        INSERT INTO source_object_publications (object_key) VALUES ($6) RETURNING id INTO publication;
        RETURN publication;
      END`,
  }, {
    signature: "accept_packet_upload(text, text, uuid, text, text, text, uuid, integer, text, text)",
    returns: "jsonb",
    sql: `
      DECLARE packet document_packets; child document_packet_children; finished boolean;
      BEGIN
        PERFORM lock_document_attempt($1, $2, $3, true);
        SELECT * INTO packet FROM document_packets WHERE id = $2 AND status = 'materializing';
        IF NOT FOUND THEN RETURN NULL; END IF;
        SELECT * INTO child FROM document_packet_children WHERE packet_id = $2 AND job_id = $4
          AND state = 'reserved' AND source_file_key = $5 AND retained_object_key IS NULL;
        IF NOT FOUND OR jsonb_array_length(child.pages::jsonb) <> $8 THEN RETURN NULL; END IF;
        DELETE FROM source_object_publications WHERE id = $7 AND object_key = $6 AND right($6, length($5) + 1) = '/' || $5;
        IF NOT FOUND THEN RAISE SQLSTATE 'DX006'; END IF;
        DELETE FROM source_object_manifest WHERE object_key = $6 AND destination_id = 'installation'
          AND owner_kind = 'job' AND owner_id = $4 AND phase = 'preparing';
        IF NOT FOUND THEN RAISE SQLSTATE 'DX006'; END IF;
        INSERT INTO source_files (key, job_id, mime_type, name, page_count, created_at)
          VALUES ($5, $4, 'application/pdf', packet.source_name, $8, $9);
        INSERT INTO jobs (id, template_id, template_version, status, source_file_key, source_mime_type, source_name, created_at, updated_at)
          VALUES ($4, packet.template_id, packet.template_version, 'queued', $5, 'application/pdf', packet.source_name, $9, $9);
        INSERT INTO document_routing (job_id, template_tags, selection_mode, routing_status, parent_packet_id, source_pages)
          VALUES ($4, packet.template_tags, CASE WHEN packet.template_id IS NULL THEN 'automatic' ELSE 'explicit' END,
            CASE WHEN packet.template_id IS NULL THEN 'pending' ELSE 'resolved' END, $2, child.pages);
        UPDATE document_packet_children SET state = 'materialized' WHERE job_id = $4;
        finished := NOT EXISTS (SELECT 1 FROM document_packet_children WHERE packet_id = $2 AND state = 'reserved');
        IF finished THEN
          UPDATE document_packets SET status = 'processing_children', updated_at = $9, claimed_by = NULL,
            claim_token = NULL, lease_expires_at = NULL WHERE id = $2;
          PERFORM settle_document_parent($2, $9);
          PERFORM finish_document_source($2, packet.source_file_key, $9, $10);
          DELETE FROM workspace_processing_slots WHERE claim_token = $3;
        END IF;
        RETURN jsonb_build_object('finished', finished, 'job_id', $4, 'status', 'queued', 'source_name', packet.source_name,
          'template_id', packet.template_id, 'template_version', packet.template_version);
      END`,
  }],
};
