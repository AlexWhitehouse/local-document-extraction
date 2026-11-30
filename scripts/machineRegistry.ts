import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { lockMachineJoins, machineJoinAdmitted, revokeMachineJoin } from "../backend/src/postgresMachineJoins";
import { createPostgresMachineRegistry } from "../backend/src/postgresMachineRegistry";
import { isMachineId } from "./machineJoinBundle";
import { waitForMachineAdmission } from "./machineJoinTransport";
import { reportExportSchedule } from "./scheduledInstallationExport";

const { postgresUrl, machineId, managedServices } = readLocalConfiguration();

if (!postgresUrl) throw new Error("PostgreSQL must be configured to manage machines.");

const connection = createPostgresMaintenanceDatabase(postgresUrl);

const registry = createPostgresMachineRegistry(connection.db);

const [command, argument, ...rest] = process.argv.slice(2);

async function removeMachine(id: string) {
  const removed = await connection.db.transaction(async (tx) => {
    const revoked = await revokeMachineJoin(tx, id);
    const deregistered = await createPostgresMachineRegistry(tx).remove(id);

    return revoked || deregistered;
  });

  const grant = await machineJoinAdmitted(connection.db, id);

  if (grant?.admitted) await waitForMachineAdmission(connection.db, id, false);

  return removed;
}

try {
  if (command === "status") {
    const machines = await registry.list();

    for (const machine of machines) {
      const state = machine.update_required ? "update this machine" : machine.draining ? "draining" : "registered";
      console.log(`${machine.id}  ${machine.address}  ${machine.release}  ${state}  last seen ${machine.last_seen_at.toISOString()}`);
    }

    await reportExportSchedule(connection.db);
  } else if (command === "export-health") {
    await reportExportSchedule(connection.db);
  } else if (command === "remove" && argument && isMachineId(argument) && !rest.length) {
    if (!await removeMachine(argument)) throw new Error("No machine has that ID.");
    console.log(`Removed machine ${argument}.`);
  } else if (command === "check-leave" && rest.length <= 1 && (!rest.length || rest[0] === "--confirm-recovery-kit")) {
    await connection.db.transaction(async (tx) => {
      await lockMachineJoins(tx);
      const machineRegistry = createPostgresMachineRegistry(tx);
      const machines = await machineRegistry.list();
      const current = machineId ?? machines.find(({ address }) => address === argument)?.id;
      const others = machines.filter(({ id }) => id !== current);

      const pending = managedServices.length ? await tx.get(`
        SELECT id FROM machine_joins WHERE revoked_at IS NULL AND expires_at > clock_timestamp()
          AND registered_at IS NULL LIMIT 1
      `) : null;

      if (managedServices.length && (others.length || pending))
        throw new Error("This machine holds installation data that other machines use. Run move-data first.");

      if (!others.some(({ draining }) => !draining) && rest[0] !== "--confirm-recovery-kit")
        throw new Error("This is the last machine. Once you have a current recovery kit, run leave --confirm-recovery-kit.");

      if (current) await machineRegistry.drain(current);
    });
  } else if (command === "leave") {
    if (machineId) await removeMachine(machineId);
  } else {
    throw new Error("Usage: document-extraction leave [--confirm-recovery-kit] or remove-machine <id>");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not update the machine registry.");
  process.exitCode = 1;
} finally {
  await connection.close();
}
