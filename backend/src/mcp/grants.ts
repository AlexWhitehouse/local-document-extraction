import { createHash, randomUUID } from "node:crypto";
import { assertLivePostgresWorkspace, lockLivePostgresWorkspace, type PostgresDatabase } from "../postgresConnection";
import { z } from "zod";
import { HttpError } from "../lib/http";
import type { LocalWorkspaceControl, LocalWorkspace } from "../localWorkspaceControl";
import { MCP_SCOPES, type McpScope } from "./scopes";

const scopesSchema = z.array(z.enum(MCP_SCOPES));

type GrantRow = {
  id: string;
  user_id: string;
  session_id: string | null;
  client_id: string;
  client_name: string;
  client_uri: string | null;
  workspace_id: string;
  scopes_json: string;
  query_hash: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
};

export type McpGrant = Omit<GrantRow, "scopes_json" | "query_hash"> & { scopes: McpScope[] };

export type DelegatedActor = {
  kind: "delegated";
  userId: string;
  clientId: string;
  grantId: string;
  workspaceId: string;
  scopes: readonly string[];
};

export type McpGrantStore = ReturnType<typeof createMcpGrantStore>;

function readGrant(row: GrantRow): McpGrant {
  const { scopes_json, query_hash: _query, ...grant } = row;

  return { ...grant, scopes: scopesSchema.parse(JSON.parse(scopes_json)) };
}

export function createMcpGrantStore(database: PostgresDatabase, requireEmailVerification = false) {
  async function get(id: string, workspaceId?: string): Promise<McpGrant | null> {
    const scope = workspaceId ?? (await database.get<{ workspace_id: string | null }>(
      "SELECT mcp_grant_workspace($1) AS workspace_id", id,
    ))?.workspace_id;

    if (!scope) return null;
    const row = await database.forWorkspace(scope).get<GrantRow>("SELECT * FROM mcp_grants WHERE id = $1", id);

    return row ? readGrant(row) : null;
  }

  async function assertEligibleUser(userId: string): Promise<void> {
    const user = await database.get<{ banned: boolean | null; banExpires: Date | null; emailVerified: boolean }>("SELECT banned, \"banExpires\", \"emailVerified\" FROM \"user\" WHERE id = $1", userId);

    if (!user || (requireEmailVerification && !user.emailVerified) || (user.banned && (!user.banExpires || user.banExpires > new Date()))) {
      throw new HttpError(403, "mcp_account_unavailable", "This account cannot use connected apps.");
    }
  }

  async function active(id: string, workspaceId?: string): Promise<McpGrant> {
    const grant = await get(id, workspaceId);

    if (!grant || grant.revoked_at || grant.expires_at <= new Date().toISOString()) {
      throw new HttpError(403, "mcp_connection_revoked", "This connection has expired or been revoked. Connect the app again.");
    }

    await assertEligibleUser(grant.user_id);
    const client = await database.get<{ disabled: boolean | null }>("SELECT disabled FROM \"oauthClient\" WHERE \"clientId\" = $1", grant.client_id);

    if (!client || client.disabled) throw new HttpError(403, "mcp_connection_revoked", "This app is no longer available.");

    if (!grant.scopes.includes("offline_access") && !await database.get("SELECT 1 FROM \"session\" WHERE id = $1 AND \"userId\" = $2 AND \"expiresAt\" > $3", grant.session_id, grant.user_id, new Date().toISOString())) {
      throw new HttpError(403, "mcp_connection_revoked", "The authorizing browser session ended. Connect the app again.");
    }

    return grant;
  }

  async function authorize(actor: DelegatedActor, control: LocalWorkspaceControl, scope: McpScope): Promise<LocalWorkspace> {
    const grant = await active(actor.grantId, actor.workspaceId);

    if (grant.user_id !== actor.userId || grant.client_id !== actor.clientId || grant.workspace_id !== actor.workspaceId) {
      throw new HttpError(403, "mcp_grant_mismatch", "This connection does not permit that workspace.");
    }

    const workspace = await control.getAcceptedWorkspaceContext({ workspaceId: grant.workspace_id, userId: grant.user_id });

    if (!workspace) throw new HttpError(403, "mcp_workspace_unavailable", "You no longer have access to this workspace.");

    if (!actor.scopes.includes(scope) || !grant.scopes.includes(scope)) {
      throw new HttpError(403, "mcp_scope_required", "This connection does not permit that action.");
    }

    return workspace;
  }

  async function audit(input: {
    actor: DelegatedActor; action: string; requestId: string; outcome: string;
    targetId?: string; approvalId?: string;
  }): Promise<void> {
    await database.forWorkspace(input.actor.workspaceId).transaction(async (tx) => {
      if (!await lockLivePostgresWorkspace(tx, input.actor.workspaceId)) return;
      await tx.run(`INSERT INTO mcp_security_activity
      (id,user_id,client_id,grant_id,workspace_id,action,target_id,request_id,approval_id,outcome,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, randomUUID(), input.actor.userId, input.actor.clientId, input.actor.grantId, input.actor.workspaceId, input.action, input.targetId ?? null, input.requestId, input.approvalId ?? null, input.outcome, new Date().toISOString());
    });
  }

  async function revoke(id: string, userId: string, workspaceId?: string): Promise<void> {
    const grant = await get(id, workspaceId);

    if (!grant || grant.user_id !== userId) throw new HttpError(404, "mcp_connection_not_found", "Connection not found.");

    return database.forWorkspace(grant.workspace_id).transaction(async (database) => {
      const revoked = await database.run("UPDATE mcp_grants SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", new Date().toISOString(), id);
      // Provider records carry the immutable grant ID as their consent reference.
      await database.run('DELETE FROM "oauthRefreshToken" WHERE "referenceId" = $1', id);
      await database.run('DELETE FROM "oauthAccessToken" WHERE "referenceId" = $1', id);
      await database.run('DELETE FROM "oauthConsent" WHERE "referenceId" = $1', id);

      if (revoked) await audit({ actor: actorFor(grant), action: "connection.revoke", requestId: randomUUID(), outcome: "completed" });
    });
  }

  return {
    get, active, authorize, audit, revoke, assertEligibleUser,
    async create(input: {
      userId: string; sessionId: string; clientId: string; clientName: string; clientUri: string | null;
      workspaceId: string; scopes: McpScope[]; oauthQuery: string;
    }): Promise<McpGrant> {
      const id = randomUUID();
      const queryHash = createHash("sha256").update(input.oauthQuery).digest("hex");

      await database.forWorkspace(input.workspaceId).transaction(async (tx) => {
        // Share the lock with revoke_user_mcp_grants across Workspaces and machines.
        await tx.run("SELECT pg_advisory_xact_lock(hashtextextended('mcp-grants:' || $1, 0))", input.userId);
        await assertEligibleUser(input.userId);
        await assertLivePostgresWorkspace(tx, input.workspaceId);

        if (!await tx.get('SELECT 1 FROM "session" WHERE id = $1 AND "userId" = $2 AND "expiresAt" > now() FOR KEY SHARE', input.sessionId, input.userId)) {
          throw new HttpError(403, "mcp_connection_revoked", "The authorizing browser session ended. Connect the app again.");
        }

        const now = new Date().toISOString();
        const activeCount = (await tx.get<{ count: number }>("SELECT count_active_user_mcp_grants($1, $2) AS count", input.userId, now))?.count ?? 0;

        if (activeCount >= 100) throw new HttpError(429, "mcp_connection_limit", "Disconnect an unused app before adding another connection.");

        if ((await tx.get<{ used: boolean }>("SELECT mcp_consent_already_used($1) AS used", queryHash))?.used) {
          throw new HttpError(409, "mcp_consent_consumed", "This request was already used. Connect the app again.");
        }

        await tx.run(`INSERT INTO mcp_grants
        (id,user_id,session_id,client_id,client_name,client_uri,workspace_id,scopes_json,query_hash,created_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, id, input.userId, input.sessionId, input.clientId, input.clientName, input.clientUri, input.workspaceId, JSON.stringify(input.scopes), queryHash, now, new Date(Date.now() + 30 * 86400_000).toISOString());
      });

      return await active(id, input.workspaceId);
    },
    async list(userId: string): Promise<McpGrant[]> {
      return (await database.all<GrantRow>("SELECT * FROM list_user_mcp_grants($1)", userId)).map(readGrant);
    },
    async touch(actor: DelegatedActor): Promise<void> {
      await database.forWorkspace(actor.workspaceId).run("UPDATE mcp_grants SET last_used_at = $1 WHERE id = $2", new Date().toISOString(), actor.grantId);
    },
    async revokeUser(userId: string): Promise<void> {
      await database.run("SELECT revoke_user_mcp_grants($1, $2)", userId, new Date().toISOString());
    },
  };
}

export function actorFor(grant: McpGrant, tokenScopes: readonly string[] = grant.scopes): DelegatedActor {
  return { kind: "delegated", userId: grant.user_id, clientId: grant.client_id,
    grantId: grant.id, workspaceId: grant.workspace_id, scopes: tokenScopes };
}
