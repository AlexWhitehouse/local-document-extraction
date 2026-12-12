import type { PostgresDatabase } from "./postgresConnection";
import { assertInstallationRestoreReady, lockPostgresMachineRegistration } from "./postgresMigrationRunner";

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

export type MachineReadiness = { maintenance: boolean; registered: boolean; draining: boolean; release_supported: boolean; legacy_staging_required: boolean };

export function createPostgresMachineRegistry(db: PostgresDatabase) {
  return {
    async register(machine: {
      id: string; address: string; release: string; name?: string; machineAddress?: string; hostsManagedServices?: boolean; usesServicesCa?: boolean;
    }) {
      await db.transaction(async (tx) => {
        await lockPostgresMachineRegistration(tx);
        await assertInstallationRestoreReady(tx);

        const runtime = await tx.get<{ maintenance_id: string | null }>(
          "SELECT maintenance_id FROM installation_runtime WHERE singleton FOR SHARE",
        );

        if (runtime?.maintenance_id && !await tx.get("SELECT 1 FROM machines WHERE id = $1", machine.id)) {
          throw new Error("New machines cannot register while the installation is moving.");
        }

        const join = await tx.get<{ valid: boolean }>(`
          SELECT revoked_at IS NULL AND used_at IS NOT NULL AND
            (registered_at IS NOT NULL OR expires_at > clock_timestamp()) AS valid
          FROM machine_joins WHERE id = $1 FOR UPDATE
        `, machine.id);

        const membership = await tx.get<{ retired_at: Date | null }>(
          "SELECT retired_at FROM installation_machine_membership WHERE machine_id = $1 FOR UPDATE", machine.id,
        );

        if ((join && !join.valid) || membership?.retired_at ||
          await tx.get("SELECT 1 FROM relocated_postgres_peers WHERE machine_id = $1 AND revoked_at IS NOT NULL", machine.id)) {
          throw new Error("This machine's join has expired or was revoked. Join again using fresh installation directories.");
        }

        await tx.run(`
          INSERT INTO machines (id, address, release, machine_address, operator_name, hosts_managed_services)
          VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (id) DO UPDATE SET address = EXCLUDED.address, release = EXCLUDED.release,
            machine_address = EXCLUDED.machine_address, operator_name = EXCLUDED.operator_name,
            hosts_managed_services = EXCLUDED.hosts_managed_services,
            started_at = clock_timestamp(), last_seen_at = clock_timestamp(), draining = false
        `, machine.id, machine.address, machine.release, machine.machineAddress ?? null, machine.name ?? null, machine.hostsManagedServices ?? false);

        if (join) await tx.run("UPDATE machine_joins SET registered_at = COALESCE(registered_at, clock_timestamp()) WHERE id = $1", machine.id);

        const enrolled = await tx.run(`INSERT INTO installation_machine_membership (machine_id, services_ca) VALUES ($1, $2)
          ON CONFLICT (machine_id) DO UPDATE SET services_ca = EXCLUDED.services_ca
          WHERE installation_machine_membership.retired_at IS NULL`, machine.id, machine.usesServicesCa ?? false);

        if (!enrolled) throw new Error("This machine was retired. Join again with a new machine ID.");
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
      await db.transaction(async (tx) => {
        const runtime = await tx.get<{ maintenance: boolean }>(
          "SELECT maintenance FROM installation_runtime WHERE singleton FOR SHARE",
        );

        if (runtime?.maintenance !== false) return;
        // Older registrations have unknown service ownership until they register again.
        await tx.run(`
          DELETE FROM machines
          WHERE last_seen_at < statement_timestamp() - $1 * interval '1 millisecond'
            AND hosts_managed_services IS FALSE AND managed_postgres_peer IS NULL
            AND NOT EXISTS (SELECT 1 FROM relocated_postgres_peers WHERE machine_id = machines.id AND revoked_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM installation_relocations)
            AND NOT EXISTS (SELECT 1 FROM installation_relocation_receipts WHERE confirmed_at IS NULL AND retired_at IS NULL)
        `, staleAfterMs);
      });
    },
    compatibility() {
      return db.get<{ schema_release: string; oldest_supported_release: string | null }>(
        "SELECT schema_release, oldest_supported_release FROM installation_runtime WHERE singleton",
      );
    },
    list() {
      return db.all<Machine>(
        `SELECT m.*, (m.release IN (r.schema_release, r.oldest_supported_release)) IS NOT TRUE AS update_required
         FROM machines m CROSS JOIN installation_runtime r ORDER BY m.started_at, m.id`,
      );
    },
    installationStatus() {
      return db.transaction(async (tx) => {
        await tx.run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");

        const runtime = await tx.get<{ maintenance: boolean; move_state: string }>(`
          SELECT maintenance, CASE
            WHEN EXISTS (SELECT 1 FROM installation_relocations WHERE published)
              OR EXISTS (SELECT 1 FROM installation_relocation_receipts WHERE confirmed_at IS NULL)
              THEN 'moving'
            WHEN EXISTS (SELECT 1 FROM installation_relocations) THEN 'preparing'
            ELSE 'idle'
          END AS move_state
          FROM installation_runtime WHERE singleton
        `);

        if (!runtime) throw new Error("Installation runtime is unavailable");
        const machines = await createPostgresMachineRegistry(tx).list();

        const exportSchedule = await tx.get<{ last_success_at: Date | null; last_run_failed: boolean }>(
          "SELECT last_success_at, last_run_failed FROM installation_export_schedule",
        );

        return {
          ...runtime,
          machines: machines.map(({ id, operator_name, release, last_seen_at, draining, update_required }) => ({
            id, name: operator_name, release, last_seen_at: last_seen_at.toISOString(), draining, update_required,
          })),
          scheduled_export: exportSchedule ? {
            last_success_at: exportSchedule.last_success_at?.toISOString() ?? null,
            last_run_failed: exportSchedule.last_run_failed,
          } : null,
        };
      });
    },
    async readiness(id: string, runtimeRelease: string) {
      return db.get<MachineReadiness>(
        `SELECT r.maintenance, m.id IS NOT NULL AS registered, COALESCE(m.draining, false) AS draining,
           (m.release = $2 AND $2 IN (r.schema_release, r.oldest_supported_release)) IS TRUE AS release_supported,
           (r.oldest_supported_release = r.legacy_staging_release) IS TRUE AS legacy_staging_required
         FROM installation_runtime r LEFT JOIN machines m ON m.id = $1`,
        id, runtimeRelease,
      );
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
