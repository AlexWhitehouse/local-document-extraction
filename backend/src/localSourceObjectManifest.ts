import type { SQLQueryBindings, Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";

import { nowIso } from "./lib/ids";

export const SOURCE_OBJECT_MOVE_ITEMS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS source_object_move_items (
    new_key TEXT PRIMARY KEY,
    move_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    old_key TEXT,
    old_local_key TEXT,
    created_at TEXT NOT NULL
  );
`;

export type SourceObjectPhase = "preparing" | "linked" | "deleting";

/** Independent owners prevent child deletion from releasing a packet original. */
export type SourceObjectOwnerKind = "job" | "packet" | "evaluation_document";

/** Objects in the installation's configured bucket; Workspace-owned buckets have their own destination IDs. */
export const INSTALLATION_DESTINATION_ID = "installation";

export type SourceObjectManifestEntry = {
  object_key: string;
  destination_id: string;
  workspace_id: string;
  owner_kind: SourceObjectOwnerKind;
  owner_id: string;
  phase: SourceObjectPhase;
  created_at: string;
  attempts: number;
};

/** Originals one Workspace holds in one destination; sizes are unknown for objects recorded before sizes were. */
export type SourceObjectDestinationUsage = { originals: number; bytes: number; unknownSize: number };

/**
 * Installation-level record of every remote retained object, from before its upload until its
 * deletion is confirmed. It lives in the control database so cleanup survives removal of a
 * Workspace's product database. It holds only opaque IDs, phases and retry state.
 */
class SourceObjectDestinationError extends Error {}

export type LocalSourceObjectManifest = {
  /** A stable random namespace that scopes this installation's objects within the bucket prefix. */
  namespace(): string;
  /**
   * Records the configured S3 destination (or none), refusing a change while objects or unfinished
   * cleanup still depend on the recorded one. Workspaces can move their originals off it first.
   */
  assertDestination(destination: string | null, options?: { fixed: boolean }): void;
  recordedDestination(): string | null;
  prepare(input: {
    objectKey: string;
    destinationId: string;
    workspaceId: string;
    ownerKind: SourceObjectOwnerKind;
    ownerId: string;
    byteSize?: number;
  }): void;
  /** The destination recorded when the object's upload was prepared, or null once its entry is gone. */
  destinationOf(objectKey: string): string | null;
  entry(objectKey: string): SourceObjectManifestEntry | null;
  /** Linked originals of one Workspace, by destination. */
  usageByDestination(workspaceId: string): Map<string, SourceObjectDestinationUsage>;
  /** Unfinished entries that still depend on each destination. */
  countsByDestination(): Map<string, number>;
  /** Records that a committed owner references the object; only a preparing object can be linked. */
  link(input: { objectKey: string }): boolean;
  /** `notBefore` keeps the object for reads that opened it before it was replaced. */
  markDeleting(input: { objectKey: string; notBefore?: string }): void;
  markJobDeleting(input: { workspaceId: string; jobId: string }): void;
  markOwnerDeleting(input: { workspaceId: string; ownerKind: SourceObjectOwnerKind; ownerId: string }): void;
  markWorkspaceDeleting(input: { workspaceId: string }): void;
  /** Destinations with due deletions, earliest due first. */
  dueDestinations(input: { now: string }): string[];
  /** One destination's due deletions, so a backlog in one bucket never crowds out another. */
  listDueDeletions(input: { now: string; destinationId: string; limit: number }): SourceObjectManifestEntry[];
  /** Stale uploads, except copies an unfinished move owns: the move settles those itself. */
  listStalePreparing(input: { before: string; limit: number }): SourceObjectManifestEntry[];
  deferDeletion(input: { objectKey: string; nextAttemptAt: string; failed: boolean }): void;
  remove(input: { objectKey: string }): void;
  /** Unfinished entries: objects this installation still owns or has not finished deleting. */
  counts(): Record<SourceObjectPhase, number>;
};

export function createLocalSourceObjectManifest(database: Database): LocalSourceObjectManifest {
  database
    .transaction(() => {
      database.exec(MANIFEST_SCHEMA);

      // Rows written before library ownership are all job-owned; keys, phases and attempts are unchanged.
      const manifestColumns = new Set(
        database
          .query<{ name: string }, SQLQueryBindings[]>("PRAGMA table_info(source_object_manifest)")
          .all()
          .map((column) => column.name),
      );

      if (manifestColumns.has("job_id"))
        database.exec("ALTER TABLE source_object_manifest RENAME COLUMN job_id TO owner_id");

      if (!manifestColumns.has("owner_kind")) {
        database.exec(
          "ALTER TABLE source_object_manifest ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'job' CHECK (owner_kind IN ('job', 'packet', 'evaluation_document'))",
        );
      }

      const schema = database
        .query<{ sql: string }, SQLQueryBindings[]>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'source_object_manifest'",
        )
        .get()!;

      if (!schema.sql.includes("'packet'")) {
        // SQLite cannot widen a CHECK constraint in place. Rebuild atomically,
        // preserving every ownership/cleanup field and all existing indexes.
        const indexes = database
          .query<{ sql: string }, SQLQueryBindings[]>(
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'source_object_manifest' AND sql IS NOT NULL",
          )
          .all();

        database.exec(manifestTableSql("source_object_manifest_with_packets"));
        database.exec(`INSERT INTO source_object_manifest_with_packets
        (object_key, workspace_id, owner_kind, owner_id, phase, created_at, updated_at, attempts, next_attempt_at)
        SELECT object_key, workspace_id, owner_kind, owner_id, phase, created_at, updated_at, attempts, next_attempt_at FROM source_object_manifest`);
        database.exec("DROP TABLE source_object_manifest");
        database.exec("ALTER TABLE source_object_manifest_with_packets RENAME TO source_object_manifest");

        for (const index of indexes) database.exec(index.sql);
      }

      // Objects recorded before Workspace-owned buckets all live in the installation's bucket.
      const columnsAfterRebuild = database
        .query<{ name: string }, SQLQueryBindings[]>("PRAGMA table_info(source_object_manifest)")
        .all();

      if (!columnsAfterRebuild.some((column) => column.name === "destination_id")) {
        database.exec(
          `ALTER TABLE source_object_manifest ADD COLUMN destination_id TEXT NOT NULL DEFAULT '${INSTALLATION_DESTINATION_ID}'`,
        );
      }

      if (!columnsAfterRebuild.some((column) => column.name === "byte_size"))
        database.exec("ALTER TABLE source_object_manifest ADD COLUMN byte_size INTEGER");

      database.exec(MANIFEST_INDEXES);
      database.exec(SOURCE_OBJECT_MOVE_ITEMS_SCHEMA);
    })
    .immediate();

  const installationColumns = new Set(
    database
      .query<{ name: string }, SQLQueryBindings[]>("PRAGMA table_info(source_storage_installation)")
      .all()
      .map((column) => column.name),
  );

  if (!installationColumns.has("destination"))
    database.exec("ALTER TABLE source_storage_installation ADD COLUMN destination TEXT");

  const pendingInstallationEntries = () =>
    database
      .query<{ count: number }, SQLQueryBindings[]>(
        "SELECT COUNT(*) AS count FROM source_object_manifest WHERE destination_id = ?",
      )
      .get(INSTALLATION_DESTINATION_ID)!.count;

  const recordedDestination = () =>
    database
      .query<{ destination: string | null }, SQLQueryBindings[]>(
        "SELECT destination FROM source_storage_installation WHERE singleton = 1",
      )
      .get()?.destination ?? null;

  const setPhase = (where: string, ...parameters: string[]) => setPhaseAt(nowIso(), where, ...parameters);

  const setPhaseAt = (nextAttemptAt: string, where: string, ...parameters: string[]) =>
    database
      .query(
        `UPDATE source_object_manifest SET phase = 'deleting', next_attempt_at = ?, updated_at = ? WHERE phase != 'deleting' AND ${where}`,
      )
      .run(nextAttemptAt, nowIso(), ...parameters);

  return {
    namespace: () =>
      database
        .transaction(() => {
          const row = database
            .query<{ namespace: string }, SQLQueryBindings[]>(
              "SELECT namespace FROM source_storage_installation WHERE singleton = 1",
            )
            .get();

          if (row) return row.namespace;
          const namespace = randomBytes(12).toString("hex");
          database
            .query("INSERT INTO source_storage_installation (singleton, namespace, created_at) VALUES (1, ?, ?)")
            .run(namespace, nowIso());

          return namespace;
        })
        .immediate(),
    recordedDestination,
    assertDestination: (destination, { fixed } = { fixed: false }) =>
      database
        .transaction(() => {
          const recorded = recordedDestination();

          if (recorded === destination || (!destination && !recorded)) return;

          if (recorded && fixed) {
            throw new SourceObjectDestinationError(
              "The installation bucket location changed. Restore the previous endpoint, bucket, prefix and addressing style. Credentials may change.",
            );
          }

          const pending = pendingInstallationEntries();

          if (recorded && pending > 0) {
            throw new SourceObjectDestinationError(
              `S3 storage settings changed, but ${pending} retained original(s) or unfinished deletion(s) still depend on the previous destination. ` +
                "Restore the previous endpoint, bucket, prefix and addressing style (credentials may change). " +
                "To stop keeping new originals there, set SOURCE_ORIGINAL_RETENTION_ENABLED=false instead. " +
                "To leave that destination, first give each Workspace stored there its own bucket and move its originals " +
                "(Workspaces → Original document storage), or delete the Documents stored there, then let background cleanup finish.",
            );
          }

          if (!destination) return;
          database
            .query(
              `INSERT INTO source_storage_installation (singleton, namespace, created_at, destination) VALUES (1, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET destination = excluded.destination`,
            )
            .run(randomBytes(12).toString("hex"), nowIso(), destination);
        })
        .immediate(),
    prepare: ({ objectKey, destinationId, workspaceId, ownerKind, ownerId, byteSize }) => {
      const at = nowIso();
      database
        .query(
          `INSERT INTO source_object_manifest (object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, updated_at, attempts, next_attempt_at, byte_size)
         VALUES (?, ?, ?, ?, ?, 'preparing', ?, ?, 0, NULL, ?)`,
        )
        .run(objectKey, destinationId, workspaceId, ownerKind, ownerId, at, at, byteSize ?? null);
    },
    destinationOf: (objectKey) =>
      database
        .query<{ destination_id: string }, SQLQueryBindings[]>(
          "SELECT destination_id FROM source_object_manifest WHERE object_key = ?",
        )
        .get(objectKey)?.destination_id ?? null,
    entry: (objectKey) =>
      database
        .query<SourceObjectManifestEntry, SQLQueryBindings[]>(`${ENTRY_SELECT} WHERE object_key = ?`)
        .get(objectKey),
    usageByDestination: (workspaceId) =>
      new Map(
        database
          .query<
            { destination_id: string; originals: number; bytes: number; unknown_size: number },
            SQLQueryBindings[]
          >(
            `SELECT destination_id, COUNT(*) AS originals, COALESCE(SUM(byte_size), 0) AS bytes, SUM(byte_size IS NULL) AS unknown_size
             FROM source_object_manifest WHERE workspace_id = ? AND phase = 'linked' GROUP BY destination_id`,
          )
          .all(workspaceId)
          .map((row) => [
            row.destination_id,
            { originals: row.originals, bytes: row.bytes, unknownSize: row.unknown_size },
          ]),
      ),
    countsByDestination: () =>
      new Map(
        database
          .query<{ destination_id: string; count: number }, SQLQueryBindings[]>(
            "SELECT destination_id, COUNT(*) AS count FROM source_object_manifest GROUP BY destination_id",
          )
          .all()
          .map((row) => [row.destination_id, row.count]),
      ),
    link: ({ objectKey }) =>
      database
        .query(
          "UPDATE source_object_manifest SET phase = 'linked', updated_at = ? WHERE object_key = ? AND phase = 'preparing'",
        )
        .run(nowIso(), objectKey).changes > 0,
    markDeleting: ({ objectKey, notBefore }) => {
      setPhaseAt(notBefore ?? nowIso(), "object_key = ?", objectKey);
    },
    markJobDeleting: ({ workspaceId, jobId }) => {
      setPhase("workspace_id = ? AND owner_kind = 'job' AND owner_id = ?", workspaceId, jobId);
    },
    markOwnerDeleting: ({ workspaceId, ownerKind, ownerId }) => {
      setPhase("workspace_id = ? AND owner_kind = ? AND owner_id = ?", workspaceId, ownerKind, ownerId);
    },
    markWorkspaceDeleting: ({ workspaceId }) => {
      setPhase("workspace_id = ?", workspaceId);
    },
    dueDestinations: ({ now }) =>
      database
        .query<{ destination_id: string }, SQLQueryBindings[]>(
          `SELECT destination_id FROM source_object_manifest WHERE phase = 'deleting' AND next_attempt_at <= ?
           GROUP BY destination_id ORDER BY MIN(next_attempt_at), destination_id`,
        )
        .all(now)
        .map((row) => row.destination_id),
    listDueDeletions: ({ now, destinationId, limit }) =>
      database
        .query<SourceObjectManifestEntry, SQLQueryBindings[]>(
          `SELECT object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, attempts FROM source_object_manifest
       WHERE phase = 'deleting' AND destination_id = ? AND next_attempt_at <= ? ORDER BY next_attempt_at, object_key LIMIT ?`,
        )
        .all(destinationId, now, limit),
    listStalePreparing: ({ before, limit }) =>
      database
        .query<SourceObjectManifestEntry, SQLQueryBindings[]>(
          `${ENTRY_SELECT} WHERE phase = 'preparing' AND created_at <= ?
           AND NOT EXISTS (SELECT 1 FROM source_object_move_items WHERE new_key = object_key)
           ORDER BY created_at, object_key LIMIT ?`,
        )
        .all(before, limit),
    deferDeletion: ({ objectKey, nextAttemptAt, failed }) => {
      database
        .query(
          `UPDATE source_object_manifest SET next_attempt_at = ?, attempts = attempts + ?, updated_at = ?
         WHERE object_key = ? AND phase = 'deleting'`,
        )
        .run(nextAttemptAt, failed ? 1 : 0, nowIso(), objectKey);
    },
    remove: ({ objectKey }) => {
      database.query("DELETE FROM source_object_manifest WHERE object_key = ? AND phase = 'deleting'").run(objectKey);
    },
    counts: () => {
      const counts: Record<SourceObjectPhase, number> = { preparing: 0, linked: 0, deleting: 0 };

      for (const row of database
        .query<{ phase: SourceObjectPhase; count: number }, SQLQueryBindings[]>(
          "SELECT phase, COUNT(*) AS count FROM source_object_manifest GROUP BY phase",
        )
        .all()) {
        counts[row.phase] = row.count;
      }

      return counts;
    },
  };
}

const ENTRY_SELECT =
  "SELECT object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, attempts FROM source_object_manifest";

const MANIFEST_SCHEMA = `
  CREATE TABLE IF NOT EXISTS source_storage_installation (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    namespace TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  ${manifestTableSql("source_object_manifest")}
`;

function manifestTableSql(name: string) {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    object_key TEXT PRIMARY KEY,
    destination_id TEXT NOT NULL DEFAULT '${INSTALLATION_DESTINATION_ID}',
    workspace_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL DEFAULT 'job' CHECK (owner_kind IN ('job', 'packet', 'evaluation_document')),
    owner_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('preparing', 'linked', 'deleting')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    byte_size INTEGER
  );
`;
}

const MANIFEST_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_source_object_manifest_due
    ON source_object_manifest(next_attempt_at, object_key) WHERE phase = 'deleting';
  CREATE INDEX IF NOT EXISTS idx_source_object_manifest_preparing
    ON source_object_manifest(created_at, object_key) WHERE phase = 'preparing';
  DROP INDEX IF EXISTS idx_source_object_manifest_owner;
  CREATE INDEX IF NOT EXISTS idx_source_object_manifest_owner_kind
    ON source_object_manifest(workspace_id, owner_kind, owner_id);
  CREATE INDEX IF NOT EXISTS idx_source_object_manifest_destination
    ON source_object_manifest(destination_id);
  CREATE INDEX IF NOT EXISTS idx_source_object_manifest_destination_due
    ON source_object_manifest(destination_id, next_attempt_at, object_key) WHERE phase = 'deleting';
`;
