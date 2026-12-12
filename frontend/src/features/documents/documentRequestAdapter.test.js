import { describe, expect, it, vi } from "vitest";
import { searchDocuments, searchTargets } from "../palette/paletteSearch.js";
import { createDocumentRequestAdapter } from "./documentRequestAdapter.js";

describe("Document request adapter conditional reads", () => {
  it("rejects malformed summaries instead of replacing the displayed counts", async () => {
    const adapter = createDocumentRequestAdapter({ request: vi.fn(async () => ({ jobs: [] })) });
    await expect(adapter.getDocumentCounts()).rejects.toThrow("invalid response");
  });
  it("evicts oversized representations together with their validators", async () => {
    const request = vi.fn(async () => ({
      data: { job_id: "large", status: "completed", results: [{ answer: "x".repeat(2000) }] },
      headers: new Headers({ etag: '"large"' }),
    }));

    const adapter = createDocumentRequestAdapter({ request, cacheMaxBytes: 1000 });
    await adapter.getDocument("large");
    await adapter.getDocument("large");
    expect(request.mock.lastCall[1].headers.has("if-none-match")).toBe(false);
  });
  it("reuses the cached representation after a matching validator", async () => {
    const job = { job_id: "job_1", status: "processing", results: [] };

    const request = vi
      .fn()
      .mockResolvedValueOnce({
        data: job,
        headers: new Headers({ etag: 'W/"job-v1-first"' }),
        notModified: false,
        status: 200,
      })
      .mockResolvedValueOnce({
        data: null,
        headers: new Headers({ etag: 'W/"job-v1-first"' }),
        notModified: true,
        status: 304,
      });

    const adapter = createDocumentRequestAdapter({ request });

    await expect(adapter.getDocument("job_1")).resolves.toEqual(job);
    await expect(adapter.getDocument("job_1")).resolves.toBe(job);

    const [, secondOptions] = request.mock.calls[1];
    expect(secondOptions.responseType).toBe("conditional-json");
    expect(secondOptions.headers.get("if-none-match")).toBe('W/"job-v1-first"');
  });

  it("clears a cached validator when the Document is deleted", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        data: { job_id: "job_1", status: "completed", results: [] },
        headers: new Headers({ etag: 'W/"job-v1-terminal"' }),
      })
      .mockResolvedValueOnce({ deleted: true, job_id: "job_1" })
      .mockResolvedValueOnce({
        data: { job_id: "job_1", status: "queued", results: [] },
        headers: new Headers({ etag: 'W/"job-v1-new"' }),
      });

    const adapter = createDocumentRequestAdapter({ request });

    await adapter.getDocument("job_1");
    await adapter.deleteDocument("job_1");
    await adapter.getDocument("job_1");

    const [, finalOptions] = request.mock.calls[2];
    expect(finalOptions.headers.has("if-none-match")).toBe(false);
  });
});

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
