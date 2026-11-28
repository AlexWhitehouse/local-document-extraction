import { errorResponse, HttpError } from "./lib/http";
import {
  countPdfSourceFilePages,
  InvalidPdfSourceFileError,
  PdfSourceFileCapacityError,
  PdfSourceFileLimitError,
} from "./lib/sourceFilePageCount";
import { withAuthorizedProductStore, type ProductServices } from "./localProductHttpAccess";
import { SourceObjectMissingError } from "./s3SourceObjectStore";

/**
 * Streams a retained original. Workspace access is checked on every request; only the product
 * store's retained flag grants retrieval, so processing-only files are never served.
 */
export function handleRetainedSourceFileRead({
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

  return withAuthorizedProductStore(product, request, async ({ store }) => {
    const owner = packet ? store.getDocumentPacket(jobId) : store.getExtractionJobSummary(jobId);

    if (!owner) return errorResponse(404, "not_found", "Document not found", noStore);

    const held = packet
      ? ["queued", "processing", "awaiting_review", "materializing"].includes(owner.status)
      : owner.status === "awaiting_template";

    const retained = held ? store.getProcessingSource(jobId) : store.getRetainedSourceFile(jobId);

    if (!retained) return errorResponse(404, "source_not_retained", "The original document was not retained", noStore);

    const unavailable = () =>
      errorResponse(503, "source_unavailable", "The original document is temporarily unavailable", {
        ...noStore,
        "retry-after": "5",
      });

    const headers = new Headers({
      ...noStore,
      "content-type": retained.source_mime_type,
      "content-disposition": attachmentDisposition(retained.source_name, retained.source_mime_type),
      "x-content-type-options": "nosniff",
    });

    if (retained.retained_object_key) {
      const objects = product.sourceObjects;
      const release = objects?.acquireRead(retained.retained_object_key);

      if (!objects || !release) return unavailable();

      try {
        const object = await objects.store.open(retained.retained_object_key);
        headers.set("content-length", String(object.size));

        if (request.method === "HEAD") {
          release();

          return new Response(null, { headers });
        }

        return new Response(releaseWhenDone(object.stream(), release), { headers });
      } catch (error) {
        release();

        if (error instanceof SourceObjectMissingError)
          return errorResponse(404, "source_missing", "The original document is missing from storage", noStore);
        console.warn("Retained original could not be read from object storage", error);

        return unavailable();
      }
    }

    let file: Blob | null;

    try {
      if (!product.sourceFileStore.open) throw new Error("Source file store cannot open retained originals");
      file = await product.sourceFileStore.open(retained.source_file_key);
    } catch (error) {
      console.warn("Retained Source file could not be opened", error);

      return unavailable();
    }

    if (!file) return errorResponse(404, "source_missing", "The original document is missing from storage", noStore);
    headers.set("content-length", String(file.size));

    return new Response(request.method === "HEAD" ? null : file.stream(), { headers });
  });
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

const DOWNLOAD_EXTENSIONS = new Map([
  ["application/pdf", "pdf"],
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
]);

export function attachmentDisposition(sourceName: string | null, mimeType: string): string {
  const name = sourceName?.trim() || `document.${DOWNLOAD_EXTENSIONS.get(mimeType) ?? "bin"}`;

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
