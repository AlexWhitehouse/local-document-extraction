import { assertLivePostgresWorkspace, postgresUtcTimestamp, type PostgresDatabase } from "./postgresConnection";
import { randomBytes } from "node:crypto";

import { nowIso } from "./lib/ids";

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
  namespace(): Promise<string>;
  /**
   * Records the configured S3 destination (or none), refusing a change while objects or unfinished
   * cleanup still depend on the recorded one. Workspaces can move their originals off it first.
   */
  assertDestination(destination: string | null, options?: { fixed: boolean }): Promise<void>;
  recordedDestination(): Promise<string | null>;
  prepare(input: {
    objectKey: string;
    destinationId: string;
    workspaceId: string;
    ownerKind: SourceObjectOwnerKind;
    ownerId: string;
    byteSize?: number;
  }): Promise<void>;
  /** The destination recorded when the object's upload was prepared, or null once its entry is gone. */
  destinationOf(objectKey: string, workspaceId?: string): Promise<string | null>;
  entry(objectKey: string): Promise<SourceObjectManifestEntry | null>;
  /** Linked originals of one Workspace, by destination. */
  usageByDestination(workspaceId: string): Promise<Map<string, SourceObjectDestinationUsage>>;
  /** Unfinished entries that still depend on each destination. */
  countsByDestination(workspaceId?: string): Promise<Map<string, number>>;
  /** Records that a committed owner references the object; only a preparing object can be linked. */
  link(input: { objectKey: string; workspaceId?: string }): Promise<boolean>;
  /** `notBefore` keeps the object for reads that opened it before it was replaced. */
  markDeleting(input: { objectKey: string; workspaceId?: string; notBefore?: string; ifPreparing?: boolean }): Promise<void>;
  markJobDeleting(input: { workspaceId: string; jobId: string }): Promise<void>;
  markOwnerDeleting(input: { workspaceId: string; ownerKind: SourceObjectOwnerKind; ownerId: string }): Promise<void>;
  hasWorkspaceObjects(workspaceId: string): Promise<boolean>;
  markWorkspaceDeleting(input: { workspaceId: string }): Promise<void>;
  /** Destinations with due deletions, earliest due first. */
  dueDestinations(input: { now: string }): Promise<string[]>;
  /** One destination's due deletions, so a backlog in one bucket never crowds out another. */
  listDueDeletions(input: { now: string; destinationId: string; limit: number }): Promise<SourceObjectManifestEntry[]>;
  /** Stale uploads, except copies an unfinished move owns: the move settles those itself. */
  listStalePreparing(input: { limit: number }): Promise<SourceObjectManifestEntry[]>;
  deferDeletion(input: { objectKey: string; nextAttemptAt: string; failed: boolean }): Promise<void>;
  remove(input: { objectKey: string }): Promise<void>;
  /** Unfinished entries: objects this installation still owns or has not finished deleting. */
  counts(): Promise<Record<SourceObjectPhase, number>>;
};

/** Can share the Workspace transaction that reserves an owner for a new upload. */
export async function prepareSourceObject(
  db: PostgresDatabase,
  { objectKey, destinationId, ownerKind, ownerId, byteSize }: Omit<Parameters<LocalSourceObjectManifest["prepare"]>[0], "workspaceId">,
) {
  const at = postgresUtcTimestamp("statement_timestamp()");
  await db.run(`INSERT INTO source_object_manifest (object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, updated_at, attempts, next_attempt_at, byte_size)
     VALUES ($1, $2, current_setting('app.workspace_id'), $3, $4, 'preparing', ${at}, ${at}, 0, NULL, $5)`, objectKey, destinationId, ownerKind, ownerId, byteSize ?? null);
}

/** The conditional update locks the preparation against cleanup until the owner commits. */
export async function linkPreparedSourceObject(db: PostgresDatabase, objectKey: string) {
  return await db.run(`UPDATE source_object_manifest
    SET phase = 'linked', updated_at = ${postgresUtcTimestamp("statement_timestamp()")}
    WHERE object_key = $1 AND phase = 'preparing'`, objectKey) > 0;
}

const recordedDestination = async (database: PostgresDatabase) =>
  (await database.get<{ destination: string | null }>("SELECT destination FROM source_storage_installation WHERE singleton = 1"))?.destination ?? null;

/** The managed bucket keeps its objects and namespace when its listener changes. */
export async function rebindManagedSourceEndpoint(database: PostgresDatabase, previous: string, next: string) {
  if (previous === next) return;
  await database.transaction(async (tx) => {
    await tx.get("SELECT pg_advisory_xact_lock(115758413, 1)");
    const current = await recordedDestination(tx);

    if (!current || current === next) return;

    if (current !== previous) throw new Error("The configured RustFS bucket does not match the installed source destination.");
    await tx.run("UPDATE source_storage_installation SET destination = $1 WHERE singleton = 1", next);
  });
}

export function createLocalSourceObjectManifest(database: PostgresDatabase): LocalSourceObjectManifest {
  const pendingInstallationEntries = async (database: PostgresDatabase) =>
    (await database.get<{ count: number }>("SELECT count FROM count_source_objects_by_destination() WHERE destination_id = $1", INSTALLATION_DESTINATION_ID))?.count ?? 0;

  async function forObject(objectKey: string, workspaceId?: string) {
    if (workspaceId !== undefined) return database.forWorkspace(workspaceId);

    const scope = await database.get<{ workspace_id: string | null }>(
      "SELECT source_object_workspace($1) AS workspace_id", objectKey,
    );

    return scope?.workspace_id ? database.forWorkspace(scope.workspace_id) : null;
  }

  const setPhaseAt = async (workspace: PostgresDatabase, nextAttemptAt: string, where: string, ...parameters: string[]) => {
    await workspace.run(`UPDATE source_object_manifest SET phase = 'deleting', next_attempt_at = $1, updated_at = $2 WHERE phase != 'deleting' AND ${where}`, nextAttemptAt, nowIso(), ...parameters);
  };

  return {
    namespace: () =>
      database
        .transaction(async (database) => {
          await database.get("SELECT pg_advisory_xact_lock(115758413, 1)");
          const row = await database.get<{ namespace: string }>("SELECT namespace FROM source_storage_installation WHERE singleton = 1");

          if (row) return row.namespace;
          const namespace = randomBytes(12).toString("hex");
          await database.run("INSERT INTO source_storage_installation (singleton, namespace, created_at) VALUES (1, $1, $2)", namespace, nowIso());

          return namespace;
        }),
    recordedDestination: async () => await recordedDestination(database),
    assertDestination: (destination, { fixed } = { fixed: false }) =>
      database
        .transaction(async (database) => {
          await database.get("SELECT pg_advisory_xact_lock(115758413, 1)");
          const recorded = await recordedDestination(database);

          if (recorded === destination || (!destination && !recorded)) return;

          if (recorded && fixed) {
            throw new SourceObjectDestinationError(
              "The installation bucket location changed. Restore the previous endpoint, bucket, prefix and addressing style. Credentials may change.",
            );
          }

          const pending = await pendingInstallationEntries(database);

          if (recorded && pending > 0) {
            throw new SourceObjectDestinationError(
              `S3 storage settings changed, but ${pending} retained original(s) or unfinished deletion(s) still depend on the previous destination. ` +
                "Restore the previous endpoint, bucket, prefix and addressing style (credentials may change). " +
                "To stop keeping new originals there, run document-extraction config set SOURCE_ORIGINAL_RETENTION_ENABLED=false. " +
                "To leave that destination, first give each Workspace stored there its own bucket and move its originals " +
                "(Workspaces → Original document storage), or delete the Documents stored there, then let background cleanup finish.",
            );
          }

          if (!destination) return;
          await database.run(`INSERT INTO source_storage_installation (singleton, namespace, created_at, destination) VALUES (1, $1, $2, $3)
         ON CONFLICT(singleton) DO UPDATE SET destination = excluded.destination`, randomBytes(12).toString("hex"), nowIso(), destination);
        }),
    prepare: (input) => database.forWorkspace(input.workspaceId).transaction(async (tx) => {
      await assertLivePostgresWorkspace(tx, input.workspaceId);
      await prepareSourceObject(tx, input);
    }),
    destinationOf: async (objectKey, workspaceId) =>
      (await (await forObject(objectKey, workspaceId))?.get<{ destination_id: string }>("SELECT destination_id FROM source_object_manifest WHERE object_key = $1", objectKey))?.destination_id ?? null,
    entry: async (objectKey) =>
      (await (await forObject(objectKey))?.get<SourceObjectManifestEntry>(`${ENTRY_SELECT} WHERE object_key = $1`, objectKey)) ?? null,
    usageByDestination: async (workspaceId) =>
      new Map(
        (await database.forWorkspace(workspaceId).all<{ destination_id: string; originals: number; bytes: number; unknown_size: number }>(`SELECT destination_id, COUNT(*)::integer AS originals, COALESCE(SUM(byte_size), 0)::double precision AS bytes, COUNT(*) FILTER (WHERE byte_size IS NULL)::integer AS unknown_size
             FROM source_object_manifest WHERE workspace_id = $1 AND phase = 'linked' GROUP BY destination_id`, workspaceId))
          .map((row) => [
            row.destination_id,
            { originals: row.originals, bytes: row.bytes, unknownSize: row.unknown_size },
          ]),
      ),
    countsByDestination: async (workspaceId) =>
      new Map(
        (await (workspaceId === undefined
          ? database.all<{ destination_id: string; count: number }>("SELECT * FROM count_source_objects_by_destination()")
          : database.forWorkspace(workspaceId).all<{ destination_id: string; count: number }>(
            "SELECT destination_id, COUNT(*)::integer AS count FROM source_object_manifest GROUP BY destination_id",
          )))
          .map((row) => [row.destination_id, row.count]),
      ),
    link: async ({ objectKey, workspaceId }) => {
      const workspace = await forObject(objectKey, workspaceId);

      return workspace ? linkPreparedSourceObject(workspace, objectKey) : false;
    },
    markDeleting: async ({ objectKey, workspaceId, notBefore, ifPreparing }) => {
      const workspace = await forObject(objectKey, workspaceId);

      if (workspace) await setPhaseAt(workspace, notBefore ?? nowIso(), ifPreparing ? "object_key = $3 AND phase = 'preparing'" : "object_key = $3", objectKey);
    },
    markJobDeleting: async ({ workspaceId, jobId }) => {
      await setPhaseAt(database.forWorkspace(workspaceId), nowIso(), "owner_kind = 'job' AND owner_id = $3", jobId);
    },
    markOwnerDeleting: async ({ workspaceId, ownerKind, ownerId }) => {
      await setPhaseAt(database.forWorkspace(workspaceId), nowIso(), "owner_kind = $3 AND owner_id = $4", ownerKind, ownerId);
    },
    hasWorkspaceObjects: async (workspaceId) =>
      Boolean(await database.forWorkspace(workspaceId).get("SELECT 1 FROM source_object_manifest LIMIT 1")),
    markWorkspaceDeleting: async ({ workspaceId }) => {
      await setPhaseAt(database.forWorkspace(workspaceId), nowIso(), "workspace_id = $3", workspaceId);
    },
    dueDestinations: async ({ now }) =>
      (await database.all<{ destination_id: string }>("SELECT list_due_source_destinations($1) AS destination_id", now))
        .map((row) => row.destination_id),
    listDueDeletions: ({ now, destinationId, limit }) =>
      database.all<SourceObjectManifestEntry>("SELECT * FROM list_due_source_deletions($1, $2, $3)", destinationId, now, limit),
    listStalePreparing: ({ limit }) =>
      database.all<SourceObjectManifestEntry>("SELECT * FROM list_stale_source_preparations(NULL, $1)", limit),
    deferDeletion: async ({ objectKey, nextAttemptAt, failed }) => {
      await (await forObject(objectKey))?.run(`UPDATE source_object_manifest SET next_attempt_at = $1, attempts = attempts + $2, updated_at = $3
         WHERE object_key = $4 AND phase = 'deleting'`, nextAttemptAt, failed ? 1 : 0, nowIso(), objectKey);
    },
    remove: async ({ objectKey }) => {
      await (await forObject(objectKey))?.run("DELETE FROM source_object_manifest WHERE object_key = $1 AND phase = 'deleting'", objectKey);
    },
    counts: async () => {
      const counts: Record<SourceObjectPhase, number> = { preparing: 0, linked: 0, deleting: 0 };

      for (const row of await database.all<{ phase: SourceObjectPhase; count: number }>("SELECT * FROM count_source_objects_by_phase()")) {
        counts[row.phase] = row.count;
      }

      return counts;
    },
  };
}

const ENTRY_SELECT =
  "SELECT object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, attempts FROM source_object_manifest";
