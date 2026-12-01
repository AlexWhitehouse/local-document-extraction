import { constants, existsSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ManagedService } from "../backend/src/localConfiguration";
import {
  managedServicePidFile, readManagedServiceProcess,
} from "../backend/src/localManagedServiceResources";
import { hasFilesystemErrorCode } from "../backend/src/localStatePaths";
import { withInstallationFileLock } from "./installationLock";
import { processStatus } from "./recordedProcess";

export function withManagedServicesLock<T>(state: string, action: () => Promise<T>) {
  return withInstallationFileLock(join(state, "services/.management.flock"),
    "Could not acquire the managed services lock. Another service start or stop may be running.", action);
}

function managedServiceStartTime(pid: number) {
  const current = processStatus(pid);

  if (current && !current.exited) return current.startedAt;
}

function runningService(state: string, service: ManagedService) {
  const saved = readManagedServiceProcess(state, service);

  if (!saved) return undefined;
  const current = processStatus(saved.pid);

  if (current && !current.exited && saved.matches(current)) return current;
}

export function managedServiceProcess(state: string, service: ManagedService) {
  return runningService(state, service)?.pid;
}

export async function preparePostgresLocks(state: string, socketLock: string) {
  const saved = readManagedServiceProcess(state, "postgres");

  if (!saved) return;
  const current = processStatus(saved.pid);

  if (!current || (!current.exited && current.startedAt <= saved.startedAt)) return;
  const dataLock = managedServicePidFile(state, "postgres");

  // PostgreSQL accepts its parent's PID as stale. Preserve the cluster lock's
  // shared memory fields so PostgreSQL still checks for surviving backends.
  for (const path of [socketLock, dataLock]) {
    const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW).catch((error) => {
      if (!hasFilesystemErrorCode(error, "ENOENT")) throw error;
    });

    if (!file) continue;

    try {
      const lines = (await file.readFile("utf8")).split("\n");

      if (Number(lines[0]) !== saved.pid || lines[1] !== dirname(dataLock) || Number(lines[2]) !== saved.startedAt) continue;
      lines[0] = String(process.pid);

      const replacement = Buffer.from(lines.join("\n"));
      const { bytesWritten } = await file.write(replacement, 0, replacement.length, 0);

      if (bytesWritten !== replacement.length) throw new Error("Could not prepare the stale PostgreSQL lock for recovery.");
      await file.truncate(replacement.length);
    } finally {
      await file.close();
    }
  }
}

export async function stopManagedServices(state: string, services: readonly ManagedService[] = ["objects", "postgres"]) {
  if (!services.length || !existsSync(join(state, "services"))) return;

  await withManagedServicesLock(state, async () => {
    for (const service of services) {
      const running = runningService(state, service);

      if (!running) continue;
      const { pid, startedAt } = running;

      try {
        process.kill(pid, service === "postgres" ? "SIGINT" : "SIGTERM");
      } catch (error) {
        if (!hasFilesystemErrorCode(error, "ESRCH")) throw error;
      }

      for (let attempt = 0; attempt < 150 && managedServiceStartTime(pid) === startedAt; attempt += 1) await Bun.sleep(200);

      if (managedServiceStartTime(pid) === startedAt) throw new Error(`Graceful shutdown of ${service} is still pending.`);

      if (service === "objects") await rm(managedServicePidFile(state, service), { force: true });
    }
  });
}
