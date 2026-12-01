import { readFile } from "node:fs/promises";
import { parseInstallation } from "./manageInstallation";
import { installationDataCommand } from "./installationDataCommand";

try {
  const [metadata, command, moveId, ...args] = process.argv.slice(2);

  if (!metadata || !command) throw new Error("Use the installed document-extraction launcher.");

  await installationDataCommand(parseInstallation(await readFile(metadata, "utf8")), command, args, moveId || undefined);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
