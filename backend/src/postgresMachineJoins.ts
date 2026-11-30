import { createHash } from "node:crypto";
import type { PostgresDatabase } from "./postgresConnection";

type JoinKind = "online" | "file";

export async function lockMachineJoins(db: PostgresDatabase) {
  await db.get("SELECT pg_advisory_xact_lock(114758413, 12)");
}

function hash(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

function recordInstallationSecurityEvent(
  db: PostgresDatabase, event: string, machineId: string, joinId: string | null, at = new Date(),
) {
  return db.run(
    "INSERT INTO installation_machine_join_log (event, machine_id, join_id, occurred_at) VALUES ($1, $2, $3, $4)",
    event, machineId, joinId, at.toISOString(),
  );
}

export async function issueMachineJoin(db: PostgresDatabase, join: {
  id: string; issuer: string; kind: JoinKind; secret: string; peer: string | null; now: Date;
}) {
  const lifetime = join.kind === "online" ? 30 * 60_000 : 24 * 60 * 60_000;
  const expiresAt = new Date(join.now.getTime() + lifetime);

  await db.transaction(async (tx) => {
    await lockMachineJoins(tx);
    await tx.run(
      "INSERT INTO machine_joins (id, issuer, kind, secret_hash, peer, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
      join.id, join.issuer, join.kind, hash(join.secret), join.peer, expiresAt.toISOString(),
    );
    await recordInstallationSecurityEvent(tx, `join_${join.kind}_issued`, join.issuer, join.id, join.now);
  });

  return expiresAt;
}

export async function useMachineJoin(db: PostgresDatabase, join: {
  id: string; kind: JoinKind; secret: string; peer: string | null; now: Date;
}) {
  return db.transaction(async (tx) => {
    await lockMachineJoins(tx);

    const used = await tx.get<{ id: string }>(`
      UPDATE machine_joins SET used_at = $5, peer = COALESCE(peer, $4::inet)
      WHERE id = $1 AND kind = $2 AND secret_hash = $3 AND expires_at > GREATEST($5::timestamptz, clock_timestamp())
        AND used_at IS NULL AND revoked_at IS NULL
      RETURNING id
    `, join.id, join.kind, hash(join.secret), join.peer, join.now.toISOString());

    if (!used) return false;
    await recordInstallationSecurityEvent(tx, `join_${join.kind}_used`, join.id, join.id, join.now);

    return true;
  });
}

export function revokeMachineJoin(db: PostgresDatabase, id: string) {
  return db.transaction(async (tx) => {
    await lockMachineJoins(tx);

    return tx.run("UPDATE machine_joins SET revoked_at = clock_timestamp() WHERE id = $1 AND revoked_at IS NULL", id);
  });
}

export function machineJoinAdmitted(db: PostgresDatabase, id: string) {
  return db.get<{ admitted: boolean; revoked: boolean }>(
    "SELECT admitted_at IS NOT NULL AS admitted, revoked_at IS NOT NULL AS revoked FROM machine_joins WHERE id = $1", id,
  );
}

export function activeMachinePeers(db: PostgresDatabase) {
  return db.all<{ id: string; peer: string; admitted: boolean }>(`
    SELECT id, host(peer) AS peer, admitted_at IS NOT NULL AS admitted FROM machine_joins
    WHERE peer IS NOT NULL AND revoked_at IS NULL
      AND (registered_at IS NOT NULL OR expires_at > clock_timestamp())
    ORDER BY id
  `);
}

export function acknowledgeMachinePeers(db: PostgresDatabase, ids: string[]) {
  return db.run(
    "UPDATE machine_joins SET admitted_at = clock_timestamp() WHERE id = ANY($1::uuid[]) AND admitted_at IS NULL AND revoked_at IS NULL",
    ids,
  );
}
