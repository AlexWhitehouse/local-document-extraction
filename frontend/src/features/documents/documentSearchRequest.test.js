import { describe, expect, it, vi } from "vitest";
import { searchDocuments, searchTargets } from "../palette/paletteSearch.js";
import { createDocumentRequestAdapter } from "./documentRequestAdapter.js";

describe("Document search request", () => {
  it("shares row decoding and preserves each caller's total, cursor and transport options", async () => {
    const jobs = [{ job_id: "one" }];
    const request = vi.fn(async () => ({ jobs, total: "12", total_capped: true, next_cursor: "", has_more: 1 }));
    const adapter = createDocumentRequestAdapter({ request });
    const filter = { statuses: ["completed"] };
    const signal = new AbortController().signal;

    await expect(adapter.searchDocuments({ filter })).resolves.toEqual({
      jobs, total: 12, total_capped: true, next_cursor: null, has_more: false,
    });
    await expect(searchDocuments(request, { filter, cursor: "previous", signal })).resolves.toEqual({
      jobs, total: 1, totalCapped: true, nextCursor: "", hasMore: false,
    });
    expect(request.mock.calls).toEqual([
      ["/jobs/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filter, limit: 50 }),
        recoverForbiddenAccess: false,
      }],
      ["/jobs/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filter, limit: 50, cursor: "previous" }),
        signal,
      }],
    ]);
  });

  it("narrows an IDs-only page and preserves the toolbar continuation and palette count fallback", async () => {
    const request = vi.fn(async () => ({
      jobs: [{ job_id: "unused" }],
      job_ids: ["one", false, "two"],
      statuses: ["failed"],
      total: "0",
      total_capped: "true",
      next_cursor: "next",
      has_more: true,
    }));

    const adapter = createDocumentRequestAdapter({ request });
    const filter = {};

    await expect(adapter.searchDocuments({ filter, cursor: "previous", limit: 500, idsOnly: true })).resolves.toEqual({
      job_ids: ["one", "two"], statuses: {}, total: 0, total_capped: false, next_cursor: "next", has_more: true,
    });
    await expect(searchTargets(request, filter)).resolves.toEqual({
      jobIds: ["one", "two"], statuses: {}, total: 2, totalCapped: false, hasMore: true,
    });
    expect(request.mock.calls[0][1].body).toBe(JSON.stringify({ filter, limit: 500, cursor: "previous", ids_only: true }));
    expect(request.mock.calls[1][1]).toEqual({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filter, ids_only: true, limit: 500 }),
    });
  });
});
