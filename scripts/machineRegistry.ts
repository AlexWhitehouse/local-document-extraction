import { parseMachineIdentity, readLocalConfiguration } from "../backend/src/localConfiguration";
import { createPostgresMaintenanceDatabase, withPostgresMachineSessionTermination } from "../backend/src/postgresConnection";
import { lockMachineJoins, machineJoinAdmitted, revokeMachineJoin } from "../backend/src/postgresMachineJoins";
import { createPostgresMachineRegistry } from "../backend/src/postgresMachineRegistry";
import { installationMachineId, settleMachineRelocation } from "../backend/src/installationRelocation";
import { reconcileManagedPostgresAccess } from "../backend/src/managedPostgresAccess";
import { reloadManagedPostgres } from "../backend/src/localManagedServiceResources";
import { waitForMachineAdmission } from "./machineJoinTransport";
import { reportExportSchedule } from "./scheduledInstallationExport";

const { postgresUrl, auth, installationConfigFile, machineId, machineAddress, managedServices, serviceBinaryDirectory, serviceStateDirectory } = readLocalConfiguration();

if (!postgresUrl) throw new Error("PostgreSQL must be configured to manage machines.");

const operatorUrl = new URL(postgresUrl);

operatorUrl.searchParams.set("application_name", "document-extraction-machine-removal");

const connection = createPostgresMaintenanceDatabase(operatorUrl);

const [command, argument, ...rest] = process.argv.slice(2);

function removeMachine(id: string, retireRelocation = false) {
  if (!auth.secret) throw new Error("The installation secret is required to revoke machine sessions.");

  return withPostgresMachineSessionTermination(operatorUrl, auth.secret, async (terminate) => {
    const receipt = await connection.db.get<{ relocation_id: string }>(`
      SELECT relocation_id FROM installation_relocation_receipts c JOIN installation_runtime r ON r.maintenance_id = c.relocation_id
      WHERE c.machine_id = $1 AND c.machine_id <> c.relocation_id AND r.retired_at IS NULL`, id);

    if (receipt && !retireRelocation) {
      throw new Error("This machine is participating in a data move. Fence its access to both service sets, then run remove-machine <id> --confirm-access-revoked on the destination.");
    }

    const removed = await connection.db.transaction(async (tx) => {
      const revoked = await revokeMachineJoin(tx, id);
      const deregistered = await createPostgresMachineRegistry(tx).remove(id);
      const enrolled = await tx.run("UPDATE installation_machine_membership SET retired_at = clock_timestamp() WHERE machine_id = $1 AND retired_at IS NULL", id);

      if (revoked || deregistered || receipt) await tx.run(`
        INSERT INTO installation_machine_membership (machine_id, retired_at) VALUES ($1, clock_timestamp())
        ON CONFLICT (machine_id) DO NOTHING`, id);

      return revoked || deregistered || enrolled || Boolean(receipt);
    });

    const grant = await machineJoinAdmitted(connection.db, id);

    if (grant?.admitted) {
      if (machineAddress && managedServices.includes("postgres")) {
        // The admission task may be paused during cut-over or local shutdown.
        await reconcileManagedPostgresAccess(connection.db, serviceStateDirectory, () => reloadManagedPostgres(serviceStateDirectory));
      }

      await waitForMachineAdmission(connection.db, id, false);
    }

    if (!removed && !await connection.db.get("SELECT 1 FROM installation_machine_membership WHERE machine_id = $1 AND retired_at IS NOT NULL", id)) {
      throw new Error("No machine has that ID.");
    }

    console.log(`Retired machine ${id}. Its registration and any existing join were revoked. It needs a fresh join to return.`);

    if (grant?.admitted) console.log("Managed PostgreSQL admission for this join was updated. Addresses shared with other admitted machines remain allowed.");
    else console.log("No active managed PostgreSQL admission was recorded for this machine.");

    console.log("Shared PostgreSQL credentials, S3 access keys and installation secrets are still valid. Revoke or rotate them separately.");
    const result = await terminate(id);

    console.log(`Closed ${result.terminated} PostgreSQL session(s) tagged with this machine ID. Sessions using older releases or separate clients may have no machine tag.`);

    if (result.remaining) throw new Error(`Could not confirm ${result.remaining} matched PostgreSQL session(s) closed. Check the provider and retry removal.`);

    if (receipt) await settleMachineRelocation(connection.db, id, receipt.relocation_id, true);
  });
}

try {
  if (command === "status") {
    const { compatibility, machines } = await connection.db.transaction(async (tx) => {
      await tx.run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const snapshot = createPostgresMachineRegistry(tx);

      return { compatibility: await snapshot.compatibility(), machines: await snapshot.list() };
    });

    if (compatibility) {
      console.log(`Schema release ${compatibility.schema_release}`);

      if (compatibility.oldest_supported_release) console.log(`Also supports ${compatibility.oldest_supported_release}`);
    }

    const byRelease = new Map<string, typeof machines>();

    for (const machine of machines) {
      const members = byRelease.get(machine.release);

      if (members) members.push(machine);
      else byRelease.set(machine.release, [machine]);
    }

    for (const [release, members] of byRelease) {
      console.log(`${release} (${members.length} ${members.length === 1 ? "machine" : "machines"})`);

      for (const machine of members) {
        const state = machine.update_required ? "update this machine" : machine.draining ? "draining" : "registered";
        console.log(`  ${machine.operator_name ?? machine.id}  ${machine.address}  ${state}  last seen ${machine.last_seen_at.toISOString()}`);
      }
    }

    if (machines.some(({ update_required }) => update_required)) {
      console.log("Warning — machines outside the supported release range fail readiness. Update or remove them.");
    }

    await reportExportSchedule(connection.db, serviceBinaryDirectory);
  } else if (command === "export-health") {
    await reportExportSchedule(connection.db, serviceBinaryDirectory);
  } else if (command === "remove" && argument && (!rest.length || (rest.length === 1 && rest[0] === "--confirm-access-revoked"))) {
    await removeMachine(parseMachineIdentity(argument).id, Boolean(rest.length));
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
    await removeMachine(await installationMachineId(installationConfigFile, machineId));
  } else {
    throw new Error("Usage: document-extraction leave [--confirm-recovery-kit] or remove-machine <id> [--confirm-access-revoked]");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not update the machine registry.");
  process.exitCode = 1;
} finally {
  await connection.close();
}
