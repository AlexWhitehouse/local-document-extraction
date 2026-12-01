import { runUnclaimedScheduledItem } from "../scheduledTaskItem";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import type { SourceStaging } from "../sourceFileStore";
import { SourceObjectUnavailableError } from "../s3SourceObjectStore";
import { assertLivePostgresWorkspace, type PostgresDatabase } from "../postgresConnection";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { parseLocalMultipartSubmission } from "../localMultipartSubmission";
import { handleLocalDocumentSubmission, handleTemplateGeneration } from "../localProductHttp";
import { countLocalSourceFilePages, handleRetainedSourceFileRead } from "../localSourceFileHttp";
import { handleTemplateAssistance } from "../localTemplateAssistance";
import { HttpError } from "../lib/http";
import type { LocalSession } from "../localAuth";
import type { McpAuthorization } from "./authorization";
import type { DelegatedActor } from "./grants";
import { actorFor } from "./grants";
import { mcpClient, assertMcpBrowserSession } from "./management";
import { approvalResponse } from "./approvals";
import { findMcpSubmissionResult, registerMcpTool, type McpToolContext } from "./tools";

type Upload = {
  id: string; grant_id: string; workspace_id: string; scope: "documents:submit" | "templates:write";
  status: "pending" | "uploading" | "uploaded" | "consumed"; name: string | null; mime_type: string | null;
  size: number | null; expires_at: string; operation_id: string | null; object_key: string | null;
};

export type McpUploadStore = ReturnType<typeof createMcpUploadStore>;

export function createMcpUploadStore(database: PostgresDatabase, staging: SourceStaging) {
  async function get(workspaceId: string, id: string): Promise<Upload | null> {
    return await database.forWorkspace(workspaceId).get<Upload>("SELECT * FROM mcp_uploads WHERE id = $1", id);
  }

  async function remove(upload: Upload) {
    if (upload.object_key) await staging.delete(upload.object_key, upload.workspace_id);
  }

  async function sweep(runItem = runUnclaimedScheduledItem): Promise<void> {
    const now = new Date().toISOString();

    const expired = await database.all<Upload & { cleanup_attempts: number }>(
      "SELECT * FROM list_expired_mcp_uploads($1)", now,
    );

    const worker = async () => {
      for (let upload = expired.shift(); upload; upload = expired.shift()) {
        const item = upload;
        await runItem(item.id, async () => {
          const workspace = database.forWorkspace(item.workspace_id);

          try {
            await remove(item);
            await workspace.run("DELETE FROM mcp_uploads WHERE id = $1 AND object_key IS NOT DISTINCT FROM $2", item.id, item.object_key);
          } catch (error) {
            const delay = Math.min(15 * 60_000, 30_000 * 2 ** Math.min(item.cleanup_attempts, 5));

            await workspace.run(
              `UPDATE mcp_uploads SET cleanup_attempts = cleanup_attempts + 1, cleanup_after = $3
               WHERE id = $1 AND object_key IS NOT DISTINCT FROM $2`,
              item.id, item.object_key, new Date(Date.now() + delay).toISOString(),
            );
            console.warn("Expired MCP upload cleanup failed; it will be retried", error);
          }
        });
      }
    };

    await Promise.all(Array.from({ length: Math.min(4, expired.length) }, worker));
  }

  return {
    get, remove, sweep, staging,
    async open(upload: Upload) {
      return upload.object_key ? staging.open(upload.object_key, upload.workspace_id) : null;
    },
    create(actor: DelegatedActor, scope: Upload["scope"]): Promise<Upload> {
      return database.forWorkspace(actor.workspaceId).transaction(async (database) => {
        await assertLivePostgresWorkspace(database, actor.workspaceId);
        await database.run("SELECT pg_advisory_xact_lock(114758413, 3)");

        const now = new Date().toISOString();
        const count = (await database.get<{ count: number }>("SELECT COUNT(*)::integer AS count FROM mcp_uploads WHERE grant_id = $1 AND status != 'consumed' AND expires_at > $2", actor.grantId, now))?.count ?? 0;

        const globalCount = (await database.get<{ count: number }>("SELECT count_installation_mcp_uploads($1) AS count", now))?.count ?? 0;

        if (count >= 10 || globalCount >= 500) throw new HttpError(429, "mcp_upload_limit", "Finish existing uploads before requesting another.");
        const id = randomUUID();

        await database.run("INSERT INTO mcp_uploads(id,grant_id,workspace_id,scope,status,expires_at) VALUES ($1,$2,$3,$4,'pending',$5)", id, actor.grantId, actor.workspaceId, scope, new Date(Date.now() + 15 * 60_000).toISOString());
        const upload = await get(actor.workspaceId, id);

        if (!upload) throw new Error("Upload request was not persisted");

        return upload;
      });
    },
    async findForUser(id: string, userId: string): Promise<Upload | null> {
      const scope = await database.get<{ workspace_id: string | null }>(
        "SELECT mcp_upload_workspace_for_user($1, $2) AS workspace_id", id, userId,
      );

      return scope?.workspace_id ? get(scope.workspace_id, id) : null;
    },
    async claim(workspaceId: string, id: string): Promise<boolean> {
      return await database.forWorkspace(workspaceId).run("UPDATE mcp_uploads SET status='uploading' WHERE id=$1 AND status='pending' AND expires_at > $2", id, new Date().toISOString()) === 1;
    },
    async release(workspaceId: string, id: string): Promise<void> { await database.forWorkspace(workspaceId).run("UPDATE mcp_uploads SET status='pending' WHERE id=$1 AND status='uploading'", id); },
    async save(workspaceId: string, id: string, source: { name: string; mimeType: string; size: number }, objectKey: string): Promise<boolean> {
      return await database.forWorkspace(workspaceId).run(
        `UPDATE mcp_uploads SET status = 'uploaded', name = $1, mime_type = $2, size = $3, object_key = $4
         WHERE id = $5 AND status = 'uploading' AND expires_at > $6`,
        source.name, source.mimeType, source.size, objectKey, id, new Date().toISOString(),
      ) === 1;
    },
    async consume(workspaceId: string, id: string, operationId: string): Promise<boolean> {
      return await database.forWorkspace(workspaceId).run("UPDATE mcp_uploads SET status='consumed',operation_id=$1 WHERE id=$2 AND status='uploaded' AND expires_at>$3 ", operationId, id, new Date().toISOString()) === 1;
    },
    async restore(workspaceId: string, id: string, operationId: string): Promise<void> {
      await database.forWorkspace(workspaceId).run("UPDATE mcp_uploads SET status='uploaded',operation_id=NULL WHERE id=$1 AND status='consumed' AND operation_id=$2", id, operationId);
    },
    async consumedBy(workspaceId: string, id: string, operationId: string): Promise<boolean> { return (await get(workspaceId, id))?.operation_id === operationId; },
  };
}

async function requireUpload(context: McpToolContext, uploads: McpUploadStore, id: string, scope?: Upload["scope"]): Promise<Upload> {
  const upload = await uploads.get(context.actor.workspaceId, id);

  if (!upload || upload.grant_id !== context.actor.grantId || upload.workspace_id !== context.actor.workspaceId) {
    throw new HttpError(404, "mcp_upload_not_found", "Upload request not found.");
  }

  await context.assert(upload.scope);

  if (scope && scope !== upload.scope) throw new HttpError(403, "mcp_upload_used", "This file belongs to a different action.");

  if (upload.expires_at <= new Date().toISOString()) throw new HttpError(410, "mcp_upload_expired", "This upload request expired. Ask the app for another.");

  return upload;
}

export async function handleMcpUpload(request: Request, session: LocalSession, uploads: McpUploadStore,
  authorization: McpAuthorization, contextFor: (actor: DelegatedActor) => McpToolContext): Promise<Response | null> {
  const match = /^\/v1\/mcp\/uploads\/([^/]+)$/.exec(new URL(request.url).pathname);

  if (!match) return null;
  const upload = await uploads.findForUser(decodeURIComponent(match[1]!), session.id);
  const grant = upload && await authorization.grants.get(upload.grant_id, upload.workspace_id);

  if (!upload || !grant || grant.user_id !== session.id) throw new HttpError(404, "mcp_upload_not_found", "Upload request not found.");
  const context = contextFor(actorFor(grant));
  await requireUpload(context, uploads, upload.id);
  const workspace = await context.product.workspaceControl.getAcceptedWorkspaceContext({ workspaceId: upload.workspace_id, userId: session.id });

  if (!workspace) throw new HttpError(403, "mcp_workspace_unavailable", "The workspace is no longer accessible.");
  const maximumBytes = workspace.max_source_file_bytes ?? context.runtime.maxSourceFileBytes;

  if (request.method === "GET") return Response.json({ id: upload.id, client: mcpClient(grant), workspace: { id: workspace.id, name: workspace.name },
    expires_at: upload.expires_at, status: upload.status === "consumed" ? "uploaded" : upload.status === "uploading" ? "pending" : upload.status,
    max_source_file_bytes: maximumBytes });

  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "Use GET or POST.");
  await assertMcpBrowserSession(session);

  return context.runtime.admission.run(request, async () => {
    if (!await uploads.claim(upload.workspace_id, upload.id)) throw new HttpError(409, "mcp_upload_used", "This upload request has already been used.");
    let temporaryPath: string | null = null;
    let objectKey: string | null = null;

    try {
      const parsed = await parseLocalMultipartSubmission({
        request, maxSourceFileBytes: maximumBytes, stateDirectory: context.product.stateDirectory, purpose: "mcp-upload",
        staging: { store: uploads.staging, workspaceId: upload.workspace_id },
      });

      temporaryPath = parsed.source.temporaryPath;
      await countLocalSourceFilePages(parsed.source.mimeType, temporaryPath, request.signal);
      await assertMcpBrowserSession(session);
      await requireUpload(context, uploads, upload.id);
      objectKey = await uploads.staging.put({
        workspaceId: upload.workspace_id, purpose: "mcp-upload",
        file: Bun.file(temporaryPath), mimeType: parsed.source.mimeType,
      });
      await requireUpload(context, uploads, upload.id);

      if (!await uploads.save(upload.workspace_id, upload.id, parsed.source, objectKey)) throw new HttpError(410, "mcp_upload_expired", "This upload request expired.");

      return Response.json({ id: upload.id, status: "uploaded", source_ref: upload.id });
    } catch (error) {
      if (objectKey) {
        await uploads.staging.delete(objectKey, upload.workspace_id).catch((cleanupError) =>
          console.warn("Could not remove rejected MCP upload object", { uploadId: upload.id, error: cleanupError }));
      }

      await uploads.release(upload.workspace_id, upload.id);

      if (error instanceof SourceObjectUnavailableError)
        throw new HttpError(503, "source_storage_unavailable", "The file could not be saved. Please try again.");
      throw error;
    } finally {
      if (temporaryPath) await rm(temporaryPath, { force: true });
    }
  });
}

export async function registerMcpUploadTools(server: McpServer, context: McpToolContext, uploads: McpUploadStore) {
  const id = z.string().min(1).max(200);
  const operationId = z.string().min(8).max(200);

  for (const scope of ["documents:submit", "templates:write"] as const) {
    await registerMcpTool(server, context, scope === "documents:submit" ? "request_document_upload" : "request_template_sample_upload", scope,
      "Create a short-lived application upload link. The user signs in and selects a PDF, PNG, JPG or WEBP. Attachments in the chat are not automatically accessible. This does not start processing.", z.object({}).strict(), async () => {
        await context.assert(scope);
        const upload = await uploads.create(context.actor, scope);

        return { source_ref: upload.id, upload_url: context.url(`/mcp/uploads/${upload.id}`), expires_at: upload.expires_at };
      }, true);
  }

  await registerMcpTool(server, context, "submit_document", "documents:submit", "Submit a file uploaded through request_document_upload. May incur model charges. Returns a durable document or packet ID promptly; poll every two seconds. Reuse operation_id on retries; disconnecting does not cancel admitted work.",
    z.object({ source_ref: id, operation_id: operationId, template_id: id.optional(), template_tags: z.array(z.string()).max(30).optional(), pages: z.array(z.number().int().positive()).max(10000).optional() }).strict(), async (args) => {
      const operation = await context.operations.prepare(context.actor, "document.submit", args.operation_id, args, false);

      if (operation.status === "completed") return operation.result ?? {};

      const persisted = await context.withStore("documents:submit", (store) => findMcpSubmissionResult(store, operation.id));

      if (persisted) {
        await context.operations.recover(context.actor, operation.id, persisted);

        return persisted;
      }

      const upload = await requireUpload(context, uploads, args.source_ref, "documents:submit");

      if (upload.status !== "uploaded") throw new HttpError(409, "mcp_upload_used", "Finish the upload before submitting it.");
      const form = await sourceForm(uploads, upload);

      if (args.template_id) form.set("template_id", args.template_id);

      if (args.template_tags) form.set("template_tags", JSON.stringify(args.template_tags));

      if (args.pages) form.set("pages", JSON.stringify(args.pages));
      const request = new Request(context.url("/v1/extract"), { method: "POST", body: form, signal: context.signal });

      let stopRenewal: (() => void) | undefined;

      try {
        const response = await context.runtime.admission.run(request, async () => {
          await context.assert("documents:submit");

          const claim = await context.operations.claim(operation.id);

          if (!claim) throw new HttpError(409, "mcp_operation_pending", "This submission is already being processed.");
          stopRenewal = claim;

          if (!await uploads.consume(upload.workspace_id, upload.id, operation.id)) throw new HttpError(409, "mcp_upload_used", "This upload request has already been used.");

          return await handleLocalDocumentSubmission({ product: delegatedProduct(context, "documents:submit"), request,
            maxSourceFileBytes: context.runtime.maxSourceFileBytes, scheduleQueuedJob: context.runtime.scheduleQueuedJob,
            liveUpdateHub: context.runtime.liveUpdateHub, submissionId: operation.id });
        });

        const output = await approvalResponse(response);
        await context.operations.complete(operation.id, output);
        await uploads.remove(upload).catch((error) =>
          console.warn("Could not remove consumed MCP upload", { uploadId: upload.id, error }));

        return { ...output, request_id: operation.id, poll_after_seconds: 2 };
      } catch (error) {
        if (stopRenewal) await settleRejectedSubmission(context, uploads, upload, operation.id, error instanceof HttpError ? error.code : "mcp_submission_failed");
        throw error;
      } finally {
        stopRenewal?.();
      }
    }, true);

  await registerMcpTool(server, context, "generate_template_draft", "templates:write", "Generate a template proposal from an uploaded sample. May incur model charges. Nothing is saved; review the proposal and use create_template or update_template explicitly.",
    z.object({ source_ref: id, instructions: z.string().max(10000).optional() }).strict(), async ({ source_ref, instructions }) => {
      const upload = await requireUpload(context, uploads, source_ref, "templates:write");

      if (upload.status !== "uploaded") throw new HttpError(409, "mcp_upload_used", "Finish the sample upload first.");
      const form = await sourceForm(uploads, upload);

      if (instructions) form.set("instructions", instructions);
      const request = new Request(context.url("/v1/templates/generate"), { method: "POST", body: form, signal: context.signal });

      return approvalResponse(await context.runtime.admission.run(request, async () => await handleTemplateGeneration({ product: delegatedProduct(context, "templates:write"), request,
        maxSourceFileBytes: context.runtime.maxSourceFileBytes, modelGatewayRequestTimeoutMs: context.runtime.modelGatewayRequestTimeoutMs })));
    }, true);

  await registerMcpTool(server, context, "assist_template", "templates:write", "Request a template explanation or proposed edits. May incur model charges; it never saves. Browser evaluation state is not supported. Document evidence additionally requires documents:read; retained originals require sources:read.",
    z.object({ payload: z.record(z.string(), z.json()), source_ref: id.optional() }).strict(), async ({ payload, source_ref }) => {
      if (payload.evaluation) throw new HttpError(400, "mcp_evaluations_unsupported", "Browser evaluations are outside connected-app access.");

      if (payload.jobId) await context.assert("documents:read");

      if (payload.useRetainedSource) await context.assert("sources:read");
      const form = source_ref ? await sourceForm(uploads, await requireUpload(context, uploads, source_ref, "templates:write")) : new FormData();
      form.set("payload", JSON.stringify(payload));
      const request = new Request(context.url("/v1/templates/assist"), { method: "POST", body: form, signal: context.signal });

      const response = await approvalResponse(await context.runtime.admission.run(request, () => handleTemplateAssistance({ product: delegatedProduct(context, "templates:write"), request,
        maxSourceFileBytes: context.runtime.maxSourceFileBytes, modelGatewayRequestTimeoutMs: context.runtime.modelGatewayRequestTimeoutMs })));

      if (payload.jobId) await context.assert("documents:read");

      if (payload.useRetainedSource) await context.assert("sources:read");

      return response;
    }, true);

  await registerMcpTool(server, context, "get_original_download", "sources:read", "Get a download URL for a retained original. Send the same MCP bearer token to this installation URL; it is checked again at download time. Derived documents contain only their assigned pages.",
    z.object({ document_id: id, packet: z.boolean().default(false) }).strict(), async ({ document_id, packet }) => await context.withStore("sources:read", async (store) => {
      const retained = packet ? (await store.getDocumentPacket(document_id))?.source_retained : await store.getRetainedSourceFile(document_id);

      if (!retained) throw new HttpError(404, "source_unavailable", "The original is no longer available.");

      return { download_url: context.url(`/v1/mcp/sources/${encodeURIComponent(document_id)}${packet ? "?packet=true" : ""}`), authentication: "Use the MCP bearer token", expires_with_connection: true };
    }));
}

export async function handleMcpSource(request: Request, context: McpToolContext): Promise<Response> {
  const url = new URL(request.url);
  const match = /^\/v1\/mcp\/sources\/([^/]+)$/.exec(url.pathname);

  if (!match || !["GET", "HEAD"].includes(request.method)) throw new HttpError(405, "method_not_allowed", "Use GET or HEAD.");
  await context.assert("sources:read");

  const response = await handleRetainedSourceFileRead({ product: delegatedProduct(context, "sources:read"), request,
    jobId: decodeURIComponent(match[1]!), packet: url.searchParams.get("packet") === "true" });

  try { await context.assert("sources:read"); }
  catch (error) { await response.body?.cancel(); throw error; }

  return response;
}

/** The submission ID is the Document or packet ID, and the handler has returned, so the
 * product store now says whether admission committed. Only a definite "no" releases the
 * upload and key for retry; an unreadable store keeps the outcome unknown and burns both. */
async function settleRejectedSubmission(context: McpToolContext, uploads: McpUploadStore, upload: Upload, operationId: string, errorCode: string) {
  let committed = true;

  try {
    committed = Boolean(await context.withStore("documents:submit", (store) => findMcpSubmissionResult(store, operationId)));
  } catch { /* Unknown outcome; recovery on retry reads the product store again. */ }

  if (!committed) {
    await context.operations.transaction(async () => {
      await uploads.restore(upload.workspace_id, upload.id, operationId);
      await context.operations.release(operationId);
    });

    return;
  }

  await context.operations.fail(operationId, errorCode);

  if (await uploads.consumedBy(upload.workspace_id, upload.id, operationId)) {
    await uploads.remove(upload).catch((error) =>
      console.warn("Could not remove MCP upload after a failed submission", { uploadId: upload.id, error }));
  }
}

function delegatedProduct(context: McpToolContext, scope: "documents:submit" | "templates:write" | "sources:read") {
  return { ...context.product, delegation: { actor: context.actor, grants: context.authorization.grants, scope } };
}

async function sourceForm(uploads: McpUploadStore, upload: Upload): Promise<FormData> {
  if (upload.status !== "uploaded" || !upload.mime_type) throw new HttpError(409, "mcp_upload_used", "Finish the file upload first.");
  const form = new FormData();

  const file = await uploads.open(upload).catch((error) => {
    if (error instanceof SourceObjectUnavailableError)
      throw new HttpError(503, "source_storage_unavailable", "The file could not be read. Please try again.");
    throw error;
  });

  if (!file) throw new HttpError(410, "mcp_upload_expired", "This upload is no longer available.");
  form.set("document", file.slice(0, file.size, upload.mime_type), upload.name ?? "document");

  return form;
}
