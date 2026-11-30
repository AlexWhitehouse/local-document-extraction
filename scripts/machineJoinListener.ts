import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { installationRelease, machineConfigurationEnvironment, readLocalConfiguration } from "../backend/src/localConfiguration";
import { localMachineAddress } from "../backend/src/machineAddresses";
import { writeJoinCertificate } from "../backend/src/managedServiceCertificates";
import { readJoinServicesTrust } from "../backend/src/managedServiceCaRotation";
import { createPostgresMaintenanceDatabase, type PostgresDatabase } from "../backend/src/postgresConnection";
import { buildJoinSettings, parseJoinBundle, type JoinBundle } from "./machineJoinBundle";
import { openJoinListener } from "./machineJoinTransport";

export async function localJoinBundle(sha256: string, db: PostgresDatabase): Promise<JoinBundle> {
  const configuration = readLocalConfiguration();
  const environment = machineConfigurationEnvironment();

  const databaseTls = configuration.managedServices.includes("postgres") || configuration.joinedManagedPostgres;

  const storageTls = configuration.managedServices.includes("objects") || configuration.joinedManagedObjects;
  const serviceCa = databaseTls || storageTls ? await readJoinServicesTrust(db, configuration.stateDirectory) : null;
  const settings = buildJoinSettings(configuration, environment);

  const postgres = new URL(settings.DOCUMENT_EXTRACTION_POSTGRES_URL ?? "");
  const providerCa = !databaseTls && postgres.searchParams.get("sslrootcert");
  const postgresCa = providerCa ? await readFile(providerCa, "utf8") : null;
  postgres.searchParams.delete("sslrootcert");
  settings.DOCUMENT_EXTRACTION_POSTGRES_URL = postgres.href;

  return parseJoinBundle({
    id: crypto.randomUUID(), sha256, release: installationRelease(environment), serviceCa, postgresCa,
    databaseTls, storageTls, machineAddress: null, settings,
  });
}

async function listen() {
  const { stateDirectory, postgresUrl, machineId, machineAddress, joinPort } = readLocalConfiguration();
  const [sha256] = process.argv.slice(2);

  if (!postgresUrl || !machineId || !machineAddress || !sha256) throw new Error("Missing machine join listener configuration.");
  const bindAddress = await localMachineAddress(machineAddress);

  if (!bindAddress) throw new Error("The machine-to-machine address is missing.");
  const stage = await mkdtemp(join(stateDirectory, ".join-tls-"));
  const connection = createPostgresMaintenanceDatabase(postgresUrl);

  try {
    const bundle = await localJoinBundle(sha256, connection.db);
    const { certificate, key } = await writeJoinCertificate(stage, machineAddress);
    await rm(stage, { recursive: true, force: true });

    const { code } = await openJoinListener({
      db: connection.db, bundle, issuer: machineId, address: machineAddress, bindAddress, port: joinPort, certificate, key,
      close: () => { void connection.close(); },
    });

    process.stdout.write(`${code}\n`);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    await connection.close();
    throw error;
  }
}

if (import.meta.main) {
  try {
    await listen();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not open the machine join listener.");
    process.exitCode = 1;
  }
}
