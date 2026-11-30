import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { PostgresDatabase } from "./postgresConnection";
import { acknowledgeMachinePeers, activeMachinePeers } from "./postgresMachineJoins";
import { hasFilesystemErrorCode } from "./localStatePaths";

function managedPostgresHba(addresses: string[]) {
  const administrator = userInfo().username;

  if (!/^[a-zA-Z0-9_.-]+$/.test(administrator)) throw new Error("Unsupported local PostgreSQL administrator name.");

  const lines = [...new Set(addresses)].sort().map((address) => {
    const family = isIP(address);

    if (!family) throw new Error("A managed PostgreSQL peer must be an IP address.");

    return `hostssl document_extraction all ${address}/${family === 4 ? 32 : 128} scram-sha-256`;
  });

  return [`local all "${administrator}" peer`, "local all all scram-sha-256", ...lines, ""].join("\n");
}

export async function replaceManagedPostgresHba(state: string, addresses: string[]) {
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
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }

  return true;
}

export async function reconcileManagedPostgresAccess(db: PostgresDatabase, state: string, reload: () => void) {
  await db.transaction(async (tx) => {
    await tx.get("SELECT pg_advisory_xact_lock(114758413, 12)");
    const peers = await activeMachinePeers(tx);
    const changed = await replaceManagedPostgresHba(state, peers.map(({ peer }) => peer));

    const pending = await tx.get(`SELECT id FROM machine_joins WHERE admitted_at IS NOT NULL AND (
      revoked_at IS NOT NULL OR (registered_at IS NULL AND expires_at <= clock_timestamp())
    ) LIMIT 1`);

    if (changed || pending || peers.some(({ admitted }) => !admitted)) {
      const before = await tx.get<{ loaded: string }>("SELECT pg_conf_load_time()::text AS loaded");
      reload();

      for (let attempt = 0; ; attempt++) {
        const after = await tx.get<{ loaded: string }>("SELECT pg_conf_load_time()::text AS loaded");

        if (after?.loaded !== before?.loaded) break;

        if (attempt === 49) throw new Error("PostgreSQL did not reload machine access rules.");
        await Bun.sleep(100);
      }
    }

    await acknowledgeMachinePeers(tx, peers.map(({ id }) => id));
    await tx.run(`UPDATE machine_joins SET admitted_at = NULL WHERE admitted_at IS NOT NULL AND (
      revoked_at IS NOT NULL OR (registered_at IS NULL AND expires_at <= clock_timestamp())
    )`);
  });
}
