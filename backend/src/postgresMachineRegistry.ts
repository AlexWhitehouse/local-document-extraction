import type { PostgresDatabase } from "./postgresConnection";

type Machine = {
  id: string;
  operator_name: string | null;
  address: string;
  release: string;
  started_at: Date;
  last_seen_at: Date;
  draining: boolean;
  update_required: boolean;
};

export function createPostgresMachineRegistry(db: PostgresDatabase) {
  return {
    async register(machine: { id: string; name?: string; address: string; release: string }) {
      await db.transaction(async (tx) => {
        const join = await tx.get<{ valid: boolean }>(`
          SELECT revoked_at IS NULL AND used_at IS NOT NULL AND
            (registered_at IS NOT NULL OR expires_at > clock_timestamp()) AS valid
          FROM machine_joins WHERE id = $1 FOR UPDATE
        `, machine.id);

        if (join && !join.valid) throw new Error("This machine's join has expired or was revoked. Join again using fresh installation directories.");
        await tx.run(`
          INSERT INTO machines (id, address, release, operator_name) VALUES ($1, $2, $3, $4)
          ON CONFLICT (id) DO UPDATE SET address = EXCLUDED.address, release = EXCLUDED.release,
            operator_name = EXCLUDED.operator_name,
            started_at = clock_timestamp(), last_seen_at = clock_timestamp(), draining = false
        `, machine.id, machine.address, machine.release, machine.name ?? null);

        if (join) await tx.run("UPDATE machine_joins SET registered_at = COALESCE(registered_at, clock_timestamp()) WHERE id = $1", machine.id);
      });
    },
    heartbeat(id: string) {
      return db.transaction(async (tx) => {
        await tx.run("SET LOCAL synchronous_commit = off");

        return await tx.run("UPDATE machines SET last_seen_at = clock_timestamp() WHERE id = $1", id) > 0;
      });
    },
    drain(id: string) {
      return db.run("UPDATE machines SET draining = true WHERE id = $1", id);
    },
    remove(id: string) {
      return db.run("DELETE FROM machines WHERE id = $1", id);
    },
    async removeStale(staleAfterMs: number) {
      await db.run("DELETE FROM machines WHERE last_seen_at < statement_timestamp() - $1 * interval '1 millisecond'", staleAfterMs);
    },
    list() {
      return db.all<Machine>(
        `SELECT m.*, m.release IS DISTINCT FROM r.schema_release AS update_required
         FROM machines m CROSS JOIN installation_runtime r ORDER BY m.started_at, m.id`,
      );
    },
    async readiness(id: string, runtimeRelease: string) {
      return db.get<{ maintenance: boolean; registered: boolean; draining: boolean; release_matches: boolean }>(
        `SELECT r.maintenance, m.id IS NOT NULL AS registered, COALESCE(m.draining, false) AS draining,
           (m.release = $2 AND $2 = r.schema_release) IS TRUE AS release_matches
         FROM installation_runtime r LEFT JOIN machines m ON m.id = $1`,
        id, runtimeRelease,
      );
    },
    setMaintenance(enabled: boolean) {
      return db.run("UPDATE installation_runtime SET maintenance = $1 WHERE singleton", enabled);
    },
  };
}
