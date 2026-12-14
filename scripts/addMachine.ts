import { installationMachineId } from "../backend/src/installationRelocation";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { isJsonArray, isJsonObject, isString, parseJson } from "../shared/json";
import { readLocalConfiguration, type S3SourceStorageConfiguration } from "../backend/src/localConfiguration";
import { renderInstallerConfiguration, writePrivateFile } from "../backend/src/localConfigurationFile";
import { readInstallationConfiguration, setInstallationSettings } from "../backend/src/localInstallationSettings";
import { addressWithPort, detectedMachineAddress, interfaceAddresses, localMachineAddress } from "../backend/src/machineAddresses";
import { ensureServicesCa } from "../backend/src/managedServiceCertificates";
import { rebindManagedSourceEndpoint } from "../backend/src/localSourceObjectManifest";
import { sourceObjectDestination } from "../backend/src/s3SourceObjectStore";
import { createPostgresMaintenanceDatabase, postgresRoundTrip } from "../backend/src/postgresConnection";
import { issueMachineJoin, revokeMachineJoin } from "../backend/src/postgresMachineJoins";
import { applicationEnvironment, parseInstallation, runServiceCommand, startInstallation, stopApplication, stopInstallation, type Installation } from "./manageInstallation";
import { createSetupTerminal } from "./installerConfiguration";
import { joinPeerAddress, writeJoinFile } from "./machineJoinBundle";
import { withLocalJoinBundle } from "./machineJoinListener";
import { waitForMachineAdmission } from "./machineJoinTransport";

async function releaseTag(installation: Installation) {
  const metadata = Bun.file(join(installation.release, "release.json"));
  const release = await metadata.exists() ? parseJson(await metadata.text()) : null;
  const tag = isJsonObject(release) && isString(release.version) ? release.version : installation.version;

  if (!/^[a-fA-F0-9]{64}$/.test(installation.sha256) || !/^[A-Za-z0-9_.-]+$/.test(tag) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(installation.repo))
    throw new Error("Invalid installation release tag or repository.");

  return tag;
}

async function startJoinListener(installation: Installation) {
  const child = spawn(installation.bun, [
    "--no-env-file", `--env-file=${installation.configFile}`, join(installation.release, "scripts/machineJoinListener.ts"), installation.sha256,
  ], {
    cwd: installation.release, env: applicationEnvironment(installation), detached: true, stdio: ["ignore", "pipe", "ignore"],
  });

  const lines = createInterface({ input: child.stdout });
  const timeout = setTimeout(() => child.kill(), 15_000);

  try {
    const [code] = await Promise.race([
      once(lines, "line"),
      once(lines, "close").then(() => { throw new Error("The join listener could not start. Check that its port is free and any previous code has expired."); }),
      once(child, "error").then(() => { throw new Error("The join listener could not start. Check that its port is free and any previous code has expired."); }),
    ]);

    if (!isString(code) || !/^[A-Za-z0-9_-]+$/.test(code)) throw new Error("The join listener returned an invalid code.");

    return code;
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdout.destroy();
    child.unref();
  }
}

async function rebindManagedBucket(postgresUrl: URL, from: S3SourceStorageConfiguration, to: S3SourceStorageConfiguration) {
  const connection = createPostgresMaintenanceDatabase(postgresUrl);

  try {
    await rebindManagedSourceEndpoint(connection.db, sourceObjectDestination(from), sourceObjectDestination(to));
  } finally {
    await connection.close();
  }
}

async function addMachine(installation: Installation, inherited: string[], file?: string) {
  const configuration = await readInstallationConfiguration();
  const { postgresUrl, managedServices, objectStorage, serviceStateDirectory, machineId, metrics } = configuration;

  if (!postgresUrl || !objectStorage) throw new Error("PostgreSQL and object storage must be configured to add machines.");
  const original = await readFile(installation.configFile, "utf8");
  const detected = detectedMachineAddress();
  const prompt = createSetupTerminal();
  const settings: Record<string, string> = {};
  let peer: string | null = null;
  let publicUrl = "";

  try {
    if (!configuration.auth.baseURL) {
      publicUrl = (await prompt.ask("Public URL of your load balancer")).trim();

      if (!publicUrl) throw new Error("A public URL is required for multiple machines.");
    }

    if (["127.0.0.1", "::1", "localhost"].includes(configuration.host)) {
      settings.HOST = (await prompt.ask(`Load balancer address [${detected}]`)).trim() || detected;

      if (!await localMachineAddress(settings.HOST)) throw new Error("The load balancer address must be available on this machine.");
    }

    for (const { name, address } of interfaceAddresses()) prompt.say(`  ${name}  ${address}`);
    const current = configuration.machineAddress ?? detected;
    const address = (await prompt.ask(`Machine-to-machine address [${current}]`)).trim() || current;
    const bindAddress = await localMachineAddress(address);

    if (!bindAddress || bindAddress === "0.0.0.0" || bindAddress === "::")
      throw new Error("The machine-to-machine address must resolve to a specific local interface.");

    if (managedServices.length && configuration.machineAddress && address !== configuration.machineAddress)
      throw new Error("Existing machines depend on the managed services address. Keep it or move the data services first.");
    settings.DOCUMENT_EXTRACTION_MACHINE_ADDRESS = address;
    settings.DOCUMENT_EXTRACTION_MACHINE_ID = configuration.machineName ?? await installationMachineId(installation.configFile, machineId);

    settings.DOCUMENT_EXTRACTION_METRICS_HOST = bindAddress;

    if (metrics && !metrics.token) {
      settings.DOCUMENT_EXTRACTION_METRICS_TOKEN = randomBytes(32).toString("hex");
      prompt.say("Metrics now require a bearer token. The token is saved in this machine's config.env.");
    }

    if (managedServices.includes("objects")) {
      const endpoint = new URL(objectStorage.endpoint ?? "");
      settings.DOCUMENT_EXTRACTION_S3_ENDPOINT = `https://${addressWithPort(address, endpoint.port)}`;
    }

    if (file && (managedServices.includes("postgres") || configuration.joinedManagedPostgres)) {
      peer = joinPeerAddress((await prompt.ask("New machine's PostgreSQL source IP address")).trim());
    }

    if (managedServices.length) prompt.say("Other machines will use the services on this machine. Restarting them with TLS.");
  } finally {
    prompt.close();
  }

  const latency = await postgresRoundTrip(postgresUrl);

  if (latency > 10) console.warn(`PostgreSQL round trip is ${latency.toFixed(1)} ms. Check the route between this machine and PostgreSQL.`);

  if (publicUrl) await setInstallationSettings([`BETTER_AUTH_URL=${publicUrl}`]);
  const next = renderInstallerConfiguration(original, settings);
  const inheritedNames = new Set(inherited);

  // Bun already loaded the old config into this command's environment.
  // Let children read the edited file with the launcher's original overrides.
  for (const name of Object.keys(process.env)) {
    if (!inheritedNames.has(name)) delete process.env[name];
  }

  if (managedServices.length) await ensureServicesCa(serviceStateDirectory);

  if (next !== original || publicUrl) {
    await stopApplication(installation.root);
    const endpoint = settings.DOCUMENT_EXTRACTION_S3_ENDPOINT;
    const networkStorage = endpoint ? { ...objectStorage, endpoint } : undefined;
    let rebound = false;

    try {
      if (networkStorage) {
        await rebindManagedBucket(postgresUrl, objectStorage, networkStorage);
        rebound = true;
      }

      await stopInstallation(installation.root, serviceStateDirectory, managedServices);
      await writePrivateFile(installation.configFile, next);
      await startInstallation(installation);
    } catch (error) {
      // Restore the original endpoint and destination before restarting the old configuration.
      await stopInstallation(installation.root, serviceStateDirectory, managedServices);
      await writePrivateFile(installation.configFile, original);

      if (rebound && networkStorage) {
        runServiceCommand(installation, "start");
        await rebindManagedBucket(postgresUrl, networkStorage, objectStorage);
      }

      await startInstallation(installation);
      throw error;
    }
  }

  const tag = await releaseTag(installation);

  if (file) {
    const result = spawn(installation.bun, [
      "--no-env-file", `--env-file=${installation.configFile}`, join(installation.release, "scripts/addMachine.ts"),
      installation.root, "[]", "write-file", file, peer ?? "", tag,
    ], { cwd: installation.release, env: applicationEnvironment(installation), stdio: "inherit" });

    const [status] = await once(result, "exit");

    if (status !== 0) throw new Error("Could not write a machine join bundle.");

    return;
  }

  const code = await startJoinListener(installation);
  console.log(`Run this once on the new machine within 30 minutes:\ncurl -fsSL https://github.com/${installation.repo}/releases/download/${tag}/install.sh | bash -s -- --repo ${installation.repo} --version ${tag} --sha256 ${installation.sha256} --join\nJoin code (enter when prompted): ${code}`);
}

async function writeOfflineJoin(installation: Installation, file: string, peer: string | null, tag: string) {
  const { postgresUrl, machineId } = readLocalConfiguration();

  if (!postgresUrl || !machineId) throw new Error("Missing machine join configuration.");
  const secret = randomBytes(32).toString("hex");
  const passphrase = randomBytes(24).toString("base64url");
  const connection = createPostgresMaintenanceDatabase(postgresUrl);

  try {
    const bundle = await withLocalJoinBundle(installation.sha256, connection.db, async (candidate) => {
      await issueMachineJoin(connection.db, { id: candidate.id, kind: "file", issuer: machineId, secret, peer, now: new Date() });

      return candidate;
    });

    try {
      if (peer) await waitForMachineAdmission(connection.db, bundle.id, true);
      await writeJoinFile(file, passphrase, { ...bundle, machineAddress: peer }, secret);
    } catch (error) {
      await revokeMachineJoin(connection.db, bundle.id);
      throw error;
    }

    console.log(`Machine join bundle saved to ${file}. It expires after 24 hours and can be used once.\nPassphrase: ${passphrase}\nUse install.sh --version ${tag} --join-file with this file on the new machine.`);
  } finally {
    await connection.close();
  }
}

try {
  const [root, inherited, flag, file, peer, tag] = process.argv.slice(2);

  if (!root || !inherited) throw new Error("Use the installed document-extraction launcher.");
  const installation = parseInstallation(await readFile(join(root, "installation.json"), "utf8"));

  const inheritedNames = parseJson(inherited);

  if (!isJsonArray(inheritedNames) || !inheritedNames.every(isString)) throw new Error("Invalid launcher environment.");

  if (flag === "write-file" && file && tag) await writeOfflineJoin(installation, file, peer || null, tag);
  else if (!flag || (flag === "--file" && file && !peer)) await addMachine(installation, inheritedNames, file);
  else throw new Error("Usage: document-extraction add-machine [--file PATH]");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not add a machine.");
  process.exitCode = 1;
}
