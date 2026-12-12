import { act, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceController } from "./useWorkspaceController";

const workspaces = [
  { id: "workspace_a", name: "Workspace A", role: "owner" },
  { id: "workspace_b", name: "Workspace B", role: "owner" },
];

function deferred() {
  let resolve, reject;

  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });

  return { promise, resolve, reject };
}

function setup(contextRequest, issueRequest, availableWorkspaces = workspaces) {
  const coreRequest = vi.fn(async (path) => {
    if (path.endsWith("/context")) return contextRequest.promise;

    if (path.endsWith("/api-key")) return issueRequest.promise;

    if (path === "/workspaces") return { workspaces: availableWorkspaces };

    return { invitations: [], users: [] };
  });

  const props = {
    coreRequest,
    hasSession: true,
    sessionUserId: "user_1",
    sessionId: "session_1",
    showActionToast: vi.fn(),
    onActivePageChange: vi.fn(),
    onClearWorkspaceScopedData: vi.fn(),
  };

  return { ...renderHook((value) => useWorkspaceController(value), { initialProps: props }), props, coreRequest };
}

describe("workspace refresh scope", () => {
  beforeEach(() => window.localStorage.clear());

  it("preserves a name draft edited while Workspace metadata is loading", async () => {
    const pending = deferred();
    const { result } = setup(pending);
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    let refresh;
    act(() => {
      refresh = result.current.actions.refreshSelectedWorkspaceContext();
    });
    act(() => result.current.acceptedPage.onWorkspaceNameChange("Unsaved name"));
    await act(async () => {
      pending.resolve({ workspace: { ...workspaces[0], name: "Server name" } });
      await refresh;
    });

    expect(result.current.toolbar.workspaceName).toBe("Server name");
    expect(result.current.acceptedPage.workspaceName).toBe("Unsaved name");
    expect(result.current.acceptedPage.isWorkspaceNameDirty).toBe(true);
    expect(JSON.parse(window.localStorage.getItem("documentextraction.workspace.v1")).workspaceName).toBe("Server name");
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    expect(result.current.acceptedPage.workspaceName).toBe("Workspace B");
    expect(result.current.acceptedPage.isWorkspaceNameDirty).toBe(false);
  });

  it("updates an unedited name when the Workspace metadata changes", async () => {
    const { result } = setup({ promise: Promise.resolve({ workspace: { ...workspaces[0], name: "Server name" } }) });
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));

    await act(() => result.current.actions.refreshSelectedWorkspaceContext());

    expect(result.current.acceptedPage.workspaceName).toBe("Server name");
    expect(result.current.acceptedPage.isWorkspaceNameDirty).toBe(false);
  });

  it.each(["success", "forbidden"])("ignores a delayed %s after switching away and back", async (outcome) => {
    const pending = deferred();
    const { result, coreRequest } = setup(pending);
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    let refresh;
    act(() => {
      refresh = result.current.actions.refreshSelectedWorkspaceContext();
    });
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[0]));
    const callsBeforeResponse = coreRequest.mock.calls.length;
    await act(async () => {
      if (outcome === "success") pending.resolve({ workspace: { ...workspaces[0], name: "Stale name" } });
      else pending.reject(Object.assign(new Error("Removed"), { status: 403 }));
      await refresh;
    });
    expect(result.current.context.workspaceName).toBe("Workspace A");
    expect(coreRequest.mock.calls.length).toBe(callsBeforeResponse);
  });

  it("does not restore context after logout", async () => {
    const pending = deferred();
    const { result, rerender, props } = setup(pending);
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    let refresh;
    act(() => {
      refresh = result.current.actions.refreshSelectedWorkspaceContext();
    });
    act(() => result.current.actions.clearSessionWorkspaceData());
    rerender({ ...props, hasSession: false, sessionId: "", sessionUserId: "" });
    await act(async () => {
      pending.resolve({ workspace: workspaces[0] });
      await refresh;
    });
    expect(result.current.context.workspaceId).toBe("");
    expect(result.current.context.availableWorkspaces).toEqual([]);
  });

  it("discards a refresh from a previous session even for the same user and workspace", async () => {
    const pending = deferred();
    const { result, rerender, props } = setup(pending);
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    let refresh;
    act(() => {
      refresh = result.current.actions.refreshSelectedWorkspaceContext();
    });
    rerender({ ...props, sessionId: "session_2" });
    await waitFor(() => expect(result.current.context.isWorkspaceContextLoading).toBe(false));
    await act(async () => {
      pending.resolve({ workspace: { ...workspaces[0], name: "Old session" } });
      await refresh;
    });
    expect(result.current.context.workspaceName).toBe("Workspace A");
  });

  it("discards a delayed refresh when the Workspace controller unmounts after route canonicalization", async () => {
    const pending = deferred();
    const { result, rerender, props, unmount } = setup(pending);
    await waitFor(() => expect(result.current.context.hasApiAccess).toBe(true));
    rerender({ ...props, requestedWorkspaceId: "workspace_a" });

    const refresh = result.current.actions.refreshSelectedWorkspaceContext();
    unmount();
    pending.resolve({ workspace: workspaces[0] });

    expect(await refresh).toBeNull();
  });
});

describe("one-time Workspace API keys", () => {
  const issuedKey = { workspace_id: "workspace_a", api_key: "one-time-key" };

  beforeEach(() => window.localStorage.clear());

  it("keeps an issued key across a same-Workspace metadata refresh", async () => {
    const { result } = setup(
      { promise: Promise.resolve({ workspace: { ...workspaces[0], name: "Server name", has_api_key: true } }) },
      { promise: Promise.resolve(issuedKey) },
    );

    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    await act(() => result.current.acceptedPage.onRefreshApiKey());
    expect(result.current.acceptedPage.apiKey).toBe(issuedKey.api_key);

    await act(() => result.current.actions.refreshSelectedWorkspaceContext());

    expect(result.current.toolbar.workspaceName).toBe("Server name");
    expect(result.current.acceptedPage.apiKey).toBe(issuedKey.api_key);
    act(() => result.current.actions.dismissApiKey());
    expect(result.current.acceptedPage.apiKey).toBe("");
  });

  it.each(["Workspace", "session"])("clears an already issued key when the %s changes", async (scope) => {
    const { result, props, rerender } = setup(null, { promise: Promise.resolve(issuedKey) });
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    await act(() => result.current.acceptedPage.onRefreshApiKey());
    expect(result.current.acceptedPage.apiKey).toBe(issuedKey.api_key);

    if (scope === "session") rerender({ ...props, sessionId: "session_2" });
    else act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));

    expect(result.current.acceptedPage.apiKey).toBe("");
    await waitFor(() => expect(result.current.context.hasApiAccess).toBe(true));
    expect(result.current.acceptedPage.apiKey).toBe("");
  });

  it.each(["success", "failure"])("ignores a delayed issuance %s after switching Workspace", async (outcome) => {
    const pending = deferred();
    const { result, props } = setup(null, pending);
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    let issuance;
    act(() => {
      issuance = result.current.acceptedPage.onRefreshApiKey();
    });
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    await act(async () => {
      if (outcome === "success") pending.resolve(issuedKey);
      else pending.reject(new Error("Key issuance failed"));
      await issuance;
    });

    expect(result.current.context.workspaceId).toBe("workspace_b");
    expect(result.current.acceptedPage.apiKey).toBe("");
    expect(props.showActionToast).not.toHaveBeenCalled();
  });

  it("ignores delayed issuance from a previous session in the same Workspace", async () => {
    const pending = deferred();
    const { result, rerender, props } = setup(null, pending);
    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    let issuance;
    act(() => {
      issuance = result.current.acceptedPage.onRefreshApiKey();
    });
    rerender({ ...props, sessionId: "session_2" });
    await waitFor(() => expect(result.current.context.hasApiAccess).toBe(true));
    await act(async () => {
      pending.resolve(issuedKey);
      await issuance;
    });

    expect(result.current.acceptedPage.apiKey).toBe("");
    expect(result.current.acceptedPage.workspaceApiKeyActionLabel).toBe("Generate API key");
    expect(props.showActionToast).not.toHaveBeenCalled();
  });

  it("does not rotate a different Workspace when an old confirmation is accepted", async () => {
    const { result, coreRequest } = setup(null, { promise: Promise.resolve(issuedKey) }, [
      { ...workspaces[0], has_api_key: true },
      workspaces[1],
    ]);

    await waitFor(() => expect(result.current.acceptedPage.workspaceApiKeyActionLabel).toBe("Rotate API key"));
    act(() => {
      void result.current.acceptedPage.onRefreshApiKey();
    });
    const confirm = await screen.findByRole("button", { name: "Rotate key" });
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    await userEvent.click(confirm);

    expect(coreRequest.mock.calls.some(([path]) => path.endsWith("/api-key"))).toBe(false);
  });
});

describe("workspace creation permission", () => {
  beforeEach(() => window.localStorage.clear());

  function renderWith(workspaceList) {
    const coreRequest = vi.fn(async (path) => (path === "/workspaces" ? workspaceList : { invitations: [], users: [] }));

    const props = {
      coreRequest,
      hasSession: true,
      sessionUserId: "user_1",
      sessionId: "session_1",
      showActionToast: vi.fn(),
      onActivePageChange: vi.fn(),
      onClearWorkspaceScopedData: vi.fn(),
    };

    return renderHook((value) => useWorkspaceController(value), { initialProps: props });
  }

  it("keeps a foreground create's forced navigation while background access recovery runs", async () => {
    const foreground = deferred();
    const onWorkspaceNavigation = vi.fn();
    const created = { id: "workspace_new", name: "New workspace", role: "owner" };

    const coreRequest = vi.fn(async (path, options) => {
      if (path === "/workspaces" && options.method === "POST") return { workspace_id: created.id, name: created.name };

      if (path === "/workspaces") return { workspaces };

      return { invitations: [], users: [] };
    });

    const { result } = renderHook(() => useWorkspaceController({
      coreRequest,
      hasSession: true,
      sessionUserId: "user_1",
      sessionId: "session_1",
      requestedWorkspaceId: "workspace_a",
      showActionToast: vi.fn(),
      onActivePageChange: vi.fn(),
      onClearWorkspaceScopedData: vi.fn(),
      onWorkspaceNavigation,
    }));

    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    coreRequest.mockImplementation(async (path, options) => {
      if (path === "/workspaces" && options.method === "POST") return { workspace_id: created.id, name: created.name };

      if (path === "/workspaces") return foreground.promise;

      return { invitations: [], users: [] };
    });
    let create;

    await act(async () => {
      create = result.current.toolbar.onCreateWorkspace();
    });
    await act(async () => {
      const background = result.current.actions.recoverForbiddenWorkspaceAccess({ background: true });

      foreground.resolve({ workspaces: [...workspaces, created] });
      await Promise.all([create, background]);
    });

    expect(onWorkspaceNavigation).toHaveBeenCalledWith(created.id, { force: true });
    expect(result.current.context.workspaceId).toBe(created.id);
  });

  it("allows creation when an older server doesn't say", async () => {
    const { result } = renderWith({ workspaces });

    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    expect(result.current.toolbar.canCreateWorkspace).toBe(true);
  });

  it("follows the server and resets on sign-out", async () => {
    const { result } = renderWith({ workspaces: [{ ...workspaces[0], role: "member" }], can_create_workspaces: false });

    await waitFor(() => expect(result.current.toolbar.canCreateWorkspace).toBe(false));
    expect(result.current.toolbar.workspacePrimaryAction.unavailableReason).toBe("You can't leave your only workspace.");

    act(() => result.current.actions.clearSessionWorkspaceData());
    expect(result.current.toolbar.canCreateWorkspace).toBe(true);
  });
});

describe("invite links", () => {
  beforeEach(() => window.localStorage.clear());

  function renderInvitationRoute({ email, sessionUserEmail = "ada@example.com", canCreateWorkspaces }) {
    const onWorkspaceNavigation = vi.fn();

    const coreRequest = vi.fn(async (path) =>
      path === "/workspaces"
        ? { workspaces: [{ id: "ws_invited", name: "Invited", role: "member" }], can_create_workspaces: canCreateWorkspaces }
        : { invitations: [], users: [] },
    );

    const { result } = renderHook(() =>
      useWorkspaceController({
        coreRequest,
        hasSession: true,
        sessionUserId: "user_1",
        sessionId: "session_1",
        sessionUserEmail,
        requestedInvitationId: "inv_1",
        requestedInvitationEmail: email,
        onWorkspaceNavigation,
        showActionToast: vi.fn(),
        onActivePageChange: vi.fn(),
        onClearWorkspaceScopedData: vi.fn(),
      }),
    );

    return { result, onWorkspaceNavigation };
  }

  it("opens the joined workspace when the invitation was accepted at first sign-in", async () => {
    const { result, onWorkspaceNavigation } = renderInvitationRoute({ email: "ADA@example.com", canCreateWorkspaces: false });

    await waitFor(() =>
      expect(onWorkspaceNavigation).toHaveBeenCalledWith("ws_invited", { force: true, replace: true }),
    );
    expect(result.current.context.unavailableRoute).toBe(false);
  });

  it.each([
    ["someone who can create workspaces", { email: "ada@example.com", canCreateWorkspaces: true }],
    ["a link for another address", { email: "grace@example.com", canCreateWorkspaces: false }],
  ])("reports the invitation unavailable for %s", async (_, route) => {
    const { result, onWorkspaceNavigation } = renderInvitationRoute(route);

    await waitFor(() => expect(result.current.context.unavailableRoute).toBe(true));
    expect(onWorkspaceNavigation).not.toHaveBeenCalled();
  });
});

describe("invitation emails", () => {
  beforeEach(() => window.localStorage.clear());

  const pending = {
    id: "inv_1",
    email: "grace@example.com",
    role: "member",
    status: "pending",
    invite_url: "https://studio.example.com/invitations/inv_1?email=grace%40example.com",
    expired: true,
    email_last_sent_at: "2026-01-01T00:00:00.000Z",
    email_resends_remaining: 3,
    email_resend_available_at: null,
    expires_at: "2026-01-08T00:00:00.000Z",
  };

  function renderOwner(handle, availableWorkspaces = [workspaces[0]]) {
    const showActionToast = vi.fn();

    const coreRequest = vi.fn(async (path, options = {}) => {
      const handled = await handle?.(path, options);

      if (handled !== undefined) return handled;

      if (path === "/workspaces") return { workspaces: availableWorkspaces };

      if (path === "/workspaces/workspace_a/invitations") return { invitations: [pending] };

      return { invitations: [], users: [] };
    });

    const view = renderHook(() =>
      useWorkspaceController({
        coreRequest,
        hasSession: true,
        sessionUserId: "user_1",
        sessionId: "session_1",
        showActionToast,
        onActivePageChange: vi.fn(),
        onClearWorkspaceScopedData: vi.fn(),
      }),
    );

    return { ...view, coreRequest, showActionToast };
  }

  it("keeps a new invitation's link and its email outcome until dismissed", async () => {
    const { result, showActionToast } = renderOwner((path, options) =>
      path === "/workspaces/workspace_a/invitations" && options.method === "POST"
        ? { ...pending, expired: false, email_delivery: { status: "failed" } }
        : undefined,
    );

    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toHaveLength(1));
    act(() => result.current.acceptedPage.onInviteEmailChange("grace@example.com"));
    await act(() => result.current.acceptedPage.onInviteUser());

    expect(showActionToast).toHaveBeenCalledWith("workspaceInvitation.create", "warning", {
      targetEmail: "grace@example.com",
      delivery: "failed",
    });
    expect(result.current.acceptedPage.createdInvitation).toEqual({
      email: "grace@example.com",
      inviteUrl: pending.invite_url,
      delivery: "failed",
    });

    act(() => result.current.actions.dismissCreatedInvitation());
    expect(result.current.acceptedPage.createdInvitation).toBeNull();
  });

  it("renews a resent invitation in place without reloading the list", async () => {
    const renewed = { ...pending, expired: false, expires_at: "2026-12-30T00:00:00.000Z", email_resends_remaining: 2 };

    const { result, coreRequest, showActionToast } = renderOwner((path, options) =>
      path === "/workspaces/workspace_a/invitations/inv_1" && options.method === "POST"
        ? { ...renewed, email_delivery: { status: "sent" } }
        : undefined,
    );

    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toHaveLength(1));
    const listCalls = coreRequest.mock.calls.filter(([path]) => path === "/workspaces/workspace_a/invitations").length;

    await act(() => result.current.acceptedPage.onResendWorkspaceInvitation(pending));

    expect(result.current.acceptedPage.workspaceInvitations).toEqual([renewed]);
    expect(showActionToast).toHaveBeenCalledWith("workspaceInvitation.resend", "success", {
      targetEmail: "grace@example.com",
      delivery: "sent",
    });
    expect(coreRequest.mock.calls.filter(([path]) => path === "/workspaces/workspace_a/invitations")).toHaveLength(
      listCalls,
    );
    expect(result.current.acceptedPage.resendingInvitationId).toBe("");
  });

  it("reloads the list when the invitation changed elsewhere", async () => {
    const { result, coreRequest, showActionToast } = renderOwner((path, options) =>
      path === "/workspaces/workspace_a/invitations/inv_1" && options.method === "POST"
        ? Promise.reject(Object.assign(new Error("gone"), { status: 404, code: "not_found" }))
        : undefined,
    );

    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toHaveLength(1));
    const listCalls = coreRequest.mock.calls.filter(([path]) => path === "/workspaces/workspace_a/invitations").length;

    await act(() => result.current.acceptedPage.onResendWorkspaceInvitation(pending));

    expect(showActionToast).toHaveBeenCalledWith(
      "workspaceInvitation.resend",
      "failure",
      expect.objectContaining({ targetEmail: "grace@example.com", error: expect.any(Error) }),
    );
    await waitFor(() =>
      expect(coreRequest.mock.calls.filter(([path]) => path === "/workspaces/workspace_a/invitations")).toHaveLength(
        listCalls + 1,
      ),
    );
  });

  const listCalls = (coreRequest, workspaceId, kind) =>
    coreRequest.mock.calls.filter(([path, options]) => path === `/workspaces/${workspaceId}/${kind}` && options.method === "GET");

  it.each(["success", "failure"])("ignores a delayed invitation list %s after switching Workspace", async (outcome) => {
    const response = deferred();
    const secondInvitation = { ...pending, id: "inv_2", email: "lin@example.com" };

    const { result, coreRequest } = renderOwner((path) => {
      if (path === "/workspaces/workspace_a/invitations") return response.promise;

      if (path === "/workspaces/workspace_b/invitations") return { invitations: [secondInvitation] };
    }, workspaces);

    await waitFor(() => expect(result.current.context.workspaceId).toBe("workspace_a"));
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([secondInvitation]));
    expect(listCalls(coreRequest, "workspace_a", "invitations")[0][1].signal.aborted).toBe(true);

    await act(async () => {
      if (outcome === "success") response.resolve({ invitations: [pending] });
      else response.reject(new Error("List failed"));
    });

    expect(result.current.context.workspaceId).toBe("workspace_b");
    expect(result.current.acceptedPage.workspaceInvitations).toEqual([secondInvitation]);
    expect(result.current.acceptedPage.workspaceInvitationsStatus).toBe("ready");
    expect(result.current.acceptedPage.workspaceInvitationsError).toBeNull();
  });

  it("shows only the latest reads after switching A to B and back to A", async () => {
    const reads = { workspace_a: [], workspace_b: [] };
    const users = (name) => ({ users: [{ user_id: name, name, role: "member" }] });

    const { result, coreRequest } = renderOwner((path) => {
      const [, , workspaceId, kind] = path.split("/");

      if (!reads[workspaceId] || !["users", "invitations"].includes(kind)) return undefined;
      const response = deferred();

      reads[workspaceId].push({ kind, response });

      return response.promise;
    }, workspaces);

    const respond = (workspaceId, visit, value) =>
      act(async () => {
        for (const { kind, response } of reads[workspaceId].slice(visit * 2, visit * 2 + 2)) {
          response.resolve(kind === "users" ? users(value) : { invitations: [{ ...pending, id: value, email: `${value}@example.com` }] });
        }
      });

    await waitFor(() => expect(reads.workspace_a).toHaveLength(2));
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    await waitFor(() => expect(reads.workspace_b).toHaveLength(2));
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[0]));
    await waitFor(() => expect(reads.workspace_a).toHaveLength(4));

    const signals = (workspaceId, kind) => listCalls(coreRequest, workspaceId, kind).map(([, options]) => options.signal.aborted);

    expect(signals("workspace_a", "users")).toEqual([true, false]);
    expect(signals("workspace_a", "invitations")).toEqual([true, false]);
    expect(signals("workspace_b", "users")).toEqual([true]);
    expect(signals("workspace_b", "invitations")).toEqual([true]);

    await respond("workspace_a", 1, "current");
    await respond("workspace_b", 0, "other");
    await respond("workspace_a", 0, "stale");

    expect(result.current.context.workspaceId).toBe("workspace_a");
    expect(result.current.acceptedPage.workspaceUsers.map((user) => user.user_id)).toEqual(["current"]);
    expect(result.current.acceptedPage.workspaceInvitations.map((invitation) => invitation.id)).toEqual(["current"]);
    expect(result.current.acceptedPage.workspaceUsersStatus).toBe("ready");
    expect(result.current.acceptedPage.workspaceInvitationsStatus).toBe("ready");
  });

  it("applies only the latest of two invitation reads in the same Workspace", async () => {
    const reads = [];

    const { result } = renderOwner((path, options) => {
      if (path !== "/workspaces/workspace_a/invitations" || options.method !== "GET") return undefined;
      const response = deferred();

      reads.push(response);

      return response.promise;
    });

    await waitFor(() => expect(reads).toHaveLength(1));
    act(() => void result.current.acceptedPage.onRetryWorkspaceInvitations());
    await act(async () => reads[1].resolve({ invitations: [{ ...pending, id: "newer" }] }));
    await act(async () => reads[0].resolve({ invitations: [{ ...pending, id: "older" }] }));

    expect(result.current.acceptedPage.workspaceInvitations.map((invitation) => invitation.id)).toEqual(["newer"]);
  });

  it("keeps a delayed invitation create out of the Workspace selected meanwhile", async () => {
    const response = deferred();
    const refreshed = { ...pending, expired: false };
    const otherRow = { ...pending, id: "inv_2", email: "lin@example.com" };

    const { result, coreRequest, showActionToast } = renderOwner((path, options) => {
      if (path === "/workspaces/workspace_a/invitations" && options.method === "POST") return response.promise;

      if (path === "/workspaces/workspace_a/invitations") return { invitations: [refreshed] };

      if (path === "/workspaces/workspace_b/invitations") return { invitations: [otherRow] };
    }, workspaces);

    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([refreshed]));
    act(() => result.current.acceptedPage.onInviteEmailChange(pending.email));
    let creating;
    act(() => {
      creating = result.current.acceptedPage.onInviteUser();
    });
    expect(result.current.acceptedPage.isInvitingUser).toBe(true);
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([otherRow]));
    expect(result.current.acceptedPage.isInvitingUser).toBe(false);
    act(() => result.current.acceptedPage.onInviteEmailChange("lin@example.com"));
    coreRequest.mockClear();

    await act(async () => {
      response.resolve({ ...refreshed, email_delivery: { status: "failed" } });
      await creating;
    });

    expect(result.current.context.workspaceId).toBe("workspace_b");
    expect(result.current.acceptedPage.createdInvitation).toBeNull();
    expect(result.current.acceptedPage.inviteEmail).toBe("lin@example.com");
    expect(result.current.acceptedPage.workspaceInvitations).toEqual([otherRow]);
    expect(result.current.acceptedPage.isInvitingUser).toBe(false);
    expect(coreRequest).not.toHaveBeenCalled();
    // The toast names the invitee, so the outcome is still reported.
    expect(showActionToast).toHaveBeenCalledWith("workspaceInvitation.create", "warning", {
      targetEmail: pending.email,
      delivery: "failed",
    });
  });

  it("shows a delayed invitation link once its Workspace is selected again", async () => {
    const response = deferred();
    const refreshed = { ...pending, expired: false };

    const { result, coreRequest } = renderOwner((path, options) => {
      if (path === "/workspaces/workspace_a/invitations" && options.method === "POST") return response.promise;

      if (path === "/workspaces/workspace_a/invitations") return { invitations: [refreshed] };
    }, workspaces);

    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([refreshed]));
    act(() => result.current.acceptedPage.onInviteEmailChange(pending.email));
    let creating;
    act(() => {
      creating = result.current.acceptedPage.onInviteUser();
    });
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[0]));
    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([refreshed]));
    expect(result.current.acceptedPage.isInvitingUser).toBe(true);
    const listsBefore = listCalls(coreRequest, "workspace_a", "invitations").length;

    await act(async () => {
      response.resolve({ ...refreshed, email_delivery: { status: "sent" } });
      await creating;
    });

    expect(result.current.acceptedPage.createdInvitation).toEqual({
      email: pending.email,
      inviteUrl: pending.invite_url,
      delivery: "sent",
    });
    expect(result.current.acceptedPage.inviteEmail).toBe("");
    expect(result.current.acceptedPage.isInvitingUser).toBe(false);
    await waitFor(() => expect(listCalls(coreRequest, "workspace_a", "invitations")).toHaveLength(listsBefore + 1));
  });

  it.each([false, true])("applies a delayed resend only when the Workspace ID matches (returned: %s)", async (returned) => {
    const response = deferred();
    const otherRow = { ...pending, email: "lin@example.com" };

    const { result, showActionToast } = renderOwner((path) => {
      if (path === "/workspaces/workspace_a/invitations/inv_1") return response.promise;

      if (path === "/workspaces/workspace_b/invitations") return { invitations: [otherRow] };
    }, workspaces);

    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([pending]));
    let resending;
    act(() => {
      resending = result.current.acceptedPage.onResendWorkspaceInvitation(pending);
    });
    act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[1]));
    await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([otherRow]));
    // The pending resend belongs to the Workspace that started it.
    expect(result.current.acceptedPage.resendingInvitationId).toBe("");

    if (returned) {
      act(() => result.current.sidebar.onSelectAcceptedWorkspace(workspaces[0]));
      await waitFor(() => expect(result.current.acceptedPage.workspaceInvitations).toEqual([pending]));
      expect(result.current.acceptedPage.resendingInvitationId).toBe(pending.id);
    }

    const renewed = { ...pending, expired: false, email_resends_remaining: 2 };
    await act(async () => {
      response.resolve({ ...renewed, email_delivery: { status: "sent" } });
      await resending;
    });

    expect(result.current.acceptedPage.workspaceInvitations).toEqual([returned ? renewed : otherRow]);
    expect(result.current.acceptedPage.resendingInvitationId).toBe("");
    expect(showActionToast).toHaveBeenCalledWith("workspaceInvitation.resend", "success", {
      targetEmail: pending.email,
      delivery: "sent",
    });
  });
});
