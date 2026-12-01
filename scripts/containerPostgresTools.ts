import { chmod } from "node:fs/promises";
import { postgresTransferToolDirectory } from "../backend/src/postgresTransferTools";
import { bundledPostgresTransferMajors, installPostgresTransferTools } from "./managedServiceAssets";

const [binaries, cache] = process.argv.slice(2);

if (!binaries || !cache) throw new Error("Specify the PostgreSQL client destination and download cache.");

for (const major of bundledPostgresTransferMajors()) {
  await installPostgresTransferTools(major, binaries, { developmentCache: cache });

  if (!postgresTransferToolDirectory(binaries, major)) throw new Error(`PostgreSQL ${major} client tools could not start.`);
}

await chmod(binaries, 0o755);
