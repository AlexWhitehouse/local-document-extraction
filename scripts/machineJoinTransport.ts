import { X509Certificate } from "node:crypto";
import { connect } from "node:tls";
import { isJsonObject, isString, parseJson } from "../shared/json";
import { addressWithPort, isMachineAddress, normalizedIp } from "../backend/src/machineAddresses";
import { machineJoinAdmitted, issueMachineJoin, revokeMachineJoin, useMachineJoin } from "../backend/src/postgresMachineJoins";
import type { PostgresDatabase } from "../backend/src/postgresConnection";
import { certificateFingerprint, isMachineId, joinPeerAddress, parseJoinBundle, type JoinBundle } from "./machineJoinBundle";

type JoinCode = { address: string; port: number; fingerprint: string; id: string; secret: string; serviceCaFingerprint?: string };

function decodeJoinCode(encoded: string): JoinCode {
  if (!/^[a-zA-Z0-9_-]{1,1024}$/.test(encoded)) throw new Error("Invalid machine join code.");
  const value = parseJson(Buffer.from(encoded, "base64url").toString("utf8"));

  if (!isJsonObject(value) || !isString(value.address) || !isMachineAddress(value.address) ||
    !Number.isInteger(value.port) || !isString(value.fingerprint) || !/^[a-f0-9]{64}$/.test(value.fingerprint) ||
    !isString(value.id) || !isMachineId(value.id) || !isString(value.secret) || !/^[a-f0-9]{64}$/.test(value.secret))
    throw new Error("Invalid machine join code.");
  const port = Number(value.port);
  const serviceCaFingerprint = value.serviceCaFingerprint;

  if (port < 1 || port > 65535) throw new Error("Invalid machine join port.");

  if (serviceCaFingerprint !== undefined && (!isString(serviceCaFingerprint) || !/^[a-f0-9]{64}$/.test(serviceCaFingerprint)))
    throw new Error("Invalid services CA fingerprint in the machine join code.");

  const code: JoinCode = { address: value.address, port, fingerprint: value.fingerprint, id: value.id, secret: value.secret };

  if (serviceCaFingerprint) code.serviceCaFingerprint = serviceCaFingerprint;

  return code;
}

function pinCertificate({ address, port, fingerprint }: JoinCode) {
  return new Promise<{ certificate: string; localAddress: string | undefined }>((resolve, reject) => {
    const socket = connect({ host: address, port, rejectUnauthorized: false });
    const timeout = setTimeout(() => socket.destroy(new Error("The join listener did not respond.")), 5_000);

    socket.once("error", () => reject(new Error("Could not reach the machine join listener.")));
    socket.once("close", () => {
      clearTimeout(timeout);
      reject(new Error("The machine join listener closed before TLS verification."));
    });
    socket.once("secureConnect", () => {
      try {
        const peer = new X509Certificate(socket.getPeerCertificate().raw);

        if (certificateFingerprint(peer) !== fingerprint) throw new Error("The join listener certificate fingerprint does not match this code.");
        resolve({ certificate: peer.toString(), localAddress: socket.localAddress });
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
  });
}

export async function fetchJoinBundle(value: string) {
  const code = decodeJoinCode(value);
  const { certificate, localAddress } = await pinCertificate(code);

  const result = await fetch(`https://${addressWithPort(code.address, code.port)}/join`, {
    method: "POST", headers: { authorization: `Bearer ${code.secret}` },
    tls: { ca: certificate, rejectUnauthorized: true }, redirect: "error", signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new Error("Could not fetch a bundle from the verified join listener.");
  });

  if (!result.ok) throw new Error("The join code expired, was used, or the services host could not authorize this machine.");
  const bundle = parseJoinBundle(parseJson(await result.text()));

  if (bundle.id !== code.id) throw new Error("The join bundle does not match the join code.");

  if (code.serviceCaFingerprint && bundle.serviceCaFingerprint !== code.serviceCaFingerprint)
    throw new Error("The join bundle services CA fingerprint does not match the join code.");

  return { ...bundle, machineAddress: localAddress ? normalizedIp(localAddress) : bundle.machineAddress };
}

export async function waitForMachineAdmission(db: PostgresDatabase, id: string, desired: boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const grant = await machineJoinAdmitted(db, id);

    if (grant && grant.admitted === desired && grant.revoked === !desired) return;
    await Bun.sleep(200);
  }

  throw new Error("The managed PostgreSQL host did not reload its machine access rules. Check that its application is running.");
}

export async function openJoinListener({
  db, bundle, issuer, address, port, bindAddress = address, certificate, key, now = () => new Date(), close,
}: {
  db: PostgresDatabase; bundle: JoinBundle; issuer: string; address: string; port: number; bindAddress?: string;
  certificate: string; key: string; now?: () => Date; close?: () => void;
}) {
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const fingerprint = certificateFingerprint(new X509Certificate(certificate));
  let expiresAt: Date | undefined;
  let finished = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  const listener = Bun.serve({
    hostname: bindAddress, port, tls: { cert: certificate, key }, maxRequestBodySize: 1024, idleTimeout: 30,
    async fetch(request, server) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/join") return new Response(null, { status: 404 });

      if (request.headers.get("authorization") !== `Bearer ${secret}`) return new Response(null, { status: 401 });

      if (finished || !expiresAt || now() >= expiresAt) {
        setTimeout(stop, 0);

        return new Response(null, { status: 410 });
      }

      const incoming = server.requestIP(request)?.address;
      const peer = incoming ? joinPeerAddress(normalizedIp(incoming)) : null;
      const used = await useMachineJoin(db, { id: bundle.id, secret, peer: bundle.databaseTls ? peer : null, kind: "online", now: now() });

      if (!used) return new Response(null, { status: 410 });
      finished = true;

      try {
        if (bundle.databaseTls) {
          if (!peer) throw new Error("The machine's network address is unavailable.");
          await waitForMachineAdmission(db, bundle.id, true);
        }

        return Response.json({ ...bundle, machineAddress: peer });
      } catch {
        await revokeMachineJoin(db, bundle.id);

        return new Response(null, { status: 503 });
      } finally {
        setTimeout(stop, 0);
      }
    },
  });

  function stop() {
    clearTimeout(expiry);
    void listener.stop().finally(close);
  }

  try {
    expiresAt = await issueMachineJoin(db, { id: bundle.id, issuer, kind: "online", secret, peer: null, now: now() });
    expiry = setTimeout(stop, expiresAt.getTime() - now().getTime());

    const code: JoinCode = { address, port: listener.port ?? port, fingerprint, id: bundle.id, secret };

    if (bundle.serviceCaFingerprint) code.serviceCaFingerprint = bundle.serviceCaFingerprint;

    return { code: Buffer.from(JSON.stringify(code)).toString("base64url"), expiresAt, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
