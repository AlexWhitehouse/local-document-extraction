import { expect, test } from "bun:test";
import {
  acknowledgeMachinePeers, activeMachinePeers, claimMachineJoin, issueMachineJoin,
  machineJoinAdmitted, revokeMachineJoin, useMachineJoin,
} from "./postgresMachineJoins";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

const release = "registry-test";

test("registry tracks readiness and keeps managed and recently active machines during stale cleanup", async () => {
  await using database = await createTestControlDatabase({ DOCUMENT_EXTRACTION_RELEASE: release });
  const { admin } = database;
  const registry = createPostgresMachineRegistry(admin);
  const idle = crypto.randomUUID();
  const active = crypto.randomUUID();
  const services = crypto.randomUUID();
  const peer = crypto.randomUUID();
  const unknown = crypto.randomUUID();
  await registry.register({ id: idle, address: "idle.example.test", release: "unsupported", hostsManagedServices: false });
  await registry.register({ id: active, address: "active.example.test", name: "Active", release });
  await registry.register({ id: services, address: "services.example.test", release, hostsManagedServices: true });
  await registry.register({ id: peer, address: "peer.example.test", release, machineAddress: "192.0.2.40" });
  await admin.run("UPDATE machines SET managed_postgres_peer = '192.0.2.40' WHERE id = $1", peer);
  expect(await registry.compatibility()).toMatchObject({ schema_release: release });
  expect(await registry.list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: active, operator_name: "Active", update_required: false }),
    expect.objectContaining({ id: idle, update_required: true }),
  ]));
  expect(await registry.readiness(active, release)).toEqual({
    maintenance: false, registered: true, draining: false, release_supported: true, legacy_staging_required: false,
  });
  await admin.run("UPDATE installation_runtime SET oldest_supported_release = 'v1.0.0', legacy_staging_release = 'v1.0.0'");
  expect(await registry.readiness(active, release)).toMatchObject({ legacy_staging_required: true });
  await admin.run("UPDATE installation_runtime SET oldest_supported_release = 'v1.1.0'");
  expect(await registry.readiness(active, release)).toMatchObject({ legacy_staging_required: false });
  await registry.drain(active);
  expect(await registry.readiness(active, release)).toMatchObject({ draining: true });
  await registry.register({ id: active, address: "active.example.test", name: "Replacement", release });
  expect(await registry.readiness(active, release)).toMatchObject({ draining: false });

  const maintenance = crypto.randomUUID();
  await admin.run("UPDATE machines SET last_seen_at = clock_timestamp() - interval '1 day'");
  await registry.setMaintenance(true);
  await admin.run("UPDATE installation_runtime SET maintenance_id = $1 WHERE singleton", maintenance);
  expect(await registry.maintenanceId()).toBe(maintenance);
  expect(await registry.acknowledgeMaintenance(active, crypto.randomUUID())).toBe(0);
  expect(await registry.acknowledgeMaintenance(active, maintenance)).toBe(1);
  await expect(registry.register({ id: unknown, address: "new.example.test", release })).rejects.toThrow("while the installation is moving");
  await registry.removeStale(60_000);
  expect(await registry.list()).toHaveLength(4);

  await registry.setMaintenance(false);
  expect(await registry.heartbeat(active)).toBe(true);
  expect(await registry.heartbeat(unknown)).toBe(false);
  await registry.removeStale(60_000);
  expect(new Set((await registry.list()).map(({ id }) => id))).toEqual(new Set([active, services, peer]));
  expect(await registry.readiness(idle, release)).toMatchObject({ registered: false, release_supported: false });
  expect(await registry.remove(peer)).toBe(1);
});

test("online joins accept one redemption, admit the peer, and reject registration after revocation", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  const registry = createPostgresMachineRegistry(admin);
  const issuer = crypto.randomUUID();
  const id = crypto.randomUUID();
  const named = crypto.randomUUID();
  const now = new Date();
  const join = { id, issuer, kind: "online", secret: "online-one-time-code", peer: null, now } as const;
  const attempt = { ...join, peer: "192.0.2.41" };
  expect(await issueMachineJoin(admin, join)).toEqual(new Date(now.getTime() + 30 * 60_000));
  await expect(registry.register({ id, address: "joining.example.test", release })).rejects.toThrow("join has expired or was revoked");
  expect(await useMachineJoin(admin, { ...attempt, secret: "incorrect" })).toBe(false);
  expect((await Promise.all([useMachineJoin(admin, attempt), useMachineJoin(admin, attempt)])).sort()).toEqual([false, true]);

  await claimMachineJoin(admin, id, named, undefined);
  expect(await activeMachinePeers(admin)).toEqual([{ id: named, peer: attempt.peer, admitted: false }]);
  await acknowledgeMachinePeers(admin, [named]);
  expect(await machineJoinAdmitted(admin, named)).toEqual({ admitted: true, revoked: false });
  await registry.register({ id: named, address: "joining.example.test", release });
  await admin.run("UPDATE machine_joins SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", named);
  expect(await activeMachinePeers(admin)).toEqual([{ id: named, peer: attempt.peer, admitted: true }]);
  await revokeMachineJoin(admin, named);
  expect(await machineJoinAdmitted(admin, named)).toEqual({ admitted: true, revoked: true });
  expect(await activeMachinePeers(admin)).toEqual([]);
  await expect(registry.register({ id: named, address: "joining.example.test", release })).rejects.toThrow("join has expired or was revoked");
});

test("file joins retain their one-time code when a requested machine ID is already in use", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  const issuer = crypto.randomUUID();
  const id = crypto.randomUUID();
  const machineId = crypto.randomUUID();
  const now = new Date();
  const join = { id, issuer, kind: "file", secret: "file-one-time-code", peer: null, now } as const;
  await createPostgresMachineRegistry(admin).register({ id: issuer, address: "issuer.example.test", release });
  expect(await issueMachineJoin(admin, join)).toEqual(new Date(now.getTime() + 24 * 60 * 60_000));
  expect(await claimMachineJoin(admin, id, machineId, "incorrect")).toBe(false);
  await expect(claimMachineJoin(admin, id, issuer, join.secret)).rejects.toThrow("already in use");
  expect(await claimMachineJoin(admin, id, machineId, join.secret)).toBe(true);
  expect(await claimMachineJoin(admin, machineId, machineId, join.secret)).toBe(false);
  expect(await useMachineJoin(admin, { ...join, id: machineId })).toBe(false);

  const expired = { ...join, id: crypto.randomUUID(), secret: "expired-file-code", now: new Date(0) };
  await issueMachineJoin(admin, expired);
  expect(await useMachineJoin(admin, expired)).toBe(false);
});
