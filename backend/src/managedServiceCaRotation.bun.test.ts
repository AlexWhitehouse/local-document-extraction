import { expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalConfiguration, type LocalConfiguration } from "./localConfiguration";
import {
  createServicesTrustSync, registerWithServicesTrust, requireFinishedServicesCaRotation, rotateServicesCa, withJoinServicesTrust,
} from "./managedServiceCaRotation";
import {
  ensureServicesCa, readReplacementServicesCa, renewServiceCertificates, serviceCertificateFiles,
} from "./managedServiceCertificates";
import { servicesCaFile } from "./managedServiceTrustPath";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { testObjectStorage } from "./testing/installationObjectStorage";

function hostConfiguration(serviceStateDirectory: string, machineId: string): LocalConfiguration {
  return {
    ...readLocalConfiguration({ environment: {} }),
    managedServices: ["objects"],
    machineId,
    machineAddress: "127.0.0.1",
    serviceStateDirectory,
    serviceCaFile: servicesCaFile(serviceStateDirectory),
  };
}

test("CA rotation can resume after reissuing a leaf and retires the old root only after reconnect", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  const machineId = crypto.randomUUID();
  const state = await mkdtemp(join(tmpdir(), "services-ca-rotation-"));
  const configuration = hostConfiguration(state, machineId);
  const storage = testObjectStorage();
  const leaf = serviceCertificateFiles(state, "objects");
  let signedChecks = 0;

  const serve = (port: number) => Bun.serve({
    hostname: "127.0.0.1",
    port,
    tls: { cert: Bun.file(leaf.certificate), key: Bun.file(leaf.key) },
    fetch(request) {
      if (request.method !== "HEAD" || new URL(request.url).pathname !== `/${storage.bucket}` ||
          !request.headers.get("Authorization")?.startsWith("AWS4-HMAC-SHA256"))
        return new Response(null, { status: 403 });
      signedChecks += 1;

      return new Response(null);
    },
  });

  try {
    const machines = createPostgresMachineRegistry(admin);
    await machines.register({ id: machineId, address: "services.example.test", release: "test", usesServicesCa: true });
    await ensureServicesCa(state);
    await renewServiceCertificates(state, ["objects"], ["127.0.0.1"]);

    const original = await readFile(configuration.serviceCaFile, "utf8");
    const trustForJoin = () => withJoinServicesTrust(admin, configuration.serviceCaFile, async (trust) => trust);
    expect(await trustForJoin()).toBe(original);
    await requireFinishedServicesCaRotation(admin);

    const first = serve(0);
    const port = Number(first.url.port);
    configuration.objectStorage = { ...storage, endpoint: first.url.origin, forcePathStyle: true, caFile: configuration.serviceCaFile };

    try {
      await expect(rotateServicesCa(admin, configuration, false, (status) => {
        if (status.error) {
          expect(status.phase).toBe("reissue");
          expect(status.error.message).toContain("Could not reach the S3 bucket");
          throw new Error("Stop while the endpoint still serves the original leaf");
        }
      })).rejects.toThrow("Stop while the endpoint still serves the original leaf");
    } finally {
      await first.stop(true);
    }

    const replacement = await readReplacementServicesCa(state);

    if (!replacement) throw new Error("The replacement CA is missing.");
    const overlap = `${replacement.trimEnd()}\n${original}`;
    expect(await trustForJoin()).toBe(overlap);
    expect(await readFile(configuration.serviceCaFile, "utf8")).toBe(overlap);
    expect(signedChecks).toBe(0);
    await expect(requireFinishedServicesCaRotation(admin)).rejects.toThrow("Finish or abort");
    await expect(rotateServicesCa(admin, configuration, true, () => {})).rejects.toThrow("Server certificate reissue has started");

    const reissued = new X509Certificate(await readFile(leaf.certificate));
    expect(reissued.verify(new X509Certificate(replacement).publicKey)).toBe(true);
    expect(reissued.verify(new X509Certificate(original).publicKey)).toBe(false);

    const second = serve(port);

    try {
      const phases: string[] = [];
      await rotateServicesCa(admin, configuration, false, (status) => {
        expect(status.error).toBeUndefined();
        phases.push(status.phase);
      });
      expect(phases).toEqual(["reissue", "reconnect", "retire", "complete"]);
      expect(signedChecks).toBeGreaterThanOrEqual(2);
    } finally {
      await second.stop(true);
    }

    expect(await trustForJoin()).toBe(replacement);
    expect(await readFile(configuration.serviceCaFile, "utf8")).toBe(replacement);
    expect(await readReplacementServicesCa(state)).toBeNull();
    await requireFinishedServicesCaRotation(admin);
    await expect(rotateServicesCa(admin, configuration, true, () => {})).rejects.toThrow("There is no CA rotation in progress");
  } finally {
    await rm(state, { recursive: true, force: true });
  }
}, 20_000);

test("a stopped enrolled peer blocks CA rotation and abort restores the original root", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  const state = await mkdtemp(join(tmpdir(), "services-ca-abort-"));

  try {
    const primary = crypto.randomUUID();
    const peer = crypto.randomUUID();
    const machines = createPostgresMachineRegistry(admin);
    const configuration = hostConfiguration(state, primary);
    await ensureServicesCa(state);

    const original = await readFile(configuration.serviceCaFile, "utf8");
    await machines.register({ id: primary, address: "localhost", release: "test", usesServicesCa: true });
    await machines.register({ id: peer, address: "peer.example.test", release: "test", usesServicesCa: true });
    await machines.remove(peer);

    await expect(rotateServicesCa(admin, configuration, false, (status) => {
      if (status.waiting?.length) {
        expect(status).toMatchObject({ phase: "trust", waiting: [{ id: peer, address: null }] });
        throw new Error("Stop while the other machine is offline");
      }
    })).rejects.toThrow("Stop while the other machine is offline");

    const replacement = await readReplacementServicesCa(state);

    if (!replacement) throw new Error("The replacement CA is missing.");
    const peerState = join(state, "peer");
    const peerConfiguration = hostConfiguration(peerState, peer);
    await mkdir(join(peerState, "tls"), { recursive: true });
    await registerWithServicesTrust(admin, peerConfiguration.serviceCaFile,
      () => machines.register({ id: peer, address: "peer.example.test", release: "test", usesServicesCa: true }));
    expect(await readFile(peerConfiguration.serviceCaFile, "utf8")).toBe(`${replacement.trimEnd()}\n${original}`);

    const syncPeer = createServicesTrustSync(admin, peerConfiguration, peer);
    await expect(rotateServicesCa(admin, configuration, true, (status) => {
      if (status.waiting?.length) {
        expect(status).toMatchObject({ phase: "abort", waiting: [{ id: peer }] });
        throw new Error("Stop before the other machine restores trust");
      }
    })).rejects.toThrow("Stop before the other machine restores trust");
    await Promise.all([syncPeer(), syncPeer()]);

    const phases: string[] = [];
    await rotateServicesCa(admin, configuration, true, ({ phase }) => { phases.push(phase); });
    expect(phases).toEqual(["abort", "aborted"]);
    expect(await readFile(peerConfiguration.serviceCaFile, "utf8")).toBe(original);
    expect(await readFile(configuration.serviceCaFile, "utf8")).toBe(original);
    expect(await readReplacementServicesCa(state)).toBeNull();
    await requireFinishedServicesCaRotation(admin);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
}, 20_000);
