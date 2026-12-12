import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { usePacketController } from "./usePacketController.js";
import { useState } from "react";
import { flushSync } from "react-dom";

function deferred() {
  let resolve;

  const promise = new Promise((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

const packet = { packet_id: "p1", source_name: "packet.pdf", status: "awaiting_review", plan_revision: 1 };

function setup(overrides = {}, packets = [packet]) {
  const requests = {
    getPacket: vi.fn(async () => packet),
    confirmPacketPlan: vi.fn(async () => ({})),
    deletePacket: vi.fn(async () => ({ deleted: true })),
    ...overrides,
  };

  const listing = {
    packets,
    loading: false,
    refresh: vi.fn(async () => {}),
    receivePackets: vi.fn(),
    removePackets: vi.fn(),
  };

  const showActionToast = vi.fn();

  const hook = renderHook(
    ({ workspaceId }) =>
      usePacketController({
        requests,
        enabled: true,
        sessionId: "session",
        workspaceId,
        showActionToast,
        listing,
      }),
    { initialProps: { workspaceId: "workspace-a" } },
  );

  return { ...hook, requests, listing, showActionToast };
}

describe("Packet request lifetimes", () => {
  it("refreshes selected details when the combined list completes during an active poll", async () => {
    vi.useFakeTimers();
    const finished = { ...packet, status: "completed", children: [{ job_id: "child", status: "completed" }] };
    const getPacket = vi.fn().mockResolvedValueOnce(packet).mockResolvedValue(finished);

    const { result } = renderHook(() => {
      const [packets, setPackets] = useState([packet]);

      return usePacketController({
        requests: { getPacket },
        enabled: true,
        sessionId: "session",
        workspaceId: "workspace",
        listing: {
          packets,
          loading: false,
          refresh: async () => {
            // Reconciliation publishes synchronously through useSyncExternalStore.
            flushSync(() => setPackets([finished]));
          },
        },
      });
    });

    await act(async () => {
      result.current.select(packet.packet_id);
    });
    expect(result.current.selectedPacket.status).toBe("awaiting_review");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(result.current.packets[0].status).toBe("completed");
    expect(result.current.selectedPacket).toEqual(finished);
    expect(getPacket).toHaveBeenCalledTimes(2);
  });
  it("polls the list every 30 seconds once every packet is finished", async () => {
    vi.useFakeTimers();
    const { listing, unmount } = setup({}, [{ ...packet, status: "completed" }]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29999);
    });
    expect(listing.refresh).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(listing.refresh).toHaveBeenCalledOnce();
    unmount();
    vi.useRealTimers();
  });

  it("ignores a retired workspace's pending packet detail", async () => {
    const detail = deferred();
    const { result, rerender } = setup({ getPacket: vi.fn(() => detail.promise) });

    act(() => result.current.select("p1"));
    rerender({ workspaceId: "workspace-b" });
    await act(async () => {
      detail.resolve(packet);
    });
    expect(result.current.selectedId).toBe("");
    expect(result.current.selectedPacket).toBeNull();
  });

  it("keeps a revision conflict visible while refreshing the authoritative plan", async () => {
    const { result, requests, listing, showActionToast } = setup({
      confirmPacketPlan: vi.fn(async () => {
        throw Object.assign(new Error("Plan changed; review the latest version."), { status: 409 });
      }),
    });

    act(() => result.current.select("p1"));
    await waitFor(() => expect(result.current.selectedPacket?.plan_revision).toBe(1));
    requests.getPacket.mockResolvedValue({ ...packet, plan_revision: 2 });
    await act(async () => {
      expect(await result.current.confirmPlan("p1", { revision: 1, groups: [], exclusions: [] })).toBe(false);
    });
    expect(result.current.selectedPacket.plan_revision).toBe(2);
    expect(result.current.error).toBe(
      "The split plan changed while you were reviewing. Your edits were replaced. Review the updated plan.",
    );
    expect(result.current.busy).toBe(false);
    expect(listing.refresh).not.toHaveBeenCalled();
    expect(showActionToast).not.toHaveBeenCalled();
  });

  it("reports a confirmed plan and other confirm failures with one toast each", async () => {
    const failing = setup({
      confirmPacketPlan: vi.fn(async () => {
        throw Object.assign(new Error("Database constraint failed"), { status: 500 });
      }),
    });

    act(() => failing.result.current.select("p1"));
    await waitFor(() => expect(failing.result.current.selectedPacket?.plan_revision).toBe(1));
    await act(async () => {
      expect(await failing.result.current.confirmPlan("p1", { revision: 1, groups: [], exclusions: [] })).toBe(false);
    });
    expect(failing.showActionToast).toHaveBeenCalledWith("packet.confirmPlan", "failure", {
      error: expect.objectContaining({ status: 500 }),
    });
    expect(failing.result.current.error).toBe("");

    const ok = setup();

    act(() => ok.result.current.select("p1"));
    await waitFor(() => expect(ok.result.current.selectedPacket?.plan_revision).toBe(1));
    await act(async () => {
      await ok.result.current.confirmPlan("p1", { revision: 1, groups: [], exclusions: [] });
    });
    expect(ok.showActionToast).toHaveBeenCalledWith("packet.confirmPlan", "success");
  });

  it("confirms once, reloads the packet, and refreshes the list; delete clears selection", async () => {
    const { result, requests, listing } = setup();
    act(() => result.current.select("p1"));
    await act(async () => {
      expect(await result.current.confirmPlan("p1", { revision: 1, groups: [{ pages: [1] }], exclusions: [] })).toBe(
        true,
      );
    });
    expect(requests.confirmPacketPlan).toHaveBeenCalledWith("p1", {
      revision: 1,
      groups: [{ pages: [1] }],
      exclusions: [],
    });
    expect(listing.refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      expect(await result.current.removeMany(["p1"])).toEqual(["p1"]);
    });
    expect(result.current.selectedId).toBe("");
    expect(listing.removePackets).toHaveBeenCalledWith(["p1"]);
    expect(listing.refresh).toHaveBeenCalledTimes(2);
  });
});
