import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isJsonObject, parseJson } from "../../../shared/json";
import { HttpError } from "../lib/http";
import { boundLocalApiBody } from "../localApiBodyLimit";
import type { ProductServices } from "../localProductHttpAccess";
import type { SourceStaging } from "../sourceFileStore";
import { publicDocumentPacket } from "../localDocumentProcessingHttp";
import type { McpAuthorization } from "./authorization";
import type { DelegatedActor } from "./grants";
import { createMcpMaintenance } from "./maintenance";
import { createMcpManagement } from "./management";
import { createMcpOperationStore } from "./operations";
import type { McpScope } from "./scopes";
import { registerMcpTool, toolResult, type McpRuntimeServices, type McpToolContext } from "./tools";
import { registerMcpProductTools } from "./productTools";
import { handleMcpApproval, registerMcpApprovalTools, mcpActionScope } from "./approvals";
import { actorFor } from "./grants";
import { createMcpUploadStore, handleMcpUpload, handleMcpSource, registerMcpUploadTools } from "./uploads";

const id = z.string().min(1).max(200);

const paging = { cursor: z.string().max(2048).optional(), limit: z.number().int().min(1).max(50).default(25) };

const cursorSchema = z.object({ createdAt: z.string(), jobId: z.string() });

export function createMcpApplication(input: { product: ProductServices; authorization: McpAuthorization; staging: SourceStaging; runtime: McpRuntimeServices }) {
  const { product, authorization, staging } = input;
  const operations = createMcpOperationStore(authorization.database);
  const uploads = createMcpUploadStore(authorization.database, staging);
  const maintain = createMcpMaintenance(authorization, uploads);

  function contextFor(actor: DelegatedActor, signal: AbortSignal): McpToolContext {
    return {
      actor, product, authorization, operations: createMcpOperationStore(authorization.database.forWorkspace(actor.workspaceId)), signal, runtime: input.runtime, requiredScopes: new Map(),
      assert: async (scope) => { await authorization.grants.authorize(actor, product.workspaceControl, scope); },
      withStore: (scope, work) => product.access.run({ workspaceId: actor.workspaceId, mode: "create" }, async ({ store }) => {
        await authorization.grants.authorize(actor, product.workspaceControl, scope);

        return work(store);
      }),
      url: (path) => new URL(path, authorization.resource).href,
    };
  }

  const management = createMcpManagement({ auth: product.auth, authorization, workspaceControl: product.workspaceControl,
    handleAction: async (request, session) => (await handleMcpUpload(request, session, uploads, authorization,
      (actor) => contextFor(actor, request.signal))) ?? await handleMcpApproval(request, session, async (operationId) => {
      const scope = await authorization.database.get<{ workspace_id: string | null }>(
        "SELECT mcp_approval_workspace_for_user($1, $2) AS workspace_id", operationId, session.id,
      );

      const operation = scope?.workspace_id && await createMcpOperationStore(authorization.database.forWorkspace(scope.workspace_id)).get(operationId);
      const grant = operation && await authorization.grants.get(operation.grant_id, operation.workspace_id);

      if (!grant || grant.user_id !== session.id) throw new HttpError(404, "mcp_approval_not_found", "Approval request not found.");

      return contextFor(actorFor(grant), request.signal);
    }),
  });

  let recovery: Promise<void> | undefined;
  const active = new Map<string, { count: number; used: number; resetAt: number }>();

  const handle = async (request: Request): Promise<Response> => {
    recovery ??= operations.recoverInterrupted().catch((error) => {
      recovery = undefined;
      throw error;
    });
    await recovery;


    const path = new URL(request.url).pathname;

    if (path.startsWith("/v1/mcp/") && !path.startsWith("/v1/mcp/sources/")) {
      const response = await management(request);
      response.headers.set("cache-control", "private, no-store");

      return response;
    }

    if (!authorization.configuration.enabled) return Response.json({ error: "mcp_disabled" }, { status: 404 });

    const canonicalOrigin = new URL(authorization.resource).origin;
    const host = request.headers.get("host");
    const origin = request.headers.get("origin");

    if ((host && host !== new URL(authorization.resource).host) || (origin && origin !== canonicalOrigin)) {
      return Response.json({ error: "untrusted_origin" }, { status: 403 });
    }

    if (!path.startsWith("/v1/mcp/sources/") && request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });

    return authorization.protect(request, async (verifiedRequest, actor) => {
      await authorization.grants.authorize(actor, product.workspaceControl, "workspace:read");

      const now = Date.now();

      for (const [key, bucket] of active) if (bucket.resetAt <= now && bucket.count === 0) active.delete(key);
      const key = `${actor.userId}:${actor.clientId}:${actor.workspaceId}`;
      const bucket = active.get(key) ?? { count: 0, used: 0, resetAt: now + 60_000 };

      if (bucket.count >= 4 || bucket.used >= 120 || (!active.has(key) && active.size >= 1000)) {
        return Response.json({ error: "mcp_rate_limited" }, { status: 429, headers: { "retry-after": "5" } });
      }

      active.set(key, bucket);
      bucket.count++;
      bucket.used++;

      let streamed = false;
      const signal = AbortSignal.any([verifiedRequest.signal, AbortSignal.timeout(360_000)]);
      verifiedRequest = new Request(verifiedRequest, { signal });

      const finish = (response: Response) => {
        streamed = true;

        return retainResponseSlot(response, signal, () => { bucket.count--; });
      };

      try {
        if (path.startsWith("/v1/mcp/sources/")) return finish(await handleMcpSource(verifiedRequest, contextFor(actor, signal)));
        const bounded = await boundLocalApiBody(verifiedRequest, 256 * 1024);
        const context = contextFor(actor, verifiedRequest.signal);

        const server = new McpServer({ name: "document-extraction", version: "1.0.0" });
        await registerReadTools(server, context);
        await registerMcpProductTools(server, context);
        await registerMcpApprovalTools(server, context);
        await registerMcpUploadTools(server, context, uploads);

        const call = await bounded.clone().json().catch(() => null);
        const streamingMethod = z.object({ method: z.string(), id: z.union([z.string(), z.number()]).optional() }).safeParse(call);

        if (streamingMethod.success && /^(subscriptions|tasks)\//.test(streamingMethod.data.method)) {
          await server.close();

          return Response.json({ jsonrpc: "2.0", id: streamingMethod.data.id ?? null, error: { code: -32601, message: "This installation supports request-scoped tools only." } });
        }

        const parsedCall = z.object({ method: z.literal("tools/call"), params: z.object({ name: z.string(), arguments: z.record(z.string(), z.json()).optional() }) }).safeParse(call);
        const needed: McpScope[] = [];

        if (parsedCall.success) {
          const { name, arguments: args } = parsedCall.data.params;
          const scope = context.requiredScopes.get(name);

          if (scope) needed.push(scope);

          if (name === "request_action_approval" && args && isJsonObject(args.request)) {
            const actionScope = mcpActionScope(args.request);

            if (actionScope) needed.push(actionScope);
          }

          if (name === "assist_template" && args && isJsonObject(args.payload)) {
            if (args.payload.jobId) needed.push("documents:read");

            if (args.payload.useRetainedSource) needed.push("sources:read");
          }
        }

        const grant = await authorization.grants.active(actor.grantId, actor.workspaceId);
        const missing = needed.filter((scope) => !actor.scopes.includes(scope) || !grant.scopes.includes(scope));

        if (missing.length) {
          await server.close();

          return Response.json({ error: "insufficient_scope" }, { status: 403, headers: {
            "www-authenticate": `Bearer error="insufficient_scope", scope="${missing.join(" ")}", resource_metadata="${canonicalOrigin}/.well-known/oauth-protected-resource/mcp"`,
          } });
        }

        const handler = createMcpHandler(() => server, { legacy: "stateless", responseMode: "auto" });

        return finish(await handler.fetch(bounded, { authInfo: {
          token: verifiedRequest.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "",
          clientId: actor.clientId, scopes: [...actor.scopes], resource: new URL(authorization.resource),
        } }));
      } finally {
        if (!streamed) bucket.count--;
      }
    });
  };

  return { handle, maintain };
}

/** A stateless legacy response may stream before the tool finishes. Keep its
 * concurrency reservation until completion, cancellation or the request deadline. */
function retainResponseSlot(response: Response, signal: AbortSignal, release: () => void): Response {
  if (!response.body) { release();

 return response; }

  const reader = response.body.getReader();
  let released = false;

  const finish = () => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", cancel);
    release();
  };

  const cancel = () => { void reader.cancel().catch(() => {}).finally(finish); };

  signal.addEventListener("abort", cancel, { once: true });

  if (signal.aborted) cancel();

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();

        if (next.done) { finish(); controller.close(); }
        else controller.enqueue(next.value);
      } catch (error) { finish(); controller.error(error); }
    },
    async cancel(reason) { try { await reader.cancel(reason); } finally { finish(); } },
  });

  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");

  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

async function registerReadTools(server: McpServer, context: McpToolContext) {
  const { actor, authorization, product, withStore, url } = context;

  await registerMcpTool(server, context, "workspace_context", "workspace:read", "Read the one consented workspace and current role and permissions. Does not list unrelated workspaces.", z.object({}).strict(), async () => {
    const workspace = await authorization.grants.authorize(actor, product.workspaceControl, "workspace:read");

    return { workspace: { id: workspace.id, name: workspace.name, role: workspace.role },
      scopes: actor.scopes.filter(async (scope) => (await authorization.grants.active(actor.grantId, actor.workspaceId)).scopes.some((item) => item === scope)),
      url: url(`/workspaces/${workspace.id}`) };
  });

  await registerMcpTool(server, context, "list_documents", "documents:read", "List a bounded page of documents. Use next_cursor for the next page; poll queued work no more often than every two seconds.", z.object({ ...paging, search: z.string().max(200).optional() }).strict(), async (args) => await withStore("documents:read", async (store) => {
    const cursor = args.cursor ? cursorSchema.parse(parseJson(Buffer.from(args.cursor, "base64url").toString())) : null;
    const rows = await store.listExtractionJobs({ cursor, search: args.search, limit: args.limit + 1 });
    const more = rows.length > args.limit;
    const documents = rows.slice(0, args.limit);
    const last = documents.at(-1);

    return toolResult({ documents, next_cursor: more && last ? Buffer.from(JSON.stringify({ createdAt: last.created_at, jobId: last.job_id })).toString("base64url") : null });
  }));

  await registerMcpTool(server, context, "get_document", "documents:read", "Read one document's status and bounded extracted answers. Existing work continues after a client disconnects. Poll after at least two seconds.", z.object({ document_id: id }).strict(), async ({ document_id }) => await withStore("documents:read", async (store) => {
    const document = await store.getExtractionJob(document_id);

    if (!document) throw new HttpError(404, "not_found", "Document not found.");

    return toolResult({ document, poll_after_seconds: 2, url: url(`/workspaces/${actor.workspaceId}/documents/${document_id}`) });
  }));

  await registerMcpTool(server, context, "get_packet", "documents:read", "Read a document packet's status, assigned pages and split plan. Internal file identifiers and model credentials are excluded.", z.object({ packet_id: id }).strict(), async ({ packet_id }) => await withStore("documents:read", async (store) => {
    const packet = await store.getDocumentPacket(packet_id);

    if (!packet) throw new HttpError(404, "not_found", "Document packet not found.");

    return toolResult({ packet: publicDocumentPacket(packet), url: url(`/workspaces/${actor.workspaceId}/packets/${packet_id}`) });
  }));

  await registerMcpTool(server, context, "list_templates", "templates:read", "List templates in the consented workspace, up to 50 per page.", z.object({ offset: z.number().int().min(0).default(0), limit: paging.limit }).strict(), async ({ offset, limit }) => await withStore("templates:read", async (store) => {
    const rows = await store.listTemplates();

    return toolResult({ templates: rows.slice(offset, offset + limit), next_offset: rows.length > offset + limit ? offset + limit : null });
  }));

  await registerMcpTool(server, context, "get_template", "templates:read", "Read a template and its fields, optionally at a historical version.", z.object({ template_id: id, version: z.number().int().positive().optional() }).strict(), async ({ template_id, version }) => await withStore("templates:read", async (store) => {
    const template = await store.getTemplate(template_id, version);

    if (!template) throw new HttpError(404, "not_found", "Template not found.");

    return toolResult({ template, url: url(`/workspaces/${actor.workspaceId}/templates/${template_id}`) });
  }));

  await registerMcpTool(server, context, "list_template_tags", "templates:read", "Read a bounded page of workspace template tags.", z.object({ offset: z.number().int().min(0).default(0) }).strict(), async ({ offset }) => await withStore("templates:read", async (store) => toolResult({ tags: (await store.listTemplateTags()).slice(offset, offset + 50) })));

  await registerMcpTool(server, context, "list_members", "workspace:members", "Read the members of a Workspace you belong to.", z.object({ offset: z.number().int().min(0).default(0), limit: paging.limit }).strict(), async ({ offset, limit }) => {
    const members = await product.workspaceControl.listWorkspaceUsers({ workspaceId: actor.workspaceId, userId: actor.userId });

    return toolResult({ members: members.slice(offset, offset + limit), next_offset: members.length > offset + limit ? offset + limit : null });
  });

  await registerMcpTool(server, context, "list_invitations", "workspace:invitations", "Read pending workspace invitations when your current owner or admin role permits it.", z.object({ offset: z.number().int().min(0).default(0), limit: paging.limit }).strict(), async ({ offset, limit }) => {
    const invitations = await product.workspaceControl.listWorkspaceInvitations({ workspaceId: actor.workspaceId, userId: actor.userId });

    return toolResult({ invitations: invitations.slice(offset, offset + limit), next_offset: invitations.length > offset + limit ? offset + limit : null });
  });
}
