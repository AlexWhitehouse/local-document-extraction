import type { PostgresDatabase } from "./postgresConnection";

export type DocumentDeletion = { workspace_id: string; id: string; packet: boolean };

type DeletionClaim = { workspace_id: string; claim_token: string } &
  ({ kind: "workspace" } | (DocumentDeletion & { kind: "document" }));

export function createPostgresDeletionJobs(db: PostgresDatabase, machineId: string, leaseMs: number) {
  return {
    async claim(kind: DeletionClaim["kind"]): Promise<DeletionClaim | null> {
      const workspace = kind === "workspace";
      const table = workspace ? "workspace_deletion_intents" : "document_deletion_jobs";

      const matches = workspace ? "d.workspace_id = candidate.workspace_id"
        : "(d.workspace_id, d.id, d.packet) = (candidate.workspace_id, candidate.id, candidate.packet)";

      const scope = workspace ? "" : "JOIN workspaces w ON w.id = d.workspace_id";
      const scopeLock = workspace ? "" : "FOR KEY SHARE OF w SKIP LOCKED";

      const jobFilter = workspace ? "" : `AND ((NOT d.packet AND j.id = d.id) OR (d.packet AND EXISTS (
        SELECT 1 FROM document_packet_children c
        WHERE (c.workspace_id, c.job_id, c.packet_id) = (d.workspace_id, j.id, d.id)
      )))`;

      const packetFilter = workspace ? "" : "AND d.packet AND p.id = d.id";

      const documentFilter = workspace ? `AND NOT EXISTS (
        SELECT 1 FROM document_deletion_jobs a WHERE a.workspace_id = d.workspace_id AND a.lease_expires_at > clock_timestamp()
      )` : "";

      const columns = workspace ? "workspace_id, claim_token" : "workspace_id, id, packet, claim_token";

      return db.get<DeletionClaim>(
        `WITH candidate AS (
           SELECT d.* FROM ${table} d ${scope}
           WHERE d.next_run_at <= clock_timestamp() AND (d.lease_expires_at IS NULL OR d.lease_expires_at <= clock_timestamp())
             AND EXISTS (
               SELECT 1 FROM machines m JOIN installation_runtime r ON r.schema_release = m.release
               WHERE m.id = $1 AND NOT m.draining AND NOT r.maintenance
               FOR SHARE OF r
             )
             AND NOT EXISTS (
               SELECT 1 FROM jobs j WHERE j.workspace_id = d.workspace_id AND j.claim_token IS NOT NULL
                 AND j.lease_expires_at > clock_timestamp() ${jobFilter}
             )
             AND NOT EXISTS (
               SELECT 1 FROM document_packets p WHERE p.workspace_id = d.workspace_id AND p.claim_token IS NOT NULL
                 AND p.lease_expires_at > clock_timestamp() ${packetFilter}
             ) ${documentFilter}
           ORDER BY d.next_run_at, d.workspace_id LIMIT 1 FOR UPDATE OF d SKIP LOCKED ${scopeLock}
         )
         UPDATE ${table} d SET claimed_by = $1, claim_token = gen_random_uuid(),
           lease_expires_at = clock_timestamp() + $2 * interval '1 millisecond'
         FROM candidate WHERE ${matches}
         RETURNING $3::text AS kind, ${columns.split(", ").map((column) => `d.${column}`).join(", ")}`,
        machineId, leaseMs, kind,
      );
    },
    async owns(claim: DeletionClaim) {
      const table = claim.kind === "workspace" ? "workspace_deletion_intents" : "document_deletion_jobs";

      return Boolean(await db.get(
        `SELECT 1 FROM ${table} WHERE workspace_id = $1 AND claim_token = $2 AND lease_expires_at > clock_timestamp()`,
        claim.workspace_id, claim.claim_token,
      ));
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
    completeWorkspace(claim: DeletionClaim) {
      return db.run(
        "DELETE FROM workspace_deletion_intents WHERE workspace_id = $1 AND claim_token = $2 AND lease_expires_at > clock_timestamp()",
        claim.workspace_id, claim.claim_token,
      );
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
