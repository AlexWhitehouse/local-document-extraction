import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import type { PostgresDatabase } from "./postgresConnection";

export type ProcessingLease = { claim_token: string };

type ClaimedJob = LocalQueuedExtractionJob & ProcessingLease;

const leaseTables = ["document_packets", "jobs"] as const;

export function createPostgresProcessingLeases(db: PostgresDatabase, machineId: string, leaseMs: number) {
  return {
    async claim(kind: "job" | "packet", limit: number): Promise<ClaimedJob[]> {
      const packets = kind === "packet";
      const table = packets ? "document_packets" : "jobs";
      const statuses = packets ? "'queued', 'processing', 'materializing'" : "'queued', 'processing'";
      const attempt = packets ? "1" : "j.current_attempt + CASE WHEN j.status = 'processing' THEN 0 ELSE 1 END";

      const rows = await db.all<ClaimedJob>(
        `WITH candidates AS MATERIALIZED (
           SELECT j.workspace_id, j.id, gen_random_uuid() AS token, (m.sequential_calls = 1) IS TRUE AS serial,
             COALESCE(j.next_retry_at, j.created_at) AS due, clock_timestamp() + $2 * interval '1 millisecond' AS expires
           FROM ${table} j JOIN workspaces w ON w.id = j.workspace_id
           LEFT JOIN workspace_model_configuration m ON m.workspace_id = j.workspace_id
           WHERE j.status IN (${statuses}) AND NOT j.deletion_requested
             AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = j.workspace_id)
             AND (j.lease_expires_at IS NULL OR j.lease_expires_at <= clock_timestamp())
             AND (j.next_retry_at IS NULL OR j.next_retry_at <=
               to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
             AND EXISTS (
               SELECT 1 FROM machines machine JOIN installation_runtime runtime ON runtime.schema_release = machine.release
               WHERE machine.id = $1 AND NOT machine.draining AND NOT runtime.maintenance
             )
             AND (m.sequential_calls IS DISTINCT FROM 1 OR (
               NOT EXISTS (SELECT 1 FROM workspace_processing_slots s
                 WHERE s.workspace_id = j.workspace_id AND s.lease_expires_at > clock_timestamp())
               AND NOT EXISTS (SELECT 1 FROM jobs live WHERE live.workspace_id = j.workspace_id
                 AND live.claim_token IS NOT NULL AND live.lease_expires_at > clock_timestamp())
               AND NOT EXISTS (SELECT 1 FROM document_packets live WHERE live.workspace_id = j.workspace_id
                 AND live.claim_token IS NOT NULL AND live.lease_expires_at > clock_timestamp())
             ))
           ORDER BY COALESCE(j.next_retry_at, j.created_at), j.id
           LIMIT $3 FOR NO KEY UPDATE OF j SKIP LOCKED FOR KEY SHARE OF w SKIP LOCKED
         ), slots AS (
           INSERT INTO workspace_processing_slots AS s (workspace_id, claimed_by, claim_token, lease_expires_at)
           SELECT DISTINCT ON (workspace_id) workspace_id, $1, token, expires
           FROM candidates WHERE serial ORDER BY workspace_id, due, id
           ON CONFLICT (workspace_id) DO UPDATE
             SET claimed_by = excluded.claimed_by, claim_token = excluded.claim_token, lease_expires_at = excluded.lease_expires_at
             WHERE s.lease_expires_at <= clock_timestamp()
           RETURNING claim_token
         )
         UPDATE ${table} j SET claimed_by = $1, claim_token = c.token, lease_expires_at = c.expires
         FROM candidates c WHERE (j.workspace_id, j.id) = (c.workspace_id, c.id)
           AND (NOT c.serial OR c.token IN (SELECT claim_token FROM slots))
         RETURNING j.workspace_id, j.id AS job_id, j.template_id, j.template_version, j.created_at AS enqueued_at,
           ${attempt} AS attempt, j.claim_token`,
        machineId, leaseMs, limit,
      );

      if (packets) for (const job of rows) job.kind = "packet";

      return rows;
    },
    renew(tokens: readonly string[]) {
      return db.transaction(async (tx) => {
        await tx.run("SET LOCAL synchronous_commit = off");

        // Move the sequential slot first. A claimant replacing an expired slot must
        // not race with its previous owner's renewal of a separate job row.
        const slots = await tx.all<ProcessingLease>(
          `UPDATE workspace_processing_slots SET lease_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
           WHERE claimed_by = $1 AND claim_token = ANY($3::uuid[]) AND lease_expires_at > clock_timestamp()
             AND EXISTS (SELECT 1 FROM machines m WHERE m.id = $1)
           RETURNING claim_token`,
          machineId, leaseMs, tokens,
        );

        const serial = slots.map(({ claim_token }) => claim_token);
        const renewed: string[] = [];

        for (const table of leaseTables) {
          const rows = await tx.all<ProcessingLease>(
            `UPDATE ${table} j SET lease_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
             WHERE claimed_by = $1 AND claim_token = ANY($3::uuid[]) AND lease_expires_at > clock_timestamp()
             AND NOT deletion_requested
             AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = j.workspace_id)
             AND EXISTS (SELECT 1 FROM machines m WHERE m.id = $1)
               AND (claim_token = ANY($4::uuid[]) OR NOT EXISTS (
                 SELECT 1 FROM workspace_model_configuration m WHERE m.workspace_id = j.workspace_id AND m.sequential_calls = 1
               ))
             RETURNING claim_token`,
            machineId, leaseMs, tokens, serial,
          );

          for (const row of rows) renewed.push(row.claim_token);
        }

        return new Set(renewed);
      });
    },
    release(job: ClaimedJob) {
      const table = job.kind === "packet" ? "document_packets" : "jobs";

      return db.transaction(async (tx) => {
        await tx.run(
          `UPDATE ${table} SET claimed_by = NULL, claim_token = NULL, lease_expires_at = NULL
           WHERE workspace_id = $1 AND id = $2 AND claim_token = $3`,
          job.workspace_id, job.job_id, job.claim_token,
        );
        await tx.run("DELETE FROM workspace_processing_slots WHERE workspace_id = $1 AND claim_token = $2", job.workspace_id, job.claim_token);
      });
    },
  };
}
