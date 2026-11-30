import type { PostgresDatabase } from "./postgresConnection";

type Machine = {
  id: string;
  address: string;
  release: string;
  started_at: Date;
  last_seen_at: Date;
  draining: boolean;
  update_required: boolean;
};

export function createPostgresMachineRegistry(db: PostgresDatabase) {
  return {
    register(machine: { id: string; address: string; release: string }) {
      return db.run("INSERT INTO machines (id, address, release) VALUES ($1, $2, $3)", machine.id, machine.address, machine.release);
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
    list() {
      return db.all<Machine>(
        `SELECT m.*, m.release IS DISTINCT FROM r.schema_release AS update_required
         FROM machines m CROSS JOIN installation_runtime r ORDER BY m.started_at, m.id`,
      );
    },
    async readiness(id: string) {
      return db.get<{ maintenance: boolean; registered: boolean; draining: boolean; release_matches: boolean }>(
        `SELECT r.maintenance, m.id IS NOT NULL AS registered, COALESCE(m.draining, false) AS draining,
           (m.release = r.schema_release) IS TRUE AS release_matches
         FROM installation_runtime r LEFT JOIN machines m ON m.id = $1`,
        id,
      );
    },
    async maintenance() {
      return (await db.get<{ maintenance: boolean }>("SELECT maintenance FROM installation_runtime WHERE singleton"))?.maintenance ?? false;
    },
    setMaintenance(enabled: boolean) {
      return db.run("UPDATE installation_runtime SET maintenance = $1 WHERE singleton", enabled);
    },
  };
}
