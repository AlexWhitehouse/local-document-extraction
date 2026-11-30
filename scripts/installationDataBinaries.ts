import { join } from "node:path";
import type { ManagedService } from "../backend/src/localConfiguration";
import { installManagedBinaries, SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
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
