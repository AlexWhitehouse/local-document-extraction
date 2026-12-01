import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitDelegatedProductMutation } from "./localActor";
import { isJsonObject, isJsonArray, isNumber, parseJson, isString } from "../../shared/json";
import type { DocumentPacket } from "./localDocumentProcessingStore";
import { withAuthorizedProductStore, type ProductServices } from "./localProductHttpAccess";
import { getReadableOriginal, handleRetainedSourceFileRead, releaseWhenDone, sourceResponseHeaders } from "./localSourceFileHttp";
import { openRetainedSource } from "./localRetainedSourceRead";
import { writeBoundedSourceStream } from "./sourceFileStreams";
import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import type { LocalLiveUpdateHub } from "./localLiveUpdateHub";
import { validateSplitPlan, DocumentAssessmentValidationError } from "./consumer/documentAssessmentContract";
import { renderPdfPagePreview, verifyPdfBlankPages, PdfPageSelectionError } from "./lib/pdfPageOperations";
import { errorResponse, HttpError, httpErrorResponse, ifNoneMatchIncludes } from "./lib/http";
import {
  PdfSourceFileCapacityError,
  PdfSourceFileLimitError,
  InvalidPdfSourceFileError,
} from "./lib/sourceFilePageCount";
import { nowIso } from "./lib/ids";
import { isPostgresLockUnavailable } from "./postgresConnection";

let activePacketSourceOperations = 0;

/** Public packet metadata excludes internal storage keys and model configuration snapshots. */
export function publicDocumentPacket(packet: DocumentPacket) {
  const { source_file_key: _source, child_slots: _slots, configuration_snapshot: _configuration, ...visible } = packet;

  return visible;
}

export async function handleDocumentProcessingRequest({
  product,
  request,
  scheduleQueuedJob,
  liveUpdateHub,
}: {
  product: ProductServices;
  request: Request;
  scheduleQueuedJob: (job: LocalQueuedExtractionJob) => void | Promise<void>;
  liveUpdateHub?: LocalLiveUpdateHub;
}): Promise<Response> {
  const path = new URL(request.url).pathname;
  const packetMatch = path.match(/^\/v1\/packets(?:\/([^/]+)(?:\/(source|plan|pages\/([0-9]+)\/preview))?)?$/);
  const templateMatch = path.match(/^\/v1\/jobs\/([^/]+)\/template$/);
  const sessionOnly = request.method === "POST" && Boolean(templateMatch || packetMatch?.[2] === "plan");
  const packetId = packetMatch?.[1] ? decodeURIComponent(packetMatch[1]) : null;
  const noStore = { "cache-control": "private, no-store" };

  if (packetId && packetMatch?.[2] === "source" && ["GET", "HEAD"].includes(request.method)) {
    return await handleRetainedSourceFileRead({ product, request, jobId: packetId, packet: true });
  }

  return await withAuthorizedProductStore(
    product,
    request,
    async ({ store, workspace, signal: workspaceSignal, assertAuthorized }) => {
      const signal = AbortSignal.any([workspaceSignal, request.signal]);

      try {
        if (templateMatch && request.method === "POST") {
          const jobId = decodeURIComponent(templateMatch[1]!);

          const body = parseJson(await request.text());
          await assertAuthorized();

          if (!isJsonObject(body) || !isString(body.template_id) || !body.template_id.trim())
            throw new HttpError(400, "invalid_template_id", "Choose a valid template");

          if (!await store.getExtractionJobSummary(jobId)) throw new HttpError(404, "not_found", "Document not found");

          if (
            !await store.bindDocumentTemplate({
              jobId,
              templateId: body.template_id.trim(),
              manual: true,
              updatedAt: nowIso(),
            })
          )
            throw new HttpError(
              409,
              "template_resolution_conflict",
              "This document is no longer awaiting a template, or the template is not available",
            );
          const job = await store.getExtractionJobSummary(jobId);

          if (!job) throw new HttpError(404, "not_found", "Document not found");
          liveUpdateHub?.broadcastJob(workspace.id, job);

          try {
            await scheduleQueuedJob({
              job_id: jobId,
              workspace_id: workspace.id,
              template_id: job.template_id,
              template_version: job.template_version,
              enqueued_at: nowIso(),
              attempt: job.current_attempt + 1,
            });
          } catch {
            /* Durable queued job recovery owns dispatch. */
          }

          return Response.json({ ...job, results: [] }, { headers: noStore });
        }

        if (!packetMatch) throw new HttpError(404, "not_found", "Route not found");

        if (!packetId && request.method === "GET") {
          const cursorRaw = new URL(request.url).searchParams.get("cursor");

          let cursor:
            | {
                createdAt: string;
                packetId: string;
              }
            | undefined;

          if (cursorRaw) {
            try {
              const parsed = parseJson(Buffer.from(cursorRaw, "base64url").toString());

              if (!isJsonObject(parsed) || !isString(parsed.createdAt) || !isString(parsed.packetId)) throw new Error();
              cursor = { createdAt: parsed.createdAt, packetId: parsed.packetId };
            } catch {
              throw new HttpError(400, "invalid_cursor", "Invalid packet cursor");
            }
          }

          const packets = await store.listDocumentPackets({ limit: 51, cursor }),
            hasMore = packets.length > 50;

          const visible = packets.slice(0, 50),
            last = visible.at(-1);

          return Response.json(
            {
              packets: visible.map(publicDocumentPacket),
              has_more: hasMore,
              next_cursor:
                hasMore && last
                  ? Buffer.from(JSON.stringify({ createdAt: last.created_at, packetId: last.packet_id })).toString(
                      "base64url",
                    )
                  : null,
            },
            { headers: noStore },
          );
        }

        const packet = packetId ? await store.getDocumentPacket(packetId) : null;

        if (!packet || !packetId) throw new HttpError(404, "not_found", "Packet not found");

        if (packetMatch[3] && request.method === "GET") {
          const page = Number(packetMatch[3]);

          if (!packet.selected_pages.includes(page))
            throw new HttpError(400, "invalid_page", "Choose an original selected page");

          const source = await getReadableOriginal(store, packetId, packet.status, true);

          if (!source) return errorResponse(404, "source_not_retained", "The original document was not retained", noStore);
          const cache = sourceResponseHeaders(source, workspace.id, `preview-v1-page-${page}`);
          const headers = { ...cache, "content-type": "image/png", "x-content-type-options": "nosniff" };

          if (ifNoneMatchIncludes(request.headers.get("if-none-match"), cache.etag)) return new Response(null, { status: 304, headers });

          const render = () => withPacketSourceAdmission(() => withPacketFile(product, source, workspace.id, signal,
            (file) => renderPdfPagePreview(file, page, signal)));

          if (!product.sourceFileStore.cachedFile) return new Response(Uint8Array.from(await render()).buffer, { headers });

          const preview = await product.sourceFileStore.cachedFile({
            workspaceId: workspace.id, identity: `preview:${cache.etag}`,
            load: async (path) => { await Bun.write(path, Uint8Array.from(await render())); },
          });

          return new Response(releaseWhenDone(preview.file.stream(), preview.release), {
            headers: { ...headers, "content-length": String(preview.file.size) },
          });
        }

        if (packetMatch[2] === "plan" && request.method === "POST") {
          const body = parseJson(await request.text());

          if (!isJsonObject(body) || !isNumber(body.revision) || !Number.isSafeInteger(body.revision))
            throw new HttpError(400, "invalid_revision", "Provide the current plan revision");

          if (packet.plan_accepted || packet.status !== "awaiting_review" || packet.plan_revision !== body.revision)
            throw new HttpError(409, "packet_plan_conflict", "The packet plan has changed; reload before saving");

          const groups = isJsonArray(body.groups)
            ? body.groups.map((group) => (isJsonObject(group) ? (group.pages ?? null) : null))
            : body.groups;

          // Verification flags come only from server pixel/text inspection, never the client.
          const exclusions = isJsonArray(body.exclusions)
            ? body.exclusions.map((exclusion) => {
                const item = isJsonObject(exclusion) ? exclusion : null;

                return { page: item?.page, reason: item?.reason, verified_blank: false };
              })
            : body.exclusions;

          let verifiedBlankPages: number[] | undefined;

          if (
            Array.isArray(groups) &&
            groups.length === 0 &&
            Array.isArray(exclusions) &&
            packet.processing_policy.exclude_blank_pages
          ) {
            const source = await getReadableOriginal(store, packetId, packet.status, true);

            if (!source) throw new HttpError(404, "source_unavailable", "The packet source is unavailable");

            const verified = await withPacketSourceAdmission(() => withPacketFile(product, source, workspace.id, signal,
              (file) => verifyPdfBlankPages(file, packet.selected_pages, signal)));

            verifiedBlankPages = verified;

            for (const exclusion of exclusions)
              exclusion.verified_blank = isNumber(exclusion.page) && verified.includes(exclusion.page);
          }

          const plan = validateSplitPlan(
            groups,
            exclusions,
            packet.selected_pages,
            packet.processing_policy.exclude_blank_pages,
            true,
          );

          signal.throwIfAborted();
          await assertAuthorized();

          const accepted = await store.acceptDocumentPacketPlan({
            packetId,
            revision: body.revision,
            ...plan,
            manual: true,
            verifiedBlankPages,
            updatedAt: nowIso(),
          });

          if (!accepted)
            throw new HttpError(409, "packet_plan_conflict", "The packet plan has changed; reload before saving");

          try {
            await scheduleQueuedJob({
              kind: "packet",
              job_id: packetId,
              workspace_id: workspace.id,
              template_id: packet.template_id,
              template_version: packet.template_version,
              enqueued_at: nowIso(),
            });
          } catch {
            /* Recovery owns materialization of the accepted plan. */
          }

          return Response.json(publicDocumentPacket(accepted), { headers: noStore });
        }

        if (!packetMatch[2] && request.method === "DELETE") {
          const owners = [packetId, ...packet.child_slots.map((slot) => slot.job_id)];

          if (product.documentDeletion) {
            const deletion = { workspace_id: workspace.id, id: packetId, packet: true };
            await commitDelegatedProductMutation(product.delegation, store, async () => {
              await assertAuthorized();

              if (!await store.requestDocumentDeletion(deletion)) throw new HttpError(404, "not_found", "Packet not found.");

              return { deleted: true, packet_id: packetId };
            });
            const completed = await product.documentDeletion.waitForDocument(deletion, store, owners);

            return Response.json({ deleted: true, packet_id: packetId }, { headers: noStore, status: completed ? 200 : 202 });
          }

          const started: string[] = [];

          try {
            for (const jobId of owners) {
              await product.operations.beginDocumentDeletion({ workspaceId: workspace.id, jobId });
              started.push(jobId);
            }

            await assertAuthorized();

            const deleted = await commitDelegatedProductMutation(product.delegation, store, async () => {
              const removed = await store.deleteDocumentPacket({ packetId });

              if (!removed) throw new HttpError(404, "not_found", "Packet not found.");

              return removed;
            });

            if (!deleted) throw new HttpError(404, "not_found", "Packet not found");

            for (const source of deleted.sources) {
              if (source.retained_object_key && !product.sourceObjects) continue;

              if (source.retained_object_key)
                await product.sourceObjects!.manifest.markDeleting({ objectKey: source.retained_object_key, workspaceId: workspace.id });

              try {
                await product.sourceFileStore.delete(source.source_file_key, workspace.id);
                await store.markSourceFileCleaned({
                  jobId: source.job_id,
                  sourceFileKey: source.source_file_key,
                  cleanedAt: nowIso(),
                  retainedObjectKey: source.retained_object_key,
                });
              } catch {
                /* The durable deletion intent is retried by retention cleanup. */
              }
            }

            return Response.json({ deleted: true, packet_id: packetId }, { headers: noStore });
          } finally {
            for (const jobId of started)
              product.operations.completeDocumentDeletion({ workspaceId: workspace.id, jobId });
          }
        }

        if (!packetMatch[2] && request.method === "GET")
          return Response.json(publicDocumentPacket(packet), { headers: noStore });
        throw new HttpError(404, "not_found", "Route not found");
      } catch (error) {
        if (isPostgresLockUnavailable(error)) throw error;

        if (error instanceof HttpError) return httpErrorResponse(error, noStore);

        if (
          error instanceof PdfPageSelectionError ||
          error instanceof InvalidPdfSourceFileError ||
          error instanceof PdfSourceFileLimitError
        )
          return errorResponse(400, error.code, error.message, noStore);

        if (error instanceof PdfSourceFileCapacityError)
          return errorResponse(503, error.code, error.message, { ...noStore, "retry-after": "2" });

        if (
          error instanceof SyntaxError ||
          error instanceof RangeError ||
          error instanceof DocumentAssessmentValidationError
        )
          return errorResponse(400, "invalid_packet_plan", error.message, noStore);

        if (signal.aborted) return errorResponse(499, "document_processing_cancelled", "Request cancelled", noStore);

        return errorResponse(
          500,
          "document_processing_failed",
          "The document operation could not be completed",
          noStore,
        );
      }
    },
    { sessionOnly },
  );
}

async function withPacketFile<T>(
  product: ProductServices, source: Parameters<typeof openRetainedSource>[0], workspaceId: string, signal: AbortSignal,
  work: (file: string | Blob) => Promise<T>,
) {
  const read = await openRetainedSource(source, product, { workspaceId, scratchSignal: signal });

  if (!read.ok) {
    throw read.reason === "missing"
      ? new HttpError(404, "source_missing", "The packet source is missing from storage")
      : new HttpError(503, "source_unavailable", "The packet source is temporarily unavailable");
  }

  try {
    const limit = 32 * 1024 * 1024;

    if (read.size > limit) throw new HttpError(413, "source_preview_limit", "This source exceeds the 32 MiB preview limit");
    const file = read.path ?? read.file;

    if (file) return await work(file);
    const directory = await mkdtemp(join(tmpdir(), "packet-preview-"));

    try {
      const path = join(directory, "source");

      await writeBoundedSourceStream(read.stream(), path, limit, signal);

      return await work(path);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } finally {
    read.release();
  }
}

async function withPacketSourceAdmission<T>(work: () => Promise<T>): Promise<T> {
  if (activePacketSourceOperations >= 2)
    throw new HttpError(503, "packet_preview_busy", "Document preview is busy; try again shortly");
  activePacketSourceOperations++;

  try {
    return await work();
  } finally {
    activePacketSourceOperations--;
  }
}
