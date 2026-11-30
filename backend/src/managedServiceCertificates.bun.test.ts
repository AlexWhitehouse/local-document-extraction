import { expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureServicesCa, installServicesTrust, renewServiceCertificates, serviceCertificateFiles, serviceCertificateWarnings, stageServicesCa,
} from "./managedServiceCertificates";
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

test("regular leaf renewal keeps using the original signing key during CA overlap", async () => {
  const state = await mkdtemp(join(tmpdir(), "de-ca-overlap-"));

  try {
    await ensureServicesCa(state);
    const original = await readFile(servicesCaFile(state), "utf8");
    const replacement = await stageServicesCa(state, original);
    await installServicesTrust(servicesCaFile(state), `${replacement.trimEnd()}\n${original}`);
    expect(await renewServiceCertificates(state, ["postgres"], ["127.0.0.1"])).toEqual(["postgres"]);
    const leaf = new X509Certificate(await readFile(serviceCertificateFiles(state, "postgres").certificate));

    expect(leaf.verify(new X509Certificate(original).publicKey)).toBe(true);
    expect(leaf.verify(new X509Certificate(replacement).publicKey)).toBe(false);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});
