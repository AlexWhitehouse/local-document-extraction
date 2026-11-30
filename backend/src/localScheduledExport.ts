import { access, constants, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PostgresDatabase } from "./postgresConnection";
import { postgresServerMajorSql, postgresTransferToolDirectory } from "./postgresTransferTools";
import type { RunScheduledItem } from "./scheduledTaskItem";

export const installationExportTask = "installation-export";

export const exportFolderMarker = (folder: string, id: string) => join(folder, `.document-extraction-${id}`);

export async function exportFolderAvailable(folder: string, id: string) {
  try {
    await access(folder, constants.W_OK | constants.X_OK);

    return await readFile(exportFolderMarker(folder, id), "utf8") === id;
  } catch {
    return false;
  }
}

export function scheduledInstallationExport(db: PostgresDatabase, binaries: string) {
  let checked: { major: number; directory: string | undefined; expiresAt: number } | undefined;
  let installing = false;

  async function provisionTools(major: number) {
    const script = join(import.meta.dir, "../../scripts/installationDataBinaries.ts");

    if (!await Bun.file(script).exists()) return;

    const child = Bun.spawn([process.execPath, "--no-env-file", script, binaries, String(major)], {
      stdin: "ignore", stdout: "inherit", stderr: "inherit", signal: AbortSignal.timeout(7 * 60_000),
    });

    if (await child.exited === 0) checked = undefined;
  }

  return {
    name: installationExportTask,
    intervalMs: null,
    async available() {
      const target = await db.get<{ destination_id: string; local_folder: string | null; major: number }>(`
        SELECT s.destination_id, s.local_folder, ${postgresServerMajorSql} AS major FROM installation_export_schedule s
        JOIN scheduled_tasks t ON t.name = s.task_name
        WHERE t.next_run_at <= clock_timestamp()
          AND (t.claim_expires_at IS NULL OR t.claim_expires_at <= clock_timestamp())
      `);

      if (!target) return false;

      if (target.local_folder && !await exportFolderAvailable(target.local_folder, target.destination_id)) return false;

      if (checked?.major !== target.major || checked.expiresAt <= Date.now()) {
        const directory = postgresTransferToolDirectory(binaries, target.major);
        checked = { major: target.major, directory, expiresAt: Date.now() + 60_000 };

        if (!directory && !installing) {
          installing = true;
          void provisionTools(target.major).catch(() => console.warn("Could not prepare PostgreSQL tools for scheduled exports."))
            .finally(() => { installing = false; });
        }
      }

      return Boolean(checked.directory);
    },
    async run(runItem: RunScheduledItem) {
      await runItem("archive", async (claim) => {
        if (!claim) throw new Error("Scheduled installation exports require a task claim.");

        const script = join(import.meta.dir, "../../scripts/runScheduledInstallationExport.ts");

        const child = Bun.spawn([process.execPath, "--no-env-file", script, claim.token, binaries], {
          stdin: "ignore", stdout: "inherit", stderr: "inherit", signal: claim.signal,
        });

        if (await child.exited !== 0 && !claim.signal.aborted) throw new Error("The scheduled export process failed.");
      });
    },
  };
}
