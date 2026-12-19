import { createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { beforeAll, expect, test } from "bun:test";
import { parseConfigurationValues } from "../backend/src/localConfigurationFile";
import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { ensureS3Bucket } from "../backend/src/s3Client";
import { postgresServerMajor, postgresTransferToolDirectory } from "../backend/src/postgresTransferTools";
import { installationObjectStore } from "./installationObjects";
import { saveExportSchedule } from "./scheduledInstallationExport";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { joinPaths, passed, printedJoinCode, testJoinPort, useInstallerRelease } from "./installerTestSupport";

const installer = useInstallerRelease({ systemPath: true });

const { command, joinInstallArgs, joinTerminal } = installer;

let temporary: string;

beforeAll(() => {
  temporary = installer.temporary;
});

test("with external services, a joined peer can back up and issue a join after its issuer leaves", async () => {
  const fixture = join(temporary, "external-machine-join");
  const provider = joinPaths(fixture, "providers");
  const first = joinPaths(fixture, "first");
  const second = joinPaths(fixture, "second");
  const third = joinPaths(fixture, "third");

  try {
    passed(await command(joinInstallArgs(provider, ["--non-interactive"])));
    const providerConfig = parseConfigurationValues(await readFile(join(provider.config, "config.env"), "utf8"));

    const external = Object.fromEntries(Object.entries(providerConfig).filter(([key]) =>
      key.startsWith("DOCUMENT_EXTRACTION_S3_") ||
      ["DOCUMENT_EXTRACTION_POSTGRES_URL", "BETTER_AUTH_SECRET", "MODEL_CREDENTIAL_KEY"].includes(key),
    ));

    passed(await command(joinInstallArgs(first, ["--non-interactive"]), { ...external, DOCUMENT_EXTRACTION_MACHINE_ID: "issuing-machine" }));
    const firstSettings = parseConfigurationValues(await readFile(join(first.config, "config.env"), "utf8"));
    expect(firstSettings.DOCUMENT_EXTRACTION_MACHINE_ID).toBe("issuing-machine");
    passed(await command([first.launcher, "remove-machine", providerConfig.DOCUMENT_EXTRACTION_MACHINE_ID!]));
    const loopback = ["Machine-to-machine address [", "127.0.0.1\n"] satisfies [string, string];
    const loadBalancer = ["Load balancer address [", "127.0.0.1\n"] satisfies [string, string];

    const invitation = await joinTerminal([first.launcher, "add-machine"], [
      ["Public URL of your load balancer: ", "https://documents.example.test\n"], loadBalancer, loopback,
    ], await testJoinPort());

    passed(invitation);
    const codeFile = join(fixture, "join-code");
    await writeFile(codeFile, printedJoinCode(invitation.output), { mode: 0o600 });
    passed(await command(joinInstallArgs(second, ["--non-interactive", "--join-code-file", codeFile]), {
      DOCUMENT_EXTRACTION_LISTEN_ADDRESS: "127.0.0.1", DOCUMENT_EXTRACTION_MACHINE_ID: "mac-studio",
    }));
    const secondSettings = parseConfigurationValues(await readFile(join(second.config, "config.env"), "utf8"));
    expect(secondSettings.DOCUMENT_EXTRACTION_MACHINE_ID).toBe("mac-studio");
    const status = await command([first.launcher, "status"]);
    passed(status);
    expect(status.output).toMatch(/mac-studio\s+http:\/\//);
    passed(await command([second.launcher, "stop"]));

    const foreground = await joinTerminal([second.launcher, "run"], [["LOCAL_RUNTIME_READY ", "\x03"]], {
      DOCUMENT_EXTRACTION_MACHINE_ID: "invalid/override",
    });

    passed(foreground);
    expect(foreground.answered).toBe(1);
    passed(await command([second.launcher, "start"]));
    const installation = readLocalConfiguration({ environment: firstSettings });
    const { postgresUrl, objectStorage } = installation;

    if (!postgresUrl || !objectStorage) throw new Error("The external join fixture is incomplete.");
    const connection = createPostgresMaintenanceDatabase(postgresUrl);

    try {
      const peerBinaries = join(second.root, "service-binaries");
      const major = await postgresServerMajor(connection.db);
      expect(postgresTransferToolDirectory(peerBinaries, major)).toBe(join(peerBinaries, `postgres-${major}`, "bin"));
      const bucket = { ...objectStorage, bucket: "joined-peer-backups" };
      await ensureS3Bucket(bucket);
      await saveExportSchedule(installation, {
        target: { bucket }, intervalSeconds: 60, firstRun: new Date(Date.now() + 60_000), retain: 1,
        passphrase: "joined peer backup fixture",
      });
      passed(await command([first.launcher, "leave"]));
      await connection.db.run("UPDATE scheduled_tasks SET next_run_at = clock_timestamp() WHERE name = 'installation-export'");
      const deadline = Date.now() + 20_000;

      while (Date.now() < deadline && !await connection.db.get("SELECT 1 FROM installation_export_schedule WHERE last_success_at IS NOT NULL")) {
        await Bun.sleep(100);
      }

      expect(await connection.db.get("SELECT 1 FROM installation_export_schedule WHERE last_success_at IS NOT NULL")).not.toBeNull();
      const backupStore = installationObjectStore(bucket);
      const backup = await backupStore.list("document-extraction-exports/").next();
      expect(backup.done).toBe(false);

      if (backup.done) throw new Error("The scheduled export did not publish an archive.");

      const completed = await connection.db.get<{ destination_id: string; last_success_at: Date }>(
        "SELECT destination_id, last_success_at FROM installation_export_schedule",
      );

      if (!completed) throw new Error("The scheduled export was not recorded.");
      const due = new Date(Date.now() - 1_000);
      const id = completed.destination_id;
      const damaged = `document-extraction-exports/${id}/document-extraction-${id}-${due.toISOString().replaceAll(":", "-")}.dxa`;
      const bytes = await backupStore.bytes(backup.value.key);
      await backupStore.put({ key: damaged, file: new Blob([bytes.slice(0, -1)]), mimeType: "application/octet-stream" });
      await connection.db.run("UPDATE scheduled_tasks SET next_run_at = $1 WHERE name = 'installation-export'", due);
      const failureDeadline = Date.now() + 20_000;

      while (Date.now() < failureDeadline && !await connection.db.get("SELECT 1 FROM installation_export_schedule WHERE last_run_failed")) {
        await Bun.sleep(100);
      }

      expect(await connection.db.get("SELECT last_success_at, last_run_failed FROM installation_export_schedule")).toEqual({
        last_success_at: completed.last_success_at, last_run_failed: true,
      });
      expect(await backupStore.bytes(backup.value.key)).toEqual(bytes);
      const client = join(peerBinaries, `postgres-${major}`);
      await rename(client, `${client}-offline`);

      try {
        const unavailable = await command([second.launcher, "status"]);
        passed(unavailable);
        expect(unavailable.output).toContain(`this machine cannot run scheduled exports without PostgreSQL ${major} client tools`);
      } finally {
        await rename(`${client}-offline`, client);
      }
    } finally {
      await connection.close();
    }

    const next = await joinTerminal([second.launcher, "add-machine"], [loopback], await testJoinPort());
    passed(next);
    passed(await command(joinInstallArgs(third, ["--non-interactive", "--join", printedJoinCode(next.output)])));
    expect(await Bun.file(join(third.state, "tls/services-ca.pem")).exists()).toBe(false);
    const running = JSON.parse(await readFile(join(third.root, "running.json"), "utf8"));
    expect((await fetch(`${running.origin}/v1/ready`)).status).toBe(200);
  } finally {
    for (const machine of [third, second, first, provider]) {
      if (await Bun.file(machine.launcher).exists()) await command([machine.launcher, "stop"]);
    }
  }
}, 180_000);
