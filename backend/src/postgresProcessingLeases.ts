import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LocalQueuedExtractionJob, LocalTransientProcessingCapacity } from "./localExtractionQueue";
import { lockLivePostgresWorkspace, postgresUtcTimestamp, retryPostgresTransaction, type PostgresDatabase } from "./postgresConnection";

type ProcessingLease = { claim_token: string };

type ClaimedJob = LocalQueuedExtractionJob & ProcessingLease & { attempt: number; lease_deadline_ms: number };

type LeaseTiming = { remaining_ms: number };

type EvaluationSlot = {
  table: "workspace_processing_slots" | "workspace_parallel_evaluation_leases";
  deadline: number;
};

function remainingLeaseTime(expires: string) {
  return `EXTRACT(epoch FROM (${expires} - clock_timestamp()))::double precision * 1000 AS remaining_ms`;
}

const leaseTables = ["document_packets", "jobs"] as const;

const sequentialCalls = "(m.sequential_calls = 1) IS TRUE";

const dueAt = "COALESCE(j.next_retry_at, j.created_at)";

const sequentialSlotAvailable = (workspace: string) => `NOT EXISTS (SELECT 1 FROM workspace_processing_slots s
    WHERE s.workspace_id = ${workspace} AND s.lease_expires_at > statement_timestamp())
  AND NOT EXISTS (SELECT 1 FROM workspace_parallel_evaluation_leases e
    WHERE e.workspace_id = ${workspace} AND e.lease_expires_at > statement_timestamp())
  AND NOT EXISTS (SELECT 1 FROM jobs live WHERE live.workspace_id = ${workspace}
    AND live.claim_token IS NOT NULL AND live.lease_expires_at > statement_timestamp())
  AND NOT EXISTS (SELECT 1 FROM document_packets live WHERE live.workspace_id = ${workspace}
    AND live.claim_token IS NOT NULL AND live.lease_expires_at > statement_timestamp())`;

const machineCanClaim = `SELECT 1 FROM machines machine JOIN installation_runtime runtime
  ON machine.release IN (runtime.schema_release, runtime.oldest_supported_release)
  WHERE machine.id = $1 AND NOT machine.draining AND NOT runtime.maintenance
  FOR SHARE OF runtime`;

function waitingForClaim(table: typeof leaseTables[number]) {
  // The status and deletion predicates match the partial installation_due indexes.
  const statuses = table === "document_packets" ? "'queued', 'processing', 'materializing'" : "'queued', 'processing'";

  return `j.status IN (${statuses}) AND NOT j.deletion_requested
    AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = j.workspace_id)
    AND NOT EXISTS (SELECT 1 FROM workspace_model_configuration unavailable
      WHERE unavailable.workspace_id = j.workspace_id AND unavailable.credential_reentry_required)
    AND (
      NOT EXISTS (SELECT 1 FROM source_storage_destinations WHERE credential_reentry_required)
      OR NOT EXISTS (
        SELECT 1 FROM source_files source
        JOIN source_object_manifest object ON object.object_key = source.retained_key
        JOIN source_storage_destinations bucket ON bucket.id = object.destination_id
        WHERE source.workspace_id = j.workspace_id AND source.key = j.source_file_key
          AND bucket.credential_reentry_required
      )
    )
    AND (j.lease_expires_at IS NULL OR j.lease_expires_at <= statement_timestamp())
    AND (j.next_retry_at IS NULL OR j.next_retry_at <= ${postgresUtcTimestamp("statement_timestamp()")})`;
}

export async function readPostgresScalingQueue(db: PostgresDatabase) {
  const waiting = leaseTables.map((table) => `
    SELECT j.workspace_id, j.id, j.created_at, ${dueAt} AS due FROM ${table} j JOIN workspaces w ON w.id = j.workspace_id
    WHERE ${waitingForClaim(table)}`).join(" UNION ALL ");

  const snapshot = await db.get<{ runnable: number; oldest_seconds: number; held_back: number }>(`
    WITH waiting AS (${waiting}), ordered AS (
      SELECT *, first_value(created_at) OVER (PARTITION BY workspace_id ORDER BY due, id) AS head FROM waiting
    ), per_workspace AS (
      SELECT workspace_id, count(*) AS waiting, min(created_at) AS oldest, min(head) AS head
      FROM ordered GROUP BY workspace_id
    ), eligible AS (
      SELECT j.waiting, CASE WHEN ${sequentialCalls} THEN j.head ELSE j.oldest END AS oldest, CASE
        WHEN NOT (${sequentialCalls}) THEN j.waiting
        WHEN ${sequentialSlotAvailable("j.workspace_id")} THEN 1
        ELSE 0 END AS runnable
      FROM per_workspace j LEFT JOIN workspace_model_configuration m USING (workspace_id)
    )
    SELECT COALESCE(sum(runnable), 0)::double precision AS runnable,
      GREATEST(0, EXTRACT(epoch FROM statement_timestamp() -
        min(oldest) FILTER (WHERE runnable > 0)::timestamptz))::double precision AS oldest_seconds,
      COALESCE(sum(waiting - runnable), 0)::double precision AS held_back
    FROM eligible`);

  if (!snapshot) throw new Error("PostgreSQL did not return queue metrics.");

  return snapshot;
}

export function createPostgresProcessingLeases(db: PostgresDatabase, machineId: string, leaseMs: number, workspaceDb = db) {
  const safetyMarginMs = Math.min(1_000, leaseMs / 4);

  // Charge the entire request and commit round trip against the database's
  // remaining duration. Machine wall-clock offsets cannot extend this deadline.
  const localDeadline = (startedAt: number, { remaining_ms }: LeaseTiming) => startedAt + remaining_ms - safetyMarginMs;

  async function claimEvaluationSlot(workspaceId: string, token: string): Promise<EvaluationSlot | null> {
    const startedAt = performance.now();

    return db.transaction(async (tx) => {
      if (!await lockLivePostgresWorkspace(tx, workspaceId) || !await tx.get(machineCanClaim, machineId)) {
        throw new Error("Evaluation processing is unavailable");
      }

      // A gateway action can outlive its configuration. Lock the revision
      // row shared with configuration writes, including when no config exists.
      await tx.run(`INSERT INTO workspace_model_revision (workspace_id, singleton, revision) VALUES ($1, 1, 0)
        ON CONFLICT DO NOTHING`, workspaceId);
      await tx.get("SELECT revision FROM workspace_model_revision WHERE workspace_id = $1 FOR SHARE", workspaceId);
      const serial = await tx.get("SELECT 1 FROM workspace_model_configuration WHERE workspace_id = $1 AND sequential_calls = 1", workspaceId);
      await tx.run("SET LOCAL synchronous_commit = on");

      const timing = serial ? await tx.get<LeaseTiming>(`
        INSERT INTO workspace_processing_slots AS s (workspace_id, claimed_by, claim_token, lease_expires_at)
        SELECT $2, $1, $3, clock_timestamp() + $4 * interval '1 millisecond'
        WHERE ${sequentialSlotAvailable("$2")}
        ON CONFLICT (workspace_id) DO UPDATE SET
          claimed_by = excluded.claimed_by, claim_token = excluded.claim_token, lease_expires_at = excluded.lease_expires_at
          WHERE s.lease_expires_at <= clock_timestamp()
        RETURNING ${remainingLeaseTime("lease_expires_at")}
      `, machineId, workspaceId, token, leaseMs) : await tx.get<LeaseTiming>(`
        INSERT INTO workspace_parallel_evaluation_leases (workspace_id, claimed_by, claim_token, lease_expires_at)
        VALUES ($2, $1, $3, clock_timestamp() + $4 * interval '1 millisecond')
        RETURNING ${remainingLeaseTime("lease_expires_at")}
      `, machineId, workspaceId, token, leaseMs);

      return timing ? {
        table: serial ? "workspace_processing_slots" : "workspace_parallel_evaluation_leases",
        deadline: localDeadline(startedAt, timing),
      } : null;
    });
  }

  async function renewEvaluationSlot(workspaceId: string, token: string, table: EvaluationSlot["table"]) {
    const startedAt = performance.now();

    return db.transaction(async (tx) => {
      await tx.run("SET LOCAL synchronous_commit = on");

      if (!await lockLivePostgresWorkspace(tx, workspaceId)) return null;
      await tx.get(`SELECT claim_token FROM ${table} WHERE workspace_id = $1 AND claim_token = $2 FOR UPDATE`, workspaceId, token);

      const timing = await tx.get<LeaseTiming>(`
        UPDATE ${table}
        SET lease_expires_at = clock_timestamp() + $4 * interval '1 millisecond'
        WHERE workspace_id = $1 AND claim_token = $2 AND claimed_by = $3
          AND lease_expires_at > clock_timestamp() AND EXISTS (SELECT 1 FROM machines WHERE id = $3)
        RETURNING ${remainingLeaseTime("lease_expires_at")}
      `, workspaceId, token, machineId, leaseMs);

      return timing ? localDeadline(startedAt, timing) : null;
    });
  }

  async function runWithEvaluationSlot<T>(
    workspaceId: string, token: string, slot: EvaluationSlot, renewalMs: number,
    work: (leaseSignal: AbortSignal) => Promise<T>,
  ) {
    const lease = new AbortController();
    const expire = () => lease.abort(new Error("Evaluation processing lease expired or was transferred"));
    let deadline = slot.deadline;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let renewing = false;
    let finished = false;

    function armWatchdog() {
      clearTimeout(watchdog);
      const remaining = deadline - performance.now();

      if (remaining <= 0) expire();
      else watchdog = setTimeout(expire, Math.floor(remaining));
    }

    armWatchdog();

    const renewal = setInterval(async () => {
      if (renewing || lease.signal.aborted) return;
      renewing = true;

      try {
        const replacement = await renewEvaluationSlot(workspaceId, token, slot.table);

        if (finished || lease.signal.aborted) return;

        if (replacement === null || performance.now() >= deadline) expire();
        else {
          deadline = replacement;
          armWatchdog();
        }
      } catch (error) {
        console.warn("Evaluation processing lease renewal failed", error);
      } finally {
        renewing = false;
      }
    }, renewalMs);

    try {
      lease.signal.throwIfAborted();

      return await work(lease.signal);
    } finally {
      finished = true;
      clearInterval(renewal);
      clearTimeout(watchdog);
    }
  }

  return {
    async expireEvaluationLeases() {
      await db.run(`WITH expired AS (
        SELECT ctid FROM workspace_parallel_evaluation_leases WHERE lease_expires_at <= clock_timestamp()
        ORDER BY lease_expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) DELETE FROM workspace_parallel_evaluation_leases WHERE ctid IN (SELECT ctid FROM expired)`);
    },
    async runEvaluation<T>(
      { workspaceId, waitSignal, capacity, pollMs, renewalMs }: {
        workspaceId: string; waitSignal: AbortSignal; capacity: LocalTransientProcessingCapacity; pollMs: number; renewalMs: number;
      },
      work: (leaseSignal?: AbortSignal) => Promise<T>,
    ): Promise<T> {
      const waiting = AbortSignal.any([waitSignal, capacity.closed]);

      // Use the queue for admission, then give back both local permits before
      // competing for PostgreSQL. Documents also take the database slot first.
      capacity.suspend();

      for (;;) {
        waiting.throwIfAborted();
        const token = randomUUID();
        const slot = await claimEvaluationSlot(workspaceId, token);

        if (slot) {
          let running = false;

          try {
            if (!waiting.aborted && performance.now() < slot.deadline && capacity.tryResume()) {
              running = true;

              return await runWithEvaluationSlot(workspaceId, token, slot, renewalMs, work);
            }
          } finally {
            // If the local lane filled while the slot was claimed, release the
            // partial reservation before trying again.
            const released = db.run(`DELETE FROM ${slot.table} WHERE workspace_id = $1 AND claim_token = $2`, workspaceId, token);

            if (running) await released.catch((error) => console.warn("Evaluation processing lease release failed", error));
            else await released;
          }
        }

        await delay(pollMs, undefined, { signal: waiting });
      }
    },
    async claim(kind: "job" | "packet", limit: number): Promise<ClaimedJob[]> {
      const packets = kind === "packet";
      const table = packets ? "document_packets" : "jobs";
      const attempt = packets ? "1" : "j.current_attempt + CASE WHEN j.status = 'processing' THEN 0 ELSE 1 END";

      const eligible = `FROM ${table} j JOIN workspaces w ON w.id = j.workspace_id
        LEFT JOIN workspace_model_configuration m ON m.workspace_id = j.workspace_id
        WHERE ${waitingForClaim(table)}
          AND (NOT (${sequentialCalls}) OR (${sequentialSlotAvailable("j.workspace_id")}))`;

      const startedAt = performance.now();

      const rows = await db.all<Omit<ClaimedJob, "lease_deadline_ms"> & LeaseTiming>(
        `WITH admission AS MATERIALIZED (
           SELECT CASE WHEN EXISTS (SELECT 1 ${eligible})
             THEN EXISTS (${machineCanClaim}) ELSE false END AS allowed
         ), candidates AS MATERIALIZED (
           SELECT j.workspace_id, j.id, gen_random_uuid() AS token, ${sequentialCalls} AS serial,
             ${dueAt} AS due, clock_timestamp() + $2 * interval '1 millisecond' AS expires
           ${eligible} AND (SELECT allowed FROM admission)
           ORDER BY ${dueAt}, j.id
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
           ${attempt} AS attempt, j.claim_token, ${remainingLeaseTime("j.lease_expires_at")}`,
        machineId, leaseMs, limit,
      );

      return rows.map(({ remaining_ms, ...job }) => {
        if (packets) job.kind = "packet";

        return { ...job, lease_deadline_ms: localDeadline(startedAt, { remaining_ms }) };
      });
    },
    renew(tokens: readonly string[]) {
      const startedAt = performance.now();

      return db.transaction(async (tx) => {
        // The worker may keep a provider request open based on this renewal.
        await tx.run("SET LOCAL synchronous_commit = on");

        // Revocation deletes this row. Take the same lock used by admission
        // before inspecting deletion intents or extending any lease.
        const workspaces = await tx.all<{ id: string }>(
          `SELECT w.id FROM workspaces w WHERE w.id IN (
             SELECT workspace_id FROM document_packets WHERE claimed_by = $1 AND claim_token = ANY($2::uuid[])
             UNION SELECT workspace_id FROM jobs WHERE claimed_by = $1 AND claim_token = ANY($2::uuid[])
           ) ORDER BY w.id FOR KEY SHARE`, machineId, tokens,
        );

        const workspaceIds = workspaces.map(({ id }) => id);

        // Claim, renewal, and release all take the processing row before its slot.
        const locked: string[] = [];

        for (const table of leaseTables) {
          const rows = await tx.all<ProcessingLease>(
            `SELECT claim_token FROM ${table} WHERE claimed_by = $1 AND claim_token = ANY($2::uuid[])
              AND workspace_id = ANY($3::text[]) AND NOT deletion_requested
              ORDER BY workspace_id, id FOR NO KEY UPDATE`,
            machineId, tokens, workspaceIds,
          );

          for (const { claim_token } of rows) locked.push(claim_token);
        }

        if (!locked.length) return new Map<string, number>();
        await tx.all(
          `SELECT workspace_id FROM workspace_processing_slots
           WHERE claimed_by = $1 AND claim_token = ANY($2::uuid[]) ORDER BY workspace_id FOR UPDATE`,
          machineId, locked,
        );

        const renewals = leaseTables.map((table) => `renewed_${table} AS (
          UPDATE ${table} j SET lease_expires_at = deadline.expires FROM deadline
          WHERE claimed_by = $1 AND claim_token = ANY($3::uuid[]) AND lease_expires_at > deadline.at
            AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents d WHERE d.workspace_id = j.workspace_id)
            AND (EXISTS (SELECT 1 FROM workspace_processing_slots s
              WHERE s.workspace_id = j.workspace_id AND s.claim_token = j.claim_token
                AND s.claimed_by = $1 AND s.lease_expires_at > deadline.at)
              OR NOT EXISTS (SELECT 1 FROM workspace_model_configuration m
                WHERE m.workspace_id = j.workspace_id AND m.sequential_calls = 1))
          RETURNING claim_token
        )`).join(", ");

        const renewed = await tx.all<ProcessingLease & LeaseTiming>(
          `WITH measured AS MATERIALIZED (SELECT clock_timestamp() AS at WHERE EXISTS (SELECT 1 FROM machines WHERE id = $1)),
            deadline AS (SELECT at, at + $2 * interval '1 millisecond' AS expires FROM measured),
            ${renewals}, renewed AS (
              SELECT claim_token FROM renewed_document_packets UNION ALL SELECT claim_token FROM renewed_jobs
            ), slots AS (
              UPDATE workspace_processing_slots s SET lease_expires_at = deadline.expires FROM deadline
              WHERE s.claimed_by = $1 AND s.lease_expires_at > deadline.at
                AND s.claim_token IN (SELECT claim_token FROM renewed)
            )
            SELECT claim_token, ${remainingLeaseTime("deadline.expires")} FROM renewed CROSS JOIN deadline`,
          machineId, leaseMs, locked,
        );

        return new Map(renewed.map((row) => [row.claim_token, localDeadline(startedAt, row)]));
      });
    },
    async release(job: ClaimedJob, interrupted = false) {
      if (job.released_token === job.claim_token) return;
      const packet = job.kind === "packet";
      const table = packet ? "document_packets" : "jobs";

      return retryPostgresTransaction(() => workspaceDb.forWorkspace(job.workspace_id).transaction(async (tx) => {
        if (interrupted) {
          // A processing job resumes its current attempt when reclaimed. Record the
          // interrupted execution separately from the retry counter and model receipts.
          const statuses = packet ? "'queued', 'processing', 'materializing'"
            : job.template_id ? "'processing'" : "'queued', 'processing'";

          await tx.run(
            `WITH expired AS (
               UPDATE ${table} SET claimed_by = NULL, claim_token = NULL, lease_expires_at = clock_timestamp()
               WHERE workspace_id = $1 AND id = $2 AND claim_token = $3
               RETURNING workspace_id, id, status, lease_expires_at
             )
             INSERT INTO processing_attempt_interruptions (workspace_id, owner_id, packet, claim_token, attempt, interrupted_at)
             SELECT workspace_id, id, $4, $3, $5, lease_expires_at FROM expired WHERE status IN (${statuses})`,
            job.workspace_id, job.job_id, job.claim_token, packet, job.attempt,
          );
        } else {
          await tx.run(
            `UPDATE ${table} SET claimed_by = NULL, claim_token = NULL, lease_expires_at = NULL
             WHERE workspace_id = $1 AND id = $2 AND claim_token = $3`,
            job.workspace_id, job.job_id, job.claim_token,
          );
        }

        await tx.run("DELETE FROM workspace_processing_slots WHERE workspace_id = $1 AND claim_token = $2", job.workspace_id, job.claim_token);
      }));
    },
  };
}
