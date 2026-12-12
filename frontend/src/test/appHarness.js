import { useSyncExternalStore } from "react";
import { screen, within } from "@testing-library/react";
import { vi } from "vitest";

// Helpers shared by the App.*.test.jsx suites, which drive the whole app against stubbed fetch and auth.

export const WORKSPACE_STORAGE_KEY = "documentextraction.workspace.v1";

export function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

export function deferred() {
  let resolve;

  const promise = new Promise((next) => {
    resolve = next;
  });

  return { promise, resolve };
}

// Replaces localStorage with spied methods over the given entries, for tests that assert storage calls.
export function spyLocalStorage(entries = {}) {
  const storage = new Map(Object.entries(entries));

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

// Confirmations render as an in-app alertdialog. Scope the button to the newest one.
export async function confirmInDialog(user, buttonName) {
  const dialog = (await screen.findAllByRole("alertdialog")).at(-1);

  await user.click(within(dialog).getByRole("button", { name: buttonName }));
}

// A session that useSession reads through a store, so a test can start or end it the way the server would.
export function sessionStore(session = null) {
  const listeners = new Set();

  return {
    set(next) {
      session = next;

      for (const listener of listeners) listener();
    },
    use: () =>
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener);

          return () => listeners.delete(listener);
        },
        () => session,
      ),
  };
}
