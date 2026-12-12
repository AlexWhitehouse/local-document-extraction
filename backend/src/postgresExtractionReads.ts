import { JOB_STATUSES, type JobStatus } from "../../shared/documentStatuses";
import type { DocumentListQuery } from "./localDocumentListing";
import type { PositionedField } from "./workspaceTemplates";
import { readPostgresDocumentCosts } from "./localModelCosts";
import type { LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";
import { RETAINED_SOURCE_AVAILABLE_SQL } from "./localSourceFileRecord";
import type { LocalWorkspaceExtractionJob, LocalWorkspaceExtractionJobExport, LocalWorkspaceExtractionResult } from "./localWorkspaceProductStore";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { parseJson, type JsonValue } from "../../shared/json";
import { readPostgresRoutings } from "./postgresDocumentRouting";

function parseStoredAnswer(answerJson: string | null): JsonValue {
  if (answerJson === null) return null;

  try {
    return parseJson(answerJson);
  } catch {
    return null;
  }
}

export async function readPostgresJobSummaries(db: PostgresDatabase, ids: readonly string[]) {
  const summaries = new Map<string, LocalWorkspaceExtractionJobSummary>();

  if (!ids.length) return summaries;

  const rows = await db.all<LocalWorkspaceExtractionJobSummary>(
    `SELECT j.id AS job_id, j.status, j.source_name, j.source_mime_type, s.page_count AS source_file_page_count,
       (${RETAINED_SOURCE_AVAILABLE_SQL}) AS source_retained, j.template_id, j.template_version, j.model_name,
       j.model_configuration_revision, j.error_code, j.error_message, j.created_at, j.updated_at, j.completed_at,
       j.current_attempt, j.completed_attempt, j.last_failed_attempt FROM jobs j
     JOIN source_files s ON (s.workspace_id, s.job_id) = (j.workspace_id, j.id) WHERE j.id = ANY($1) AND NOT j.deletion_requested`,
    ids,
  );

  if (!rows.length) return summaries;
  const jobIds = rows.map((row) => row.job_id);
  const routings = await readPostgresRoutings(db, jobIds);
  const costs = await readPostgresDocumentCosts(db, jobIds);

  for (const row of rows) {
    const cost = costs.get(row.job_id);

    if (cost) row.costs = cost;
    const routing = routings.get(row.job_id);

    if (routing) {
      row.template_tags = routing.template_tags;
      row.selection_mode = routing.selection_mode;
      row.routing_status = routing.routing_status;
      row.selection_reason = routing.selection_reason;
      row.routing_rounds = routing.routing_rounds;
      row.parent_packet_id = routing.parent_packet_id;
      row.source_pages = routing.source_pages;
    }

    summaries.set(row.job_id, row);
  }

  return summaries;
}

async function readJobResultBatch(db: PostgresDatabase, jobIds: readonly string[]) {
  const results = new Map<string, LocalWorkspaceExtractionResult[]>();

  if (!jobIds.length) return results;

  const rows = await db.all<Omit<LocalWorkspaceExtractionResult, "answer"> & { job_id: string; answer_json: string | null }>(
    `SELECT r.job_id, r.field_id, f.name, f.data_type, r.status, r.answer_json, r.confidence, r.evidence_text AS evidence
     FROM job_results r JOIN jobs j ON (j.workspace_id, j.id) = (r.workspace_id, r.job_id)
     JOIN template_fields f ON (f.workspace_id, f.template_id, f.version, f.field_id) = (j.workspace_id, j.template_id, j.template_version, r.field_id)
     WHERE r.job_id = ANY($1) AND NOT j.deletion_requested ORDER BY r.job_id, f.position`,
    jobIds,
  );

  for (const { job_id, answer_json, ...row } of rows) {
    let fields = results.get(job_id);

    if (!fields) {
      fields = [];
      results.set(job_id, fields);
    }

    fields.push({ ...row, answer: parseStoredAnswer(answer_json) });
  }

  return results;
}

async function readJobResults(db: PostgresDatabase, jobId: string) {
  return (await readJobResultBatch(db, [jobId])).get(jobId) ?? [];
}

export function createPostgresExtractionReadStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function read<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.read((client) => work(postgresDatabase(client)));
  }

  async function readSummary(db: PostgresDatabase, jobId: string) {
    return (await readPostgresJobSummaries(db, [jobId])).get(jobId) ?? null;
  }

  async function readJob(db: PostgresDatabase, summary: LocalWorkspaceExtractionJobSummary): Promise<LocalWorkspaceExtractionJob> {
    return { ...summary, results: summary.status === "completed" ? await readJobResults(db, summary.job_id) : [] };
  }

  type ExportTemplate = Pick<LocalWorkspaceExtractionJobExport, "template_id" | "template_version" | "template_name" | "fields">;

  async function readExportTemplate(db: PostgresDatabase, templateId: string, version: number): Promise<ExportTemplate> {
    const row = await db.get<{ name: string }>("SELECT name FROM templates WHERE id = $1", templateId);

    const fields = await db.all<PositionedField>(
      `SELECT field_id AS id, name, description, data_type, position FROM template_fields
       WHERE template_id = $1 AND version = $2 ORDER BY position`,
      templateId, version,
    );

    return { template_id: templateId, template_version: version, template_name: row?.name || templateId, fields };
  }

  return {
    getExtractionJobSummary: (jobId: string) => read((db) => readSummary(db, jobId)),
    getExtractionJobSummaries: (ids: readonly string[]) => read((db) => readPostgresJobSummaries(db, ids)),
    getExtractionJobResults: (jobId: string) => read((db) => readJobResults(db, jobId)),
    getExtractionJob: (jobId: string) => read(async (db): Promise<LocalWorkspaceExtractionJob | null> => {
      const summary = await readSummary(db, jobId);

      return summary ? readJob(db, summary) : null;
    }),
    getExtractionJobCounts: () => read(readPostgresExtractionJobCounts),
    listExtractionJobModels: () => read(async (db) => {
      const rows = await db.all<{ model_name: string }>(
        `SELECT model_name FROM jobs WHERE model_name IS NOT NULL AND trim(model_name) != ''
         GROUP BY model_name ORDER BY max(created_at) DESC, lower(model_name), model_name`,
      );

      return rows.map((row) => row.model_name);
    }),
    listExtractionJobs: (input: {
      cursor?: { createdAt: string; jobId: string } | null;
      dateFrom?: string;
      dateTo?: string;
      limit?: number;
      model?: string;
      search?: string;
      status?: "completed";
    } = {}) =>
      read(async (db) => {
        const metadata = documentMetadataParameters(input);
        const limit = input.limit !== undefined && Number.isSafeInteger(input.limit) && input.limit > 0 ? input.limit : null;

        const rows = await db.all<{ id: string }>(
          `SELECT j.id FROM jobs j WHERE ${documentMetadataSql("j")}
           AND ($5::text IS NULL OR j.status = $5)
           AND ($6::text IS NULL OR (j.created_at, j.id) < ($6, $7))
           ORDER BY j.created_at DESC, j.id DESC LIMIT $8`,
          ...metadata, input.status ?? null, input.cursor?.createdAt ?? null, input.cursor?.jobId ?? null, limit,
        );

        return inListedOrder(rows, await readPostgresJobSummaries(db, rows.map((row) => row.id)));
      }),
    listDocumentEntries: (input: DocumentListQuery) => read((db) => listPostgresDocumentEntries(db, input)),
    getExtractionJobExports: (ids: string[]) => workspace.readSnapshot(async (client) => {
      if (!ids.length) return [];
      const db = postgresDatabase(client);

      const size = await db.get<{ bytes: string }>(
        `SELECT COALESCE(SUM(${resultByteSize}), 0) AS bytes FROM job_results
         JOIN jobs ON (jobs.workspace_id, jobs.id) = (job_results.workspace_id, job_results.job_id)
         WHERE jobs.status = 'completed' AND NOT jobs.deletion_requested AND job_results.job_id = ANY($1)`,
        ids,
      );

      if (Number(size?.bytes ?? 0) > 32 * 1024 * 1024)
        throw new RangeError("Selected results exceed the 32 MiB export limit; select fewer Documents");

      const summaries = await readPostgresJobSummaries(db, ids);

      const completedIds = [...summaries.values()].flatMap((job) =>
        job.status === "completed" && job.template_id && job.template_version ? [job.job_id] : []);

      const results = await readJobResultBatch(db, completedIds);
      const templates = new Map<string, ExportTemplate>();
      const exports: LocalWorkspaceExtractionJobExport[] = [];

      for (const id of ids) {
        const job = summaries.get(id);

        if (!job?.template_id || !job.template_version || (job.status !== "completed" && job.status !== "failed")) continue;
        const key = JSON.stringify([job.template_id, job.template_version]);
        let template = templates.get(key);

        if (!template) {
          template = await readExportTemplate(db, job.template_id, job.template_version);
          templates.set(key, template);
        }

        exports.push({ ...job, results: results.get(job.job_id) ?? [], ...template });
      }

      return exports;
    }),
    getTemplateAssistantEvidence: (jobId: string, maximumBytes: number) => read(async (db) => {
      const summary = await readSummary(db, jobId);

      if (summary?.status !== "completed" || !summary.template_id || !summary.template_version) return null;

      const size = await db.get<{ bytes: string }>(
        `SELECT (SELECT COALESCE(SUM(${resultByteSize}), 0) FROM job_results WHERE job_id = $1)
           + (SELECT COALESCE(SUM(octet_length(name) + octet_length(description)), 0) FROM template_fields
              WHERE template_id = $2 AND version = $3) AS bytes`,
        jobId, summary.template_id, summary.template_version,
      );

      if (Number(size?.bytes ?? 0) > maximumBytes)
        throw new RangeError("The selected results exceed the 128 KiB assistance evidence limit; choose a smaller result or omit it explicitly");

      return { ...await readJob(db, summary), ...await readExportTemplate(db, summary.template_id, summary.template_version) };
    }),
    hasPendingExtractionWork: () => read(async (db) => {
      const row = await db.get<{ pending: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM jobs WHERE status IN ('queued', 'processing'))
         OR EXISTS(SELECT 1 FROM document_packets WHERE status IN ('queued', 'processing', 'materializing')) AS pending`,
      );

      return row?.pending ?? false;
    }),
  };
}

export async function readPostgresExtractionJobCounts(db: PostgresDatabase) {
  // SAFETY: JOB_STATUSES includes every JobStatus exactly once.
  const status_counts = Object.fromEntries(JOB_STATUSES.map((status) => [status, 0])) as Record<JobStatus, number>;

  const rows = await db.all<{ status: JobStatus; count: number }>(
    `WITH deleting AS (SELECT status, COUNT(*) AS count FROM jobs WHERE deletion_requested GROUP BY status)
     SELECT t.status, (t.count - COALESCE(deleting.count, 0))::integer AS count
     FROM job_status_totals t LEFT JOIN deleting ON deleting.status = t.status`,
  );

  for (const row of rows) status_counts[row.status] = row.count;

  return { total: Object.values(status_counts).reduce((sum, count) => sum + count, 0), status_counts };
}

const resultByteSize = "octet_length(COALESCE(answer_json, '')) + octet_length(COALESCE(evidence_text, ''))";

function documentMetadataParameters(input: Omit<DocumentListQuery, "limit">) {
  const search = input.search?.trim().toLowerCase();

  return [
    search ? `%${search.replace(/[\\%_]/g, "\\$&")}%` : null,
    input.dateFrom ? `${input.dateFrom}T00:00:00.000Z` : null,
    input.dateTo ? `${input.dateTo}T23:59:59.999Z` : null,
    input.model || null,
  ];
}

function documentMetadataSql(alias: "j" | "p") {
  const fields = alias === "j" ? ["id", "source_name", "template_id", "status"] : ["id", "source_name", "status"];

  return `($1::text IS NULL OR (${fields.map((field) => `lower(${alias}.${field}) LIKE $1`).join(" OR ")}))
    AND NOT ${alias}.deletion_requested
    AND ($2::text IS NULL OR ${alias}.created_at >= $2)
    AND ($3::text IS NULL OR ${alias}.created_at <= $3)
    AND ($4::text IS NULL${alias === "j" ? " OR j.model_name = $4" : ""})`;
}

function inListedOrder<T>(rows: readonly { id: string }[], byId: ReadonlyMap<string, T>) {
  const ordered: T[] = [];

  for (const row of rows) {
    const value = byId.get(row.id);

    if (value !== undefined) ordered.push(value);
  }

  return ordered;
}

function entryBoundary(alias: "j" | "p", prefix: "document:" | "packet:", cursor: DocumentListQuery["cursor"]) {
  if (!cursor) return "$5::text IS NULL AND $6::text IS NULL";

  if (cursor.jobId.startsWith(prefix)) return `(${alias}.created_at, ${alias}.id) < ($5, $6)`;

  return `${alias}.created_at ${cursor.jobId < prefix ? "<" : "<="} $5 AND $6::text IS NOT NULL`;
}

export function listPostgresDocumentEntries(db: PostgresDatabase, input: DocumentListQuery) {
  const metadata = documentMetadataParameters(input);
  const jobs = documentMetadataSql("j");

  const packets = metadata.some((value) => value !== null)
    ? `p.id IN (
         SELECT p.id FROM document_packets p WHERE ${documentMetadataSql("p")}
         UNION SELECT r.parent_packet_id FROM jobs j
         JOIN document_routing r ON (r.workspace_id, r.job_id) = (j.workspace_id, j.id)
         WHERE r.parent_packet_id IS NOT NULL AND ${jobs}
       )`
    : "true";

  const prefix = input.cursor?.jobId.startsWith("document:") ? "document:" : "packet:";
  const cursorId = input.cursor?.jobId.startsWith(prefix) ? input.cursor.jobId.slice(prefix.length) : input.cursor?.jobId;

  return db.all<{ kind: "document" | "packet"; id: string; created_at: string; entry_id: string }>(
    `WITH standalone AS (
       SELECT 'document' AS kind, j.id, j.created_at, 'document:' || j.id AS entry_id
       FROM jobs j LEFT JOIN document_routing r ON (r.workspace_id, r.job_id) = (j.workspace_id, j.id)
       WHERE r.parent_packet_id IS NULL AND ${jobs} AND ${entryBoundary("j", "document:", input.cursor)}
       ORDER BY j.created_at DESC, j.id DESC LIMIT $7
     ), packets AS (
       SELECT 'packet' AS kind, p.id, p.created_at, 'packet:' || p.id AS entry_id
       FROM document_packets p WHERE NOT p.deletion_requested AND ${packets} AND ${entryBoundary("p", "packet:", input.cursor)}
       ORDER BY p.created_at DESC, p.id DESC LIMIT $7
     ) SELECT * FROM standalone UNION ALL SELECT * FROM packets
     ORDER BY created_at DESC, entry_id DESC LIMIT $7`,
    ...metadata, input.cursor?.createdAt ?? null, cursorId ?? null, input.limit,
  );
}
