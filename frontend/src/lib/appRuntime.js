import { createNotifier } from "./notify";

// A 401 normally asks the caller to check whether the session has ended.
export function createAppRuntimeCore({ apiBase, toast, onUnauthorized, onMaintenance, isMaintenanceActive }) {
  const baseUrl = apiBase.replace(/\/+$/, "");

  const notify = createNotifier(toast);

  async function request(path, options = {}) {
    const { responseType, recoverUnauthorized = true, ...fetchOptions } = options;

    const method = (fetchOptions.method || "GET").toUpperCase();

    if (isMaintenanceActive?.() && !allowsMaintenanceRequest(method, path)) {
      throw Object.assign(new Error("Maintenance in progress"), { status: 503, code: "maintenance" });
    }

    const send = () => fetch(`${baseUrl}${path}`, { ...fetchOptions, credentials: "include" });
    const response = await sendWithRetry(send, { method, signal: fetchOptions.signal, onMaintenance });

    if (response.status === 304 && responseType === "conditional-json") {
      return {
        data: null,
        headers: response.headers,
        notModified: true,
        status: response.status,
      };
    }

    if (!response.ok) {
      const error = await readRuntimeError(response);

      if (error.code === "maintenance") onMaintenance?.();

      if (response.status === 401 && recoverUnauthorized) onUnauthorized?.();

      throw error;
    }

    if (responseType === "response") return response;

    if (response.status === 204) return null;

    if (responseType === "blob") {
      return {
        blob: await response.blob(),
        headers: response.headers,
      };
    }

    const data = await readJson(response);

    if (responseType === "conditional-json" || responseType === "resource-json") {
      return {
        data,
        headers: response.headers,
        notModified: false,
        status: response.status,
      };
    }

    return data;
  }

  return {
    request,
    showActionToast: notify,
    showDocumentUploadToast: notify.documentUpload,
  };
}

// Better Auth owns the auth response contract and session signals.
export function createAuthTransport({ onMaintenance, isMaintenanceActive }) {
  return async (url, options) => {
    const method = (options.method || "GET").toUpperCase();

    if (isMaintenanceActive() && method !== "GET") {
      return Response.json({ code: "maintenance", message: "Maintenance in progress" }, { status: 503 });
    }

    const send = () => fetch(url, options);
    const response = await sendWithRetry(send, { method, signal: options.signal, onMaintenance });

    if (!response.ok && (await readRuntimeError(response.clone())).code === "maintenance") onMaintenance();

    return response;
  };
}

export function createWorkspaceRequestLayer({ coreRequest, hasSession, workspaceId, onForbiddenWorkspaceAccess }) {
  async function request(path, options = {}, authRequired = true, workspaceRequired = true) {
    const { recoverForbiddenAccess = true, ...requestOptions } = options;
    const headers = new Headers(requestOptions.headers || {});

    if (authRequired && !hasSession) {
      throw new Error("Sign in to continue");
    }

    if (authRequired && workspaceRequired) {
      if (!workspaceId.trim()) {
        throw new Error("Workspace ID is required");
      }

      headers.set("x-workspace-id", workspaceId.trim());
    }

    try {
      return await coreRequest(path, {
        ...requestOptions,
        headers,
      });
    } catch (error) {
      if (error.status === 403 && recoverForbiddenAccess && authRequired && workspaceRequired) {
        await onForbiddenWorkspaceAccess();
      }

      throw error;
    }
  }

  return { request };
}

async function sendWithRetry(send, { method, signal, onMaintenance }) {
  const response = await send();

  if (response.status !== 503 || method !== "GET") return response;
  const error = await readRuntimeError(response);

  if (error.code === "maintenance") onMaintenance?.();
  await waitForRetry(error.retryAfterMs, signal);

  return send();
}

function allowsMaintenanceRequest(method, path) {
  const pathname = path.split("?")[0];

  if (pathname.startsWith("/mcp/sources/")) return false;

  if (method === "POST") return pathname === "/jobs/search" || pathname === "/jobs/export";

  return ["GET", "HEAD", "OPTIONS"].includes(method);
}

export async function readRuntimeError(response) {
  const body = await readJson(response);
  // Proxies can return HTML instead of the API error envelope.
  const error = new Error(body?.error?.message || body?.message || `Request failed (${response.status})`);
  const headerCode = response.headers.get("content-type")?.includes("text/html") ? null : response.headers.get("x-error-code");

  error.status = response.status;
  error.code = body?.error?.code || body?.code || headerCode || null;
  error.details = body?.error || null;
  error.body = body;
  error.retryAfterMs = retryAfterMs(response.headers.get("retry-after"));

  return error;
}

function retryAfterMs(value) {
  if (!value) return 1000;

  if (/^\d+$/.test(value)) return Number(value) * 1000;

  const timestamp = Date.parse(value);

  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 1000;
}

function waitForRetry(delay, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delay);

    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }

    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function readJson(response) {
  const rawText = await response.text();

  try {
    return rawText ? JSON.parse(rawText) : null;
  } catch {
    return null;
  }
}
