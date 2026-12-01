import { parseJson, type JsonValue } from "../../shared/json";
import { errorResponse, HttpError } from "./lib/http";
import type { LocalAuth } from "./localAuth";
import { authorizeWorkspaceUser, type DelegatedProductAccess } from "./localActor";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalLiveUpdateHub } from "./localLiveUpdateHub";
import { workspaceSettingsErrorResponse } from "./localProductHttpAccess";
import type { LocalWorkspaceProductDataAccess } from "./localWorkspaceProductDataAccess";
import { buildChatCompletionsUrl, readRunResultContent } from "./consumer/modelGateway";
import {
  createWorkspaceCredentialVault,
  modelConfigurationETag,
  publicModelConfiguration,
  validateWorkspaceModelDraft,
  configurationMissing,
  type WorkspaceModelDraft,
  type StoredWorkspaceModelConfiguration,
} from "./workspaceModelConfiguration";

import type { ModelConfigurationInput } from "./workspaceModelConfigurationStore";

const noStore = { "cache-control": "no-store" };

const failedCondition = () =>
  new HttpError(412, "precondition_failed", "The configuration changed. Reload it before trying again.");

const missingCondition = () => new HttpError(428, "precondition_required", "A configuration precondition is required.");

export async function handleWorkspaceModelConfiguration(input: {
  delegation?: DelegatedProductAccess;
  request: Request;
  workspaceId: string;
  test: boolean;
  auth: LocalAuth;
  workspaceControl: LocalWorkspaceControl;
  access: LocalWorkspaceProductDataAccess;
  stateDirectory: string;
  liveUpdateHub?: LocalLiveUpdateHub;
  /** Runs after a committed save or clear, before clients are told to reload. */
  onModelConfigurationChanged?: (workspaceId: string) => void;
}): Promise<Response> {
  const { request, workspaceId, auth, workspaceControl } = input;

  try {
    const { workspace, assertAuthorized } = await authorizeWorkspaceUser({ ...input, auth, workspaceControl });
    const canManage = workspace.role === "owner" || workspace.role === "admin";

    if ((input.test || request.method !== "GET") && !canManage)
      throw new HttpError(
        403,
        "insufficient_workspace_role",
        "Only Workspace owners and admins can manage model configuration.",
      );
    const allowed = input.test ? ["POST"] : ["GET", "PUT", "DELETE"];

    if (!allowed.includes(request.method))
      return errorResponse(405, "method_not_allowed", "Method not allowed", { ...noStore, allow: allowed.join(", ") });

    return await input.access.run(
      { workspaceId, mode: request.method === "PUT" ? "create" : "existing" },
      async ({ store }) => {
        await assertAuthorized();

        if (store) await input.delegation?.assertCurrent?.(store);
        const configuration = store?.postgresModelConfiguration;
        const read = () => configuration?.get() ?? null;

        const vault = createWorkspaceCredentialVault();

        const represent = (record: StoredWorkspaceModelConfiguration | null, status = 200) => {
          const headers = new Headers(noStore);

          if (record && canManage) headers.set("etag", modelConfigurationETag(record.revision));

          return Response.json(publicModelConfiguration(record, workspaceId, canManage, vault), { status, headers });
        };

        if (request.method === "GET") return represent(await read());
        const ifMatch = request.headers.get("if-match");
        const ifNoneMatch = request.headers.get("if-none-match");

        if (request.method === "DELETE") {
          if (!ifMatch && !ifNoneMatch) throw missingCondition();
          const current = await read();

          if (!current || ifNoneMatch || ifMatch !== modelConfigurationETag(current.revision)) throw failedCondition();

          if (store) await input.delegation?.assertCurrent?.(store);

          const cleared = await configuration?.clear(current.revision, input.delegation?.receipt);

          if (!cleared) throw failedCondition();
          input.onModelConfigurationChanged?.(workspaceId);
          input.liveUpdateHub?.broadcastWorkspaceContextInvalidation({
            workspaceId,
            reason: "model_configuration_changed",
            occurredAt: new Date().toISOString(),
          });

          return new Response(null, { status: 204, headers: noStore });
        }

        let body: JsonValue;

        try {
          body = parseJson(await request.text());
        } catch {
          throw new HttpError(
            400,
            "invalid_workspace_model_configuration",
            "Provide valid JSON for the Workspace model configuration.",
          );
        }

        const draft = validateWorkspaceModelDraft(body);
        await assertAuthorized();

        if (store) await input.delegation?.assertCurrent?.(store);

        if (input.test && draft.credential !== undefined) {
          return await testWorkspaceModelConnection(draft, draft.credential, request.signal);
        }

        const current = await read();

        if (!ifMatch && !ifNoneMatch) throw missingCondition();
        const creating = request.method === "PUT" && ifNoneMatch === "*" && !ifMatch;

        if (
          creating ? current !== null : !current || ifNoneMatch || ifMatch !== modelConfigurationETag(current.revision)
        )
          throw failedCondition();

        if (input.test) {
          if (!current) throw configurationMissing();

          return await testWorkspaceModelConnection(
            draft,
            vault.decrypt(workspaceId, current.credential_ciphertext),
            request.signal,
          );
        }

        if (!draft.credential && !current)
          throw new HttpError(
            400,
            "invalid_workspace_model_configuration",
            "A new configuration requires a credential.",
          );
        const { credential, ...fields } = draft;

        // Checking usability before preserving ciphertext keeps replacement-with-a-new-key and clear as repair paths.
        if (!credential) vault.decrypt(workspaceId, current!.credential_ciphertext);

        const update: ModelConfigurationInput = {
          expectedRevision: current?.revision ?? null,
          configuration: {
            ...fields,
            credential_ciphertext: credential ? vault.encrypt(workspaceId, credential) : current!.credential_ciphertext,
          },
          updatedAt: new Date().toISOString(),
        };

        if (store) await input.delegation?.assertCurrent?.(store);

        const saved = await configuration?.put(update, input.delegation?.receipt);

        if (!saved) throw failedCondition();
        input.onModelConfigurationChanged?.(workspaceId);
        input.liveUpdateHub?.broadcastWorkspaceContextInvalidation({
          workspaceId,
          reason: "model_configuration_changed",
          occurredAt: saved.updated_at,
        });

        return represent(saved, creating ? 201 : 200);
      },
    );
  } catch (error) {
    return workspaceSettingsErrorResponse(error);
  }
}

/** Tests each distinct configured model. Reports the first failing model’s role. */
export async function testWorkspaceModelConnection(
  draft: WorkspaceModelDraft,
  credential: string,
  signal?: AbortSignal,
): Promise<Response> {
  const models: Array<[role: "extraction" | "assistant" | "classification", model: string]> = [
    ["extraction", draft.model_name],
  ];

  if (draft.assistant_model && draft.assistant_model.model_name !== draft.model_name)
    models.push(["assistant", draft.assistant_model.model_name]);

  if (draft.classification_model && !models.some(([, model]) => model === draft.classification_model!.model_name))
    models.push(["classification", draft.classification_model.model_name]);

  for (const [role, model] of models) {
    const failure = await testModel(draft.gateway_url, model, role, credential, signal);

    if (failure) return failure;
  }

  return Response.json(
    { status: "passed", tested_models: models.map(([model_role, model_name]) => ({ model_role, model_name })) },
    { headers: noStore },
  );
}

async function testModel(
  gatewayUrl: string,
  model: string,
  model_role: string,
  credential: string,
  signal?: AbortSignal,
): Promise<Response | null> {
  const timeout = AbortSignal.timeout(30_000);

  const error = (status: number, code: string, message: string, gateway_status?: number) =>
    errorResponse(status, code, message, noStore, gateway_status === undefined ? { model_role } : { model_role, gateway_status });

  try {
    const response = await fetch(buildChatCompletionsUrl(gatewayUrl), {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with OK." }] }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });

    if (!response.ok) {
      await response.body?.cancel();

      if (response.status === 408 || response.status === 429 || response.status >= 500)
        return error(503, "model_gateway_test_unavailable", "The Model gateway is temporarily unavailable.");

      return error(422, "model_gateway_test_rejected", "The Model gateway rejected the test request.", response.status);
    }

    const body = await response.text();

    try {
      readRunResultContent(parseJson(body));
    } catch {
      if (timeout.aborted) return error(504, "model_gateway_test_timeout", "The Model gateway test timed out.");

      return error(
        502,
        "model_gateway_test_invalid_response",
        "The Model gateway returned no readable assistant response.",
      );
    }

    return null;
  } catch {
    return timeout.aborted
      ? error(504, "model_gateway_test_timeout", "The Model gateway test timed out.")
      : error(503, "model_gateway_test_unavailable", "The Model gateway is temporarily unavailable.");
  }
}
