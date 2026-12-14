import { join } from "node:path";
import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { renderInstallerConfiguration, writePrivateFile } from "../backend/src/localConfigurationFile";
import { generateInstallationSecrets } from "./installerConfiguration";
import { developmentServicePaths } from "./developmentConfiguration";
import { ensurePrivateStateDirectory } from "../backend/src/localStatePaths";
import { withManagementLock } from "./manageInstallation";
import { installManagedBinaries } from "./managedServiceAssets";
import { requireSupportedPlatform } from "./pdfium";
import { checkServiceConnections, managedServiceSettings, startManagedServices } from "./managedServices";
import { managedServiceProcess, stopManagedServices } from "./managedServiceProcesses";

const { repository, state, directory, configFile } = developmentServicePaths();

const binaries = join(directory, "bin");

try {
  const [command = "start"] = process.argv.slice(2);

  if (!["start", "stop", "status", "doctor"].includes(command))
    throw new Error("Usage: bun run services [start|stop|status|doctor]");

  if (command === "start") {
    requireSupportedPlatform(process.platform, process.arch);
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
      await checkServiceConnections(configuration);
    } else {
      await installManagedBinaries(configuration.managedServices, binaries, {
        developmentCache: join(repository, ".local/service-downloads"),
      });

      await startManagedServices(configuration, binaries);
    }

    console.log(`Development PostgreSQL and RustFS are ready. Configuration: ${configFile}`);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
