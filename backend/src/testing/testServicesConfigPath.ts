import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function testServiceConfigurationFile() {
  const explicit = process.env.BACKEND_TEST_SERVICES_CONFIG_FILE;

  if (explicit) return resolve(explicit);
  const repositoryRoot = resolve(import.meta.dir, "../../..");

  const state = process.env.DOCUMENT_EXTRACTION_SERVICE_STATE_DIR?.trim() ||
    process.env.DOCUMENT_EXTRACTION_STATE_DIR?.trim();

  const serviceStateDirectory = resolve(repositoryRoot, state || ".local");
  const local = resolve(serviceStateDirectory, "services/config.env");

  if (existsSync(local) || state) return local;

  // A linked worktree can use the services already running from the main checkout.
  const git = Bun.which("git");

  if (!git) return local;

  const common = Bun.spawnSync([git, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: repositoryRoot, stdout: "pipe", stderr: "ignore",
  });

  if (common.exitCode !== 0) return local;
  const shared = resolve(dirname(common.stdout.toString().trim()), ".local/services/config.env");

  return existsSync(shared) ? shared : local;
}
