import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { managedProcessEnvironment, parseManagedProcessIdentity } from "../backend/src/localManagedServiceResources";

export function processStatus(pid: number, read = readProcessStatus) {
  const current = read(pid);

  // During exec or exit macOS ps can report only "(bash)" or "(bun)".
  // Recheck argv once, without following the PID to a different process.
  if (!current || current.exited || !/^\([^)]+\)$/.test(current.command)) return current;
  const next = read(pid);

  if (next?.startedAt === current.startedAt) return next;
}

function readProcessStatus(pid: number) {
  const result = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "stat=,lstart=,command="], {
    encoding: "utf8", env: managedProcessEnvironment,
  });

  const line = /^(\S+)\s+(.+)$/.exec(result.stdout?.trim() ?? "");
  const identity = line ? parseManagedProcessIdentity(line[2]!) : undefined;

  if (result.status === 0 && line && identity) return { ...identity, exited: /[ZEX]/.test(line[1]!), pid };
}

export async function spawnRecordedProcess<T>(
  executable: string, args: string[], { cwd, env, log }: { cwd: string; env: NodeJS.ProcessEnv; log: number },
  record: (pid: number, startedAt: number) => Promise<T>,
) {
  // The detached shell exits on EOF if its owner dies before publication. After
  // publication it execs the target in place, preserving the recorded identity.
  const child = spawn("/bin/sh", ["-c", 'IFS= read -r go && [ "$go" = start ] && exec "$@"',
    "document-extraction-start", executable, ...args], { cwd, env, detached: true, stdio: ["pipe", log, log] });

  try {
    await once(child, "spawn");
    const status = child.pid ? processStatus(child.pid) : undefined;

    if (!status || status.exited) throw new Error(`Could not identify the new process: ${executable}`);

    if (!child.stdin) throw new Error("Could not open the process startup gate.");
    const saved = await record(status.pid, status.startedAt);
    await pipeline(["start\n"], child.stdin);
    child.unref();

    return { child, saved };
  } catch (error) {
    child.stdin?.destroy();
    child.kill("SIGTERM");
    child.unref();
    throw error;
  }
}
