import { expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureServicesCa, serviceCertificateWarnings } from "./managedServiceCertificates";
import { servicesCaFile } from "./managedServiceTrustPath";

test("warns about the services CA starting one year before it expires", async () => {
  const state = await mkdtemp(join(tmpdir(), "de-ca-expiry-"));

  try {
    await ensureServicesCa(state);
    const certificate = new X509Certificate(await readFile(servicesCaFile(state)));
    const oneYearBeforeExpiry = Date.parse(certificate.validTo) - 365 * 24 * 60 * 60_000;

    expect(await serviceCertificateWarnings(state, [], oneYearBeforeExpiry - 1)).toEqual([]);
    expect(await serviceCertificateWarnings(state, [], oneYearBeforeExpiry)).toEqual([
      `The managed services TLS CA expires on ${certificate.validTo}. Run document-extraction rotate-ca on the services host.`,
    ]);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});
