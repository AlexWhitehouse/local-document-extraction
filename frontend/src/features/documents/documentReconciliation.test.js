import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompletedDocumentCache } from "../../lib/completedDocumentCache";
import { createDocumentReconciliation } from "./documentReconciliation";

const running = [];

afterEach(() => {
  for (const module of running.splice(0)) module.dispose();
});

function deferred() {
  let resolve, reject;

  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });

  return { promise, resolve, reject };
}

const job = (id, overrides = {}) => ({
  job_id: id,
  status: "processing",
  source_name: `${id}.pdf`,
  created_at: "2026-09-01T00:00:00Z",
  updated_at: "2026-09-01T00:00:01Z",
  current_attempt: 1,
  ...overrides,
});

const page = (jobs, extra = {}) => ({ jobs, total: jobs.length, has_more: false, ...extra });

function setup(options = {}) {
  const storage = { getItem: () => null, setItem: vi.fn() };
  const cache = options.cache || createCompletedDocumentCache({ storage });

  const requests = {
    listDocumentEntries: vi.fn(async () => page([])),
    getDocument: vi.fn(async (id) => job(id)),
    getFilterOptions: vi.fn(async () => ({ available_models: [] })),
    searchDocuments: vi.fn(async () => page([])),
    submitDocument: vi.fn(async () => ({ job_id: "new", status: "queued" })),
    deleteDocument: vi.fn(async () => ({ deleted: true })),
    exportDocuments: vi.fn(async () => ({ blob: new Blob() })),
  };

  const callbacks = { onAccessDenied: vi.fn(), onCapacityChange: vi.fn() };
  const module = createDocumentReconciliation({ cache, uploadConcurrency: 1, ...options });

  const configure = (patch = {}) =>
    module.configure({
      sessionId: "session-a",
      workspaceId: "workspace-a",
      enabled: true,
      requests,
      callbacks,
      ...patch,
    });

  configure();
  running.push(module);

  return { module, requests, callbacks, cache, configure, snapshot: module.getSnapshot };
}

const entries = () =>
  ["first", "second"].map((id) => ({ id, file: new File([id], `${id}.png`, { type: "image/png" }) }));

describe("Document reconciliation", () => {
  it("deletes a large selection a few documents at a time and reports every result", async () => {
    const { module, requests } = setup();
    let inFlight = 0;
    let peak = 0;

    requests.deleteDocument.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;

      return { deleted: true };
    });

    const ids = Array.from({ length: 30 }, (_, i) => `doc_${i}`);
    let outcome = [];

    await module.deleteDocuments(ids, { onComplete: (results) => (outcome = results) });
    expect(requests.deleteDocument).toHaveBeenCalledTimes(30);
    expect(peak).toBeLessThanOrEqual(4);
    expect(outcome.map((result) => result.documentId)).toEqual(ids);
    expect(outcome.every((result) => result.removed)).toBe(true);
  });

  it("pages packets and documents together, preserves loaded entries on refresh, and lists only matches for a search", async () => {
    const { module, requests, snapshot } = setup();

    const children = Array.from({ length: 50 }, (_, i) =>
      job(`child_${i}`, { parent_packet_id: "packet", status: "completed" }),
    );

    const packet = { packet_id: "packet", created_at: "2026-09-02T00:00:00Z", children };

    const ordinary = Array.from({ length: 50 }, (_, i) =>
      job(`ordinary_${String(i).padStart(2, "0")}`, { status: "completed" }),
    );

    const first = {
      jobs: ordinary.slice(1),
      packets: [packet],
      total: 100,
      status_counts: { completed: 100 },
      has_more: true,
      next_cursor: "next",
    };

    requests.listDocumentEntries = vi.fn(async ({ cursor }) =>
      cursor ? { jobs: ordinary.slice(0, 1), packets: [], total: 100, has_more: false } : first,
    );
    await module.refresh();
    expect(snapshot().packets).toEqual([packet]);
    expect(snapshot().documents.filter((job) => !job.parent_packet_id)).toHaveLength(49);
    expect(snapshot().totalDocuments).toBe(100);
    expect(snapshot().statusCounts.completed).toBe(100);
    await module.refresh({ append: true });
    expect(snapshot().documents.filter((job) => !job.parent_packet_id)).toHaveLength(50);
    await module.refresh();
    expect(snapshot().documents.filter((job) => !job.parent_packet_id)).toHaveLength(50);
    expect(requests.listDocumentEntries).toHaveBeenCalledTimes(4);
    const filter = { statuses: ["completed"], text: "ordinary" };
    requests.searchDocuments.mockResolvedValue({ jobs: [children[3], ordinary[7]], total: 2, total_capped: false });
    module.setSearchFilter({ filter, summary: "Completed · text “ordinary”" });
    expect(snapshot()).toMatchObject({ documents: [], listStatus: "loading", searchFilter: { filter } });
    await vi.waitFor(() => expect(snapshot().listStatus).toBe("ready"));
    // Packet documents are listed on their own; the workspace total stays apart from the match total.
    expect(snapshot().packets).toEqual([]);
    expect(snapshot().documents.map((row) => row.job_id).sort()).toEqual(["child_3", "ordinary_07"]);
    expect(snapshot()).toMatchObject({ matchTotal: 2, matchTotalCapped: false, totalDocuments: 100 });
    expect(requests.searchDocuments).toHaveBeenCalledWith({ filter, cursor: null, limit: 50 });
    expect(requests.listDocumentEntries).toHaveBeenCalledTimes(4);
    module.setSearchFilter(null);
    await vi.waitFor(() => expect(snapshot().packets).toEqual([packet]));
    expect(snapshot().searchFilter).toBeNull();
  });

  it("runs an applied search again on live updates and never lists a document it didn't match", async () => {
    const { module, requests, snapshot } = setup();
    requests.searchDocuments.mockResolvedValueOnce(page([job("match")]));
    module.setSearchFilter({ filter: { statuses: ["failed"] }, summary: "Failed" });
    await vi.waitFor(() => expect(snapshot().documents.map((row) => row.job_id)).toEqual(["match"]));

    requests.searchDocuments.mockResolvedValueOnce(page([job("match"), job("now_failed", { status: "failed" })]));
    module.receiveLiveUpdates([job("other", { status: "queued" }), job("now_failed", { status: "failed" })]);
    expect(snapshot().documents.map((row) => row.job_id)).toEqual(["match"]);
    await vi.waitFor(() =>
      expect(snapshot().documents.map((row) => row.job_id).sort()).toEqual(["match", "now_failed"]),
    );
    expect(requests.searchDocuments).toHaveBeenCalledTimes(2);
  });

  it("selects every match by ID across pages, keeping their statuses for bulk actions", async () => {
    const { module, requests, snapshot } = setup();
    requests.searchDocuments.mockImplementation(async ({ idsOnly, cursor }) => {
      if (!idsOnly) return page([job("a")], { total: 3, has_more: true, next_cursor: "list-2" });

      return cursor
        ? { job_ids: ["c"], statuses: { c: "processing" }, has_more: false, next_cursor: null }
        : { job_ids: ["a", "b"], statuses: { a: "completed", b: "failed" }, has_more: true, next_cursor: "ids-2" };
    });
    const filter = { text: "acme" };
    module.setSearchFilter({ filter, summary: "text “acme”" });
    await vi.waitFor(() => expect(snapshot().documents).toHaveLength(1));

    await expect(module.selectAllMatches()).resolves.toBe(true);
    expect(requests.searchDocuments).toHaveBeenCalledWith({ filter, cursor: null, limit: 500, idsOnly: true });
    expect(requests.searchDocuments).toHaveBeenCalledWith({ filter, cursor: "ids-2", limit: 500, idsOnly: true });
    expect(snapshot().selectedDocumentIds).toEqual(["a", "b", "c"]);
    expect(snapshot().selectionStatuses).toEqual({ a: "completed", b: "failed", c: "processing" });

    module.toggleSelection(["b"], false);
    expect(snapshot().selectedDocumentIds).toEqual(["a", "c"]);
    await module.deleteDocuments(["c"]);
    expect(snapshot().selectedDocumentIds).toEqual(["a"]);
    module.clearSelection();
    expect(snapshot()).toMatchObject({ selectedDocumentIds: [], selectionStatuses: {} });
  });

  it("loads every remaining page for a select-all and shares a page already loading", async () => {
    const { module, requests, snapshot } = setup();
    const second = deferred();
    requests.listDocumentEntries
      .mockResolvedValueOnce(page([job("a")], { total: 3, has_more: true, next_cursor: "p2" }))
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(page([job("c")], { total: 3 }));
    await module.refresh();
    const loadMore = module.refresh({ append: true });
    const all = module.loadAll();
    second.resolve(page([job("b")], { total: 3, has_more: true, next_cursor: "p3" }));
    await loadMore;
    await expect(all).resolves.toBe(true);
    expect(requests.listDocumentEntries).toHaveBeenCalledTimes(3);
    expect(requests.listDocumentEntries.mock.calls.map(([options]) => options.cursor)).toEqual([null, "p2", "p3"]);
    expect(snapshot().documents.map((row) => row.job_id).sort()).toEqual(["a", "b", "c"]);
    expect(snapshot().hasMore).toBe(false);
  });

  it("throws a failed page from a select-all load", async () => {
    const { module, requests } = setup();
    const failure = Object.assign(new Error("Page failed"), { status: 500 });
    requests.listDocumentEntries
      .mockResolvedValueOnce(page([job("a")], { has_more: true, next_cursor: "p2" }))
      .mockRejectedValueOnce(failure);
    await module.refresh();
    await expect(module.loadAll()).rejects.toBe(failure);
  });

  it("does not overwrite packet admissions or resurrect packet deletions with an overlapping list", async () => {
    const { module, requests, snapshot } = setup();
    const old = { packet_id: "old", children: [] };
    const admitted = { packet_id: "admitted", children: [] };
    requests.listDocumentEntries = vi.fn(async () => ({ jobs: [], packets: [old] }));
    await module.refresh();
    const pending = deferred();
    requests.listDocumentEntries.mockReturnValueOnce(pending.promise);
    const refresh = module.refresh();
    module.receivePackets([admitted]);
    module.removePackets([old.packet_id]);
    pending.resolve({ jobs: [], packets: [old] });
    await refresh;
    expect(snapshot().packets.map((packet) => packet.packet_id)).toEqual(["admitted"]);
  });

  it("keeps an explicit Document outside list pages and searches, then confirms remote deletion by detail", async () => {
    const { module, requests, snapshot, configure } = setup();
    configure({ routeDocumentId: "linked" });
    requests.getDocument.mockResolvedValue(job("linked", { status: "completed", model_name: "original" }));
    await module.loadDetails("linked");
    requests.listDocumentEntries.mockResolvedValue(page([job("another")], { has_more: true, next_cursor: "next" }));
    await module.refresh();
    expect(snapshot().selectedDocumentId).toBe("linked");
    expect(requests.getDocument).toHaveBeenCalledTimes(1);
    module.setSearchFilter({ filter: { model: "other" }, summary: "model “other”" });
    requests.listDocumentEntries.mockResolvedValue(page([]));
    await module.refresh();
    expect(snapshot().selectedDocument?.job_id).toBe("linked");
    expect(snapshot().documents).toEqual([]);
    expect(requests.getDocument).toHaveBeenCalledTimes(1);
    requests.getDocument.mockRejectedValue(Object.assign(new Error("Deleted"), { status: 404 }));
    module.setSearchFilter(null);
    await module.refresh();
    expect(snapshot().selectedDocumentId).toBe("linked");
    expect(snapshot().selectedDocument).toBeNull();
    expect(snapshot().selectedDocumentError).toBe("missing");
  });

  it("submits automatic tags and physical pages without creating a job row for packet admission", async () => {
    const { module, requests, snapshot } = setup();
    requests.submitDocument.mockResolvedValue({ packet_id: "packet_1", status: "queued" });
    const onPacket = vi.fn();
    await module.submitBatch({
      templateTags: ["finance", "invoice"],
      entries: [{ id: "pdf", file: new File(["pdf"], "packet.pdf", { type: "application/pdf" }), pages: [1, 3] }],
      onPacket,
    });
    const form = requests.submitDocument.mock.calls[0][0];
    expect(form.has("template_id")).toBe(false);
    expect(JSON.parse(form.get("template_tags"))).toEqual(["finance", "invoice"]);
    expect(JSON.parse(form.get("pages"))).toEqual([1, 3]);
    expect(form.has("smart_split")).toBe(false);
    expect(onPacket).toHaveBeenCalledWith(
      expect.objectContaining({ packet_id: "packet_1", source_name: "packet.pdf" }),
    );
    expect(snapshot().documents).toEqual([]);
    expect(snapshot().totalDocuments).toBe(0);
  });

  it("refreshes counts for an unloaded lifecycle update without discarding loaded pages", async () => {
    vi.useFakeTimers();
    const { module, snapshot, requests } = setup();
    const counts = { queued: 0, processing: 1, completed: 120, failed: 0 };
    requests.listDocumentEntries.mockResolvedValueOnce(
      page([job("a", { status: "completed" })], {
        total: 121,
        status_counts: counts,
        has_more: true,
        next_cursor: "next",
      }),
    );
    await module.refresh();
    requests.listDocumentEntries.mockResolvedValueOnce(
      page([job("b", { status: "completed" })], { total: 121, status_counts: counts }),
    );
    await module.refresh({ append: true });
    expect(snapshot().statusCounts.completed).toBe(120);
    requests.getDocumentCounts = vi.fn(async () => ({
      total: 121,
      status_counts: { ...counts, processing: 0, completed: 121 },
    }));
    module.receiveLiveUpdates([job("unloaded", { status: "completed" })]);
    module.receiveLiveUpdates([job("unloaded", { status: "completed" })]);
    await vi.advanceTimersByTimeAsync(150);
    expect(snapshot().statusCounts.completed).toBe(121);
    expect(snapshot().documents.map((row) => row.job_id)).toEqual(["a", "b", "unloaded"]);
    expect(requests.getDocumentCounts).toHaveBeenCalledTimes(1);
    expect(requests.listDocumentEntries).toHaveBeenCalledTimes(2);
  });

  it("keeps live status changes when a stale list returns and decrements totals on deletion", async () => {
    vi.useFakeTimers();
    const { module, snapshot, requests } = setup();
    const counts = { queued: 0, processing: 1, completed: 120, failed: 0 };
    requests.listDocumentEntries.mockResolvedValueOnce(page([job("a")], { total: 121, status_counts: counts }));
    await module.refresh();
    const pending = deferred();
    requests.listDocumentEntries.mockReturnValueOnce(pending.promise);
    const refresh = module.refresh();
    requests.getDocumentCounts = vi.fn(async () => ({
      total: 121,
      status_counts: { ...counts, processing: 0, completed: 121 },
    }));
    module.receiveLiveUpdates([job("a", { status: "completed", updated_at: "2026-09-01T00:00:03Z" })]);
    await vi.advanceTimersByTimeAsync(150);
    pending.resolve(page([job("a")], { total: 121, status_counts: counts }));
    await refresh;
    expect(snapshot().statusCounts).toEqual({ queued: 0, processing: 0, completed: 121, failed: 0 });
    requests.getDocumentCounts.mockResolvedValue({ total: 120, status_counts: { ...counts, processing: 0 } });
    await module.deleteDocuments(["a"]);
    requests.listDocumentEntries.mockResolvedValue(page([], { total: 120, status_counts: { ...counts, processing: 0 } }));
    await vi.advanceTimersByTimeAsync(150);
    expect(snapshot().statusCounts.completed).toBe(120);
    expect(snapshot().totalDocuments).toBe(120);
  });

  it("rejects count responses overtaken by lifecycle updates or a Workspace change", async () => {
    vi.useFakeTimers();
    const { module, snapshot, requests, configure } = setup();

    const first = deferred(),
      second = deferred();

    requests.getDocumentCounts = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    module.receiveLiveUpdates([job("a")]);
    await vi.advanceTimersByTimeAsync(150);
    module.receiveLiveUpdates([job("a", { status: "completed", updated_at: "2026-09-01T00:00:03Z" })]);
    first.resolve({ total: 1, status_counts: { queued: 0, processing: 1, completed: 0, failed: 0 } });
    await Promise.resolve();
    expect(snapshot().statusCounts.completed).toBe(0);
    await vi.advanceTimersByTimeAsync(150);
    configure({ workspaceId: "workspace-b" });
    second.resolve({ total: 1, status_counts: { queued: 0, processing: 0, completed: 1, failed: 0 } });
    await Promise.resolve();
    expect(snapshot().statusCounts.completed).toBe(0);
  });

  it("preserves the list identity on selection and loading-only changes", async () => {
    const { module, snapshot, requests } = setup();
    module.receiveLiveUpdates([job("a"), job("b")]);
    const documents = snapshot().documents;
    module.selectDocument("b");
    module.toggleSelection(["b"], true);
    expect(snapshot().documents).toBe(documents);
    const pending = deferred();
    requests.getDocument.mockReturnValueOnce(pending.promise);
    const load = module.loadDetails("b", { showLoading: true });
    expect(snapshot().documents).toBe(documents);
    pending.resolve(job("b"));
    await load;
  });

  it("bounds parallel uploads and stops unsent files after the session ends", async () => {
    const { module, requests, configure } = setup({ uploadConcurrency: 2 });

    const first = deferred(),
      second = deferred();

    requests.submitDocument.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const files = [...entries(), { id: "third", file: new File(["third"], "third.png", { type: "image/png" }) }];
    const batch = module.submitBatch({ templateId: "template", entries: files });
    expect(requests.submitDocument).toHaveBeenCalledTimes(2);
    configure({ sessionId: "other-session" });
    first.resolve({ job_id: "first" });
    second.resolve({ job_id: "second" });
    await batch;
    expect(requests.submitDocument).toHaveBeenCalledTimes(2);
  });

  it("retries only explicit admission rejection with bounded backoff", async () => {
    vi.useFakeTimers();
    const { module, requests } = setup();
    requests.submitDocument.mockRejectedValueOnce(
      Object.assign(new Error("full"), { code: "local_submission_capacity_unavailable" }),
    );
    const batch = module.submitBatch({ templateId: "template", entries: entries().slice(0, 1) });
    await vi.advanceTimersByTimeAsync(1000);
    await batch;
    expect(requests.submitDocument).toHaveBeenCalledTimes(2);
  });
  it("merges unaffected rows while protecting live changes from an overlapping list, then coalesces a refresh", async () => {
    vi.useFakeTimers();
    const { module, requests, snapshot } = setup();
    requests.listDocumentEntries.mockResolvedValueOnce(page([job("a"), job("b")]));
    await module.refresh();
    const pending = deferred();
    requests.listDocumentEntries.mockReturnValueOnce(pending.promise);
    const refresh = module.refresh();
    module.receiveLiveUpdates([job("a", { status: "completed", updated_at: "2026-09-01T00:00:03Z" })]);
    module.receiveLiveUpdates([job("c", { status: "queued" })]);
    pending.resolve(page([job("a"), job("b", { source_name: "renamed.pdf", model_name: "model-b" })]));
    await refresh;
    expect(snapshot().documents.map(({ job_id }) => job_id)).toEqual(["a", "b", "c"]);
    expect(snapshot().documents[0].status).toBe("completed");
    expect(snapshot().documents[1].model_name).toBe("model-b");
    expect(snapshot().totalDocuments).toBe(3);
    requests.listDocumentEntries.mockResolvedValue(page(snapshot().documents));
    await vi.advanceTimersByTimeAsync(150);
    expect(requests.listDocumentEntries).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests.listDocumentEntries).toHaveBeenCalledTimes(3);
  });

  it("reports a failed first list as an error with its cause, then clears it on Try again", async () => {
    const { module, requests, callbacks, snapshot } = setup();
    expect(snapshot().listStatus).toBe("loading");

    const failure = Object.assign(new Error("Server down"), { status: 500 });
    requests.listDocumentEntries.mockRejectedValueOnce(failure);
    await module.refresh();

    expect(snapshot()).toMatchObject({ listStatus: "error", listError: failure, documents: [] });
    expect(callbacks.onAccessDenied).not.toHaveBeenCalled();

    requests.listDocumentEntries.mockResolvedValueOnce(page([job("a")]));
    await module.refresh();

    expect(snapshot()).toMatchObject({ listStatus: "ready", listError: null });
    expect(snapshot().documents.map((row) => row.job_id)).toEqual(["a"]);
  });

  it("keeps the loaded list when a load-more page fails and reports the failure beside it", async () => {
    const { module, requests, snapshot } = setup();
    requests.listDocumentEntries.mockResolvedValueOnce(page([job("a")], { has_more: true, next_cursor: "page-2" }));
    await module.refresh();

    const failure = Object.assign(new Error("Page failed"), { status: 500 });
    requests.listDocumentEntries.mockRejectedValueOnce(failure);
    await module.refresh({ append: true });

    expect(snapshot()).toMatchObject({ listStatus: "ready", loadMoreError: failure, loadingMore: false });
    expect(snapshot().documents.map((row) => row.job_id)).toEqual(["a"]);
  });

  it("still reports 403 as access denied", async () => {
    const { module, requests, callbacks, snapshot } = setup();
    requests.listDocumentEntries.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
    await module.refresh();

    expect(callbacks.onAccessDenied).toHaveBeenCalledTimes(1);
    expect(snapshot().listStatus).toBe("error");
  });

  it("accepts only the latest list request and invalidates old pagination when the query changes", async () => {
    const { module, requests, snapshot } = setup();

    const old = deferred(),
      latest = deferred();

    requests.listDocumentEntries.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);

    const first = module.refresh(),
      second = module.refresh();

    latest.resolve(
      page([job("new", { model_name: "new-model" })], { total: 20, has_more: true, next_cursor: "page-2" }),
    );
    await second;
    old.resolve(page([job("old")]));
    await first;
    expect(snapshot().documents[0].job_id).toBe("new");
    const more = deferred();
    requests.listDocumentEntries.mockReturnValueOnce(more.promise);
    const append = module.refresh({ append: true });
    expect(requests.listDocumentEntries.mock.lastCall[0].cursor).toBe("page-2");
    requests.searchDocuments.mockResolvedValueOnce(page([job("filtered", { model_name: "other" })], { total: 3 }));
    module.setSearchFilter({ filter: { model: "other" }, summary: "model “other”" });
    await Promise.resolve();
    more.resolve(page([job("old-page", { model_name: "other" })], { has_more: true, next_cursor: "page-3" }));
    await append;
    await vi.waitFor(() => expect(snapshot().documents.map(({ job_id }) => job_id)).toEqual(["filtered"]));
    expect(snapshot()).toMatchObject({
      hasMore: false,
      nextCursor: null,
      totalDocuments: 20,
      matchTotal: 3,
      loadingMore: false,
    });
  });

  it("rejects a list that started before a search was applied", async () => {
    const { module, requests, snapshot } = setup();
    const pending = deferred();
    requests.listDocumentEntries.mockReturnValueOnce(pending.promise);
    const refresh = module.refresh();
    requests.searchDocuments.mockResolvedValue(page([job("current", { model_name: "model-a" })]));
    module.setSearchFilter({ filter: { model: "model-a" }, summary: "model “model-a”" });
    pending.resolve(page([job("stale", { model_name: "model-a" })]));
    await refresh;
    await vi.waitFor(() => expect(snapshot().documents.map(({ job_id }) => job_id)).toEqual(["current"]));
    expect(requests.listDocumentEntries).toHaveBeenCalledTimes(1);
    expect(requests.searchDocuments.mock.lastCall[0]).toEqual({ filter: { model: "model-a" }, cursor: null, limit: 50 });
  });

  it("does not resurrect deleted Documents from pending reads or live updates and repairs selection/counts", async () => {
    const { module, requests, snapshot, cache } = setup();
    requests.listDocumentEntries.mockResolvedValueOnce(page([job("a"), job("b")]));
    await module.refresh();
    cache.store("workspace-a", job("a", { status: "completed", results: [{ answer: "cached" }] }));
    module.toggleSelection(["a", "b"], true);

    const detail = deferred(),
      list = deferred();

    requests.getDocument.mockReturnValueOnce(detail.promise);
    requests.listDocumentEntries.mockReturnValueOnce(list.promise);

    const reading = module.loadDetails("a"),
      refreshing = module.refresh();

    await module.deleteDocuments(["a"]);
    detail.resolve(job("a", { status: "completed", results: [{ answer: "stale" }] }));
    list.resolve(page([job("a"), job("b")]));
    await Promise.all([reading, refreshing]);
    module.receiveLiveUpdates([job("a", { status: "queued" })]);
    expect(snapshot()).toMatchObject({ selectedDocumentId: "b", selectedDocumentIds: ["b"], totalDocuments: 1 });
    expect(snapshot().documents.map(({ job_id }) => job_id)).toEqual(["b"]);
    expect(cache.get("workspace-a", "a")).toBeNull();
  });

  it("rejects an older detail response after a live completion and hydrates the current version once", async () => {
    const { module, requests, snapshot, cache } = setup();
    module.receiveLiveUpdates([job("a")]);
    const pending = deferred();
    requests.getDocument.mockReturnValueOnce(pending.promise);
    const reading = module.ensureSelectedDetails();
    await Promise.resolve();
    module.receiveLiveUpdates([job("a", { status: "completed", updated_at: "2026-09-01T00:00:03Z" })]);
    pending.resolve(job("a"));
    await reading;
    expect(snapshot().selectedDocument.status).toBe("completed");
    requests.getDocument.mockResolvedValue(
      job("a", { status: "completed", updated_at: "2026-09-01T00:00:03Z", results: [{ answer: "42" }] }),
    );
    await module.ensureSelectedDetails();
    await module.ensureSelectedDetails();
    expect(requests.getDocument).toHaveBeenCalledTimes(2);
    expect(cache.get("workspace-a", "a").results).toEqual([{ answer: "42" }]);
    requests.listDocumentEntries.mockResolvedValue(
      page([job("a", { status: "completed", updated_at: "2026-09-01T00:00:03Z", results: [] })]),
    );
    await module.refresh();
    expect(snapshot().selectedDocument.results).toEqual([{ answer: "42" }]);
  });

  it("orders same-timestamp lifecycle updates by attempt and rejects events from an old Workspace", () => {
    const { module, configure, snapshot } = setup();
    const oldScope = snapshot().scopeKey;
    module.receiveLiveUpdates([job("a", { status: "completed" })]);
    module.receiveLiveUpdates([job("a", { status: "processing" })]);
    expect(snapshot().selectedDocument.status).toBe("completed");
    module.receiveLiveUpdates([job("a", { status: "queued", current_attempt: 2 })]);
    expect(snapshot().selectedDocument).toMatchObject({ status: "queued", current_attempt: 2 });
    module.receiveLiveUpdates([job("a", { status: "completed", current_attempt: 1 })]);
    expect(snapshot().selectedDocument.current_attempt).toBe(2);
    configure({ workspaceId: "workspace-b" });
    module.receiveLiveUpdates([job("old", { status: "queued" })], oldScope);
    expect(snapshot().documents).toEqual([]);
  });

  it("removes a missing Document on 404 but preserves observations made after the detail request began", async () => {
    const { module, requests, snapshot } = setup();
    requests.listDocumentEntries.mockResolvedValue(page([job("a"), job("b")]));
    await module.refresh();
    const missing = Object.assign(new Error("missing"), { status: 404 });
    const pending = deferred();
    requests.getDocument.mockReturnValueOnce(pending.promise);
    const reading = module.loadDetails("a");
    module.receiveLiveUpdates([job("a", { status: "completed", updated_at: "2026-09-01T00:00:03Z" })]);
    pending.reject(missing);
    await reading;
    expect(snapshot().selectedDocument.job_id).toBe("a");
    requests.getDocument.mockRejectedValueOnce(missing);
    await module.loadDetails("a");
    expect(snapshot()).toMatchObject({ selectedDocumentId: "b", totalDocuments: 1 });
  });

  it("deduplicates details and settles synchronous adapter failures without retry loops", async () => {
    const { module, requests, snapshot } = setup();
    module.receiveLiveUpdates([job("a")]);
    requests.getDocument.mockImplementationOnce(() => {
      throw new Error("offline");
    });
    await Promise.all([module.ensureSelectedDetails(), module.loadDetails("a")]);
    await module.ensureSelectedDetails();
    expect(requests.getDocument).toHaveBeenCalledTimes(1);
    expect(snapshot().loadingDocumentId).toBe("");
    await module.loadDetails("a");
    expect(requests.getDocument).toHaveBeenCalledTimes(2);
    requests.getFilterOptions.mockImplementationOnce(() => {
      throw new Error("offline");
    });
    await module.loadModels();
    await module.loadModels();
    expect(requests.getFilterOptions).toHaveBeenCalledTimes(2);
  });

  it("keeps cached completed details on initial resolution and prunes only complete lists without a search", async () => {
    const { module, requests, cache, configure, snapshot } = setup();
    cache.store("workspace-a", job("a", { status: "completed", results: [{ answer: "42" }] }));
    cache.store("workspace-a", job("b", { status: "completed", results: [{ answer: "other" }] }));
    requests.listDocumentEntries.mockResolvedValueOnce(
      page([job("a", { status: "completed", results: [] })], { has_more: true, next_cursor: "next" }),
    );
    await module.refresh();
    expect(snapshot().selectedDocument.results).toEqual([{ answer: "42" }]);
    await module.ensureSelectedDetails();
    expect(requests.getDocument).not.toHaveBeenCalled();
    expect(cache.get("workspace-a", "b")).not.toBeNull();
    requests.listDocumentEntries.mockResolvedValue(page([]));
    module.setSearchFilter({ filter: { model: "other" }, summary: "model “other”" });
    await vi.waitFor(() => expect(snapshot().listStatus).toBe("ready"));
    expect(cache.get("workspace-a", "b")).not.toBeNull();
    module.setSearchFilter(null);
    await vi.waitFor(() => expect(cache.get("workspace-a", "b")).toBeNull());
    cache.store("workspace-a", job("a", { status: "completed" }));
    configure({ workspaceId: "workspace-b" });
    expect(cache.get("workspace-a", "a")).toBeNull();
  });

  it("ignores old Workspace reads, access failures, exports, and model options", async () => {
    const { module, requests, callbacks, configure, snapshot, cache } = setup();

    const detail = deferred(),
      list = deferred(),
      models = deferred(),
      exported = deferred(),
      deleted = deferred();

    requests.getDocument.mockReturnValue(detail.promise);
    requests.listDocumentEntries.mockReturnValue(list.promise);
    requests.getFilterOptions.mockReturnValue(models.promise);
    requests.exportDocuments.mockReturnValue(exported.promise);
    requests.deleteDocument.mockReturnValue(deleted.promise);
    const onComplete = vi.fn();

    const pending = [
      module.loadDetails("a"),
      module.refresh(),
      module.loadModels(),
      module.exportDocuments(["a"], { onComplete }),
      module.deleteDocuments(["a"], { onComplete }),
    ];

    await Promise.resolve();
    configure({ workspaceId: "workspace-b" });
    detail.resolve(job("a", { status: "completed", results: [] }));
    list.reject(Object.assign(new Error("forbidden"), { status: 403 }));
    models.resolve({ available_models: ["old-model"] });
    exported.resolve({ blob: new Blob() });
    deleted.resolve({ deleted: true });
    await Promise.all(pending);
    expect(snapshot()).toMatchObject({ documents: [], availableModels: [], totalDocuments: 0 });
    expect(callbacks.onCapacityChange).not.toHaveBeenCalled();
    expect(callbacks.onAccessDenied).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(cache.get("workspace-a", "a")).toBeNull();
  });

  it("pins a batch to its original Workspace adapter and suppresses old UI effects after switching", async () => {
    const createPreview = vi.fn(() => "blob:preview");
    const { module, requests, callbacks, configure, snapshot } = setup({ createPreview });
    const first = deferred();
    requests.submitDocument.mockReturnValueOnce(first.promise);

    const onComplete = vi.fn(),
      onProgress = vi.fn();

    const batch = module.submitBatch({ templateId: "template-a", entries: entries(), onComplete, onProgress });
    const nextRequests = { ...requests, submitDocument: vi.fn() };
    configure({ workspaceId: "workspace-b", requests: nextRequests });
    first.resolve({ job_id: "first", status: "queued" });
    await batch;
    expect(requests.submitDocument).toHaveBeenCalledTimes(2);
    expect(requests.submitDocument.mock.calls.map(([form]) => form.get("template_id"))).toEqual([
      "template-a",
      "template-a",
    ]);
    expect(nextRequests.submitDocument).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(callbacks.onCapacityChange).not.toHaveBeenCalled();
    expect(createPreview).not.toHaveBeenCalled();
    expect(snapshot().documents).toEqual([]);
  });

  it.each(["identity", "explicit-clear", "auth-action"])(
    "stops unsent batch entries on session invalidation (%s)",
    async (change) => {
      const { module, requests, configure, snapshot, callbacks } = setup();
      const first = deferred();
      requests.submitDocument.mockReturnValueOnce(first.promise);
      const onComplete = vi.fn();
      const batch = module.submitBatch({ templateId: "template-a", entries: entries(), onComplete });

      if (change === "identity") configure({ sessionId: "session-b" });

      if (change === "explicit-clear") {
        module.clear({ sessionEnded: true });
        configure(); // A render with the old session must not reactivate it.
      }

      if (change === "auth-action") module.cancelPendingSubmissions();
      first.resolve({ job_id: "first", status: "queued" });
      await batch;
      expect(requests.submitDocument).toHaveBeenCalledTimes(1);
      expect(onComplete).not.toHaveBeenCalled();
      expect(callbacks.onCapacityChange).not.toHaveBeenCalled();
      expect(snapshot()).toMatchObject({ documents: [], uploading: false });
    },
  );

  it("releases local previews exactly once when deleted or leaving a Workspace", async () => {
    const revokePreview = vi.fn();
    const { module, requests, configure } = setup({ createPreview: (file) => `blob:${file.name}`, revokePreview });
    requests.submitDocument
      .mockResolvedValueOnce({ job_id: "a", status: "queued" })
      .mockResolvedValueOnce({ job_id: "b", status: "queued" });
    await module.submitBatch({ templateId: "template-a", entries: entries() });
    await module.deleteDocuments(["a"]);
    configure({ workspaceId: "workspace-b" });
    module.dispose();
    expect(revokePreview.mock.calls).toEqual([["blob:first.png"], ["blob:second.png"]]);
  });

  it("continues to render completed details when browser cache writes fail", async () => {
    const cache = {
      get: () => null,
      store: () => {
        throw new Error("quota");
      },
    };

    const { module, requests, snapshot } = setup({ cache });
    requests.getDocument.mockResolvedValue(job("a", { status: "completed", results: [{ answer: "42" }] }));
    await module.loadDetails("a");
    expect(snapshot().selectedDocument.results).toEqual([{ answer: "42" }]);
  });
});
