import { resolve, join } from "node:path";
import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { generateInstallationSecrets, renderInstallerConfiguration } from "./installerConfiguration";
import { ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { withManagementLock, writePrivateFile } from "./manageInstallation";
import { installManagedBinaries } from "./managedServiceAssets";
import { managedServiceSettings, startManagedServices } from "./managedServices";
import { managedServiceProcess, stopManagedServices } from "./managedServiceProcesses";
import { checkPostgres } from "../backend/src/postgresConnection";
import { checkS3Bucket } from "../backend/src/s3Client";

const repository = resolve(import.meta.dir, "..");

const state = readLocalConfiguration({
  repositoryRoot: repository,
  environment: { DOCUMENT_EXTRACTION_STATE_DIR: process.env.DOCUMENT_EXTRACTION_STATE_DIR },
}).stateDirectory;

const directory = join(state, "services");

const configFile = join(directory, "config.env");

const binaries = join(directory, "bin");

try {
  const [command = "start"] = process.argv.slice(2);

  if (!["start", "stop", "status", "doctor"].includes(command))
    throw new Error("Usage: bun run services [start|stop|status|doctor]");

  if (command === "start") {
    await ensurePrivateStateDirectory(state, { recursive: true });
    await ensurePrivateStateDirectory(directory);
  }

  await withManagementLock(directory, async () => {
    if (command === "stop") {
      await stopManagedServices(state);
      console.log("Development services stopped.");

      return;
    }

    if (command === "status") {
      for (const service of ["postgres", "objects"] as const) {
        const pid = managedServiceProcess(state, service);
        console.log(pid ? `${service}: running (PID ${pid})` : `${service}: stopped`);

        if (!pid) process.exitCode = 3;
      }

      return;
    }

    if (!(await Bun.file(configFile).exists())) {
      if (command !== "start") throw new Error("Start the development services with bun run services first.");

      const settings = {
        ...(await managedServiceSettings(state, ["postgres", "objects"])),
        ...generateInstallationSecrets(process.env),
        DOCUMENT_EXTRACTION_SERVICE_STATE_DIR: state,
      };

      await writePrivateFile(configFile, renderInstallerConfiguration("", settings));
    }

    process.loadEnvFile(configFile);
    const configuration = readLocalConfiguration();

    if (command === "doctor") {
      if (configuration.postgresUrl) await checkPostgres(configuration.postgresUrl);

      if (configuration.objectStorage) await checkS3Bucket(configuration.objectStorage);
    } else {
      await installManagedBinaries(configuration.managedServices, binaries, {
        developmentCache: join(repository, ".local/service-downloads"),
        rustfsIntelDirectory: process.env.DOCUMENT_EXTRACTION_RUSTFS_INTEL_DIR,
      });

      try {
        await startManagedServices(configuration, binaries);
      } catch (error) {
        await stopManagedServices(state);
        throw error;
      }
    }

    console.log(`Development PostgreSQL and RustFS are ready. Configuration: ${configFile}`);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
