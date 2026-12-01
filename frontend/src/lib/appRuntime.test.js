import { createDocumentRequestAdapter } from "../features/documents/documentRequestAdapter.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAppRuntimeCore, createAuthTransport, createWorkspaceRequestLayer } from "./appRuntime.js";

describe("app runtime requests", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("sends authenticated Workspace requests with session credentials", async () => {
    const core = createAppRuntimeCore({
      apiBase: "/v1/",
      toast: { success: vi.fn(), error: vi.fn() },
    });

    const runtime = createWorkspaceRequestLayer({
      coreRequest: core.request,
      hasSession: true,
      workspaceId: " ws_1 ",
      onForbiddenWorkspaceAccess: vi.fn(),
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ templates: [{ id: "tpl_1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const data = await runtime.request("/templates", { method: "GET" });

    const [, options] = globalThis.fetch.mock.calls[0];
    expect(globalThis.fetch).toHaveBeenCalledWith("/v1/templates", {
      method: "GET",
      headers: expect.any(Headers),
      credentials: "include",
    });
    expect(options.headers.get("x-workspace-id")).toBe("ws_1");
    expect(data).toEqual({ templates: [{ id: "tpl_1" }] });
  });

  it("returns binary responses without decoding workbook bytes", async () => {
    const core = createAppRuntimeCore({
      apiBase: "/v1",
      toast: { success: vi.fn(), error: vi.fn() },
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response("xlsx-bytes", {
        status: 200,
        headers: { "x-exported-job-count": "2" },
      }),
    );

    const result = await core.request("/jobs/export", {
      method: "POST",
      responseType: "blob",
    });

    expect(globalThis.fetch).toHaveBeenCalledWith("/v1/jobs/export", {
      method: "POST",
      credentials: "include",
    });
    expect(await result.blob.text()).toBe("xlsx-bytes");
    expect(result.headers.get("x-exported-job-count")).toBe("2");
  });

  it("treats a conditional 304 as a successful header-only response", async () => {
    const core = createAppRuntimeCore({
      apiBase: "/v1",
      toast: { success: vi.fn(), error: vi.fn() },
    });

    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 304, headers: { etag: 'W/"job-v1-tag"' } }));

    const result = await core.request("/jobs/job_1", {
      method: "GET",
      responseType: "conditional-json",
    });

    expect(result).toMatchObject({ data: null, notModified: true, status: 304 });
    expect(result.headers.get("etag")).toBe('W/"job-v1-tag"');
  });
  it("lets Document reconciliation own forbidden-access effects", async () => {
    const onForbiddenWorkspaceAccess = vi.fn();

    const core = createAppRuntimeCore({
      apiBase: "/v1",
      toast: { success: vi.fn(), error: vi.fn() },
    });

    const runtime = createWorkspaceRequestLayer({
      coreRequest: core.request,
      hasSession: true,
      workspaceId: "ws_1",
      onForbiddenWorkspaceAccess,
    });

    const documents = createDocumentRequestAdapter({ request: runtime.request });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ jobs: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }));
    await documents.listDocuments();
    await expect(documents.getDocument("job_1")).rejects.toMatchObject({ status: 403 });
    expect(onForbiddenWorkspaceAccess).not.toHaveBeenCalled();

    for (const [, options] of globalThis.fetch.mock.calls) {
      expect(options).not.toHaveProperty("recoverForbiddenAccess");
      expect(options.headers.get("x-workspace-id")).toBe("ws_1");
    }
  });

  it("reports a 401 so the caller can check whether the session ended", async () => {
    const onUnauthorized = vi.fn();
    const core = createAppRuntimeCore({ apiBase: "/v1", toast: { success: vi.fn(), error: vi.fn() }, onUnauthorized });

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "forbidden" } }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "session_required" } }), { status: 401 }));

    await expect(core.request("/workspaces")).rejects.toMatchObject({ status: 403 });
    expect(onUnauthorized).not.toHaveBeenCalled();
    await expect(core.request("/workspaces")).rejects.toMatchObject({ status: 401, code: "session_required" });
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it("keeps structured error details and uses the runtime message fallbacks", async () => {
    const core = createAppRuntimeCore({ apiBase: "/v1", toast: { success: vi.fn(), error: vi.fn() } });
    const details = { code: "revision_conflict", message: "Changed", stage: "save" };

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: details, message: "Legacy message" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ message: "Legacy message" }, { status: 400 }))
      .mockResolvedValueOnce(
        new Response("<html>Proxy error</html>", {
          status: 502,
          headers: { "x-error-code": "proxy_error", "content-type": "text/html" },
        }),
      );

    await expect(core.request("/templates")).rejects.toMatchObject({
      status: 409,
      message: "Changed",
      code: "revision_conflict",
      details,
    });
    await expect(core.request("/templates")).rejects.toMatchObject({ message: "Legacy message", code: null });
    await expect(core.request("/templates")).rejects.toMatchObject({
      status: 502,
      message: "Request failed (502)",
      code: null,
      details: null,
    });
  });

  it.each(["2", "Tue, 01 Dec 2026 20:00:02 GMT"])("retries a GET once after Retry-After %s", async (retryAfter) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T20:00:00.000Z"));

    const unavailable = () => Response.json({ error: { code: "export_capacity_unavailable" } }, {
      status: 503, headers: { "Retry-After": retryAfter },
    });

    globalThis.fetch = vi.fn().mockImplementation(async () => unavailable());
    const { request } = createAppRuntimeCore({ apiBase: "/v1" });
    const result = expect(request("/jobs")).rejects.toMatchObject({ code: "export_capacity_unavailable" });

    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("signals maintenance before retrying a GET and pauses writes while preserving read actions", async () => {
    vi.useFakeTimers();
    let active = false;

    const onMaintenance = vi.fn(() => { active = true; });
    const { request } = createAppRuntimeCore({ apiBase: "/v1", onMaintenance, isMaintenanceActive: () => active });
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { code: "maintenance" } }, {
        status: 503, headers: { "Retry-After": "15" },
      }))
      .mockImplementation(async () => Response.json({ jobs: [] }));

    const controller = new AbortController();
    const result = expect(request("/jobs", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });

    await vi.advanceTimersByTimeAsync(0);
    expect(onMaintenance).toHaveBeenCalledOnce();
    await expect(request("/templates", { method: "POST" })).rejects.toMatchObject({ code: "maintenance" });
    await expect(request("/mcp/sources/test")).rejects.toMatchObject({ code: "maintenance" });
    expect(fetch).toHaveBeenCalledOnce();
    await expect(request("/jobs/search", { method: "POST" })).resolves.toEqual({ jobs: [] });
    await expect(request("/jobs/export", { method: "POST" })).resolves.toEqual({ jobs: [] });
    controller.abort();
    await result;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not retry a POST and observes maintenance from Better Auth", async () => {
    let active = false;

    globalThis.fetch = vi.fn(async () => Response.json({ error: { code: "maintenance" } }, { status: 503 }));

    const authFetch = createAuthTransport({
      onMaintenance: () => { active = true; },
      isMaintenanceActive: () => active,
    });

    const first = await authFetch("/api/auth/sign-in/email", { method: "POST" });

    expect(first.status).toBe(503);
    expect(active).toBe(true);
    const second = await authFetch("/api/auth/sign-in/email", { method: "POST" });

    expect(second.status).toBe(503);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
