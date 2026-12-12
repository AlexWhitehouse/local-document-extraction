import type { JobStatus } from "../../shared/documentStatuses";
import type { DocumentRouting, RoutingCandidate } from "./documentProcessingJobs";
import { decodeColumn, isInteger, isModelSnapshot, isPageList, isStringList, type DocumentProcessingStore } from "./localDocumentProcessingStore";
import { isJsonArray, isJsonObject, isString, type JsonValue } from "../../shared/json";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { getPostgresSubmissionTemplate, lockWorkspaceTemplateWrites, TEMPLATE_TAG_NAMES } from "./workspaceTemplates";

type RoutingRow = Omit<
  DocumentRouting,
  "template_tags" | "source_pages" | "candidates" | "evidence" | "configuration_snapshot"
> & {
  template_tags: string;
  source_pages: string | null;
  candidates: string;
  evidence: string;
  configuration_snapshot: string | null;
};

function isRoutingCandidates(value: JsonValue): value is RoutingCandidate[] {
  return (
    isJsonArray(value) &&
    value.every(
      (candidate) =>
        isJsonObject(candidate) &&
        isString(candidate.id) &&
        isString(candidate.name) &&
        (candidate.description === null || isString(candidate.description)) &&
        isInteger(candidate.template_version) &&
        isStringList(candidate.tags),
    )
  );
}

function decodeRouting(row: RoutingRow): DocumentRouting {
  return {
    ...row,
    template_tags: decodeColumn(row.template_tags, "document_routing.template_tags", isStringList),
    source_pages:
      row.source_pages === null ? null : decodeColumn(row.source_pages, "document_routing.source_pages", isPageList),
    candidates: decodeColumn(row.candidates, "document_routing.candidates", isRoutingCandidates),
    evidence: decodeColumn(row.evidence, "document_routing.evidence", isStringList),
    configuration_snapshot:
      row.configuration_snapshot === null
        ? null
        : decodeColumn(row.configuration_snapshot, "document_routing.configuration_snapshot", isModelSnapshot),
  };
}

const ROUTING_COLUMNS = `job_id, template_tags, selection_mode, routing_status, selection_reason, routing_rounds,
  parent_packet_id, source_pages, candidates, evidence, configuration_snapshot`;

async function readRouting(db: PostgresDatabase, jobId: string) {
  const row = await db.get<RoutingRow>(`SELECT ${ROUTING_COLUMNS} FROM document_routing WHERE job_id = $1`, jobId);

  return row && decodeRouting(row);
}

export async function readPostgresRoutings(db: PostgresDatabase, jobIds: readonly string[]) {
  const rows = await db.all<RoutingRow>(
    `SELECT ${ROUTING_COLUMNS} FROM document_routing WHERE job_id = ANY($1)`,
    jobIds,
  );

  return new Map(rows.map((row) => [row.job_id, decodeRouting(row)]));
}

function readCandidates(db: PostgresDatabase, tags: string[]) {
  if (!tags.length) return Promise.resolve([]);

  return db.all<RoutingCandidate>(
    `SELECT p.id, p.name, p.description, p.current_version AS template_version, ${TEMPLATE_TAG_NAMES} AS tags FROM templates p
     WHERE p.status = 'active' AND p.deleted_at IS NULL
       AND EXISTS (
         SELECT 1 FROM template_tag_assignments a
         JOIN template_tags t ON (t.workspace_id, t.id) = (a.workspace_id, a.tag_id)
         WHERE (a.workspace_id, a.template_id) = (p.workspace_id, p.id) AND t.name = ANY($1)
       )
       AND EXISTS (
         SELECT 1 FROM template_fields f WHERE (f.workspace_id, f.template_id, f.version) = (p.workspace_id, p.id, p.current_version)
       )
     ORDER BY p.id COLLATE "C" LIMIT 101`,
    tags,
  );
}

function lockRoutingJob(db: PostgresDatabase, id: string) {
  return db.get<{ status: JobStatus }>("SELECT status FROM jobs WHERE id = $1 AND template_id IS NULL FOR UPDATE", id);
}

export function createPostgresDocumentRoutingStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function transaction<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.transaction((client) => work(postgresDatabase(client)));
  }

  const read = <T>(work: (db: PostgresDatabase) => Promise<T>) =>
    workspace.read((client) => work(postgresDatabase(client)));

  return {
    getDocumentRoutings: (jobIds: readonly string[]) => read((db) => readPostgresRoutings(db, jobIds)),
    getDocumentRouting: (jobId: string) => read((db) => readRouting(db, jobId)),
    getRoutingCandidates: (tags: string[]) => read((db) => readCandidates(db, tags)),
    claimRoutingRound: (input: Parameters<DocumentProcessingStore["claimRoutingRound"]>[0]) =>
      transaction(async (db) => {
        const job = await lockRoutingJob(db, input.jobId);

        if (job?.status !== "queued") return null;
        const routing = await readRouting(db, input.jobId);

        if (!routing) return null;
        const candidates = await readCandidates(db, routing.template_tags);

        const row = await db.get<RoutingRow>(
          `UPDATE document_routing
           SET routing_rounds = routing_rounds + CASE WHEN $4 AND round_pending THEN 0 ELSE 1 END,
             round_pending = true, routing_status = 'assessing', candidates = $2, configuration_snapshot = $3
           WHERE job_id = $1 AND (routing_rounds < 3 OR ($4 AND round_pending)) RETURNING ${ROUTING_COLUMNS}`,
          input.jobId, JSON.stringify(candidates), JSON.stringify(input.configurationSnapshot), input.resume ?? false,
        );

        await db.run("UPDATE jobs SET updated_at = $2 WHERE id = $1", input.jobId, input.updatedAt);

        return row && decodeRouting(row);
      }),
    holdDocumentRouting: (input: Parameters<DocumentProcessingStore["holdDocumentRouting"]>[0]) =>
      transaction(async (db) => {
        const changed = await db.run(
          "UPDATE jobs SET status = 'awaiting_template', updated_at = $2 WHERE id = $1 AND template_id IS NULL AND status = 'queued'",
          input.jobId, input.updatedAt,
        );

        if (!changed) return false;
        await db.run(
          "UPDATE document_routing SET routing_status = 'awaiting_template', selection_reason = $2, evidence = $3 WHERE job_id = $1",
          input.jobId, input.reason.slice(0, 2000), JSON.stringify(input.evidence ?? []),
        );

        return true;
      }),
    recordRoutingAssessment: (input: Parameters<DocumentProcessingStore["recordRoutingAssessment"]>[0]) =>
      transaction(async (db) => await db.run(
        `UPDATE document_routing SET selection_reason = $3, evidence = $4, round_pending = false
         WHERE job_id = $1 AND routing_rounds = $2 AND routing_status = 'assessing'`,
        input.jobId, input.round, input.reason.slice(0, 2000), JSON.stringify(input.evidence),
      ) > 0),
    bindDocumentTemplate: (input: Parameters<DocumentProcessingStore["bindDocumentTemplate"]>[0]) =>
      workspace.transaction(async (client) => {
        const db = postgresDatabase(client);
        await lockWorkspaceTemplateWrites(db);
        const job = await lockRoutingJob(db, input.jobId);

        if (job?.status !== (input.manual ? "awaiting_template" : "queued")) return false;
        const routing = await readRouting(db, input.jobId);
        const template = await getPostgresSubmissionTemplate(db, input.templateId);

        if (!routing || !template) return false;

        if (!input.manual) {
          if (routing.routing_rounds !== input.expectedRound) return false;
          const before = routing.candidates.find((candidate) => candidate.id === input.templateId);
          const current = (await readCandidates(db, routing.template_tags)).find((candidate) => candidate.id === input.templateId);

          if (!before || !current || JSON.stringify(before) !== JSON.stringify(current)) return false;
        }

        await db.run(
          `UPDATE jobs SET template_id = $2, template_version = $3, status = 'queued', updated_at = $4,
             error_code = NULL, error_message = NULL WHERE id = $1`,
          input.jobId, template.template_id, template.template_version, input.updatedAt,
        );
        await db.run(
          "UPDATE document_routing SET routing_status = 'resolved', selection_mode = $2 WHERE job_id = $1",
          input.jobId, input.manual ? "manual" : "automatic",
        );

        return true;
      }, { retry: true }),
  };
}
