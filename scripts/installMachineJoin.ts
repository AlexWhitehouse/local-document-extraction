import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installationRelease, machineConfigurationEnvironment, readLocalConfiguration, readMachineIdentity, requireInstallationSecrets } from "../backend/src/localConfiguration";
import { writePrivateFile } from "../backend/src/localConfigurationFile";
import { detectedMachineAddress, localMachineAddress } from "../backend/src/machineAddresses";
import { servicesCaFile } from "../backend/src/managedServiceTrustPath";
import { ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { createPostgresMaintenanceDatabase, postgresRoundTrip } from "../backend/src/postgresConnection";
import { claimMachineJoin } from "../backend/src/postgresMachineJoins";
import { checkS3BucketPolicy } from "../backend/src/s3Client";
import { createSetupTerminal, renderInstallerConfiguration } from "./installerConfiguration";
import { readJoinFile, type JoinBundle } from "./machineJoinBundle";
import { fetchJoinBundle } from "./machineJoinTransport";
import { pendingMachineJoinDirectory } from "./pendingMachineJoin";

async function readOfflineJoin(path: string) {
  const terminal = createSetupTerminal();

  try {
    return await readJoinFile(path, await terminal.ask("Join bundle passphrase", true));
  } finally {
    terminal.close();
  }
}

async function promptJoinCode() {
  const terminal = createSetupTerminal();

  try {
    return (await terminal.ask("Machine join code (hidden)", true)).trim();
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

  const pending = pendingMachineJoinDirectory(state);
  const verification = { ...settings };
  const hasTrust = Boolean(bundle.serviceCa || bundle.postgresCa);

  if (hasTrust) await ensurePrivateStateDirectory(join(pending, "tls"));

  if (bundle.serviceCa) await writeFile(servicesCaFile(pending), bundle.serviceCa, { flag: "wx", mode: 0o600 });

  if (bundle.postgresCa) await writeFile(join(pending, "tls/postgres-provider-ca.pem"), bundle.postgresCa, { flag: "wx", mode: 0o600 });

  if (bundle.databaseTls || bundle.postgresCa) {
    const postgresCa = bundle.databaseTls ? servicesCaFile : (root: string) => join(root, "tls/postgres-provider-ca.pem");
    const url = new URL(bundle.settings.DOCUMENT_EXTRACTION_POSTGRES_URL ?? "");
    url.searchParams.set("sslrootcert", postgresCa(state));
    Object.assign(settings, { DOCUMENT_EXTRACTION_POSTGRES_URL: url.href });
    url.searchParams.set("sslrootcert", postgresCa(pending));
    Object.assign(verification, { DOCUMENT_EXTRACTION_POSTGRES_URL: url.href });
  }

  const example = await readFile(join(import.meta.dir, "../.env.example"), "utf8");
  const stagedConfig = join(pending, "config.env");
  await writePrivateFile(stagedConfig, renderInstallerConfiguration(example, settings), { replaceExisting: false });
  await checkJoin(bundle, verification, pending, offline?.secret);

  if (hasTrust) await rename(join(pending, "tls"), join(state, "tls"));
  await writePrivateFile(config, await readFile(stagedConfig, "utf8"), { replaceExisting: false });
}

try {
  const [config, state, sha256, mode, kind, input] = process.argv.slice(2);

  if (!config || !state || !sha256 || !mode || !kind || (kind !== "online-prompt" && !input))
    throw new Error("Use install.sh --join, --join-code-file or --join-file.");
  let answer: string;

  switch (kind) {
    case "file": answer = input!; break;
    case "online": console.warn("Deprecated: supply the join code through a prompt or a file."); answer = input!; break;
    case "online-file": answer = (await readFile(input!, "utf8")).trim(); break;
    case "online-prompt": answer = await promptJoinCode(); break;
    default: throw new Error("Unknown machine join method.");
  }

  if (!answer) throw new Error("Enter a machine join code.");
  await installJoin(config, state, sha256, mode, kind, answer);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not join the installation.");
  process.exitCode = 1;
}
