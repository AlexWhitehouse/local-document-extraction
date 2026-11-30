import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ManagedService } from "./localConfiguration";
import { isMachineAddress } from "./machineAddresses";
import { ensurePrivateStateDirectory, hasFilesystemErrorCode } from "./localStatePaths";

const openssl = promisify(execFile);

const renewalWindow = 30 * 24 * 60 * 60_000;

const caRenewalWindow = 365 * 24 * 60 * 60_000;

export function servicesCaFile(state: string) {
  return join(state, "tls/services-ca.pem");
}

function caKeyFile(state: string) {
  return join(state, "tls/services-ca.key");
}

export function serviceCertificateFiles(state: string, service: ManagedService) {
  const directory = join(state, `tls/${service}`);

  return service === "objects"
    ? { directory, certificate: join(directory, "rustfs_cert.pem"), key: join(directory, "rustfs_key.pem") }
    : { directory, certificate: join(directory, "server.pem"), key: join(directory, "server.key") };
}

async function runOpenSsl(args: string[]) {
  await openssl("openssl", args).catch(() => {
    throw new Error("Could not create an installation TLS certificate. Check that openssl is installed.");
  });
}

async function readCertificate(path: string) {
  try {
    return new X509Certificate(await readFile(path));
  } catch (error) {
    if (hasFilesystemErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

function namesExtension(addresses: string[]) {
  return [...new Set(addresses)].map((address) => {
    if (!isMachineAddress(address)) throw new Error("Invalid certificate address.");

    return `${isIP(address) ? "IP" : "DNS"}:${address}`;
  }).join(",");
}

export async function writeJoinCertificate(directory: string, address: string) {
  const certificate = join(directory, "join.pem");
  const key = join(directory, "join.key");
  const config = join(directory, "openssl.cnf");
  await writeFile(config, `[req]\ndistinguished_name=dn\nx509_extensions=extensions\n[dn]\n[extensions]\nsubjectAltName=${namesExtension([address])}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  await runOpenSsl(["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
    "-subj", "/CN=Document Extraction Join", "-config", config, "-keyout", key, "-out", certificate]);

  return { certificate: await readFile(certificate, "utf8"), key: await readFile(key, "utf8") };
}

export async function ensureServicesCa(state: string) {
  const certificate = servicesCaFile(state);
  const key = caKeyFile(state);

  if (await readCertificate(certificate)) {
    if (!(await Bun.file(key).exists())) throw new Error("The installation services CA private key is missing.");

    return;
  }

  const directory = join(state, "tls");
  await ensurePrivateStateDirectory(directory);
  const stage = await mkdtemp(join(directory, ".ca-"));

  try {
    const config = join(stage, "openssl.cnf");
    const stagedKey = join(stage, "ca.key");
    const stagedCertificate = join(stage, "ca.pem");
    await writeFile(config, "[req]\ndistinguished_name=dn\nx509_extensions=extensions\n[dn]\n[extensions]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n");
    await runOpenSsl(["req", "-x509", "-newkey", "rsa:3072", "-nodes", "-sha256", "-days", "3650",
      "-subj", "/CN=Document Extraction Services CA", "-config", config, "-keyout", stagedKey, "-out", stagedCertificate]);
    await chmod(stagedKey, 0o600);
    await rename(stagedKey, key);
    await rename(stagedCertificate, certificate);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function renewServiceCertificates(
  state: string, services: ManagedService[], addresses: string[], now = Date.now(),
) {
  const renewed: ManagedService[] = [];

  for (const service of services) {
    const { directory, key, certificate } = serviceCertificateFiles(state, service);
    const current = await readCertificate(certificate);

    if (current && await Bun.file(key).exists() && Date.parse(current.validTo) - now > renewalWindow && addresses.every((address) =>
      isIP(address) ? current.checkIP(address) : current.checkHost(address),
    )) continue;
    await ensurePrivateStateDirectory(directory);
    const stage = await mkdtemp(join(directory, ".renew-"));

    try {
      const next = join(stage, "server.pem");
      const request = join(stage, "server.csr");
      const extensions = join(stage, "extensions");
      const existingKey = await Bun.file(key).exists();
      const signingKey = existingKey ? key : join(stage, "server.key");

      if (!existingKey) await runOpenSsl(["genrsa", "-out", signingKey, "2048"]);
      await runOpenSsl(["req", "-new", "-key", signingKey, "-subj", "/CN=Document Extraction Service", "-out", request]);
      await writeFile(extensions, `basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=${namesExtension(addresses)}\n`);
      await runOpenSsl(["x509", "-req", "-in", request, "-CA", servicesCaFile(state), "-CAkey", caKeyFile(state),
        "-set_serial", `0x${crypto.randomUUID().replaceAll("-", "")}`, "-days", "365", "-sha256", "-extfile", extensions, "-out", next]);

      if (!existingKey) {
        await chmod(signingKey, 0o600);
        await rename(signingKey, key);
      }

      await rename(next, certificate);
      renewed.push(service);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  return renewed;
}

export async function serviceCertificateWarnings(state: string, services: ManagedService[], now = Date.now()) {
  const warnings: string[] = [];

  const ca = await readCertificate(servicesCaFile(state));

  if (ca && Date.parse(ca.validTo) - now <= caRenewalWindow)
    warnings.push(`The managed services TLS CA expires on ${ca.validTo}. Run document-extraction rotate-ca on the services host.`);

  for (const service of services) {
    const certificate = await readCertificate(serviceCertificateFiles(state, service).certificate);

    if (!certificate) warnings.push(`The managed ${service} TLS certificate is missing.`);
    else if (Date.parse(certificate.validTo) - now <= renewalWindow)
      warnings.push(`The managed ${service} TLS certificate expires on ${certificate.validTo}.`);
  }

  return warnings;
}
