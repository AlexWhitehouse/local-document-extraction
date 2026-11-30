import { access, constants, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PostgresDatabase } from "./postgresConnection";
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
  return {
    name: installationExportTask,
    intervalMs: null,
    async available() {
      const target = await db.get<{ destination_id: string; local_folder: string | null }>(`
        SELECT s.destination_id, s.local_folder FROM installation_export_schedule s
        JOIN scheduled_tasks t ON t.name = s.task_name
        WHERE t.next_run_at <= clock_timestamp()
          AND (t.claim_expires_at IS NULL OR t.claim_expires_at <= clock_timestamp())
      `);

      if (!target) return false;

      try {
        await access(join(binaries, "postgres/bin/pg_dump"), constants.X_OK);
      } catch {
        return false;
      }

      return !target.local_folder || await exportFolderAvailable(target.local_folder, target.destination_id);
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
