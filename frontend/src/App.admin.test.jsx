import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

let currentSession;

const authClientMock = {
  listUsers: vi.fn(),
  setRole: vi.fn(),
  banUser: vi.fn(),
  unbanUser: vi.fn(),
  impersonateUser: vi.fn(),
  stopImpersonating: vi.fn(),
  refetchSession: vi.fn(),
  signOut: vi.fn(),
};

const createAuthClient = () => ({
  useSession: () => ({
    data: currentSession,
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
  admin: {
    listUsers: authClientMock.listUsers,
    setRole: authClientMock.setRole,
    banUser: authClientMock.banUser,
    unbanUser: authClientMock.unbanUser,
    impersonateUser: authClientMock.impersonateUser,
    stopImpersonating: authClientMock.stopImpersonating,
  },
});

import { App } from "./App.jsx";

const toast = { error: vi.fn(), success: vi.fn() };

function accountList() {
  return within(screen.getByRole("region", { name: "Account list" }));
}

function accountDetails() {
  return within(screen.getByRole("main"));
}

async function selectAccount(user, email) {
  await user.click((await accountList().findByText(email)).closest("button"));
}

function actionButton(name) {
  return accountDetails().queryByRole("button", { name });
}

// Destructive and rare actions sit in the "More actions" menu; this returns whichever control holds the action.
async function userActionItem(user, actionName) {
  const inline = actionButton(actionName);

  if (inline) return inline;

  const more = accountDetails().queryByRole("button", { name: "More actions" });

  if (!more) return null;

  await user.click(more);

  return screen.queryByRole("menuitem", { name: actionName });
}

async function clickUserAction(user, email, actionName) {
  await selectAccount(user, email);
  await user.click(await userActionItem(user, actionName));
}

// Confirmations render as an in-app alertdialog; the action button is scoped to it.
async function confirmInDialog(user, buttonName) {
  const dialog = await screen.findByRole("alertdialog");

  await user.click(within(dialog).getByRole("button", { name: buttonName }));
}

describe("Application admin page gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installLocalStorage();
    globalThis.fetch = vi.fn(mockWorkspaceFetch);
    currentSession = sessionForRole("user");
    authClientMock.listUsers.mockResolvedValue({
      data: { users: [], total: 0, limit: 25, offset: 0 },
      error: null,
    });
  });

  it("does not show the Admin sidebar item to a regular user", async () => {
    render(<App createAuthClient={createAuthClient} notifications={toast} />);

    expect(await screen.findByRole("link", { name: /Workspaces/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Admin/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "Workspace details" })).toBeTruthy();
    expect(authClientMock.listUsers).not.toHaveBeenCalled();
  });

  it("opens the read-only Installation view and retries load errors", async () => {
    currentSession = sessionForRole("admin");

    const installation = vi.fn()
      .mockImplementationOnce(() => Response.json({ error: { code: "unexpected_error" } }, { status: 500 }))
      .mockImplementationOnce(() => Response.json({
        maintenance: true,
        move_state: "moving",
        machines: [{
          id: "machine-id", name: "Processing A", release: "3.0.0",
          last_seen_at: "2026-12-01T10:00:00.000Z", draining: true, update_required: false,
        }],
        scheduled_export: { last_run_failed: true, last_success_at: "2026-11-30T18:00:00.000Z" },
      }));

    globalThis.fetch = vi.fn((url) => url === "/v1/admin/installation" ? installation() : mockWorkspaceFetch(url));
    window.history.replaceState(null, "", "/admin");
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toast} />);
    await user.click(screen.getByRole("tab", { name: "Installation" }));
    expect(window.location.pathname).toBe("/admin/installation");
    expect(screen.getByRole("heading", { name: "Installation" })).toBeTruthy();
    expect(await screen.findByText("Couldn't load installation status.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Move in progress")).toBeTruthy();
    expect(screen.getByText("In progress")).toBeTruthy();
    expect(screen.getByText("Last run reported an error")).toBeTruthy();
    const row = within(screen.getByRole("row", { name: /Processing A/ }));

    expect(row.getByText("Draining")).toBeTruthy();
    expect(row.getByText("3.0.0")).toBeTruthy();
    expect(row.getByText((_, node) => node?.dateTime === "2026-12-01T10:00:00.000Z")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Account list" })).toBeNull();
    expect(globalThis.fetch.mock.calls.filter(([url]) => url === "/v1/admin/installation").map(([, options]) => options.method)).toEqual(["GET", "GET"]);
  });

  it("does not request installation state when a regular user opens a direct link", async () => {
    window.history.replaceState(null, "", "/admin/installation");
    render(<App createAuthClient={createAuthClient} notifications={toast} />);
    expect(await screen.findByRole("heading", { name: "Page unavailable" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Installation" })).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalledWith("/v1/admin/installation", expect.anything());
  });

  it("pauses signed-in writes immediately after a maintenance response and keeps navigation usable", async () => {
    const request = vi.fn((url, options) => options?.method === "PATCH"
      ? Promise.resolve(Response.json({ error: { code: "maintenance" } }, { status: 503 }))
      : mockWorkspaceFetch(url));

    globalThis.fetch = request;
    render(<App createAuthClient={createAuthClient} notifications={toast} />);
    const user = userEvent.setup();
    const name = await screen.findByRole("textbox", { name: "Workspace name" });

    await user.type(name, " renamed");
    await user.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByText(/Maintenance in progress/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save name" }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Create workspace" }).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Upload documents" }).disabled).toBe(true);
    expect(request.mock.calls.filter(([, options]) => options?.method === "PATCH")).toHaveLength(1);
    await user.click(screen.getByRole("link", { name: /Documents/ }));
    expect(window.location.pathname.endsWith("/documents")).toBe(true);
  });

  it("shows Application admins an Admin sidebar item with no count badge", async () => {
    currentSession = sessionForRole("admin");

    render(<App createAuthClient={createAuthClient} notifications={toast} />);

    const adminButton = await screen.findByRole("link", { name: /^Admin$/ });
    expect(adminButton).toBeTruthy();
    expect(within(adminButton).queryByText(/\d+/)).toBeNull();
  });

  it("shows Page unavailable without admin content when an open Admin page loses its admin role", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");

    const { rerender } = render(<App createAuthClient={createAuthClient} notifications={toast} />);

    await user.click(await screen.findByRole("link", { name: /^Admin$/ }));
    expect(await screen.findByRole("heading", { name: "Admin" })).toBeTruthy();

    // A session store update re-renders the app with the downgraded role.
    currentSession = sessionForRole("user");
    rerender(<App createAuthClient={createAuthClient} notifications={toast} />);

    expect(await screen.findByRole("heading", { name: "Page unavailable" })).toBeTruthy();
    expect(screen.getByText("This page is not available to your account.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Admin" })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Admin$/ })).toBeNull();
  });

  it("lists Application admin users through Better Auth without exposing internal user IDs", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(
      // Midday UTC keeps the rendered local date stable across test time zones.
      adminUser({ id: "user_internal_1", createdAt: "2026-01-02T12:04:05.000Z" }),
      alan({
        id: "user_internal_2",
        emailVerified: false,
        banned: true,
        banReason: "Compromised credentials",
        createdAt: "2025-12-31T20:30:00.000Z",
      }),
    );

    await openAdminPage(user);

    expect(await screen.findByText("Total users 2")).toBeTruthy();
    const list = accountList();
    expect(list.getByText("grace@example.com")).toBeTruthy();
    expect(list.getByText("Grace Hopper")).toBeTruthy();
    expect(list.getByText("alan@example.com")).toBeTruthy();
    expect(list.getByText("Alan Turing")).toBeTruthy();
    expect(list.getByText("Banned")).toBeTruthy();

    // The first account is selected by default.
    const details = accountDetails();
    expect(details.getByRole("heading", { name: "Grace Hopper" })).toBeTruthy();
    expect(details.getByText("Verified")).toBeTruthy();
    expect(details.getByText("Application admin")).toBeTruthy();
    expect(details.getByText("Active")).toBeTruthy();
    expect(details.getByText(/2026-01-02 \d{2}:\d{2}:\d{2}/)).toBeTruthy();

    await selectAccount(user, "alan@example.com");
    expect(details.getByRole("heading", { name: "Alan Turing" })).toBeTruthy();
    expect(details.getByText("Unverified")).toBeTruthy();
    expect(details.getByText("Regular user")).toBeTruthy();
    expect(details.getByText("Banned")).toBeTruthy();
    expect(details.getByText("Compromised credentials")).toBeTruthy();
    expect(screen.queryByText("user_internal_1")).toBeNull();
    expect(screen.queryByText("user_internal_2")).toBeNull();
    expect(authClientMock.listUsers).toHaveBeenCalledWith(listUsersQuery());
  });

  it("searches users as the admin types by the selected field and clears back to the first unfiltered page", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");

    await openAdminPage(user);
    await screen.findByText("Total users 0");

    expect(screen.getByLabelText("Search by").value).toBe("email");
    await user.selectOptions(screen.getByLabelText("Search by"), "name");
    await user.type(screen.getByLabelText("Search users"), "Grace");

    await waitFor(() => {
      expect(authClientMock.listUsers).toHaveBeenLastCalledWith(
        listUsersQuery({
          searchValue: "Grace",
          searchField: "name",
          searchOperator: "contains",
        }),
      );
    });
    // Debouncing keeps keystrokes from each issuing a request.
    expect(authClientMock.listUsers).toHaveBeenCalledTimes(2);

    await user.clear(screen.getByLabelText("Search users"));

    await waitFor(() => {
      expect(authClientMock.listUsers).toHaveBeenLastCalledWith(listUsersQuery());
    });
    expect(screen.getByLabelText("Search users").value).toBe("");
  });

  it("pages through Application admin users with a fixed page size", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    authClientMock.listUsers.mockResolvedValue({
      data: { users: [], total: 30, limit: 25, offset: 0 },
      error: null,
    });

    await openAdminPage(user);
    await screen.findByText("Total users 30");

    await user.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => {
      expect(authClientMock.listUsers).toHaveBeenLastCalledWith(listUsersQuery({ offset: 25 }));
    });
    expect(screen.getByText("Page 2 of 2")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Previous page" }));
    await waitFor(() => {
      expect(authClientMock.listUsers).toHaveBeenLastCalledWith(listUsersQuery());
    });
    expect(screen.getByText("Page 1 of 2")).toBeTruthy();
  });

  it("shows Application admin list loading errors inline", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    authClientMock.listUsers.mockResolvedValue({
      data: null,
      error: { message: "Admin list unavailable" },
    });

    await openAdminPage(user);

    const inlineError = await screen.findByRole("alert");
    expect(within(inlineError).getByText("Couldn't load users.")).toBeTruthy();
    expect(within(inlineError).getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("removes another admin after stronger confirmation but prevents self-demotion", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(currentAdmin(), adminUser());
    authClientMock.setRole.mockResolvedValue({ data: {}, error: null });

    await openAdminPage(user);

    await selectAccount(user, "ada@example.com");
    expect(accountDetails().getByText("Your account")).toBeTruthy();
    expect(await userActionItem(user, "Remove admin")).toBeNull();
    expect(await userActionItem(user, "Ban user")).toBeNull();
    await clickUserAction(user, "grace@example.com", "Remove admin");

    expect(
      await screen.findByRole("alertdialog", { name: "Remove application admin access from grace@example.com?" }),
    ).toBeTruthy();
    await confirmInDialog(user, "Change role");
    await waitFor(() => {
      expect(authClientMock.setRole).toHaveBeenCalledWith({
        userId: "user_admin_2",
        role: "user",
      });
    });
    expect(authClientMock.listUsers).toHaveBeenCalledTimes(2);
  });

  it("shows a failure Action toast without reloading when a role change fails", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(alan());
    authClientMock.setRole.mockResolvedValue({
      data: null,
      error: { message: "Role update denied" },
    });

    await openAdminPage(user);
    await clickUserAction(user, "alan@example.com", "Make admin");
    await confirmInDialog(user, "Change role");

    expect(await within(screen.getByRole("alertdialog")).findByText("Something went wrong. Try again.")).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(accountList().getByText("alan@example.com")).toBeTruthy();
    expect(authClientMock.listUsers).toHaveBeenCalledTimes(1);
    expect(authClientMock.refetchSession).not.toHaveBeenCalled();
    expect(authClientMock.signOut).not.toHaveBeenCalled();

    // Leave the confirmation closed so it doesn't leak into later tests.
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("shows inline validation and does not call Better Auth when a ban reason is missing", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(alan());

    await openAdminPage(user);
    await clickUserAction(user, "alan@example.com", "Ban user");
    await user.click(within(screen.getByRole("dialog", { name: "Ban alan@example.com" })).getByRole("button", { name: "Ban user" }));

    expect(await screen.findByText("Enter a ban reason before banning this user.")).toBeTruthy();
    expect(authClientMock.banUser).not.toHaveBeenCalled();
    expect(authClientMock.listUsers).toHaveBeenCalledTimes(1);
  });

  it("prevents self-ban but allows banning another Application admin through explicit confirmation", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(currentAdmin(), adminUser());

    await openAdminPage(user);

    await selectAccount(user, "ada@example.com");
    expect(await userActionItem(user, "Ban user")).toBeNull();
    await clickUserAction(user, "grace@example.com", "Ban user");

    expect(screen.getByRole("dialog", { name: "Ban grace@example.com" })).toBeTruthy();
    expect(screen.getByText("You're banning another application admin."));
  });

  it("asks before discarding a typed ban reason and keeps the dialog on Keep editing", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(alan());

    await openAdminPage(user);
    await clickUserAction(user, "alan@example.com", "Ban user");
    await user.type(screen.getByLabelText("Reason"), "Compromised account");
    await user.keyboard("{Escape}");

    const prompt = await screen.findByRole("alertdialog", { name: "Discard changes?" });
    await user.click(within(prompt).getByRole("button", { name: "Keep editing" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Ban alan@example.com" })).toBeTruthy();
    expect(authClientMock.banUser).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ban alan@example.com" })).toBeNull());
    expect(authClientMock.banUser).not.toHaveBeenCalled();
  });

  it("shows failure Action toasts without reloading when ban and unban operations fail", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(
      alan(),
      adminUser({ id: "user_banned_1", role: "user", banned: true, banReason: "Compromised credentials" }),
    );
    authClientMock.banUser.mockResolvedValue({ data: null, error: { message: "Ban denied" } });
    authClientMock.unbanUser.mockResolvedValue({ data: null, error: { message: "Unban denied" } });

    await openAdminPage(user);
    await clickUserAction(user, "alan@example.com", "Ban user");
    await user.type(screen.getByLabelText("Reason"), "Compromised account");
    await user.click(within(screen.getByRole("dialog", { name: "Ban alan@example.com" })).getByRole("button", { name: "Ban user" }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Couldn't ban user.", expect.anything());
    });
    expect(screen.getByRole("dialog", { name: "Ban alan@example.com" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await clickUserAction(user, "grace@example.com", "Unban user");
    await user.click(within(screen.getByRole("dialog", { name: "Unban grace@example.com" })).getByRole("button", { name: "Unban user" }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Couldn't unban user.", expect.anything());
    });
    expect(screen.getByRole("dialog", { name: "Unban grace@example.com" })).toBeTruthy();
    expect(authClientMock.listUsers).toHaveBeenCalledTimes(1);
  });

  it("only offers impersonation for active regular users other than the current admin", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(
      currentAdmin(),
      adminUser(),
      adminUser({
        id: "user_banned_1",
        email: "katherine@example.com",
        name: "Katherine Johnson",
        role: "user",
        banned: true,
        banReason: "Compromised credentials",
      }),
      alan(),
    );

    await openAdminPage(user);

    await screen.findByText("Total users 4");
    await selectAccount(user, "ada@example.com");
    expect(actionButton("Impersonate user")).toBeNull();
    await selectAccount(user, "grace@example.com");
    expect(actionButton("Impersonate user")).toBeNull();
    await selectAccount(user, "katherine@example.com");
    expect(actionButton("Impersonate user")).toBeNull();
    await selectAccount(user, "alan@example.com");
    expect(actionButton("Impersonate user")).toBeTruthy();
  });

  it("clears session-scoped UI state, refetches the session, and moves to Workspace after impersonation", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(alan());
    authClientMock.impersonateUser.mockResolvedValue({ data: {}, error: null });
    authClientMock.refetchSession.mockImplementation(() => {
      currentSession = impersonatedSession();

      return Promise.resolve();
    });

    await openAdminPage(user);
    await clickUserAction(user, "alan@example.com", "Impersonate user");
    await confirmInDialog(user, "Impersonate alan@example.com");

    await waitFor(() => {
      expect(authClientMock.refetchSession).toHaveBeenCalled();
    });
    expect(window.localStorage.removeItem).toHaveBeenCalledWith("documentextraction.workspace.v1");
    expect(screen.getByRole("heading", { name: "Workspace details" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Admin" })).toBeNull();
    expect(screen.getByRole("status", { name: "Impersonation mode" })).toBeTruthy();
    await waitFor(() => {
      expect(globalThis.fetch.mock.calls.filter(([input]) => String(input).endsWith("/workspaces"))).toHaveLength(2);
    });
    expect(authClientMock.listUsers).toHaveBeenCalledTimes(1);
  });

  it("shows recoverable failure feedback without losing admin list state when impersonation fails", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    listUsersReturns(alan());
    authClientMock.impersonateUser.mockResolvedValue({
      data: null,
      error: { message: "Impersonation denied" },
    });

    await openAdminPage(user);
    await clickUserAction(user, "alan@example.com", "Impersonate user");
    await confirmInDialog(user, "Impersonate alan@example.com");

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Couldn't start impersonation.", expect.anything());
    });
    expect(accountDetails().getByRole("heading", { name: "Alan Turing" })).toBeTruthy();
    expect(accountList().getByText("alan@example.com")).toBeTruthy();
    expect(authClientMock.refetchSession).not.toHaveBeenCalled();
    expect(window.localStorage.removeItem).not.toHaveBeenCalledWith("documentextraction.workspace.v1");
    expect(authClientMock.listUsers).toHaveBeenCalledTimes(1);
  });

  it("shows an impersonation indicator naming the impersonated user without exposing the original admin ID", async () => {
    currentSession = impersonatedSession();

    render(<App createAuthClient={createAuthClient} notifications={toast} />);

    const indicator = await screen.findByRole("status", { name: "Impersonation mode" });
    expect(within(indicator).getByText("Viewing as alan@example.com")).toBeTruthy();
    expect(within(indicator).queryByText("admin_internal_1")).toBeNull();
  });

  it("stops impersonating immediately through Better Auth and disables the action while in flight", async () => {
    const user = userEvent.setup();
    currentSession = impersonatedSession();
    const stopRequest = deferred();
    authClientMock.stopImpersonating.mockReturnValue(stopRequest.promise);

    render(<App createAuthClient={createAuthClient} notifications={toast} />);

    const stopButton = await screen.findByRole("button", { name: "Stop impersonating" });
    await user.click(stopButton);

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(authClientMock.stopImpersonating).toHaveBeenCalledWith();
    expect(stopButton.disabled).toBe(true);

    stopRequest.resolve({ data: {}, error: null });
    await waitFor(() => {
      expect(stopButton.disabled).toBe(false);
    });
  });

  it("clears session-scoped UI state, refetches the session, returns to Admin, and shows success feedback after stopping impersonation", async () => {
    const user = userEvent.setup();
    currentSession = impersonatedSession();
    authClientMock.stopImpersonating.mockResolvedValue({ data: {}, error: null });
    authClientMock.refetchSession.mockImplementation(() => {
      currentSession = sessionForRole("admin");

      return Promise.resolve();
    });

    render(<App createAuthClient={createAuthClient} notifications={toast} />);
    await user.click(await screen.findByRole("button", { name: "Stop impersonating" }));

    await waitFor(() => {
      expect(authClientMock.refetchSession).toHaveBeenCalled();
    });
    expect(window.localStorage.removeItem).toHaveBeenCalledWith("documentextraction.workspace.v1");
    expect(await screen.findByRole("heading", { name: "Admin" })).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith("Impersonation stopped", expect.anything());
    await waitFor(() => {
      expect(globalThis.fetch.mock.calls.filter(([input]) => String(input).endsWith("/workspaces"))).toHaveLength(2);
    });
  });

  it("shows recoverable failure feedback without clearing state or hiding the impersonation indicator when stopping fails", async () => {
    const user = userEvent.setup();
    currentSession = impersonatedSession();
    authClientMock.stopImpersonating.mockResolvedValue({
      data: null,
      error: { message: "Stop denied" },
    });

    render(<App createAuthClient={createAuthClient} notifications={toast} />);
    await user.click(await screen.findByRole("button", { name: "Stop impersonating" }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Couldn't stop impersonation.", expect.anything());
    });
    expect(screen.getByRole("status", { name: "Impersonation mode" })).toBeTruthy();
    expect(screen.getByText("Viewing as alan@example.com")).toBeTruthy();
    expect(authClientMock.refetchSession).not.toHaveBeenCalled();
    expect(window.localStorage.removeItem).not.toHaveBeenCalledWith("documentextraction.workspace.v1");
  });

  it("keeps the Application admin page available while Workspace context is loading", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    globalThis.fetch = vi.fn((input) =>
      String(input).endsWith("/workspaces") ? new Promise(() => {}) : mockWorkspaceFetch(input),
    );

    await openAdminPage(user);

    expect(await screen.findByRole("heading", { name: "Admin" })).toBeTruthy();
    expect(await screen.findByText("Total users 0")).toBeTruthy();
  });

  it("keeps the Application admin page available during Workspace resolution error", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");
    globalThis.fetch = vi.fn((input) =>
      String(input).endsWith("/workspaces")
        ? Promise.resolve(jsonResponse({ error: "failed" }, { status: 500 }))
        : mockWorkspaceFetch(input),
    );

    render(<App createAuthClient={createAuthClient} notifications={toast} />);
    expect(await screen.findByText("Workspaces couldn't be loaded.")).toBeTruthy();
    await user.click(await screen.findByRole("link", { name: /^Admin$/ }));

    expect(await screen.findByRole("heading", { name: "Admin" })).toBeTruthy();
    expect(await screen.findByText("Total users 0")).toBeTruthy();
  });

  it("shows account-management context without Workspace or out-of-scope account controls", async () => {
    const user = userEvent.setup();
    currentSession = sessionForRole("admin");

    await openAdminPage(user);

    expect(await screen.findByRole("heading", { name: "Admin" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Admin" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Account list" })).toBeTruthy();
    expect(screen.queryByRole("banner", { name: "Workspace overview" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create workspace" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create user" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete user" })).toBeNull();
    expect(screen.queryByRole("button", { name: /password/i })).toBeNull();
    expect(screen.queryByText(/Workspace membership/i)).toBeNull();
    expect(screen.queryByText(/Audit log/i)).toBeNull();
  });
});

async function openAdminPage(user) {
  render(<App createAuthClient={createAuthClient} notifications={toast} />);
  await user.click(await screen.findByRole("link", { name: /^Admin$/ }));
}

function listUsersQuery(overrides = {}) {
  return { query: { limit: 25, offset: 0, sortBy: "createdAt", sortDirection: "desc", ...overrides } };
}

function listUsersReturns(...users) {
  authClientMock.listUsers.mockResolvedValue({
    data: { users, total: users.length, limit: 25, offset: 0 },
    error: null,
  });
}

function adminUser(overrides = {}) {
  return {
    id: "user_admin_2",
    email: "grace@example.com",
    name: "Grace Hopper",
    emailVerified: true,
    role: "admin",
    banned: false,
    banReason: null,
    createdAt: "2026-01-03T03:04:05.000Z",
    ...overrides,
  };
}

function currentAdmin() {
  return adminUser({ id: "user_1", email: "ada@example.com", name: "Ada Lovelace" });
}

function alan(overrides = {}) {
  return adminUser({
    id: "user_regular_1",
    email: "alan@example.com",
    name: "Alan Turing",
    role: "user",
    createdAt: "2026-01-02T03:04:05.000Z",
    ...overrides,
  });
}

function sessionForRole(role) {
  return {
    user: {
      id: "user_1",
      name: "Ada Lovelace",
      email: "ada@example.com",
      role,
    },
  };
}

function impersonatedSession() {
  return {
    user: {
      id: "user_regular_1",
      name: "Alan Turing",
      email: "alan@example.com",
      role: "user",
    },
    session: {
      impersonatedBy: "admin_internal_1",
    },
  };
}

function deferred() {
  let resolve;

  const promise = new Promise((promiseResolve) => {
    resolve = promiseResolve;
  });

  return { promise, resolve };
}

function installLocalStorage() {
  const storage = new Map([
    ["documentextraction.workspace.v1", JSON.stringify({ workspaceId: "ws_1", workspaceName: "Research Workspace" })],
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

function mockWorkspaceFetch(input) {
  const url = String(input);

  if (url.endsWith("/workspaces")) {
    return Promise.resolve(
      jsonResponse({
        workspaces: [{ id: "ws_1", name: "Research Workspace", role: "owner", created_at: "2026-01-01T00:00:00.000Z" }],
      }),
    );
  }

  if (url.endsWith("/invitations")) return Promise.resolve(jsonResponse({ invitations: [] }));

  if (url.endsWith("/templates")) return Promise.resolve(jsonResponse({ templates: [] }));

  if (url.includes("/jobs")) return Promise.resolve(jsonResponse({ jobs: [], next_cursor: null }));

  if (url.includes("/users")) return Promise.resolve(jsonResponse({ users: [] }));

  return Promise.resolve(jsonResponse({}));
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}
