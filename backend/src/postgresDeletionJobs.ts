import { postgresEventPublisher } from "./installationEvents";
import { workspaceObjectCleanupIsHeld } from "./postgresInstallationObjects";
import type { PostgresDatabase } from "./postgresConnection";
import { lockPostgresWorkspaceDeletionLease, type PostgresWorkspaceCleanupPhase } from "./postgresWorkspaceErasure";

export type DocumentDeletion = { workspace_id: string; id: string; packet: boolean };

type DeletionClaim = { workspace_id: string; claim_token: string } &
  ({ kind: "workspace"; cleanup_phase: PostgresWorkspaceCleanupPhase } | (DocumentDeletion & { kind: "document" }));

const processingScopes = [
  { table: "document_packets", filter: "AND d.packet AND j.id = d.id" },
  {
    table: "jobs",
    filter: `AND ((NOT d.packet AND j.id = d.id) OR (d.packet AND EXISTS (
      SELECT 1 FROM document_packet_children c
      WHERE (c.workspace_id, c.job_id, c.packet_id) = (d.workspace_id, j.id, d.id)
    )))`,
  },
];

export function createPostgresDeletionJobs(db: PostgresDatabase, machineId: string, leaseMs: number) {
  return {
    async claim(kind: DeletionClaim["kind"]): Promise<DeletionClaim | null> {
      const workspace = kind === "workspace";
      const table = workspace ? "workspace_deletion_intents" : "document_deletion_jobs";

      const scope = workspace ? "" : "JOIN workspaces w ON w.id = d.workspace_id";
      const scopeLock = workspace ? "" : "FOR KEY SHARE OF w SKIP LOCKED";

      const documentFilter = workspace ? `AND NOT EXISTS (
        SELECT 1 FROM document_deletion_jobs a WHERE a.workspace_id = d.workspace_id AND a.lease_expires_at > clock_timestamp()
      )` : "AND NOT EXISTS (SELECT 1 FROM workspace_deletion_intents wdi WHERE wdi.workspace_id = d.workspace_id)";

      const processingFilter = (filter: string) =>
        `j.workspace_id = d.workspace_id AND j.claim_token IS NOT NULL ${workspace ? "" : filter}`;

      const matches = (offset: number) => `d.workspace_id = $${offset}
        ${workspace ? "" : `AND d.id = $${offset + 1} AND d.packet = $${offset + 2}`}`;

      const quiescent = processingScopes.map(({ table, filter }) => `AND NOT EXISTS (
        SELECT 1 FROM ${table} j WHERE ${processingFilter(filter)} AND j.lease_expires_at > clock_timestamp()
      )`).join(" ");

      const due = `d.next_run_at <= statement_timestamp()
        AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= statement_timestamp())`;

      // Skip the transaction and runtime row lock on an empty queue.
      if (!await db.get(`SELECT 1 FROM ${table} d ${scope} WHERE ${due} ${quiescent} ${documentFilter} LIMIT 1`)) return null;

      return db.transaction(async (tx) => {
        if (workspace && await workspaceObjectCleanupIsHeld(tx)) return null;

        const candidate = await tx.get<DeletionClaim>(
          `SELECT $2::text AS kind, d.* FROM ${table} d ${scope}
           WHERE ${due}
             AND EXISTS (
               SELECT 1 FROM machines m JOIN installation_runtime r ON m.release IN (r.schema_release, r.oldest_supported_release)
               WHERE m.id = $1 AND NOT m.draining AND NOT r.maintenance
               FOR SHARE OF r
             ) ${quiescent} ${documentFilter}
           ORDER BY d.next_run_at, d.workspace_id LIMIT 1 FOR UPDATE OF d SKIP LOCKED ${scopeLock}`,
          machineId, kind,
        );

        if (!candidate) return null;

        if (candidate.kind === "workspace") {
          // A revoked Workspace has no row. Recovery of an older intent may still
          // have one, so fence admission and renewal there before taking job locks.
          await tx.get("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", candidate.workspace_id);
        }

        const params = candidate.kind === "workspace" ? [candidate.workspace_id]
          : [candidate.workspace_id, candidate.id, candidate.packet];

        // Wait for any concurrent processing change before checking its committed lease.
        // Use the same packet-then-child order as product transactions.
        for (const { table: processingTable, filter } of processingScopes) {
          await tx.all(`SELECT j.id FROM ${processingTable} j JOIN ${table} d ON j.workspace_id = d.workspace_id
            WHERE ${matches(1)} AND ${processingFilter(filter)} ORDER BY j.id FOR NO KEY UPDATE OF j`, ...params);
        }

        return tx.get<DeletionClaim>(
          `UPDATE ${table} d SET claimed_by = $1, claim_token = gen_random_uuid(),
             lease_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
           WHERE ${matches(4)} ${quiescent} ${documentFilter}
           RETURNING $3::text AS kind, d.*`,
          machineId, leaseMs, kind, ...params,
        );
      });
    },
    renew(claim: DeletionClaim) {
      const table = claim.kind === "workspace" ? "workspace_deletion_intents" : "document_deletion_jobs";

      return db.transaction(async (tx) => {
        await tx.run("SET LOCAL synchronous_commit = off");

        return await tx.run(
          `UPDATE ${table} SET lease_expires_at = clock_timestamp() + $3 * interval '1 millisecond'
           WHERE workspace_id = $1 AND claim_token = $2 AND lease_expires_at > clock_timestamp()
             AND claimed_by = $4 AND EXISTS (SELECT 1 FROM machines m WHERE m.id = $4)`,
          claim.workspace_id, claim.claim_token, leaseMs, machineId,
        ) > 0;
      });
    },
    completeWorkspace(claim: Extract<DeletionClaim, { kind: "workspace" }>, signal: AbortSignal) {
      return db.transaction(async (tx) => {
        const phase = await lockPostgresWorkspaceDeletionLease(tx, claim.workspace_id, { claimToken: claim.claim_token, signal });

        if (phase !== "database") throw new Error("Workspace Source erasure has not finished");

        await tx.get("SELECT 1 FROM installation_runtime WHERE singleton FOR SHARE");

        if (await tx.get("SELECT 1 FROM installation_move_copies WHERE singleton")) {
          throw new Error("Workspace erasure is waiting for data move copies to be reconciled.");
        }

        await tx.run("DELETE FROM workspace_deletion_intents WHERE workspace_id = $1", claim.workspace_id);
        await postgresEventPublisher(tx)({ kind: "deletion", workspaceId: claim.workspace_id });
      });
    },
    retry(claim: DeletionClaim, delay: number) {
      const table = claim.kind === "workspace" ? "workspace_deletion_intents" : "document_deletion_jobs";

      return db.run(
        `UPDATE ${table} SET claimed_by = NULL, claim_token = NULL, lease_expires_at = NULL,
           next_run_at = clock_timestamp() + $3 * interval '1 millisecond'
         WHERE workspace_id = $1 AND claim_token = $2`,
        claim.workspace_id, claim.claim_token, delay,
      );
    },
  };
}
