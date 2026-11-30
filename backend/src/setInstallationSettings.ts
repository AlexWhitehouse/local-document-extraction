import { setInstallationSettings } from "./localInstallationSettings";

try {
  const { restartRequired } = await setInstallationSettings(Bun.argv.slice(2));
  console.info(restartRequired
    ? "Saved installation settings. Restart each app process to apply them."
    : "Saved installation settings. Running machines apply them automatically.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not save installation settings.");
  process.exitCode = 1;
}
