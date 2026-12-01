import type { startLocalDeletionWorker } from "./localDeletionWorker";
import { bearerApiKey, errorResponse, HttpError, httpErrorResponse, toHttpError } from "./lib/http";
import {
  actorCanReadCosts,
  authorizeWorkspaceActor,
  type DelegatedProductAccess,
  type WorkspaceActor,
} from "./localActor";
import type { LocalAuth } from "./localAuth";
import type { LocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import type { LocalSourceFileStore } from "./sourceFileStore";
import type { WorkspaceSourceStorageResolver } from "./localSourceStorageDestinations";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import {
  LocalWorkspaceProductDataAccessError,
  type LocalWorkspaceProductDataAccess,
} from "./localWorkspaceProductDataAccess";
import type { LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import type { LocalWorkspaceProductStoreHandle } from "./localWorkspaceProductStoreRegistry";
import { isPostgresLockUnavailable } from "./postgresConnection";
import type { WorkspaceInvitationEmails } from "./workspaceInvitationEmails";

/** Everything a Workspace product route needs; present only when the app has local state and control. */
export type ProductServices = {
  documentDeletion?: Pick<ReturnType<typeof startLocalDeletionWorker>, "waitForDocument">;
  delegation?: DelegatedProductAccess;
  auth: LocalAuth;
  access: LocalWorkspaceProductDataAccess;
  operations: LocalWorkspaceProductOperations;
  sourceFileStore: LocalSourceFileStore;
  /** Where each Workspace's new originals go: installation storage or the Workspace's own bucket. */
  sourceStorage: WorkspaceSourceStorageResolver;
  sourceObjects: LocalRetainedSourceObjects | undefined;
  stateDirectory: string;
  workspaceControl: LocalWorkspaceControl;
  invitationEmails?: WorkspaceInvitationEmails;
};

export type AuthorizedWorkspace = {
  id: string;
  name: string;
  max_source_file_bytes: number | null;
  source_retention_disabled: boolean;
};

/** Authorizes the request, then runs `work` against its Workspace product store. */
export async function withAuthorizedProductStore(
  product: ProductServices,
  request: Request,
  work: (context: {
    store: LocalWorkspaceProductStoreHandle;
    signal: AbortSignal;
    workspace: AuthorizedWorkspace;
    assertAuthorized(): Promise<void>;
    /** Whether the caller may read costs now, by the Costs page rule. */
    canReadCosts(): Promise<boolean>;
  }) => Response | Promise<Response>,
  { sessionOnly = false }: { sessionOnly?: boolean } = {},
): Promise<Response> {
  // Frontend tools require session membership, even when a request also carries a valid API key.
  if (sessionOnly && request.headers.has("authorization")) {
    return errorResponse(403, "session_required", "This action requires a browser session.", {
      "cache-control": "no-store",
    });
  }

  const authorization = await authorizeLocalProductRequest(product, request);

  if ("response" in authorization) return authorization.response;
  const { workspace, actor } = authorization;

  return product.access
    .run({ workspaceId: workspace.id, mode: "create" }, async (context) => {
      const assertAuthorized = async () => {
        await authorizeWorkspaceActor({ actor, workspaceId: workspace.id, workspaceControl: product.workspaceControl, delegation: product.delegation });
        await product.delegation?.assertCurrent?.(context.store);
      };

      // Browser and API key authorization already ran before synchronous store
      // acquisition. Delegated calls also validate their operation in the store.
      if (product.delegation) await assertAuthorized();

      const canReadCosts = async () =>
        await actorCanReadCosts({
          actor,
          workspaceId: workspace.id,
          workspaceControl: product.workspaceControl,
          delegation: product.delegation,
        });

      return work({ ...context, workspace, assertAuthorized, canReadCosts });
    })
    .catch(workspaceProductDataAccessErrorResponse);
}

export async function authorizeLocalProductRequest(
  product: ProductServices,
  request: Request,
): Promise<{ workspace: AuthorizedWorkspace; actor: WorkspaceActor } | { response: Response }> {
  const { auth, workspaceControl, delegation } = product;

  if (delegation) {
    const workspace = await delegation.grants.authorize(delegation.actor, workspaceControl, delegation.scope);

    return { workspace, actor: delegation.actor };
  }

  const apiKey = bearerApiKey(request);
  const session = apiKey ? null : await auth.getSession(request);
  const workspaceId = request.headers.get("x-workspace-id")?.trim() || "";

  const workspace = apiKey
    ? await workspaceControl.authorizeApiKey({ apiKey })
    : session && workspaceId
      ? await workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId: session.id })
      : null;

  if (workspace && apiKey) return { workspace, actor: { kind: "api-key", apiKey } };

  if (workspace && session) return { workspace, actor: { kind: "browser", session } };

  return { response: apiKey || session ? forbidden() : unauthorized() };
}

export const unauthorized = () => errorResponse(401, "unauthorized", "Authentication required");

export const forbidden = () => errorResponse(403, "forbidden", "You do not have access to this workspace");

export function workspaceSettingsErrorResponse(cause: unknown): Response {
  const headers = { "cache-control": "no-store" };

  if (cause instanceof LocalWorkspaceProductDataAccessError) {
    if (cause.code === "unexpected") return httpErrorResponse(toHttpError(cause.cause), headers);

    return errorResponse(
      503,
      "workspace_product_store_unavailable",
      "Workspace product storage is temporarily unavailable.",
      headers,
    );
  }

  return httpErrorResponse(toHttpError(cause), headers);
}

export function workspaceProductDataAccessErrorResponse(cause: unknown): Response {
  if (cause instanceof HttpError) return httpErrorResponse(cause);

  if (isPostgresLockUnavailable(cause)) {
    return errorResponse(503, "workspace_product_store_busy", "Workspace product storage is busy. Please try again.", {
      "cache-control": "no-store", "retry-after": "1",
    });
  }

  if (!(cause instanceof LocalWorkspaceProductDataAccessError)) throw cause;

  if (cause.code === "unexpected" && cause.cause instanceof HttpError) {
    return httpErrorResponse(cause.cause);
  }

  const retryable = { "cache-control": "no-store", "retry-after": "1" };

  switch (cause.code) {
    case "capacity_exhausted":
      return errorResponse(
        503,
        "local_product_store_capacity_unavailable",
        "Local Workspace product-store capacity is temporarily full",
        retryable,
      );
    case "store_unavailable":
      return errorResponse(
        503,
        "local_product_store_unavailable",
        "Local Workspace product storage is unavailable.",
        retryable,
      );
    case "workspace_invalidated":
      return errorResponse(409, "workspace_deleting", "Workspace deletion is in progress");
    case "workspace_deleting":
    case "job_deleting":
      return errorResponse(409, cause.code, cause.message);
    default:
      return errorResponse(500, "internal_error", "Unexpected server error");
  }
}
