import { act, fireEvent, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDocumentController } from "./useDocumentController.js";

const childJob = (id, pages) => ({
  job_id: id,
  parent_packet_id: "packet",
  status: "completed",
  source_name: `${id}.pdf`,
  source_retained: true,
  source_pages: pages,
  template_id: "invoice",
  template_version: 1,
  created_at: "2026-10-02T20:00:00.000Z",
  updated_at: "2026-10-02T20:01:00.000Z",
  results: [{ field_id: "total", answer: 10 }],
});

const first = childJob("first_child", [1, 2]);

const second = childJob("second_child", [3]);

const packet = {
  packet_id: "packet",
  source_name: "bundle.pdf",
  source_retained: true,
  selected_pages: [1, 2, 3],
  status: "completed",
  plan_accepted: true,
  plan: { groups: [{ pages: [1, 2] }, { pages: [3] }], exclusions: [] },
  children: [first, second],
  created_at: "2026-10-02T20:00:00.000Z",
};

const failure = () => Object.assign(new Error("Temporary failure"), { status: 500 });

function deferred() {
  let resolve;

  const promise = new Promise((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup({ route = {}, getDocument, documents = [] } = {}) {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", undefined);

  const requests = {
    listDocuments: vi.fn(async () => ({ jobs: documents, total: documents.length })),
    listDocumentEntries: vi.fn(async () => ({ jobs: documents, packets: [packet], total: documents.length + 2 })),
    getFilterOptions: vi.fn(async () => ({ available_models: [] })),
    listPackets: vi.fn(async () => ({ packets: [packet] })),
    getPacket: vi.fn(async () => packet),
    getDocument: vi.fn(getDocument || (async (id) => [first, second].find((job) => job.job_id === id))),
    deleteDocument: vi.fn(async (id) => ({ deleted: true, job_id: id })),
    deletePacket: vi.fn(async () => ({ deleted: true })),
    getOriginal: vi.fn(async () => ({ blob: new Blob(["pdf"]), filename: "first_child.pdf" })),
    getPacketOriginal: vi.fn(async () => ({ blob: new Blob(["pdf"]), filename: "bundle.pdf" })),
    exportDocuments: vi.fn(async () => ({ blob: new Blob(["x"]), filename: "x.xlsx", exportedCount: 1, skippedCount: 0 })),
  };

  const onDocumentNavigation = vi.fn();
  let hook;
  await act(async () => {
    hook = renderHook(
      ({ routePacketId = "", routeDocumentId = "" }) =>
        useDocumentController({
          documentRequests: requests,
          templates: [{ id: "invoice", name: "Invoice" }],
          workspaceId: "workspace",
          sessionId: "session",
          hasApiAccess: true,
          hasWorkspaceApiAccess: true,
          showActionToast: vi.fn(),
          showDocumentUploadToast: vi.fn(),
          onActivePageChange: vi.fn(),
          onDocumentNavigation,
          routePacketId,
          routeDocumentId,
        }),
      { initialProps: route },
    );
  });

  return { ...hook, requests, onDocumentNavigation };
}

const detailCalls = (requests, id) => requests.getDocument.mock.calls.filter(([value]) => value === id).length;

describe("Packet action targets", () => {
  it("stops loading a failing packet document link and loads it again only on retry", async () => {
    const f = await setup({
      route: { routePacketId: "packet", routeDocumentId: "second_child" },
      getDocument: async () => {
        throw failure();
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const settled = detailCalls(f.requests, "second_child");
    expect(settled).toBeGreaterThan(0);
    expect(settled).toBeLessThanOrEqual(3);
    // Packet polling keeps revalidating over HTTP; the failed document is not requested again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
    });
    expect(f.requests.listDocumentEntries.mock.calls.length).toBeGreaterThan(1);
    expect(detailCalls(f.requests, "second_child")).toBe(settled);
    expect(f.result.current.navigation.error).toBe("error");
    expect(f.result.current.documentPage.packetPage.documentErrorId).toBe("second_child");
    expect(f.result.current.documentPage.packetPage.pendingDocumentId).toBe("");

    f.requests.getDocument.mockImplementation(async () => second);
    await act(async () => {
      await f.result.current.navigation.retry();
    });
    expect(detailCalls(f.requests, "second_child")).toBe(settled + 1);
    expect(f.result.current.navigation.error).toBe("");
    expect(f.result.current.documentPage.packetPage.activeDocument?.job_id).toBe("second_child");
    expect(f.result.current.documentPage.packetPage.documentError).toBe("");
    expect(f.result.current.toolbar.selectedDocumentId).toBe("second_child");
  });

  it("retries a failed packet tab from the packet page without navigating", async () => {
    let fail = true;

    const f = await setup({
      route: { routePacketId: "packet", routeDocumentId: "second_child" },
      getDocument: async (id) => {
        if (fail) throw failure();

        return [first, second].find((job) => job.job_id === id);
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.result.current.documentPage.packetPage.documentErrorId).toBe("second_child");
    fail = false;
    await act(async () => {
      await f.result.current.documentPage.packetPage.onRetryDocument("second_child");
    });
    expect(f.onDocumentNavigation).not.toHaveBeenCalled();
    expect(f.result.current.documentPage.packetPage.activeDocument?.job_id).toBe("second_child");
  });

  it("keeps Delete, Export and Download disabled while a packet document loads instead of widening to the packet", async () => {
    const pending = deferred();

    const f = await setup({
      route: { routePacketId: "packet", routeDocumentId: "second_child" },
      getDocument: (id) => (id === "second_child" ? pending.promise : Promise.resolve(first)),
    });

    expect(f.result.current.documentPage.packetPage.pendingDocumentId).toBe("second_child");
    expect(f.result.current.toolbar.selectedDocumentId).toBe("");
    expect(f.result.current.toolbar.exportableDocumentCount).toBe(0);
    expect(f.result.current.toolbar.canDownloadOriginal).toBe(false);
    await act(async () => {
      await f.result.current.toolbar.onDeleteDocument();
      await f.result.current.toolbar.onDownloadOriginal();
      await f.result.current.toolbar.onExportDocuments();
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(f.requests.deletePacket).not.toHaveBeenCalled();
    expect(f.requests.getPacketOriginal).not.toHaveBeenCalled();
    expect(f.requests.exportDocuments).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve(second);
    });
    expect(f.result.current.toolbar.selectedDocumentId).toBe("second_child");
    let deletion;
    await act(async () => {
      deletion = f.result.current.toolbar.onDeleteDocument();
    });
    expect(screen.getByRole("alertdialog", { name: 'Delete "second_child.pdf"?' })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete document" }));
    await act(async () => {
      await deletion;
    });
    expect(f.requests.deleteDocument).toHaveBeenCalledWith("second_child");
    expect(f.requests.deletePacket).not.toHaveBeenCalled();
  });

  it("keeps actions unresolved after a packet document fails to load", async () => {
    const f = await setup({
      route: { routePacketId: "packet", routeDocumentId: "second_child" },
      getDocument: async () => {
        throw failure();
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.result.current.toolbar.selectedDocumentId).toBe("");
    expect(f.result.current.toolbar.canDownloadOriginal).toBe(false);
  });

  it("targets the packet on its overview", async () => {
    const f = await setup({ route: { routePacketId: "packet" } });
    expect(f.result.current.toolbar.selectedDocumentId).toBe("packet");
    expect(f.result.current.toolbar.exportableDocumentCount).toBe(2);
  });

  it("shows only the latest packet document after rapid navigation", async () => {
    const slow = deferred();

    const f = await setup({
      route: { routePacketId: "packet", routeDocumentId: "first_child" },
      getDocument: (id) => (id === "first_child" ? slow.promise : Promise.resolve(second)),
    });

    await act(async () => {
      f.rerender({ routePacketId: "packet", routeDocumentId: "second_child" });
    });
    await act(async () => {
      slow.resolve(first);
    });
    expect(f.result.current.documentPage.packetPage.activeDocumentId).toBe("second_child");
    expect(f.result.current.documentPage.packetPage.activeDocument?.job_id).toBe("second_child");
    expect(f.result.current.documentPage.packetPage.pendingDocumentId).toBe("");
    expect(f.result.current.toolbar.selectedDocumentId).toBe("second_child");
  });

  it("defaults to the owning packet when the newest document belongs to one", async () => {
    const f = await setup();
    expect(f.result.current.navigation.defaultSelection).toEqual({ packetId: "packet" });
  });

  it("defaults to the newest document when it stands alone", async () => {
    const standalone = { ...childJob("standalone", [1]), parent_packet_id: null, created_at: "2026-10-03T00:00:00Z" };
    const f = await setup({ documents: [standalone] });
    expect(f.result.current.navigation.defaultSelection).toEqual({ documentId: "standalone" });
  });
});
