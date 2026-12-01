import { toast as realToast } from "sonner";
import React, { useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const authClientMock = {
  useSession: vi.fn(),
  signInEmail: vi.fn(),
  signInSocial: vi.fn(),
  signUpEmail: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  signOut: vi.fn(),
  refetchSession: vi.fn(),
};

const toastMock = {
  error: vi.fn(),
  success: vi.fn(),
};

const createAuthClient = () => ({
  useSession: authClientMock.useSession,
  signIn: {
    email: authClientMock.signInEmail,
    social: authClientMock.signInSocial,
  },
  signUp: {
    email: authClientMock.signUpEmail,
  },
  requestPasswordReset: authClientMock.requestPasswordReset,
  resetPassword: authClientMock.resetPassword,
  signOut: authClientMock.signOut,
});

import { App } from "./App.jsx";
import { DEFAULT_RUNTIME_CONFIGURATION } from "./lib/runtimeConfiguration";

// These existing cases exercise deployments with Google and delivered email.
const configuration = {
  ...DEFAULT_RUNTIME_CONFIGURATION,
  auth: {
    ...DEFAULT_RUNTIME_CONFIGURATION.auth,
    googleEnabled: true,
    requireEmailVerification: true,
    mailDelivery: "cloudflare",
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  authClientMock.useSession.mockReturnValue({
    data: null,
    isPending: false,
    refetch: authClientMock.refetchSession,
  });
  window.history.replaceState(null, "", "/");
  const storage = new Map();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: vi.fn((key) => storage.get(key) ?? null),
      setItem: vi.fn((key, value) => storage.set(key, String(value))),
      removeItem: vi.fn((key) => storage.delete(key)),
      clear: vi.fn(() => storage.clear()),
    },
  });
});

// Form problems are one toast that the next problem replaces; the field itself is only outlined.
function expectFormToast(message) {
  expect(toastMock.error).toHaveBeenLastCalledWith(message, expect.objectContaining({ id: "auth-form" }));
  expect(screen.queryByText(message)).toBeNull();
}

const SIGNED_IN_SESSION = {
  user: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com" },
  session: { id: "s_1" },
};

// useSession reads a store, so a test can start or end the session the way the server would.
function installSessionStore(session) {
  const store = { session, listeners: new Set() };

  store.setSession = (next) => {
    store.session = next;

    for (const listener of store.listeners) listener();
  };

  authClientMock.useSession.mockImplementation(() => ({
    data: useSyncExternalStore(
      (listener) => {
        store.listeners.add(listener);

        return () => store.listeners.delete(listener);
      },
      () => store.session,
    ),
    isPending: false,
    refetch: authClientMock.refetchSession,
  }));

  return store;
}

it("shows signed-out maintenance copy and pauses both sign-in methods", () => {
  const shared = { createAuthClient, notifications: toastMock };
  const { rerender } = render(<App {...shared} configuration={{ ...configuration, maintenance: true }} />);
  const message = screen.getByText("Sign-in and account changes are paused during maintenance.");

  expect(message.getAttribute("role")).toBe("status");
  expect(screen.getByRole("button", { name: "Sign in" }).disabled).toBe(true);
  expect(screen.getByRole("button", { name: /Google/ }).disabled).toBe(true);
  const form = screen.getByRole("button", { name: "Sign in" }).closest("form");

  fireEvent.submit(form);
  expect(authClientMock.signInEmail).not.toHaveBeenCalled();
  rerender(<App {...shared} configuration={configuration} />);
  expect(message.textContent).toBe("");
  expect(screen.getByRole("button", { name: "Sign in" }).disabled).toBe(false);
});

async function fillSignUp(user, { name = "Ada Lovelace", password = "Password1!", confirmPassword = password } = {}) {
  await user.click(screen.getByRole("button", { name: "Sign up" }));
  await user.type(screen.getByLabelText("Name"), name);
  await user.type(screen.getByLabelText("Email"), "ada@example.com");
  await user.type(screen.getByLabelText("Password"), password);
  await user.type(screen.getByLabelText("Confirm password"), confirmPassword);
}

describe("auth sign-in feedback", () => {
  it("keeps the app frame with a loading status while the session loads, without the sign-in form", () => {
    authClientMock.useSession.mockReturnValue({ data: null, isPending: true, refetch: authClientMock.refetchSession });

    const { container } = render(
      <App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />,
    );

    expect(container.querySelector(".app-frame")).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("outlines empty sign-in fields and toasts the first problem", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expectFormToast("Enter your email address.");
    expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Password").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Email")).toBe(document.activeElement);
  });

  it("shows a failure toast when email sign-in fails", async () => {
    const user = userEvent.setup();
    authClientMock.signInEmail.mockResolvedValue({
      error: { message: "No user exists for ada@example.com" },
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.type(screen.getByLabelText("Email"), "ada@example.com");
    await user.type(screen.getByLabelText("Password"), "wrong-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Sign in failed. Check your email and password and try again.",
        expect.any(Object),
      ),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByLabelText("Email").value).toBe("ada@example.com");
  });

  it("tells an unverified email/password user to verify their email and that a new link was sent", async () => {
    const user = userEvent.setup();
    authClientMock.signInEmail.mockResolvedValue({
      error: { message: "Email not verified" },
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.type(screen.getByLabelText("Email"), "ada@example.com");
    await user.type(screen.getByLabelText("Password"), "Password1!");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Verify your email before signing in. We sent you a new account verification link.",
        expect.objectContaining({ duration: Infinity }),
      ),
    );
    expect(authClientMock.refetchSession).not.toHaveBeenCalled();
  });

  it("shows a failure toast when Google sign-in cannot start", async () => {
    const user = userEvent.setup();
    authClientMock.signInSocial.mockResolvedValue({
      error: { message: "OAuth client_id is invalid" },
    });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Sign in with Google" }));

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        "Couldn't start Google sign-in.",
        expect.objectContaining({ action: expect.objectContaining({ label: "Try again" }) }),
      ),
    );
    expect(toastMock.error.mock.calls[0][0]).not.toContain("OAuth");
  });

  it.each([
    ["/workspaces/ws_1/templates/tpl_1", "/workspaces/ws_1/templates/tpl_1"],
    ["/reset-password?error=invalid_token", ""],
  ])("uses a usable Google sign-in callback from %s", async (path, callbackPath) => {
    window.history.replaceState(null, "", path);
    authClientMock.signInSocial.mockResolvedValue({ error: null });
    render(
      <App
        createAuthClient={createAuthClient}
        notifications={toastMock}
        configuration={{ ...configuration, auth: { ...configuration.auth, emailPasswordEnabled: false } }}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Sign in with Google" }));

    expect(authClientMock.signInSocial).toHaveBeenCalledWith({
      provider: "google",
      callbackURL: window.location.origin + callbackPath,
      errorCallbackURL: window.location.origin + callbackPath,
    });
  });

  it("submits sign-in when Enter is pressed in the sign-in form", async () => {
    const user = userEvent.setup();
    authClientMock.signInEmail.mockResolvedValue({ error: null });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.type(screen.getByLabelText("Email"), "ada@example.com");
    await user.type(screen.getByLabelText("Password"), "valid-password{Enter}");

    expect(screen.getByLabelText("Password").value).toBe("");
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it("renders one rich-colors Sonner toaster on the auth screen", async () => {
    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);
    let toastId;
    await act(async () => {
      toastId = realToast.success("Toast appearance test");
    });

    try {
      const message = await screen.findByText("Toast appearance test");
      expect(document.querySelectorAll("[data-sonner-toaster]")).toHaveLength(1);
      expect(message.closest("[data-sonner-toast]").dataset.richColors).toBe("true");
    } finally {
      act(() => {
        realToast.dismiss(toastId);
      });
    }
  });

  it("does not initialize auth form values from Stored workspace preference", async () => {
    window.localStorage.getItem.mockReturnValue(
      JSON.stringify({
        workspaceId: "ws_1",
        workspaceName: "Research Workspace",
        authName: "Ada Lovelace",
        authEmail: "ada@example.com",
      }),
    );

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    expect(screen.getByLabelText("Email").value).toBe("");

    await userEvent.click(screen.getByRole("button", { name: "Sign up" }));

    expect(screen.getByLabelText("Name").value).toBe("");
    expect(screen.getByLabelText("Email").value).toBe("");
  });

  it("ignores the legacy Image Extraction workspace storage key", () => {
    const legacyValue = JSON.stringify({
      workspaceId: "legacy_ws",
      workspaceName: "Legacy Workspace",
      authEmail: "legacy@example.com",
    });

    window.localStorage.getItem.mockImplementation((key) =>
      key === "imageextraction.workspace.v1" ? legacyValue : null,
    );

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    expect(window.localStorage.getItem).toHaveBeenCalledWith("documentextraction.workspace.v1");
    expect(window.localStorage.getItem).not.toHaveBeenCalledWith("imageextraction.workspace.v1");
    expect(window.localStorage.setItem).not.toHaveBeenCalledWith("documentextraction.workspace.v1", legacyValue);
    expect(screen.getByLabelText("Email").value).toBe("");
  });

  it("opens Account password reset request mode from sign-in while preserving the typed email", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.type(screen.getByLabelText("Email"), "ada@example.com");
    await user.click(screen.getByRole("button", { name: "Forgot password?" }));

    expect(screen.getByRole("heading", { name: "Reset password" })).toBeTruthy();
    expect(screen.getByLabelText("Email").value).toBe("ada@example.com");
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("toasts a missing email and does not call auth when Account password reset request email is missing", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Forgot password?" }));
    await user.click(screen.getByRole("button", { name: "Send reset link" }));

    expectFormToast("Enter your email address.");
    expect(authClientMock.requestPasswordReset).not.toHaveBeenCalled();
  });

  it("toasts that the reset link was sent and returns to sign in", async () => {
    const user = userEvent.setup();
    authClientMock.requestPasswordReset.mockResolvedValue({ error: null });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.type(screen.getByLabelText("Email"), "ada@example.com");
    await user.click(screen.getByRole("button", { name: "Forgot password?" }));
    await user.click(screen.getByRole("button", { name: "Send reset link" }));

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        "If an account exists for ada@example.com, we sent it a reset link.",
        expect.objectContaining({ duration: Infinity }),
      ),
    );
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("shows Account password reset recovery when the reset link has no token", async () => {
    window.history.replaceState(null, "", "/reset-password");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    expect(authClientMock.useSession).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Reset link is missing or invalid" })).toBeTruthy();
    expect(screen.getByText("Request a new link to continue.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.getByRole("button", { name: "Request a new reset link" })).toBeTruthy();
  });

  it("shows Account password reset recovery when Better Auth reports a token error", async () => {
    window.history.replaceState(null, "", "/reset-password?error=invalid_token");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    expect(authClientMock.useSession).not.toHaveBeenCalled();
    expect(
      screen.getByRole("heading", {
        name: "Reset link has expired or is invalid",
      }),
    ).toBeTruthy();
    expect(screen.getByText("This link has expired or was already used.")).toBeTruthy();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.getByRole("button", { name: "Request a new reset link" })).toBeTruthy();
  });

  it("opens Account password reset request mode from a reset link recovery state", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/reset-password");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Request a new reset link" }));

    expect(authClientMock.useSession).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Reset password" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send reset link" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("shows a new-password form when an Account password reset token is present", () => {
    window.history.replaceState(null, "", "/reset-password?token=abc123");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    expect(authClientMock.useSession).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Set new password" })).toBeTruthy();
    expect(screen.getByLabelText("New password")).toBeTruthy();
    expect(screen.getByLabelText("Confirm new password")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Set new password" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Reset link/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
  });

  it("blocks Account password reset submission until the new password satisfies policy", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/reset-password?token=abc123");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.type(screen.getByLabelText("New password"), "password");

    expect(screen.queryByText("At least 8 characters")).toBeNull();
    expect(screen.getByText("One uppercase letter")).toBeTruthy();
    expect(screen.getByText("One number")).toBeTruthy();
    expect(screen.getByText("One special character")).toBeTruthy();

    await user.type(screen.getByLabelText("Confirm new password"), "password");
    await user.click(screen.getByRole("button", { name: "Set new password" }));

    expect(authClientMock.resetPassword).not.toHaveBeenCalled();
    expectFormToast("Password doesn't meet all the requirements below.");
    expect(screen.getByLabelText("New password").getAttribute("aria-invalid")).toBe("true");
  });

  it("blocks Account password reset when confirmation does not match", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/reset-password?token=abc123");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    const newPasswordInput = screen.getByLabelText("New password");
    const confirmPasswordInput = screen.getByLabelText("Confirm new password");

    await user.type(newPasswordInput, "Password1!");
    await user.type(confirmPasswordInput, "Password2!");
    await user.tab();

    expectFormToast("Passwords do not match.");
    expect(confirmPasswordInput.getAttribute("aria-invalid")).toBe("true");

    await user.click(screen.getByRole("button", { name: "Set new password" }));

    expect(authClientMock.resetPassword).not.toHaveBeenCalled();
  });

  it("shows the maximum length on password reset and accepts a password at the limit", async () => {
    const user = userEvent.setup();
    const password = "Strong1!" + "a".repeat(120);
    authClientMock.resetPassword.mockResolvedValue({ error: null });
    window.history.replaceState(null, "", "/reset-password?token=abc123");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    const newPassword = screen.getByLabelText("New password");
    const confirmation = screen.getByLabelText("Confirm new password");
    const submit = screen.getByRole("button", { name: "Set new password" });
    fireEvent.change(newPassword, { target: { value: password + "a" } });
    fireEvent.change(confirmation, { target: { value: password + "a" } });
    await user.click(submit);

    expect(screen.getByText("At most 128 characters")).toBeTruthy();
    expect(authClientMock.resetPassword).not.toHaveBeenCalled();

    fireEvent.change(newPassword, { target: { value: password } });
    fireEvent.change(confirmation, { target: { value: password } });
    expect(screen.queryByText("At most 128 characters")).toBeNull();
    await user.click(submit);

    expect(authClientMock.resetPassword).toHaveBeenCalledWith({ newPassword: password, token: "abc123" });
  });

  it("toasts a completed Account password reset", async () => {
    const user = userEvent.setup();
    authClientMock.resetPassword.mockResolvedValue({ error: null });
    window.history.replaceState(null, "", "/reset-password?token=abc123");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.type(screen.getByLabelText("New password"), "Password1!");
    await user.type(screen.getByLabelText("Confirm new password"), "Password1!");
    await user.click(screen.getByRole("button", { name: "Set new password" }));

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        "Password reset. Sign in with your new password.",
        expect.any(Object),
      ),
    );
  });
});

describe("auth sign-up password policy feedback", () => {
  it("requires confirm password for sign-up without sending it to auth", async () => {
    const user = userEvent.setup();
    authClientMock.signUpEmail.mockResolvedValue({ error: null });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(screen.getByLabelText("Confirm password")).toBeTruthy();

    await user.type(screen.getByLabelText("Name"), "Ada Lovelace");
    await user.type(screen.getByLabelText("Email"), "ada@example.com");
    await user.type(screen.getByLabelText("Password"), "Password1!");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(authClientMock.signUpEmail).not.toHaveBeenCalled();
    expectFormToast("Confirm your password.");

    await user.type(screen.getByLabelText("Confirm password"), "Password1!");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        "Account created. Open the verification link we sent to ada@example.com.",
        expect.objectContaining({ duration: Infinity }),
      ),
    );
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByLabelText("Email").value).toBe("ada@example.com");
  });

  it("shows password mismatch feedback until sign-up passwords match", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Sign up" }));

    const passwordInput = screen.getByLabelText("Password");
    const confirmPasswordInput = screen.getByLabelText("Confirm password");

    await user.type(confirmPasswordInput, "Password1!");
    await user.tab();

    expectFormToast("Passwords do not match.");
    expect(confirmPasswordInput.getAttribute("aria-invalid")).toBe("true");

    await user.type(passwordInput, "Password1!");

    expect(confirmPasswordInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("outlines the confirm field and toasts the mismatch when sign-up is submitted", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await fillSignUp(user, { confirmPassword: "Password2!" });
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(authClientMock.signUpEmail).not.toHaveBeenCalled();
    expectFormToast("Passwords do not match.");
    expect(screen.getByLabelText("Confirm password").getAttribute("aria-invalid")).toBe("true");
  });

  it("clears password validation state when switching auth modes while preserving identity fields", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await fillSignUp(user, { confirmPassword: "Password2!" });
    await user.tab();

    expect(screen.getByLabelText("Confirm password").getAttribute("aria-invalid")).toBe("true");

    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(screen.getByLabelText("Email").value).toBe("ada@example.com");
    expect(screen.getByLabelText("Password").value).toBe("");

    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(screen.getByLabelText("Name").value).toBe("Ada Lovelace");
    expect(screen.getByLabelText("Email").value).toBe("ada@example.com");
    expect(screen.getByLabelText("Password").value).toBe("");
    expect(screen.getByLabelText("Confirm password").value).toBe("");
    expect(screen.getByLabelText("Confirm password").getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByText("At least 8 characters")).toBeNull();
  });

  it("submits account creation when Enter is pressed in the sign-up form", async () => {
    const user = userEvent.setup();
    authClientMock.signUpEmail.mockResolvedValue({ error: null });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await fillSignUp(user, { confirmPassword: "Password1!{Enter}" });

    await waitFor(() => expect(authClientMock.signUpEmail).toHaveBeenCalledOnce());
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it("shows only unmet account password policy requirements while composing a sign-up password", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(screen.queryByText("At least 8 characters")).toBeNull();

    await user.type(screen.getByLabelText("Password"), "abc");

    expect(screen.getByText("At least 8 characters")).toBeTruthy();
    expect(screen.getByText("One uppercase letter")).toBeTruthy();
    expect(screen.getByText("One number")).toBeTruthy();
    expect(screen.getByText("One special character")).toBeTruthy();
    expect(screen.getByLabelText("Password").getAttribute("aria-describedby")).toBe("auth-password-requirements");

    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "Password1!");

    expect(screen.queryByText("At least 8 characters")).toBeNull();
    expect(screen.queryByText("One uppercase letter")).toBeNull();
    expect(screen.queryByText("One number")).toBeNull();
    expect(screen.queryByText("One special character")).toBeNull();
  });

  it("blocks sign-up with an unmet account password policy and toasts the problem", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await fillSignUp(user, { password: "password" });
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(authClientMock.signUpEmail).not.toHaveBeenCalled();
    expectFormToast("Password doesn't meet all the requirements below.");
  });

  it("shows the maximum length on sign-up and accepts a password at the limit", async () => {
    const user = userEvent.setup();
    const password = "Strong1!" + "a".repeat(120);
    authClientMock.signUpEmail.mockResolvedValue({ error: null });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await fillSignUp(user);

    const input = screen.getByLabelText("Password");
    const confirmation = screen.getByLabelText("Confirm password");
    const submit = screen.getByRole("button", { name: "Create account" });
    fireEvent.change(input, { target: { value: password + "a" } });
    fireEvent.change(confirmation, { target: { value: password + "a" } });
    await user.click(submit);

    expect(screen.getByText("At most 128 characters")).toBeTruthy();
    expect(authClientMock.signUpEmail).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: password } });
    fireEvent.change(confirmation, { target: { value: password } });
    expect(screen.queryByText("At most 128 characters")).toBeNull();
    await user.click(submit);

    expect(authClientMock.signUpEmail).toHaveBeenCalledWith(expect.objectContaining({ password }));
  });

  it("outlines every missing sign-up field and toasts the first", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await user.click(screen.getByRole("button", { name: "Sign up" }));
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(authClientMock.signUpEmail).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledOnce();
    expectFormToast("Enter your name.");

    for (const label of ["Name", "Email", "Password", "Confirm password"]) {
      expect(screen.getByLabelText(label).getAttribute("aria-invalid")).toBe("true");
    }

    expect(screen.getByLabelText("Name")).toBe(document.activeElement);
  });

  it.each([
    [
      "the email is already in use",
      "User already exists for ada@example.com",
      "An account already exists for this email. Sign in instead.",
    ],
    ["the email is invalid", "Invalid email address", "Enter a valid email address and try again."],
    ["an unknown reason", "Database constraint failed near secret_table", "Couldn't create account. Try again."],
  ])("shows one safe, actionable failure toast when sign-up fails because %s", async (_reason, serverMessage, alertMessage) => {
    const user = userEvent.setup();
    authClientMock.signUpEmail.mockResolvedValue({ error: { message: serverMessage } });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    await fillSignUp(user);
    await user.click(screen.getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(alertMessage, expect.any(Object)));
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(toastMock.error.mock.calls[0][0]).not.toContain("ada@example.com");
    expect(toastMock.error.mock.calls[0][0]).not.toContain("Database");
  });
});

describe("deployment auth configuration", () => {
  it("hides unconfigured providers", () => {
    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);

    expect(screen.queryByRole("button", { name: "Sign in with Google" })).toBeNull();
    expect(screen.getByText("Don't have an account?")).toBeTruthy();
  });

  it("shows only Google for a provider-only deployment", () => {
    render(
      <App
        createAuthClient={createAuthClient}
        notifications={toastMock}
        configuration={{ ...configuration, auth: { ...configuration.auth, emailPasswordEnabled: false } }}
      />,
    );
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Forgot password?" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in with Google" })).toBeTruthy();
  });

  it("explains local verification when explicitly enabled", async () => {
    const user = userEvent.setup();
    authClientMock.signUpEmail.mockResolvedValue({ data: { user: { email: "ada@example.com" } } });
    render(
      <App
        createAuthClient={createAuthClient}
        notifications={toastMock}
        configuration={{
          ...DEFAULT_RUNTIME_CONFIGURATION,
          auth: { ...DEFAULT_RUNTIME_CONFIGURATION.auth, requireEmailVerification: true },
        }}
      />,
    );
    await fillSignUp(user, { name: "Ada" });
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        "Account created. Run `document-extraction mail` to open the verification link for ada@example.com.",
        expect.objectContaining({ duration: Infinity }),
      ),
    );
  });

  it("enters the session immediately with the default configuration", async () => {
    const user = userEvent.setup();
    authClientMock.signUpEmail.mockResolvedValue({ data: { user: { email: "ada@example.com" } } });
    render(<App createAuthClient={createAuthClient} notifications={toastMock} />);
    await fillSignUp(user, { name: "Ada" });
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(authClientMock.refetchSession).toHaveBeenCalledOnce();
    expect(screen.queryByText(/verification link/)).toBeNull();
  });
});

describe("invite-only sign-up", () => {
  const inviteOnly = { ...configuration, auth: { ...configuration.auth, signupEnabled: false } };

  it("keeps sign-up for invited email addresses", async () => {
    const user = userEvent.setup();

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={inviteOnly} />);

    expect(screen.queryByText(/registration is closed/)).toBeNull();
    expect(screen.getByText("Have an invitation?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Sign up" }));

    expect(screen.getByRole("heading", { name: "Create account" })).toBeTruthy();
    expect(screen.getByText("Create an account with the email address your invitation was sent to.")).toBeTruthy();
  });

  it("explains that Google sign-in needs an invitation", () => {
    render(
      <App
        createAuthClient={createAuthClient}
        notifications={toastMock}
        configuration={{ ...inviteOnly, auth: { ...inviteOnly.auth, emailPasswordEnabled: false } }}
      />,
    );

    expect(screen.getByText("You need an invitation to sign in. Use the Google account it was sent to.")).toBeTruthy();
    expect(screen.queryByText(/registration is closed/)).toBeNull();
  });

  it.each([
    ["ACCESS_REQUIRED", "This account doesn't have access to any workspace. Ask a workspace admin to invite you."],
    ["unable_to_create_user", "Sign-up is by invitation only. Ask a workspace admin to invite your Google email address."],
  ])("explains a Google sign-in that returned with %s and clears it from the address", (error, message) => {
    window.history.replaceState(null, "", `/workspaces/ws_1?error=${error}&error_description=Server+wording`);

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={inviteOnly} />);

    expect(toastMock.error).toHaveBeenCalledOnce();
    expect(toastMock.error).toHaveBeenCalledWith(message, expect.objectContaining({ duration: Infinity }));
    expect(window.location.pathname + window.location.search).toBe("/workspaces/ws_1");
  });

  it("takes down a sign-up refusal once an invited account signs in", async () => {
    const user = userEvent.setup();
    const refusal = "Sign-up is by invitation only. Ask a workspace admin to invite this email address.";
    const store = installSessionStore(null);

    authClientMock.signUpEmail.mockResolvedValue({
      error: { code: "INVITATION_REQUIRED", message: "Server wording", status: 403 },
    });
    authClientMock.signInEmail.mockResolvedValue({ error: null });
    authClientMock.refetchSession.mockImplementation(async () => store.setSession(SIGNED_IN_SESSION));
    // The Workspace stays loading; only the toasts matter here.
    globalThis.fetch = vi.fn(() => new Promise(() => {}));

    // Real toasts, so the refusal stays on screen until something takes it down.
    render(<App createAuthClient={createAuthClient} configuration={inviteOnly} />);

    await fillSignUp(user);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText(refusal)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await user.type(screen.getByLabelText("Password"), "Password1!");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull());
    await waitFor(() => expect(screen.queryByText(refusal)).toBeNull());
  });

  it("returns a refused Google sign-in to the same page", async () => {
    window.history.replaceState(null, "", "/workspaces/ws_1/documents");
    authClientMock.signInSocial.mockResolvedValue({ error: null });

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={inviteOnly} />);
    await userEvent.click(screen.getByRole("button", { name: "Sign in with Google" }));

    expect(authClientMock.signInSocial).toHaveBeenCalledWith(
      expect.objectContaining({ errorCallbackURL: `${window.location.origin}/workspaces/ws_1/documents` }),
    );
  });
});

describe("a session that ends", () => {
  it("shows sign-in at / when a request finds the session gone", async () => {
    const store = installSessionStore(SIGNED_IN_SESSION);

    // The server dropped the session (for example, access was removed); checking it again finds none.
    authClientMock.refetchSession.mockImplementation(async () => store.setSession(null));
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: "session_required", message: "Sign in" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    window.history.replaceState(null, "", "/workspaces/ws_1/documents");

    render(<App createAuthClient={createAuthClient} notifications={toastMock} configuration={configuration} />);

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(window.location.pathname).toBe("/");
    expect(screen.queryByText("Couldn't load workspace")).toBeNull();
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});
