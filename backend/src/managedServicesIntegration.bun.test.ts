import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { readInstallationConfiguration, setInstallationSettings } from "./localInstallationSettings";
import { migratePostgresInstallation } from "./localPostgresMigrations";
import { createLocalPostgresTelemetry, postgresTelemetryMigration } from "./localPostgresTelemetry";
import {
  checkPostgres, createApplicationPostgresPool, createPostgresPool, readPostgresApplicationConnectionLimit, withWorkspaceCleanupTransaction,
} from "./postgresConnection";
import { readCapturedPostgresMail } from "./postgresCapturedMail";
import { GO_BRIDGE } from "./goBridgeContract";
import { runPostgresMigrations, type PostgresMigration } from "./postgresMigrationRunner";
import { erasePostgresWorkspaceRows } from "./postgresWorkspaceErasure";
import { postgresWorkspaceControlIsolationMigration } from "./postgresControlMigration";
import { postgresWorkspaceProductMigration } from "./postgresWorkspaceProductMigration";
import { checkS3BucketPolicy } from "./s3Client";
import { probeS3SourceStorage } from "./s3SourceObjectStore";
import { createPostgresSchemaFixture } from "./testing/postgresFixture";

import { requireTestServices } from "./testing/installationObjectStorage";

const { auth, postgresUrl, objectStorage } = requireTestServices();

test("the restricted PostgreSQL role can persist a Better Auth session and Workspace membership", async () => {
  const fixture = await createPostgresSchemaFixture(postgresUrl);
  const app = createApplicationPostgresPool(fixture.url, auth.secret, 2);

  try {
    await migratePostgresInstallation(fixture.url, auth.secret, {});
    await migratePostgresInstallation(fixture.url, auth.secret, {});

    const accounts = betterAuth({
      database: app,
      secret: auth.secret,
      baseURL: "http://localhost:8787",
      emailAndPassword: { enabled: true },
    });

    const { user, token } = await accounts.api.signUpEmail({
      body: { name: "Workspace Owner", email: "owner@example.test", password: "Test-password-123" },
    });

    expect(token).toBeTruthy();
    const session = await app.query<{ userId: string }>('SELECT "userId" FROM "session" WHERE token = $1', [token]);
    expect(session.rows).toEqual([{ userId: user.id }]);

    const workspaces = ["first", "second"];

    for (const workspace of workspaces) {
      await withWorkspaceCleanupTransaction(app, workspace, async (client) => {
        await client.query("INSERT INTO workspaces (id, name, created_at, created_by_user_id, api_key_hash) VALUES ($1, 'Workspace', '', $2, $1)", [workspace, user.id]);
        await client.query("INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at) VALUES ($1, $2, 'owner', '')", [workspace, user.id]);

        const seed = `
          INSERT INTO workspace_product_bootstraps VALUES ($1, '');
          INSERT INTO workspace_deletion_intents VALUES ($1, '');
          INSERT INTO workspace_invitations (id, workspace_id, email, role, status, invited_by_user_id, created_at, updated_at, expires_at)
            VALUES ($1, $1, 'invitee@example.test', 'member', 'pending', $2, '', '', '2099-01-01');
          INSERT INTO workspace_invitation_email_attempts VALUES ($1, $1, $1, $2, 'create', 'sent', '');
          INSERT INTO mcp_grants (id, user_id, client_id, client_name, workspace_id, scopes_json, query_hash, created_at, expires_at)
            VALUES ($1, $2, 'client', 'Client', $1, '[]', $1, '', '');
          INSERT INTO mcp_operations (id, grant_id, workspace_id, action, idempotency_key, input_hash, input_json, status, approval, created_at, expires_at)
            VALUES ($1, $1, $1, 'test', 'retry', 'hash', '{}', 'pending', 0, '', '');
          INSERT INTO mcp_security_activity (id, user_id, client_id, grant_id, workspace_id, action, request_id, outcome, created_at)
            VALUES ($1, $2, 'client', $1, $1, 'test', 'request', 'completed', '');
          INSERT INTO mcp_uploads (id, grant_id, workspace_id, scope, status, expires_at)
            VALUES ($1, $1, $1, 'documents:submit', 'pending', '');
          INSERT INTO source_storage_destinations (id, workspace_id, region, bucket, prefix, force_path_style, credential_ciphertext, access_key_id_hint, revision, created_at, updated_at)
            VALUES ($1, $1, 'region', 'bucket', '', 0, 'ciphertext', 'key', 1, '', '');
          INSERT INTO source_storage_revisions VALUES ($1, 1);
          INSERT INTO source_object_manifest (object_key, workspace_id, owner_id, phase, created_at, updated_at)
            VALUES ($1, $1, 'job', 'linked', '', '');
          INSERT INTO source_object_moves (id, workspace_id, target_id, status, total, next_attempt_at, started_by_user_id, started_at, updated_at)
            VALUES ($1, $1, $1, 'running', 0, '', $2, '', '');
          INSERT INTO source_object_move_items (new_key, move_id, workspace_id, owner_kind, owner_id, created_at)
            VALUES ($1, $1, $1, 'job', 'job', '');
          INSERT INTO source_object_move_failures (move_id, workspace_id, owner_kind, owner_id, message, created_at)
            VALUES ($1, $1, 'job', 'job', 'failure', '');
        `.trim().split(";");

        for (const sql of seed) {
          if (sql.trim()) await client.query(sql, sql.includes("$2") ? [workspace, user.id] : [workspace]);
        }
      });
    }

    const tables = await fixture.pool.query<{ name: string; workspace_column: string; forced: boolean }>(`
      SELECT quote_ident(c.relname) AS name, a.attname AS workspace_column, relrowsecurity AND relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND NOT a.attisdropped
        AND (a.attname = 'workspace_id' OR (c.relname = 'workspaces' AND a.attname = 'id'))
    `);

    const controls = postgresWorkspaceControlIsolationMigration.workspaceTables.map(({ table }) => table);
    let testedControlTables = 0;

    for (const { name, workspace_column, forced } of tables.rows) {
      expect(forced).toBe(true);
      expect((await app.query(`SELECT * FROM ${name}`)).rowCount).toBe(0);

      if (!controls.some((table) => table === name)) continue;
      testedControlTables++;

      await withWorkspaceCleanupTransaction(app, "first", async (client) => {
        expect((await client.query(`SELECT DISTINCT ${workspace_column} AS scope FROM ${name}`)).rows).toEqual([{ scope: "first" }]);
        expect((await client.query(`DELETE FROM ${name} WHERE ${workspace_column} = 'second'`)).rowCount).toBe(0);
      });
      await expect(withWorkspaceCleanupTransaction(app, "first", (client) =>
        client.query(`UPDATE ${name} SET ${workspace_column} = 'second'`),
      )).rejects.toMatchObject({ code: "42501" });
    }

    expect(testedControlTables).toBe(controls.length);
    const memberships = await app.query("SELECT id, role FROM list_user_workspaces($1) ORDER BY id", [user.id]);
    expect(memberships.rows).toEqual([{ id: "first", role: "owner" }, { id: "second", role: "owner" }]);
    const byKey = await app.query("SELECT id FROM find_workspace_by_api_key('second')");
    expect(byKey.rows).toEqual([{ id: "second" }]);
    await expect(app.query("SELECT * FROM installation_schema_migrations")).rejects.toMatchObject({ code: "42501" });
  } finally {
    await app.end();
    await fixture.close();
  }
});

test("managed PostgreSQL uses a Unix socket and supports private test schemas", async () => {
  await checkPostgres(postgresUrl);
  const fixture = await createPostgresSchemaFixture(postgresUrl);

  try {
    const connected = await fixture.pool.query<{ socket: boolean; superuser: string }>(
      "SELECT inet_server_addr() IS NULL AS socket, current_setting('is_superuser') AS superuser",
    );

    expect(connected.rows[0]).toEqual({ socket: true, superuser: "off" });
    await fixture.pool.query("CREATE TABLE fixture (id integer)");
    const table = await fixture.pool.query("SELECT table_schema FROM information_schema.tables WHERE table_name = 'fixture'");
    expect(table.rows).toEqual([{ table_schema: expect.stringMatching(/^test_[0-9a-f]+$/) }]);
  } finally {
    await fixture.close();
  }
});

test("near-limit result parameters reach PostgreSQL over its Unix socket within a short query deadline", async () => {
  // Saving a near-limit answer sends it twice in one statement: as JSON and as its normalized value.
  const characters = 2 * GO_BRIDGE.limits.resultBytes;
  const value = "<td>A&amp;B – é</td>".repeat(Math.ceil(characters / 20)).slice(0, characters);
  const pool = createPostgresPool(postgresUrl, { max: 1, queryTimeoutMillis: 2_000 });

  try {
    const { rows } = await pool.query<{ digest: string }>("SELECT md5($1) AS digest", [value]);

    expect(rows).toEqual([{ digest: createHash("md5").update(value).digest("hex") }]);
    expect((await pool.query<{ ready: number }>("SELECT 1 AS ready")).rows).toEqual([{ ready: 1 }]);
  } finally {
    await pool.end();
  }
});

test("the PostgreSQL pool respects the machine cap and leaves server headroom", async () => {
  const fixture = await createPostgresSchemaFixture(postgresUrl);

  try {
    const { rows: [settings] } = await fixture.pool.query<{ name: string; setting: string }>(
      "SELECT name, setting FROM pg_settings WHERE name = 'max_connections'",
    );

    const capacity = Number(settings?.setting);

    expect(await readPostgresApplicationConnectionLimit(fixture.url, 3)).toBe(3);
    expect(await readPostgresApplicationConnectionLimit(fixture.url, 264)).toBeLessThanOrEqual(capacity - 4);
  } finally {
    await fixture.close();
  }
});

test("a checked-out PostgreSQL client can be replaced after its open transaction times out", async () => {
  const pool = createPostgresPool(postgresUrl, { max: 1, idleTransactionTimeoutMillis: 100 });

  try {
    const client = await pool.connect();
    const disconnected = new Promise<void>((resolve) => client.once("end", resolve));

    try {
      await client.query("BEGIN");
      await disconnected;
      await expect(client.query("SELECT 1")).rejects.toThrow("not queryable");
    } finally {
      client.release();
    }

    expect((await pool.query<{ ready: number }>("SELECT 1 AS ready")).rows).toEqual([{ ready: 1 }]);
  } finally {
    await pool.end();
  }
});

test("RustFS passes the installation storage check and rejects a duplicate conditional PUT", async () => {
  await checkS3BucketPolicy(objectStorage);
  await probeS3SourceStorage(objectStorage, { writeOnce: true });
});

test("PostgreSQL bounds runtime statements and gives migration DDL a larger budget", async () => {
  const fixture = await createPostgresSchemaFixture(postgresUrl);
  const shortDeadline = createPostgresPool(fixture.url, { max: 1, queryTimeoutMillis: 500, idleTransactionTimeoutMillis: 2_000 });

  try {
    await expect(shortDeadline.query("SELECT pg_sleep(2)")).rejects.toMatchObject({ code: "57014" });
    await runPostgresMigrations(fixture.url, auth.secret, [{
      version: 1,
      async up(client) {
        expect((await client.query(`SELECT current_setting('statement_timeout') AS statement,
          current_setting('lock_timeout') AS lock`)).rows).toEqual([{ statement: "5min", lock: "5s" }]);
        await client.query("CREATE TABLE migration_lock_target (id integer)");
      },
    }]);
    const blocked = await fixture.pool.connect();

    try {
      await blocked.query("BEGIN; LOCK TABLE migration_lock_target IN ACCESS SHARE MODE");
      await expect(runPostgresMigrations(fixture.url, auth.secret, [{
        version: 2,
        async up(client) {
          // The shared fixture database serializes migrations across test schemas.
          await client.query("SET LOCAL lock_timeout = '100ms'");
          await client.query("ALTER TABLE migration_lock_target ADD COLUMN value text");
        },
      }])).rejects.toMatchObject({ code: "55P03" });
    } finally {
      await blocked.query("ROLLBACK");
      blocked.release();
    }
  } finally {
    await shortDeadline.end();
    await fixture.close();
  }
}, 12_000);

test("scoped PostgreSQL transactions enforce reads, writes and references", async () => {
  const fixture = await createPostgresSchemaFixture(postgresUrl);
  const app = createApplicationPostgresPool(fixture.url, auth.secret, 1);

  try {
    const migrations: PostgresMigration[] = [{
      version: 1,
      workspaceTables: [{ table: "child", erase: "rows" }, { table: "parent", erase: "rows" }],
      async up(client) {
        await client.query(`
          CREATE TABLE parent (
            workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
            id text NOT NULL,
            PRIMARY KEY (workspace_id, id)
          );
          CREATE TABLE child (
            workspace_id text NOT NULL DEFAULT current_setting('app.workspace_id'),
            id text NOT NULL,
            parent_id text NOT NULL,
            PRIMARY KEY (workspace_id, id),
            FOREIGN KEY (workspace_id, parent_id) REFERENCES parent (workspace_id, id)
          )
        `);
      },
    }];

    await Promise.all([
      runPostgresMigrations(fixture.url, auth.secret, migrations),
      runPostgresMigrations(fixture.url, auth.secret, migrations),
    ]);

    await withWorkspaceCleanupTransaction(app, "first", async (client) => {
      await client.query("INSERT INTO parent (id) VALUES ('first-parent')");
      await client.query("INSERT INTO child (id, parent_id) VALUES ('first-child', 'first-parent')");
    });
    await withWorkspaceCleanupTransaction(app, "second", async (client) => {
      await client.query("INSERT INTO parent (id) VALUES ('second-parent')");
      await client.query("INSERT INTO child (id, parent_id) VALUES ('second-child', 'second-parent')");
    });

    await withWorkspaceCleanupTransaction(app, "first", async (client) => {
      expect((await client.query("SELECT id FROM parent")).rows).toEqual([{ id: "first-parent" }]);
      expect((await client.query("SELECT id FROM child")).rows).toEqual([{ id: "first-child" }]);
      expect((await client.query("DELETE FROM child WHERE id = 'second-child'")).rowCount).toBe(0);
    });
    expect((await app.query("SELECT id FROM parent")).rows).toEqual([]);
    expect((await fixture.pool.query("SELECT id FROM parent ORDER BY id")).rows).toEqual([
      { id: "first-parent" },
      { id: "second-parent" },
    ]);
    await expect(withWorkspaceCleanupTransaction(app, "first", (client) =>
      client.query("INSERT INTO parent (workspace_id, id) VALUES ('second', 'forbidden')"),
    )).rejects.toMatchObject({ code: "42501" });
    await expect(withWorkspaceCleanupTransaction(app, "first", (client) =>
      client.query("INSERT INTO child (id, parent_id) VALUES ('cross-workspace', 'second-parent')"),
    )).rejects.toMatchObject({ code: "23503" });
  } finally {
    await app.end();
    await fixture.close();
  }
});

test("installation settings, captured mail and analytics use shared PostgreSQL state", async () => {
  const fixture = await createPostgresSchemaFixture(postgresUrl);
  const app = createApplicationPostgresPool(fixture.url, auth.secret, 1);

  const environment = {
    DOCUMENT_EXTRACTION_POSTGRES_URL: fixture.url.href,
    BETTER_AUTH_SECRET: auth.secret,
    AUTH_SIGNUP_ENABLED: "false",
  };

  try {
    await migratePostgresInstallation(fixture.url, auth.secret, environment);
    await fixture.pool.query(`
      UPDATE installation_settings SET settings = settings || '{"FUTURE_SETTING":{"mode":"next"}}'::jsonb WHERE id = 1
    `);
    const anotherMachine = { ...environment, AUTH_SIGNUP_ENABLED: "stale-setting" };
    expect((await readInstallationConfiguration(anotherMachine)).auth.signupEnabled).toBe(false);
    await expect(setInstallationSettings(["AUTH_SIGNUP_ENABLED=invalid"], anotherMachine)).rejects.toThrow("AUTH_SIGNUP_ENABLED");
    expect((await readInstallationConfiguration(anotherMachine)).auth.signupEnabled).toBe(false);
    await setInstallationSettings(["AUTH_SIGNUP_ENABLED=true"], environment);
    expect((await readInstallationConfiguration(environment)).auth.signupEnabled).toBe(true);
    const preserved = await app.query<{ mode: string }>("SELECT settings #>> '{FUTURE_SETTING,mode}' AS mode FROM installation_settings");
    expect(preserved.rows).toEqual([{ mode: "next" }]);
    const telemetry = createLocalPostgresTelemetry(app);
    const occurredAt = "2026-07-09T12:34:56.000Z";
    const mail = { to: "test@example.test", from: "local@example.test", subject: "Invitation", text: "Body", occurred_at: occurredAt };
    await telemetry.captureMail({ ...mail, type: "account_email_verification", subject: "Verify" });

    await fixture.pool.query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ('owner', 'Owner', 'owner@example.test', true)`);

    for (const workspace of ["first", "second"]) {
      await fixture.pool.query(`INSERT INTO workspaces (id, name, created_at, created_by_user_id) VALUES ($1, $1, $2, 'owner')`, [workspace, occurredAt]);
      await telemetry.captureMail({ ...mail, type: "workspace_invitation", to: `${workspace}@example.test` }, workspace);
      await telemetry.appendAnalytics(workspace, [JSON.stringify({ occurred_at: occurredAt, workspace_id: workspace })]);
    }

    await withWorkspaceCleanupTransaction(app, "second", async (client) => {
      expect((await client.query("SELECT recipient FROM workspace_mail")).rows).toEqual([{ recipient: "second@example.test" }]);
      expect((await client.query("SELECT workspace_id FROM product_analytics")).rows).toEqual([{ workspace_id: "second" }]);
      expect((await client.query("DELETE FROM workspace_mail WHERE recipient = 'first@example.test'")).rowCount).toBe(0);
      expect((await client.query("DELETE FROM product_analytics WHERE workspace_id = 'first'")).rowCount).toBe(0);
    });
    await withWorkspaceCleanupTransaction(app, "first", (client) => client.query(`
      INSERT INTO product_analytics (occurred_at, event)
      SELECT now(), '{}' FROM generate_series(1, 1000)
    `));
    await erasePostgresWorkspaceRows(fixture.url, "first", postgresTelemetryMigration.workspaceTables.map(({ table }) => table));
    const captured = await readCapturedPostgresMail(fixture.url);
    expect(captured.map(({ recipient }) => recipient).sort()).toEqual(["second@example.test", "test@example.test"]);
    expect((await fixture.pool.query("SELECT workspace_id FROM product_analytics")).rows).toEqual([{ workspace_id: "second" }]);
  } finally {
    await app.end();
    await fixture.close();
  }
});

// This case exercises RLS on every table and runs the full durable erase and VACUUM pass.
test("every product table filters unqualified reads to one Workspace", async () => {
  const fixture = await createPostgresSchemaFixture(postgresUrl);
  const app = createApplicationPostgresPool(fixture.url, auth.secret, 1);

  try {
    await runPostgresMigrations(fixture.url, auth.secret, [postgresWorkspaceProductMigration]);

    for (const workspaceId of ["first", "second"]) {
      await withWorkspaceCleanupTransaction(app, workspaceId, (client) => client.query(`
        INSERT INTO templates (id, name, current_version, created_at, updated_at) VALUES ('template', 'Template', 1, '', '');
        INSERT INTO template_fields (template_id, version, field_id, name, description, data_type, position)
          VALUES ('template', 1, 'field', 'Field', '', 'string', 0);
        INSERT INTO template_tags (id, name) VALUES ('tag', 'Tag');
        INSERT INTO template_tag_assignments (template_id, tag_id) VALUES ('template', 'tag');
        INSERT INTO source_files (key, job_id, mime_type, created_at) VALUES
          ('source', 'job', 'application/pdf', ''), ('packet-source', 'packet', 'application/pdf', '');
        INSERT INTO source_file_deletion_intents (job_id, source_file_key) VALUES ('deleted-job', 'old-source');
        INSERT INTO jobs (id, template_id, template_version, status, source_file_key, source_mime_type, created_at, updated_at)
          VALUES ('job', 'template', 1, 'queued', 'source', 'application/pdf', '', '');
        INSERT INTO job_results (job_id, field_id, status, created_at, updated_at) VALUES ('job', 'field', 'ok', '', '');
        INSERT INTO job_field_values (job_id, template_id, template_version, field_id, field_name, data_type, value_state)
          VALUES ('job', 'template', 1, 'field', 'Field', 'string', 'missing');
        INSERT INTO document_packets (id, status, source_file_key, source_mime_type, source_file_page_count,
          template_id, template_version, template_tags, selected_pages, processing_policy, created_at, updated_at)
          VALUES ('packet', 'queued', 'packet-source', 'application/pdf', 1, 'template', 1, '[]', '[1]', '{}', '', '');
        INSERT INTO document_routing (job_id, template_tags, selection_mode, routing_status, parent_packet_id)
          VALUES ('job', '[]', 'explicit', 'resolved', 'packet');
        INSERT INTO document_packet_children (packet_id, job_id, position, pages, state)
          VALUES ('packet', 'job', 0, '[1]', 'materialized');
        INSERT INTO workspace_model_configuration (singleton, gateway_url, model_name, credential_ciphertext,
          sequential_calls, supports_pdf_input, supports_structured_output, revision, created_at, updated_at)
          VALUES (1, 'https://example.test', 'model', 'ciphertext', 0, 1, 1, 1, '', '');
        INSERT INTO workspace_model_revision (singleton, revision) VALUES (1, 1);
        INSERT INTO workspace_document_processing_settings (singleton) VALUES (1);
        INSERT INTO workspace_model_costs (id, purpose, started_at) VALUES ('model-cost', 'search', '');
        INSERT INTO model_call_costs (id, owner_id, packet_id, stage, started_at)
          VALUES ('call-cost', 'job', 'packet', 'extraction', '');
        INSERT INTO cost_uploads (id, day, created_at, is_multi, total_sort, page_sort, data, metrics, search_text)
          VALUES ('packet', '2026-01-01', '', 1, 0, 0, '{}', '{}', '');
        INSERT INTO cost_documents (id, upload_id, day, created_at, eligible, sample_key, data)
          VALUES ('job', 'packet', '2026-01-01', '', 1, 'sample', '{}');
        INSERT INTO cost_buckets (bucket, data) VALUES ('bucket', '{}');
        INSERT INTO evaluation_documents (id, name, source_mime_type, source_byte_size, source_file_key,
          reference_json, reference_fields_json, revision, created_at, updated_at,
          created_by_user_id, created_by_name, updated_by_user_id, updated_by_name)
          VALUES ('evaluation', 'Evaluation', 'application/pdf', 1, 'evaluation-source', '{}', '[]', 1, '', '', 'user', '', 'user', '');
        INSERT INTO evaluation_document_save_receipts (operation_id, digest, document_id, outcome, created_at)
          VALUES ('save', 'digest', 'evaluation', 'saved', '');
        INSERT INTO evaluation_document_deletion_intents (document_id, created_at) VALUES ('old-evaluation', '');
        INSERT INTO mcp_operation_receipts (id, input_hash, result_json, created_at) VALUES ('operation', 'hash', '{}', '');
        UPDATE jobs SET status = 'processing';
      `));
    }

    const tables = await fixture.pool.query<{ name: string; forced: boolean }>(`
      SELECT quote_ident(relname) AS name, relrowsecurity AND relforcerowsecurity AS forced
      FROM pg_class
      WHERE relkind = 'r' AND relnamespace = current_schema()::regnamespace
        AND relname <> 'installation_schema_migrations'
      ORDER BY relname
    `);

    expect(tables.rowCount).toBe(26);

    const keys = await fixture.pool.query<{ kind: string; origin: string; target: string | null }>(`
      SELECT pg_constraint.contype AS kind, origin.attname AS origin, target.attname AS target
      FROM pg_constraint
      JOIN pg_attribute origin ON origin.attrelid = conrelid AND origin.attnum = conkey[1]
      LEFT JOIN pg_attribute target ON target.attrelid = confrelid AND target.attnum = confkey[1]
      WHERE connamespace = current_schema()::regnamespace AND contype IN ('p', 'f')
        AND conrelid <> 'installation_schema_migrations'::regclass
    `);

    expect(keys.rows.filter(({ kind }) => kind === "p")).toHaveLength(26);

    for (const { kind, origin, target } of keys.rows) {
      expect(origin).toBe("workspace_id");

      if (kind === "f") expect(target).toBe("workspace_id");
    }

    await withWorkspaceCleanupTransaction(app, "first", async (client) => {
      for (const { name, forced } of tables.rows) {
        expect(forced).toBe(true);
        expect((await client.query(`SELECT DISTINCT workspace_id FROM ${name}`)).rows).toEqual([{ workspace_id: "first" }]);
      }

      expect((await client.query("SELECT status, count FROM job_status_totals ORDER BY status")).rows).toEqual([
        { status: "processing", count: 1 },
        { status: "queued", count: 0 },
      ]);
    });

    for (const { name } of tables.rows) {
      await expect(withWorkspaceCleanupTransaction(app, "first", (client) =>
        client.query(`UPDATE ${name} SET workspace_id = 'second'`),
      )).rejects.toMatchObject({ code: "42501" });
    }

    await withWorkspaceCleanupTransaction(app, "first", (client) =>
      client.query("INSERT INTO templates (id, name, current_version, created_at, updated_at) VALUES ('first-only', '', 1, '', '')"),
    );
    await expect(withWorkspaceCleanupTransaction(app, "second", (client) =>
      client.query(`INSERT INTO template_fields (template_id, version, field_id, name, description, data_type, position)
        VALUES ('first-only', 1, 'field', '', '', 'string', 0)`),
    )).rejects.toMatchObject({ code: "23503" });
    await erasePostgresWorkspaceRows(fixture.url, "first", postgresWorkspaceProductMigration.workspaceTables.map(({ table }) => table));

    for (const { name } of tables.rows) {
      expect((await fixture.pool.query(`SELECT DISTINCT workspace_id FROM ${name}`)).rows).toEqual([{ workspace_id: "second" }]);
    }
  } finally {
    await app.end();
    await fixture.close();
  }
}, 12_000);
