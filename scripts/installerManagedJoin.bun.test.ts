import { isJsonObject, isString, parseJson } from "../shared/json";
import { bindPostgresWorkspace, createApplicationPostgresPool, createPostgresMaintenanceDatabase, checkPostgres, createPostgresPool, postgresDatabase, postgresMachineUrl } from "../backend/src/postgresConnection";
import { beforeAll, expect, test } from "bun:test";
import { parseConfigurationValues, renderInstallerConfiguration } from "../backend/src/localConfigurationFile";
import { createHash, X509Certificate } from "node:crypto";
import { detectedMachineAddress, waitForMachineAddresses } from "../backend/src/machineAddresses";
import { serviceCertificateFiles, writeJoinCertificate } from "../backend/src/managedServiceCertificates";
import { servicesCaFile } from "../backend/src/managedServiceTrustPath";
import { parseMachineIdentity, readLocalConfiguration, requireInstallationSecrets } from "../backend/src/localConfiguration";
import { checkS3Bucket } from "../backend/src/s3Client";
import { createPostgresWorkspaceProductStore } from "../backend/src/postgresWorkspaceProductStore";
import { issueMachineJoin, revokeMachineJoin, useMachineJoin } from "../backend/src/postgresMachineJoins";
import { fetchJoinBundle, openJoinListener } from "./machineJoinTransport";
import { managedPostgresNetworkUrl, readJoinFile } from "./machineJoinBundle";
import { generateInstallationSecrets } from "./installerConfiguration";
import { managedServiceSettings } from "./managedServices";
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceCredentialVault } from "../backend/src/workspaceModelConfiguration";
import { createWaitFor } from "../backend/src/testing/waitFor";
import { joinPaths, passed, printedJoinCode, repository, testJoinPort, useInstallerRelease } from "./installerTestSupport";

const waitForRotationTest = createWaitFor({
  timeoutMs: 20_000,
  intervalMs: 100,
  alwaysProbe: true,
  timeoutMessage: (description) => `Timed out waiting for ${description}.`,
});

const installer = useInstallerRelease({ systemPath: true });

const { command, joinInstallArgs, joinTerminal } = installer;

let temporary: string;

beforeAll(() => {
  temporary = installer.temporary;
});

test("installed machines join with managed TLS on a separate interface, admit only joined peers, and revoke on removal", async () => {
  const peer = process.env.INSTALLER_TEST_MACHINE_ADDRESS ?? detectedMachineAddress();

  if (peer === "127.0.0.1") throw new Error("This test requires a non-loopback interface.");

  const fixture = join(temporary, "managed-machine-join");
  const first = joinPaths(fixture, "first");
  const second = joinPaths(fixture, "second");
  const third = joinPaths(fixture, "third");
  const fileJoin = joinPaths(fixture, "file");
  const interrupted = joinPaths(fixture, "interrupted");
  const bundlePath = join(fixture, "join.bundle");
  const publicAddress = "https://documents.example.test";

  try {
    const reservePort = () => Bun.serve({ hostname: peer, port: 0, fetch: () => new Response(null) });
    using postgresListener = reservePort();
    using objectsListener = reservePort();
    const postgresPort = postgresListener.port;
    const objectsPort = objectsListener.port;

    await mkdir(first.state, { recursive: true, mode: 0o700 });

    const settings = await managedServiceSettings(await realpath(first.state), ["postgres", "objects"], {
      postgresPort,
      objectsPort,
    });

    await mkdir(first.config, { recursive: true, mode: 0o700 });
    await writeFile(join(first.config, "config.env"), renderInstallerConfiguration("", {
      ...settings, ...generateInstallationSecrets({}), PORT: "0",
    }), { mode: 0o600 });

    passed(await command(joinInstallArgs(first, ["--non-interactive"])));
    await Promise.all([postgresListener.stop(true), objectsListener.stop(true)]);

    const issued = await joinTerminal([first.launcher, "add-machine"], [
      ["Public URL of your load balancer: ", publicAddress + "\n"],
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    if (issued.code !== 0) {
      for (const [directory, file] of [["postgres", "postgres.log"], ["objects", "rustfs.log"]]) {
        const log = await readFile(join(first.state, "services", directory!, file!), "utf8").catch(() => "");
        issued.output += log.split("\n").slice(-12).join("\n");
      }
    }

    passed(issued);
    const code = printedJoinCode(issued.output);
    expect(issued.output.split("\n").find((line) => line.includes("curl -fsSL"))?.trim()).toEndWith("--join");
    const details = parseJson(Buffer.from(code, "base64url").toString("utf8"));

    if (!isJsonObject(details)) throw new Error("Expected a join code object.");
    expect(Object.keys(details).sort()).toEqual(["address", "fingerprint", "id", "port", "secret", "serviceCaFingerprint"]);
    const firstSettings = parseConfigurationValues(await readFile(join(first.config, "config.env"), "utf8"));
    const pg = managedPostgresNetworkUrl(new URL(firstSettings.DOCUMENT_EXTRACTION_POSTGRES_URL!), peer);
    expect(pg.port).toBe(String(postgresPort));
    expect(new URL(firstSettings.DOCUMENT_EXTRACTION_S3_ENDPOINT!).port).toBe(String(objectsPort));
    pg.searchParams.set("sslrootcert", join(first.state, "tls/services-ca.pem"));
    await expect(checkPostgres(pg)).rejects.toThrow("Could not connect to PostgreSQL");
    const mismatch = Buffer.from(JSON.stringify({ ...details, fingerprint: "0".repeat(64) })).toString("base64url");
    await expect(fetchJoinBundle(mismatch)).rejects.toThrow("fingerprint");

    const installed = await joinTerminal(joinInstallArgs(second, ["--join"]), [
      ["Machine join code (hidden)", code + "\n"],
      ["Load balancer address [", "127.0.0.1\n"],
    ]);

    passed(installed);
    expect(installed.answered).toBe(2);
    expect(installed.output).not.toContain(code);
    expect(installed.output).toMatch(/Add 127\.0\.0\.1:[1-9]\d* to your load balancer/);
    await expect(checkPostgres(pg)).resolves.toBeUndefined();
    await verifyCertificateRenewal(first, peer, pg);
    const rotatedCaFingerprint = await verifyCertificateRotation(first, second, peer, pg);
    await expect(fetchJoinBundle(code)).rejects.toThrow();
    expect(await Bun.file(join(second.state, "tls/services-ca.key")).exists()).toBe(false);
    expect((await command([first.launcher, "leave", "--confirm-recovery-kit"])).output).toContain("Run move-data");

    const interruptedInvitation = await joinTerminal([first.launcher, "add-machine"], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    passed(interruptedInvitation);
    const interruptedCode = printedJoinCode(interruptedInvitation.output);
    const interruptedArgs = joinInstallArgs(interrupted, ["--join", interruptedCode]);
    const cancelled = await joinTerminal(interruptedArgs, [["Load balancer address [", "\x03"]]);
    expect(cancelled.answered).toBe(1);
    expect(cancelled.code).not.toBe(0);
    expect(await readdir(interrupted.state)).toEqual([".pending-machine-join"]);
    expect(await Bun.file(join(interrupted.config, "config.env")).exists()).toBe(false);
    const repeated = await command(interruptedArgs);
    expect(repeated.code).toBe(1);
    expect(repeated.output).toContain("An interrupted machine join was recorded");
    expect(repeated.output).toContain("Request a fresh join code or bundle");
    await expect(fetchJoinBundle(interruptedCode)).rejects.toThrow();
    const interruptedGrant = parseJson(Buffer.from(interruptedCode, "base64url").toString("utf8"));

    if (!isJsonObject(interruptedGrant) || !isString(interruptedGrant.id)) throw new Error("Expected the abandoned join grant ID.");
    passed(await command([first.launcher, "remove-machine", interruptedGrant.id]));

    const forwarded = await joinTerminal([second.launcher, "add-machine"], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    passed(forwarded);
    expect(parseJson(Buffer.from(printedJoinCode(forwarded.output), "base64url").toString("utf8")))
      .toMatchObject({ serviceCaFingerprint: rotatedCaFingerprint });
    passed(await command(joinInstallArgs(third, ["--non-interactive", "--join", printedJoinCode(forwarded.output)])));
    const thirdSettings = parseConfigurationValues(await readFile(join(third.config, "config.env"), "utf8"));
    const status = await command([second.launcher, "status"]);
    passed(status);
    expect(status.output).toContain(thirdSettings.DOCUMENT_EXTRACTION_MACHINE_ID);
    passed(await command([second.launcher, "remove-machine", thirdSettings.DOCUMENT_EXTRACTION_MACHINE_ID!]));
    await expect(checkPostgres(pg)).resolves.toBeUndefined();

    if (!isString(details.id)) throw new Error("Expected the joined machine ID.");
    const machineUrl = postgresMachineUrl(pg, details.id);
    const appSession = createApplicationPostgresPool(machineUrl, firstSettings.BETTER_AUTH_SECRET!, 1);
    const session = createPostgresPool(machineUrl, { max: 1, onIdleError: () => {} });
    const survivor = createPostgresPool(pg, { max: 1 });
    const host = createPostgresMaintenanceDatabase(new URL(firstSettings.DOCUMENT_EXTRACTION_POSTGRES_URL!));

    try {
      const backend = await postgresDatabase(session).get<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      const appBackend = await postgresDatabase(appSession).get<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      if (!backend || !appBackend) throw new Error("Expected both admitted PostgreSQL sessions.");
      const survivingBackend = await postgresDatabase(survivor).get<{ pid: number }>("SELECT pg_backend_pid() AS pid");

      if (!survivingBackend) throw new Error("Expected an unrelated PostgreSQL session.");
      const left = await command([second.launcher, "leave"]);
      passed(left);
      expect(left.output).toMatch(/Closed [1-9][0-9]* PostgreSQL session/);
      expect(left.output).toContain("S3 access keys and installation secrets are still valid");
      expect(await host.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1", backend.pid)).toBeNull();
      expect(await host.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1", appBackend.pid)).toBeNull();
      expect(await host.db.get("SELECT 1 FROM pg_stat_activity WHERE pid = $1", survivingBackend.pid)).not.toBeNull();
    } finally {
      await Promise.all([appSession.end(), session.end(), survivor.end(), host.close()]);
    }

    await expect(checkPostgres(pg)).rejects.toThrow("Could not connect to PostgreSQL");

    const offline = await joinTerminal([first.launcher, "add-machine", "--file", bundlePath], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
      ["New machine's PostgreSQL source IP address: ", peer + "\n"],
    ]);

    passed(offline);
    const passphrase = /Passphrase: ([A-Za-z0-9_-]+)/.exec(offline.output)?.[1];

    if (!passphrase) throw new Error("Expected an offline join passphrase.");
    await expect(readJoinFile(bundlePath, "wrong passphrase")).rejects.toThrow();
    const opened = await readJoinFile(bundlePath, passphrase);
    expect(opened.bundle.serviceCa).toContain("BEGIN CERTIFICATE");
    expect(opened.bundle.serviceCa).not.toContain("PRIVATE KEY");
    expect(opened.bundle.serviceCaFingerprint).toBe(rotatedCaFingerprint);

    passed(await joinTerminal(joinInstallArgs(fileJoin, ["--non-interactive", "--join-file", bundlePath]), [
      ["Join bundle passphrase: ", passphrase + "\n"],
    ], { DOCUMENT_EXTRACTION_MACHINE_ID: "offline-peer" }));
    const offlineId = parseMachineIdentity("offline-peer").id;
    const database = createPostgresMaintenanceDatabase(new URL(firstSettings.DOCUMENT_EXTRACTION_POSTGRES_URL!));

    try {
      expect(await database.db.get(`SELECT operator_name FROM machines WHERE id = $1`, offlineId)).toEqual({ operator_name: "offline-peer" });
      expect(await useMachineJoin(database.db, {
        id: offlineId, kind: "file", peer: null, secret: opened.secret, now: new Date(),
      })).toBe(false);
      await verifyExpiredJoins(database.db, opened.bundle, first.state);
      passed(await command([fileJoin.launcher, "leave"]));
      expect(await database.db.get(`SELECT revoked_at IS NOT NULL AS revoked, admitted_at IS NOT NULL AS admitted
        FROM machine_joins WHERE id = $1`, offlineId)).toEqual({ revoked: true, admitted: false });
    } finally {
      await database.close();
    }

    expect((await command([first.launcher, "leave"])).output).toContain("current recovery kit");
    passed(await command([first.launcher, "leave", "--confirm-recovery-kit"]));
  } finally {
    for (const machine of [fileJoin, interrupted, third, second, first]) {
      if (await Bun.file(machine.launcher).exists()) await command([machine.launcher, "stop"]);
    }
  }
}, 220_000);

async function verifyCertificateRenewal(first: ReturnType<typeof joinPaths>, peer: string, pg: URL) {
  const config = join(first.config, "config.env");
  const old = await readFile(config, "utf8");
  await appendFile(config, "\nDOCUMENT_EXTRACTION_MACHINE_ADDRESS=192.0.2.123\n");

  try {
    const doctor = await command([first.launcher, "doctor"]);
    expect(doctor.output).toContain("Configured local address is missing: 192.0.2.123");
  } finally {
    await writeFile(config, old);
  }

  const testCa = join(first.state, "tls/services-ca.pem");
  const testKey = join(first.state, "tls/services-ca.key");
  const database = createPostgresMaintenanceDatabase(pg);
  const services = ["postgres", "objects"] as const;
  const certificates = services.map((service) => serviceCertificateFiles(first.state, service));

  async function shortenCertificates() {
    for (const certificate of certificates) {
      const request = join(certificate.directory, "short.csr");
      const extension = join(certificate.directory, "short.conf");
      const replacement = join(certificate.directory, "short.pem");
      await writeFile(extension, `subjectAltName=IP:127.0.0.1,IP:${peer}\nextendedKeyUsage=serverAuth\n`);
      passed(await command(["openssl", "req", "-new", "-key", certificate.key,
        "-subj", "/CN=Certificate renewal fixture", "-out", request]));
      passed(await command(["openssl", "x509", "-req", "-in", request, "-CA", testCa, "-CAkey", testKey,
        "-set_serial", `0x${crypto.randomUUID().replaceAll("-", "")}`, "-days", "5", "-sha256",
        "-extfile", extension, "-out", replacement]));
      await rename(replacement, certificate.certificate);
    }
  }

  async function currentCertificateLifetimes() {
    return Promise.all(certificates.map(async ({ certificate }) =>
      (Date.parse(new X509Certificate(await readFile(certificate)).validTo) - Date.now()) / (24 * 60 * 60_000),
    ));
  }

  try {
    await database.db.run(`
      UPDATE scheduled_tasks SET next_run_at = clock_timestamp() + interval '1 day'
      WHERE name = 'managed-service-certificates'`);
    await shortenCertificates();
    expect((await command([first.launcher, "status"])).output).toContain("TLS certificate expires");
    expect((await command([first.launcher, "doctor"])).output).toContain("TLS certificate expires");
    passed(await command([first.launcher, "start"]));
    expect((await currentCertificateLifetimes()).every((days) => days > 350)).toBe(true);
    await expect(checkPostgres(pg)).resolves.toBeUndefined();

    await shortenCertificates();
    await database.db.run(`
      UPDATE scheduled_tasks SET next_run_at = clock_timestamp()
      WHERE name = 'managed-service-certificates'`);

    for (let attempt = 0; attempt < 60; attempt++) {
      if ((await currentCertificateLifetimes()).every((days) => days > 350)) break;
      await Bun.sleep(200);
    }

    expect((await currentCertificateLifetimes()).every((days) => days > 350)).toBe(true);
    await expect(checkPostgres(pg)).resolves.toBeUndefined();
    passed(await command([first.launcher, "doctor"]));
  } finally {
    await database.close();
  }
}

async function interruptRotation(machine: ReturnType<typeof joinPaths>, marker: string, args: string[] = []) {
  const child = Bun.spawn([machine.launcher, "rotate-ca", ...args], {
    cwd: repository,
    env: { HOME: process.env.HOME!, PATH: installer.path, TMPDIR: tmpdir() },
    stdout: "pipe",
    stderr: "pipe",
  });

  const errors = new Response(child.stderr).text();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const timer = setTimeout(() => child.kill("SIGTERM"), 24_000);
  let output = "";

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;
      output += chunk.value;

      if (output.includes(marker)) child.kill("SIGTERM");
    }

    if (!output.includes(marker) || await child.exited !== 143)
      throw new Error(`Could not interrupt CA rotation at ${marker}:\n${output}\n${await errors}`);
  } finally {
    clearTimeout(timer);
    child.kill("SIGTERM");
    await reader.cancel();
    await child.exited;
  }
}

async function verifyCertificateRotation(
  first: ReturnType<typeof joinPaths>, second: ReturnType<typeof joinPaths>, peer: string, pg: URL,
) {
  const originalCa = await readFile(servicesCaFile(first.state), "utf8");
  const oldCaPath = join(first.state, "original-ca.pem");
  await writeFile(oldCaPath, originalCa, { mode: 0o600 });
  const originalPg = new URL(pg);
  originalPg.searchParams.set("sslrootcert", oldCaPath);
  const settings = parseConfigurationValues(await readFile(join(first.config, "config.env"), "utf8"));
  const local = readLocalConfiguration({ environment: { ...settings, DOCUMENT_EXTRACTION_STATE_DIR: first.state } });
  requireInstallationSecrets(local);

  if (!local.postgresUrl || !local.objectStorage) throw new Error("Missing managed service test configuration.");
  const storage = local.objectStorage;
  const initialKey = await readFile(join(first.state, "tls/services-ca.key"), "utf8");
  const firstApp = JSON.parse(await readFile(join(first.root, "running.json"), "utf8"));
  const secondApp = JSON.parse(await readFile(join(second.root, "running.json"), "utf8"));
  const apps = [firstApp, secondApp];
  const database = createPostgresMaintenanceDatabase(local.postgresUrl);
  const pool = createApplicationPostgresPool(local.postgresUrl, local.auth.secret, 1);
  const release = Promise.withResolvers<void>();
  let gatewayCalls = 0;

  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    await request.arrayBuffer();
    gatewayCalls += 1;
    await release.promise;

    return Response.json({ choices: [{ message: { content: JSON.stringify({
      results: [{ field_id: "reference", status: "ok", answer: "rotated", confidence: 1, evidence: "Reference" }],
    }) } }] });
  } });

  let traffic: Promise<void> | undefined;
  let stopTraffic = false;
  const errors: string[] = [];

  try {
    await interruptRotation(first, "Waiting for machines to install");
    await waitForRotationTest(async () => (await readFile(servicesCaFile(second.state), "utf8")) !== originalCa, "the overlap bundle");
    await checkPostgres(originalPg);
    await checkS3Bucket(storage, originalCa);

    await interruptRotation(first, "Waiting for machines to restore", ["--abort"]);
    passed(await command([first.launcher, "rotate-ca", "--abort"]));
    expect(await readFile(servicesCaFile(first.state), "utf8")).toBe(originalCa);
    expect(await readFile(servicesCaFile(second.state), "utf8")).toBe(originalCa);
    expect(await readFile(join(first.state, "tls/services-ca.key"), "utf8") === initialKey).toBe(true);
    await checkPostgres(originalPg);
    await checkS3Bucket(storage, originalCa);

    const workspace = "rotation-workspace";
    const user = "rotation-user";
    const apiKey = "rotation-workspace-api-key";
    const template = "rotation-template";
    const timestamp = new Date().toISOString();
    await database.db.run('INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $1, $2, true)', user, "rotation@example.test");
    await database.db.run(`
      INSERT INTO workspaces (id, name, created_at, created_by_user_id, api_key_hash) VALUES ($1, $1, $2, $3, $4)
    `, workspace, timestamp, user, createHash("sha256").update(apiKey).digest("hex"));
    await database.db.run("INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'owner', $3)",
      workspace, user, timestamp);
    const store = createPostgresWorkspaceProductStore(bindPostgresWorkspace(pool, workspace));

    try {
      await store.createTemplate({
        templateId: template, name: template, description: template, tags: [], createdAt: timestamp,
        fields: [{ id: "reference", name: "Reference", description: "Reference", data_type: "string" }],
      });
      await store.postgresModelConfiguration.put({
        expectedRevision: null,
        updatedAt: timestamp,
        configuration: {
          gateway_url: `http://127.0.0.1:${gateway.port}/v1`, model_name: "test/rotation",
          credential_ciphertext: createWorkspaceCredentialVault({ key: local.modelCredentialKey }).encrypt(workspace, "test-only"),
          sequential_calls: false, supports_pdf_input: true, supports_structured_output: true,
        },
      });
    } finally {
      await store.close();
    }

    const image = new Blob([Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64",
    )], { type: "image/png" });

    const authorization = `Bearer ${apiKey}`;

    const submit = async (origin: string) => {
      const body = new FormData();
      body.append("document", image, "rotation.png");
      body.append("template_id", template);
      const response = await fetch(origin + "/v1/extract", { method: "POST", body, headers: { authorization } });
      const result = parseJson(await response.text());

      if (!response.ok || !isJsonObject(result) || !isString(result.job_id))
        throw new Error(`Could not submit a job during rotation: ${response.status} ${JSON.stringify(result)}`);

      return result.job_id;
    };

    const job = await submit(secondApp.origin);
    await waitForRotationTest(() => Promise.resolve(gatewayCalls > 0), "the first job to reach the gateway");

    traffic = (async () => {
      while (!stopTraffic) {
        await Promise.all(apps.map(async ({ origin }) => {
          try {
            const [ready, status] = await Promise.all([
              fetch(origin + "/v1/ready"),
              fetch(origin + `/v1/jobs/${job}`, { headers: { authorization } }),
            ]);

            if (!ready.ok || !status.ok) errors.push(`${origin}: readiness ${ready.status}, job ${status.status}`);
            await Promise.all([ready.body?.cancel(), status.body?.cancel()]);
          } catch (error) {
            errors.push(String(error));
          }
        }));
        await Bun.sleep(50);
      }
    })();

    await interruptRotation(first, "Waiting for machines to install");
    const replacement = await database.db.get<{ new_ca: string }>("SELECT new_ca FROM service_ca_rotation");

    if (!replacement) throw new Error("The replacement CA was not published.");
    const fingerprint = new X509Certificate(replacement.new_ca).fingerprint256.replaceAll(":", "").toLowerCase();

    const issued = await joinTerminal([first.launcher, "add-machine"], [
      ["Load balancer address [", "127.0.0.1\n"],
      ["Machine-to-machine address [", peer + "\n"],
    ], await testJoinPort());

    passed(issued);
    const code = printedJoinCode(issued.output);

    expect(parseJson(Buffer.from(code, "base64url").toString("utf8"))).toMatchObject({ serviceCaFingerprint: fingerprint });
    const overlapJoin = await fetchJoinBundle(code);

    expect(overlapJoin.serviceCa).toBe(`${replacement.new_ca.trimEnd()}\n${originalCa}`);
    await revokeMachineJoin(database.db, overlapJoin.id);

    await interruptRotation(first, "Reissuing the managed service certificates");
    const rejected = await command([first.launcher, "rotate-ca", "--abort"]);
    expect(rejected.code).toBe(1);
    expect(rejected.output).toContain("Server certificate reissue has started");

    await interruptRotation(first, "Waiting for machines to verify connections");
    const secondJob = await submit(secondApp.origin);
    release.resolve();
    await interruptRotation(first, "Waiting for machines to remove the old CA");
    passed(await command([first.launcher, "rotate-ca"]));

    for (const jobId of [job, secondJob]) {
      await waitForRotationTest(async () => {
        const row = await database.db.get<{ status: string; completed_attempt: number }>(
          "SELECT status, completed_attempt FROM jobs WHERE id = $1", jobId,
        );

        if (row?.status === "failed") throw new Error(`Job ${jobId} failed during CA rotation.`);

        return row?.status === "completed" && row.completed_attempt === 1;
      }, `job ${jobId} to complete on its first attempt`);
    }

    expect(gatewayCalls).toBe(2);
    expect(errors).toEqual([]);
    expect(await readFile(servicesCaFile(first.state), "utf8")).toBe(replacement.new_ca);
    expect(await readFile(servicesCaFile(second.state), "utf8")).toBe(replacement.new_ca);
    expect(await readFile(join(first.state, "tls/services-ca.key"), "utf8") === initialKey).toBe(false);
    expect(await database.db.get("SELECT phase, old_ca FROM service_ca_rotation")).toEqual({ phase: "complete", old_ca: null });
    await expect(checkPostgres(originalPg)).rejects.toThrow("Could not connect to PostgreSQL");
    await expect(checkS3Bucket(storage, originalCa)).rejects.toThrow("Could not reach the S3 bucket");
    await checkPostgres(pg);
    await checkS3Bucket(storage, replacement.new_ca);

    for (const [index, machine] of [first, second].entries()) {
      const current = JSON.parse(await readFile(join(machine.root, "running.json"), "utf8"));
      expect(current.pid).toBe(apps[index].pid);
    }

    return fingerprint;
  } finally {
    stopTraffic = true;
    release.resolve();
    await traffic;
    await gateway.stop(true);
    await pool.end();
    await database.close();
  }
}

async function verifyExpiredJoins(
  db: import("../backend/src/postgresConnection").PostgresDatabase,
  original: import("./machineJoinBundle").JoinBundle,
  state: string,
) {
  const now = new Date();
  const id = crypto.randomUUID();
  const issuer = crypto.randomUUID();
  const secret = crypto.randomUUID();

  await issueMachineJoin(db, { id, issuer, kind: "file", secret, peer: null, now });
  expect(await useMachineJoin(db, {
    id, kind: "file", secret, peer: null, now: new Date(now.getTime() + 24 * 60 * 60_000),
  })).toBe(false);
  await revokeMachineJoin(db, id);
  const directory = await mkdtemp(join(state, "expiry-"));

  try {
    let clock = now;
    const tls = await writeJoinCertificate(directory, "127.0.0.1");

    const onlineId = crypto.randomUUID();

    const listener = await openJoinListener({
      db, bundle: { ...original, id: onlineId }, issuer, address: "127.0.0.1", port: 0, ...tls, now: () => clock,
    });

    try {
      clock = new Date(now.getTime() + 30 * 60_000);
      await expect(fetchJoinBundle(listener.code)).rejects.toThrow("expired");
      await Bun.sleep(100);
      await expect(fetchJoinBundle(listener.code)).rejects.toThrow("Could not reach");
    } finally {
      listener.stop();
      await revokeMachineJoin(db, onlineId);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("startup retries until its overlay address appears", async () => {
  const addresses = ["overlay.machine.test"];
  let checks = 0;
  await waitForMachineAddresses(addresses, 2_000, async (configured) => {
    expect(configured).toEqual(addresses);
    checks += 1;

    return checks === 1 ? addresses : [];
  });
  expect(checks).toBe(2);
});
