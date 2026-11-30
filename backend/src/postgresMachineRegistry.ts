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
      return db.transaction(async (tx) => {
        const runtime = await tx.get<{ maintenance_id: string | null }>(
          "SELECT maintenance_id FROM installation_runtime WHERE singleton FOR SHARE",
        );

        if (runtime?.maintenance_id && !await tx.get("SELECT 1 FROM machines WHERE id = $1", machine.id)) {
          throw new Error("New machines cannot register while the installation is moving.");
        }

        return await tx.run(
          `INSERT INTO machines (id, address, release) VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE SET address = EXCLUDED.address, release = EXCLUDED.release,
             last_seen_at = clock_timestamp(), draining = false`,
          machine.id, machine.address, machine.release,
        );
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
    async maintenanceId() {
      return (await db.get<{ maintenance_id: string | null }>(
        "SELECT maintenance_id FROM installation_runtime WHERE singleton",
      ))?.maintenance_id;
    },
    acknowledgeMaintenance(machineId: string, maintenanceId: string) {
      return db.run(`UPDATE machines SET maintenance_ack = $2 WHERE id = $1
        AND EXISTS (SELECT 1 FROM installation_runtime WHERE singleton AND maintenance_id = $2)`, machineId, maintenanceId);
    },
    setMaintenance(enabled: boolean) {
      return db.run("UPDATE installation_runtime SET maintenance = $1 WHERE singleton", enabled);
    },
  };
}
