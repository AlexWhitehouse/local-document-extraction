import { withPostgresMaintenanceDatabase } from "./postgresConnection";

/** Reads the newest captured installation and Workspace mail across Workspaces. */
export function readCapturedPostgresMail(ownerUrl: URL, filter?: { recipient: string; type: string }) {
  return withPostgresMaintenanceDatabase(ownerUrl, {}, async (db) => {
    const rows = await db.all<{ occurred_at: string; recipient: string; subject: string; action_url: string | null; type: string }>(`
      SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
             recipient, subject, action_url, type
      FROM (
        (SELECT id, occurred_at, recipient, subject, action_url, message->>'type' AS type FROM installation_mail
         WHERE ($1::text IS NULL OR recipient = $1) AND ($2::text IS NULL OR message->>'type' = $2)
         ORDER BY occurred_at DESC, id DESC LIMIT 10)
        UNION ALL
        (SELECT id, occurred_at, recipient, subject, action_url, message->>'type' AS type FROM workspace_mail
         WHERE ($1::text IS NULL OR recipient = $1) AND ($2::text IS NULL OR message->>'type' = $2)
         ORDER BY occurred_at DESC, id DESC LIMIT 10)
      ) recent
      ORDER BY recent.occurred_at DESC, recent.id DESC LIMIT 10
    `, filter?.recipient ?? null, filter?.type ?? null);

    return rows.reverse();
  });
}
