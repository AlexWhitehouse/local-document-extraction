import { join } from "node:path";
import type { LocalConfiguration, ManagedService } from "../backend/src/localConfiguration";
import { createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { postgresServerMajor, postgresTransferToolDirectory } from "../backend/src/postgresTransferTools";
import { installManagedBinaries, installPostgresTransferTools, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import type { Installation } from "./manageInstallation";

export async function installationDataBinaries(
  installation: Installation, services: ManagedService[] = ["postgres"], assetsDirectory?: string, releaseUrl?: string,
) {
  const binaries = join(installation.root, "service-binaries");

  const tool = (service: ManagedService) => service === "postgres"
    ? join(binaries, "postgres/bin/pg_dump")
    : join(binaries, "objects/rustfs");

  const missing: ManagedService[] = [];

  for (const service of services) {
    if (!await Bun.file(tool(service)).exists()) missing.push(service);
  }

  if (missing.length) {
    const source = assetsDirectory || releaseUrl
      ? { manifest: join(installation.release, SERVICE_ASSET_MANIFEST), assetsDirectory, releaseUrl }
      : { developmentCache: join(installation.root, "service-downloads") };

    await installManagedBinaries(missing, binaries, source);
  }

  return binaries;
}

async function provisionTransferTools(binaries: string, major: number, source: Parameters<typeof installPostgresTransferTools>[2]) {
  if (postgresTransferToolDirectory(binaries, major)) return;
  await installPostgresTransferTools(major, binaries, source);

  if (!postgresTransferToolDirectory(binaries, major)) {
    throw new Error(`PostgreSQL ${major} client tools could not start.`);
  }
}

export async function prepareScheduledExportTools(
  configuration: LocalConfiguration, assets?: { assetsDirectory?: string; releaseUrl?: string },
) {
  const { postgresUrl, serviceBinaryDirectory } = configuration;

  if (!postgresUrl) throw new Error("PostgreSQL must be configured.");
  const connection = createPostgresMaintenanceDatabase(postgresUrl);

  try {
    const major = await postgresServerMajor(connection.db);

    const source = assets?.assetsDirectory || assets?.releaseUrl
      ? { manifest: join(import.meta.dir, "..", SERVICE_ASSET_MANIFEST), ...assets }
      : { developmentCache: join(serviceBinaryDirectory, "downloads") };

    await provisionTransferTools(serviceBinaryDirectory, major, source);
  } finally {
    await connection.close();
  }
}

if (import.meta.main) {
  const [binaries, version] = process.argv.slice(2);
  const major = Number(version);

  if (!binaries || !Number.isInteger(major) || major < 16) throw new Error("A binary directory and PostgreSQL server major version are required.");
  await provisionTransferTools(binaries, major, { developmentCache: join(binaries, "downloads") });
}
