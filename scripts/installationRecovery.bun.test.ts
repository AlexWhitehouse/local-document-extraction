import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { ensureServicesCa } from "../backend/src/managedServiceCertificates";
import { servicesCaFile } from "../backend/src/managedServiceTrustPath";
import { writeInstallationArchive } from "./installationArchive";
import { generateInstallationSecrets } from "./installerConfiguration";
import { installRecoveryKitTrust, readInstallationRecoveryKit, writeInstallationRecoveryKit } from "./installationRecovery";

test("recovery kits carry both public CA bundles without their old filesystem paths or private keys", async () => {
  const directory = await mkdtemp(join(tmpdir(), "installation-kit-ca-"));
  const original = join(directory, "original");
  const replacement = join(directory, "replacement");
  const archive = join(directory, "kit.dxa");
  const passphrase = "test-kit-passphrase";

  try {
    await mkdir(original);
    await mkdir(replacement);
    await ensureServicesCa(original);
    const originalCa = servicesCaFile(original);
    const pem = await readFile(originalCa, "utf8");
    const url = new URL("postgresql://owner:example@postgres.example.test/documents?sslmode=verify-full");
    url.searchParams.set("sslrootcert", originalCa);

    const environment = {
      ...generateInstallationSecrets({}),
      DOCUMENT_EXTRACTION_POSTGRES_URL: url.href,
      DOCUMENT_EXTRACTION_S3_ENDPOINT: "https://objects.example.test",
      DOCUMENT_EXTRACTION_S3_REGION: "us-east-1",
      DOCUMENT_EXTRACTION_S3_BUCKET: "objects",
      DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: "test-access",
      DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: "test-secret",
      DOCUMENT_EXTRACTION_JOINED_MANAGED_OBJECTS: "true",
      DOCUMENT_EXTRACTION_SERVICE_CA_FILE: originalCa,
    };

    const answers = [archive, passphrase, passphrase];
    await writeInstallationRecoveryKit({
      db: { async run() { return 1; } }, defaultPath: archive, environment,
      prompt: { ask: async () => answers.shift() ?? "", say() {} },
    });
    await rm(original, { recursive: true, force: true });
    const kit = await readInstallationRecoveryKit(archive, passphrase);
    const fingerprint = createHash("sha256").update(pem).digest("hex");
    expect(kit.anchors.postgres).toEqual({ pem, sha256: fingerprint });
    expect(kit.anchors.objects).toEqual({ pem, sha256: fingerprint });
    expect(kit.settings.DOCUMENT_EXTRACTION_POSTGRES_URL).not.toContain("sslrootcert");
    expect(kit.settings.DOCUMENT_EXTRACTION_SERVICE_CA_FILE).toBeUndefined();
    const settings = await installRecoveryKitTrust(kit, replacement);
    const config = readLocalConfiguration({ environment: settings });
    const restoredCa = servicesCaFile(replacement);
    expect(config.postgresUrl?.searchParams.get("sslrootcert")).toBe(restoredCa);
    expect(config.objectStorage?.caFile).toBe(restoredCa);
    expect(await readFile(restoredCa, "utf8")).toBe(pem);
    expect((await stat(restoredCa)).mode & 0o777).toBe(0o600);
    expect(await Bun.file(join(replacement, "tls", "services-ca.key")).exists()).toBe(false);

    const invalid = join(directory, "bad-kit.dxa");
    await writeInstallationArchive(invalid, passphrase, [{ name: "installation-recovery.json", content: [
      Buffer.from(JSON.stringify({
        version: 2, data: environment, authSecret: environment.BETTER_AUTH_SECRET, modelCredentialKey: environment.MODEL_CREDENTIAL_KEY,
        anchors: { postgres: { pem, sha256: "0".repeat(64) } },
      })),
    ] }]);
    await expect(readInstallationRecoveryKit(invalid, passphrase)).rejects.toThrow("fingerprint does not match");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
