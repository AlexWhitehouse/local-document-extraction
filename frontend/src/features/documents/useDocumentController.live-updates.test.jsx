import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useDocumentController } from "./useDocumentController";
import { useWorkspaceLiveUpdates } from "../workspaces/useWorkspaceLiveUpdates.js";
import { createDocumentRequestAdapter } from "./documentRequestAdapter";
import { DocumentContextList } from "./DocumentContextList.jsx";

// Answers the confirmation dialog that a delete opened.
async function answerDialog(name) {
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name }));
  await act(async () => {});
}

describe("Workspace live updates with Document reconciliation", () => {
  beforeEach(() => vi.spyOn(Math, "random").mockReturnValue(0));

  it("shows workspace status totals when only the first 50 documents are loaded", async () => {
    installWebSocketStub();
    const jobs = Array.from({ length: 50 }, (_, i) => ({ job_id: `job_${i}`, status: "completed" }));

    const request = vi.fn(async (path) =>
      path === "/jobs?group_packets=true"
        ? {
            jobs,
            total: 137,
            status_counts: { queued: 7, processing: 5, completed: 120, failed: 5 },
            has_more: true,
            next_cursor: "next",
          }
        : { available_models: [] },
    );

    const { controller } = renderController({ documentRequests: createDocumentRequestAdapter({ request }) });
    await waitFor(() => expect(controller().contextList.documents).toHaveLength(50));
    expect(controller().statusCounts).toEqual({ queued: 7, processing: 5, completed: 120, failed: 5 });
  });

  it("renders 50 combined entries, loads the next entry, and never flashes unlisted packet children", async () => {
    const sockets = installWebSocketStub();

    const jobs = Array.from({ length: 50 }, (_, i) => ({
      job_id: `ordinary_${i}`,
      source_name: `ordinary-${i}.pdf`,
      status: "completed",
    }));

    const children = Array.from({ length: 50 }, (_, i) => ({
      job_id: `child_${i}`,
      parent_packet_id: "packet",
      status: "completed",
    }));

    const packet = { packet_id: "packet", source_name: "bundle.pdf", status: "completed", children };

    const request = vi.fn(async (path) => {
      if (path.startsWith("/jobs?group_packets=true"))
        return path.includes("cursor=next")
          ? { jobs: jobs.slice(49), packets: [], total: 100, has_more: false }
          : {
              jobs: jobs.slice(0, 49),
              packets: [packet],
              total: 100,
              status_counts: { completed: 100 },
              has_more: true,
              next_cursor: "next",
            };

      if (path.startsWith("/jobs/ordinary_")) return jobs.find((job) => path.endsWith(job.job_id));

      return { available_models: [] };
    });

    const { getAllByRole, getByRole, controller } = renderController({
      showList: true,
      documentRequests: createDocumentRequestAdapter({ request }),
    });

    await waitFor(() => expect(getAllByRole("listitem")).toHaveLength(50));
    expect(controller().toolbar.documentCount).toBe(100);
    expect(controller().statusCounts.completed).toBe(100);
    act(() =>
      sockets.instances[0].onmessage({
        data: JSON.stringify({
          version: 1,
          events: [
            {
              type: "extraction_job_lifecycle",
              job: { job_id: "new_child", parent_packet_id: "not_loaded_packet", status: "processing" },
            },
          ],
        }),
      }),
    );
    expect(getAllByRole("listitem")).toHaveLength(50);
    fireEvent.click(getByRole("button", { name: /Load more documents/ }));
    await waitFor(() => expect(getAllByRole("listitem")).toHaveLength(51));
    expect(request.mock.calls.some(([path]) => path.startsWith("/packets"))).toBe(false);
  });

  it("opens one session-only live update connection for the accepted Workspace context", async () => {
    const WebSocketStub = installWebSocketStub();

    const { rerender } = render(<DocumentControllerHarness workspaceId="ws_1" hasApiAccess={false} />);

    expect(WebSocketStub.instances).toHaveLength(0);
    rerender(<DocumentControllerHarness workspaceId="ws_1" />);
    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
    });
    expect(WebSocketStub.instances[0].url).toMatch(/^ws:\/\/localhost(:\d+)?\/v1\/workspaces\/ws_1\/live$/);

    rerender(<DocumentControllerHarness workspaceId="ws_2" />);

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(2);
    });
    expect(WebSocketStub.instances[0].close).toHaveBeenCalled();
    expect(WebSocketStub.instances[1].url).toMatch(/^ws:\/\/localhost(:\d+)?\/v1\/workspaces\/ws_2\/live$/);
  });

  it("retires retry work when the same Workspace is opened by another session", async () => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();
    const outgoingRequest = vi.fn(async () => jobList([]));
    const incomingRequest = vi.fn(async () => jobList([]));

    try {
      const { rerender } = render(
        <DocumentControllerHarness workspaceId="ws_1" sessionId="session_1" request={outgoingRequest} />,
      );

      expect(sockets).toHaveLength(1);

      act(() => sockets[0].onerror());
      expect(sockets[0].close).toHaveBeenCalledOnce();

      await act(async () => {
        rerender(<DocumentControllerHarness workspaceId="ws_1" sessionId="session_2" request={incomingRequest} />);
      });
      expect(sockets).toHaveLength(2);
      incomingRequest.mockClear();

      await act(async () => {
        sockets[0].onopen();
        sockets[0].onclose();
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(sockets).toHaveLength(2);
      expect(incomingRequest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the new session's access revalidation pending when the old session finishes", async () => {
    const { instances: sockets } = installWebSocketStub();
    let finishOldRevalidation;
    let finishNewRevalidation;

    const oldRevalidation = new Promise((resolve) => {
      finishOldRevalidation = resolve;
    });

    const newRevalidation = new Promise((resolve) => {
      finishNewRevalidation = resolve;
    });

    const onWorkspaceCapacityRefresh = vi.fn();
    const firstRecovery = vi.fn(() => oldRevalidation);
    const nextRecovery = vi.fn(() => newRevalidation);

    const { rerender } = render(
      <DocumentControllerHarness workspaceId="ws_1" sessionId="session_1" onWorkspaceAccessRevalidation={firstRecovery} />,
    );

    act(() => sockets[0].onmessage(liveMessage(invalidation("workspace_access"))));
    expect(firstRecovery).toHaveBeenCalledOnce();

    rerender(
      <DocumentControllerHarness
        workspaceId="ws_1"
        sessionId="session_2"
        onWorkspaceAccessRevalidation={nextRecovery}
        onWorkspaceCapacityRefresh={onWorkspaceCapacityRefresh}
      />,
    );
    expect(sockets[0].close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(2);
    act(() => sockets[1].onmessage(liveMessage(invalidation("workspace_access"))));
    expect(nextRecovery).toHaveBeenCalledOnce();

    await act(async () => finishOldRevalidation());

    const timer = vi.spyOn(window, "setTimeout");

    act(() => sockets[1].onmessage(liveMessage(invalidation("workspace_membership_changed"))));
    expect(timer).not.toHaveBeenCalled();
    expect(onWorkspaceCapacityRefresh).not.toHaveBeenCalled();

    await act(async () => finishNewRevalidation());
    act(() => sockets[1].onmessage(liveMessage(invalidation("workspace_membership_changed"))));
    expect(timer).toHaveBeenCalledWith(expect.any(Function), expect.any(Number));
  });

  it("polls a selected processing Document during the initial handshake and stops when the socket opens", async () => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();
    const job = processingJob();
    const request = vi.fn(async (path) => (path === "/jobs/job_processing_1" ? job : jobList([job])));

    renderController({ request, initialWorkspace: seeded(job) });
    await act(async () => {});
    request.mockClear();

    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(request).toHaveBeenCalledExactlyOnceWith("/jobs/job_processing_1", { method: "GET" });
    request.mockClear();

    act(() => sockets[0].onopen());
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps polling a processing Document after the reconnect attempt starts", async () => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();
    const job = processingJob();
    let details = job;
    const request = vi.fn(async (path) => (path === "/jobs/job_processing_1" ? details : jobList([job])));
    const { controller } = renderController({ request, initialWorkspace: seeded(job) });

    await act(async () => {
      sockets[0].onopen();
    });
    act(() => sockets[0].onclose());
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(sockets).toHaveLength(2);
    request.mockClear();
    details = completedUpdate("2026-05-06T12:02:00.000Z");

    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(request).toHaveBeenCalledWith("/jobs/job_processing_1", { method: "GET" });
    expect(controller().documentPage.selectedDocument.status).toBe("completed");
  });

  it.each([
    { change: "session", workspaceId: "ws_1", sessionId: "user_2" },
    { change: "Workspace", workspaceId: "ws_2", sessionId: "user_1" },
  ])("ignores an outstanding Document poll after a $change change", async ({ workspaceId, sessionId }) => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();
    const job = processingJob();
    const request = vi.fn(async (path) => (path === "/jobs/job_processing_1" ? job : jobList([job])));
    const onController = vi.fn();
    const props = { request, onController };

    const { rerender } = render(
      <DocumentControllerHarness {...props} workspaceId="ws_1" initialWorkspace={seeded(job)} />,
    );

    await act(async () => {});
    const { promise, resolve } = Promise.withResolvers();
    request.mockClear();
    request.mockReturnValueOnce(promise);
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(request).toHaveBeenCalledExactlyOnceWith("/jobs/job_processing_1", { method: "GET" });

    await act(async () => {
      rerender(<DocumentControllerHarness {...props} workspaceId={workspaceId} sessionId={sessionId} />);
    });
    expect(sockets).toHaveLength(2);
    act(() => {
      sockets[1].onopen();
      sockets[0].onopen();
    });
    request.mockClear();
    await act(async () => {
      resolve(completedUpdate("2026-05-06T12:02:00.000Z"));
    });
    await act(() => vi.advanceTimersByTimeAsync(10000));

    expect(request).not.toHaveBeenCalled();
    expect(onController.mock.lastCall[0].documentPage.selectedDocument.status).toBe("processing");
  });

  it("backs off and retries fallback polling after a transient detail failure", async () => {
    globalThis.WebSocket = undefined;
    const nativeSetTimeout = window.setTimeout;
    const polls = [];
    vi.spyOn(window, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if (delay >= 5000) {
        polls.push({ callback, delay });

        return 123;
      }

      return nativeSetTimeout(callback, delay, ...args);
    });
    const processingDetails = processingJob();
    let failDetailRequest = false;

    const request = vi.fn(async (path) => {
      if (path === "/jobs/job_processing_1") {
        if (failDetailRequest) {
          throw new TypeError("Temporary network failure");
        }

        return processingDetails;
      }

      return jobList([processingDetails]);
    });

    renderController({ request, initialWorkspace: seeded(processingDetails) });

    await waitFor(() => {
      expect(polls).toHaveLength(1);
      expect(request).toHaveBeenCalledWith("/jobs/job_processing_1", { method: "GET" });
    });
    const firstPoll = polls.shift();
    failDetailRequest = true;
    await act(async () => {
      await firstPoll.callback();
    });

    expect(polls).toHaveLength(1);
    expect(polls[0].delay).toBeGreaterThanOrEqual(10000);
    expect(polls[0].delay).toBeLessThanOrEqual(12000);
  });

  it("hydrates selected document details when a live lifecycle update completes", async () => {
    const WebSocketStub = installWebSocketStub();
    const processingDetails = processingJob({ template_version: 1 });

    const completedDetails = {
      ...processingDetails,
      status: "completed",
      updated_at: "2026-05-06T12:02:00.000Z",
      completed_at: "2026-05-06T12:02:00.000Z",
      results: [{ field_id: "invoice_total", name: "Invoice Total", answer: "$42.00", confidence: 0.99 }],
    };

    let shouldReturnCompletedDetails = false;

    const request = vi.fn(async (path) => {
      if (path === "/jobs/job_processing_1") {
        return shouldReturnCompletedDetails ? completedDetails : processingDetails;
      }

      return jobList([]);
    });

    const { controller } = renderController({ request, initialWorkspace: seeded(processingDetails) });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
    });
    request.mockClear();

    shouldReturnCompletedDetails = true;
    act(() => {
      WebSocketStub.instances[0].onmessage(
        liveMessage(
          lifecycle({
            ...processingDetails,
            status: "completed",
            error_code: null,
            error_message: null,
            updated_at: "2026-05-06T12:02:00.000Z",
            completed_at: "2026-05-06T12:02:00.000Z",
            current_attempt: 1,
            completed_attempt: 1,
            last_failed_attempt: 0,
          }),
        ),
      );
    });

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith("/jobs/job_processing_1", { method: "GET" });
    });
    await waitFor(() => {
      expect(controller().contextList.documents[0]).toMatchObject({
        job_id: "job_processing_1",
        status: "completed",
        completed_at: "2026-05-06T12:02:00.000Z",
        results: [expect.objectContaining({ field_id: "invoice_total", answer: "$42.00" })],
      });
    });
  });

  it("deduplicates selected completed detail hydration while live updates are active", async () => {
    const WebSocketStub = installWebSocketStub();
    const completedSummary = completedJob({ template_version: 1, results: [] });

    const completedDetails = {
      ...completedSummary,
      results: [{ field_id: "invoice_total", name: "Invoice Total", answer: "$42.00", confidence: 0.99 }],
    };

    const request = vi.fn(async (path) =>
      path === "/jobs/job_completed_1" ? completedDetails : jobList([completedSummary]),
    );

    const detailRequests = () => request.mock.calls.filter(([path]) => path === "/jobs/job_completed_1");

    renderController({ request, initialWorkspace: seeded(completedSummary) });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
      expect(detailRequests()).toHaveLength(1);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(detailRequests()).toHaveLength(1);
  });

  it("does not select a background document when its live lifecycle update completes", async () => {
    const WebSocketStub = installWebSocketStub();

    const jobs = [
      completedJob({ job_id: "job_reviewing_1", source_name: "selected.pdf" }),
      processingJob({ source_name: "background.pdf", created_at: "2026-05-06T12:01:00.000Z" }),
    ];

    const request = vi.fn(async (path) =>
      path === "/jobs" ? jobList(jobs) : jobs.find((job) => path === `/jobs/${job.job_id}`) || jobs[0],
    );

    const { controller } = renderController({ request, initialWorkspace: seeded(...jobs) });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
      expect(controller().contextList.selectedDocumentId).toBe("job_reviewing_1");
    });
    request.mockClear();

    act(() => {
      WebSocketStub.instances[0].onmessage(
        liveMessage(
          lifecycle(
            completedUpdate("2026-05-06T12:03:00.000Z", {
              source_name: "background.pdf",
              error_code: null,
              error_message: null,
            }),
          ),
        ),
      );
    });

    await waitFor(() => {
      expect(findDocument(controller(), "job_processing_1")).toMatchObject({
        status: "completed",
        completed_at: "2026-05-06T12:03:00.000Z",
      });
    });
    expect(controller().contextList.selectedDocumentId).toBe("job_reviewing_1");
    expect(request).not.toHaveBeenCalledWith("/jobs/job_processing_1", { method: "GET" });
  });

  it("updates Documents UI without refreshing Workspace context when live lifecycle updates arrive", async () => {
    const WebSocketStub = installWebSocketStub();
    const onWorkspaceCapacityRefresh = vi.fn(async () => {});
    const timeoutSpy = vi.spyOn(window, "setTimeout");

    const { controller } = renderController({
      onWorkspaceCapacityRefresh,
      initialWorkspace: seeded(processingJob()),
    });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
    });

    act(() => {
      WebSocketStub.instances[0].onmessage(liveMessage(lifecycle(completedUpdate("2026-05-06T12:02:00.000Z"))));
    });

    await waitFor(() => {
      expect(findDocument(controller(), "job_processing_1")).toMatchObject({
        status: "completed",
        completed_at: "2026-05-06T12:02:00.000Z",
      });
    });
    expect(timeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 150);
    expect(onWorkspaceCapacityRefresh).not.toHaveBeenCalled();
  });

  it("increments the document total once when live updates add a new Document", async () => {
    const WebSocketStub = installWebSocketStub();
    const liveJob = processingJob({ job_id: "job_live_1", status: "queued", updated_at: "2026-05-06T12:00:00.000Z" });

    const { controller } = renderController({ request: vi.fn(async () => jobList([], { total: 0 })) });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
      expect(controller().toolbar.documentCount).toBe(0);
    });

    act(() => {
      WebSocketStub.instances[0].onmessage(liveMessage(lifecycle(liveJob)));
    });

    await waitFor(() => {
      expect(controller().toolbar.documentCount).toBe(1);
    });

    act(() => {
      WebSocketStub.instances[0].onmessage(
        liveMessage(
          lifecycle({
            ...liveJob,
            status: "processing",
            updated_at: "2026-05-06T12:01:00.000Z",
          }),
        ),
      );
    });

    expect(controller().toolbar.documentCount).toBe(1);
  });

  // A membership change keeps access, so the role refreshes without access recovery.
  it.each(["workspace_product_changed", "workspace_membership_changed"])(
    "refreshes Workspace context when a %s invalidation arrives",
    async (reason) => {
      const WebSocketStub = installWebSocketStub();
      const onWorkspaceCapacityRefresh = vi.fn(async () => {});
      const onWorkspaceAccessRevalidation = vi.fn(async () => {});

      renderController({ onWorkspaceCapacityRefresh, onWorkspaceAccessRevalidation });

      await waitFor(() => {
        expect(WebSocketStub.instances).toHaveLength(1);
      });

      act(() => {
        WebSocketStub.instances[0].onmessage(liveMessage(invalidation(reason)));
      });

      await waitFor(() => {
        expect(onWorkspaceCapacityRefresh).toHaveBeenCalledOnce();
      });
      expect(onWorkspaceAccessRevalidation).not.toHaveBeenCalled();
    },
  );

  it("immediately revalidates Workspace context when Workspace access invalidation arrives", async () => {
    vi.useFakeTimers();
    const WebSocketStub = installWebSocketStub();
    const onWorkspaceCapacityRefresh = vi.fn(async () => {});

    try {
      renderController({ onWorkspaceCapacityRefresh });

      expect(WebSocketStub.instances).toHaveLength(1);

      await act(async () => {
        WebSocketStub.instances[0].onmessage(liveMessage(invalidation("workspace_access")));
        await Promise.resolve();
      });

      expect(onWorkspaceCapacityRefresh).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not duplicate access recovery while this browser is deleting the Workspace", async () => {
    const WebSocketStub = installWebSocketStub();
    const onWorkspaceCapacityRefresh = vi.fn(async () => {});

    renderController({ isWorkspaceDeletionInProgress: true, onWorkspaceCapacityRefresh });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
    });
    act(() => {
      WebSocketStub.instances[0].onmessage(liveMessage(invalidation("workspace_access")));
    });

    expect(onWorkspaceCapacityRefresh).not.toHaveBeenCalled();
  });

  it("refreshes the list for jobs that arrive while workspace access is being checked", async () => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();
    const access = Promise.withResolvers();
    const onWorkspaceAccessRevalidation = vi.fn(() => access.promise);
    const job = processingJob();
    const completed = completedUpdate("2026-05-06T12:04:00.000Z");
    const request = vi.fn(async () => jobList([job]));
    const { controller } = renderController({ request, onWorkspaceAccessRevalidation, initialWorkspace: seeded(job) });

    await act(async () => sockets[0].onopen());
    request.mockClear();
    act(() => sockets[0].onmessage(liveMessage(
      invalidation("workspace_access"),
      lifecycle(completed),
    )));
    act(() => sockets[0].onmessage(liveMessage(lifecycle(completed))));
    expect(onWorkspaceAccessRevalidation).toHaveBeenCalledOnce();
    expect(findDocument(controller(), job.job_id)).toMatchObject({ status: "processing" });
    expect(request).not.toHaveBeenCalled();

    request.mockImplementation(async () => jobList([completed]));
    await act(async () => access.resolve());
    await act(() => vi.advanceTimersByTimeAsync(149));
    expect(request).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(request.mock.calls.filter(([path]) => path === "/jobs")).toHaveLength(1);
    expect(findDocument(controller(), job.job_id)).toMatchObject({ status: "completed" });
  });

  it("ignores malformed and unknown live update events while applying valid job events", async () => {
    const WebSocketStub = installWebSocketStub();
    const onWorkspaceCapacityRefresh = vi.fn(async () => {});
    const timeoutSpy = vi.spyOn(window, "setTimeout");

    const { controller } = renderController({
      onWorkspaceCapacityRefresh,
      initialWorkspace: seeded(processingJob()),
    });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
    });

    act(() => {
      WebSocketStub.instances[0].onmessage(
        liveMessage(
          invalidation(""),
          { type: "future_event", payload: { value: "ignored" } },
          lifecycle(completedUpdate("2026-05-06T12:03:00.000Z")),
        ),
      );
    });

    await waitFor(() => {
      expect(findDocument(controller(), "job_processing_1")).toMatchObject({
        status: "completed",
        completed_at: "2026-05-06T12:03:00.000Z",
      });
    });
    expect(timeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 150);
    expect(onWorkspaceCapacityRefresh).not.toHaveBeenCalled();
  });

  it("coalesces burst invalidations into a throttled trailing Workspace context refresh", async () => {
    vi.useFakeTimers();
    const WebSocketStub = installWebSocketStub();
    const onWorkspaceCapacityRefresh = vi.fn(async () => {});

    const advance = (ms) =>
      act(async () => {
        vi.advanceTimersByTime(ms);
        await Promise.resolve();
      });

    try {
      renderController({ onWorkspaceCapacityRefresh });

      expect(WebSocketStub.instances).toHaveLength(1);

      act(() => {
        WebSocketStub.instances[0].onmessage(liveMessage(invalidation("workspace_product_changed")));
      });

      await advance(150);
      expect(onWorkspaceCapacityRefresh).toHaveBeenCalledOnce();

      act(() => {
        WebSocketStub.instances[0].onmessage(
          liveMessage(
            invalidation("workspace_product_changed", "2026-05-06T12:02:01.000Z"),
            invalidation("template_shape_changed", "2026-05-06T12:02:02.000Z"),
          ),
        );
      });

      await advance(2999);
      expect(onWorkspaceCapacityRefresh).toHaveBeenCalledOnce();

      await advance(1);
      expect(onWorkspaceCapacityRefresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores live update events from stale sockets after the accepted Workspace context changes", async () => {
    vi.useFakeTimers();
    const WebSocketStub = installWebSocketStub();
    const onWorkspaceCapacityRefresh = vi.fn(async () => {});

    const advance = (ms) =>
      act(async () => {
        vi.advanceTimersByTime(ms);
        await Promise.resolve();
      });

    try {
      const { rerender } = render(
        <DocumentControllerHarness workspaceId="ws_1" onWorkspaceCapacityRefresh={onWorkspaceCapacityRefresh} />,
      );

      expect(WebSocketStub.instances).toHaveLength(1);
      const staleSocket = WebSocketStub.instances[0];

      act(() => {
        staleSocket.onmessage(liveMessage(invalidation("workspace_product_changed", "2026-05-06T12:01:00.000Z")));
      });

      rerender(
        <DocumentControllerHarness workspaceId="ws_2" onWorkspaceCapacityRefresh={onWorkspaceCapacityRefresh} />,
      );

      expect(WebSocketStub.instances).toHaveLength(2);
      expect(staleSocket.close).toHaveBeenCalled();

      act(() => {
        staleSocket.onmessage(liveMessage(invalidation("workspace_product_changed")));
      });

      await advance(150);
      expect(onWorkspaceCapacityRefresh).not.toHaveBeenCalled();

      act(() => {
        WebSocketStub.instances[1].onmessage(
          liveMessage(invalidation("workspace_product_changed", "2026-05-06T12:03:00.000Z")),
        );
      });

      await advance(150);
      expect(onWorkspaceCapacityRefresh).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not refresh Workspace capacity when selecting a document whose status is unchanged", async () => {
    const onWorkspaceCapacityRefresh = vi.fn(async () => {});
    const timeoutSpy = vi.spyOn(window, "setTimeout");
    const job = completedJob({ results: [] });
    const request = vi.fn(async (path) => (path === "/jobs/job_completed_1" ? job : jobList([job])));

    renderController({ request, onWorkspaceCapacityRefresh, initialWorkspace: seeded(job) });

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith("/jobs/job_completed_1", { method: "GET" });
    });

    expect(timeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 150);
    expect(onWorkspaceCapacityRefresh).not.toHaveBeenCalled();
  });

  it("preserves document list order when a live lifecycle update omits the created timestamp", async () => {
    const WebSocketStub = installWebSocketStub();

    const jobs = [
      completedJob({
        job_id: "job_newer_1",
        source_name: "newer.pdf",
        created_at: "2026-05-06T12:03:00.000Z",
        updated_at: "2026-05-06T12:04:00.000Z",
      }),
      processingJob({
        source_name: "processing.pdf",
        created_at: "2026-05-06T12:02:00.000Z",
        updated_at: "2026-05-06T12:02:30.000Z",
      }),
      completedJob({
        job_id: "job_older_1",
        source_name: "older.pdf",
        created_at: "2026-05-06T12:01:00.000Z",
        updated_at: "2026-05-06T12:01:30.000Z",
      }),
    ];

    const completedProcessingJob = completedUpdate("2026-05-06T12:05:00.000Z", { source_name: "processing.pdf" });

    const request = vi.fn(async (path) => {
      if (path === "/jobs") return jobList(jobs);

      if (path === "/jobs/job_processing_1") return completedProcessingJob;

      return jobs.find((job) => path === `/jobs/${job.job_id}`) || jobs[0];
    });

    const documentIds = () => controller().contextList.documents.map((job) => job.job_id);

    const { controller } = renderController({ request, initialWorkspace: seeded(...jobs) });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
      expect(documentIds()).toEqual(["job_newer_1", "job_processing_1", "job_older_1"]);
    });

    act(() => {
      WebSocketStub.instances[0].onmessage(liveMessage(lifecycle(completedProcessingJob)));
    });

    await waitFor(() => {
      expect(findDocument(controller(), "job_processing_1")?.status).toBe("completed");
    });
    expect(documentIds()).toEqual(["job_newer_1", "job_processing_1", "job_older_1"]);
  });

  it.each([1012, 1006])("jitters reconnects and refreshes after close code %s", async (code) => {
    vi.mocked(Math.random).mockReturnValue(0.5);
    vi.useFakeTimers();
    const WebSocketStub = installWebSocketStub();
    const request = vi.fn(async () => jobList([]));
    const onModelConfigurationInvalidation = vi.fn();
    const onEvaluationDocumentChanged = vi.fn();

    try {
      renderController({ request, onModelConfigurationInvalidation, onEvaluationDocumentChanged });

      expect(WebSocketStub.instances).toHaveLength(1);
      request.mockClear();

      act(() => {
        WebSocketStub.instances[0].onclose({ code });
      });
      await act(() => vi.advanceTimersByTimeAsync(1124));
      expect(WebSocketStub.instances).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(1));

      expect(WebSocketStub.instances).toHaveLength(2);
      expect(request).not.toHaveBeenCalled();
      act(() => {
        WebSocketStub.instances[1].onopen();
      });
      await act(() => vi.advanceTimersByTimeAsync(150));
      expect(request).toHaveBeenCalledWith("/jobs", { method: "GET" });
      expect(onModelConfigurationInvalidation).toHaveBeenCalledTimes(1);
      act(() => {
        WebSocketStub.instances[1].onmessage(
          liveMessage(
            invalidation("model_configuration_changed", "2026-09-03T00:00:00.000Z"),
            {
              type: "evaluation_document_changed",
              document_id: "eval_1",
              revision: 2,
              deleted: false,
              occurred_at: "2026-09-03T00:00:00.000Z",
            },
          ),
        );
      });
      expect(onModelConfigurationInvalidation).toHaveBeenCalledTimes(2);
      expect(onEvaluationDocumentChanged).toHaveBeenCalledWith({ document_id: "eval_1", revision: 2, deleted: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off failed handshakes up to 30 seconds and resets after an open", async () => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();

    renderController();
    await act(async () => sockets[0].onopen());

    for (const [index, delay] of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000].entries()) {
      act(() => sockets[index].onclose({ code: 1006 }));
      await act(() => vi.advanceTimersByTimeAsync(delay - 1));
      expect(sockets).toHaveLength(index + 1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(sockets).toHaveLength(index + 2);
    }

    await act(async () => sockets[7].onopen());
    act(() => sockets[7].onclose({ code: 1006 }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(sockets).toHaveLength(9);
  });

  it("backs off access checks independently from reconnect attempts", async () => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();
    const revalidate = vi.fn(async () => { throw new Error("Offline"); });

    renderController({ onWorkspaceAccessRevalidation: revalidate });
    await act(async () => sockets[0].onopen());
    act(() => sockets[0].onclose({ code: 1006 }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(revalidate).not.toHaveBeenCalled();
    await act(async () => sockets[1].onerror());
    expect(revalidate).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(sockets).toHaveLength(3);
    expect(revalidate).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(revalidate).toHaveBeenCalledTimes(2);
    act(() => sockets[2].onclose({ code: 1006 }));
    await act(() => vi.advanceTimersByTimeAsync(5999));
    expect(revalidate).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(revalidate).toHaveBeenCalledTimes(3);
  });

  it("polls an idle document list when the socket cannot open and stops polling when it opens", async () => {
    vi.useFakeTimers();
    const { instances: sockets } = installWebSocketStub();
    const request = vi.fn(async () => jobList([]));

    renderController({ request });
    await act(() => vi.advanceTimersByTimeAsync(0));
    request.mockClear();

    act(() => sockets[0].onclose({ code: 1006 }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await act(() => vi.advanceTimersByTimeAsync(29_149));
    expect(request).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(request.mock.calls.filter(([path]) => path === "/jobs")).toHaveLength(1);
    await act(async () => sockets[1].onopen());
    await act(() => vi.advanceTimersByTimeAsync(150));
    request.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(request).not.toHaveBeenCalled();
  });

  it("debounces a burst of both live revalidate event types for 150 milliseconds", async () => {
    vi.useFakeTimers();
    const WebSocketStub = installWebSocketStub();
    const request = vi.fn(async () => jobList([]));
    const onModelConfigurationInvalidation = vi.fn();

    renderController({ request, onModelConfigurationInvalidation });
    await act(async () => WebSocketStub.instances[0].onopen());
    request.mockClear();
    onModelConfigurationInvalidation.mockClear();

    await act(async () => {
      WebSocketStub.instances[0].onmessage(liveMessage({ type: "workspace_live_revalidate" }));
      WebSocketStub.instances[0].onmessage(liveMessage({ type: "extraction_jobs_revalidate" }));
      WebSocketStub.instances[0].onmessage(liveMessage({ type: "extraction_jobs_revalidate" }));
    });
    await act(() => vi.advanceTimersByTimeAsync(149));
    expect(request).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(request.mock.calls.filter(([path]) => path === "/jobs")).toHaveLength(1);
    expect(onModelConfigurationInvalidation).toHaveBeenCalledTimes(1);
    expect(WebSocketStub.instances).toHaveLength(1);
  });

  it("does not restore a locally deleted Document when a stale lifecycle message arrives", async () => {
    const WebSocketStub = installWebSocketStub();
    const job = processingJob({ job_id: "job_deleted_1", template_version: 1 });

    const { controller } = renderController({
      documentRequests: { deleteDocument: vi.fn(async () => ({ deleted: true, job_id: "job_deleted_1" })) },
      initialWorkspace: seeded(job),
      request: vi.fn(async () => jobList([job])),
    });

    await waitFor(() => {
      expect(WebSocketStub.instances).toHaveLength(1);
      expect(controller().contextList.selectedDocumentId).toBe("job_deleted_1");
      expect(controller().toolbar.documentCount).toBe(1);
    });
    let deletion;
    await act(async () => {
      deletion = controller().toolbar.onDeleteDocument();
    });
    await answerDialog("Delete document");
    await act(async () => {
      await deletion;
    });
    expect(controller().contextList.documents).toEqual([]);
    expect(controller().toolbar.documentCount).toBe(0);

    act(() => {
      WebSocketStub.instances[0].onmessage(liveMessage(lifecycle(job)));
    });
    expect(controller().contextList.documents).toEqual([]);
  });

  it("uses the backend's unfiltered total for the Documents count while rendering a filtered collection", async () => {
    installWebSocketStub();
    const filteredJob = completedJob({ job_id: "job_invoice_1", template_id: "template_invoice" });

    const { controller } = renderController({ request: vi.fn(async () => jobList([filteredJob], { total: 4 })) });

    await waitFor(() => {
      expect(controller().contextList.documents).toEqual([expect.objectContaining({ job_id: "job_invoice_1" })]);
      expect(controller().toolbar.documentCount).toBe(4);
    });
  });

  it("exposes the workspace's models for evaluations, including ones seen in live updates", async () => {
    const WebSocketStub = installWebSocketStub();
    const listDocumentEntries = vi.fn(async () => jobList([], { total: 4 }));

    const getFilterOptions = vi.fn(async () => ({
      available_models: ["provider/model-b", "provider/model-a", "provider/model-a"],
    }));

    const { controller } = renderController({ documentRequests: { getFilterOptions, listDocumentEntries } });

    await waitFor(() => {
      expect(listDocumentEntries).toHaveBeenCalledWith({ cursor: null });
      expect(controller().availableModels).toEqual(["provider/model-b", "provider/model-a"]);
    });

    act(() => {
      WebSocketStub.instances[0].onmessage(
        liveMessage(lifecycle(completedJob({ job_id: "job_new_model", model_name: "provider/model-c" }))),
      );
    });
    expect(controller().availableModels).toEqual(["provider/model-c", "provider/model-b", "provider/model-a"]);
    expect(getFilterOptions).toHaveBeenCalledOnce();
  });

  it("lists only a search's matches, runs it again on live updates, and Clear restores the full list", async () => {
    const WebSocketStub = installWebSocketStub();
    const all = [completedJob({ job_id: "job_a", source_name: "a.pdf" }), completedJob({ job_id: "job_b", source_name: "b.pdf" })];
    const listDocumentEntries = vi.fn(async () => jobList(all, { total: 2 }));
    let matches = [all[1]];
    const searchDocuments = vi.fn(async () => ({ jobs: matches, total: matches.length, total_capped: false, has_more: false }));

    const { controller, getAllByRole, getByRole } = renderController({
      showList: true,
      documentRequests: { listDocumentEntries, searchDocuments },
    });

    await waitFor(() => expect(getAllByRole("listitem")).toHaveLength(2));
    const filter = { statuses: ["completed"], text: "b" };
    act(() => controller().actions.applySearchFilter({ filter, summary: "Completed · text “b”" }));

    await waitFor(() => expect(getAllByRole("listitem")).toHaveLength(1));
    expect(searchDocuments).toHaveBeenCalledWith({ filter, cursor: null, limit: 50 });
    expect(getByRole("group", { name: "Search filter" }).textContent).toContain("1 match");
    expect(getByRole("button", { name: /b\.pdf/ })).toBeTruthy();
    expect(controller().toolbar.documentCount).toBe(2);

    matches = all;
    act(() => {
      WebSocketStub.instances[0].onmessage(liveMessage(lifecycle({ ...all[0], updated_at: "2026-05-06T12:03:00.000Z" })));
    });
    await waitFor(() => expect(getAllByRole("listitem")).toHaveLength(2));
    expect(searchDocuments).toHaveBeenCalledTimes(2);

    fireEvent.click(getByRole("button", { name: "Clear search" }));
    await waitFor(() => expect(controller().contextList.searchFilter).toBeNull());
    expect(getByRole("heading", { name: "Documents" }).className).toBe("");
    expect(listDocumentEntries).toHaveBeenCalledTimes(2);
  });

  it("selects every match of a search, loaded or not, and exports only the ready ones", async () => {
    installWebSocketStub();
    const loaded = completedJob({ job_id: "match_1", source_name: "match-1.pdf" });
    const listDocumentEntries = vi.fn(async () => jobList([loaded, completedJob({ job_id: "other" })], { total: 9 }));
    const exportDocuments = vi.fn(async () => ({ blob: new Blob(), filename: "export.xlsx", exportedCount: 2 }));

    const searchDocuments = vi.fn(async ({ idsOnly, cursor }) => {
      if (!idsOnly) return { jobs: [loaded], total: 3, total_capped: false, has_more: true, next_cursor: "more" };

      return cursor
        ? { job_ids: ["match_3"], statuses: { match_3: "processing" }, has_more: false, next_cursor: null }
        : { job_ids: ["match_1", "match_2"], statuses: { match_1: "completed", match_2: "failed" }, has_more: true, next_cursor: "ids" };
    });

    const { controller, getByRole } = renderController({
      showList: true,
      documentRequests: { listDocumentEntries, searchDocuments, exportDocuments },
    });

    await waitFor(() => expect(controller().contextList.documents).toHaveLength(2));
    act(() => controller().actions.applySearchFilter({ filter: { text: "match" }, summary: "text “match”" }));
    await waitFor(() => expect(controller().contextList.documents).toHaveLength(1));

    fireEvent.click(getByRole("checkbox", { name: "Select document match_1" }));
    fireEvent.click(getByRole("button", { name: "Select all 3" }));
    await waitFor(() => expect(controller().contextList.selectedDocumentIds).toEqual(["match_1", "match_2", "match_3"]));
    expect(controller().toolbar).toMatchObject({ selectedDocumentCount: 3, exportableDocumentCount: 2 });
    expect(controller().contextList.selectedDocumentIds).not.toContain("other");

    await act(async () => controller().toolbar.onExportDocuments());
    expect(exportDocuments).toHaveBeenCalledWith(["match_1", "match_2", "match_3"]);
  });

  it("loads every page for Select all N and selects packets as rows", async () => {
    installWebSocketStub();
    const packet = { packet_id: "packet_1", source_name: "bundle.pdf", status: "completed", children: [{ job_id: "child_1" }, { job_id: "child_2" }] };

    const listDocumentEntries = vi.fn(async ({ cursor }) =>
      cursor
        ? { jobs: [completedJob({ job_id: "older", created_at: "2026-05-01T00:00:00.000Z" })], packets: [packet], total: 4, has_more: false }
        : { jobs: [completedJob({ job_id: "newer" })], packets: [], total: 4, has_more: true, next_cursor: "p2" },
    );

    const { controller, getByRole } = renderController({ showList: true, documentRequests: { listDocumentEntries } });

    await waitFor(() => expect(controller().contextList.documents).toHaveLength(1));
    fireEvent.click(getByRole("checkbox", { name: "Select document newer" }));
    fireEvent.click(getByRole("button", { name: "Select all 4" }));
    await waitFor(() => expect(controller().contextList.selectedPacketIds).toEqual(["packet_1"]));
    expect(controller().contextList.selectedDocumentIds.sort()).toEqual(["newer", "older"]);
    // The packet row stands for both of its documents.
    expect(controller().toolbar.selectedDocumentCount).toBe(4);
    expect(listDocumentEntries.mock.calls.map(([options]) => options.cursor)).toEqual([null, "p2"]);
  });

  it("exports the first 500 ready documents of a larger selection and says so", async () => {
    installWebSocketStub();
    const jobs = Array.from({ length: 501 }, (_, i) => completedJob({ job_id: `job_${i}` }));
    const listDocumentEntries = vi.fn(async () => jobList(jobs, { total: 501 }));
    const exportDocuments = vi.fn(async () => ({ blob: new Blob(), filename: "export.xlsx", exportedCount: 500 }));
    const showActionToast = vi.fn();

    const { controller } = renderController({ documentRequests: { listDocumentEntries, exportDocuments }, showActionToast });

    await waitFor(() => expect(controller().contextList.documents).toHaveLength(501));
    act(() => controller().contextList.onToggleAllDocumentSelections(jobs.map((job) => job.job_id), true));
    globalThis.URL.createObjectURL ??= () => "blob:export";
    globalThis.URL.revokeObjectURL ??= () => {};

    await act(async () => controller().toolbar.onExportDocuments());
    expect(exportDocuments.mock.calls[0][0]).toHaveLength(500);
    expect(showActionToast).toHaveBeenCalledWith("document.export", "success", expect.objectContaining({ selectedCount: 501, limit: 500 }));
  });

  it("appends a cursor page without duplicates while retaining the selected Document", async () => {
    installWebSocketStub();

    const page = (id, minute) =>
      completedJob({
        job_id: id,
        source_name: `${id}.pdf`,
        created_at: `2026-05-06T12:0${minute}:00.000Z`,
        updated_at: `2026-05-06T12:0${minute}:00.000Z`,
      });

    const firstPage = [page("job_2", 2), page("job_1", 1)];
    const nextPage = [firstPage[1], page("job_0", 0)];

    const listDocumentEntries = vi.fn(async ({ cursor } = {}) =>
      cursor
        ? jobList(nextPage, { total: 3 })
        : jobList(firstPage, { total: 3, next_cursor: "cursor_1", has_more: true }),
    );

    const documentIds = () => controller().contextList.documents.map((job) => job.job_id);

    const { controller } = renderController({
      documentRequests: { listDocumentEntries },
      initialWorkspace: { selectedDocumentId: "job_2" },
    });

    await waitFor(() => {
      expect(documentIds()).toEqual(["job_2", "job_1"]);
      expect(controller().contextList.hasMoreDocuments).toBe(true);
    });
    await act(async () => {
      await controller().contextList.onLoadMoreDocuments();
    });
    expect(documentIds()).toEqual(["job_2", "job_1", "job_0"]);
    expect(controller().contextList.selectedDocumentId).toBe("job_2");
    expect(controller().contextList.hasMoreDocuments).toBe(false);
    expect(controller().toolbar.documentCount).toBe(3);
  });
});

function processingJob(overrides = {}) {
  return {
    job_id: "job_processing_1",
    status: "processing",
    source_name: "invoice.pdf",
    template_id: "template_test",
    created_at: "2026-05-06T12:00:00.000Z",
    updated_at: "2026-05-06T12:01:00.000Z",
    ...overrides,
  };
}

function completedJob(overrides = {}) {
  return {
    job_id: "job_completed_1",
    status: "completed",
    source_name: "invoice.pdf",
    template_id: "template_test",
    created_at: "2026-05-06T12:00:00.000Z",
    updated_at: "2026-05-06T12:02:00.000Z",
    completed_at: "2026-05-06T12:02:00.000Z",
    ...overrides,
  };
}

// A lifecycle payload completing job_processing_1; like real live updates, it omits created_at.
function completedUpdate(at, overrides = {}) {
  return {
    job_id: "job_processing_1",
    status: "completed",
    source_name: "invoice.pdf",
    template_id: "template_test",
    updated_at: at,
    completed_at: at,
    ...overrides,
  };
}

function seeded(...jobs) {
  return { selectedDocumentId: jobs[0].job_id, jobHistory: jobs };
}

function jobList(jobs, overrides = {}) {
  return { jobs, next_cursor: null, has_more: false, ...overrides };
}

function findDocument(controller, jobId) {
  return controller.contextList.documents.find((document) => document.job_id === jobId);
}

function lifecycle(job) {
  return { type: "extraction_job_lifecycle", job };
}

function invalidation(reason, occurredAt = "2026-05-06T12:02:00.000Z") {
  return { type: "workspace_context_invalidated", reason, occurred_at: occurredAt };
}

function liveMessage(...events) {
  return { data: JSON.stringify({ version: 1, events }) };
}

function renderController(props = {}) {
  let controller = null;

  const view = render(
    <DocumentControllerHarness
      workspaceId="ws_1"
      onController={(value) => {
        controller = value;
      }}
      {...props}
    />,
  );

  return { ...view, controller: () => controller };
}

function DocumentControllerHarness({
  workspaceId,
  sessionId = "user_1",
  hasApiAccess = true,
  initialWorkspace = {},
  isWorkspaceDeletionInProgress = false,
  documentRequests,
  onController,
  showList = false,
  showActionToast = vi.fn(),
  onWorkspaceCapacityRefresh,
  onWorkspaceAccessRevalidation = onWorkspaceCapacityRefresh,
  onModelConfigurationInvalidation,
  onEvaluationDocumentChanged,
  request = vi.fn(async () => jobList([])),
}) {
  const resolvedDocumentRequests = {
    deleteDocument: vi.fn(async () => ({ deleted: true, job_id: "" })),
    getFilterOptions: () => request("/jobs/filter-options", { method: "GET" }),
    listDocumentEntries: async ({ cursor = null } = {}) => {
      const params = new URLSearchParams();

      if (cursor) params.set("cursor", cursor);
      const result = await request(`/jobs${params.size ? `?${params}` : ""}`, { method: "GET" });
      const jobs = Array.isArray(result?.jobs) ? result.jobs : [];

      return {
        jobs,
        total: Number.isFinite(result?.total) ? result.total : jobs.length,
        next_cursor: result?.next_cursor || null,
        has_more: Boolean(result?.has_more),
      };
    },
    getDocument: (documentId) => request(`/jobs/${encodeURIComponent(documentId)}`, { method: "GET" }),
    submitDocument: (formData) => request("/extract", { method: "POST", body: formData }),
    ...documentRequests,
  };

  const liveUpdates = useWorkspaceLiveUpdates({
    workspaceId,
    sessionId,
    hasApiAccess,
    isWorkspaceDeletionInProgress,
    onWorkspaceAccessRevalidation,
    onWorkspaceCapacityRefresh,
    onModelConfigurationInvalidation,
    onEvaluationDocumentChanged,
  });

  const controller = useDocumentController({
    liveUpdates,
    initialWorkspace,
    templates: [],
    selectedUploadTemplateId: "",
    onSelectedUploadTemplateChange: vi.fn(),
    documentRequests: resolvedDocumentRequests,
    showActionToast,
    showDocumentUploadToast: vi.fn(),
    hasApiAccess,
    hasWorkspaceApiAccess: hasApiAccess,
    workspaceId,
    sessionId,
    onActivePageChange: vi.fn(),
  });

  onController?.(controller);

  return showList ? <DocumentContextList {...controller.contextList} /> : null;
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

  return WebSocketStub;
}
