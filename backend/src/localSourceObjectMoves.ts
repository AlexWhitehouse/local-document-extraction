import { assertLivePostgresWorkspace, lockLivePostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { randomBytes } from "node:crypto";

import { nowIso } from "./lib/ids";
import { type LocalSourceObjectManifest, type SourceObjectOwnerKind } from "./localSourceObjectManifest";
import { lockScheduledItem, type ScheduledItemClaim } from "./scheduledTaskItem";

export type SourceObjectMoveStatus = "running" | "completed" | "cancelled" | "stopped";

export type SourceObjectMove = {
  id: string;
  workspace_id: string;
  target_id: string;
  status: SourceObjectMoveStatus;
  total: number;
  moved: number;
  bytes_moved: number;
  failed: number;
  waiting: number;
  pass: number;
  cursor_kind: string | null;
  cursor_id: string | null;
  attempts: number;
  next_attempt_at: string;
  message: string | null;
  started_by_user_id: string;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
};

export type SourceObjectMoveFailure = {
  owner_kind: SourceObjectOwnerKind;
  owner_id: string;
  name: string | null;
  message: string;
};

/**
 * One original in flight. Its row commits with the new copy's manifest entry, before the upload, and goes
 * once the owner's reference is settled, so a restart can tell which copy the owner kept.
 */
export type SourceObjectMoveItem = {
  new_key: string;
  move_id: string;
  workspace_id: string;
  owner_kind: SourceObjectOwnerKind;
  owner_id: string;
  /** The remote original being replaced; null for a local original. */
  old_key: string | null;
  /** The local original being replaced; null for a remote original. */
  old_local_key: string | null;
  created_at: string;
};

export class SourceObjectMoveRunningError extends Error {}

class DestinationCopyUnavailable extends Error {}

type MoveProgress = Pick<SourceObjectMove, "id" | "workspace_id" | "pass" | "cursor_kind" | "cursor_id" | "attempts">;

type AdvanceMove = {
  move: MoveProgress;
  cursor: { kind: SourceObjectOwnerKind; id: string };
  outcome:
    | { kind: "moved"; bytes: number }
    | { kind: "skipped" }
    | { kind: "waiting" }
    | { kind: "failed"; failure: Omit<SourceObjectMoveFailure, "owner_kind" | "owner_id"> };
};

export type LocalSourceObjectMoves = {
  /** Starts a move, replacing the Workspace's previous report. Throws while another move is running. */
  start(input: { workspaceId: string; targetId: string; total: number; userId: string }): Promise<SourceObjectMove>;
  /** The running move, or the most recent finished one. */
  latest(workspaceId: string): Promise<SourceObjectMove | null>;
  get(moveId: string): Promise<SourceObjectMove | null>;
  failures(workspaceId: string, moveId: string, limit: number): Promise<SourceObjectMoveFailure[]>;
  hasFailed(input: { moveId: string; ownerKind: SourceObjectOwnerKind; ownerId: string }): Promise<boolean>;
  cancel(workspaceId: string): Promise<boolean>;
  listDue(input: { now: string; limit: number }): Promise<SourceObjectMove[]>;
  /** Records one original's outcome and advances the cursor past it; an original that finished after a cancel still counts. */
  advance(input: AdvanceMove, claim?: ScheduledItemClaim): Promise<boolean>;
  /** Starts another pass after a delay, for originals that were busy or unreachable. */
  repeat(input: { move: MoveProgress; nextAttemptAt: string }, claim?: ScheduledItemClaim): Promise<boolean>;
  /** Pauses after an outage; the cursor stays on the original that could not move. */
  pause(input: { move: MoveProgress; nextAttemptAt: string; message: string }, claim?: ScheduledItemClaim): Promise<boolean>;
  finish(input: { move: MoveProgress; status: "completed" | "stopped"; message?: string | null }, claim?: ScheduledItemClaim): Promise<boolean>;
  /** Commits the in-flight record and the new copy's manifest entry together. */
  beginItem(input: SourceObjectMoveItem & { destinationId: string; byteSize: number }, claim?: ScheduledItemClaim): Promise<boolean>;
  listItems(limit: number): Promise<SourceObjectMoveItem[]>;
  /** Swaps the owner reference and links the destination in one transaction. */
  promoteItem(item: SourceObjectMoveItem, replace: () => Promise<boolean>, progress: { move: MoveProgress; bytes: number }, claim?: ScheduledItemClaim): Promise<boolean>;
  /** Drops an in-flight record, optionally handing copies to cleanup in the same transaction. */
  endItem(input: {
    item: SourceObjectMoveItem;
    release?: Array<{ objectKey: string; notBefore?: string }>;
    link?: boolean;
    keep?: boolean;
  }, claim?: ScheduledItemClaim): Promise<boolean>;
};

export function createLocalSourceObjectMoves({
  database,
  manifest,
}: {
  database: PostgresDatabase;
  manifest: Pick<LocalSourceObjectManifest, "prepare" | "link" | "markDeleting">;
}): LocalSourceObjectMoves {

  async function forMove(moveId: string) {
    const scope = await database.get<{ workspace_id: string | null }>(
      "SELECT source_move_workspace($1) AS workspace_id", moveId,
    );

    return scope?.workspace_id ? database.forWorkspace(scope.workspace_id) : null;
  }

  const get = async (moveId: string) =>
    await (await forMove(moveId))?.get<SourceObjectMove>("SELECT * FROM source_object_moves WHERE id = $1", moveId) ?? null;

  const progressMatches = `id = $1 AND pass = $4
    AND cursor_kind IS NOT DISTINCT FROM $5 AND cursor_id IS NOT DISTINCT FROM $6 AND attempts = $7
    AND ($3::uuid IS NULL OR lock_scheduled_item($2, $1, $3))`;

  const progressParameters = (move: MoveProgress, claim?: ScheduledItemClaim) =>
    [move.id, claim?.taskName ?? null, claim?.token ?? null, move.pass, move.cursor_kind, move.cursor_id, move.attempts, nowIso()] as const;

  async function update(move: MoveProgress, claim: ScheduledItemClaim | undefined, assignments: string, ...parameters: Array<string | null>) {
    if (claim?.signal.aborted) return false;
    const workspace = await forMove(move.id);

    return Boolean(await workspace?.run(
      `UPDATE source_object_moves SET ${assignments}, updated_at = $8
       WHERE ${progressMatches} AND status = 'running'`, ...progressParameters(move, claim), ...parameters,
    ));
  }

  async function advance(db: PostgresDatabase, { move, cursor, outcome }: AdvanceMove, claim?: ScheduledItemClaim) {
    if (claim?.signal.aborted) return false;

    const changed = await db.run(
      `UPDATE source_object_moves SET cursor_kind = $9, cursor_id = $10, attempts = 0, updated_at = $8,
         message = CASE WHEN status = 'running' THEN NULL ELSE message END,
         moved = moved + $11, bytes_moved = bytes_moved + $12, waiting = waiting + $13, failed = failed + $14
       WHERE ${progressMatches} AND status IN ('running', 'cancelled')
         AND (cursor_kind IS NULL OR (cursor_kind, cursor_id) < ($9, $10))`,
      ...progressParameters(move, claim), cursor.kind, cursor.id,
      Number(outcome.kind === "moved"), outcome.kind === "moved" ? outcome.bytes : 0,
      Number(outcome.kind === "waiting"), Number(outcome.kind === "failed"),
    );

    if (changed && outcome.kind === "failed") {
      await db.run(
        `INSERT INTO source_object_move_failures (move_id, owner_kind, owner_id, name, message, created_at, workspace_id)
         VALUES ($1, $2, $3, $4, $5, $6, current_setting('app.workspace_id'))
         ON CONFLICT (move_id, owner_kind, owner_id) DO UPDATE SET name = excluded.name, message = excluded.message, created_at = excluded.created_at`,
        move.id, cursor.kind, cursor.id, outcome.failure.name, outcome.failure.message, nowIso(),
      );
    }

    return changed > 0;
  }

  async function lockItem(db: PostgresDatabase, item: SourceObjectMoveItem, claim?: ScheduledItemClaim) {
    if (!await lockScheduledItem(db, item.move_id, claim)) return false;

    return Boolean(await db.get(
      "SELECT new_key FROM source_object_move_items WHERE new_key = $1 AND move_id = $2 FOR UPDATE",
      item.new_key, item.move_id,
    ));
  }

  return {
    start: ({ workspaceId, targetId, total, userId }) =>
      database.forWorkspace(workspaceId)
        .transaction(async (database) => {
          await assertLivePostgresWorkspace(database, workspaceId);
          await database.get("SELECT pg_advisory_xact_lock(115758413, hashtext($1))", workspaceId);

          if (
            await database.get("SELECT 1 FROM source_object_moves WHERE workspace_id = $1 AND status = 'running'", workspaceId)
          )
            throw new SourceObjectMoveRunningError("A move is already running");

          // Only the latest report is kept: the next move replaces it.
          await database.run("DELETE FROM source_object_move_failures WHERE move_id IN (SELECT id FROM source_object_moves WHERE workspace_id = $1)", workspaceId);
          await database.run("DELETE FROM source_object_moves WHERE workspace_id = $1", workspaceId);
          const id = `mov_${randomBytes(12).toString("hex")}`;
          const at = nowIso();
          await database.run(`INSERT INTO source_object_moves (id, workspace_id, target_id, status, total, next_attempt_at, started_by_user_id, started_at, updated_at)
               VALUES ($1, $2, $3, 'running', $4, $5, $6, $7, $8)`, id, workspaceId, targetId, total, at, userId, at, at);

          return (await database.get<SourceObjectMove>("SELECT * FROM source_object_moves WHERE id = $1", id))!;
        }),
    latest: async (workspaceId) =>
      await database.forWorkspace(workspaceId).get<SourceObjectMove>("SELECT * FROM source_object_moves WHERE workspace_id = $1 ORDER BY status = 'running' DESC, started_at DESC LIMIT 1", workspaceId),
    get,
    failures: (workspaceId, moveId, limit) =>
      database.forWorkspace(workspaceId).all<SourceObjectMoveFailure>("SELECT owner_kind, owner_id, name, message FROM source_object_move_failures WHERE move_id = $1 ORDER BY created_at DESC, owner_id LIMIT $2", moveId, limit),
    hasFailed: async ({ moveId, ownerKind, ownerId }) =>
      Boolean(
        await (await forMove(moveId))?.get("SELECT 1 FROM source_object_move_failures WHERE move_id = $1 AND owner_kind = $2 AND owner_id = $3", moveId, ownerKind, ownerId),
      ),
    cancel: async (workspaceId) =>
      await database.forWorkspace(workspaceId).run("UPDATE source_object_moves SET status = 'cancelled', finished_at = $1, updated_at = $2 WHERE workspace_id = $3 AND status = 'running'", nowIso(), nowIso(), workspaceId) > 0,
    listDue: async ({ now, limit }) =>
      await database.all<SourceObjectMove>("SELECT * FROM list_due_source_moves($1, $2)", now, limit),
    advance: async (input, claim) => {
      const workspace = await forMove(input.move.id);

      return await workspace?.transaction(async (db) => {
        if (!await lockLivePostgresWorkspace(db, input.move.workspace_id)) return false;

        return advance(db, input, claim);
      }) ?? false;
    },
    repeat: ({ move, nextAttemptAt }, claim) => update(
      move, claim, "pass = pass + 1, waiting = 0, cursor_kind = NULL, cursor_id = NULL, next_attempt_at = $9", nextAttemptAt,
    ),
    pause: ({ move, nextAttemptAt, message }, claim) => update(
      move, claim, "attempts = attempts + 1, next_attempt_at = $9, message = $10", nextAttemptAt, message,
    ),
    finish: ({ move, status, message = null }, claim) => update(
      move, claim, "status = $9, finished_at = $8, message = COALESCE($10, message)", status, message,
    ),
    beginItem: ({ destinationId, byteSize, ...item }, claim) =>
      database.forWorkspace(item.workspace_id).transaction(async (database) => {
        if (!await lockLivePostgresWorkspace(database, item.workspace_id)) return false;

        if (!await lockScheduledItem(database, item.move_id, claim)) return false;
        await database.run(`INSERT INTO source_object_move_items (new_key, move_id, workspace_id, owner_kind, owner_id, old_key, old_local_key, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, item.new_key, item.move_id, item.workspace_id, item.owner_kind, item.owner_id, item.old_key, item.old_local_key, item.created_at);
        await manifest.prepare({
          objectKey: item.new_key,
          destinationId,
          workspaceId: item.workspace_id,
          ownerKind: item.owner_kind,
          ownerId: item.owner_id,
          byteSize,
        });

        return true;
      }),
    listItems: async (limit) =>
      await database.all<SourceObjectMoveItem>("SELECT * FROM list_source_move_items($1)", limit),
    promoteItem: async (item, replace, { move, bytes }, claim) => {
      try {
        return await database.forWorkspace(item.workspace_id).transaction(async (database) => {
          if (!await lockLivePostgresWorkspace(database, item.workspace_id)) return false;

          if (!await lockItem(database, item, claim)) return false;

          const preparing = await database.get(
            "SELECT object_key FROM source_object_manifest WHERE object_key = $1 AND phase = 'preparing'",
            item.new_key,
          );

          if (!preparing || !await replace()) return false;

          // Owner deletion can change the manifest while the compare-and-swap waits for the owner.
          if (!await manifest.link({ objectKey: item.new_key, workspaceId: item.workspace_id }))
            throw new DestinationCopyUnavailable();

          if (!await advance(database, {
            move, cursor: { kind: item.owner_kind, id: item.owner_id }, outcome: { kind: "moved", bytes },
          }, claim)) throw new DestinationCopyUnavailable();

          return true;
        });
      } catch (error) {
        if (error instanceof DestinationCopyUnavailable) return false;
        throw error;
      }
    },
    endItem: ({ item, release = [], link, keep }, claim) =>
      database.forWorkspace(item.workspace_id).transaction(async (database) => {
        if (!await lockItem(database, item, claim)) return false;

        if (link) await manifest.link({ objectKey: item.new_key, workspaceId: item.workspace_id });

        for (const entry of release) await manifest.markDeleting({ ...entry, workspaceId: item.workspace_id });

        if (!keep) await database.run("DELETE FROM source_object_move_items WHERE new_key = $1", item.new_key);

        return true;
      }),
  };
}
