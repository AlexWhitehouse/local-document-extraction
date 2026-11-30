import { moveInstallationData } from "./installationMove";
import { finishInstallationMove } from "./installationMoveFinish";
import { dirname, join, resolve } from "node:path";
import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { createSetupTerminal } from "./installerConfiguration";
import { installationDataBinaries } from "./installationDataBinaries";
import { exportInstallationData } from "./installationExport";
import { askArchivePassphrase, writeInstallationRecoveryKit } from "./installationRecovery";
import { configureExportSchedule } from "./scheduledExportSetup";
import type { Installation } from "./manageInstallation";

export async function installationDataCommand(installation: Installation, command: string, args: string[], moveId?: string) {
  const configuration = readLocalConfiguration();
  const { postgresUrl } = configuration;

  if (!postgresUrl) throw new Error("PostgreSQL must be configured.");

  const schedule = command === "export" && args.length === 1 && args[0] === "schedule";

  if ((command === "export" && !schedule && (args.length !== 2 || args[0] !== "--output" || !args[1])) ||
      (command === "recovery-kit" && args.length)) {
    throw new Error(command === "export"
      ? "Usage: document-extraction export --output FILE | export schedule"
      : "Usage: document-extraction recovery-kit");
  }

  if (command === "move-data" && (args.length > 1 || (args.length === 1 && args[0] !== "--finish"))) {
    throw new Error("Usage: document-extraction move-data [--finish]");
  }

  const terminal = createSetupTerminal();
  const cancellation = new AbortController();
  const abort = () => cancellation.abort(new Error("Installation data operation cancelled."));

  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);

  try {
    if (schedule) {
      await configureExportSchedule(configuration, terminal, `${installation.root}-exports`, () => installationDataBinaries(installation));
    } else if (command === "export") {
      const passphrase = await askArchivePassphrase(terminal, true);
      const binaries = await installationDataBinaries(installation);
      terminal.close();
      await exportInstallationData(configuration, binaries, resolve(args[1]!), passphrase, cancellation.signal);
      terminal.say(`Installation exported to ${resolve(args[1]!)}.`);
    } else if (command === "move-data") {
      if (args[0] === "--finish") await finishInstallationMove(installation, configuration, terminal, cancellation.signal);
      else await moveInstallationData(installation, configuration, terminal, cancellation.signal, moveId);
    } else {
      const database = createPostgresMaintenanceDatabase(postgresUrl);

      try {
        await writeInstallationRecoveryKit({
          db: database.db, prompt: terminal, defaultPath: join(dirname(installation.configFile), "recovery.dxa"),
        });
      } finally {
        await database.close();
      }
    }
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    terminal.close();
  }
}
