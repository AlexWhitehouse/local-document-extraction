import { vi } from "vitest";

export function templateControllerProps(request) {
  return {
    request,
    workspaceId: "workspace_a",
    sessionId: "session_a",
    hasApiAccess: true,
    activePage: "templates",
    showActionToast: vi.fn(),
    onActivePageChange: vi.fn(),
  };
}
