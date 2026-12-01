import { randomUUID } from "node:crypto";
import { HttpError } from "./lib/http";
import { lockLivePostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import type { StoredWorkspaceModelConfiguration } from "./workspaceModelConfiguration";

type ActionScope = { workspaceId: string; sessionId: string };

type Snapshot = Pick<StoredWorkspaceModelConfiguration, "gateway_url" | "credential_ciphertext" | "sequential_calls">;

const maxActionsPerSession = 16;

const hasLiveRun = `EXISTS (SELECT 1 FROM evaluation_action_runs r
  WHERE (r.workspace_id, r.action_id) = (a.workspace_id, a.id) AND r.expires_at > clock_timestamp())`;

export function createPostgresEvaluationActions(database: PostgresDatabase, idleMs = 600_000) {
  return {
    async reserve({ workspaceId, sessionId }: ActionScope, kind: "submission" | "candidate", identity: string, lifetimeMs: number) {
      const scoped = database.forWorkspace(workspaceId);
      const token = randomUUID();

      const reserved = await scoped.transaction(async (tx) => {
        if (!await lockLivePostgresWorkspace(tx, workspaceId)) {
          throw new HttpError(403, "workspace_access_denied", "Workspace access is unavailable.");
        }

        return await tx.run(`
          INSERT INTO evaluation_run_reservations AS r (session_id, kind, identity, token, expires_at)
          VALUES ($1, $2, $3, $4, clock_timestamp() + $5 * interval '1 millisecond')
          ON CONFLICT (workspace_id, session_id, kind, identity) DO UPDATE
          SET token = $4, expires_at = clock_timestamp() + $5 * interval '1 millisecond'
          WHERE r.expires_at <= clock_timestamp()
        `, sessionId, kind, identity, token, lifetimeMs);
      });

      if (!reserved) return null;
      const reservation = "session_id = $1 AND kind = $2 AND identity = $3 AND token = $4";

      return {
        async extend() {
          return await scoped.run(`
            UPDATE evaluation_run_reservations SET expires_at = clock_timestamp() + $5 * interval '1 millisecond'
            WHERE ${reservation} AND expires_at > clock_timestamp()
          `, sessionId, kind, identity, token, lifetimeMs) === 1;
        },
        async release() {
          await scoped.run(`DELETE FROM evaluation_run_reservations WHERE ${reservation}`, sessionId, kind, identity, token);
        },
      };
    },
    create({ workspaceId, sessionId }: ActionScope, evaluationId: string, snapshot: Snapshot) {
      return database.forWorkspace(workspaceId).transaction(async (tx) => {
        if (!await lockLivePostgresWorkspace(tx, workspaceId)) {
          throw new HttpError(403, "workspace_access_denied", "Workspace access is unavailable.");
        }

        await tx.run("SELECT pg_advisory_xact_lock(116758413, hashtext($1))", sessionId);
        await tx.run(`DELETE FROM evaluation_actions WHERE session_id = $1 AND id IN (
          SELECT id FROM evaluation_actions WHERE session_id = $1 ORDER BY created_at DESC, id OFFSET $2
        )`, sessionId, maxActionsPerSession - 1);
        const id = randomUUID();
        await tx.run(
          `INSERT INTO evaluation_actions (id, session_id, evaluation_id, gateway_url, credential_ciphertext, sequential_calls, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + $7 * interval '1 millisecond')`,
          id, sessionId, evaluationId, snapshot.gateway_url, snapshot.credential_ciphertext, snapshot.sequential_calls, idleMs,
        );

        return id;
      });
    },
    async open({ workspaceId, sessionId }: ActionScope, id: string, evaluationId: string, runMs: number) {
      const scoped = database.forWorkspace(workspaceId);
      const runId = randomUUID();

      const snapshot = await scoped.transaction(async (tx) => {
        if (!await lockLivePostgresWorkspace(tx, workspaceId)) return null;

        // Opening, finishing, release, and expiry all serialize on the action row.
        const action = await tx.get<Snapshot>(`
          SELECT gateway_url, credential_ciphertext, sequential_calls
          FROM evaluation_actions a WHERE id = $1 AND session_id = $2 AND evaluation_id = $3 FOR UPDATE
        `, id, sessionId, evaluationId);

        if (!action || !await tx.get(`
          SELECT 1 FROM evaluation_actions a WHERE id = $1 AND (expires_at > clock_timestamp() OR ${hasLiveRun})
        `, id)) return null;

        await tx.run(`INSERT INTO evaluation_action_runs (id, action_id, expires_at)
          VALUES ($1, $2, clock_timestamp() + $3 * interval '1 millisecond')`, runId, id, runMs);

        return action;
      });

      if (!snapshot) return null;

      return {
        snapshot,
        finish: () => scoped.transaction(async (tx) => {
          if (await tx.get("SELECT id FROM evaluation_actions WHERE id = $1 FOR UPDATE", id)) {
            await tx.run("UPDATE evaluation_actions SET expires_at = clock_timestamp() + $2 * interval '1 millisecond' WHERE id = $1", id, idleMs);
          }

          await tx.run("DELETE FROM evaluation_action_runs WHERE id = $1", runId);
        }),
      };
    },
    async release({ workspaceId, sessionId }: ActionScope, id: string) {
      await database.forWorkspace(workspaceId).run(
        `WITH released AS (DELETE FROM evaluation_actions WHERE id = $1 AND session_id = $2 RETURNING workspace_id, id)
         DELETE FROM evaluation_action_runs r USING released a WHERE (r.workspace_id, r.action_id) = (a.workspace_id, a.id)`,
        id, sessionId,
      );
    },
  };
}

export async function expirePostgresEvaluationActions(database: PostgresDatabase) {
  await database.transaction(async (tx) => {
    // Re-read active runs after taking row locks to see any opens that just committed.
    const candidates = await tx.all<{ workspace_id: string; id: string }>(
      `SELECT workspace_id, id FROM evaluation_actions a
       WHERE expires_at <= clock_timestamp() AND NOT ${hasLiveRun}
       ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED`,
    );

    if (candidates.length) {
      await tx.run(`DELETE FROM evaluation_actions a USING unnest($1::text[], $2::text[]) AS c(workspace_id, id)
        WHERE (a.workspace_id, a.id) = (c.workspace_id, c.id) AND NOT ${hasLiveRun}`,
        candidates.map(({ workspace_id }) => workspace_id), candidates.map(({ id }) => id));
    }

    await tx.run(`WITH expired AS (
      SELECT ctid FROM evaluation_action_runs WHERE expires_at <= clock_timestamp()
      LIMIT 1000 FOR UPDATE SKIP LOCKED
    ) DELETE FROM evaluation_action_runs WHERE ctid IN (SELECT ctid FROM expired)`);
    await tx.run(`WITH expired AS (
      SELECT ctid FROM evaluation_run_reservations WHERE expires_at <= clock_timestamp()
      ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
    ) DELETE FROM evaluation_run_reservations WHERE ctid IN (SELECT ctid FROM expired)`);
  });
}
