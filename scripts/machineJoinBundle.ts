import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { isJsonObject, isString, parseJson, type JsonValue } from "../shared/json";
import type { LocalConfiguration } from "../backend/src/localConfiguration";
import { addressWithPort, isMachineAddress } from "../backend/src/machineAddresses";
import { readInstallationArchive, writeInstallationArchive } from "./installationArchive";

export type JoinBundle = {
  id: string;
  sha256: string;
  release: string;
  serviceCa: string | null;
  serviceCaFingerprint?: string;
  postgresCa: string | null;
  databaseTls: boolean;
  storageTls: boolean;
  machineAddress: string | null;
  settings: Record<string, string>;
};

const joinSettings = [
  "DOCUMENT_EXTRACTION_POSTGRES_URL",
  "DOCUMENT_EXTRACTION_S3_ENDPOINT",
  "DOCUMENT_EXTRACTION_S3_REGION",
  "DOCUMENT_EXTRACTION_S3_BUCKET",
  "DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID",
  "DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY",
  "DOCUMENT_EXTRACTION_S3_SESSION_TOKEN",
  "DOCUMENT_EXTRACTION_S3_FORCE_PATH_STYLE",
  "DOCUMENT_EXTRACTION_S3_PREFIX",
  "BETTER_AUTH_SECRET",
  "MODEL_CREDENTIAL_KEY",
];

export function isMachineId(value: string) {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

export function buildJoinSettings(configuration: LocalConfiguration, environment: NodeJS.ProcessEnv) {
  const settings: Record<string, string> = {};

  for (const name of joinSettings) {
    const value = environment[name];

    if (value !== undefined) settings[name] = value;
  }

  if (configuration.managedServices.includes("postgres") && configuration.postgresUrl && configuration.machineAddress) {
    const url = new URL(configuration.postgresUrl);
    const port = url.searchParams.get("port") ?? "5432";
    url.host = addressWithPort(configuration.machineAddress, port);
    url.searchParams.delete("host");
    url.searchParams.delete("port");
    url.searchParams.set("sslmode", "verify-full");
    settings.DOCUMENT_EXTRACTION_POSTGRES_URL = url.href;
  }

  return settings;
}

function parsePublicCertificate(value: JsonValue | undefined, requireCa = false) {
  if (value === null) return null;

  if (!isString(value) || value.includes("PRIVATE KEY") ||
    !/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(value.trim()))
    throw new Error("Invalid machine join CA certificate.");

  if (requireCa) {
    const certificates = value.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];

    if (certificates.length > 2 || certificates.join("\n") !== value.trim() ||
      certificates.some((certificate) => !new X509Certificate(certificate).ca))
      throw new Error("Invalid machine join CA certificate.");
  } else {
    new X509Certificate(value);
  }

  return value;
}

export function certificateFingerprint(certificate: X509Certificate) {
  return certificate.fingerprint256.replaceAll(":", "").toLowerCase();
}

export function parseJoinBundle(value: JsonValue | undefined): JoinBundle {
  if (!isJsonObject(value) || !isString(value.id) || !isMachineId(value.id) ||
    !isString(value.sha256) || !/^[a-fA-F0-9]{64}$/.test(value.sha256) ||
    !isString(value.release) || !isJsonObject(value.settings) ||
    (value.machineAddress !== null && (!isString(value.machineAddress) || !isMachineAddress(value.machineAddress))) ||
    (value.databaseTls !== true && value.databaseTls !== false) ||
    (value.storageTls !== true && value.storageTls !== false) ||
    ((value.databaseTls || value.storageTls) && !value.serviceCa) ||
    (value.databaseTls && value.postgresCa !== null)) throw new Error("Invalid machine join bundle.");
  const serviceCa = parsePublicCertificate(value.serviceCa, true);
  const postgresCa = parsePublicCertificate(value.postgresCa);
  const fingerprint = serviceCa ? certificateFingerprint(new X509Certificate(serviceCa)) : undefined;

  if (value.serviceCaFingerprint !== undefined && value.serviceCaFingerprint !== fingerprint)
    throw new Error("The services CA fingerprint does not match the machine join bundle.");
  const settings: Record<string, string> = {};

  for (const [name, setting] of Object.entries(value.settings)) {
    if (!joinSettings.includes(name) || !isString(setting)) throw new Error("Invalid machine join setting.");
    settings[name] = setting;
  }

  const bundle: JoinBundle = {
    id: value.id, sha256: value.sha256, release: value.release, settings,
    serviceCa, postgresCa, machineAddress: value.machineAddress, databaseTls: value.databaseTls, storageTls: value.storageTls,
  };

  if (fingerprint) bundle.serviceCaFingerprint = fingerprint;

  return bundle;
}

export async function writeJoinFile(path: string, passphrase: string, bundle: JoinBundle, secret: string) {
  const content = Buffer.from(JSON.stringify({ bundle, secret }));
  await writeInstallationArchive(path, passphrase, [{ name: "machine-join.json", content: [content] }]);
}

export async function readJoinFile(path: string, passphrase: string) {
  let value: JsonValue | undefined;

  await readInstallationArchive(path, passphrase, async (name, content) => {
    if (name !== "machine-join.json" || value !== undefined) throw new Error("Unexpected machine join archive entry.");
    const buffers: Uint8Array[] = [];
    let length = 0;

    for await (const chunk of content) {
      length += chunk.length;

      if (length > 128 * 1024) throw new Error("The machine join bundle is too large.");
      buffers.push(chunk);
    }

    value = parseJson(Buffer.concat(buffers).toString("utf8"));
  });

  if (!isJsonObject(value) || !isString(value.secret) || !/^[a-f0-9]{64}$/.test(value.secret))
    throw new Error("Invalid machine join archive.");

  return { bundle: parseJoinBundle(value.bundle), secret: value.secret };
}

export function joinPeerAddress(address: string) {
  if (!isIP(address) || address === "0.0.0.0" || address === "::")
    throw new Error("The new machine needs a specific IP address.");

  return address;
}
