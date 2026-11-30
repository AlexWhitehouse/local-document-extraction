import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { installationExportTask } from "../backend/src/localScheduledExport";
import { createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { postgresServerMajor, postgresTransferToolDirectory } from "../backend/src/postgresTransferTools";
import { runScheduledExport } from "./scheduledInstallationExport";

const [token, binaries] = process.argv.slice(2);

const configuration = readLocalConfiguration();

const { postgresUrl } = configuration;

if (!postgresUrl || !token || !binaries) throw new Error("A scheduled export requires PostgreSQL, a task claim and the PostgreSQL tools.");

const cancellation = new AbortController();

const abort = () => cancellation.abort(new Error("Scheduled export interrupted."));

process.once("SIGTERM", abort);

process.once("SIGINT", abort);

const connection = createPostgresMaintenanceDatabase(postgresUrl);

try {
  const tools = postgresTransferToolDirectory(binaries, await postgresServerMajor(connection.db));

  if (!tools) throw new Error("Scheduled exports require pg_dump matching the PostgreSQL server major version.");
  await runScheduledExport(connection.db, configuration, {
    taskName: installationExportTask, token, signal: cancellation.signal,
  }, tools);
} finally {
  await connection.close();
}
