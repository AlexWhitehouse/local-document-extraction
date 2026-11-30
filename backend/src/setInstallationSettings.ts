import { setInstallationSettings } from "./localInstallationSettings";

try {
  await setInstallationSettings(Bun.argv.slice(2));
  console.info("Saved installation settings. Restart each app process to apply them.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not save installation settings.");
  process.exitCode = 1;
}
