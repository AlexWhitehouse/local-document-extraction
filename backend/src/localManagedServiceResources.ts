import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { ManagedService } from "./localConfiguration";

export function managedServicePidFile(stateDirectory: string, service: ManagedService) {
  return service === "postgres"
    ? join(stateDirectory, "services/postgres/data/postmaster.pid")
    : join(stateDirectory, "services/objects/rustfs.pid");
}

export function readManagedServiceProcess(stateDirectory: string, service: ManagedService) {
  try {
    const [firstLine, secondLine] = readFileSync(managedServicePidFile(stateDirectory, service), "utf8").split("\n");
    const pid = Number(firstLine);

    if (!Number.isSafeInteger(pid) || pid < 2) return undefined;

    if (service === "postgres") {
      const data = join(stateDirectory, "services/postgres/data");

      return { pid, matches: (command: string) => command.includes("/bin/postgres ") && command.endsWith(`-D ${data}`) };
    }

    if (!secondLine || !isAbsolute(secondLine) || !secondLine.endsWith("/objects/rustfs")) return undefined;

    return { pid, matches: (command: string) => command.startsWith(`${secondLine} server `) && command.endsWith(" ./data") };
  } catch {
    return undefined;
  }
}

type ServiceResources = { memoryBytes: number; cpuCores: number };

type ServiceReserve = Record<ManagedService, ServiceResources>;

const exec = promisify(execFile);

const processTable = ["-axww", "-o", "pid=,ppid=,rss=,pcpu=,command="];

export function createManagedServiceResourceSampler(
  stateDirectory: string,
  services: ManagedService[],
  reserve: ServiceReserve,
) {
  const collect = (output: string) => {
    const processes = output.split("\n").flatMap((line) => {
      const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);

      return row ? [{
        pid: Number(row[1]), parent: Number(row[2]), memoryBytes: Number(row[3]) * 1024,
        cpuCores: Number(row[4]) / 100, command: row[5]!,
      }] : [];
    });

    const resources = { memoryBytes: 0, cpuCores: 0 };
    const byPid = new Map(processes.map((entry) => [entry.pid, entry]));

    for (const service of services) {
      const serviceProcess = readManagedServiceProcess(stateDirectory, service);
      const root = serviceProcess ? byPid.get(serviceProcess.pid) : undefined;

      if (!root || !serviceProcess?.matches(root.command)) {
        resources.memoryBytes += reserve[service].memoryBytes;
        resources.cpuCores += reserve[service].cpuCores;
        continue;
      }

      for (const entry of processes) {
        // PostgreSQL's worker and client processes are children of the postmaster.
        if (entry.pid !== root.pid && entry.parent !== root.pid) continue;
        resources.memoryBytes += entry.memoryBytes;
        resources.cpuCores += entry.cpuCores;
      }
    }

    return resources;
  };

  return {
    initial: () => services.length
      ? collect(spawnSync("ps", processTable, { encoding: "utf8", timeout: 2_000 }).stdout ?? "")
      : collect(""),
    sample: async () => services.length
      ? collect((await exec("ps", processTable, { timeout: 2_000 }).catch(() => null))?.stdout ?? "")
      : collect(""),
  };
}
