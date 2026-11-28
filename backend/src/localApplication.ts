import { DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS } from "./localConfiguration";
import { DEFAULT_MAX_SOURCE_FILE_BYTES } from "../../shared/sourceFileTypes";
import { randomBytes } from "node:crypto";
import { isBoolean, isJsonObject, isString, parseJson, type JsonObject } from "../../shared/json";
import { handleJobRetry, handleJobSearch, handleSearchCatalog } from "./jobSearchHttp";
import { unmetAccountPasswordRequirements } from "../../shared/accountPasswordPolicy";
import { errorResponse, HttpError, httpErrorResponse, routeNotFound } from "./lib/http";
import { nowIso } from "./lib/ids";
import { boundLocalApiBody } from "./localApiBodyLimit";
import type { LocalAuth, LocalSession } from "./localAuth";
import type { LocalSourceStorageConfiguration } from "./localConfiguration";
import { handleDocumentProcessingRequest } from "./localDocumentProcessingHttp";
import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import type { LocalLiveUpdateHub } from "./localLiveUpdateHub";
import type { LocalProductAnalytics } from "./localProductAnalytics";
import {
  handleLocalDocumentSubmission,
  handleLocalJobExport,
  handleLocalJobRead,
  handleTemplateGeneration,
  handleTemplateRequest,
  handleTemplateTagRequest,
  sourceRetentionSettings,
} from "./localProductHttp";
import { forbidden, unauthorized, withAuthorizedProductStore, type ProductServices } from "./localProductHttpAccess";
import { localRequestOriginFailure } from "./localRequestOrigin";
import type { LocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import type { FetchApplication } from "./localRuntime";
import { handleRetainedSourceFileRead } from "./localSourceFileHttp";
import { createLocalSourceFileStore, type LocalSourceFileStore } from "./localSourceFileStore";
import {
  workspaceSourceStorageResolver,
  type LocalSourceStorageDestinations,
  type WorkspaceSourceStorageResolver,
} from "./localSourceStorageDestinations";
import { createLocalSubmissionAdmission } from "./localSubmissionAdmission";
import { handleTemplateAssistance, handleTemplateSuggestions } from "./localTemplateAssistance";
import { LocalWorkspaceControlError, type LocalWorkspaceControl } from "./localWorkspaceControl";
import { createLocalWorkspaceDeletion, type LocalWorkspaceDeletion } from "./localWorkspaceDeletion";
import { createLocalWorkspaceProductDataAccess } from "./localWorkspaceProductDataAccess";
import { createLocalWorkspaceProductOperations, type LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import type { LocalWorkspaceProductStore } from "./localWorkspaceProductStore";
import {
  createEphemeralLocalWorkspaceProductStoreRegistry,
  createLocalWorkspaceProductStoreRegistry,
  type LocalWorkspaceProductStoreRegistry,
} from "./localWorkspaceProductStoreRegistry";
import { createMcpApplication } from "./mcp/server";
import { handleSearchInterpretation } from "./searchInterpretationHttp";
import { handleWorkspaceCosts } from "./workspaceCostsHttp";
import { handleWorkspaceDocumentProcessingSettings } from "./workspaceDocumentProcessingHttp";
import { InvitationEmailRateLimitError, type WorkspaceInvitationEmails } from "./workspaceInvitationEmails";
import { handleWorkspaceModelConfiguration } from "./workspaceModelConfigurationHttp";
import type { WorkspaceSourceStorageHttp } from "./workspaceSourceStorageHttp";

const DEFAULT_JOB_PAGE_SIZE = 50;

const NO_SOURCE_STORAGE: LocalSourceStorageConfiguration = {
  provider: "none",
  originalRetentionEnabled: false,
  workspaceOverridesEnabled: false,
};

export function createLocalApplication({
  auth,
  diagnostics,
  evaluationDocuments,
  evaluations,
  jobPageSize = DEFAULT_JOB_PAGE_SIZE,
  maxSourceFileBytes = DEFAULT_MAX_SOURCE_FILE_BYTES,
  maxJsonRequestBytes = 1024 * 1024,
  modelGatewayRequestTimeoutMs = DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS,
  liveUpdateHub,
  onWorkspaceModelConfigurationChanged,
  productAnalytics,
  productStoreFactory,
  productStoreRegistry,
  scheduleQueuedJob = async () => {},
  sourceFileStore,
  sourceStorage = NO_SOURCE_STORAGE,
  sourceStorageDestinations,
  sourceStorageControl,
  sourceObjects,
  stateDirectory,
  workspaceControl,
  invitationEmails,
  workspaceDeletion,
  workspaceProductOperations,
  submissionAdmission,
}: {
  evaluations?: { handle(request: Request): Promise<Response> };
  /** The session-only Evaluation library; it applies its own origin, body and no-store rules. */
  evaluationDocuments?: { handle(request: Request): Promise<Response> };
  auth?: LocalAuth;
  diagnostics?: () => JsonObject | Promise<JsonObject>;
  jobPageSize?: number;
  maxSourceFileBytes?: number;
  maxJsonRequestBytes?: number;
  modelGatewayRequestTimeoutMs?: number;
  liveUpdateHub?: LocalLiveUpdateHub;
  /** Runs after a Workspace model configuration save or clear commits. */
  onWorkspaceModelConfigurationChanged?: (workspaceId: string) => void;
  productAnalytics?: LocalProductAnalytics;
  productStoreFactory?: (input: { stateDirectory: string; workspaceId: string }) => LocalWorkspaceProductStore;
  productStoreRegistry?: LocalWorkspaceProductStoreRegistry;
  scheduleQueuedJob?: (job: LocalQueuedExtractionJob) => void | Promise<void>;
  sourceFileStore?: LocalSourceFileStore;
  /** The installation's storage; Workspaces with their own bucket override it for new uploads. */
  sourceStorage?: LocalSourceStorageConfiguration;
  sourceStorageDestinations?: Pick<LocalSourceStorageDestinations, "current">;
  /** Owner/admin routes for a Workspace's own bucket; absent, those routes are not found. */
  sourceStorageControl?: WorkspaceSourceStorageHttp;
  sourceObjects?: LocalRetainedSourceObjects;
  stateDirectory?: string;
  workspaceControl?: LocalWorkspaceControl;
  invitationEmails?: WorkspaceInvitationEmails;
  workspaceDeletion?: LocalWorkspaceDeletion;
  workspaceProductOperations?: LocalWorkspaceProductOperations;
  submissionAdmission?: Pick<ReturnType<typeof createLocalSubmissionAdmission>, "run">;
} = {}): FetchApplication {
  const localJobPageSize = Number.isSafeInteger(jobPageSize) && jobPageSize > 0 ? jobPageSize : DEFAULT_JOB_PAGE_SIZE;
  const jobCursorSecret = randomBytes(32);
  const workspaceSourceStorage = workspaceSourceStorageResolver(sourceStorage, sourceStorageDestinations);
  let product: ProductServices | null = null;
  let localWorkspaceDeletion = workspaceDeletion ?? null;

  if (stateDirectory && workspaceControl) {
    // The fetch handler has no shutdown hook. Inject an owned registry for idle stores and background cost updates.
    const registry =
      productStoreRegistry ??
      (productStoreFactory
        ? createEphemeralLocalWorkspaceProductStoreRegistry({ stateDirectory, createStore: productStoreFactory })
        : createLocalWorkspaceProductStoreRegistry({ stateDirectory, retainIdleStores: false }));

    const operations = workspaceProductOperations ?? createLocalWorkspaceProductOperations();
    const files = sourceFileStore ?? createLocalSourceFileStore({ stateDirectory });
    localWorkspaceDeletion ??= createLocalWorkspaceDeletion({
      sourceFileStore: files,
      stateDirectory,
      workspaceControl,
      workspaceProductOperations: operations,
      productStoreRegistry: registry,
      sourceObjectManifest: sourceObjects?.manifest,
      onWorkspaceAccessRevoked: liveUpdateHub?.broadcastWorkspaceContextInvalidation,
    });

    if (auth) {
      product = {
        auth,
        access: createLocalWorkspaceProductDataAccess({ registry, operations }),
        operations,
        sourceFileStore: files,
        sourceStorage: workspaceSourceStorage,
        sourceObjects,
        stateDirectory,
        workspaceControl,
      };

      if (invitationEmails) product.invitationEmails = invitationEmails;
    }
  }

  const mcpApplication = product && auth?.mcp ? createMcpApplication({ product, authorization: auth.mcp, runtime: {
    maxSourceFileBytes, modelGatewayRequestTimeoutMs, scheduleQueuedJob, liveUpdateHub, onWorkspaceModelConfigurationChanged,
    workspaceDeletion: localWorkspaceDeletion, admission: submissionAdmission ?? createLocalSubmissionAdmission(),
  } }) : null;

  return async (request) => {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/mcp" || pathname.startsWith("/v1/mcp/")) {
      return mcpApplication ? mcpApplication(request) : errorResponse(404, "mcp_disabled", "Connected apps are turned off for this installation.");
    }

    if (pathname.startsWith("/.well-known/")) return auth ? auth.handler(request) : routeNotFound();

    if (
      evaluationDocuments &&
      (pathname === "/v1/evaluations/documents" || pathname.startsWith("/v1/evaluations/documents/"))
    ) {
      return evaluationDocuments.handle(request);
    }

    if (
      pathname.startsWith("/v1/") &&
      request.headers.has("cookie") &&
      !["GET", "HEAD", "OPTIONS"].includes(request.method)
    ) {
      const rejection = localRequestOriginFailure(request, auth);

      if (rejection) {
        if (pathname.startsWith("/v1/templates/assist")) rejection.headers.set("cache-control", "no-store");

        return rejection;
      }
    }

    if (pathname.startsWith("/v1/evaluations/") && evaluations) return evaluations.handle(request);

    // Document uploads are streamed and bounded by their own multipart limits.
    if (
      request.body &&
      !(
        request.method === "POST" &&
        ["/v1/extract", "/v1/templates/generate", "/v1/templates/assist"].includes(pathname)
      )
    ) {
      try {
        request = await boundLocalApiBody(request, maxJsonRequestBytes);
      } catch (error) {
        return error instanceof HttpError
          ? httpErrorResponse(error)
          : errorResponse(400, "invalid_request_body", "Could not read the request body");
      }
    }

    if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) {
      if (!auth)
        return errorResponse(503, "local_auth_unavailable", "Local authentication has not finished initializing.");

      return (await passwordPolicyFailure(request, url)) ?? auth.handler(request);
    }

    if (request.method === "GET" && pathname === "/v1/health") {
      type HealthResponse = { ok: true; service: string; diagnostics?: JsonObject };

      const health: HealthResponse = { ok: true, service: "document-extraction-api" };

      if (diagnostics) health.diagnostics = await diagnostics();

      return Response.json(health);
    }

    const costsMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/costs\/(overview|documents|export)(?:\/([^/]+))?$/);

    if (costsMatch && (!costsMatch[3] || costsMatch[2] === "documents")) {
      if (!product) return productStoreUnavailable();

      return handleWorkspaceCosts({
        request,
        workspaceId: decodeURIComponent(costsMatch[1]!),
        resource: costsMatch[2]!,
        documentId: costsMatch[3] ? decodeURIComponent(costsMatch[3]) : undefined,
        auth: product.auth,
        workspaceControl: product.workspaceControl,
        access: product.access,
      });
    }

    const processingSettingsMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/document-processing-settings$/);

    if (processingSettingsMatch) {
      if (!product) return productStoreUnavailable();

      return handleWorkspaceDocumentProcessingSettings({
        request,
        workspaceId: decodeURIComponent(processingSettingsMatch[1]!),
        auth: product.auth,
        workspaceControl: product.workspaceControl,
        access: product.access,
      });
    }

    if (pathname === "/v1/document-processing-settings" && request.method === "GET") {
      if (!product) return productStoreUnavailable();

      return withAuthorizedProductStore(product, request, ({ store }) =>
        Response.json(store.getDocumentProcessingSettings(), { headers: { "cache-control": "no-store" } }),
      );
    }

    if (
      pathname === "/v1/packets" ||
      pathname.startsWith("/v1/packets/") ||
      /^\/v1\/jobs\/[^/]+\/template$/.test(pathname)
    ) {
      if (!product) return productStoreUnavailable();

      return handleDocumentProcessingRequest({ product, request, scheduleQueuedJob, liveUpdateHub });
    }

    const modelConfigurationMatch = pathname.match(/^\/v1\/workspaces\/([^/]+)\/model-configuration(\/test)?$/);

    if (modelConfigurationMatch) {
      if (!product) return productStoreUnavailable();

      return handleWorkspaceModelConfiguration({
        request,
        workspaceId: decodeURIComponent(modelConfigurationMatch[1]!),
        test: Boolean(modelConfigurationMatch[2]),
        auth: product.auth,
        workspaceControl: product.workspaceControl,
        stateDirectory: product.stateDirectory,
        access: product.access,
        liveUpdateHub,
        onModelConfigurationChanged: onWorkspaceModelConfigurationChanged,
      });
    }

    if (
      ["/v1/invitations", "/v1/workspaces"].some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
    ) {
      if (!auth || !workspaceControl) {
        return errorResponse(
          503,
          "local_control_unavailable",
          "Local Workspace control has not finished initializing.",
        );
      }

      const session = await auth.getSession(request);

      if (!session) return unauthorized();

      try {
        return await handleControlRequest(
          request,
          pathname,
          session,
          workspaceControl,
          localWorkspaceDeletion,
          workspaceSourceStorage,
          sourceStorageControl,
          liveUpdateHub,
          invitationEmails,
        );
      } catch (error) {
        return workspaceErrorResponse(error);
      }
    }

    if (request.method === "POST" && pathname === "/v1/templates/generate") {
      if (!product) return productStoreUnavailable();

      return handleTemplateGeneration({ product, request, maxSourceFileBytes, modelGatewayRequestTimeoutMs });
    }

    if (request.method === "POST" && pathname === "/v1/templates/assist/suggestions") {
      if (!product) {
        const unavailable = productStoreUnavailable();
        unavailable.headers.set("cache-control", "no-store");

        return unavailable;
      }

      return handleTemplateSuggestions({ product, request, modelGatewayRequestTimeoutMs });
    }

    if (request.method === "POST" && pathname === "/v1/search/interpret") {
      if (!product) {
        const unavailable = productStoreUnavailable();
        unavailable.headers.set("cache-control", "no-store");

        return unavailable;
      }

      return handleSearchInterpretation({ product, request, modelGatewayRequestTimeoutMs });
    }

    const assistanceEvidenceMatch = pathname.match(/^\/v1\/templates\/assist\/evidence(?:\/([^/]+))?$/);

    if (
      (request.method === "POST" && pathname === "/v1/templates/assist") ||
      (request.method === "GET" && assistanceEvidenceMatch)
    ) {
      if (!product) {
        const unavailable = productStoreUnavailable();
        unavailable.headers.set("cache-control", "no-store");

        return unavailable;
      }

      return handleTemplateAssistance({
        product,
        request,
        maxSourceFileBytes,
        modelGatewayRequestTimeoutMs,
        evidenceJobId: assistanceEvidenceMatch?.[1] ? decodeURIComponent(assistanceEvidenceMatch[1]) : undefined,
      });
    }

    const templateTagMatch = pathname.match(/^\/v1\/template-tags(?:\/([^/]+))?$/);

    if (templateTagMatch) {
      if (!product) return productStoreUnavailable();

      return handleTemplateTagRequest({
        product,
        request,
        tagId: templateTagMatch[1] ? decodeURIComponent(templateTagMatch[1]) : "",
      });
    }

    const templateMatch = pathname.match(/^\/v1\/templates(?:\/([^/]+))?$/);

    if (templateMatch) {
      if (!product) return productStoreUnavailable();

      return handleTemplateRequest({
        product,
        productAnalytics,
        request,
        templateId: templateMatch[1] ? decodeURIComponent(templateMatch[1]) : "",
      });
    }

    if (request.method === "POST" && pathname === "/v1/extract") {
      if (!product) return productStoreUnavailable();

      return handleLocalDocumentSubmission({
        product,
        maxSourceFileBytes,
        liveUpdateHub,
        productAnalytics,
        request,
        scheduleQueuedJob,
      });
    }

    if (request.method === "POST" && pathname === "/v1/jobs/export") {
      if (!product) return productStoreUnavailable();

      return handleLocalJobExport(product, request);
    }

    if (request.method === "POST" && pathname === "/v1/jobs/search") {
      if (!product) return productStoreUnavailable();

      return handleJobSearch({ product, request, jobCursorSecret });
    }

    if (request.method === "POST" && pathname === "/v1/jobs/retry") {
      if (!product) return productStoreUnavailable();

      return handleJobRetry({ product, request, scheduleQueuedJob, liveUpdateHub });
    }

    if (request.method === "GET" && pathname === "/v1/search/catalog") {
      if (!product) return productStoreUnavailable();

      return handleSearchCatalog({ product, request });
    }

    if (request.method === "GET" && pathname === "/v1/jobs/filter-options") {
      if (!product) return productStoreUnavailable();

      return withAuthorizedProductStore(product, request, ({ store }) =>
        Response.json({ available_models: store.listExtractionJobModels() }),
      );
    }

    const sourceMatch = pathname.match(/^\/v1\/jobs\/([^/]+)\/source$/);

    if ((request.method === "GET" || request.method === "HEAD") && sourceMatch) {
      if (!product) return productStoreUnavailable();

      return handleRetainedSourceFileRead({ product, jobId: decodeURIComponent(sourceMatch[1]!), request });
    }

    const jobMatch = pathname.match(/^\/v1\/jobs(?:\/([^/]+))?$/);

    if ((request.method === "GET" || request.method === "DELETE") && jobMatch) {
      if (!product) return productStoreUnavailable();

      return handleLocalJobRead({
        product,
        jobId: jobMatch[1] ? decodeURIComponent(jobMatch[1]) : "",
        jobCursorSecret,
        jobPageSize: localJobPageSize,
        request,
      });
    }

    return routeNotFound();
  };
}

async function handleControlRequest(
  request: Request,
  pathname: string,
  session: LocalSession,
  workspaceControl: LocalWorkspaceControl,
  workspaceDeletion: LocalWorkspaceDeletion | null,
  sourceStorage: WorkspaceSourceStorageResolver,
  sourceStorageControl: WorkspaceSourceStorageHttp | undefined,
  liveUpdateHub?: LocalLiveUpdateHub,
  invitationEmails?: WorkspaceInvitationEmails,
): Promise<Response> {
  const { method } = request;

  if (pathname === "/v1/invitations") {
    return method === "GET"
      ? Response.json({ invitations: workspaceControl.listPendingInvitations({ email: session.email }) })
      : routeNotFound();
  }

  const invitationResponse = pathname.match(/^\/v1\/invitations\/([^/]+)\/(accept|decline)$/);

  if (invitationResponse && method === "POST") {
    const invitationId = decodeURIComponent(invitationResponse[1]!);

    return Response.json(
      invitationResponse[2] === "accept"
        ? workspaceControl.acceptInvitation({ invitationId, userId: session.id, userEmail: session.email })
        : workspaceControl.declineInvitation({ invitationId, userEmail: session.email }),
    );
  }

  if (pathname === "/v1/workspaces") {
    if (method === "GET") {
      return Response.json({
        can_create_workspaces: workspaceControl.canCreateWorkspaces(session.id),
        workspaces: workspaceControl.listAcceptedWorkspaces({ userId: session.id, userName: session.name }),
      });
    }

    if (method === "POST") {
      const { name } = await readJsonObject(request);

      if (name !== undefined && (!isString(name) || !name.trim())) return invalidName();

      const input: Parameters<LocalWorkspaceControl["createWorkspace"]>[0] = { userId: session.id };

      if (isString(name)) input.name = name;

      return Response.json(workspaceControl.createWorkspace(input), { status: 201 });
    }

    return routeNotFound();
  }

  const match = pathname.match(/^\/v1\/workspaces\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/);

  if (!match) return routeNotFound();
  const workspaceId = decodeURIComponent(match[1]!);
  const [resource, resourceId] = [match[2], match[3] === undefined ? undefined : decodeURIComponent(match[3])];
  const userId = session.id;

  switch ([method, resource, resourceId === undefined ? undefined : ":id"].filter(Boolean).join(" ")) {
    case "GET context": {
      const workspace = workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId });

      return workspace ? Response.json({ workspace }) : forbidden();
    }

    case "POST api-key":
      return Response.json(workspaceControl.rotateApiKey({ workspaceId, userId }));
    case "GET users":
      return Response.json({ users: workspaceControl.listWorkspaceUsers({ workspaceId, userId }) });
    case "POST users :id": {
      const { action } = await readJsonObject(request);

      const result = workspaceControl.applyWorkspaceMemberAction({
        workspaceId,
        actorUserId: userId,
        targetUserId: resourceId!,
        action: isString(action) ? action : "",
      });

      // Open tabs refresh their Workspace context, so a changed role applies without a reload.
      // A removed member's socket fails its access check and closes instead.
      liveUpdateHub?.broadcastWorkspaceContextInvalidation({
        workspaceId,
        reason: "workspace_membership_changed",
        occurredAt: nowIso(),
      });

      return Response.json(result);
    }

    case "POST leave":
      return Response.json(workspaceControl.leaveWorkspace({ workspaceId, userId, userName: session.name }));
    case "GET invitations":
      return Response.json({ invitations: workspaceControl.listWorkspaceInvitations({ workspaceId, userId }) });
    case "POST invitations": {
      const { email, role } = await readJsonObject(request);

      if (!isString(email) || !email.trim())
        return errorResponse(400, "invalid_email", "email must be a non-empty string");

      const invitation: Parameters<LocalWorkspaceControl["createInvitation"]>[0] = {
        workspaceId,
        inviterUserId: userId,
        email,
      };

      if (isString(role)) invitation.role = role;

      return Response.json(invitationEmails ? await invitationEmails.create(invitation) : workspaceControl.createInvitation(invitation), { status: 201 });
    }

    case "POST invitations :id": {
      const body = await readJsonObject(request);

      if (body.action !== "resend") return errorResponse(400, "invalid_action", "Unknown invitation action");

      if (!invitationEmails) return routeNotFound();

      return Response.json(await invitationEmails.resend({ workspaceId, invitationId: resourceId!, userId }));
    }

    case "DELETE invitations :id":
      return Response.json(workspaceControl.cancelInvitation({ workspaceId, invitationId: resourceId!, userId }));
    case "GET source-storage":
    case "PUT source-storage":
    case "DELETE source-storage":
    case "GET source-storage :id":
    case "POST source-storage :id":
    case "DELETE source-storage :id":
      if (!sourceStorageControl) return routeNotFound();

      if (resourceId === undefined)
        return sourceStorageControl.handle({ request, workspaceId, userId, resource: "settings" });

      if (resourceId === "move") return sourceStorageControl.handle({ request, workspaceId, userId, resource: "move" });

      if (resourceId !== "test" || method !== "POST") return routeNotFound();

      return sourceStorageControl.handle({ request, workspaceId, userId, resource: "test" });
    case "GET source-retention": {
      const workspace = workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId });

      return workspace ? Response.json(sourceRetentionSettings(sourceStorage, workspace)) : forbidden();
    }

    case "PUT source-retention": {
      const { disabled } = await readJsonObject(request);

      if (!isBoolean(disabled)) return errorResponse(400, "invalid_source_retention", "disabled must be true or false");

      if (disabled === false && sourceStorage(workspaceId).provider === "none") {
        return errorResponse(
          409,
          "source_storage_not_configured",
          "This installation has no storage configured for original documents",
        );
      }

      workspaceControl.setWorkspaceSourceRetention({ workspaceId, userId, disabled });
      const workspace = workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId });

      return workspace ? Response.json(sourceRetentionSettings(sourceStorage, workspace)) : forbidden();
    }

    case "PATCH": {
      const { name } = await readJsonObject(request);

      if (!isString(name) || !name.trim()) return invalidName();

      return Response.json(workspaceControl.renameWorkspace({ workspaceId, userId, name: name.trim() }));
    }

    case "DELETE":
      if (!workspaceDeletion) return productStoreUnavailable();
      await workspaceDeletion.deleteWorkspace({ workspaceId, userId });

      return Response.json({ ok: true, workspace_id: workspaceId });
    default:
      return routeNotFound();
  }
}

async function readJsonObject(request: Request): Promise<JsonObject> {
  try {
    const value = parseJson(await request.text());

    return isJsonObject(value) ? value : {};
  } catch {
    return {};
  }
}

/** Better Auth only enforces a minimum length; the product requires the full complexity policy. */
async function passwordPolicyFailure(request: Request, url: URL): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const path = decodeURIComponent(url.pathname).replace(/\/+$/, "");

  const passwordField =
    path === "/api/auth/sign-up/email"
      ? "password"
      : ["/api/auth/reset-password", "/api/auth/change-password"].includes(path)
        ? "newPassword"
        : null;

  if (!passwordField) return null;

  const body = await readJsonObject(request.clone());
  const password = body[passwordField];

  if (!isString(password) || unmetAccountPasswordRequirements(password).length === 0) return null;

  return errorResponse(400, "password_policy_not_met", "Password must meet all complexity requirements.");
}

const invalidName = () => errorResponse(400, "invalid_name", "name must be a non-empty string");

const productStoreUnavailable = () =>
  errorResponse(
    503,
    "local_product_store_unavailable",
    "Local Workspace product storage has not finished initializing.",
  );

function workspaceErrorResponse(cause: unknown): Response {
  if (cause instanceof InvitationEmailRateLimitError) return Response.json({ error: { code: "invitation_email_rate_limited", message: cause.message, retry_after_seconds: cause.retryAfterSeconds } }, { status: 429, headers: cause.retryAfterSeconds === null ? {} : { "Retry-After": String(cause.retryAfterSeconds) } });

  if (!(cause instanceof LocalWorkspaceControlError))
    return errorResponse(500, "internal_error", "Unexpected server error");

  const status =
    cause.code === "last_workspace" || cause.code === "invite_exists" ? 409 : cause.code === "not_found" ? 404 : 403;

  return errorResponse(status, cause.code, cause.message);
}
