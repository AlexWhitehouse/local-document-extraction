import { expect, test } from "bun:test";
import { compareInstallationReleases } from "./installationRelease";
import { checkRollingMigration, type RollingPostgresMigration } from "./postgresMigrationCompatibility";
import { postgresRollingMigrations } from "./postgresRollingMigrations";

test("stable release tags sort by numeric version while the schema pins full release identities", () => {
  expect(compareInstallationReleases("v2.10.0 (abcdef)", "v2.9.9 (987654)")).toBe(1);
  expect(compareInstallationReleases("v3.0.0", "v2.15.2")).toBe(1);
  expect(compareInstallationReleases("v1.0.0 (abcdef)", "v1.0.0 (987654)")).toBe(0);
  expect(compareInstallationReleases("development", "v1.0.0")).toBeNull();
});

test("all registered rolling migrations follow the declared expand or contract policy", () => {
  for (const migration of postgresRollingMigrations({})) checkRollingMigration(migration);
});

test("expand migrations can add tables, indexes, optional columns or defaults and backfill data", () => {
  expect(() => checkRollingMigration({
    version: 26, kind: "expand", statements: [
      "CREATE TABLE extra (id text PRIMARY KEY)",
      "CREATE INDEX extra_lookup ON extra (id)",
      "ALTER TABLE jobs ADD COLUMN pending boolean NOT NULL DEFAULT false",
      "UPDATE jobs SET pending = true WHERE status = 'queued'",
    ],
  })).not.toThrow();
});

test.each([
  "DROP TABLE jobs",
  "ALTER TABLE jobs DROP COLUMN status",
  "ALTER TABLE jobs RENAME COLUMN status TO state",
  "ALTER TABLE jobs ALTER COLUMN status TYPE integer",
  "ALTER TABLE jobs ALTER COLUMN status SET NOT NULL",
  "ALTER TABLE jobs ADD COLUMN new_value text NOT NULL",
  "ALTER TABLE jobs ADD COLUMN new_value text NOT NULL DEFAULT NULL",
  "ALTER TABLE jobs ADD COLUMN new_value text, DROP COLUMN status",
  "CREATE UNIQUE INDEX unique_status ON jobs (status)",
  "DROP INDEX idx_jobs_created_id",
  "UPDATE jobs SET status = 'queued'; DROP TABLE jobs",
  "TRUNCATE jobs",
  "DO $$ BEGIN EXECUTE 'DROP TABLE jobs'; END $$",
])("expand migrations reject %s", (statement) => {
  expect(() => checkRollingMigration({ version: 26, kind: "expand", statements: [statement] }))
    .toThrow("outside the expand policy");
});

test("an expansion can replace an auxiliary index only after declaring its replacement", () => {
  const migration = {
    version: 26, kind: "expand",
    statements: ["CREATE INDEX next_index ON jobs (id)"],
    replaceIndex: { oldIndex: "old_index", newIndex: "next_index" },
  } satisfies RollingPostgresMigration;

  expect(() => checkRollingMigration(migration)).not.toThrow();
  expect(() => checkRollingMigration({ ...migration, statements: [] })).toThrow("outside the expand policy");
  expect(() => checkRollingMigration({
    ...migration, replaceIndex: { oldIndex: "one; DROP TABLE jobs", newIndex: "next_index" },
  })).toThrow("outside the expand policy");
});

test("a contract must follow the recorded retirement and keep its supported predecessor working", () => {
  const migration: RollingPostgresMigration = {
    version: 26, kind: "contract", retirement: "jobs.old_state", contractIn: "v4.2.0",
    statements: ["ALTER TABLE jobs DROP COLUMN old_state"],
  };

  const retirements = new Map([["jobs.old_state", "v4.1.0"]]);

  expect(() => checkRollingMigration(migration)).toThrow("retired in an earlier release");
  expect(() => checkRollingMigration({ ...migration, contractIn: "v4.1.0" }, { retirements }))
    .toThrow("retired in an earlier release");
  expect(() => checkRollingMigration(migration, { retirements, release: "v4.1.0 (a)" }))
    .toThrow("cannot contract");
  expect(() => checkRollingMigration(migration, {
    retirements, release: "v4.2.0 (b)", previousRelease: "v4.0.0 (a)",
  })).toThrow("cannot contract");
  expect(() => checkRollingMigration(migration, {
    retirements, release: "v4.2.0 (b)", previousRelease: "v4.1.0 (a)",
  })).not.toThrow();
});

test("the hourly cost index contract keeps v3.1.0 as the oldest supported predecessor", () => {
  const contract = postgresRollingMigrations({}).find(({ version }) => version === 51);

  if (contract?.kind !== "contract") throw new Error("Migration 51 must be a contract.");

  expect(() => checkRollingMigration(contract, { release: "v3.2.0 (b)", previousRelease: "v3.1.0 (a)" })).not.toThrow();
  expect(() => checkRollingMigration(contract, { release: "v3.2.0 (b)" })).not.toThrow();
  expect(() => checkRollingMigration(contract, { release: "v3.2.0 (b)", previousRelease: "v3.0.0 (a)" })).toThrow("cannot contract");
  expect(() => checkRollingMigration(contract, { release: "v3.1.0 (a)" })).toThrow("cannot contract");
});
