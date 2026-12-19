import { isJsonObject, isString, parseJson } from "../shared/json";
import { createPostgresMaintenanceDatabase } from "../backend/src/postgresConnection";
import { beforeAll, expect, test } from "bun:test";
import { parseConfigurationValues } from "../backend/src/localConfigurationFile";
import { detectedMachineAddress } from "../backend/src/machineAddresses";
import { serviceCertificateFiles } from "../backend/src/managedServiceCertificates";
import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { installationObjectStore } from "./installationObjects";
import { withPreparedInstallationExport } from "./installationExport";
import { rollBackPostgresUpgradeSwitch, switchPostgresUpgrade } from "./postgresUpgradeSwitch";
import { SERVICE_ASSET_MANIFEST } from "./managedServiceAssets";
import { mkdir, readFile, readdir, realpath, rename, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { joinPaths, passed, printedJoinCode, repository, testJoinPort, useInstallerRelease } from "./installerTestSupport";

const installer = useInstallerRelease({ systemPath: true });

const { command, joinInstallArgs, joinTerminal } = installer;

let temporary: string;

let archive: string;

let checksum: string;

let installerScript: string;

beforeAll(() => {
  ({ temporary, archive, checksum, installerScript } = installer);
});

async function previousPostgresRelease(fixture: string) {
  const targets = [
    ["darwin-arm64", "aarch64-apple-darwin", "86456c0ed99d2466524eaa074db6580cf7d748b91042e252c83eaca9a9d216e7"],
    ["linux-arm64", "aarch64-unknown-linux-gnu", "6fcf45163aa044fe58597885b0e27c4b1614c53ad088d4d0ebbbfdf5df510eaf"],
    ["linux-x64", "x86_64-unknown-linux-gnu", "53ca01952cb581145e4fb16b6b3b675da345a82879f350707b9f65863a0642f4"],
  ] as const;

  const platform = `${process.platform}-${process.arch}`;
  const target = targets.find(([name]) => name === platform);

  if (!target) throw new Error(`No previous PostgreSQL release asset for ${platform}`);
  const [, suffix, digest] = target;
  const previousAsset = `postgresql-18.7.0-${suffix}.tar.gz`;
  const cached = join(repository, ".local", "service-downloads", previousAsset);
  const asset = join(fixture, previousAsset);
  const source = join(fixture, "source");
  await mkdir(source, { recursive: true });

  if (await Bun.file(cached).exists()) await symlink(cached, asset);
  else passed(await command(["curl", "-fsSL", "--retry", "2", "--max-time", "120",
    `https://github.com/theseus-rs/postgresql-binaries/releases/download/18.7.0/${previousAsset}`, "-o", asset]));

  passed(await command(["tar", "-xzf", archive, "-C", source]));
  const manifest = join(source, SERVICE_ASSET_MANIFEST);
  const checksums = parseJson(await readFile(manifest, "utf8"));
  const currentAsset = `postgresql-19.0.0-${suffix}.tar.gz`;
  const currentDigest = isJsonObject(checksums) ? checksums[currentAsset] : null;

  if (!isJsonObject(checksums) || !isString(currentDigest)) throw new Error("Current PostgreSQL fixture checksum is missing.");

  for (const name of Object.keys(checksums)) {
    if (name.startsWith("rustfs-")) await symlink(resolve(archive, "..", name), join(fixture, name));
  }

  const pins = join(source, "scripts/managedServiceAssets.ts");
  await writeFile(pins, (await readFile(pins, "utf8")).replace("19.0.0", "18.7.0").replace(currentDigest, digest));
  await writeFile(manifest, JSON.stringify({ ...checksums, [previousAsset]: digest }));
  await writeFile(join(source, "release.json"), JSON.stringify({ version: "v18-fixture", revision: "fixture", postgresMajor: 18 }));
  const previousArchive = join(fixture, "document-extraction-18.tar.gz");
  passed(await command(["tar", "-czf", previousArchive, "-C", source, "."]));

  return { previousArchive, sha: new Bun.CryptoHasher("sha256").update(await readFile(previousArchive)).digest("hex") };
}

async function majorUpgradeTransport(fixture: string) {
  const shims = join(fixture, "shims");
  await mkdir(shims);
  await writeFile(join(shims, "curl"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://github.com/installer-fixture/major-upgrade/releases/download/v19-fixture/*) name=$(basename "$1") ;;
    -o) shift; output=$1 ;;
  esac
  shift
done
cp "$FIXTURE_ASSETS/$name" "$output"
`, { mode: 0o700 });
  await writeFile(join(shims, "tar"), `#!/bin/sh
set -eu
/usr/bin/tar "$@"
if [ "$FIXTURE_FAIL_PG_UPGRADE" = 1 ] && [ "$1" = -xzf ]; then
  case "$2" in
    */postgresql-19.0.0-*.tar.gz) cp "$FIXTURE_FAILURE_SCRIPT" "$6/bin/pg_upgrade" ;;
  esac
fi
`, { mode: 0o700 });
  const failure = join(shims, "fail-pg-upgrade");
  await writeFile(failure, `#!/bin/sh
set -eu
data=$3
state=$(dirname "$(dirname "$(dirname "$data")")")
test "$(cat "$data/PG_VERSION")" = 18
test ! -e "$data/postmaster.pid"
test ! -e "$data/../data-before-upgrade"
set -- "$state"/before-postgres-18-to-19-*.dxa
test "$#" = 1
test -s "$1"
echo 'Injected pg_upgrade failure with the original cluster stopped and export present'
exit 42
`, { mode: 0o700 });

  return {
    PATH: `${shims}:${installer.path}`, FIXTURE_ASSETS: resolve(archive, ".."), FIXTURE_FAILURE_SCRIPT: failure, FIXTURE_FAIL_PG_UPGRADE: "0",
  };
}

const upgradeEmail = "postgres-upgrade@example.test";

const upgradeSourceKey = "workspaces/upgrade/jobs/document/source.retained";

async function upgradeFixtureConfiguration(machine: ReturnType<typeof joinPaths>) {
  const environment = parseConfigurationValues(await readFile(join(machine.config, "config.env"), "utf8"));
  const configuration = readLocalConfiguration({ environment: { ...environment, DOCUMENT_EXTRACTION_STATE_DIR: machine.state } });

  if (!configuration.postgresUrl || !configuration.objectStorage) throw new Error("PostgreSQL upgrade fixture services are missing.");

  return { postgresUrl: configuration.postgresUrl, objectStorage: configuration.objectStorage };
}

async function recordPostgresUpgradeData(machine: ReturnType<typeof joinPaths>) {
  const running = JSON.parse(await readFile(join(machine.root, "running.json"), "utf8"));

  const signup = await fetch(running.origin + "/api/auth/sign-up/email", {
    method: "POST", headers: { "content-type": "application/json", origin: running.origin },
    body: JSON.stringify({ email: upgradeEmail, name: "Upgrade Operator", password: "Upgrade-passphrase-123" }),
  });

  expect(signup.ok).toBe(true);
  const { postgresUrl, objectStorage } = await upgradeFixtureConfiguration(machine);
  const connection = createPostgresMaintenanceDatabase(postgresUrl);
  const now = new Date().toISOString();

  try {
    const user = await connection.db.get<{ id: string }>('SELECT id FROM "user" WHERE email = $1', upgradeEmail);
    const storage = await connection.db.get<{ namespace: string }>("SELECT namespace FROM source_storage_installation WHERE singleton = 1");

    if (!user || !storage) throw new Error("Account or Source storage was not initialized.");
    const retainedKey = objectStorage.prefix + storage.namespace + "/" + upgradeSourceKey;

    await installationObjectStore(objectStorage).put({
      key: retainedKey, file: new Blob(["upgrade Source"]), mimeType: "application/pdf",
    });
    await connection.db.transaction(async (db) => {
      await db.run("INSERT INTO workspaces (id, name, created_at, created_by_user_id) VALUES ('upgrade', 'Upgrade Workspace', $1, $2)", now, user.id);
      await db.run("INSERT INTO workspace_memberships VALUES ('upgrade', $1, 'owner', $2)", user.id, now);
      await db.run(`INSERT INTO source_object_manifest (object_key, workspace_id, owner_id, phase, created_at, updated_at)
        VALUES ($1, 'upgrade', 'document', 'linked', $2, $2)`, retainedKey, now);
      await db.run(`INSERT INTO source_files (workspace_id, key, job_id, mime_type, created_at, retained, retained_key)
        VALUES ('upgrade', $1, 'document', 'application/pdf', $2, 1, $3)`, upgradeSourceKey, now, retainedKey);
      await db.run(`INSERT INTO jobs (workspace_id, id, status, source_file_key, source_mime_type, created_at, updated_at)
        VALUES ('upgrade', 'document', 'completed', $1, 'application/pdf', $2, $2)`, upgradeSourceKey, now);
      await db.run(`INSERT INTO job_results (workspace_id, job_id, field_id, status, answer_json, created_at, updated_at)
        VALUES ('upgrade', 'document', 'total', 'answered', '42', $1, $1)`, now);
    });
  } finally {
    await connection.close();
  }
}

async function verifyPostgresUpgradeData(machine: ReturnType<typeof joinPaths>, major: number) {
  const { postgresUrl, objectStorage } = await upgradeFixtureConfiguration(machine);
  const connection = createPostgresMaintenanceDatabase(postgresUrl);

  try {
    const record = await connection.db.get<{ retained_key: string; schema_release: string }>(`
      SELECT u.email, w.name, j.status, r.answer_json, s.retained_key, i.schema_release, i.maintenance,
        current_setting('server_version_num')::int / 10000 AS major
      FROM "user" u
      JOIN workspaces w ON w.created_by_user_id = u.id
      JOIN jobs j ON j.workspace_id = w.id
      JOIN job_results r ON r.workspace_id = w.id AND r.job_id = j.id
      JOIN source_files s ON s.workspace_id = w.id AND s.job_id = j.id
      CROSS JOIN installation_runtime i
      WHERE u.email = $1 AND j.id = 'document' AND r.field_id = 'total'`, upgradeEmail);

    expect(record).toMatchObject({
      email: upgradeEmail, name: "Upgrade Workspace", status: "completed", answer_json: "42", major, maintenance: false,
    });

    if (!record) throw new Error("Upgrade fixture data is missing.");
    const source = await installationObjectStore(objectStorage).open(record.retained_key);
    expect(source.size).toBe(14);

    return record.schema_release;
  } finally {
    await connection.close();
  }
}

test("each interrupted PostgreSQL rename can roll back to the retained cluster and binaries", async () => {
  for (const interruption of [1, 2, 3, 4]) {
    const fixture = join(temporary, `interrupted switch ${interruption}`);

    const paths = {
      data: join(fixture, "data"), postgres: join(fixture, "postgres"),
      oldData: join(fixture, "retained-data"), oldPostgres: join(fixture, "retained-postgres"),
    };

    const newData = join(fixture, "new-data");
    const newPostgres = join(fixture, "new-postgres");

    for (const [directory, version] of [[paths.data, "18"], [paths.postgres, "18"], [newData, "19"], [newPostgres, "19"]] as const) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "version"), version);
    }

    await expect(switchPostgresUpgrade(paths, newData, newPostgres, async (step) => {
      if (step === interruption) throw new Error("Interrupted before the next journal write.");
    })).rejects.toThrow("Interrupted before the next journal write.");
    await rollBackPostgresUpgradeSwitch(paths);
    await rollBackPostgresUpgradeSwitch(paths);
    expect(await readFile(join(paths.data, "version"), "utf8")).toBe("18");
    expect(await readFile(join(paths.postgres, "version"), "utf8")).toBe("18");
    expect(await stat(paths.oldData).catch(() => null)).toBeNull();
    expect(await stat(paths.oldPostgres).catch(() => null)).toBeNull();
  }
});

test("a managed PostgreSQL major update rolls back on failure, restores from export, and retains data until confirmed", async () => {
  const fixture = join(temporary, "major upgrade");
  const machine = joinPaths(fixture, "old");
  const restored = joinPaths(fixture, "restored");
  const peer = joinPaths(fixture, "peer");
  const { previousArchive, sha } = await previousPostgresRelease(fixture);
  const transport = await majorUpgradeTransport(fixture);
  const upgrade = [machine.launcher, "update", "v19-fixture"];
  const finish = [machine.launcher, "update", "--finish-postgres-upgrade"];
  const passphrase = "synthetic-postgres-upgrade-passphrase\n";

  const exportQuestions: [string, string][] = [
    ["Archive passphrase (hidden): ", passphrase], ["Repeat the passphrase (hidden): ", passphrase],
  ];

  const previousData = join(machine.state, "services/postgres/data-before-upgrade");
  const previousBinaries = join(machine.root, "service-binaries/postgres-before-upgrade");
  const metadata = join(machine.root, "installation.json");

  const install18 = (target: ReturnType<typeof joinPaths>) => [
    "bash", installerScript, "--archive", previousArchive, "--sha256", sha, "--repo", "installer-fixture/major-upgrade",
    "--install-dir", target.root, "--config-dir", target.config, "--state-dir", target.state,
  ];

  try {
    passed(await command([...install18(machine), "--non-interactive"], { AUTH_REQUIRE_EMAIL_VERIFICATION: "false" }));
    await recordPostgresUpgradeData(machine);
    const oldRelease = await verifyPostgresUpgradeData(machine, 18);
    const original = await readFile(metadata, "utf8");
    passed(await command([machine.launcher, "stop"]));

    const failed = await joinTerminal(upgrade, exportQuestions, { ...transport, FIXTURE_FAIL_PG_UPGRADE: "1" });
    expect(failed.code).not.toBe(0);
    expect(failed.output).toContain("Injected pg_upgrade failure with the original cluster stopped and export present");
    expect(failed.output).toContain("The previous PostgreSQL cluster, binaries and application release are ready to start.");
    const [backup] = (await readdir(machine.state)).filter((file) => file.endsWith(".dxa"));

    if (!backup) throw new Error("The automatic export is missing.");
    const restoredFrom = join(await realpath(machine.state), backup);
    expect(failed.output).toContain(`Pre-upgrade export: ${restoredFrom}`);
    expect((await stat(restoredFrom)).mode & 0o777).toBe(0o600);
    expect(await readFile(metadata, "utf8")).toBe(original);
    expect(await stat(previousData).catch(() => null)).toBeNull();
    await withPreparedInstallationExport(restoredFrom, passphrase.trim(), async ({ dump }) => {
      const result = await command([
        join(machine.root, "service-binaries/postgres/bin/pg_restore"), "--data-only", "--table=installation_runtime", "--file=-", dump,
      ]);

      passed(result);
      const snapshot = /^COPY public\.installation_runtime \(([^)]+)\) FROM stdin;\n([^\n]+)/m.exec(result.output);
      const columns = snapshot?.[1]?.split(", ") ?? [];
      const row = snapshot?.[2]?.split("\t") ?? [];

      expect(row[columns.indexOf("maintenance")]).toBe("t");
      expect(row[columns.indexOf("maintenance_id")]).toMatch(/^[0-9a-f-]{36}$/);
    });
    passed(await command([machine.launcher, "start"]));
    expect(await verifyPostgresUpgradeData(machine, 18)).toBe(oldRelease);
    passed(await command([machine.launcher, "stop"]));

    passed(await joinTerminal(joinInstallArgs(restored, ["--restore", restoredFrom]), [
      exportQuestions[0]!,
      ["Choose 1 or 2 [1]: ", "\n"],
      ["Recovery kit output path (Enter for ", "\n"],
      ...exportQuestions,
    ]));
    await verifyPostgresUpgradeData(restored, 19);
    passed(await command([restored.launcher, "stop"]));

    passed(await command([machine.launcher, "start"]));
    const address = process.env.INSTALLER_TEST_MACHINE_ADDRESS ?? detectedMachineAddress();

    const issued = await joinTerminal([machine.launcher, "add-machine"], [
      ["Public URL of your load balancer: ", "https://upgrade.example.test\n"],
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", address + "\n"],
    ], await testJoinPort());

    passed(issued);
    const certificate = serviceCertificateFiles(machine.state, "postgres").certificate;
    const oldCertificate = await readFile(certificate);
    passed(await joinTerminal([...install18(peer), "--join", printedJoinCode(issued.output)], [
      ["Load balancer address [", "127.0.0.1\n"],
    ]));
    passed(await command([peer.launcher, "stop"]));
    const earlyPeerUpdate = await command([peer.launcher, "update", "v19-fixture"], transport);
    expect(earlyPeerUpdate.code).not.toBe(0);
    expect(earlyPeerUpdate.output).toContain("Update PostgreSQL on the managed services host to this release");
    passed(await command([peer.launcher, "start"]));
    const peerRuntime = JSON.parse(await readFile(join(peer.root, "running.json"), "utf8"));
    const peerReadiness = new URL("/v1/ready", peerRuntime.origin);
    expect((await fetch(peerReadiness)).status).toBe(200);
    passed(await command([machine.launcher, "stop"]));

    const state = await realpath(machine.state);
    const upgradeJournal = join(machine.root, "postgres-upgrade-incomplete.json");

    await writeFile(upgradeJournal, JSON.stringify({
      state, output: restoredFrom, previousMajor: 18, id: crypto.randomUUID(), releaseSha: checksum, phase: "switching", renamed: 0,
    }));
    await rename(join(state, "services/postgres/data"), previousData);
    expect((await command([machine.launcher, "start"])).output).toContain("A PostgreSQL upgrade was interrupted");
    expect((await command([machine.launcher, "migrate"])).output).toContain("A PostgreSQL upgrade was interrupted");

    const upgraded = await joinTerminal(upgrade, exportQuestions, transport);

    if (upgraded.code !== 0) {
      const log = await readFile(join(machine.state, "services/postgres/postgres.log"), "utf8").catch(() => "");
      upgraded.output += "\n" + log.split("\n").slice(-20).join("\n");
    }

    passed(upgraded);
    expect(await verifyPostgresUpgradeData(machine, 19)).not.toBe(oldRelease);
    expect(await readFile(metadata, "utf8")).not.toBe(original);
    expect(await readFile(certificate)).toEqual(oldCertificate);
    const peerConfig = parseConfigurationValues(await readFile(join(peer.config, "config.env"), "utf8"));
    const { postgresUrl } = await upgradeFixtureConfiguration(machine);
    const database = createPostgresMaintenanceDatabase(postgresUrl);

    try {
      const drained = await database.db.get<{ maintenance_ack: string | null }>(
        "SELECT maintenance_ack FROM machines WHERE id = $1", peerConfig.DOCUMENT_EXTRACTION_MACHINE_ID,
      );

      if (drained) expect(drained.maintenance_ack).toBeTruthy();
    } finally {
      await database.close();
    }

    const stalePeer = await fetch(peerReadiness).catch(() => undefined);
    expect(stalePeer?.status ?? 503).toBe(503);
    passed(await command([peer.launcher, "stop"]));
    passed(await command([peer.launcher, "update", "v19-fixture"], transport));
    expect(await verifyPostgresUpgradeData(peer, 19)).toBe(await verifyPostgresUpgradeData(machine, 19));
    expect((await readFile(join(previousData, "PG_VERSION"), "utf8")).trim()).toBe("18");
    expect(await Bun.file(join(previousBinaries, "bin/postgres")).exists()).toBe(true);
    expect((await command(finish)).code).not.toBe(0);

    const confirmation = "Permanently delete previous PostgreSQL data? [y/N]: ";
    passed(await joinTerminal(finish, [[confirmation, "n\n"]]));
    expect(await Bun.file(join(previousData, "PG_VERSION")).exists()).toBe(true);
    passed(await joinTerminal(finish, [[confirmation, "yes\n"]]));
    expect(await stat(previousData).catch(() => null)).toBeNull();
    expect(await stat(previousBinaries).catch(() => null)).toBeNull();
    expect((await readdir(machine.state)).filter((file) => file.endsWith(".dxa"))).toHaveLength(2);
    await verifyPostgresUpgradeData(machine, 19);
  } finally {
    for (const installed of [peer, machine, restored]) {
      if (await Bun.file(installed.launcher).exists()) await command([installed.launcher, "stop"]);
    }
  }
}, 300_000);
