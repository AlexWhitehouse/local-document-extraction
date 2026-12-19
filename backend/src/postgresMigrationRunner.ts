import type { PoolClient } from "pg";

import { compareInstallationReleases, type InstallationReleaseTarget } from "./installationRelease";
import { applicationPostgresLogin, postgresDatabase, postgresIdentifier, withPostgresMaintenanceTransaction, type PostgresDatabase } from "./postgresConnection";
import { checkRollingMigration, firstRollingMigrationVersion, type RollingPostgresMigration, type WorkspaceTablePolicy } from "./postgresMigrationCompatibility";
import { createPostgresLogin } from "./postgresProvisioning";

export type PostgresMigration = {
  version: number;
  workspaceTables?: readonly WorkspaceTablePolicy[];
  up(client: PoolClient, access: {
    grantApplicationAccess(table: string, privileges: readonly ("SELECT" | "INSERT" | "UPDATE" | "DELETE")[]): Promise<void>;
    exposeWorkspaceOperation(signature: string, returns: string, sql: string): Promise<void>;
  }): Promise<void>;
};

const installationMigrationLock = 114758413;

export function lockInstallationMigration(db: PostgresDatabase) {
  return db.run("SELECT pg_advisory_xact_lock($1, 1)", installationMigrationLock);
}

export async function lockPostgresMachineRegistration(db: PostgresDatabase) {
  await db.run("SELECT pg_advisory_xact_lock_shared($1, 1)", installationMigrationLock);
}

export async function assertInstallationRestoreReady(db: PostgresDatabase, archive?: string) {
  if (!await db.get("SELECT 1 WHERE to_regclass('document_extraction_restore.pending') IS NOT NULL")) return;
  const record = await db.get<{ archive: string }>("SELECT archive FROM document_extraction_restore.pending");

  if (!archive || record?.archive !== archive) {
    throw new Error("Installation restore is incomplete. Rerun the installer with the same --restore archive and directories.");
  }
}

export async function runPostgresMigrations(
  ownerUrl: URL,
  installationSecret: string,
  migrations: readonly (PostgresMigration | RollingPostgresMigration)[],
  target?: InstallationReleaseTarget,
  afterMigrate?: (db: PostgresDatabase, fresh: boolean) => Promise<void>,
  restoreArchive?: string,
) {
  // Allow five minutes for each DDL statement, but only five seconds for each lock.
  const session = { queryTimeoutMillis: 301_000, lockTimeoutMillis: 5_000, synchronousCommit: true };

  await withPostgresMaintenanceTransaction(ownerUrl, session, async (client) => {
    const db = postgresDatabase(client);

    await lockInstallationMigration(db);
    await assertInstallationRestoreReady(db, restoreArchive);
    await client.query(`
      CREATE TABLE IF NOT EXISTS installation_schema_migrations (
        version integer PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const scopedUrl = applicationPostgresLogin(ownerUrl, installationSecret);
    const role = postgresIdentifier(scopedUrl.username);
    const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [scopedUrl.username]);

    if (!existing.rowCount) {
      await createPostgresLogin(client, scopedUrl);
    }

    const identities = await client.query<{ schema: string; owner: string; database: string }>(
      "SELECT current_schema() AS schema, current_user AS owner, current_database() AS database",
    );

    const identity = identities.rows[0];

    if (!identity) throw new Error("PostgreSQL connection has no database identity.");

    const schema = postgresIdentifier(identity.schema);
    const owner = postgresIdentifier(identity.owner);
    const database = postgresIdentifier(identity.database);
    await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}; GRANT USAGE ON SCHEMA ${schema} TO ${role}`);

    const grantApplicationAccess: Parameters<PostgresMigration["up"]>[1]["grantApplicationAccess"] = async (table, privileges) => {
      await client.query(`GRANT ${privileges.join(", ")} ON ${schema}.${postgresIdentifier(table)} TO ${role}`);
    };

    async function protectWorkspaceTable(table: string, workspaceColumn = "workspace_id") {
      const name = `${schema}.${postgresIdentifier(table)}`;
      await client.query(`
        ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE ${name} FORCE ROW LEVEL SECURITY;
        CREATE POLICY workspace_scope ON ${name} TO ${role}
          USING (${postgresIdentifier(workspaceColumn)} = current_setting('app.workspace_id', true))
          WITH CHECK (${postgresIdentifier(workspaceColumn)} = current_setting('app.workspace_id', true));
        CREATE POLICY installation_maintenance ON ${name} TO ${owner} USING (true) WITH CHECK (true)
      `);
      await grantApplicationAccess(table, ["SELECT", "INSERT", "UPDATE", "DELETE"]);
    }

    // Migrations supply fixed SQL. Keep owner privileges inside explicitly granted operations.
    async function exposeWorkspaceOperation(signature: string, returns: string, sql: string, replace = false) {
      const name = `${schema}.${signature}`;
      await client.query(`
        CREATE ${replace ? "OR REPLACE " : ""}FUNCTION ${name} RETURNS ${returns}
          LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, ${schema}, pg_temp
          AS $operation$${sql}$operation$;
        REVOKE ALL ON FUNCTION ${name} FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION ${name} TO ${role}
      `);
    }

    async function retireReplacedIndex(oldIndex: string, newIndex: string) {
      const oldName = `${schema}.${postgresIdentifier(oldIndex)}`;
      const newName = `${schema}.${postgresIdentifier(newIndex)}`;

      const replacement = await client.query(
        `SELECT 1 FROM pg_index original JOIN pg_index replacement USING (indrelid)
         WHERE original.indexrelid = $1::regclass AND replacement.indexrelid = $2::regclass
           AND NOT original.indisunique AND NOT original.indisexclusion AND NOT original.indisreplident
           AND replacement.indisvalid`,
        [oldName, newName],
      );

      if (!replacement.rowCount) throw new Error(`Cannot replace auxiliary index ${oldIndex} with ${newIndex}.`);
      await client.query(`DROP INDEX ${oldName}`);
    }

    const applied = await client.query<{ version: number }>("SELECT version FROM installation_schema_migrations");
    const versions = new Set(applied.rows.map(({ version }) => version));

    const knownVersions = new Set(migrations.map(({ version }) => version));
    const newerSchema = "The installation schema is newer than this release. Update this machine.";

    if (target && applied.rows.some(({ version }) => !knownVersions.has(version))) throw new Error(newerSchema);

    const hasRuntime = versions.has(9);
    const supportsRolling = versions.has(firstRollingMigrationVersion);

    const current = target && hasRuntime
      ? (await client.query<{ schema_release: string; oldest_supported_release: string | null }>(
          `SELECT schema_release, ${supportsRolling ? "oldest_supported_release" : "NULL::text AS oldest_supported_release"}
           FROM installation_runtime WHERE singleton`,
        )).rows[0]
      : undefined;

    let previousRelease: string | undefined;

    if (target && current) {
      if (target.release === current.schema_release) {
        previousRelease = current.oldest_supported_release ?? undefined;
      } else {
        const order = compareInstallationReleases(target.release, current.schema_release);

        if (order !== null && order <= 0) throw new Error(newerSchema);

        if (order === null && compareInstallationReleases(current.schema_release, current.schema_release) === 0) {
          throw new Error("Run migrate from this installation's release or a newer stable release.");
        }

        if (supportsRolling && order === 1 && target.previousRelease === current.schema_release) previousRelease = current.schema_release;
      }
    }

    const pending = migrations.filter(({ version }) => !versions.has(version));

    const exclusiveRuntime = pending.some((migration) =>
      "kind" in migration && migration.kind === "expand" && migration.requiresExclusiveRuntime,
    );

    if (exclusiveRuntime && target && hasRuntime) {
      const incompatible = await client.query(
        "SELECT 1 FROM machines WHERE release <> $1 LIMIT 1", [target.release],
      );

      if (incompatible.rowCount) {
        throw new Error("Stop and remove machines from older releases before migrating installation provider credentials.");
      }

      previousRelease = undefined;
    }

    for (const migration of pending) {
      if (!("kind" in migration)) {
        if (migration.version >= firstRollingMigrationVersion) {
          throw new Error(`Migration ${migration.version} must declare an expand or contract policy.`);
        }

        continue;
      }

      checkRollingMigration(migration, { release: target?.release, previousRelease });
    }

    if (pending.some((migration) => "kind" in migration && migration.kind === "contract")) {
      if (!target) throw new Error("Contract migrations require an installation release.");

      if (hasRuntime) {
        const incompatible = await client.query(
          "SELECT 1 FROM machines WHERE release <> ALL($1::text[]) LIMIT 1",
          [previousRelease ? [target.release, previousRelease] : [target.release]],
        );

        if (incompatible.rowCount) {
          throw new Error("Stop and remove machines outside the target compatibility range before running contract migrations.");
        }
      }
    }

    for (const migration of pending) {
      if ("kind" in migration) {
        for (const statement of migration.statements) await client.query(statement);

        if (migration.kind === "expand" && migration.replaceIndex) {
          await retireReplacedIndex(migration.replaceIndex.oldIndex, migration.replaceIndex.newIndex);
        }

        if (migration.kind === "expand" && migration.addOperation) {
          const { signature, returns, sql } = migration.addOperation;
          await exposeWorkspaceOperation(signature, returns, sql);
        }

        if (migration.kind === "expand" && migration.invokerOperations) {
          for (const { signature, returns, sql } of migration.invokerOperations) {
            const name = `${schema}.${signature}`;
            await client.query(`
              CREATE FUNCTION ${name} RETURNS ${returns}
                LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, ${schema}, pg_temp
                AS $operation$${sql}$operation$;
              REVOKE ALL ON FUNCTION ${name} FROM PUBLIC;
              GRANT EXECUTE ON FUNCTION ${name} TO ${role}
            `);
          }
        }

        if (migration.kind === "expand" && migration.replaceOperation) {
          const { signature, returns, sql } = migration.replaceOperation;
          // PostgreSQL checks the existing signature and return type on replacement.
          await client.query("SELECT $1::regprocedure", [`${schema}.${signature}`]);
          await exposeWorkspaceOperation(signature, returns, sql, true);
        }
      } else {
        await migration.up(client, { grantApplicationAccess, exposeWorkspaceOperation });
      }

      for (const policy of migration.workspaceTables ?? []) await protectWorkspaceTable(policy.table, policy.workspaceColumn);
      await client.query("INSERT INTO installation_schema_migrations (version) VALUES ($1)", [migration.version]);
    }

    if (target) {
      await client.query(
        `INSERT INTO installation_runtime (singleton, schema_release, oldest_supported_release) VALUES (true, $1, $2)
         ON CONFLICT (singleton) DO UPDATE
         SET schema_release = excluded.schema_release, oldest_supported_release = excluded.oldest_supported_release
         WHERE (installation_runtime.schema_release, installation_runtime.oldest_supported_release)
           IS DISTINCT FROM (excluded.schema_release, excluded.oldest_supported_release)`,
        [target.release, previousRelease ?? null],
      );
    }

    await afterMigrate?.(postgresDatabase(client), !versions.has(1));
  });
}

export function restrictPostgresInstallationSettings(db: PostgresDatabase, ownerUrl: URL, secret: string) {
  const role = postgresIdentifier(applicationPostgresLogin(ownerUrl, secret).username);

  return db.run(`REVOKE UPDATE ON installation_settings FROM ${role}`);
}
