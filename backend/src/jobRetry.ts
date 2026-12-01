import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { lockWorkspaceTemplateWrites } from "./workspaceTemplates";

export type JobRetrySkipReason =
  | "not_found"
  | "not_failed"
  | "template_unavailable"
  | "source_unavailable"
  | "packet_unavailable";

export type RetriedExtractionJob = { job_id: string; template_id: string; template_version: number; attempt: number };

export type JobRetryResult = {
  retried: RetriedExtractionJob[];
  skipped: Array<{ job_id: string; reason: JobRetrySkipReason }>;
  /** Packets that failed only because of their children and are extracting again. */
  reopened_packet_ids: string[];
};

type RetryCandidate = {
  status: string;
  template_id: string | null;
  current_version: number | null;
  field_count: number;
  source_available: number;
  packet_id: string | null;
  packet_status: string | null;
  packet_error_code: string | null;
};

const FINISHED_PACKET_STATUSES = ["completed", "failed"];

type EligibleRetry = RetryCandidate & { template_id: string; current_version: number };

function evaluateRetry(job: RetryCandidate | null): { job: EligibleRetry } | { reason: JobRetrySkipReason } {
  if (!job) return { reason: "not_found" };

  const { template_id, current_version } = job;

  if (job.status !== "failed") return { reason: "not_failed" };

  if (template_id === null || current_version === null || job.field_count < 1) return { reason: "template_unavailable" };

  if (!job.source_available) return { reason: "source_unavailable" };

  if (
    job.packet_id !== null &&
    FINISHED_PACKET_STATUSES.includes(job.packet_status ?? "") &&
    (job.packet_status !== "failed" || job.packet_error_code !== null)
  ) {
    return { reason: "packet_unavailable" };
  }

  return { job: { ...job, template_id, current_version } };
}


/**
 * Moves failed jobs back to the queue on their Template's current version. The attempt counter
 * restarts, so the next claim is attempt 1 and recovery grants the full retry budget again.
 * A job needs its original: the local working copy, or a retained remote copy that processing restores.
 * A packet that failed only because of its children returns to extraction, so the child's
 * completion settles it again. Call inside one write transaction.
 */
async function lockRetryRows(db: PostgresDatabase, jobIds: readonly string[]) {
  await lockWorkspaceTemplateWrites(db);
  // Acquire packet locks before job locks, in the same order as recovery and completion.
  await db.run(
    `SELECT p.id FROM document_packet_children c
     JOIN document_packets p ON (p.workspace_id, p.id) = (c.workspace_id, c.packet_id)
     WHERE c.job_id = ANY($1) AND c.state <> 'deleted' ORDER BY p.id FOR NO KEY UPDATE OF p`,
    jobIds,
  );
  await db.run("SELECT id FROM jobs WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE", jobIds);
}

export function createPostgresJobRetryStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  return {
    retryFailedExtractionJobs: ({ jobIds, retriedAt }: { jobIds: readonly string[]; retriedAt: string }) =>
      workspace.transaction(async (client) => {
        const db = postgresDatabase(client);
        const result: JobRetryResult = { retried: [], skipped: [], reopened_packet_ids: [] };

        if (!jobIds.length) return result;
        await lockRetryRows(db, jobIds);

        for (const jobId of jobIds) {
          const candidate = await db.get<RetryCandidate>(
            `SELECT j.status, t.id AS template_id, t.current_version,
               (SELECT COUNT(*)::integer FROM template_fields f
                WHERE (f.workspace_id, f.template_id, f.version) = (t.workspace_id, t.id, t.current_version)) AS field_count,
               (s.job_id IS NOT NULL AND (s.deleted_at IS NULL OR s.retained_key IS NOT NULL))::integer AS source_available,
               p.id AS packet_id, p.status AS packet_status, p.error_code AS packet_error_code
             FROM jobs j
             LEFT JOIN templates t ON (t.workspace_id, t.id) = (j.workspace_id, j.template_id)
               AND t.status = 'active' AND t.deleted_at IS NULL
             LEFT JOIN source_files s ON (s.workspace_id, s.job_id) = (j.workspace_id, j.id)
             LEFT JOIN document_packet_children c ON (c.workspace_id, c.job_id) = (j.workspace_id, j.id) AND c.state <> 'deleted'
             LEFT JOIN document_packets p ON (p.workspace_id, p.id) = (c.workspace_id, c.packet_id)
             WHERE j.id = $1`,
            jobId,
          );

          const eligibility = evaluateRetry(candidate);

          if ("reason" in eligibility) {
            result.skipped.push({ job_id: jobId, reason: eligibility.reason });
            continue;
          }

          const { job } = eligibility;
          await db.run(
            `UPDATE jobs SET status = 'queued', template_version = $2, error_code = NULL, error_message = NULL,
               next_retry_at = NULL, current_attempt = 0, updated_at = $3 WHERE id = $1 AND status = 'failed'`,
            jobId, job.current_version, retriedAt,
          );

          if (job.packet_id !== null && await db.run(
            `UPDATE document_packets SET status = 'processing_children', updated_at = $2
             WHERE id = $1 AND status = 'failed' AND error_code IS NULL`,
            job.packet_id, retriedAt,
          )) {
            result.reopened_packet_ids.push(job.packet_id);
          }

          result.retried.push({ job_id: jobId, template_id: job.template_id, template_version: job.current_version, attempt: 1 });
        }

        return result;
      }, { retry: true }),
  };
}
