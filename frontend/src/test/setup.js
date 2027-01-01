import { cleanup } from "@testing-library/react";
import "sonner";
import { afterEach, vi } from "vitest";
import { dismissConfirmDialogs } from "../features/ui/confirm.jsx";

// sonner injects its stylesheet once, on import. jsdom matches every rule on
// each getComputedStyle call, and role queries call it for every element they
// name, which made large pages several times slower to query. None of the
// rules hide elements, so dropping the sheet does not change query results.
for (const style of document.head.querySelectorAll("style")) {
  if (style.textContent.includes("[data-sonner-toaster]")) style.remove();
}

function createMemoryStorage() {
  const values = new Map();

  return {
    clear: () => values.clear(),
    getItem: (key) => values.get(String(key)) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key) => values.delete(String(key)),
    setItem: (key, value) => values.set(String(key), String(value)),
  };
}

for (const storageName of ["localStorage", "sessionStorage"]) {
  Object.defineProperty(window, storageName, {
    configurable: true,
    value: createMemoryStorage(),
  });
}

Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
});

// Longer than the 1000 / 60 ms that jsdom waits before running a frame.
const JSDOM_FRAME_MS = 17;

const capturedDescriptors = [
  ...["fetch", "WebSocket", "URL"].map((key) => captureDescriptor(globalThis, key)),
  ...["localStorage", "sessionStorage", "location"].map((key) => captureDescriptor(window, key)),
  captureDescriptor(navigator, "clipboard"),
  captureDescriptor(navigator, "onLine"),
  // Tests assign these directly. Test files share one jsdom per worker, so restore them too.
  ...["createObjectURL", "revokeObjectURL"].map((key) => captureDescriptor(URL, key)),
  captureDescriptor(Element.prototype, "scrollIntoView"),
];

afterEach(() => {
  dismissConfirmDialogs();
  cleanup();
  clearStorage(window.localStorage);
  clearStorage(window.sessionStorage);

  // jsdom queues its frames with the global setTimeout, so under fake timers a frame waits on the
  // faked clock. Dropping it unrun stops requestAnimationFrame for every later test in the worker.
  // Tests should leave restoring real timers to this hook.
  if (vi.isFakeTimers()) {
    vi.advanceTimersByTime(JSDOM_FRAME_MS);
    vi.clearAllTimers();
    vi.useRealTimers();
  }

  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();

  for (const captured of capturedDescriptors) restoreDescriptor(captured);
  window.history.replaceState(null, "", "/");
});

function captureDescriptor(object, key) {
  return {
    descriptor: Object.getOwnPropertyDescriptor(object, key),
    key,
    object,
  };
}

function restoreDescriptor({ descriptor, key, object }) {
  if (descriptor) {
    Object.defineProperty(object, key, descriptor);
  } else {
    delete object[key];
  }
}

function clearStorage(storage) {
  try {
    storage?.clear();
  } catch {
    // A test may deliberately replace storage with an unavailable browser shim.
  }
}
