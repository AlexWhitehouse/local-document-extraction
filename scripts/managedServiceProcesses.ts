import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import type { ManagedService } from "../backend/src/localConfiguration";
import { managedServicePidFile, readManagedServiceProcess } from "../backend/src/localManagedServiceResources";

function processStatus(pid: number) {
  const result = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "stat=", "-o", "command="], { encoding: "utf8" });
  const line = result.stdout?.trim();
  const state = line?.split(/\s+/, 1)[0];

  return result.status === 0 && state && !/[ZEX]/.test(state) ? line : undefined;
}

export function managedServiceProcess(state: string, service: ManagedService) {
  const serviceProcess = readManagedServiceProcess(state, service);

  if (!serviceProcess) return undefined;
  const command = processStatus(serviceProcess.pid);

  if (!command) return undefined;

  if (!serviceProcess.matches(command.slice(command.indexOf(" ")).trimStart()))
    throw new Error(`Saved ${service} PID belongs to a different process. Check the service PID file.`);

  return serviceProcess.pid;
}

export async function stopManagedServices(state: string, services: readonly ManagedService[] = ["objects", "postgres"]) {
  for (const service of services) {
    const pid = managedServiceProcess(state, service);

    if (!pid) continue;
    process.kill(pid, service === "postgres" ? "SIGINT" : "SIGTERM");

    for (let attempt = 0; attempt < 150 && processStatus(pid); attempt += 1) await Bun.sleep(200);

    if (processStatus(pid)) throw new Error(`Graceful shutdown of ${service} is still pending.`);

    if (service === "objects") await rm(managedServicePidFile(state, service), { force: true });
  }
}
