import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  confirmMachineRelocation, installationMachineId, prepareMachineRelocation, readInstallationMachineId, stageInstallationRelocation,
} from "./installationRelocation";
import { parseConfigurationValues } from "./localConfigurationFile";
import { ensureServicesCa } from "./managedServiceCertificates";
import { servicesCaFile } from "./managedServiceTrustPath";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { testObjectStorage } from "./testing/installationObjectStorage";

test("relocation authenticates the machine and key, stages the new configuration, and confirms at its destination", async () => {
  await using source = await createTestControlDatabase();
  await using destination = await createTestControlDatabase();
  const stateDirectory = await mkdtemp(join(tmpdir(), "relocation-round-trip-"));

  try {
    const configFile = join(stateDirectory, "config.env");
    const machineId = await installationMachineId(configFile);
    const otherMachine = crypto.randomUUID();
    const id = crypto.randomUUID();
    const key = randomBytes(32);
    const storage = testObjectStorage();

    const initial = [
      "# Machine configuration",
      "DOCUMENT_EXTRACTION_LISTEN_ADDRESS=127.0.0.1",
      "DOCUMENT_EXTRACTION_S3_SESSION_TOKEN=outdated",
      "  export DOCUMENT_EXTRACTION_POSTGRES_URL = 'outdated'",
      "",
    ].join("\n");

    await writeFile(configFile, initial, { mode: 0o600 });
    await ensureServicesCa(stateDirectory);

    const serviceCa = await readFile(servicesCaFile(stateDirectory), "utf8");

    const data = {
      DOCUMENT_EXTRACTION_POSTGRES_URL: destination.url.href,
      DOCUMENT_EXTRACTION_S3_ENDPOINT: storage.endpoint ?? "",
      DOCUMENT_EXTRACTION_S3_REGION: storage.region,
      DOCUMENT_EXTRACTION_S3_BUCKET: storage.bucket,
      DOCUMENT_EXTRACTION_S3_PREFIX: "relocation-round-trip/",
      DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: storage.accessKeyId,
      DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: storage.secretAccessKey,
      DOCUMENT_EXTRACTION_S3_FORCE_PATH_STYLE: String(storage.forcePathStyle),
      DOCUMENT_EXTRACTION_LISTEN_ADDRESS: "198.51.100.10",
    };

    const prepare = { db: source.admin, machineId, configFile, key, stateDirectory, postgresUrl: source.url };
    expect(await prepareMachineRelocation(prepare)).toBe(false);
    await stageInstallationRelocation(source.admin, machineId, { id, oldPostgresUrl: source.url.href, data, serviceCa }, key);

    const stored = await source.admin.get<{ payload: string }>("SELECT payload FROM installation_relocations WHERE machine_id = $1", machineId);

    if (!stored) throw new Error("The relocation was not staged.");
    expect(stored.payload).not.toContain("relocation-round-trip/");
    expect(stored.payload.includes(storage.secretAccessKey)).toBe(false);
    await expect(prepareMachineRelocation({ ...prepare, key: randomBytes(32) })).rejects.toThrow("authenticate the relocation record");
    await source.admin.run("INSERT INTO installation_relocations (machine_id, payload, published) VALUES ($1, $2, false)", otherMachine, stored.payload);
    await expect(prepareMachineRelocation({ ...prepare, machineId: otherMachine })).rejects.toThrow("authenticate the relocation record");

    expect(await prepareMachineRelocation(prepare)).toBe(false);
    expect(await source.admin.get("SELECT reachable FROM installation_relocations WHERE machine_id = $1", machineId)).toEqual({ reachable: true });
    expect(await readFile(configFile, "utf8")).toBe(initial);
    await source.admin.run("UPDATE installation_relocations SET published = true WHERE machine_id = $1", machineId);
    expect(await prepareMachineRelocation(prepare)).toBe(true);

    const contents = await readFile(configFile, "utf8");
    const parsed = parseConfigurationValues(contents);
    expect(contents).toContain("# Machine configuration");
    expect(contents).not.toContain("outdated");
    expect(parsed.DOCUMENT_EXTRACTION_LISTEN_ADDRESS).toBe("127.0.0.1");
    expect(parsed.DOCUMENT_EXTRACTION_POSTGRES_URL === destination.url.href).toBe(true);
    expect(parsed.DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY === storage.secretAccessKey).toBe(true);
    expect(parsed.DOCUMENT_EXTRACTION_S3_PREFIX).toBe("relocation-round-trip/");
    expect(parsed.DOCUMENT_EXTRACTION_SERVICE_CA_FILE).toBe(servicesCaFile(stateDirectory, id));
    expect(await readFile(servicesCaFile(stateDirectory, id), "utf8")).toBe(serviceCa);
    expect((await stat(configFile + ".relocation")).mode & 0o777).toBe(0o600);
    expect(await readFile(configFile + ".relocation", "utf8")).not.toContain("relocation-round-trip/");

    for (const { admin } of [source, destination])
      await admin.run("UPDATE installation_runtime SET maintenance = true, maintenance_id = $1 WHERE singleton", id);
    await destination.admin.run("INSERT INTO installation_relocation_receipts (machine_id, relocation_id) VALUES ($1, $3), ($2, $3)",
      machineId, otherMachine, id);

    // The runtime confirms only after registering at the destination.
    await destination.admin.run("INSERT INTO machines (id, address, release) VALUES ($1, 'http://127.0.0.1:1', 'test')", machineId);
    const confirmation = { db: destination.admin, machineId, configFile, key, postgresUrl: destination.url };
    await confirmMachineRelocation({ ...confirmation, postgresUrl: source.url });
    expect(await destination.admin.get("SELECT 1 FROM installation_relocation_receipts WHERE confirmed_at IS NOT NULL")).toBeNull();
    await confirmMachineRelocation(confirmation);
    expect(await destination.admin.get("SELECT maintenance FROM installation_runtime WHERE singleton")).toEqual({ maintenance: true });
    expect(await Bun.file(configFile + ".relocation").exists()).toBe(true);

    await destination.admin.run("UPDATE installation_relocation_receipts SET confirmed_at = clock_timestamp() WHERE machine_id = $1", otherMachine);
    await confirmMachineRelocation(confirmation);
    expect(await destination.admin.get("SELECT maintenance, maintenance_id FROM installation_runtime WHERE singleton")).toEqual({
      maintenance: false, maintenance_id: null,
    });
    expect(await source.admin.get("SELECT 1 FROM installation_relocations")).toBeNull();
    expect(await Bun.file(configFile + ".relocation").exists()).toBe(false);
    await confirmMachineRelocation(confirmation);
  } finally {
    await rm(stateDirectory, { force: true, recursive: true });
  }
});

test("concurrent starts read a complete machine identity and a configured identity needs no sidecar", async () => {
  const state = await mkdtemp(join(tmpdir(), "relocation-machine-id-"));

  try {
    const pairs = await Promise.all(Array.from({ length: 64 }, (_, index) => {
      const configFile = join(state, `config-${index}.env`);

      return Promise.allSettled([installationMachineId(configFile), installationMachineId(configFile)]);
    }));

    for (const [first, second] of pairs) {
      expect(first.status).toBe("fulfilled");
      expect(second).toEqual(first);
    }

    const configFile = join(state, "config-0.env");
    const configured = crypto.randomUUID();
    const generated = await readInstallationMachineId(configFile);
    expect(await installationMachineId(configFile, configured)).toBe(configured);
    expect(await readInstallationMachineId(configFile)).toBe(generated);
    expect(await installationMachineId(undefined, configured)).toBe(configured);
    await writeFile(configFile + ".machine-id", "invalid");
    await expect(readInstallationMachineId(configFile)).rejects.toThrow("machine ID is invalid");
  } finally {
    await rm(state, { force: true, recursive: true });
  }
});
