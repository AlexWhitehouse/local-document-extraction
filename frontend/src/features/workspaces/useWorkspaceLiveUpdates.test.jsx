import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceLiveUpdates } from "./useWorkspaceLiveUpdates";

const workspaceAccess = { type: "workspace_context_invalidated", reason: "workspace_access", occurred_at: "2026-05-06T12:02:00.000Z" };

const revalidateWorkspace = { type: "workspace_live_revalidate" };

function liveMessage(...events) {
  return { data: JSON.stringify({ version: 1, events }) };
}

function installWebSocketStub() {
  class WebSocketStub {
    static instances = [];
    close = vi.fn();
    onclose = null;
    onerror = null;
    onmessage = null;
    onopen = null;

    constructor(url) {
      this.url = url;
      WebSocketStub.instances.push(this);
    }
  }

  globalThis.WebSocket = WebSocketStub;

  return WebSocketStub.instances;
}

function renderLiveUpdates(onWorkspaceAccessRevalidation) {
  const onEvaluationLibraryRevalidation = vi.fn();
  const documents = { receive: vi.fn(), scheduleRefresh: vi.fn() };

  const { result } = renderHook(() =>
    useWorkspaceLiveUpdates({
      workspaceId: "ws_1",
      sessionId: "session_1",
      hasApiAccess: true,
      onWorkspaceAccessRevalidation,
      onWorkspaceCapacityRefresh: vi.fn(async () => {}),
      onEvaluationLibraryRevalidation,
    }),
  );

  act(() => {
    result.current.subscribeToDocuments(documents);
  });

  return { documents, onEvaluationLibraryRevalidation };
}

describe("Workspace revalidation during an access check", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(() => vi.useRealTimers());

  it("refreshes both documents and evaluations once access is confirmed", async () => {
    const sockets = installWebSocketStub();
    const access = Promise.withResolvers();
    const { documents, onEvaluationLibraryRevalidation } = renderLiveUpdates(vi.fn(() => access.promise));

    await act(async () => sockets[0].onopen());
    act(() => sockets[0].onmessage(liveMessage(workspaceAccess)));
    act(() => sockets[0].onmessage(liveMessage(revalidateWorkspace)));
    act(() => sockets[0].onmessage(liveMessage(revalidateWorkspace)));

    expect(onEvaluationLibraryRevalidation).not.toHaveBeenCalled();
    expect(documents.scheduleRefresh).not.toHaveBeenCalled();

    await act(async () => access.resolve());

    expect(onEvaluationLibraryRevalidation).toHaveBeenCalledOnce();
    expect(documents.scheduleRefresh).toHaveBeenCalledOnce();
  });

  it("keeps an evaluation refresh held without a document refresh", async () => {
    const sockets = installWebSocketStub();
    const access = Promise.withResolvers();
    const { documents, onEvaluationLibraryRevalidation } = renderLiveUpdates(vi.fn(() => access.promise));

    await act(async () => sockets[0].onopen());
    act(() => sockets[0].onmessage(liveMessage(workspaceAccess)));
    act(() => sockets[0].onmessage(liveMessage({ type: "extraction_jobs_revalidate" })));
    await act(async () => access.resolve());

    expect(documents.scheduleRefresh).toHaveBeenCalledOnce();
    expect(onEvaluationLibraryRevalidation).not.toHaveBeenCalled();
  });

  it("holds both refreshes across a failed check and replays them when the retry confirms access", async () => {
    const sockets = installWebSocketStub();
    const checks = [Promise.withResolvers(), Promise.withResolvers()];
    const revalidate = vi.fn(() => checks[revalidate.mock.calls.length - 1].promise);
    const { documents, onEvaluationLibraryRevalidation } = renderLiveUpdates(revalidate);

    await act(async () => sockets[0].onopen());
    act(() => sockets[0].onmessage(liveMessage(workspaceAccess)));
    act(() => sockets[0].onmessage(liveMessage(revalidateWorkspace)));
    await act(async () => checks[0].reject(new Error("Offline")));

    expect(onEvaluationLibraryRevalidation).not.toHaveBeenCalled();
    expect(documents.scheduleRefresh).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(revalidate).toHaveBeenCalledTimes(2);
    await act(async () => checks[1].resolve());

    expect(onEvaluationLibraryRevalidation).toHaveBeenCalledOnce();
    expect(documents.scheduleRefresh).toHaveBeenCalledOnce();
  });
});
