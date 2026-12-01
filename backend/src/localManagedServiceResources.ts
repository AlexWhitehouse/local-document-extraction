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

export function parseManagedProcessIdentity(line: string) {
  const match = /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line);

  if (!match) return undefined;
  const startedAt = Date.parse(`${match[1]} UTC`) / 1000;

  // A recorded process can still be in the startup gate immediately before exec.
  const command = match[2]!.replace(/^\/bin\/sh -c .*? document-extraction-start /, "");

  if (Number.isFinite(startedAt)) return { startedAt, command };
}

type ProcessIdentity = NonNullable<ReturnType<typeof parseManagedProcessIdentity>>;

export function readManagedServiceProcess(stateDirectory: string, service: ManagedService) {
  try {
    const [firstLine, secondLine, thirdLine] = readFileSync(managedServicePidFile(stateDirectory, service), "utf8").split("\n");
    const pid = Number(firstLine);
    const startedAt = Number(thirdLine || 0);

    if (!Number.isSafeInteger(pid) || pid < 2 || !Number.isSafeInteger(startedAt) || startedAt < 0) return undefined;

    if (service === "postgres") {
      const data = join(stateDirectory, "services/postgres/data");

      if (!startedAt || secondLine !== data) return undefined;

      // PostgreSQL writes its start time after the operating system has spawned it.
      return { pid, startedAt, matches: (identity: ProcessIdentity) => identity.startedAt <= startedAt &&
        identity.command.includes("/bin/postgres ") && identity.command.endsWith(`-D ${data}`) };
    }

    if (!secondLine || !isAbsolute(secondLine) || !secondLine.endsWith("/objects/rustfs")) return undefined;

    return { pid, startedAt, matches: (identity: ProcessIdentity) => (!startedAt || identity.startedAt === startedAt) &&
      identity.command.startsWith(`${secondLine} server `) && identity.command.endsWith(" ./data") };
  } catch {
    return undefined;
  }
}

export function reloadManagedPostgres(stateDirectory: string) {
  const saved = readManagedServiceProcess(stateDirectory, "postgres");

  if (!saved) throw new Error("Managed PostgreSQL is not running.");

  const result = spawnSync("ps", ["-ww", "-p", String(saved.pid), "-o", "lstart=,command="], {
    encoding: "utf8", env: managedProcessEnvironment,
  });

  const identity = parseManagedProcessIdentity(result.stdout?.trim() ?? "");

  if (result.status !== 0 || !identity || !saved.matches(identity)) throw new Error("Managed PostgreSQL process changed.");
  process.kill(saved.pid, "SIGHUP");
}

type ServiceResources = { memoryBytes: number; cpuCores: number };

type ServiceReserve = Record<ManagedService, ServiceResources>;

const exec = promisify(execFile);

const processTable = ["-axww", "-o", "pid=,ppid=,rss=,pcpu=,lstart=,command="];

export const managedProcessEnvironment = { LC_ALL: "C", TZ: "UTC" };

export function createManagedServiceResourceSampler(
  stateDirectory: string,
  services: ManagedService[],
  reserve: ServiceReserve,
) {
  const collect = (output: string) => {
    const processes = output.split("\n").flatMap((line) => {
      const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);

      const identity = row ? parseManagedProcessIdentity(row[5]!) : undefined;

      return row && identity ? [{
        pid: Number(row[1]), parent: Number(row[2]), memoryBytes: Number(row[3]) * 1024,
        cpuCores: Number(row[4]) / 100, ...identity,
      }] : [];
    });

    const resources = { memoryBytes: 0, cpuCores: 0 };
    const byPid = new Map(processes.map((entry) => [entry.pid, entry]));

    for (const service of services) {
      const serviceProcess = readManagedServiceProcess(stateDirectory, service);
      const root = serviceProcess ? byPid.get(serviceProcess.pid) : undefined;

      if (!root || !serviceProcess?.matches(root)) {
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
      ? collect(spawnSync("ps", processTable, { encoding: "utf8", env: managedProcessEnvironment, timeout: 2_000 }).stdout ?? "")
      : collect(""),
    sample: async () => services.length
      ? collect((await exec("ps", processTable, { env: managedProcessEnvironment, timeout: 2_000 }).catch(() => null))?.stdout ?? "")
      : collect(""),
  };
}
