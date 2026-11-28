import { isJsonObject, isString } from "../../../../shared/json.ts";
import { createByteBoundedCache } from "../../lib/byteBoundedCache";

export function nonNegativeCount(value) {
  const count = Number(value);

  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

/** Reads one search page, leaving total and cursor fallback to the caller. */
export async function requestDocumentSearch(request, filter, pagination, signal) {
  const body = {
    filter,
    ...pagination,
    cursor: pagination.cursor || undefined,
    ids_only: pagination.ids_only ? true : undefined,
  };

  const options = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };

  if (signal) options.signal = signal;

  const result = await request("/jobs/search", options);

  const page = {
    total: result?.total,
    total_capped: result?.total_capped === true,
    next_cursor: isString(result?.next_cursor) ? result.next_cursor : null,
    has_more: result?.has_more === true,
  };

  if (!body.ids_only) return { ...page, jobs: Array.isArray(result?.jobs) ? result.jobs : [] };

  return {
    ...page,
    job_ids: Array.isArray(result?.job_ids) ? result.job_ids.filter(isString) : [],
    statuses: isJsonObject(result?.statuses) ? result.statuses : {},
  };
}

export async function requestDocumentExport(request, jobIds, format) {
  const body = { job_ids: jobIds };

  if (format !== undefined) body.format = format;

  const result = await request("/jobs/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    responseType: "blob",
  });

  if (!result) return result;

  const { blob, headers } = result;

  return {
    blob,
    headers,
    exportedCount: nonNegativeCount(headers?.get?.("x-exported-job-count")),
    skippedCount: nonNegativeCount(headers?.get?.("x-skipped-job-count")),
  };
}

export function createDocumentRequestAdapter({ request, cacheMaxBytes }) {
  // Reconciliation owns access-recovery effects, after checking the session and
  // Workspace that originated the request.
  const documentRequest = (path, options) => request(path, { ...options, recoverForbiddenAccess: false });
  const documentValidators = createByteBoundedCache({ maxBytes: cacheMaxBytes });

  function normalizedDocumentId(documentId) {
    const value = String(documentId || "").trim();

    if (!value) {
      throw new Error("Document ID is required");
    }

    return value;
  }

  async function listDocuments({ search = "", cursor = null, filters = {}, groupPackets = false } = {}) {
    const params = new URLSearchParams();

    if (groupPackets) params.set("group_packets", "true");

    for (const [name, value] of [
      ["search", search],
      ["date_from", filters.dateFrom],
      ["date_to", filters.dateTo],
      ["model", filters.model],
      ["cursor", cursor],
    ]) {
      const normalized = String(value || "").trim();

      if (normalized) params.set(name, normalized);
    }

    const result = await documentRequest(`/jobs${params.size ? `?${params.toString()}` : ""}`, { method: "GET" });

    const jobs = Array.isArray(result?.jobs) ? result.jobs : [];
    const total = Number(result?.total);

    const page = {
      jobs,
      total: Number.isFinite(total) && total >= 0 ? total : jobs.length,
      status_counts: result?.status_counts,
      next_cursor: result?.next_cursor || null,
      has_more: Boolean(result?.has_more),
    };

    if (groupPackets) page.packets = Array.isArray(result?.packets) ? result.packets : [];

    return page;
  }

  return {
    async getDocumentCounts() {
      const result = await documentRequest("/jobs/counts", { method: "GET" });
      const counts = result?.status_counts;
      const values = ["queued", "processing", "completed", "failed"].map((status) => counts?.[status]);

      if (counts?.awaiting_template !== undefined) values.push(counts.awaiting_template);

      if (
        values.some((value) => !Number.isSafeInteger(value) || value < 0) ||
        !Number.isSafeInteger(result?.total) ||
        result.total !== values.reduce((sum, value) => sum + value, 0)
      ) {
        throw new Error("Document counts returned an invalid response");
      }

      return { total: result.total, status_counts: counts };
    },
    async getFilterOptions() {
      const result = await documentRequest("/jobs/filter-options", { method: "GET" });

      return {
        available_models: Array.isArray(result?.available_models)
          ? result.available_models.flatMap((model) => {
              const name = String(model);

              return name ? [name] : [];
            })
          : [],
      };
    },
    async getDocument(documentId) {
      const normalizedId = normalizedDocumentId(documentId);
      const cached = documentValidators.get(normalizedId) || null;
      const headers = new Headers();

      if (cached?.etag) {
        headers.set("if-none-match", cached.etag);
      }

      const result = await documentRequest(`/jobs/${encodeURIComponent(normalizedId)}`, {
        method: "GET",
        headers,
        responseType: "conditional-json",
      });

      if (result?.notModified) {
        if (!cached?.data) {
          throw new Error("Conditional Document response has no cached representation");
        }

        return cached.data;
      }

      const data = result?.data ?? result;
      const etag = result?.headers?.get?.("etag") || "";

      if (data && etag) {
        documentValidators.set(normalizedId, { data, etag });
      }

      return data;
    },
    listDocumentEntries(options = {}) {
      return listDocuments({ ...options, groupPackets: true });
    },
    listDocuments,
    /**
     * One page of `POST /v1/jobs/search`: the matching documents, or with `idsOnly` only their IDs
     * and statuses. `total` stops counting at the search's count cap and then sets `total_capped`.
     */
    async searchDocuments({ filter, cursor = null, limit = 50, idsOnly = false }) {
      const page = await requestDocumentSearch(documentRequest, filter, { limit, cursor, ids_only: idsOnly });

      return {
        ...page,
        total: nonNegativeCount(page.total),
        next_cursor: page.next_cursor || null,
      };
    },
    /** Fetches a retained original into memory; errors carry `source_*` codes for availability messages. */
    async getOriginal(documentId, { signal } = {}) {
      const normalizedId = normalizedDocumentId(documentId);

      const result = await documentRequest(`/jobs/${encodeURIComponent(normalizedId)}/source`, {
        method: "GET",
        cache: "no-store",
        responseType: "blob",
        signal,
      });

      if (!result?.blob) {
        throw new Error("Original document returned an invalid response");
      }

      return { blob: result.blob, filename: responseFilename(result.headers) || "document" };
    },
    async deleteDocument(documentId) {
      const normalizedId = normalizedDocumentId(documentId);

      const result = await documentRequest(`/jobs/${encodeURIComponent(normalizedId)}`, { method: "DELETE" });

      if (result?.deleted !== true || result.job_id !== normalizedId) {
        throw new Error("Document deletion returned an invalid response");
      }

      documentValidators.delete(normalizedId);

      return { deleted: true, job_id: normalizedId };
    },
    async exportDocuments(documentIds) {
      const jobIds = Array.from(
        new Set(
          (Array.isArray(documentIds) ? documentIds : []).flatMap((documentId) => {
            const id = String(documentId || "").trim();

            return id ? [id] : [];
          }),
        ),
      );

      if (!jobIds.length) {
        throw new Error("Select at least one job to export");
      }

      const result = await requestDocumentExport(documentRequest, jobIds);

      if (!result?.blob) {
        throw new Error("Job export returned an invalid response");
      }

      return {
        blob: result.blob,
        filename: responseFilename(result.headers) || "job-export.xlsx",
        exportedCount: result.exportedCount,
        skippedCount: result.skippedCount,
      };
    },
    async resolveTemplate(documentId, templateId) {
      const id = normalizedDocumentId(documentId);

      const result = await documentRequest(`/jobs/${encodeURIComponent(id)}/template`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ template_id: templateId }),
      });

      documentValidators.delete(id);

      return result;
    },
    listPackets({ cursor } = {}) {
      return documentRequest(`/packets${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { method: "GET" });
    },
    getPacket(packetId) {
      return documentRequest(`/packets/${encodeURIComponent(normalizedDocumentId(packetId))}`, { method: "GET" });
    },
    confirmPacketPlan(packetId, plan) {
      return documentRequest(`/packets/${encodeURIComponent(normalizedDocumentId(packetId))}/plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(plan),
      });
    },
    deletePacket(packetId) {
      return documentRequest(`/packets/${encodeURIComponent(normalizedDocumentId(packetId))}`, { method: "DELETE" });
    },
    async getPacketOriginal(packetId, { signal } = {}) {
      const result = await documentRequest(`/packets/${encodeURIComponent(normalizedDocumentId(packetId))}/source`, {
        method: "GET",
        responseType: "blob",
        cache: "no-store",
        signal,
      });

      if (!result?.blob) throw new Error("Packet source returned an invalid response");

      return { blob: result.blob, filename: responseFilename(result.headers) || "packet.pdf" };
    },
    async getPacketPagePreview(packetId, page, { signal } = {}) {
      const result = await documentRequest(
        `/packets/${encodeURIComponent(normalizedDocumentId(packetId))}/pages/${page}/preview`,
        {
          method: "GET",
          responseType: "blob",
          cache: "no-store",
          signal,
        },
      );

      if (!result?.blob) throw new Error("Page preview returned an invalid response");

      return result.blob;
    },
    submitDocument(formData) {
      return documentRequest("/extract", { method: "POST", body: formData });
    },
  };
}

export function extendedDownloadFilename(contentDisposition) {
  // RFC 6266: prefer the UTF-8 `filename*` form, which carries non-ASCII names.
  const extended = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);

  if (extended?.[1]) {
    try {
      return decodeURIComponent(extended[1].trim());
    } catch {
      // Fall through to the plain filename.
    }
  }

  return null;
}

function responseFilename(headers) {
  const contentDisposition = headers?.get?.("content-disposition") || "";
  const extended = extendedDownloadFilename(contentDisposition);

  if (extended !== null) return extended;

  const quoted = contentDisposition.match(/filename="([^"]+)"/i);

  if (quoted?.[1]) {
    return quoted[1];
  }

  const unquoted = contentDisposition.match(/filename=([^;]+)/i);

  return unquoted?.[1]?.trim() || "";
}
