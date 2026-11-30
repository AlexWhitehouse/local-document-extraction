import { join } from "node:path";
import type { PostgresDatabase } from "./postgresConnection";

export const postgresServerMajorSql = "current_setting('server_version_num')::int / 10000";

export async function postgresServerMajor(db: PostgresDatabase) {
  const server = await db.get<{ major: number }>(`SELECT ${postgresServerMajorSql} AS major`);

  if (!server) throw new Error("Could not read the PostgreSQL server version.");

  return server.major;
}

export function postgresTransferToolDirectory(binaries: string, major: number) {
  for (const directory of [`postgres-${major}`, "postgres"]) {
    const bin = join(binaries, directory, "bin");

    try {
      const result = Bun.spawnSync([join(bin, "pg_dump"), "--version"], { stdout: "pipe", stderr: "ignore", timeout: 2_000 });
      const version = /^pg_dump \(PostgreSQL\) (\d+)\./.exec(result.stdout.toString());

      if (result.exitCode === 0 && Number(version?.[1]) === major) return bin;
    } catch {
      continue;
    }
  }

  return undefined;
}
