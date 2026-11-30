import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const authClientMock = {
  refetchSession: vi.fn(),
  signOut: vi.fn(),
  updateUser: vi.fn(),
};

const toastMock = {
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
};

const createAuthClient = () => ({
  useSession: () => ({
    data: {
      user: {
        id: "user_1",
        name: "Ada Lovelace",
        email: "ada@example.com",
      },
    },
    isPending: false,
    refetch: authClientMock.refetchSession,
  }),
  signIn: {
    email: vi.fn(),
    social: vi.fn(),
  },
  signUp: {
    email: vi.fn(),
  },
  signOut: authClientMock.signOut,
  updateUser: authClientMock.updateUser,
});

import { App } from "./App.jsx";
import { COMPLETED_DOCUMENT_CACHE_STORAGE_KEY } from "./lib/completedDocumentCache";

describe("Workspace action toast feedback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installLocalStorage({ workspaceId: "ws_1", workspaceName: "Research Workspace" });
    globalThis.fetch = vi.fn(mockWorkspaceFetch);
  });

  it("stores only accepted Workspace ID and display name in Stored workspace preference", async () => {
    installLocalStorage({
      workspaceId: "ws_1",
      workspaceName: "Research Workspace",
      apiBase: "/v1",
      authName: "Ada Lovelace",
      authEmail: "ada@example.com",
      apiKey: "imgx_live_existing_key",
      apiKeysByWorkspace: { ws_1: "imgx_live_existing_key" },
      templates: [{ id: "tpl_1", name: "Prescription Template" }],
      extractTemplateId: "tpl_1",
      lastJobId: "job_1",
      jobHistory: [failedDocument({ job_id: "job_1" })],
      selectedDocumentId: "job_1",
      userWorkspaces: [{ id: "ws_1", name: "Research Workspace", role: "owner" }],
      userWorkspaceInvitations: [],
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      expect(listLink(/Research Workspace/)).toBeTruthy();
    });

    expect(lastStoredWorkspacePreference()).toEqual({
      workspaceId: "ws_1",
      workspaceName: "Research Workspace",
    });
  });

  it("shows Loading workspace context without stored Workspace details while startup resolution is pending", async () => {
    installLocalStorage({ workspaceId: "ws_stored", workspaceName: "Stored Workspace" });
    routeFetch((url) => {
      if (url.endsWith("/workspaces") || url.endsWith("/invitations")) {
        return new Promise(() => {});
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    expect(screen.queryByText(/Loading workspace context/)).toBeNull();
    expect(within(screen.getByRole("navigation", { name: "Breadcrumb" })).queryByRole("link")).toBeNull();
    expect(screen.queryByText(/Stored Workspace/)).toBeNull();
    expect(screen.getByRole("button", { name: "Generate API key" }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Invite user" }).disabled).toBe(true);
  });

  it("shows a retryable Workspace resolution error when backend workspace listing fails", async () => {
    installLocalStorage({ workspaceId: "ws_stored", workspaceName: "Stored Workspace" });
    routeFetch((url) => {
      if (url.endsWith("/workspaces")) {
        return jsonResponse({ error: "unavailable" }, { status: 500 });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    expect(await screen.findByText("Workspaces couldn't be loaded.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(/Stored Workspace/)).toBeNull();
    expect(screen.getByRole("button", { name: "Generate API key" }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Invite user" }).disabled).toBe(true);
  });

  it("refreshes Workspaces and keeps an explicit inaccessible Workspace on a recovery screen", async () => {
    installLocalStorage({ workspaceId: "ws_removed", workspaceName: "Removed Workspace" });
    let workspaceListCalls = 0;
    routeFetch((url, method, options) => {
      if (url.endsWith("/workspaces")) {
        workspaceListCalls += 1;

        return workspaceList(
          workspaceListCalls === 1
            ? workspace({ id: "ws_removed", name: "Removed Workspace" })
            : workspace({ id: "ws_remaining", name: "Remaining Workspace" }),
        );
      }

      if (
        url.endsWith("/templates") &&
        method === "GET" &&
        new Headers(options.headers).get("x-workspace-id") === "ws_removed"
      ) {
        return jsonResponse({ error: "forbidden" }, { status: 403 });
      }
    });

    // Flush the immediate mocked startup and 403 recovery responses before the
    // expensive accessibility query, which can exhaust waitFor on slower CI.
    await act(async () => {
      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
    });

    expect(listLink(/Remaining Workspace/)).toBeTruthy();
    expect(screen.getByText(/workspace or invitation is unavailable/)).toBeTruthy();
    expect(window.location.pathname).toBe("/workspaces/ws_removed");
    expect(toastMock.success).not.toHaveBeenCalledWith("Switched to workspace: Remaining Workspace", expect.anything());
  });

  it.each(["an access invalidation", "a policy close"])("leaves a revoked Workspace after %s", async (event) => {
    const user = userEvent.setup();
    const sockets = [];

    class WebSocketStub {
      close = vi.fn();
      onclose = null;
      onerror = null;
      onmessage = null;
      onopen = null;

      constructor(url) {
        this.url = url;
        sockets.push(this);
      }
    }

    globalThis.WebSocket = WebSocketStub;
    let workspaceListCalls = 0;
    routeFetch((url, method) => {
      if (url.endsWith("/workspaces") && method === "GET") {
        workspaceListCalls += 1;

        return workspaceList(
          workspaceListCalls === 1 ? workspace() : workspace({ id: "ws_2", name: "Remaining Workspace" }),
        );
      }
    });

    window.history.replaceState(null, "", "/workspaces/ws_1");
    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    await user.click(navLink(/Documents/));
    await user.click(navLink(/Workspaces/));
    expect(sockets).toHaveLength(1);
    expect(sockets[0].close).not.toHaveBeenCalled();

    await act(async () => {
      if (event === "a policy close") {
        sockets[0].onopen();
        sockets[0].onclose({ code: 1008 });
      } else {
        sockets[0].onmessage({
          data: JSON.stringify({
            version: 1,
            events: [
              {
                type: "workspace_context_invalidated",
                reason: "workspace_access",
                occurred_at: "2026-07-10T12:00:00.000Z",
              },
            ],
          }),
        });
      }

      await Promise.resolve();
    });

    expect(await screen.findAllByRole("link", { name: /Remaining Workspace/ })).toBeTruthy();
    expect(sockets).toHaveLength(1);
    expect(screen.getByText(/workspace or invitation is unavailable/)).toBeTruthy();
    expect(window.location.pathname).toBe("/workspaces/ws_1");
    expect(toastMock.success).not.toHaveBeenCalledWith("Switched to workspace: Remaining Workspace", expect.anything());
  });

  it("generates a one-time visible Workspace API key for owners without persisting the secret", async () => {
    const user = userEvent.setup();
    const generatedKey = "generated-secret-key";
    const writeText = installClipboard();
    routeApiKeyGeneration({ hasApiKey: false, apiKey: generatedKey });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(await screen.findByRole("button", { name: "Generate API key" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("API key generated", expect.anything());
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue(generatedKey)).toBeTruthy();
    expect(screen.getByText("This key won't be shown again. Copy it now.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss API key" })).toBeNull();
    expect(lastStoredWorkspacePreference()).toEqual({
      workspaceId: "ws_1",
      workspaceName: "Research Workspace",
    });
    expect(toastMock.success).not.toHaveBeenCalledWith(expect.stringContaining(generatedKey), expect.anything());
    expect(toastMock.error).not.toHaveBeenCalledWith(expect.stringContaining(generatedKey), expect.anything());
  });

  it("confirms and rotates an existing Workspace API key for owners", async () => {
    const user = userEvent.setup();
    const rotatedKey = "rotated-secret-key";
    const writeText = installClipboard();
    routeApiKeyGeneration({ hasApiKey: true, apiKey: rotatedKey });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    const rotate = await screen.findByRole("button", { name: "Rotate API key" });
    const input = screen.getByRole("textbox", { name: "Workspace API key" });

    expect(workspaceApiKeyMarkup(input)).toMatchInlineSnapshot(`"<div class="ui-field workspace-key-field"><label for="workspace-api-key" class="ui-field-label">Workspace API key</label><div class="workspace-key-row"><div class="workspace-key-input"><input id="workspace-api-key" readonly="" type="text" value="" aria-describedby="workspace-api-key-hint"></div><button type="button" class="secondary">Rotate API key</button></div><p id="workspace-api-key-hint" class="ui-field-hint">Keys are shown once. Rotate to get a new one.</p></div>"`);
    expect(screen.queryByRole("button", { name: "Copy API key" })).toBeNull();
    await user.click(rotate);
    expect(await screen.findByRole("alertdialog", { name: "Rotate the API key?" })).toBeTruthy();
    await confirmInDialog(user, "Rotate key");

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("API key rotated", expect.anything());
    });
    expect(writeText).not.toHaveBeenCalled();
    expect(input.value).toBe(rotatedKey);
    expect(screen.getByRole("button", { name: "Copy API key" })).toBeTruthy();
    expect(workspaceApiKeyMarkup(input)).toMatchInlineSnapshot(`"<div class="ui-field workspace-key-field"><label for="workspace-api-key" class="ui-field-label">Workspace API key</label><div class="workspace-key-row"><div class="workspace-key-input"><input id="workspace-api-key" readonly="" type="text" value="rotated-secret-key"><button type="button" aria-label="Copy API key" title="Copy API key" class="icon-button icon-button-sm workspace-key-copy-button"><svg aria-hidden="true" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square" stroke-linejoin="miter"><rect x="9" y="9" width="11" height="11"></rect><path d="M15 5V4H4v11h1"></path></svg></button></div><button type="button" class="secondary">Rotate API key</button></div></div>"`);
    expect(screen.getByText("This key won't be shown again. Copy it now.")).toBeTruthy();
    expect(toastMock.success).not.toHaveBeenCalledWith(expect.stringContaining(rotatedKey), expect.anything());
  });

  it("reports a first-key generation failure with generate wording", async () => {
    const user = userEvent.setup();
    routeFetch((url, method) => {
      if (url.endsWith("/workspaces")) return workspaceList(workspace({ has_api_key: false }));

      if (url.endsWith("/workspaces/ws_1/api-key") && method === "POST") {
        return jsonResponse({ error: "policy detail" }, { status: 500 });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(await screen.findByRole("button", { name: "Generate API key" }));

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith("Couldn't generate API key.", expect.anything());
    });
    expect(toastMock.error).not.toHaveBeenCalledWith(expect.stringContaining("rotated"), expect.anything());
  });

  it("labels only the API key button while a key is generating", async () => {
    const user = userEvent.setup();
    let finishGeneration;
    routeFetch((url, method) => {
      if (url.endsWith("/workspaces")) return workspaceList(workspace({ has_api_key: false }));

      if (url.endsWith("/workspaces/ws_1/api-key") && method === "POST") {
        return new Promise((resolve) => {
          finishGeneration = () => resolve(jsonResponse({ workspace_id: "ws_1", api_key: "generated-key" }));
        });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(await screen.findByRole("button", { name: "Generate API key" }));

    const generating = await screen.findByRole("button", { name: "Generating…" });
    expect(generating.disabled).toBe(true);
    expect(screen.getByLabelText("Workspace name").disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Save name" }).disabled).toBe(true);

    await act(async () => finishGeneration());

    expect(await screen.findByRole("button", { name: "Rotate API key" })).toBeTruthy();
  });

  it("keeps the generated key and its copy callout until the key is copied", async () => {
    const user = userEvent.setup();
    const generatedKey = "manual-copy-secret-key";
    const writeText = installClipboard();
    routeApiKeyGeneration({ hasApiKey: false, apiKey: generatedKey });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(await screen.findByRole("button", { name: "Generate API key" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("API key generated", expect.anything());
    });
    expect(screen.getByDisplayValue(generatedKey)).toBeTruthy();
    expect(screen.getByText("This key won't be shown again. Copy it now.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Copy API key" }));

    expect(writeText).toHaveBeenCalledWith(generatedKey);
    expect(toastMock.success).toHaveBeenCalledWith("API key copied", expect.anything());
    expect(screen.queryByText("This key won't be shown again. Copy it now.")).toBeNull();
    expect(screen.getByDisplayValue(generatedKey)).toBeTruthy();
  });

  it("clears a generated key once you leave the Workspace page", async () => {
    const user = userEvent.setup();
    const generatedKey = "generated-key";
    routeApiKeyGeneration({ hasApiKey: false, apiKey: generatedKey });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(await screen.findByRole("button", { name: "Generate API key" }));
    expect(await screen.findByDisplayValue(generatedKey)).toBeTruthy();
    await user.click(navLink(/Documents/));
    expect(screen.queryByDisplayValue(generatedKey)).toBeNull();
    await user.click(navLink(/Workspaces/));

    expect(screen.queryByDisplayValue(generatedKey)).toBeNull();
  });

  it("keeps the key visible with a failed-copy toast when clipboard access is unavailable", async () => {
    const user = userEvent.setup();
    const generatedKey = "unavailable-clipboard-key";
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    routeApiKeyGeneration({ hasApiKey: false, apiKey: generatedKey });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(await screen.findByRole("button", { name: "Generate API key" }));
    await user.click(await screen.findByRole("button", { name: "Copy API key" }));

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith("Couldn't copy. Select the text and copy it manually.", expect.anything());
    });
    expect(screen.getByText("This key won't be shown again. Copy it now.")).toBeTruthy();
  });

  it("shows Workspace API key display to members without an actionable generate control", async () => {
    routeFetch((url) => {
      if (url.endsWith("/workspaces")) return workspaceList(workspace({ role: "member" }));
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    expect(await screen.findByLabelText("Workspace API key")).toBeTruthy();
    expect(screen.queryByText("Generate a key to call the API.")).toBeNull();
    expect(screen.getByRole("button", { name: "Generate API key" }).disabled).toBe(true);
  });

  it("confirms explicit Workspace creation", async () => {
    const user = userEvent.setup();
    let created = false;
    routeFetch((url, method) => {
      if (url.endsWith("/workspaces") && method === "POST") {
        created = true;

        return jsonResponse({
          workspace_id: "ws_2",
          name: "New Workspace",
          api_key: "imgx_live_new_workspace_key",
        });
      }

      if (url.endsWith("/workspaces")) {
        return workspaceList(
          workspace(),
          ...(created
            ? [workspace({ id: "ws_2", name: "New Workspace", created_at: "2026-01-02T00:00:00.000Z" })]
            : []),
        );
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(screen.getByRole("button", { name: "Create workspace" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Workspace created: New Workspace", expect.anything());
    });
    await waitFor(() => {
      expect(listLink(/New Workspace/).className).toContain("active");
    });
  });

  it("confirms Workspace rename while preserving visible Document data", async () => {
    const user = userEvent.setup();
    let renamed = false;
    routeFetch((url, method) => {
      if (url.endsWith("/jobs?group_packets=true") && method === "GET") return jobList(failedDocument());

      if (url.endsWith("/workspaces/ws_1") && method === "PATCH") {
        renamed = true;

        return jsonResponse({ id: "ws_1", name: "Clinical Workspace" });
      }

      if (url.endsWith("/workspaces")) {
        return workspaceList(workspace({ name: renamed ? "Clinical Workspace" : "Research Workspace" }));
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Documents/));
    expect(await screen.findByRole("heading", { name: "invoice.pdf" })).toBeTruthy();

    await user.click(navLink(/Workspaces/));
    await user.clear(screen.getByLabelText("Workspace name"));
    await user.type(screen.getByLabelText("Workspace name"), " Clinical Workspace ");
    await user.click(screen.getByRole("button", { name: "Save name" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Workspace renamed: Clinical Workspace", expect.anything());
    });
    expect(screen.getByLabelText("Workspace name").value).toBe("Clinical Workspace");
    expect(screen.getByRole("link", { name: "Documents1" })).toBeTruthy();

    await user.click(navLink(/Documents/));
    expect(screen.getByRole("heading", { name: "invoice.pdf" })).toBeTruthy();
  });

  it("confirms Leave Workspace with replacement personal Workspace wording", async () => {
    const user = userEvent.setup();
    let leaveRequested = false;
    routeFetch((url, method) => {
      if (url.endsWith("/workspaces/ws_1/leave") && method === "POST") {
        leaveRequested = true;

        return jsonResponse({ replacement_workspace: { workspace_id: "ws_personal" } });
      }

      if (url.endsWith("/workspaces")) {
        return workspaceList(
          leaveRequested
            ? workspace({ id: "ws_personal", name: "Personal Workspace", created_at: "2026-01-02T00:00:00.000Z" })
            : workspace({ role: "member" }),
        );
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await screen.findAllByRole("link", { name: /Research Workspace/ });

    await chooseMoreAction(user, "Leave workspace");
    await confirmInDialog(user, "Leave workspace");

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Workspace left. A personal workspace was created to replace it.", expect.anything());
    });
  });

  describe("accounts that can't create workspaces", () => {
    const restricted = (...workspaces) => jsonResponse({ workspaces, can_create_workspaces: false });

    it("hides Create workspace", async () => {
      routeFetch((url) => {
        if (url.endsWith("/workspaces")) return restricted(workspace({ role: "member" }));
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      await screen.findAllByRole("link", { name: /Research Workspace/ });
      expect(screen.queryByRole("button", { name: "Create workspace" })).toBeNull();
    });

    it("locks Leave workspace on the only workspace", async () => {
      const user = userEvent.setup();
      routeFetch((url) => {
        if (url.endsWith("/workspaces")) return restricted(workspace({ role: "member" }));
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      await screen.findAllByRole("link", { name: /Research Workspace/ });
      await user.click(screen.getByRole("button", { name: "More actions" }));
      const leave = screen.getByRole("menuitem", { name: "Leave workspace" });

      expect(leave.disabled).toBe(true);
      expect(leave.getAttribute("title")).toBe("You can't leave your only workspace.");
    });

    it("keeps a refused last-workspace leave inline and then locks Leave", async () => {
      const user = userEvent.setup();
      let leaveRefused = false;
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/leave") && method === "POST") {
          leaveRefused = true;

          return jsonResponse(
            {
              error: {
                code: "last_workspace",
                message: "You cannot leave your last workspace. Ask a workspace admin for an invitation to another workspace.",
              },
            },
            { status: 409 },
          );
        }

        if (url.endsWith("/workspaces")) {
          return leaveRefused
            ? restricted(workspace({ role: "member" }))
            : restricted(
                workspace({ role: "member" }),
                workspace({ id: "ws_2", name: "Clinical Workspace", role: "member", created_at: "2026-01-02T00:00:00.000Z" }),
              );
        }
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      await screen.findAllByRole("link", { name: /Clinical Workspace/ });
      await chooseMoreAction(user, "Leave workspace");
      await confirmInDialog(user, "Leave workspace");

      const dialog = screen.getByRole("alertdialog");
      expect(
        await within(dialog).findByText(
          "You cannot leave your last workspace. Ask a workspace admin for an invitation to another workspace.",
        ),
      ).toBeTruthy();
      expect(toastMock.error).not.toHaveBeenCalled();

      await waitFor(() => expect(screen.queryByRole("link", { name: /Clinical Workspace/ })).toBeNull());
      await confirmInDialog(user, "Cancel");
      expect(await moreActionDisabled(user, "Leave workspace")).toBe(true);
    });

    it("hides Create workspace after the server refuses one", async () => {
      const user = userEvent.setup();
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces") && method === "POST") {
          return jsonResponse(
            { error: { code: "workspace_creation_restricted", message: "Only installation admins can create workspaces." } },
            { status: 403 },
          );
        }
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      await user.click(await screen.findByRole("button", { name: "Create workspace" }));

      await waitFor(() =>
        expect(toastMock.error).toHaveBeenCalledWith(
          "Couldn't create workspace. Your account can't create workspaces.",
          expect.anything(),
        ),
      );
      expect(screen.queryByRole("button", { name: "Create workspace" })).toBeNull();
    });
  });

  it("confirms Workspace deletion by name and selects a remaining Workspace", async () => {
    const user = userEvent.setup();
    const remaining = workspace({ id: "ws_2", name: "Remaining Workspace", created_at: "2026-01-02T00:00:00.000Z" });
    let workspaceListCalls = 0;
    routeFetch((url, method) => {
      if (url.endsWith("/workspaces") && method === "GET") {
        workspaceListCalls += 1;

        return workspaceListCalls === 1 ? workspaceList(workspace(), remaining) : workspaceList(remaining);
      }

      if (url.endsWith("/workspaces/ws_1") && method === "DELETE") {
        return jsonResponse({ ok: true, workspace_id: "ws_1" });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await screen.findAllByRole("link", { name: /Research Workspace/ });

    await chooseMoreAction(user, "Delete workspace");
    expect(
      await screen.findByRole("alertdialog", { name: 'Delete "Research Workspace"?' }),
    ).toBeTruthy();
    await confirmInDialog(user, "Delete workspace");

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Workspace deleted", expect.anything());
    });
    expect(await screen.findAllByRole("link", { name: /Remaining Workspace/ })).toBeTruthy();
  });

  it("stays quiet when Workspace deletion confirmation is cancelled", async () => {
    const user = userEvent.setup();
    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await screen.findAllByRole("link", { name: /Research Workspace/ });

    await chooseMoreAction(user, "Delete workspace");
    await confirmInDialog(user, "Cancel");

    expectNoToasts();
  });

  it("does not toast for background Workspace listing and refresh", async () => {
    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith("/v1/workspaces", expect.objectContaining({ method: "GET" }));
    });
    expectNoToasts();
  });

  it("uses the signed-in session and accepted Workspace context for product requests", async () => {
    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith("/v1/templates", expect.objectContaining({ method: "GET" }));
    });

    const templatesRequest = globalThis.fetch.mock.calls.find(
      ([url, options]) => String(url).endsWith("/templates") && options?.method === "GET",
    );

    const headers = templatesRequest?.[1]?.headers;

    expect(headers.get("x-workspace-id")).toBe("ws_1");
    expect(headers.has("Authorization")).toBe(false);
  });

  it("clears visible Document data immediately when switching accepted Workspaces", async () => {
    const user = userEvent.setup();
    const secondWorkspaceJobs = deferred();
    routeFetch((url, method, options) => {
      if (url.endsWith("/workspaces")) return twoWorkspaceList();

      if (url.endsWith("/jobs?group_packets=true") && method === "GET") {
        if (new Headers(options.headers).get("x-workspace-id") === "ws_2") {
          return secondWorkspaceJobs.promise;
        }

        return jobList(failedDocument({ job_id: "job_ws_1", source_name: "research.pdf" }));
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Documents/));
    expect(await screen.findByRole("heading", { name: "research.pdf" })).toBeTruthy();

    await user.click(navLink(/Workspaces/));
    await user.click(listLink(/Clinical Workspace/));

    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "research.pdf" })).toBeNull();
      expect(screen.getByRole("link", { name: "Documents0" })).toBeTruthy();
    });

    secondWorkspaceJobs.resolve(jobList(failedDocument({ job_id: "job_ws_2", source_name: "clinical.pdf" })));
    await user.click(navLink(/Documents/));
    expect(await screen.findByRole("heading", { name: "clinical.pdf" })).toBeTruthy();
  });

  it("hides Workspace users placeholder while switching accepted Workspaces", async () => {
    const user = userEvent.setup();
    const secondWorkspaceUsers = deferred();
    routeFetch((url, method) => {
      if (url.endsWith("/workspaces")) return twoWorkspaceList();

      if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
        return jsonResponse({ users: [workspaceMember()] });
      }

      if (url.endsWith("/workspaces/ws_2/users") && method === "GET") {
        return secondWorkspaceUsers.promise;
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    expect(await screen.findByText("Grace Hopper")).toBeTruthy();
    await user.click(await screen.findByRole("link", { name: /Clinical Workspace/ }));

    await waitFor(() => {
      expect(screen.queryByText("Grace Hopper")).toBeNull();
      expect(screen.queryByText("No members found.")).toBeNull();
      expect(screen.queryByText("Loading workspace users…")).toBeNull();
    });

    secondWorkspaceUsers.resolve(
      jsonResponse({
        users: [workspaceMember({ user_id: "user_3", name: "Katherine Johnson", email: "katherine@example.com" })],
      }),
    );

    expect(await screen.findByText("Katherine Johnson")).toBeTruthy();
  });

  it("does not send product requests with a synthetic fallback Workspace ID", async () => {
    installLocalStorage({ apiKey: "imgx_live_legacy_key" });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith("/v1/workspaces", expect.objectContaining({ method: "GET" }));
    });

    const productRequests = globalThis.fetch.mock.calls.filter(([url]) =>
      ["/v1/templates", "/v1/jobs"].some((path) => String(url).startsWith(path)),
    );

    expect(productRequests).not.toEqual([]);

    for (const [, options] of productRequests) {
      expect(options.headers.get("x-workspace-id")).not.toBe("workspace_local_default");
    }
  });

  describe("Workspace invitations", () => {
    async function inviteTeammate(email) {
      const user = userEvent.setup();
      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
      await user.click(screen.getByRole("button", { name: "Invite user" }));

      if (email) await user.type(screen.getByLabelText("Invite email"), email);
      await user.click(screen.getByRole("button", { name: "Invite user" }));
    }

    function routeInvitationCreate(response) {
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/invitations") && method === "POST") return response;
      });
    }

    it("confirms creating a Workspace invitation", async () => {
      routeInvitationCreate(
        jsonResponse({
          invitation_id: "inv_1",
          email: "grace@example.com",
          role: "member",
          status: "pending",
        }),
      );

      await inviteTeammate("grace@example.com");

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Invitation created: grace@example.com", expect.anything());
      });
      // An older server returns no invite link, so there is nothing to share.
      expect(screen.queryByRole("textbox", { name: /Invite link/ })).toBeNull();
    });

    const INVITE_URL = "https://studio.example.com/invitations/inv_1?email=grace%40example.com";

    function createdInvitation(status) {
      return jsonResponse(
        { ...pendingInvitation({ invite_url: INVITE_URL }), email_delivery: { status } },
        { status: 201 },
      );
    }

    it("emails a new invitation and keeps its link on screen to copy", async () => {
      routeInvitationCreate(createdInvitation("sent"));

      await inviteTeammate("grace@example.com");

      await waitFor(() =>
        expect(toastMock.success).toHaveBeenCalledWith("Invitation emailed to grace@example.com", expect.anything()),
      );
      const link = screen.getByRole("textbox", { name: "Invite link for grace@example.com" });
      expect(link.value).toBe(INVITE_URL);
      expect(link.readOnly).toBe(true);
      expect(screen.getByText("We emailed this link to grace@example.com. You can also share it yourself.")).toBeTruthy();
      expect(screen.getByText("Only someone signed in as grace@example.com can accept it.")).toBeTruthy();

      const user = userEvent.setup();
      // After setup, which installs its own clipboard.
      const writeText = installClipboard();
      await user.click(screen.getByRole("button", { name: "Copy link" }));
      expect(writeText).toHaveBeenCalledWith(INVITE_URL);
      expect(toastMock.success).toHaveBeenCalledWith("Invite link copied", expect.anything());
      expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "Dismiss invite link" }));
      expect(screen.queryByRole("textbox", { name: "Invite link for grace@example.com" })).toBeNull();
    });

    it.each([
      [
        "captured",
        "success",
        "Invitation created for grace@example.com",
        "This setup doesn't send email, so share this link with grace@example.com yourself.",
      ],
      [
        "failed",
        "warning",
        "Invitation created for grace@example.com, but the email couldn't be sent",
        "The email couldn't be sent, so share this link with grace@example.com yourself.",
      ],
      [
        "rate_limited",
        "warning",
        "Invitation created for grace@example.com. The daily email limit is reached.",
        "The daily limit for invitation emails is reached, so share this link with grace@example.com yourself.",
      ],
    ])("asks the inviter to share the link when the email is %s", async (status, severity, toastMessage, note) => {
      routeInvitationCreate(createdInvitation(status));

      await inviteTeammate("grace@example.com");

      await waitFor(() => expect(toastMock[severity]).toHaveBeenCalledWith(toastMessage, expect.anything()));
      expect(screen.getByText(note)).toBeTruthy();
      expect(screen.getByRole("textbox", { name: "Invite link for grace@example.com" }).value).toBe(INVITE_URL);
      expect(screen.getByLabelText("Invite email").value).toBe("");
    });

    describe("pending invitation rows", () => {
      const soon = () => new Date(Date.now() + 9 * 60 * 1000).toISOString();

      function emailFields(overrides = {}) {
        return {
          invite_url: INVITE_URL,
          expired: false,
          email_last_sent_at: "2026-01-01T00:00:00.000Z",
          email_resends_remaining: 3,
          email_resend_available_at: null,
          ...overrides,
        };
      }

      function routeInvitationRows(invitation, resendResponse) {
        routeFetch((url, method) => {
          if (url.endsWith("/workspaces/ws_1/invitations") && method === "GET") {
            return jsonResponse({ invitations: [pendingInvitation(emailFields(invitation))] });
          }

          if (url.endsWith("/workspaces/ws_1/invitations/inv_1") && method === "POST") return resendResponse?.();
        });
      }

      async function findRow() {
        return within(await screen.findByRole("region", { name: "Pending invitations" })).getByRole("row", {
          name: /grace@example\.com/,
        });
      }

      it("copies an invitation's link from its row", async () => {
        const user = userEvent.setup();
        const writeText = installClipboard();
        routeInvitationRows();
        render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

        const row = await findRow();
        expect(within(row).getByText("Pending")).toBeTruthy();
        expect(within(row).getByText(/^Last emailed /)).toBeTruthy();
        await user.click(within(row).getByRole("button", { name: "Copy link for grace@example.com" }));

        expect(writeText).toHaveBeenCalledWith(INVITE_URL);
        expect(toastMock.success).toHaveBeenCalledWith("Invite link copied", expect.anything());
      });

      it("resends an expired invitation's email and renews the row in place", async () => {
        let resendBody = null;
        const renewedExpiry = "2026-12-30T00:00:00.000Z";

        routeInvitationRows({ expired: true }, () => jsonResponse({
          ...pendingInvitation(
            emailFields({ expires_at: renewedExpiry, email_resends_remaining: 2, email_resend_available_at: soon() }),
          ),
          email_delivery: { status: "sent" },
        }));
        const fetchImplementation = globalThis.fetch.getMockImplementation();
        globalThis.fetch.mockImplementation((input, options = {}) => {
          if (String(input).endsWith("/workspaces/ws_1/invitations/inv_1") && options.method === "POST") {
            resendBody = JSON.parse(options.body);
          }

          return fetchImplementation(input, options);
        });
        render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

        const row = await findRow();
        expect(within(row).getByText("Expired")).toBeTruthy();
        expect(within(row).getByText(/Resend to renew it$/)).toBeTruthy();
        await userEvent.setup().click(within(row).getByRole("button", { name: "Resend email to grace@example.com" }));

        await waitFor(() =>
          expect(toastMock.success).toHaveBeenCalledWith(
            "Invitation emailed again to grace@example.com. It now expires in 7 days.",
            expect.anything(),
          ),
        );
        expect(resendBody).toEqual({ action: "resend" });

        const renewedRow = await findRow();
        expect(within(renewedRow).getByText("Pending")).toBeTruthy();
        expect(within(renewedRow).getByText(new Date(renewedExpiry).toLocaleDateString())).toBeTruthy();
        const resend = within(renewedRow).getByRole("button", { name: "Resend email to grace@example.com" });
        expect(resend.disabled).toBe(true);
        expect(document.getElementById(resend.getAttribute("aria-describedby")).textContent).toMatch(/Resend from /);
      });

      it("keeps Resend closed and says why when no resends are left", async () => {
        routeInvitationRows({ email_resends_remaining: 0 });
        render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

        const resend = within(await findRow()).getByRole("button", { name: "Resend email to grace@example.com" });
        expect(resend.disabled).toBe(true);
        expect(document.getElementById(resend.getAttribute("aria-describedby")).textContent).toMatch(
          /No resends left$/,
        );
      });

      it("reports a rate-limited resend with its wait and closes Resend until then", async () => {
        routeInvitationRows({}, () =>
          jsonResponse(
            {
              error: {
                code: "invitation_email_rate_limited",
                message: "Invitation email limit reached",
                retry_after_seconds: 540,
              },
            },
            { status: 429 },
          ),
        );
        render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

        await userEvent
          .setup()
          .click(within(await findRow()).getByRole("button", { name: "Resend email to grace@example.com" }));

        await waitFor(() =>
          expect(toastMock.error).toHaveBeenCalledWith(
            "Couldn't resend the email to grace@example.com. Try again in 9 minutes.",
            expect.anything(),
          ),
        );
        const resend = within(await findRow()).getByRole("button", { name: "Resend email to grace@example.com" });
        expect(resend.disabled).toBe(true);
        expect(document.getElementById(resend.getAttribute("aria-describedby")).textContent).toMatch(/Resend from /);
      });

      it("says a resend has none left when the server refuses without a wait", async () => {
        routeInvitationRows({}, () =>
          jsonResponse(
            { error: { code: "invitation_email_rate_limited", message: "limit", retry_after_seconds: null } },
            { status: 429 },
          ),
        );
        render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

        await userEvent
          .setup()
          .click(within(await findRow()).getByRole("button", { name: "Resend email to grace@example.com" }));

        await waitFor(() =>
          expect(toastMock.error).toHaveBeenCalledWith(
            "Couldn't resend the email to grace@example.com. It has no resends left, so share the invite link.",
            expect.anything(),
          ),
        );
        expect(within(await findRow()).getByText(/No resends left$/)).toBeTruthy();
      });
    });

    it("validates the invite email inline and never with a toast", async () => {
      await inviteTeammate("");

      const emailInput = screen.getByLabelText("Invite email");
      expect(screen.getByText("Enter an email address.")).toBeTruthy();
      expect(emailInput.getAttribute("aria-invalid")).toBe("true");
      expect(emailInput.getAttribute("aria-describedby")).toBeTruthy();
      expect(document.activeElement).toBe(emailInput);
      expect(toastMock.error).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining("/workspaces/ws_1/invitations"),
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("rejects a malformed invite email inline on blur", async () => {
      const user = userEvent.setup();
      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
      await user.click(screen.getByRole("button", { name: "Invite user" }));

      await user.type(screen.getByLabelText("Invite email"), "grace@example");
      await user.tab();

      expect(screen.getByText("Enter an email address like name@example.com.")).toBeTruthy();
      expect(toastMock.error).not.toHaveBeenCalled();

    });

    it("shows a failure toast and keeps the email when creating a Workspace invitation fails", async () => {
      routeInvitationCreate(jsonResponse({ error: "Database internal detail" }, { status: 500 }));

      await inviteTeammate("grace@example.com");

      await waitFor(() =>
        expect(toastMock.error).toHaveBeenCalledWith("Couldn't invite grace@example.com.", expect.anything()),
      );
      expect(toastMock.error.mock.calls[0][0]).not.toContain("Database");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByLabelText("Invite email").value).toBe("grace@example.com");
    });

    function routeInvitationCancel(response) {
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/invitations") && method === "GET") {
          return jsonResponse({ invitations: [pendingInvitation()] });
        }

        if (url.endsWith("/workspaces/ws_1/invitations/inv_1") && method === "DELETE") return response;
      });
    }

    async function cancelInvitation(confirmName = "Cancel invitation") {
      const user = userEvent.setup();
      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
      await user.click(await screen.findByRole("button", { name: "Cancel invitation for grace@example.com" }));
      await confirmInDialog(user, confirmName);

      return user;
    }

    it("confirms cancelling a pending Workspace invitation", async () => {
      routeInvitationCancel(jsonResponse({ cancelled: true }));

      await cancelInvitation();

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Invitation cancelled: grace@example.com", expect.anything());
      });
    });

    it("stays quiet when cancelling a Workspace invitation confirmation is cancelled", async () => {
      routeInvitationCancel();

      await cancelInvitation("Keep invitation");

      expectNoToasts();
      expect(globalThis.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining("/workspaces/ws_1/invitations/inv_1"),
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    it("shows friendly failure copy when cancelling a Workspace invitation fails", async () => {
      routeInvitationCancel(jsonResponse({ error: "permission trace" }, { status: 403 }));

      const user = await cancelInvitation();

      expect(await within(screen.getByRole("alertdialog")).findByText("You don't have permission to do that.")).toBeTruthy();
      expect(toastMock.error).not.toHaveBeenCalled();

      await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Keep invitation" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("confirms accepting a Workspace invitation", async () => {
      const user = userEvent.setup();
      let accepted = false;
      routeFetch((url, method) => {
        if (url.endsWith("/invitations/inv_1/accept") && method === "POST") {
          accepted = true;

          return jsonResponse({ workspace_id: "ws_invited" });
        }

        if (url.endsWith("/invitations") && method === "GET") {
          return jsonResponse({ invitations: accepted ? [] : [pendingUserWorkspaceInvitation()] });
        }

        if (url.endsWith("/workspaces")) {
          return workspaceList(
            accepted
              ? workspace({
                  id: "ws_invited",
                  name: "Clinical Workspace",
                  role: "member",
                  created_at: "2026-01-02T00:00:00.000Z",
                })
              : workspace(),
          );
        }
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      await user.click(await screen.findByRole("link", { name: /Clinical Workspace/ }));
      await user.click(await screen.findByRole("button", { name: "Accept invitation" }));

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Invitation accepted", expect.anything());
      });
    });

    it("confirms declining a Workspace invitation", async () => {
      const user = userEvent.setup();
      let declined = false;
      routeFetch((url, method) => {
        if (url.endsWith("/invitations/inv_1/decline") && method === "POST") {
          declined = true;

          return jsonResponse({ declined: true });
        }

        if (url.endsWith("/invitations") && method === "GET") {
          return jsonResponse({ invitations: declined ? [] : [pendingUserWorkspaceInvitation()] });
        }
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      await user.click(await screen.findByRole("link", { name: /Clinical Workspace/ }));
      await user.click(await screen.findByRole("button", { name: "Decline invitation" }));

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Invitation declined", expect.anything());
      });
    });

    it.each([
      [
        "accept",
        "Accept invitation",
        409,
        "Couldn't accept invitation. This changed since you opened it. Reload and try again.",
      ],
      [
        "decline",
        "Decline invitation",
        403,
        "Couldn't decline invitation. You don't have permission to do that.",
      ],
    ])(
      "shows friendly failure copy when a Workspace invitation %s fails",
      async (action, buttonName, status, message) => {
        const user = userEvent.setup();
        routeFetch((url, method) => {
          if (url.endsWith(`/invitations/inv_1/${action}`) && method === "POST") {
            return jsonResponse({ error: "policy detail" }, { status });
          }

          if (url.endsWith("/invitations") && method === "GET") {
            return jsonResponse({ invitations: [pendingUserWorkspaceInvitation()] });
          }
        });

        render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

        await user.click(await screen.findByRole("link", { name: /Clinical Workspace/ }));
        await user.click(await screen.findByRole("button", { name: buttonName }));

        await waitFor(() => {
          expect(toastMock.error).toHaveBeenCalledWith(message, expect.anything());
        });
      },
    );
  });

  describe("Workspace member actions", () => {
    it.each([
      ["owner", ["Grace Hopper", "Alan Turing"]],
      ["admin", ["Grace Hopper"]],
      ["member", []],
    ])("shows only the edit controls allowed for the %s role", async (role, editableNames) => {
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces")) return workspaceList(workspace({ role }));

        if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
          return jsonResponse({ users: [
            workspaceMember({ user_id: "user_1", name: "Your account", role }),
            workspaceMember(),
            workspaceMember({ user_id: "user_3", name: "Alan Turing", role: "admin" }),
            ...(role === "owner" ? [] : [workspaceMember({ user_id: "user_4", name: "Katherine Johnson", role: "owner" })]),
          ] });
        }
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      const members = within(await screen.findByRole("region", { name: "Members list" }));
      const editButtons = members.queryAllByRole("button", { name: /^Edit / });
      expect(editButtons.map((button) => button.getAttribute("aria-label"))).toEqual(editableNames.map((name) => `Edit ${name}`));

      if (role === "admin") {
        await userEvent.setup().click(members.getByRole("button", { name: "Edit Grace Hopper" }));

        const dialog = within(await screen.findByRole("dialog", { name: "Manage user" }));
        expect(dialog.getByRole("button", { name: "Remove user" }).disabled).toBe(false);
        expect(dialog.queryByRole("button", { name: /Make / })).toBeNull();
      }
    });

    function routeMemberAction(response) {
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
          return jsonResponse({ users: [workspaceMember()] });
        }

        if (url.endsWith("/workspaces/ws_1/users/user_2") && method === "POST") return response;
      });
    }

    async function openMemberModal() {
      const user = userEvent.setup();
      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
      await user.click(await screen.findByRole("button", { name: "Edit Grace Hopper" }));

      return user;
    }

    async function applyMemberAction(actionName) {
      const user = await openMemberModal();
      await user.click(await screen.findByRole("button", { name: actionName }));
    }

    function memberMutationCalls() {
      return globalThis.fetch.mock.calls.filter(([url, options]) => {
        return String(url).endsWith("/workspaces/ws_1/users/user_2") && options?.method === "POST";
      });
    }

    it.each([
      ["Remove user", "Remove Grace Hopper", "Member removed: Grace Hopper"],
      ["Make owner", "Make owner", "Ownership transferred: Grace Hopper"],
    ])("confirms the %s member action with membership wording", async (actionName, confirmName, message) => {
      routeMemberAction(jsonResponse({ updated: true }));
      const user = await openMemberModal();

      await user.click(await screen.findByRole("button", { name: actionName }));
      await confirmInDialog(user, confirmName);

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith(message, expect.anything());
      });
      expect(screen.queryByRole("dialog", { name: "Manage user" })).toBeNull();
    });

    it("makes admins without a confirmation step", async () => {
      routeMemberAction(jsonResponse({ updated: true }));

      await applyMemberAction("Make admin");

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Member made admin: Grace Hopper", expect.anything());
      });
    });

    describe("demoting an admin", () => {
      function routeAdminAction(response) {
        routeFetch((url, method) => {
          if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
            return jsonResponse({ users: [workspaceMember({ role: "admin" })] });
          }

          if (url.endsWith("/workspaces/ws_1/users/user_2") && method === "POST") return response;
        });
      }

      it("offers Make member for an admin, not for a member", async () => {
        routeMemberAction(jsonResponse({ updated: true }));
        await openMemberModal();

        expect(await screen.findByRole("button", { name: "Make admin" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Make member" })).toBeNull();
      });

      it("confirms before making an admin a member and sends the action", async () => {
        routeAdminAction(jsonResponse({ user_id: "user_2", action: "make_member", role: "member" }));
        const user = await openMemberModal();

        expect(screen.queryByRole("button", { name: "Make admin" })).toBeNull();
        await user.click(await screen.findByRole("button", { name: "Make member" }));

        const dialog = await screen.findByRole("alertdialog", { name: "Make Grace Hopper a member?" });
        expect(
          within(dialog).getByText("They'll keep access but can no longer manage members or workspace settings."),
        ).toBeTruthy();
        expect(memberMutationCalls()).toEqual([]);

        await confirmInDialog(user, "Make member");

        await waitFor(() => {
          expect(toastMock.success).toHaveBeenCalledWith("Admin made member: Grace Hopper", expect.anything());
        });
        expect(JSON.parse(memberMutationCalls()[0][1].body)).toEqual({ action: "make_member" });
        expect(screen.queryByRole("dialog", { name: "Manage user" })).toBeNull();
      });

      it("does nothing when the demotion is cancelled", async () => {
        routeAdminAction(jsonResponse({ updated: true }));
        const user = await openMemberModal();

        await user.click(await screen.findByRole("button", { name: "Make member" }));
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));

        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        expect(memberMutationCalls()).toEqual([]);
        expect(screen.getByRole("dialog", { name: "Manage user" })).toBeTruthy();
      });

      it("keeps a refused demotion inline in the confirmation", async () => {
        routeAdminAction(jsonResponse({ error: { code: "forbidden", message: "policy detail" } }, { status: 403 }));
        const user = await openMemberModal();

        await user.click(await screen.findByRole("button", { name: "Make member" }));
        await confirmInDialog(user, "Make member");

        const dialog = await screen.findByRole("alertdialog");
        expect(await within(dialog).findByText("You don't have permission to do that.")).toBeTruthy();
        expect(toastMock.error).not.toHaveBeenCalled();
      });
    });

    it("asks for confirmation before removing a member and does nothing on Cancel", async () => {
      routeMemberAction(jsonResponse({ updated: true }));
      const user = await openMemberModal();

      await user.click(await screen.findByRole("button", { name: "Remove user" }));

      expect(await screen.findByRole("alertdialog", { name: "Remove Grace Hopper from this workspace?" })).toBeTruthy();
      expect(memberMutationCalls()).toEqual([]);

      await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));

      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(screen.getByRole("button", { name: "Remove user" })).toBeTruthy();
      expect(memberMutationCalls()).toEqual([]);
    });

    it("spells out the consequences of transferring ownership before the request", async () => {
      routeMemberAction(jsonResponse({ updated: true }));
      const user = await openMemberModal();

      await user.click(await screen.findByRole("button", { name: "Make owner" }));

      const dialog = await screen.findByRole("alertdialog", { name: "Make Grace Hopper the owner?" });
      expect(within(dialog).getByText("You'll become an admin and can't undo this yourself.")).toBeTruthy();
      expect(memberMutationCalls()).toEqual([]);

      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    });

    it("keeps the member modal open with a pending label until the removal settles", async () => {
      let finishRemoval;

      const removal = new Promise((resolve) => {
        finishRemoval = resolve;
      });

      routeMemberAction(removal.then(() => jsonResponse({ updated: true })));
      const user = await openMemberModal();

      await user.click(await screen.findByRole("button", { name: "Remove user" }));
      await confirmInDialog(user, "Remove Grace Hopper");

      const pendingButton = screen.getByRole("button", { name: "Removing…" });
      expect(pendingButton.disabled).toBe(true);
      expect(screen.getByRole("dialog", { name: "Manage user" })).toBeTruthy();
      expect(memberMutationCalls()).toHaveLength(1);

      finishRemoval();

      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "Manage user" })).toBeNull();
      });
      expect(toastMock.success).toHaveBeenCalledWith("Member removed: Grace Hopper", expect.anything());
    });

    it("keeps the member modal open for a retry when the removal fails", async () => {
      routeMemberAction(jsonResponse({ error: "policy detail" }, { status: 403 }));
      const user = await openMemberModal();

      await user.click(await screen.findByRole("button", { name: "Remove user" }));
      await confirmInDialog(user, "Remove Grace Hopper");

      const dialog = await screen.findByRole("alertdialog");
      expect(await within(dialog).findByText("You don't have permission to do that.")).toBeTruthy();
      expect(toastMock.error).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: "Manage user" })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: "Remove Grace Hopper" }).disabled).toBe(false);
    });

    it("names the member and the reason when a member action fails", async () => {
      routeMemberAction(jsonResponse({ error: "policy detail" }, { status: 403 }));

      await applyMemberAction("Make admin");

      await waitFor(() => {
        expect(toastMock.error).toHaveBeenCalledWith(
          "Couldn't make Grace Hopper an admin. You don't have permission to do that.",
          expect.anything(),
        );
      });
    });

    it("reports a completed member action as successful even when the background refresh fails", async () => {
      let listCalls = 0;

      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
          listCalls += 1;

          return listCalls === 1
            ? jsonResponse({ users: [workspaceMember()] })
            : jsonResponse({ error: "policy detail" }, { status: 500 });
        }

        if (url.endsWith("/workspaces/ws_1/users/user_2") && method === "POST") return jsonResponse({ updated: true });
      });

      await applyMemberAction("Make admin");

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Member made admin: Grace Hopper", expect.anything());
      });
      expect(toastMock.error).not.toHaveBeenCalled();
    });
  });

  describe("Workspace users list", () => {
    function routeUsers(users) {
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
          return jsonResponse({ users });
        }
      });
    }

    it("counts members with pluralised wording", async () => {
      routeUsers([workspaceMember()]);

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      expect(await screen.findByText("1 member")).toBeTruthy();
      expect(screen.queryByText(/Access is managed/)).toBeNull();
    });

    it("pluralises the member count for several members", async () => {
      routeUsers([workspaceMember(), workspaceMember({ user_id: "user_3", name: "Alan Turing" })]);

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      expect(await screen.findByText("2 members")).toBeTruthy();
    });

    it("shows a retry instead of an empty member list when loading fails", async () => {
      let memberListCalls = 0;
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
          memberListCalls += 1;

          return memberListCalls === 1
            ? jsonResponse({ error: "unavailable" }, { status: 500 })
            : jsonResponse({ users: [workspaceMember()] });
        }
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
      expect(screen.queryByText("No members found.")).toBeNull();

      await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));

      expect(await screen.findByText("Grace Hopper")).toBeTruthy();
      expect(screen.getByText("1 member")).toBeTruthy();
      expect(memberListCalls).toBe(2);
    });

    it("keeps pending invitations visible with a retry when they fail to load", async () => {
      let invitationListCalls = 0;
      routeFetch((url, method) => {
        if (url.endsWith("/workspaces/ws_1/users") && method === "GET") {
          return jsonResponse({ users: [workspaceMember()] });
        }

        if (url.endsWith("/workspaces/ws_1/invitations") && method === "GET") {
          invitationListCalls += 1;

          return invitationListCalls === 1
            ? jsonResponse({ error: "unavailable" }, { status: 500 })
            : jsonResponse({ invitations: [] });
        }
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      expect(await screen.findByRole("heading", { name: "Pending invitations" })).toBeTruthy();
      expect(screen.queryByText("No pending invitations.")).toBeNull();

      await userEvent.setup().click(await screen.findByRole("button", { name: "Try again" }));

      await waitFor(() => expect(invitationListCalls).toBe(2));
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Pending invitations" })).toBeNull());
    });

    it("hides the Joined label when a member has no join date", async () => {
      routeUsers([workspaceMember({ created_at: null })]);

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      expect(await screen.findByText("Grace Hopper")).toBeTruthy();
      expect(screen.queryByText(/Joined/)).toBeNull();
      expect(screen.queryByText("Joined —")).toBeNull();
    });
  });

  it("confirms creating a template through the Template Builder", async () => {
    const user = userEvent.setup();
    routeFetch((url, method) => {
      if (url.endsWith("/templates") && method === "POST") {
        return jsonResponse({ template_id: "tpl_created", name: "Invoice Template" });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Templates/i));
    await user.click(screen.getByRole("button", { name: "Save new template" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Template saved: Invoice Template", expect.anything());
    });
  });

  it("keeps existing template save disabled until the loaded template changes", async () => {
    const user = userEvent.setup();
    globalThis.fetch.mockImplementation(
      mockTemplateFetch({
        id: "tpl_existing",
        name: "Discharge Summary",
        description: "Extract discharge details",
      }),
    );

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Templates/i));

    const saveButton = await screen.findByRole("button", { name: "Save changes" });
    expect(saveButton.disabled).toBe(true);

    await user.clear(screen.getByLabelText("Template name"));
    await user.type(screen.getByLabelText("Template name"), "Updated Discharge Summary");

    expect(saveButton.disabled).toBe(false);

    await user.click(saveButton);

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Template saved: Updated Discharge Summary", expect.anything());
    });
  });

  it("shows a validation toast for invalid template drafts without toasting draft-only edits", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Templates/i));
    await user.click(screen.getByRole("button", { name: "Add field" }));

    expectNoToasts();

    await user.click(screen.getByRole("button", { name: "Save new template" }));

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith("Template draft is incomplete. Fix required fields before saving.", expect.anything());
    });
  });

  it("confirms deleting a template and stays quiet when deletion is cancelled", async () => {
    const user = userEvent.setup();
    globalThis.fetch.mockImplementation(
      mockTemplateFetch({
        id: "tpl_delete",
        name: "Delete Me",
        description: "Template to delete",
      }),
    );

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Templates/i));
    await screen.findByRole("button", { name: "Save changes" });

    await chooseMoreAction(user, "Delete template");
    const cancelDialog = await screen.findByRole("alertdialog", { name: 'Delete "Delete Me"?' });
    await user.click(within(cancelDialog).getByRole("button", { name: "Cancel" }));
    expect(toastMock.success).not.toHaveBeenCalledWith("Template deleted: Delete Me", expect.anything());
    expect(toastMock.error).not.toHaveBeenCalled();

    await chooseMoreAction(user, "Delete template");
    const confirmDialogEl = await screen.findByRole("alertdialog", { name: 'Delete "Delete Me"?' });
    await user.click(within(confirmDialogEl).getByRole("button", { name: "Delete template" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Template deleted: Delete Me", expect.anything());
    });
  });

  it("shows template JSON validation blockers inline without a toast", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Templates/i));
    await chooseMoreAction(user, "View JSON");
    fireEvent.change(screen.getByLabelText("Template JSON"), { target: { value: "{" } });
    await user.click(screen.getByRole("button", { name: "Save JSON" }));

    expect(await screen.findByText(/^This isn't valid JSON/)).not.toBeNull();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it("confirms successful template JSON saves", async () => {
    const user = userEvent.setup();
    routeFetch((url, method) => {
      if (url.endsWith("/templates") && method === "POST") {
        return jsonResponse({ template_id: "tpl_json", name: "Imported Template" });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Templates/i));
    await chooseMoreAction(user, "View JSON");
    fireEvent.change(screen.getByLabelText("Template JSON"), {
      target: { value: JSON.stringify(validTemplatePayload("Imported Template")) },
    });
    await user.click(screen.getByRole("button", { name: "Save JSON" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Template saved: Imported Template", expect.anything());
    });
  });

  it("toasts template JSON clipboard copy success and failure", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Templates/i));
    await chooseMoreAction(user, "View JSON");
    await user.click(screen.getByRole("button", { name: "Copy template JSON" }));

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Template JSON copied", expect.anything());
    });

    await user.click(screen.getByRole("button", { name: "Copy template JSON" }));

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith(
        "Couldn't copy. Select the text and copy it manually.",
        expect.anything(),
      );
    });
  });

  it("confirms a single document upload was queued", async () => {
    const user = userEvent.setup();
    let extractFormData = null;
    let workspaceContextRefreshes = 0;
    routeFetch((url, method, options) => {
      if (url.endsWith("/templates")) return jsonResponse({ templates: [invoiceTemplate()] });

      if (url.endsWith("/extract") && method === "POST") {
        extractFormData = options.body;

        return jsonResponse({ job_id: "job_upload_1" });
      }

      if (url.endsWith("/workspaces/ws_1/context")) {
        workspaceContextRefreshes += 1;

        return jsonResponse({ workspace: workspace() });
      }
    });

    const { container } = render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await uploadFiles(user, container, [new File(["invoice"], "invoice.pdf", { type: "application/pdf" })]);

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("1 document queued", expect.anything());
    });
    expect(extractFormData.get("document")).toBeInstanceOf(File);
    expect(extractFormData.has("image")).toBe(false);
    expect(extractFormData.has("file")).toBe(false);
    expect(screen.getAllByText("Queued").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Documents1" })).toBeTruthy();
    await waitFor(() => {
      expect(workspaceContextRefreshes).toBe(1);
    });
    expect(toastMock.success).not.toHaveBeenCalledWith(expect.stringContaining("Workspace access changed"), expect.anything());
  });

  it("describes accepted files in the upload drop zone", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(screen.getAllByRole("button", { name: "Upload documents" })[0]);

    expect(
      screen.getByText("Choose a template, then add files."),
    ).toBeTruthy();
    expect(screen.getByText("Files")).toBeTruthy();
    expect(screen.getByText("Drop files or click to browse")).toBeTruthy();
    expect(screen.getByText("PDF, PNG, JPG or WEBP · up to 10 MB")).toBeTruthy();
    expect(screen.queryByText("Document file")).toBeNull();
    expect(screen.queryByText("Drag and drop files here")).toBeNull();
    expect(screen.queryByText("No files selected")).toBeNull();
  });

  it("summarizes a mixed multi-file upload with one aggregate toast", async () => {
    const user = userEvent.setup();
    let queueAttempts = 0;
    routeFetch((url, method) => {
      if (url.endsWith("/templates")) return jsonResponse({ templates: [invoiceTemplate()] });

      if (url.endsWith("/extract") && method === "POST") {
        queueAttempts += 1;

        return queueAttempts === 1
          ? jsonResponse({ job_id: "job_upload_1" })
          : jsonResponse({ error: "queue detail" }, { status: 500 });
      }
    });

    const { container } = render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await uploadFiles(user, container, [
      new File(["invoice"], "invoice.pdf", { type: "application/pdf" }),
      new File(["receipt"], "receipt.pdf", { type: "application/pdf" }),
    ]);

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith("1 document queued. Couldn't queue 1.", expect.anything());
    });
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(screen.getByText("receipt.pdf")).toBeTruthy();
    expect(screen.getByText("Couldn't queue this document. Try again.")).toBeTruthy();
    expect(screen.queryByText(/queue detail/)).toBeNull();
  });

  it("keeps polling while a selected document is processing when live updates are unavailable", async () => {
    vi.stubGlobal("WebSocket", undefined);
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    routeFetch((url, method) => {
      if (url.endsWith("/jobs?group_packets=true") && method === "GET") {
        return jobList({
          job_id: "job_processing_1",
          status: "processing",
          source_name: "invoice.pdf",
          template_id: "tpl_document",
          updated_at: "2026-01-03T00:00:01.000Z",
        });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      expect(timeoutSpy.mock.calls.some(([, delay]) => delay >= 5000 && delay <= 6000)).toBe(true);
    });
  });

  it("does not poll obsolete lifecycle metadata as an Extraction job lifecycle state", async () => {
    const legacyJob = {
      job_id: "job_legacy_unknown_1",
      status: "legacy_unknown",
      source_name: "invoice.pdf",
      template_id: "tpl_document",
      created_at: "2026-01-03T00:00:00.000Z",
      updated_at: "2026-01-03T00:00:01.000Z",
    };

    const intervalSpy = vi.spyOn(window, "setInterval").mockReturnValue(123);
    vi.spyOn(window, "clearInterval").mockImplementation(() => {});
    routeFetch((url) => {
      if (url.endsWith("/jobs?group_packets=true")) return jobList(legacyJob);

      if (url.endsWith("/jobs/job_legacy_unknown_1")) return jsonResponse(legacyJob);
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/jobs/job_legacy_unknown_1"),
        expect.any(Object),
      );
    });
    expect(intervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 1000);
  });

  it("stores completed Extraction job details after the Document details load", async () => {
    routeFetch((url, method) => {
      if (url.endsWith("/jobs?group_packets=true") && method === "GET")
        return jobList(completedDocument({ results: [] }));

      if (url.endsWith("/jobs/job_completed_1")) {
        return jsonResponse(
          completedDocument({
            source_preview_url: "blob:http://localhost/source-preview",
            results: [totalResult()],
          }),
        );
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await waitFor(() => {
      const cacheWrite = window.localStorage.setItem.mock.calls.find(
        ([key]) => key === COMPLETED_DOCUMENT_CACHE_STORAGE_KEY,
      );

      expect(cacheWrite).toBeTruthy();
      expect(cacheWrite[1]).toContain("job_completed_1");
      expect(cacheWrite[1]).toContain("$42.00");
      expect(cacheWrite[1]).not.toContain("source_preview_url");
      expect(cacheWrite[1]).not.toContain("blob:http://localhost/source-preview");
    });
  });

  it("renders cached completed Extraction results after refresh for the same accepted Workspace", async () => {
    installLocalStorage(
      { workspaceId: "ws_1", workspaceName: "Research Workspace" },
      {
        [COMPLETED_DOCUMENT_CACHE_STORAGE_KEY]: JSON.stringify({
          ws_1: [completedDocument({ results: [totalResult()] })],
        }),
      },
    );
    routeFetch((url, method) => {
      if (url.endsWith("/jobs?group_packets=true") && method === "GET")
        return jobList(completedDocument({ results: [] }));

      if (url.endsWith("/jobs/job_completed_1")) return new Promise(() => {});
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await userEvent.click(await screen.findByRole("link", { name: /Documents/ }));

    expect(await screen.findByText("$42.00")).toBeTruthy();
  });

  it.each([
    ["invoice.pdf", "application/pdf", "%PDF"],
    ["invoice.png", "image/png", "image"],
  ])(
    "keeps the completed Document preview for %s loaded through unrelated interactions",
    async (sourceName, mimeType, contents) => {
      const { createObjectURL, revokeObjectURL } = stubObjectUrls("blob:document-preview");

      const document = completedDocument({
        source_name: sourceName,
        source_retained: true,
        source_mime_type: mimeType,
        results: [totalResult()],
      });

      let originalRequests = 0;
      routeFetch((url) => {
        if (url.endsWith("/jobs?group_packets=true")) return jobList(document);

        if (url.endsWith("/jobs/job_completed_1")) return jsonResponse(document);

        if (url.endsWith("/jobs/job_completed_1/source")) {
          originalRequests += 1;

          return new Response(contents, { headers: { "content-type": mimeType } });
        }
      });

      await act(async () => {
        render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
      });
      await act(async () => {
        fireEvent.click(navLink(/Documents/));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("radio", { name: "Side by side" }));
      });

      const getPreview = () =>
        mimeType === "application/pdf"
          ? screen.getByTitle(`Preview of ${sourceName}`)
          : screen.getByAltText(`Original ${sourceName}`);

      const preview = getPreview();
      const previewUrl = preview.getAttribute("src");
      expect(originalRequests).toBe(1);

      await act(async () => {
        fireEvent.click(screen.getAllByRole("button", { name: "Upload documents" })[0]);
      });
      expect(screen.getByRole("dialog", { name: "Upload documents" })).toBeTruthy();
      expect(getPreview()).toBe(preview);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
      });
      expect(screen.queryByRole("dialog", { name: "Upload documents" })).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByRole("checkbox", { name: "Select document job_completed_1" }));
      });
      expect(screen.getByRole("checkbox", { name: "Select document job_completed_1" }).checked).toBe(true);

      expect(originalRequests).toBe(1);
      expect(getPreview()).toBe(preview);
      expect(preview.getAttribute("src")).toBe(previewUrl);
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(revokeObjectURL).not.toHaveBeenCalled();
    },
  );

  describe("document deletion", () => {
    async function deleteOpenDocument(deleteResponse, confirmName = "Delete document") {
      const user = userEvent.setup();
      routeFetch((url, method) => {
        if (url.endsWith("/jobs?group_packets=true") && method === "GET") return jobList(failedDocument());

        if (url.endsWith("/jobs/job_failed_1") && method === "DELETE") return deleteResponse;
      });

      render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

      await user.click(navLink(/Documents/));
      await chooseMoreAction(user, "Delete document");
      await confirmInDialog(user, confirmName);
    }

    it("confirms deleting a document", async () => {
      await deleteOpenDocument(jsonResponse({ deleted: true, job_id: "job_failed_1" }));

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Document deleted: invoice.pdf", expect.anything());
      });
      expect(screen.queryByText("job_failed_1")).toBeNull();
    });

    it("treats delete 404 cleanup as already removed", async () => {
      await deleteOpenDocument(jsonResponse({ error: "already gone" }, { status: 404 }));

      await waitFor(() => {
        expect(toastMock.success).toHaveBeenCalledWith("Document already deleted: invoice.pdf", expect.anything());
      });
      expect(screen.queryByText("job_failed_1")).toBeNull();
    });

    it("stays quiet when document deletion confirmation is cancelled", async () => {
      await deleteOpenDocument(undefined, "Cancel");

      expectNoToasts();
    });
  });

  it("deletes all ticked documents as one bulk action", async () => {
    const user = userEvent.setup();
    const deletedDocumentIds = [];
    routeFetch((url, method) => {
      if (url.endsWith("/jobs?group_packets=true") && method === "GET") {
        return jobList(failedDocument(), failedDocument({ job_id: "job_failed_2", source_name: "receipt.pdf" }));
      }

      const deletedDocumentId = ["job_failed_1", "job_failed_2"].find(
        (documentId) => url.endsWith(`/jobs/${documentId}`) && method === "DELETE",
      );

      if (deletedDocumentId) {
        deletedDocumentIds.push(deletedDocumentId);

        return jsonResponse({ deleted: true, job_id: deletedDocumentId });
      }
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Documents/));
    // Ticking one row brings up the selection bar; Ctrl+A in the list ticks the rest.
    await user.click(await screen.findByRole("checkbox", { name: "Select document job_failed_1" }));
    await user.keyboard("{Control>}a{/Control}");
    expect(within(screen.getByRole("group", { name: "Selection" })).getByRole("status").textContent).toBe("2 selected");
    await chooseMoreAction(user, "Delete 2 documents");
    expect(await screen.findByRole("alertdialog", { name: "Delete 2 selected documents?" })).toBeTruthy();
    await confirmInDialog(user, "Delete 2 documents");

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith("Deleted 2 documents", expect.anything());
    });
    expect(deletedDocumentIds.sort()).toEqual(["job_failed_1", "job_failed_2"]);
    expect(screen.queryByRole("checkbox", { name: "Select document job_failed_1" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Select document job_failed_2" })).toBeNull();
  });

  it("exports the open document when no document checkboxes are selected", async () => {
    const user = userEvent.setup();
    const { createObjectURL, revokeObjectURL } = stubObjectUrls("blob:single-export");
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const requestedIds = [];
    routeFetch((url, method, options) => {
      if (url.endsWith("/jobs/export") && method === "POST") {
        requestedIds.push(...JSON.parse(options.body).job_ids);

        return new Response("xlsx", { headers: { "x-exported-job-count": "1" } });
      }

      if (url.endsWith("/jobs?group_packets=true")) return jobList(completedDocument());

      if (url.endsWith("/jobs/job_completed_1")) return jsonResponse(completedDocument());
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
    await user.click(navLink(/Documents/));
    await screen.findByRole("checkbox", { name: "Select document job_completed_1" });
    await user.click(screen.getByRole("button", { name: "Export", exact: true }));
    await waitFor(() => expect(requestedIds).toEqual(["job_completed_1"]));
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:single-export");
  });

  it("exports checked terminal jobs while skipping and locking in-progress selections", async () => {
    const user = userEvent.setup();
    const { createObjectURL, revokeObjectURL } = stubObjectUrls("blob:job-export");
    let downloaded = null;
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click() {
      downloaded = { href: this.href, filename: this.download };
    });
    const exportResponse = deferred();
    const requestedExportIds = [];
    routeFetch((url, method, options) => {
      if (url.endsWith("/jobs/export") && method === "POST") {
        requestedExportIds.push(...JSON.parse(options.body).job_ids);

        return exportResponse.promise;
      }

      if (url.endsWith("/jobs?group_packets=true") && method === "GET") {
        return jobList(
          completedDocument(),
          completedDocument({
            job_id: "job_processing_1",
            source_name: "processing.pdf",
            status: "processing",
            completed_at: null,
          }),
          failedDocument({ job_id: "job_failed_1" }),
        );
      }

      if (url.endsWith("/jobs/job_completed_1") && method === "GET") {
        return jsonResponse(completedDocument());
      }
    });
    const checkbox = (id) => screen.getByRole("checkbox", { name: `Select document ${id}` });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Documents/));
    await user.click(await screen.findByRole("checkbox", { name: "Select document job_completed_1" }));
    await user.click(screen.getByRole("checkbox", { name: "Select all documents" }));
    const exportButton = screen.getByRole("button", { name: "Export 3" });
    expect(exportButton.title).toContain("2 of 3 selected documents are ready");
    expect(await moreActionDisabled(user, "Delete 3 documents")).toBe(false);

    await user.click(exportButton);

    expect(requestedExportIds).toEqual(["job_completed_1", "job_processing_1", "job_failed_1"]);
    expect(screen.getByRole("button", { name: "Exporting…" }).disabled).toBe(true);
    expect(await moreActionDisabled(user, "Delete 3 documents")).toBe(true);
    expect(checkbox("job_completed_1").disabled).toBe(true);

    await act(async () => {
      exportResponse.resolve(
        new Response("xlsx-bytes", {
          status: 200,
          headers: {
            "content-disposition": 'attachment; filename="research-workspace-job-export-2026-08-16-1430.xlsx"',
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "x-exported-job-count": "2",
            "x-skipped-job-count": "1",
          },
        }),
      );
      await exportResponse.promise;
    });

    await waitFor(() => {
      expect(toastMock.success).toHaveBeenCalledWith(
        "Exported 2 documents. Skipped 1 that can't be exported.",
        expect.anything(),
      );
    });
    expect(downloaded).toEqual({
      href: "blob:job-export",
      filename: "research-workspace-job-export-2026-08-16-1430.xlsx",
    });
    expect(createObjectURL).toHaveBeenCalledOnce();
    const [downloadBlob] = createObjectURL.mock.calls[0];
    expect(downloadBlob.size).toBe(10);
    expect(downloadBlob.type).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:job-export");
    expect(screen.getByRole("button", { name: "Export 3" }).disabled).toBe(false);

    for (const id of ["job_completed_1", "job_processing_1", "job_failed_1"]) {
      expect(checkbox(id).checked).toBe(true);
    }
  });

  it("does not toast for background document listing", async () => {
    const user = userEvent.setup();
    routeFetch((url, method) => {
      if (url.endsWith("/jobs?group_packets=true") && method === "GET") return jobList(failedDocument());
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    await user.click(navLink(/Documents/));
    await waitFor(() => {
      expect(screen.getByText("job_failed_1 · Failed")).toBeTruthy();
    });
    expectNoToasts();
  });
});

function installLocalStorage(initialValue, extraEntries = {}) {
  const storage = new Map([
    ["documentextraction.workspace.v1", JSON.stringify(initialValue)],
    ...Object.entries(extraEntries),
  ]);

  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: vi.fn((key) => storage.get(key) ?? null),
      setItem: vi.fn((key, value) => storage.set(key, String(value))),
      removeItem: vi.fn((key) => storage.delete(key)),
      clear: vi.fn(() => storage.clear()),
    },
  });
}

function lastStoredWorkspacePreference() {
  return JSON.parse(window.localStorage.setItem.mock.calls.at(-1)[1]);
}

function installClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  return writeText;
}

function workspaceApiKeyMarkup(input) {
  const markup = input.closest(".workspace-key-field").outerHTML.replaceAll(input.id, "workspace-api-key");
  const hintId = input.getAttribute("aria-describedby");

  // React's generated IDs vary with test order. Preserve the references in the snapshot.
  return hintId ? markup.replaceAll(hintId, "workspace-api-key-hint") : markup;
}

function stubObjectUrls(url) {
  const createObjectURL = vi.fn(() => url);
  const revokeObjectURL = vi.fn();

  class ExportURL extends globalThis.URL {}

  ExportURL.createObjectURL = createObjectURL;
  ExportURL.revokeObjectURL = revokeObjectURL;
  vi.stubGlobal("URL", ExportURL);

  return { createObjectURL, revokeObjectURL };
}

// Confirmations render as an in-app alertdialog; the action button is scoped to the newest one,
// so a dialog left open by an earlier test can't be matched.
// Destructive and rare page actions sit in the "More actions" menu.
async function chooseMoreAction(user, name) {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(screen.getByRole("menuitem", { name }));
}

async function moreActionDisabled(user, name) {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  const disabled = screen.getByRole("menuitem", { name }).disabled;
  await user.keyboard("{Escape}");

  return disabled;
}

function navLink(name) {
  return within(screen.getByRole("navigation", { name: "Main navigation" })).getByRole("link", { name });
}

// The Workspace list comes before the breadcrumb in the DOM, so the first match is the list item.
function listLink(name) {
  return screen.getAllByRole("link", { name })[0];
}

async function confirmInDialog(user, buttonName) {
  const dialog = (await screen.findAllByRole("alertdialog")).at(-1);

  await user.click(within(dialog).getByRole("button", { name: buttonName }));
}

function expectNoToasts() {
  expect(toastMock.success).not.toHaveBeenCalled();
  expect(toastMock.error).not.toHaveBeenCalled();
}

async function uploadFiles(user, container, files) {
  await user.click(screen.getAllByRole("button", { name: "Upload documents" })[0]);
  fireEvent.change(document.querySelector('input[type="file"]'), { target: { files } });
  await user.click(
    within(screen.getByRole("dialog", { name: "Upload documents" })).getByRole("button", { name: "Upload documents" }),
  );
}

function deferred() {
  let resolve;

  const promise = new Promise((next) => {
    resolve = next;
  });

  return { promise, resolve };
}

// Handles the routes a test cares about; anything the handler leaves
// unanswered falls through to the default signed-in Workspace backend.
function routeFetch(handler) {
  globalThis.fetch.mockImplementation((input, options = {}) => {
    const response = handler(String(input), options.method || "GET", options);

    return response === undefined ? mockWorkspaceFetch(input, options) : Promise.resolve(response);
  });
}

function routeApiKeyGeneration({ hasApiKey, apiKey }) {
  routeFetch((url, method) => {
    if (url.endsWith("/workspaces")) return workspaceList(workspace({ has_api_key: hasApiKey }));

    if (url.endsWith("/workspaces/ws_1/api-key") && method === "POST") {
      return jsonResponse({ workspace_id: "ws_1", api_key: apiKey, has_api_key: true });
    }
  });
}

function mockWorkspaceFetch(input) {
  const url = String(input);

  if (url.endsWith("/model-configuration")) {
    return Promise.resolve(
      jsonResponse({
        configured: true,
        credential_status: "configured",
        gateway_url: "http://localhost:1/v1",
        model_name: "test/model",
        revision: 1,
      }),
    );
  }

  if (url.endsWith("/workspaces")) return Promise.resolve(workspaceList(workspace()));

  if (url.endsWith("/invitations")) return Promise.resolve(jsonResponse({ invitations: [] }));

  if (url.endsWith("/templates")) return Promise.resolve(jsonResponse({ templates: [] }));

  if (url.includes("/jobs")) return Promise.resolve(jobList());

  if (url.includes("/users")) return Promise.resolve(jsonResponse({ users: [] }));

  return Promise.resolve(jsonResponse({}));
}

function mockTemplateFetch(template) {
  return (input, options = {}) => {
    const url = String(input);

    if (url.endsWith("/templates") && (!options.method || options.method === "GET")) {
      return Promise.resolve(jsonResponse({ templates: [template] }));
    }

    if (url.endsWith(`/templates/${template.id}`) && options.method === "GET") {
      return Promise.resolve(jsonResponse(validTemplatePayload(template.name, template.description)));
    }

    if (url.endsWith(`/templates/${template.id}`) && options.method === "PATCH") {
      const body = JSON.parse(options.body || "{}");

      return Promise.resolve(jsonResponse({ id: template.id, ...body }));
    }

    if (url.endsWith(`/templates/${template.id}`) && options.method === "DELETE") {
      return Promise.resolve(jsonResponse({ deleted: true }));
    }

    return mockWorkspaceFetch(input, options);
  };
}

function validTemplatePayload(name = "Prescription Template", description = "Extract prescription details") {
  return {
    name,
    description,
    fields: [
      {
        name: "Patient Name",
        description: "Extract the patient name",
        data_type: "string",
      },
    ],
  };
}

function workspace(overrides = {}) {
  return {
    id: "ws_1",
    name: "Research Workspace",
    role: "owner",
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function workspaceList(...workspaces) {
  return jsonResponse({ workspaces });
}

function twoWorkspaceList() {
  return workspaceList(
    workspace(),
    workspace({ id: "ws_2", name: "Clinical Workspace", role: "admin", created_at: "2026-01-02T00:00:00.000Z" }),
  );
}

function jobList(...jobs) {
  return jsonResponse({ jobs, next_cursor: null });
}

function invoiceTemplate() {
  return { id: "tpl_document", name: "Invoice Template" };
}

function totalResult() {
  return { field_id: "total", name: "Total", status: "found", answer: "$42.00" };
}

function pendingInvitation(overrides = {}) {
  return {
    id: "inv_1",
    email: "grace@example.com",
    role: "member",
    status: "pending",
    inviter_display: "Ada Lovelace",
    created_at: "2026-01-01T00:00:00.000Z",
    expires_at: "2026-01-08T00:00:00.000Z",
    ...overrides,
  };
}

function pendingUserWorkspaceInvitation(overrides = {}) {
  return {
    id: "inv_1",
    workspace_id: "ws_invited",
    workspace_name: "Clinical Workspace",
    email: "ada@example.com",
    role: "member",
    status: "pending",
    inviter_display: "Grace Hopper",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    expires_at: "2026-01-08T00:00:00.000Z",
    ...overrides,
  };
}

function workspaceMember(overrides = {}) {
  return {
    user_id: "user_2",
    name: "Grace Hopper",
    email: "grace@example.com",
    role: "member",
    created_at: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

function failedDocument(overrides = {}) {
  return {
    job_id: "job_failed_1",
    status: "failed",
    source_name: "invoice.pdf",
    template_id: "tpl_document",
    current_attempt: 1,
    error_code: "extract_failed",
    error_message: "OCR failed",
    queued_at: "2026-01-03T00:00:00.000Z",
    ...overrides,
  };
}

function completedDocument(overrides = {}) {
  return {
    job_id: "job_completed_1",
    status: "completed",
    source_name: "invoice.pdf",
    template_id: "tpl_document",
    queued_at: "2026-01-03T00:00:00.000Z",
    completed_at: "2026-01-03T00:00:03.000Z",
    results: [],
    ...overrides,
  };
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}
