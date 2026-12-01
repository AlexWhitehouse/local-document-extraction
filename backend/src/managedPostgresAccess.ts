import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { PostgresDatabase } from "./postgresConnection";
import { acknowledgeMachinePeers, activeMachinePeers, lockMachineJoins } from "./postgresMachineJoins";
import { hasFilesystemErrorCode } from "./localStatePaths";

let administrator: string | undefined;

export function postgresAdminUser() {
  if (administrator) return administrator;
  // Bun's userInfo can report "unknown" without an inherited USER variable.
  const user = execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();

  if (!/^[\w.-]{1,63}$/.test(user)) throw new Error("The operating-system username is unsupported by managed PostgreSQL.");
  administrator = user;

  return user;
}

function managedPostgresHba(addresses: string[]) {
  const lines = [...new Set(addresses)].sort().map((address) => {
    const family = isIP(address);

    if (!family) throw new Error("A managed PostgreSQL peer must be an IP address.");

    return `hostssl document_extraction all ${address}/${family === 4 ? 32 : 128} scram-sha-256`;
  });

  return [`local all "${postgresAdminUser()}" peer`, "local all all scram-sha-256", ...lines, ""].join("\n");
}

export async function replaceManagedPostgresHba(state: string, addresses: string[], signal?: AbortSignal) {
  const path = join(state, "services/postgres/data/pg_hba.conf");
  const contents = managedPostgresHba(addresses);

  const current = await readFile(path, "utf8").catch((error) => {
    if (hasFilesystemErrorCode(error, "ENOENT")) return "";
    throw error;
  });

  if (current === contents) return false;
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;

  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
    signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }

  return true;
}

export async function reconcileManagedPostgresAccess(
  db: PostgresDatabase, state: string, reload: () => void, stagedPeers: string[] = [], signal?: AbortSignal,
) {
  await db.transaction(async (tx) => {
    // Keep the access rules guarded while replacing the file and reloading PostgreSQL.
    await tx.run("SET LOCAL idle_in_transaction_session_timeout = '30s'");
    await lockMachineJoins(tx);

    if (!(await tx.get("SELECT 1 WHERE to_regclass('machine_joins') IS NOT NULL"))) return;

    const peers = await activeMachinePeers(tx);

    const relocated = await tx.all<{ peer: string }>(`
      SELECT host(peer) AS peer FROM relocated_postgres_peers WHERE revoked_at IS NULL
    `);

    signal?.throwIfAborted();
    const changed = await replaceManagedPostgresHba(state, [...peers, ...relocated].map(({ peer }) => peer).concat(stagedPeers), signal);

    const pending = await tx.get(`SELECT id FROM machine_joins WHERE admitted_at IS NOT NULL AND (
      revoked_at IS NOT NULL OR (registered_at IS NULL AND expires_at <= clock_timestamp())
    ) UNION ALL SELECT machine_id FROM relocated_postgres_peers WHERE admitted AND revoked_at IS NOT NULL LIMIT 1`);

    if (changed || pending || peers.some(({ admitted }) => !admitted)) {
      const before = await tx.get<{ loaded: string }>("SELECT pg_conf_load_time()::text AS loaded");
      signal?.throwIfAborted();
      reload();

      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        const after = await tx.get<{ loaded: string }>("SELECT pg_conf_load_time()::text AS loaded");

        if (after?.loaded !== before?.loaded) break;

        if (attempt === 49) throw new Error("PostgreSQL did not reload machine access rules.");
        await Bun.sleep(100);
      }
    }

    signal?.throwIfAborted();
    await acknowledgeMachinePeers(tx, peers.map(({ id }) => id));
    await tx.run(`UPDATE machine_joins SET admitted_at = NULL WHERE admitted_at IS NOT NULL AND (
      revoked_at IS NOT NULL OR (registered_at IS NULL AND expires_at <= clock_timestamp())
    )`);
    await tx.run("UPDATE relocated_postgres_peers SET admitted = false WHERE admitted AND revoked_at IS NOT NULL");
  });
}
