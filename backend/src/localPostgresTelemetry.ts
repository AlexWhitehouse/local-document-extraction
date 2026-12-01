import type { Pool } from "pg";
import type { CapturedLocalMail } from "./localMailSink";
import { bindPostgresWorkspace, lockLivePostgresWorkspace, postgresDatabase, type PostgresMigration } from "./postgresConnection";

export const postgresWorkspaceTelemetryTables = ["workspace_mail", "product_analytics"] as const;

export const postgresTelemetryMigration: PostgresMigration = {
  version: 2,
  async up(client, { grantApplicationAccess, protectWorkspaceTable }) {
    await client.query(`
      CREATE TABLE installation_mail (
        id uuid PRIMARY KEY,
        occurred_at timestamptz NOT NULL,
        recipient text NOT NULL,
        subject text NOT NULL,
        action_url text,
        message jsonb NOT NULL
      );
      CREATE INDEX installation_mail_recent ON installation_mail (occurred_at DESC, id DESC);
      CREATE TABLE workspace_mail (
        workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
        id uuid NOT NULL,
        occurred_at timestamptz NOT NULL,
        recipient text NOT NULL,
        subject text NOT NULL,
        action_url text,
        message jsonb NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE INDEX workspace_mail_recent ON workspace_mail (occurred_at DESC, id DESC);
      CREATE TABLE product_analytics (
        workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
        id uuid NOT NULL DEFAULT gen_random_uuid(),
        occurred_at timestamptz NOT NULL,
        event jsonb NOT NULL,
        PRIMARY KEY (workspace_id, id)
      )
    `);
    await grantApplicationAccess("installation_mail", ["INSERT"]);

    for (const table of postgresWorkspaceTelemetryTables) await protectWorkspaceTable(table);
  },
};

export function createLocalPostgresTelemetry(pool: Pool) {
  return {
    async captureMail(mail: CapturedLocalMail, workspaceId?: string) {
      const values = [crypto.randomUUID(), mail.occurred_at, mail.to, mail.subject, mail.action_url, JSON.stringify(mail)];

      if (workspaceId) {
        await bindPostgresWorkspace(pool, workspaceId).transaction(async (client) => {
          if (!await lockLivePostgresWorkspace(postgresDatabase(client), workspaceId)) return;
          await client.query(
            "INSERT INTO workspace_mail (id, occurred_at, recipient, subject, action_url, message) VALUES ($1, $2, $3, $4, $5, $6)",
            values,
          );
        });
      } else {
        await pool.query(
          "INSERT INTO installation_mail (id, occurred_at, recipient, subject, action_url, message) VALUES ($1, $2, $3, $4, $5, $6)",
          values,
        );
      }
    },
    async appendAnalytics(workspaceId: string, lines: string[]) {
      await bindPostgresWorkspace(pool, workspaceId).transaction(async (client) => {
        if (!await lockLivePostgresWorkspace(postgresDatabase(client), workspaceId)) return;
        await client.query(`
          INSERT INTO product_analytics (occurred_at, event)
          SELECT (event->>'occurred_at')::timestamptz, event
          FROM unnest($1::jsonb[]) AS event
        `, [lines]);
      }, { synchronousCommit: false });
    },
  };
}
