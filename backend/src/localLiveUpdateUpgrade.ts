import type { LocalAuth } from "./localAuth";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import { localRequestOriginFailure } from "./localRequestOrigin";
import { bearerApiKey, errorResponse } from "./lib/http";

export const LOCAL_LIVE_UPDATE_WEBSOCKET_POLICY = {
  backpressureLimit: 64 * 1024,
  closeOnBackpressureLimit: true,
  idleTimeout: 300,
  maxPayloadLength: 64,
  sendPings: true,
} as const;

type LocalLiveUpdateUpgradeServer = {
  upgrade(request: Request, options: { data: { workspaceId: string; isAuthorized: () => Promise<boolean> } }): boolean;
};

export async function upgradeLocalLiveUpdate({
  auth,
  request,
  server,
  workspaceControl,
}: {
  auth: Pick<LocalAuth, "getSession" | "isTrustedOrigin">;
  request: Request;
  server: LocalLiveUpdateUpgradeServer;
  workspaceControl: Pick<LocalWorkspaceControl, "getAcceptedWorkspaceContext">;
}): Promise<Response | undefined> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/v1\/workspaces\/([^/]+)\/live$/);

  if (!match) {
    return errorResponse(404, "not_found", "Route not found");
  }

  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Workspace live updates require GET");
  }

  if (bearerApiKey(request)) {
    return errorResponse(403, "unsupported_auth_mode", "Workspace API keys cannot open live updates");
  }

  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return errorResponse(400, "invalid_websocket_upgrade", "Expected WebSocket upgrade");
  }

  const session = await auth.getSession(request);

  if (!session) {
    return errorResponse(401, "unauthorized", "Authentication required");
  }

  const originFailure = localRequestOriginFailure(request, auth);

  if (originFailure) return originFailure;
  const workspaceId = decodeURIComponent(match[1] || "");
  const workspace = await workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId: session.id });

  if (!workspace) {
    return errorResponse(403, "forbidden", "You do not have access to this workspace");
  }

  const isAuthorized = async () =>
    (await session.isActive?.() ?? true) &&
    Boolean(await workspaceControl.getAcceptedWorkspaceContext({ workspaceId: workspace.id, userId: session.id }));

  if (server.upgrade(request, { data: { workspaceId: workspace.id, isAuthorized } })) {
    return undefined;
  }

  return errorResponse(500, "websocket_upgrade_failed", "WebSocket upgrade failed");
}
