import type { PostgresMigration } from "./postgresConnection";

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
