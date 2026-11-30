import type { PostgresDatabase } from "./postgresConnection";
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
  destinationOf(objectKey: string): Promise<string | null>;
  entry(objectKey: string): Promise<SourceObjectManifestEntry | null>;
  /** Linked originals of one Workspace, by destination. */
  usageByDestination(workspaceId: string): Promise<Map<string, SourceObjectDestinationUsage>>;
  /** Unfinished entries that still depend on each destination. */
  countsByDestination(): Promise<Map<string, number>>;
  /** Records that a committed owner references the object; only a preparing object can be linked. */
  link(input: { objectKey: string }): Promise<boolean>;
  /** `notBefore` keeps the object for reads that opened it before it was replaced. */
  markDeleting(input: { objectKey: string; notBefore?: string }): Promise<void>;
  markJobDeleting(input: { workspaceId: string; jobId: string }): Promise<void>;
  markOwnerDeleting(input: { workspaceId: string; ownerKind: SourceObjectOwnerKind; ownerId: string }): Promise<void>;
  markWorkspaceDeleting(input: { workspaceId: string }): Promise<void>;
  /** Destinations with due deletions, earliest due first. */
  dueDestinations(input: { now: string }): Promise<string[]>;
  /** One destination's due deletions, so a backlog in one bucket never crowds out another. */
  listDueDeletions(input: { now: string; destinationId: string; limit: number }): Promise<SourceObjectManifestEntry[]>;
  /** Stale uploads, except copies an unfinished move owns: the move settles those itself. */
  listStalePreparing(input: { before: string; limit: number }): Promise<SourceObjectManifestEntry[]>;
  deferDeletion(input: { objectKey: string; nextAttemptAt: string; failed: boolean }): Promise<void>;
  remove(input: { objectKey: string }): Promise<void>;
  /** Unfinished entries: objects this installation still owns or has not finished deleting. */
  counts(): Promise<Record<SourceObjectPhase, number>>;
};

export function createLocalSourceObjectManifest(database: PostgresDatabase): LocalSourceObjectManifest {
  const pendingInstallationEntries = async (database: PostgresDatabase) =>
    (await database.get<{ count: number }>("SELECT COUNT(*)::integer AS count FROM source_object_manifest WHERE destination_id = $1", INSTALLATION_DESTINATION_ID))!.count;

  const recordedDestination = async (database: PostgresDatabase) =>
    (await database.get<{ destination: string | null }>("SELECT destination FROM source_storage_installation WHERE singleton = 1"))?.destination ?? null;

  const setPhase = async (where: string, ...parameters: string[]) => await setPhaseAt(nowIso(), where, ...parameters);

  const setPhaseAt = async (nextAttemptAt: string, where: string, ...parameters: string[]) => {
    await database.run(`UPDATE source_object_manifest SET phase = 'deleting', next_attempt_at = $1, updated_at = $2 WHERE phase != 'deleting' AND ${where}`, nextAttemptAt, nowIso(), ...parameters);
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
                "To stop keeping new originals there, set SOURCE_ORIGINAL_RETENTION_ENABLED=false instead. " +
                "To leave that destination, first give each Workspace stored there its own bucket and move its originals " +
                "(Workspaces → Original document storage), or delete the Documents stored there, then let background cleanup finish.",
            );
          }

          if (!destination) return;
          await database.run(`INSERT INTO source_storage_installation (singleton, namespace, created_at, destination) VALUES (1, $1, $2, $3)
         ON CONFLICT(singleton) DO UPDATE SET destination = excluded.destination`, randomBytes(12).toString("hex"), nowIso(), destination);
        }),
    prepare: async ({ objectKey, destinationId, workspaceId, ownerKind, ownerId, byteSize }) => {
      const at = nowIso();
      await database.run(`INSERT INTO source_object_manifest (object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, updated_at, attempts, next_attempt_at, byte_size)
         VALUES ($1, $2, $3, $4, $5, 'preparing', $6, $7, 0, NULL, $8)`, objectKey, destinationId, workspaceId, ownerKind, ownerId, at, at, byteSize ?? null);
    },
    destinationOf: async (objectKey) =>
      (await database.get<{ destination_id: string }>("SELECT destination_id FROM source_object_manifest WHERE object_key = $1", objectKey))?.destination_id ?? null,
    entry: async (objectKey) =>
      await database.get<SourceObjectManifestEntry>(`${ENTRY_SELECT} WHERE object_key = $1`, objectKey),
    usageByDestination: async (workspaceId) =>
      new Map(
        (await database.all<{ destination_id: string; originals: number; bytes: number; unknown_size: number }>(`SELECT destination_id, COUNT(*)::integer AS originals, COALESCE(SUM(byte_size), 0)::double precision AS bytes, COUNT(*) FILTER (WHERE byte_size IS NULL)::integer AS unknown_size
             FROM source_object_manifest WHERE workspace_id = $1 AND phase = 'linked' GROUP BY destination_id`, workspaceId))
          .map((row) => [
            row.destination_id,
            { originals: row.originals, bytes: row.bytes, unknownSize: row.unknown_size },
          ]),
      ),
    countsByDestination: async () =>
      new Map(
        (await database.all<{ destination_id: string; count: number }>("SELECT destination_id, COUNT(*)::integer AS count FROM source_object_manifest GROUP BY destination_id"))
          .map((row) => [row.destination_id, row.count]),
      ),
    link: async ({ objectKey }) =>
      await database.run("UPDATE source_object_manifest SET phase = 'linked', updated_at = $1 WHERE object_key = $2 AND phase = 'preparing'", nowIso(), objectKey) > 0,
    markDeleting: async ({ objectKey, notBefore }) => {
      return await setPhaseAt(notBefore ?? nowIso(), "object_key = $3", objectKey);
    },
    markJobDeleting: async ({ workspaceId, jobId }) => {
      return await setPhase("workspace_id = $3 AND owner_kind = 'job' AND owner_id = $4", workspaceId, jobId);
    },
    markOwnerDeleting: async ({ workspaceId, ownerKind, ownerId }) => {
      return await setPhase("workspace_id = $3 AND owner_kind = $4 AND owner_id = $5", workspaceId, ownerKind, ownerId);
    },
    markWorkspaceDeleting: async ({ workspaceId }) => {
      return await setPhase("workspace_id = $3", workspaceId);
    },
    dueDestinations: async ({ now }) =>
      (await database.all<{ destination_id: string }>(`SELECT destination_id FROM source_object_manifest WHERE phase = 'deleting' AND next_attempt_at <= $1
           GROUP BY destination_id ORDER BY MIN(next_attempt_at), destination_id`, now))
        .map((row) => row.destination_id),
    listDueDeletions: async ({ now, destinationId, limit }) =>
      await database.all<SourceObjectManifestEntry>(`SELECT object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, attempts FROM source_object_manifest
       WHERE phase = 'deleting' AND destination_id = $1 AND next_attempt_at <= $2 ORDER BY next_attempt_at, object_key LIMIT $3`, destinationId, now, limit),
    listStalePreparing: async ({ before, limit }) =>
      await database.all<SourceObjectManifestEntry>(`${ENTRY_SELECT} WHERE phase = 'preparing' AND created_at <= $1
           AND NOT EXISTS (SELECT 1 FROM source_object_move_items WHERE new_key = object_key)
           ORDER BY created_at, object_key LIMIT $2`, before, limit),
    deferDeletion: async ({ objectKey, nextAttemptAt, failed }) => {
      await database.run(`UPDATE source_object_manifest SET next_attempt_at = $1, attempts = attempts + $2, updated_at = $3
         WHERE object_key = $4 AND phase = 'deleting'`, nextAttemptAt, failed ? 1 : 0, nowIso(), objectKey);
    },
    remove: async ({ objectKey }) => {
      await database.run("DELETE FROM source_object_manifest WHERE object_key = $1 AND phase = 'deleting'", objectKey);
    },
    counts: async () => {
      const counts: Record<SourceObjectPhase, number> = { preparing: 0, linked: 0, deleting: 0 };

      for (const row of await database.all<{ phase: SourceObjectPhase; count: number }>("SELECT phase, COUNT(*)::integer AS count FROM source_object_manifest GROUP BY phase")) {
        counts[row.phase] = row.count;
      }

      return counts;
    },
  };
}

const ENTRY_SELECT =
  "SELECT object_key, destination_id, workspace_id, owner_kind, owner_id, phase, created_at, attempts FROM source_object_manifest";
