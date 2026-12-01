import { postgresEventPublisher } from "./installationEvents";
import type { LocalConfiguration } from "./localConfiguration";
import { reloadManagedPostgres } from "./localManagedServiceResources";
import {
  discardReplacementServicesCa, hasServicesCaKey, installServicesTrust, promoteServicesCaKey,
  readReplacementServicesCa, readServicesCa, reissueServiceCertificates, stageServicesCa,
} from "./managedServiceCertificates";
import { servicesCaFile } from "./managedServiceTrustPath";
import { checkManagedPostgresListener, checkPostgres, type PostgresDatabase } from "./postgresConnection";
import { checkS3Bucket } from "./s3Client";

type Phase = "trust" | "reissue" | "reconnect" | "retire" | "abort" | "complete" | "aborted";

type Rotation = { id: string; phase: Phase; old_ca: string | null; new_ca: string };

type Machine = { id: string; address: string | null };

function readRotation(db: PostgresDatabase) {
  return db.get<Rotation>("SELECT id, phase, old_ca, new_ca FROM service_ca_rotation WHERE singleton");
}

function trustBundle({ phase, old_ca, new_ca }: Rotation) {
  if (phase === "abort" || phase === "aborted") {
    if (!old_ca) throw new Error("The original services CA is missing from the rotation.");

    return old_ca;
  }

  if (phase === "retire" || phase === "complete") return new_ca;

  if (!old_ca) throw new Error("The original services CA is missing from the rotation.");

  // The first certificate is the new CA, which join codes and files fingerprint.
  return `${new_ca.trimEnd()}\n${old_ca}`;
}

async function withStableRotation<T>(db: PostgresDatabase, work: (tx: PostgresDatabase, rotation: Rotation | null) => Promise<T>) {
  return db.transaction(async (tx) => {
    // Synchronize trust-file I/O even when no rotation row exists yet.
    await tx.run("SET LOCAL idle_in_transaction_session_timeout = '30s'; LOCK TABLE service_ca_rotation IN SHARE MODE");

    return work(tx, await readRotation(tx));
  });
}

export function withJoinServicesTrust<T>(db: PostgresDatabase, path: string, issue: (trust: string | null) => Promise<T>) {
  return withStableRotation(db, async (_tx, rotation) => issue(rotation ? trustBundle(rotation) : await readServicesCa(path)));
}

export function registerWithServicesTrust(
  db: PostgresDatabase, path: string | undefined, register: () => Promise<void>,
) {
  if (!path) return register();

  return withStableRotation(db, async (_tx, rotation) => {
    if (rotation) await installServicesTrust(path, trustBundle(rotation));
    await register();
  });
}

async function checkReplacementChain(configuration: LocalConfiguration, ca: string) {
  const { machineAddress, managedServices, joinedManagedPostgres, postgresUrl, objectStorage } = configuration;
  const checks: Promise<void>[] = [];

  if (managedServices.includes("postgres") && machineAddress && postgresUrl)
    checks.push(checkManagedPostgresListener(machineAddress, Number(postgresUrl.searchParams.get("port") ?? 5432), ca));
  else if (joinedManagedPostgres && postgresUrl) checks.push(checkPostgres(postgresUrl, undefined, ca));

  if (objectStorage?.caFile) checks.push(checkS3Bucket(objectStorage, ca));
  await Promise.all(checks);
}

async function confirm(db: PostgresDatabase, machineId: string, { id, phase }: Rotation) {
  await db.run(`
    INSERT INTO service_ca_confirmations (machine_id, rotation_id, phase)
    SELECT id, $2, $3 FROM machines WHERE id = $1
    ON CONFLICT (machine_id) DO UPDATE SET rotation_id = EXCLUDED.rotation_id, phase = EXCLUDED.phase
  `, machineId, id, phase);
}

export function createServicesTrustSync(db: PostgresDatabase, configuration: LocalConfiguration, machineId: string) {
  const { serviceCaFile } = configuration;
  let inProgress: Promise<void> | undefined;

  async function sync() {
    const reconnect = await withStableRotation(db, async (tx, rotation) => {
      if (!rotation) return;
      await installServicesTrust(serviceCaFile, trustBundle(rotation));

      const { id, phase } = rotation;

      if (phase === "complete" || phase === "aborted" || phase === "reissue") return;

      const confirmed = await tx.get(`
        SELECT 1 FROM service_ca_confirmations WHERE machine_id = $1 AND rotation_id = $2 AND phase = $3
      `, machineId, id, phase);

      if (confirmed) return;

      if (phase === "reconnect") return rotation;
      await confirm(tx, machineId, rotation);
    });

    if (!reconnect) return;
    await checkReplacementChain(configuration, reconnect.new_ca);
    await withStableRotation(db, async (tx, rotation) => {
      if (rotation?.id === reconnect.id && rotation.phase === "reconnect") await confirm(tx, machineId, rotation);
    });
  }

  return () => {
    inProgress ??= sync().finally(() => { inProgress = undefined; });

    return inProgress;
  };
}

function withRotationLock<T>(db: PostgresDatabase, work: (tx: PostgresDatabase, rotation: Rotation | null) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.run("LOCK TABLE service_ca_rotation IN SHARE ROW EXCLUSIVE MODE");

    return work(tx, await readRotation(tx));
  });
}

async function changePhase(tx: PostgresDatabase, rotation: Rotation, phase: Phase): Promise<Rotation> {
  await tx.run(`
    UPDATE service_ca_rotation SET phase = $1, old_ca = CASE WHEN $1 = 'complete' THEN NULL ELSE old_ca END
    WHERE singleton
  `, phase);
  await postgresEventPublisher(tx)({ kind: "servicesCa", rotationId: rotation.id });

  return { ...rotation, phase };
}

function isFinished(phase: Phase) {
  return phase === "complete" || phase === "aborted";
}

export async function requireFinishedServicesCaRotation(db: PostgresDatabase) {
  const rotation = await readRotation(db);

  if (rotation && !isFinished(rotation.phase)) throw new Error("Finish or abort the services CA rotation before moving installation data.");
}

async function beginRotation(db: PostgresDatabase, state: string, abort: boolean) {
  return withRotationLock(db, async (tx, current) => {
    const staged = await readReplacementServicesCa(state);

    if (current && !isFinished(current.phase)) {
      if (!abort) return current;

      if (current.phase === "trust") return changePhase(tx, current, "abort");

      if (current.phase === "abort") return current;
      throw new Error("Server certificate reissue has started. Run document-extraction rotate-ca to finish.");
    }

    // If the previous invocation stopped after committing its last phase, finish its file cleanup.
    if (current && staged === current.new_ca) {
      await discardReplacementServicesCa(state);

      if (abort && current.phase === "complete") throw new Error("The CA rotation has already completed.");

      return current;
    }

    if (abort) {
      if (!staged && current?.phase === "complete") throw new Error("There is no CA rotation in progress.");
      await discardReplacementServicesCa(state);

      return null;
    }

    const oldCa = current ? trustBundle(current) : await readServicesCa(servicesCaFile(state));

    if (!oldCa) throw new Error("The current services CA is missing.");
    const rotation: Rotation = { id: crypto.randomUUID(), phase: "trust", old_ca: oldCa, new_ca: await stageServicesCa(state, oldCa) };
    await tx.run(`
      INSERT INTO service_ca_rotation (singleton, id, phase, old_ca, new_ca) VALUES (true, $1, $2, $3, $4)
      ON CONFLICT (singleton) DO UPDATE
        SET id = EXCLUDED.id, phase = EXCLUDED.phase, old_ca = EXCLUDED.old_ca, new_ca = EXCLUDED.new_ca
    `, rotation.id, rotation.phase, rotation.old_ca, rotation.new_ca);
    await postgresEventPublisher(tx)({ kind: "servicesCa", rotationId: rotation.id });

    return rotation;
  });
}

async function pendingMachines(tx: PostgresDatabase, rotation: Rotation) {
  return tx.all<Machine>(`
    WITH enrolled AS (
      SELECT machine_id AS id FROM installation_machine_membership WHERE services_ca AND retired_at IS NULL
      UNION SELECT id FROM machines
        WHERE NOT EXISTS (SELECT 1 FROM installation_machine_membership WHERE machine_id = machines.id)
      UNION SELECT id FROM machine_joins WHERE registered_at IS NOT NULL AND revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM installation_machine_membership WHERE machine_id = machine_joins.id)
        AND NOT EXISTS (SELECT 1 FROM relocated_postgres_peers WHERE machine_id = machine_joins.id AND revoked_at IS NOT NULL)
      UNION SELECT machine_id FROM relocated_postgres_peers WHERE revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM installation_machine_membership WHERE machine_id = relocated_postgres_peers.machine_id)
    )
    SELECT e.id, m.address FROM enrolled e LEFT JOIN machines m
      ON m.id = e.id AND m.last_seen_at >= clock_timestamp() - interval '45 seconds'
    WHERE NOT EXISTS (
      SELECT 1 FROM service_ca_confirmations c WHERE c.machine_id = e.id AND c.rotation_id = $1 AND c.phase = $2
    )
    ORDER BY e.id
  `, rotation.id, rotation.phase);
}

type RotationStatus = { phase: Phase; waiting?: Machine[]; error?: Error };

async function advanceRotation(db: PostgresDatabase, configuration: LocalConfiguration, id: string): Promise<RotationStatus> {
  return withRotationLock(db, async (tx, rotation) => {
    if (!rotation || rotation.id !== id) throw new Error("The current CA rotation has changed.");
    const { phase, new_ca } = rotation;
    const { serviceStateDirectory: stateDirectory, managedServices, host, machineAddress } = configuration;

    if (isFinished(phase)) {
      if (await readReplacementServicesCa(stateDirectory) === new_ca) await discardReplacementServicesCa(stateDirectory);

      return { phase };
    }

    if (phase === "reissue") {
      if (!machineAddress || await readReplacementServicesCa(stateDirectory) !== new_ca)
        throw new Error("The staged replacement CA is unavailable on the services host.");
      await reissueServiceCertificates(stateDirectory, managedServices, ["127.0.0.1", host, machineAddress]);

      // Reload even if the files already match. A previous invocation may have exited after writing them.
      if (managedServices.includes("postgres")) reloadManagedPostgres(stateDirectory);

      try {
        // RustFS watches its certificate directory. Wait for a fresh, authenticated request under the new CA.
        await checkReplacementChain(configuration, new_ca);
      } catch (error) {
        if (!(error instanceof Error)) throw error;

        return { phase, error };
      }

      return changePhase(tx, rotation, "reconnect");
    }

    const waiting = await pendingMachines(tx, rotation);

    if (waiting.length) return { phase, waiting };

    switch (phase) {
      case "trust":
        return changePhase(tx, rotation, "reissue");
      case "reconnect":
        return changePhase(tx, rotation, "retire");
      case "retire":
        await promoteServicesCaKey(stateDirectory);

        return changePhase(tx, rotation, "complete");
      case "abort":
        return changePhase(tx, rotation, "aborted");
    }
  });
}

export async function rotateServicesCa(
  db: PostgresDatabase, configuration: LocalConfiguration, abort: boolean, progress: (status: RotationStatus) => void,
) {
  const { machineAddress, managedServices, serviceStateDirectory: stateDirectory, machineId } = configuration;

  if (!machineAddress || !machineId || !managedServices.length || !await hasServicesCaKey(stateDirectory))
    throw new Error("Run rotate-ca on the host of the exposed managed services.");

  const rotation = await beginRotation(db, stateDirectory, abort);

  if (!rotation) {
    progress({ phase: "aborted" });

    return;
  }

  const sync = createServicesTrustSync(db, configuration, machineId);

  if (!isFinished(rotation.phase)) progress({ phase: rotation.phase });

  for (;;) {
    await sync();
    const status = await advanceRotation(db, configuration, rotation.id);

    if (isFinished(status.phase)) {
      // Leave the staged signing key available until the terminal database transaction has committed.
      await advanceRotation(db, configuration, rotation.id);
      progress(status);

      return;
    }

    progress(status);
    await Bun.sleep(1_000);
  }
}
