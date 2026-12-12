import { randomUUID } from "node:crypto";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { isJsonObject, parseJson, type JsonObject } from "../../../shared/json";
import { HttpError } from "../lib/http";
import type { LocalQueuedExtractionJob } from "../localExtractionQueue";
import type { DelegatedProductAccess } from "../localActor";
import type { LocalLiveUpdateHub } from "../localLiveUpdateHub";
import type { ProductServices } from "../localProductHttpAccess";
import type { createLocalSubmissionAdmission } from "../localSubmissionAdmission";
import { LocalWorkspaceControlError } from "../localWorkspaceControl";
import type { LocalWorkspaceDeletion } from "../localWorkspaceDeletion";
import type { LocalWorkspaceProductStoreHandle } from "../localWorkspaceProductStoreRegistry";
import type { McpAuthorization } from "./authorization";
import type { DelegatedActor } from "./grants";
import type { createMcpOperationStore } from "./operations";
import type { McpScope } from "./scopes";

export type McpToolContext = {
  requiredScopes: Map<string, McpScope>;
  signal: AbortSignal;
  runtime: McpRuntimeServices;
  actor: DelegatedActor;
  authorization: McpAuthorization;
  product: ProductServices;
  operations: Awaited<ReturnType<typeof createMcpOperationStore>>;
  assert(scope: McpScope): Promise<void>;
  withStore<T>(scope: McpScope, work: (store: LocalWorkspaceProductStoreHandle) => T | Promise<T>): Promise<T>;
  url(path: string): string;
};

export type McpRuntimeServices = {
  workspaceDeletion: LocalWorkspaceDeletion | undefined;
  maxSourceFileBytes: number;
  modelGatewayRequestTimeoutMs: number;
  scheduleQueuedJob: (job: LocalQueuedExtractionJob) => void | Promise<void>;
  liveUpdateHub?: LocalLiveUpdateHub;
  onWorkspaceModelConfigurationChanged?: (workspaceId: string) => void;
  admission: Pick<ReturnType<typeof createLocalSubmissionAdmission>, "run">;
};

/** Product services that authorize every store access against this connection and scope. */
export function delegatedProduct(context: McpToolContext, scope: McpScope): ProductServices & { delegation: DelegatedProductAccess } {
  return { ...context.product, delegation: { actor: context.actor, grants: context.authorization.grants, scope } };
}

export async function findMcpSubmissionResult(
  store: Pick<LocalWorkspaceProductStoreHandle, "getDocumentPacket" | "getExtractionJobSummary">, operationId: string,
): Promise<JsonObject | null> {
  const packet = await store.getDocumentPacket(operationId);

  if (packet) return { packet_id: packet.packet_id, status: packet.status };
  const job = await store.getExtractionJobSummary(operationId);

  return job ? { job_id: job.job_id, status: job.status } : null;
}

function result(output: JsonObject): CallToolResult {
  const text = JSON.stringify(output);

  if (Buffer.byteLength(text) > 256 * 1024) throw new HttpError(413, "mcp_result_too_large", "The result is too large. Request fewer records or open it in the application.");

  return { content: [{ type: "text", text }], structuredContent: output };
}

export function toolResult<T extends object>(value: T): JsonObject {
  const valueJson = parseJson(JSON.stringify(value));

  if (!isJsonObject(valueJson)) throw new Error("MCP tools must return an object");

  return valueJson;
}

export async function registerMcpTool<Fields extends Record<string, z.ZodType>>(
  server: McpServer, context: McpToolContext, name: string, scope: McpScope,
  description: string, schema: z.ZodObject<Fields>,
  work: (input: z.output<z.ZodObject<Fields>>) => Promise<JsonObject> | JsonObject,
  mutation = false,
) {
  context.requiredScopes.set(name, scope);

  if (!context.actor.scopes.includes(scope) || !(await context.authorization.grants.active(context.actor.grantId, context.actor.workspaceId)).scopes.includes(scope)) return;

  server.registerTool(name, { description, inputSchema: schema,
    annotations: { readOnlyHint: !mutation, destructiveHint: mutation, idempotentHint: !mutation, openWorldHint: false },
  }, async (input) => {
    const requestId = randomUUID();
    const startedAt = performance.now();

    try {
      await context.assert(scope);
      await context.authorization.grants.audit({ actor: context.actor, action: name, requestId, outcome: "started" });

      const output = await work(input);

      // Revocation during an awaited read must also prevent delivery of data.
      await context.assert(scope);
      await context.authorization.grants.audit({ actor: context.actor, action: name, requestId, outcome: "completed" });
      await context.authorization.grants.touch(context.actor);

      return result({ ...output, duration_ms: Math.round(performance.now() - startedAt) });
    } catch (error) {
      const code = error instanceof HttpError ? error.code : error instanceof LocalWorkspaceControlError ? error.code : "mcp_operation_failed";
      await context.authorization.grants.audit({ actor: context.actor, action: name, requestId, outcome: code });

      return { ...result({ error: { code, message: error instanceof HttpError || error instanceof LocalWorkspaceControlError ? error.message : "The action could not be completed. Try again." } }), isError: true };
    }
  });
}
