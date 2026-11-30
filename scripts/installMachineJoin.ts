import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { installationRelease, machineConfigurationEnvironment, readLocalConfiguration, readMachineIdentity, requireInstallationSecrets } from "../backend/src/localConfiguration";
import { detectedMachineAddress, localMachineAddress } from "../backend/src/machineAddresses";
import { servicesCaFile } from "../backend/src/managedServiceTrustPath";
import { ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { createPostgresMaintenanceDatabase, postgresRoundTrip } from "../backend/src/postgresConnection";
import { claimMachineJoin } from "../backend/src/postgresMachineJoins";
import { checkS3BucketPolicy } from "../backend/src/s3Client";
import { createSetupTerminal, renderInstallerConfiguration } from "./installerConfiguration";
import { readJoinFile, type JoinBundle } from "./machineJoinBundle";
import { fetchJoinBundle } from "./machineJoinTransport";

async function readOfflineJoin(path: string) {
  const terminal = createSetupTerminal();

  try {
    return await readJoinFile(path, await terminal.ask("Join bundle passphrase", true));
  } finally {
    terminal.close();
  }
}

async function checkJoin(bundle: JoinBundle, settings: Record<string, string>, state: string, secret: string | undefined) {
  const configuration = readLocalConfiguration({ environment: { ...settings, DOCUMENT_EXTRACTION_STATE_DIR: state } });
  requireInstallationSecrets(configuration);
  const { postgresUrl, objectStorage } = configuration;

  if (!postgresUrl || !objectStorage) throw new Error("The machine join bundle is missing its service settings.");
  const connection = createPostgresMaintenanceDatabase(postgresUrl);

  try {
    const database = await connection.db.get<{ release_supported: boolean; maintenance: boolean }>(
      `SELECT ($1 IN (schema_release, oldest_supported_release)) IS TRUE AS release_supported, maintenance
       FROM installation_runtime WHERE singleton`,
      bundle.release,
    ).catch(() => { throw new Error("Could not check the installation schema. Check PostgreSQL connectivity and credentials."); });

    if (!database?.release_supported || database.maintenance)
      throw new Error("The installation schema is unavailable for this release. Use a fresh join from an updated machine.");

    const grant = await connection.db.get<{ accepted: boolean }>(
      `SELECT revoked_at IS NULL AND expires_at > clock_timestamp() AND
          ((kind = 'online' AND used_at IS NOT NULL) OR (kind = 'file' AND used_at IS NULL)) AS accepted
       FROM machine_joins WHERE id = $1`, bundle.id,
    );

    if (!grant?.accepted) throw new Error("This machine join expired, was used, or was revoked.");
    const latency = await postgresRoundTrip(postgresUrl);
    await checkS3BucketPolicy(objectStorage);

    if (latency > 10) console.warn(`PostgreSQL round trip is ${latency.toFixed(1)} ms. Check the route between this machine and PostgreSQL.`);

    if (!await claimMachineJoin(connection.db, bundle.id, configuration.machineId ?? bundle.id, secret))
      throw new Error("This machine join expired, was used, or was revoked.");
  } finally {
    await connection.close();
  }
}

async function installJoin(config: string, state: string, sha256: string, mode: string, kind: string, input: string) {
  const identity = readMachineIdentity();
  const offline = kind === "file" ? await readOfflineJoin(input) : undefined;
  const bundle = offline?.bundle ?? await fetchJoinBundle(input);

  if (bundle.sha256.toLowerCase() !== sha256.toLowerCase() || bundle.release !== installationRelease(machineConfigurationEnvironment()))
    throw new Error("This join requires the issuing machine's exact application release.");

  if (bundle.serviceCa) {
    const ca = servicesCaFile(state);
    await ensurePrivateStateDirectory(dirname(ca));
    await writeFile(ca, bundle.serviceCa, { flag: "wx", mode: 0o600 });

  }

  if (bundle.databaseTls || bundle.postgresCa) {
    const postgresCa = bundle.databaseTls ? servicesCaFile(state) : join(state, "tls/postgres-provider-ca.pem");

    if (bundle.postgresCa) {
      await ensurePrivateStateDirectory(dirname(postgresCa));
      await writeFile(postgresCa, bundle.postgresCa, { flag: "wx", mode: 0o600 });
    }

    const url = new URL(bundle.settings.DOCUMENT_EXTRACTION_POSTGRES_URL ?? "");
    url.searchParams.set("sslrootcert", postgresCa);
    bundle.settings.DOCUMENT_EXTRACTION_POSTGRES_URL = url.href;
  }

  const detected = detectedMachineAddress();
  let host = detected;

  if (mode === "interactive" || (mode === "auto" && process.stdin.isTTY && process.stdout.isTTY)) {
    const terminal = createSetupTerminal();

    try {
      host = (await terminal.ask(`Load balancer address [${detected}]`)).trim() || detected;
    } finally {
      terminal.close();
    }
  }

  if (!await localMachineAddress(host)) throw new Error("The load balancer address must be available on this machine.");
  const machineAddress = bundle.machineAddress ?? detected;

  if (!await localMachineAddress(machineAddress)) throw new Error("The machine-to-machine address is missing on this machine.");

  const settings = {
    ...bundle.settings,
    HOST: host,
    PORT: String(readLocalConfiguration().port),
    DOCUMENT_EXTRACTION_MACHINE_ID: identity?.name ?? identity?.id ?? bundle.id,
    DOCUMENT_EXTRACTION_MACHINE_ADDRESS: machineAddress,
    DOCUMENT_EXTRACTION_MANAGED_SERVICES: "",
    DOCUMENT_EXTRACTION_JOINED_MANAGED_POSTGRES: String(bundle.databaseTls),
    DOCUMENT_EXTRACTION_JOINED_MANAGED_OBJECTS: String(bundle.storageTls),
  };

  await checkJoin(bundle, settings, state, offline?.secret);
  const example = await readFile(join(import.meta.dir, "../.env.example"), "utf8");
  await writeFile(config, renderInstallerConfiguration(example, settings), { flag: "wx", mode: 0o600 });
}

try {
  const [config, state, sha256, mode, kind, input] = process.argv.slice(2);

  if (!config || !state || !sha256 || !mode || (kind !== "file" && kind !== "online") || !input)
    throw new Error("Use install.sh --join or --join-file.");
  await installJoin(config, state, sha256, mode, kind, input);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not join the installation.");
  process.exitCode = 1;
}
