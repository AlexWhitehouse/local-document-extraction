import type { PostgresMigration } from "./postgresMigrationRunner";

export const postgresControlMigration: PostgresMigration = {
  version: 4,
  async up(client, { grantApplicationAccess }) {
    await client.query(authSchema);
    await client.query(controlSchema);

    for (const table of [...authTables, ...controlTables]) {
      await grantApplicationAccess(table, ["SELECT", "INSERT", "UPDATE", "DELETE"]);
    }
  },
};

const authTables = [
  "user",
  "session",
  "account",
  "verification",
  "jwks",
  "oauthClient",
  "oauthResource",
  "oauthClientResource",
  "oauthRefreshToken",
  "oauthAccessToken",
  "oauthConsent",
  "oauthClientAssertion",
];

const controlTables = [
  "workspaces",
  "workspace_memberships",
  "workspace_product_bootstraps",
  "workspace_invitations",
  "workspace_invitation_email_attempts",
  "workspace_deletion_intents",
  "mcp_grants",
  "mcp_security_activity",
  "mcp_uploads",
  "mcp_operations",
  "source_object_move_items",
  "source_object_moves",
  "source_object_move_failures",
  "source_storage_destinations",
  "source_storage_revisions",
  "source_storage_installation",
  "source_object_manifest",
];

// Better Auth 1.7 PostgreSQL schema for the core, admin, JWT and MCP OAuth plugins.
// Keep applied versions fixed when updating the adapter or enabling another plugin.
const authSchema = `
  CREATE TABLE "user" (
    "id" text not null primary key,
    "name" text not null,
    "email" text not null unique,
    "emailVerified" boolean not null,
    "image" text,
    "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
    "updatedAt" timestamptz default CURRENT_TIMESTAMP not null,
    "role" text,
    "banned" boolean,
    "banReason" text,
    "banExpires" timestamptz
  );

  CREATE TABLE "session" (
    "id" text not null primary key,
    "expiresAt" timestamptz not null,
    "token" text not null unique,
    "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
    "updatedAt" timestamptz not null,
    "ipAddress" text,
    "userAgent" text,
    "userId" text not null references "user" ("id") on delete cascade,
    "impersonatedBy" text
  );

  CREATE TABLE "account" (
    "id" text not null primary key,
    "accountId" text not null,
    "providerId" text not null,
    "userId" text not null references "user" ("id") on delete cascade,
    "accessToken" text,
    "refreshToken" text,
    "idToken" text,
    "accessTokenExpiresAt" timestamptz,
    "refreshTokenExpiresAt" timestamptz,
    "scope" text,
    "password" text,
    "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
    "updatedAt" timestamptz not null
  );

  CREATE TABLE "verification" (
    "id" text not null primary key,
    "identifier" text not null,
    "value" text not null,
    "expiresAt" timestamptz not null,
    "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
    "updatedAt" timestamptz default CURRENT_TIMESTAMP not null
  );

  CREATE TABLE "jwks" (
    "id" text not null primary key,
    "publicKey" text not null,
    "privateKey" text not null,
    "createdAt" timestamptz not null,
    "expiresAt" timestamptz,
    "alg" text,
    "crv" text
  );

  CREATE TABLE "oauthClient" (
    "id" text not null primary key,
    "clientId" text not null unique,
    "clientSecret" text,
    "clientDiscoveryId" text,
    "disabled" boolean,
    "skipConsent" boolean,
    "enableEndSession" boolean,
    "subjectType" text,
    "scopes" jsonb,
    "clientCredentialsScopes" jsonb,
    "userId" text references "user" ("id") on delete cascade,
    "createdAt" timestamptz,
    "updatedAt" timestamptz,
    "name" text,
    "uri" text,
    "icon" text,
    "contacts" jsonb,
    "tos" text,
    "policy" text,
    "softwareId" text,
    "softwareVersion" text,
    "softwareStatement" text,
    "redirectUris" jsonb not null,
    "postLogoutRedirectUris" jsonb,
    "backchannelLogoutUri" text,
    "backchannelLogoutSessionRequired" boolean,
    "tokenEndpointAuthMethod" text,
    "applicationType" text,
    "jwks" text,
    "jwksUri" text,
    "grantTypes" jsonb,
    "responseTypes" jsonb,
    "requirePKCE" boolean,
    "dpopBoundAccessTokens" boolean,
    "referenceId" text,
    "metadata" jsonb
  );

  CREATE TABLE "oauthResource" (
    "id" text not null primary key,
    "identifier" text not null unique,
    "name" text not null,
    "accessTokenTtl" integer,
    "refreshTokenTtl" integer,
    "signingAlgorithm" text,
    "signingKeyId" text,
    "allowedScopes" jsonb,
    "customClaims" jsonb,
    "dpopBoundAccessTokensRequired" boolean,
    "disabled" boolean,
    "createdAt" timestamptz,
    "updatedAt" timestamptz,
    "policyVersion" integer,
    "metadata" jsonb
  );

  CREATE TABLE "oauthClientResource" (
    "id" text not null primary key,
    "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
    "resourceId" text not null references "oauthResource" ("identifier") on delete cascade,
    "metadata" jsonb,
    "createdAt" timestamptz
  );

  CREATE TABLE "oauthRefreshToken" (
    "id" text not null primary key,
    "token" text not null unique,
    "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
    "sessionId" text references "session" ("id") on delete set null,
    "userId" text not null references "user" ("id") on delete cascade,
    "referenceId" text,
    "authorizationCodeId" text,
    "resources" jsonb,
    "requestedUserInfoClaims" jsonb,
    "expiresAt" timestamptz not null,
    "createdAt" timestamptz not null,
    "revoked" timestamptz,
    "rotatedAt" timestamptz,
    "rotationReplayResponse" text,
    "rotationReplayExpiresAt" timestamptz,
    "authTime" timestamptz,
    "confirmation" jsonb,
    "scopes" jsonb not null
  );

  CREATE TABLE "oauthAccessToken" (
    "id" text not null primary key,
    "token" text not null unique,
    "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
    "sessionId" text references "session" ("id") on delete set null,
    "userId" text references "user" ("id") on delete cascade,
    "referenceId" text,
    "authorizationCodeId" text,
    "resources" jsonb,
    "requestedUserInfoClaims" jsonb,
    "refreshId" text references "oauthRefreshToken" ("id") on delete cascade,
    "expiresAt" timestamptz not null,
    "createdAt" timestamptz not null,
    "revoked" timestamptz,
    "confirmation" jsonb,
    "scopes" jsonb not null
  );

  CREATE TABLE "oauthConsent" (
    "id" text not null primary key,
    "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
    "userId" text references "user" ("id") on delete cascade,
    "referenceId" text,
    "resources" jsonb,
    "requestedUserInfoClaims" jsonb,
    "scopes" jsonb not null,
    "createdAt" timestamptz not null,
    "updatedAt" timestamptz not null
  );

  CREATE TABLE "oauthClientAssertion" (
    "id" text not null primary key,
    "expiresAt" timestamptz not null
  );
  CREATE INDEX "session_userId_idx" on "session" ("userId");
  CREATE INDEX "account_userId_idx" on "account" ("userId");
  CREATE INDEX "verification_identifier_idx" on "verification" ("identifier");
  CREATE INDEX "oauthClient_userId_idx" on "oauthClient" ("userId");
  CREATE INDEX "oauthClientResource_clientId_idx" on "oauthClientResource" ("clientId");
  CREATE INDEX "oauthClientResource_resourceId_idx" on "oauthClientResource" ("resourceId");
  CREATE INDEX "oauthRefreshToken_clientId_idx" on "oauthRefreshToken" ("clientId");
  CREATE INDEX "oauthRefreshToken_sessionId_idx" on "oauthRefreshToken" ("sessionId");
  CREATE INDEX "oauthRefreshToken_userId_idx" on "oauthRefreshToken" ("userId");
  CREATE INDEX "oauthRefreshToken_authorizationCodeId_idx" on "oauthRefreshToken" ("authorizationCodeId");
  CREATE INDEX "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");
  CREATE INDEX "oauthAccessToken_sessionId_idx" on "oauthAccessToken" ("sessionId");
  CREATE INDEX "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");
  CREATE INDEX "oauthAccessToken_authorizationCodeId_idx" on "oauthAccessToken" ("authorizationCodeId");
  CREATE INDEX "oauthAccessToken_refreshId_idx" on "oauthAccessToken" ("refreshId");
  CREATE INDEX "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");
  CREATE INDEX "oauthConsent_userId_idx" on "oauthConsent" ("userId");
  CREATE UNIQUE INDEX "oauthClientResource_clientId_resourceId_uidx" on "oauthClientResource" ("clientId", "resourceId");
`;

const controlSchema = `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by_user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    api_key_hash TEXT UNIQUE,
    max_source_file_bytes DOUBLE PRECISION,
    source_retention_disabled INTEGER NOT NULL DEFAULT 0 CHECK (source_retention_disabled IN (0, 1))
  );

  CREATE TABLE workspace_memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );

  CREATE INDEX idx_workspace_memberships_user
    ON workspace_memberships(user_id);

  CREATE TABLE workspace_product_bootstraps (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE workspace_invitations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'cancelled', 'expired')),
    invited_by_user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    accepted_by_user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE INDEX idx_workspace_invitations_email_status
    ON workspace_invitations(email, status);
  CREATE INDEX idx_workspace_invitations_workspace_status
    ON workspace_invitations(workspace_id, status);

  CREATE TABLE workspace_invitation_email_attempts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    invitation_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    "trigger" TEXT NOT NULL CHECK("trigger" IN ('create', 'resend')),
    outcome TEXT NOT NULL CHECK(outcome IN ('sent', 'captured', 'failed', 'rate_limited')),
    attempted_at TEXT NOT NULL
  );
  CREATE INDEX idx_invitation_email_time ON workspace_invitation_email_attempts(attempted_at);
  CREATE INDEX idx_invitation_email_invitation_time ON workspace_invitation_email_attempts(invitation_id, attempted_at);
  CREATE INDEX idx_invitation_email_actor_time ON workspace_invitation_email_attempts(actor_user_id, attempted_at);
  CREATE INDEX idx_invitation_email_workspace_time ON workspace_invitation_email_attempts(workspace_id, attempted_at);

  CREATE TABLE workspace_deletion_intents (
    workspace_id TEXT PRIMARY KEY,
    requested_at TEXT NOT NULL
  );

  CREATE TABLE mcp_grants (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    session_id TEXT, client_id TEXT NOT NULL, client_name TEXT NOT NULL, client_uri TEXT,
    workspace_id TEXT NOT NULL, scopes_json TEXT NOT NULL, query_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT NOT NULL, revoked_at TEXT
  );
  CREATE INDEX mcp_grants_user ON mcp_grants(user_id);

  CREATE TABLE mcp_security_activity (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL, grant_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT, request_id TEXT NOT NULL,
    approval_id TEXT, outcome TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX mcp_activity_time ON mcp_security_activity(created_at);

  CREATE TABLE mcp_uploads (
    id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, workspace_id TEXT NOT NULL, scope TEXT NOT NULL,
    status TEXT NOT NULL, name TEXT, mime_type TEXT, size INTEGER, expires_at TEXT NOT NULL, operation_id TEXT
  );

  CREATE TABLE mcp_operations (
    id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, workspace_id TEXT NOT NULL, action TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, input_hash TEXT NOT NULL, input_json TEXT NOT NULL,
    status TEXT NOT NULL, result_json TEXT, approval INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    UNIQUE(grant_id, workspace_id, action, idempotency_key)
  );

  CREATE TABLE source_object_move_items (
    new_key TEXT PRIMARY KEY,
    move_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    old_key TEXT,
    old_local_key TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE source_object_moves (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'cancelled', 'stopped')),
    total INTEGER NOT NULL,
    moved INTEGER NOT NULL DEFAULT 0,
    bytes_moved DOUBLE PRECISION NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    waiting INTEGER NOT NULL DEFAULT 0,
    pass INTEGER NOT NULL DEFAULT 1,
    cursor_kind TEXT,
    cursor_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    message TEXT,
    started_by_user_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE UNIQUE INDEX idx_source_object_moves_running
    ON source_object_moves(workspace_id) WHERE status = 'running';
  CREATE INDEX idx_source_object_moves_workspace ON source_object_moves(workspace_id, started_at);

  CREATE TABLE source_object_move_failures (
    move_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    name TEXT,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (move_id, owner_kind, owner_id)
  );

  CREATE TABLE source_storage_destinations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    endpoint TEXT,
    region TEXT NOT NULL,
    bucket TEXT NOT NULL,
    prefix TEXT NOT NULL,
    force_path_style INTEGER NOT NULL CHECK (force_path_style IN (0, 1)),
    credential_ciphertext TEXT NOT NULL,
    access_key_id_hint TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    retired_at TEXT
  );
  CREATE UNIQUE INDEX idx_source_storage_destinations_current
    ON source_storage_destinations(workspace_id) WHERE retired_at IS NULL;
  -- Destinations are pruned, so revisions live apart from them: a stale ETag must never match a later bucket.

  CREATE TABLE source_storage_revisions (
    workspace_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL
  );

  CREATE TABLE source_storage_installation (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    namespace TEXT NOT NULL,
    created_at TEXT NOT NULL,
    destination TEXT
  );


  CREATE TABLE source_object_manifest (
    object_key TEXT PRIMARY KEY,
    destination_id TEXT NOT NULL DEFAULT 'installation',
    workspace_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL DEFAULT 'job' CHECK (owner_kind IN ('job', 'packet', 'evaluation_document')),
    owner_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('preparing', 'linked', 'deleting')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    byte_size DOUBLE PRECISION
  );

  CREATE INDEX idx_source_object_manifest_due
    ON source_object_manifest(next_attempt_at, object_key) WHERE phase = 'deleting';
  CREATE INDEX idx_source_object_manifest_preparing
    ON source_object_manifest(created_at, object_key) WHERE phase = 'preparing';
  CREATE INDEX idx_source_object_manifest_owner_kind
    ON source_object_manifest(workspace_id, owner_kind, owner_id);
  CREATE INDEX idx_source_object_manifest_destination
    ON source_object_manifest(destination_id);
  CREATE INDEX idx_source_object_manifest_destination_due
    ON source_object_manifest(destination_id, next_attempt_at, object_key) WHERE phase = 'deleting';
`;

export const postgresWorkspaceControlIsolationMigration = {
  version: 7,
  workspaceTables: [
    { table: "source_object_move_failures", erase: "rows" },
    { table: "source_object_move_items", erase: "rows" },
    { table: "source_object_moves", erase: "rows" },
    // Source cleanup removes the manifest after deleting its objects.
    { table: "source_object_manifest", erase: "retain" },
    { table: "source_storage_destinations", erase: "rows" },
    { table: "source_storage_revisions", erase: "rows" },
    { table: "mcp_security_activity", erase: "rows" },
    { table: "mcp_operations", erase: "rows" },
    { table: "mcp_uploads", erase: "rows" },
    // Grant erasure also removes OAuth provider references.
    { table: "mcp_grants", erase: "retain" },
    { table: "workspace_invitation_email_attempts", erase: "rows" },
    { table: "workspace_invitations", erase: "rows" },
    { table: "workspace_memberships", erase: "rows" },
    { table: "workspace_product_bootstraps", erase: "rows" },
    // The deletion worker holds the intent until erasure is complete.
    { table: "workspace_deletion_intents", erase: "retain" },
    // Access revocation removes the Workspace before the eraser starts.
    { table: "workspaces", erase: "retain", workspaceColumn: "id" },
  ],
  async up(client, { exposeWorkspaceOperation: expose }) {
    await client.query(`
      ALTER TABLE source_object_move_failures ADD COLUMN workspace_id text;
      UPDATE source_object_move_failures f SET workspace_id = m.workspace_id
        FROM source_object_moves m WHERE f.move_id = m.id;
      DELETE FROM source_object_move_failures WHERE workspace_id IS NULL;
      ALTER TABLE source_object_move_failures ALTER COLUMN workspace_id SET NOT NULL;
    `);

    const workspaceFields = "w.id, w.name, w.created_at, w.max_source_file_bytes, w.source_retention_disabled, w.api_key_hash IS NOT NULL";
    const workspaceColumns = "id text, name text, created_at text, max_source_file_bytes double precision, source_retention_disabled integer, has_api_key boolean";
    await expose("find_workspace_by_api_key(text)", `TABLE (${workspaceColumns})`, `
      SELECT ${workspaceFields} FROM workspaces w WHERE w.api_key_hash = $1`);
    await expose("list_user_workspaces(text)", `TABLE (${workspaceColumns}, role text)`, `
      SELECT ${workspaceFields}, m.role FROM workspace_memberships m
      JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1 ORDER BY w.created_at DESC`);
    await expose("user_has_workspace(text)", "boolean", "SELECT EXISTS (SELECT 1 FROM workspace_memberships WHERE user_id = $1)");
    await expose("workspace_invitation_scope(text)", "text", "SELECT workspace_id FROM workspace_invitations WHERE id = $1");
    await expose("list_recipient_workspace_invitations(text, text)", "TABLE (id text, workspace_id text)", `
      SELECT id, workspace_id FROM workspace_invitations
      WHERE email = $1 AND status = 'pending' AND expires_at > $2 ORDER BY updated_at DESC`);
    await expose("list_pending_workspace_deletions()", "SETOF workspace_deletion_intents",
      "SELECT * FROM workspace_deletion_intents ORDER BY requested_at, workspace_id");
    await expose("list_invitation_delivery_attempts(text, text, text, text)", "SETOF workspace_invitation_email_attempts", `
      SELECT * FROM workspace_invitation_email_attempts
      WHERE (workspace_id = $1 AND (invitation_id = $2 OR attempted_at > $4))
         OR (actor_user_id = $3 AND attempted_at > $4) ORDER BY attempted_at`);

    await expose("mcp_grant_workspace(text)", "text", "SELECT workspace_id FROM mcp_grants WHERE id = $1");
    await expose("list_user_mcp_grants(text)", "SETOF mcp_grants",
      "SELECT * FROM mcp_grants WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 100");
    await expose("count_active_user_mcp_grants(text, text)", "integer",
      "SELECT COUNT(*)::integer FROM mcp_grants WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2");
    await expose("mcp_consent_already_used(text)", "boolean", "SELECT EXISTS (SELECT 1 FROM mcp_grants WHERE query_hash = $1)");
    await expose("mcp_approval_workspace_for_user(text, text)", "text", `
      SELECT o.workspace_id FROM mcp_operations o JOIN mcp_grants g ON g.id = o.grant_id AND g.workspace_id = o.workspace_id
      WHERE o.id = $1 AND g.user_id = $2 AND o.approval = 1`);
    await expose("mcp_upload_workspace_for_user(text, text)", "text", `
      SELECT u.workspace_id FROM mcp_uploads u JOIN mcp_grants g ON g.id = u.grant_id AND g.workspace_id = u.workspace_id
      WHERE u.id = $1 AND g.user_id = $2`);
    await expose("count_installation_mcp_uploads(text)", "integer", `
      SELECT COUNT(*)::integer FROM mcp_uploads u JOIN mcp_grants g ON g.id = u.grant_id AND u.workspace_id = g.workspace_id
      WHERE u.expires_at > $1 AND g.expires_at > $1 AND g.revoked_at IS NULL`);
    await expose("recover_interrupted_mcp_operations(text)", "void", `
      UPDATE mcp_operations SET status = 'failed', result_json = $1 WHERE status = 'executing'`);
    await expose("list_expired_mcp_uploads(text)", "SETOF mcp_uploads", `
      SELECT u.* FROM mcp_uploads u LEFT JOIN mcp_grants g ON g.id = u.grant_id AND g.workspace_id = u.workspace_id
      WHERE (u.expires_at <= $1 OR g.id IS NULL OR g.revoked_at IS NOT NULL)
        AND (u.cleanup_after IS NULL OR u.cleanup_after <= $1)
      ORDER BY COALESCE(u.cleanup_after, u.expires_at), u.id LIMIT 100`);
    await expose("list_expired_mcp_grants(text)", "TABLE (id text, user_id text)",
      "SELECT id, user_id FROM mcp_grants WHERE revoked_at IS NULL AND expires_at <= $1 LIMIT 100");
    await expose("prune_mcp_control_history(text)", "void", `
      DELETE FROM mcp_security_activity WHERE created_at < $1;
      DELETE FROM mcp_operations o WHERE created_at < $1 OR NOT EXISTS (
        SELECT 1 FROM mcp_grants g WHERE g.id = o.grant_id AND g.workspace_id = o.workspace_id);
      DELETE FROM mcp_grants WHERE expires_at < $1`);
    await expose("prune_unused_mcp_clients(timestamptz)", "void", `
      DELETE FROM "oauthClient" WHERE id IN (SELECT c.id FROM "oauthClient" c
      WHERE c."createdAt" < $1
        AND NOT EXISTS (SELECT 1 FROM mcp_grants g WHERE g.client_id = c."clientId")
        AND NOT EXISTS (SELECT 1 FROM "oauthAccessToken" t WHERE t."clientId" = c."clientId")
        AND NOT EXISTS (SELECT 1 FROM "oauthRefreshToken" t WHERE t."clientId" = c."clientId")
        AND NOT EXISTS (SELECT 1 FROM "oauthConsent" t WHERE t."clientId" = c."clientId")
      ORDER BY c."createdAt" LIMIT 200)`);

    await expose("source_object_workspace(text)", "text", "SELECT workspace_id FROM source_object_manifest WHERE object_key = $1");
    await expose("count_source_objects_by_destination()", "TABLE (destination_id text, count integer)", `
      SELECT destination_id, COUNT(*)::integer FROM source_object_manifest GROUP BY destination_id`);
    await expose("count_source_objects_by_phase()", "TABLE (phase text, count integer)", `
      SELECT phase, COUNT(*)::integer FROM source_object_manifest GROUP BY phase`);
    await expose("list_due_source_destinations(text)", "SETOF text", `
      SELECT destination_id FROM source_object_manifest WHERE phase = 'deleting' AND next_attempt_at <= $1
      GROUP BY destination_id ORDER BY MIN(next_attempt_at), destination_id`);
    await expose("list_due_source_deletions(text, text, integer)", "SETOF source_object_manifest", `
      SELECT * FROM source_object_manifest WHERE phase = 'deleting' AND destination_id = $1 AND next_attempt_at <= $2
      ORDER BY next_attempt_at, object_key LIMIT $3`);
    await expose("list_stale_source_preparations(text, integer)", "SETOF source_object_manifest", `
      SELECT * FROM source_object_manifest m WHERE m.phase = 'preparing' AND m.created_at <= $1
      AND NOT EXISTS (SELECT 1 FROM source_object_move_items i WHERE i.new_key = m.object_key)
      ORDER BY m.created_at, m.object_key LIMIT $2`);
    await expose("source_destination_workspace(text)", "text", "SELECT workspace_id FROM source_storage_destinations WHERE id = $1");
    await expose("list_retired_source_destinations(text)", "TABLE (id text, workspace_id text)",
      "SELECT id, workspace_id FROM source_storage_destinations WHERE retired_at IS NOT NULL AND retired_at <= $1");
    await expose("source_move_workspace(text)", "text", "SELECT workspace_id FROM source_object_moves WHERE id = $1");
    await expose("source_move_item_workspace(text)", "text", "SELECT workspace_id FROM source_object_move_items WHERE new_key = $1");
    await expose("list_due_source_moves(text, integer)", "SETOF source_object_moves", `
      SELECT * FROM source_object_moves WHERE status = 'running' AND next_attempt_at <= $1 ORDER BY next_attempt_at LIMIT $2`);
    await expose("list_source_move_items(integer)", "SETOF source_object_move_items", `
      SELECT * FROM source_object_move_items ORDER BY created_at LIMIT $1`);
  },
} satisfies PostgresMigration;

export const postgresInvitationEmailQuotaMigration: PostgresMigration = {
  version: 8,
  async up(client, { grantApplicationAccess }) {
    await client.query(`
      CREATE TABLE actor_invitation_email_quota (
        actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
        attempted_at text NOT NULL,
        attempts integer NOT NULL CHECK (attempts > 0),
        PRIMARY KEY (actor_user_id, attempted_at)
      );
      CREATE INDEX idx_actor_invitation_email_quota_time ON actor_invitation_email_quota(attempted_at);
    `);
    await client.query(`
      INSERT INTO actor_invitation_email_quota (actor_user_id, attempted_at, attempts)
      SELECT a.actor_user_id, a.attempted_at, COUNT(*)::integer
      FROM workspace_invitation_email_attempts a JOIN "user" u ON u.id = a.actor_user_id
      WHERE a.outcome <> 'rate_limited' AND a.attempted_at > $1
      GROUP BY a.actor_user_id, a.attempted_at
    `, [new Date(Date.now() - 24 * 60 * 60_000).toISOString()]);
    await client.query(`
      DELETE FROM workspace_invitation_email_attempts a
        WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = a.workspace_id);
      ALTER TABLE workspace_invitation_email_attempts ADD FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
      DROP INDEX idx_invitation_email_actor_time;
      DROP FUNCTION list_invitation_delivery_attempts(text, text, text, text)
    `);
    await grantApplicationAccess("actor_invitation_email_quota", ["SELECT", "INSERT", "UPDATE", "DELETE"]);
  },
};
