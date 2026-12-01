import { createHash } from "node:crypto";
import { sourceFileExtension } from "../../shared/sourceFileTypes";
import { errorResponse, HttpError, ifNoneMatchIncludes } from "./lib/http";
import {
  countPdfSourceFilePages,
  InvalidPdfSourceFileError,
  PdfSourceFileCapacityError,
  PdfSourceFileLimitError,
} from "./lib/sourceFilePageCount";
import { withAuthorizedProductStore, type ProductServices } from "./localProductHttpAccess";
import type { LocalWorkspaceProductStoreHandle } from "./localWorkspaceProductStoreRegistry";
import { openRetainedSource } from "./localRetainedSourceRead";
import { SourceObjectMissingError } from "./s3SourceObjectStore";

/**
 * Streams a retained original. Workspace access is checked on every request; only the product
 * store's retained flag grants retrieval, so processing-only files are never served.
 */
export async function handleRetainedSourceFileRead({
  product,
  jobId,
  request,
  packet = false,
}: {
  product: ProductServices;
  jobId: string;
  request: Request;
  packet?: boolean;
}): Promise<Response> {
  const noStore = { "cache-control": "private, no-store" };

  return await withAuthorizedProductStore(product, request, async ({ store, workspace, signal }) => {
    const owner = packet ? await store.getDocumentPacket(jobId) : await store.getExtractionJobSummary(jobId);

    if (!owner) return errorResponse(404, "not_found", "Document not found", noStore);

    const retained = await getReadableOriginal(store, jobId, owner.status, packet);

    if (!retained) return errorResponse(404, "source_not_retained", "The original document was not retained", noStore);

    const missing = () => errorResponse(404, "source_missing", "The original document is missing from storage", noStore);

    const unavailable = () =>
      errorResponse(503, "source_unavailable", "The original document is temporarily unavailable", {
        ...noStore,
        "retry-after": "5",
      });

    const headers = new Headers({
      ...sourceResponseHeaders(retained, workspace.id, "original-v1"),
      "content-type": retained.source_mime_type,
      "content-disposition": attachmentDisposition(retained.source_name, retained.source_mime_type),
      "x-content-type-options": "nosniff",
    });

    if (ifNoneMatchIncludes(request.headers.get("if-none-match"), headers.get("etag")!)) {
      return new Response(null, { status: 304, headers });
    }

    const read = await openRetainedSource(retained, product, {
      workspaceId: workspace.id, scratchSignal: AbortSignal.any([request.signal, signal]),
    });

    if (!read.ok) return read.reason === "missing" ? missing() : unavailable();
    headers.set("content-length", String(read.size));

    if (request.method === "HEAD") {
      read.release();

      return new Response(null, { headers });
    }

    if (read.file) return new Response(read.stream(), { headers });

    try {
      return new Response(releaseWhenDone(read.stream(), read.release), { headers });
    } catch (error) {
      read.release();

      if (error instanceof SourceObjectMissingError) return missing();
      console.warn("Retained original could not be read from object storage", error);

      return unavailable();
    }
  });
}

export function getReadableOriginal(store: LocalWorkspaceProductStoreHandle, jobId: string, status: string, packet: boolean) {
  const held = packet ? ["queued", "processing", "awaiting_review", "materializing"].includes(status) : status === "awaiting_template";

  return held ? store.getProcessingSource(jobId) : store.getRetainedSourceFile(jobId);
}

export function sourceResponseHeaders(source: {
  source_file_key: string; retained_object_key: string | null; source_mime_type: string; source_name: string | null;
}, workspaceId: string, representation: string) {
  const digest = createHash("sha256").update(JSON.stringify([
    workspaceId, representation, source.retained_object_key ?? source.source_file_key, source.source_mime_type, source.source_name,
  ])).digest("base64url");

  return {
    // Revalidate authorization even while the browser holds the response body.
    "cache-control": "private, max-age=0, must-revalidate",
    vary: "Cookie, Authorization, X-Workspace-Id",
    etag: `W/"${digest}"`,
  };
}

/** Releases a read permit when the stream ends, errors or the client disconnects. */
export function releaseWhenDone(stream: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
  const reader = stream.getReader();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();

        if (done) {
          release();
          controller.close();

          return;
        }

        controller.enqueue(value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

export function attachmentDisposition(sourceName: string | null, mimeType: string): string {
  const name = sourceName?.trim() || `document.${sourceFileExtension(mimeType) ?? "bin"}`;

  const fallback =
    name
      .replace(/[^A-Za-z0-9._ -]/g, "_")
      .replace(/^\.+/, "_")
      .slice(0, 200) || "document";

  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function countLocalSourceFilePages(
  sourceMimeType: string,
  sourceBytes: ArrayBuffer | string,
  signal?: AbortSignal,
): Promise<number | null> {
  if (sourceMimeType !== "application/pdf") return null;

  try {
    return await countPdfSourceFilePages(sourceBytes, signal);
  } catch (error) {
    if (error instanceof InvalidPdfSourceFileError || error instanceof PdfSourceFileLimitError) {
      throw new HttpError(400, error.code, error.message);
    }

    if (error instanceof PdfSourceFileCapacityError) {
      throw new HttpError(503, error.code, error.message);
    }

    throw error;
  }
}
