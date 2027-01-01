import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installationMachineId } from "../backend/src/installationRelocation";
import { canonicalInstallationPath } from "./installationDirectories";
import { runningInstallation, stopApplication, withManagementLock, type Installation } from "./manageInstallation";
import { pendingMachineJoinDirectory } from "./pendingMachineJoin";
import { processStatus } from "./recordedProcess";
import { createWaitFor } from "../backend/src/testing/waitFor";

const waitFor = createWaitFor({
  timeoutMs: 5_000,
  intervalMs: 20,
  now: () => performance.now(),
  timeoutMessage: () => "Timed out waiting for the installer fixture.",
});

async function fixture(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "installer-operations-"));

  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function launcherFixture(directory: string) {
  const root = join(directory, "app");
  const release = join(root, "release");

  const installation: Installation = {
    root, release, bun: process.execPath, configFile: join(directory, "config.env"), state: join(directory, "state"),
    repo: "fixture/fixture", version: "fixture", sha256: "0".repeat(64),
  };

  await mkdir(join(release, "scripts"), { recursive: true });
  await mkdir(join(release, "backend/src"), { recursive: true });
  await writeFile(installation.configFile, "HOST=127.0.0.1\nPORT=0\n");
  await writeFile(join(root, "installation.json"), JSON.stringify(installation));

  return { ...installation, command: [process.execPath, "--no-env-file", join(import.meta.dir, "manageInstallation.ts"), root] };
}

test("a configured runtime machine ID works without write access to its sidecar path", async () => {
  await fixture(async (directory) => {
    const configFile = join(directory, "config.env");
    const id = crypto.randomUUID();
    await mkdir(`${configFile}.machine-id`);

    expect(await installationMachineId(configFile, id)).toBe(id);
    expect(await installationMachineId(join(directory, "no-sidecar.env"), id)).toBe(id);
    expect(await Bun.file(join(directory, "no-sidecar.env.machine-id")).exists()).toBe(false);
  });
});

test("AWS bootstrap uses separate account and state directories and installs a checksum-verified root download", async () => {
  const template = await readFile(join(import.meta.dir, "../deploy/aws-launch-template.yaml"), "utf8");
  const home = /--home-dir (\S+)/.exec(template)?.[1];
  const state = /--state-dir (\S+)/.exec(template)?.[1];
  expect(home).toBeTruthy();
  expect(state).toBeTruthy();
  expect(home).not.toBe(state);
  expect(template).toContain("unit=$(mktemp /run/");
  const download = template.indexOf("raw.githubusercontent.com/");
  const verify = template.indexOf("'${SystemdUnitSha256}' \"$unit\" | sha256sum --check");
  const install = template.indexOf('install -m 0644 -o root -g root "$unit" /etc/systemd/system/document-extraction.service');
  expect(download).toBeGreaterThanOrEqual(0);
  expect(verify).toBeGreaterThan(download);
  expect(install).toBeGreaterThan(verify);
  expect(template.indexOf("runuser -u document-extraction")).toBeGreaterThan(install);
});

test("installed export and recovery-kit commands resolve paths from the caller's directory", async () => {
  await fixture(async (directory) => {
    const { command, release } = await launcherFixture(directory);
    const caller = join(directory, "caller with spaces");
    await mkdir(caller);
    const callerPath = await canonicalInstallationPath(caller);
    await writeFile(join(release, "scripts/runInstallationDataCommand.ts"), `
      console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(5) }));
    `);

    const cases: [string[], string[]][] = [
      [["export", "--output", "backup.dxa"], ["--output", join(callerPath, "backup.dxa")]],
      [["export", "schedule"], ["schedule"]],
      [["recovery-kit"], []],
    ];

    for (const [args, childArgs] of cases) {
      const child = Bun.spawnSync([...command, ...args], { cwd: caller });
      expect(child.exitCode).toBe(0);
      expect(JSON.parse(child.stdout.toString())).toEqual({ cwd: callerPath, args: childArgs });
    }
  });
}, 15_000);

test("SIGKILL releases the installation lock and closes the child process gate before publication", async () => {
  await fixture(async (directory) => {
    const gate = join(directory, "gate");
    const ran = join(directory, "target-ran");
    const script = join(directory, "crash.ts");
    await mkdir(join(directory, "management.lock"));
    await writeFile(script, `
      import { withManagementLock } from ${JSON.stringify(join(import.meta.dir, "manageInstallation.ts"))};
      import { spawnRecordedProcess } from ${JSON.stringify(join(import.meta.dir, "recordedProcess.ts"))};
      await withManagementLock(import.meta.dir, async () => {
        await spawnRecordedProcess(process.execPath, ["--no-env-file", "-e", ${JSON.stringify(`await Bun.write(${JSON.stringify(ran)}, "started")`)}],
          { cwd: import.meta.dir, env: process.env, log: 1 }, async (pid) => {
            await Bun.write(${JSON.stringify(gate)}, String(pid));
            await new Promise(() => {});
          });
      });
    `);
    const owner = Bun.spawn([process.execPath, "--no-env-file", script], { stdout: "ignore", stderr: "inherit" });

    try {
      await waitFor(() => Bun.file(gate).exists());
      const pid = Number(await readFile(gate, "utf8"));
      expect(processStatus(pid)?.exited).toBe(false);
      await expect(withManagementLock(directory, async () => undefined)).rejects.toThrow("installation lock");
      owner.kill("SIGKILL");
      await owner.exited;
      await expect(withManagementLock(directory, async () => "acquired")).resolves.toBe("acquired");
      await waitFor(() => processStatus(pid)?.exited !== false);
      expect(await Bun.file(ran).exists()).toBe(false);
    } finally {
      owner.kill("SIGKILL");
      await owner.exited;
    }
  });
});

test("process status rechecks a bare process name during exec and exit without following a reused PID", () => {
  const gate = { pid: 123, startedAt: 100, exited: false, command: "(bash)" };
  const server = { ...gate, command: "bun /app/backend/src/server.ts" };
  const exiting = { ...gate, command: "(bun)" };

  function observe(first: typeof gate, next: typeof gate | undefined) {
    const samples = [first, next];

    return processStatus(first.pid, () => samples.shift());
  }

  expect(observe(gate, server)).toEqual(server);
  expect(observe(exiting, undefined)).toBeUndefined();
  expect(observe(gate, { ...server, startedAt: 101 })).toBeUndefined();
  expect(observe(gate, gate)).toEqual(gate);
  expect(observe({ ...gate, command: "bun /other.ts" }, server)?.command).toBe("bun /other.ts");
});

test("a live PID with the recorded start time and a different server is refused", async () => {
  await fixture(async (root) => {
    const pid = process.pid;
    const startedAt = processStatus(pid)?.startedAt;
    expect(startedAt).toBeDefined();
    await writeFile(join(root, "running.json"), JSON.stringify({ pid, startedAt, server: join(root, "other.ts") }));

    await expect(runningInstallation(root)).rejects.toThrow(
      "Saved process ID belongs to a different process; refusing to signal it. Inspect running.json.",
    );
  });
});

test("a second launcher adopts the process recorded before the first launcher died waiting for readiness", async () => {
  await fixture(async (directory) => {
    const { root, release, command } = await launcherFixture(directory);
    const entered = join(directory, "server-entered");
    const resume = join(directory, "resume");
    await writeFile(join(release, "backend/src/checkConfiguration.ts"), "");
    await writeFile(join(release, "scripts/managedServices.ts"), "");
    await writeFile(join(release, "backend/src/server.ts"), `
      await Bun.write(${JSON.stringify(entered)}, String(process.pid));
      while (!await Bun.file(${JSON.stringify(resume)}).exists()) await Bun.sleep(20);
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
        return new URL(request.url).pathname === "/v1/health" ? Response.json({ ok: true, service: "document-extraction-api" }) :
          new Response('<div id="root"></div>', { headers: { "content-type": "text/html" } });
      }});
      console.log("LOCAL_RUNTIME_READY " + JSON.stringify({ origin: server.url.origin }));
    `);
    const owner = Bun.spawn([...command, "start"], { stdout: "ignore", stderr: "inherit" });

    try {
      await waitFor(() => Bun.file(entered).exists());
      const pid = Number(await readFile(entered, "utf8"));
      const pending = await runningInstallation(root);
      expect(pending?.pid).toBe(pid);
      expect(pending?.startedAt).toBe(processStatus(pid)?.startedAt);
      expect(pending?.origin).toBeUndefined();
      owner.kill("SIGKILL");
      await owner.exited;
      await writeFile(resume, "resume");
      const retry = Bun.spawnSync([...command, "start"], { timeout: 8_000 });
      expect(retry.stderr.toString()).toBe("");
      expect(retry.exitCode).toBe(0);
      expect(retry.stdout.toString()).toContain("Application ready:");
      expect(await runningInstallation(root)).toMatchObject({ pid, startedAt: pending?.startedAt, origin: expect.any(String) });
    } finally {
      owner.kill("SIGKILL");
      await owner.exited;
      await stopApplication(root);
    }
  });
}, 15_000);

test("a pending join gets explicit recovery instructions before a rerun can use its grant", async () => {
  await fixture(async (directory) => {
    const { root, state } = await launcherFixture(directory);
    const pending = pendingMachineJoinDirectory(state);
    await mkdir(pending, { recursive: true });
    await writeFile(join(pending, "config.env"), "staged private config");

    const child = Bun.spawnSync([
      process.execPath, "--no-env-file", join(import.meta.dir, "installApplication.ts"), "--source", import.meta.dir,
      "--install-dir", root, "--config-dir", join(directory, "config"), "--state-dir", state, "--join", "unused-join-code",
    ]);

    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain("An interrupted machine join was recorded at");
    expect(child.stderr.toString()).toContain("Request a fresh join code or bundle");
    expect(child.stderr.toString()).toContain(`--state-dir '${await canonicalInstallationPath(state)}-retry'`);
    expect(child.stderr.toString()).not.toContain("unused-join-code");
    expect(await readFile(join(pending, "config.env"), "utf8")).toBe("staged private config");
  });
});
