import { readPostgresConfiguration } from "../backend/src/localConfiguration";
import { createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { createPostgresMachineRegistry } from "../backend/src/postgresMachineRegistry";

const { postgresUrl } = readPostgresConfiguration();

if (!postgresUrl) throw new Error("PostgreSQL must be configured to manage machines.");

const connection = createPostgresMaintenanceDatabase(postgresUrl);

const registry = createPostgresMachineRegistry(connection.db);

const [command, id] = process.argv.slice(2);

try {
  if (command === "status") {
    const machines = await registry.list();

    for (const machine of machines) {
      const state = machine.update_required ? "update this machine" : machine.draining ? "draining" : "registered";
      console.log(`${machine.id}  ${machine.address}  ${machine.release}  ${state}  last seen ${machine.last_seen_at.toISOString()}`);
    }
  } else if (command === "remove" && id && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
    if (!await registry.remove(id)) throw new Error("No machine has that ID.");
    console.log(`Removed machine ${id}.`);
  } else {
    throw new Error("Usage: document-extraction remove-machine <id>");
  }
} finally {
  await connection.close();
}
