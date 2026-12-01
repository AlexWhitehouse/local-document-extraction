import { SourceObjectUnavailableError } from "./s3SourceObjectStore";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { isJsonObject, isString, parseJson, type JsonValue } from "../../shared/json";
import { sourceFileExtension } from "../../shared/sourceFileTypes";
import { normalizeTemplateTagName } from "../../shared/templateTags";
import { ExtractionCancelledError, ModelGatewayRequestError, RetryableError } from "./consumer/modelGateway";
import { generateTemplate } from "./consumer/templateGeneration";
import { buildTextJobExport, readJobExportFormat } from "./jobExportFormats";
import { errorResponse, HttpError, httpErrorResponse, routeNotFound } from "./lib/http";
import { newId, nowIso } from "./lib/ids";
import { materializePdfPages, PdfPageSelectionError, validatePdfPageSelection } from "./lib/pdfPageOperations";
import {
  InvalidPdfSourceFileError,
  PdfSourceFileCapacityError,
  PdfSourceFileLimitError,
} from "./lib/sourceFilePageCount";
import { parseJsonBody, validateExtractRequest } from "./lib/validation";
import { commitDelegatedProductMutation } from "./localActor";
import { assertKnownDocumentRequestBodyLength } from "./localDocumentBodyLimit";
import { publicDocumentPacket } from "./localDocumentProcessingHttp";
import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import { buildJobExportInWorker } from "./localJobExportWorker";
import type { LocalLiveUpdateHub } from "./localLiveUpdateHub";
import { parseLocalMultipartSubmission, restoreStagedSource } from "./localMultipartSubmission";
import type { LocalProductAnalytics } from "./localProductAnalytics";
import {
  authorizeLocalProductRequest,
  withAuthorizedProductStore,
  workspaceProductDataAccessErrorResponse,
  type AuthorizedWorkspace,
  type ProductServices,
} from "./localProductHttpAccess";
import { publishLocalRetainedSourceObject } from "./localRetainedSourceObjectPublication";
import type { HeldRetainedObjectDestination } from "./localRetainedSourceObjectRouting";
import { countLocalSourceFilePages } from "./localSourceFileHttp";
import { INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import type { LocalSourceFileStore } from "./sourceFileStore";
import { newOriginalRetentionBlocker, type WorkspaceSourceStorageResolver } from "./localSourceStorageDestinations";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import { LocalWorkspaceOperationError } from "./localWorkspaceProductOperations";
import type { LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";
import { TemplateTagNameConflictError } from "./workspaceTemplates";
import type { LocalWorkspaceProductStoreHandle } from "./localWorkspaceProductStoreRegistry";
import { effectiveDocumentProcessingPolicy } from "./workspaceDocumentProcessing";
import {
  workspaceModelForRole,
  configurationMissing,
  createWorkspaceCredentialVault,
} from "./workspaceModelConfiguration";
import { createWorkspaceTemplate, updateWorkspaceTemplate } from "./workspaceTemplateOperations";

let activeJobExports = 0;

export async function handleTemplateGeneration({
  product,
  request,
  maxSourceFileBytes,
  modelGatewayRequestTimeoutMs,
}: {
  product: ProductServices;
  request: Request;
  maxSourceFileBytes: number;
  modelGatewayRequestTimeoutMs: number;
}): Promise<Response> {
  const { stateDirectory } = product;

  return await withAuthorizedProductStore(product, request, async ({ store, signal: workspaceSignal, workspace }) => {
    let temporaryPath: string | undefined;
    let releaseStagedObject: (() => Promise<void>) | undefined;
    const signal = AbortSignal.any([request.signal, workspaceSignal]);

    try {
      const configuration = await store.readModelConfiguration();

      if (!configuration) throw configurationMissing();

      const credential = createWorkspaceCredentialVault().decrypt(
        workspace.id,
        configuration.credential_ciphertext,
      );

      const maximumBytes = workspace.max_source_file_bytes ?? maxSourceFileBytes;
      assertKnownDocumentRequestBodyLength(request, maximumBytes);

      const sample = await parseLocalMultipartSubmission({
        request: new Request(request, { signal }),
        stateDirectory,
        maxSourceFileBytes: maximumBytes,
        purpose: "template-generation",
        staging: product.sourceFileStore.staging && { store: product.sourceFileStore.staging, workspaceId: workspace.id },
      });

      temporaryPath = sample.source.temporaryPath;
      releaseStagedObject = sample.source.releaseStagedObject;

      if (sample.source.mimeType === "application/pdf") {
        await restoreStagedSource(sample.source, product.sourceFileStore.staging);
        await countLocalSourceFilePages(sample.source.mimeType, temporaryPath, signal);
      }

      const template = await generateTemplate(
        {
          ...workspaceModelForRole(configuration, "assistant"),
          credential,
          workspaceId: workspace.id,
          requestTimeoutMs: modelGatewayRequestTimeoutMs,
        },
        await restoreStagedSource(sample.source, product.sourceFileStore.staging),
        sample.source.mimeType,
        sample.instructions || "",
        signal,
      );

      return Response.json(template, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      if (signal.aborted || error instanceof ExtractionCancelledError) {
        return errorResponse(499, "template_generation_cancelled", "Template generation cancelled");
      }

      if (error instanceof HttpError) return httpErrorResponse(error);

      if (error instanceof ModelGatewayRequestError || error instanceof RetryableError) {
        return errorResponse(
          502,
          "template_generation_failed",
          `${error.message}. Check the workspace model configuration or try again.`,
        );
      }

      return errorResponse(500, "template_generation_failed", "Template generation failed. Please try again.");
    } finally {
      if (temporaryPath) await rm(temporaryPath, { force: true });
      await releaseStagedObject?.().catch(() => {});
    }
  });
}

export async function handleTemplateRequest({
  product,
  productAnalytics,
  request,
  readOnly = false,
  templateId,
}: {
  product: ProductServices;
  productAnalytics?: LocalProductAnalytics;
  request: Request;
  readOnly?: boolean;
  templateId: string;
}): Promise<Response> {
  return await withAuthorizedProductStore(product, request, async ({ store, workspace, assertAuthorized }) => {
    try {
      if (!readOnly) await ensureStarterTemplate(product.workspaceControl, store, workspace.id);

      if (templateId && request.method === "GET") {
        const template = await store.getTemplate(templateId);

        if (!template) throw templateNotFound();

        return Response.json(template);
      }

      if (templateId && request.method === "PATCH") {
        const patch = parseJsonBody(await request.text());
        await assertAuthorized();

        const updated = await updateWorkspaceTemplate(store, templateId, patch);

        if (!updated) throw templateNotFound();
        productAnalytics?.record({
          type: "template_updated",
          workspaceId: workspace.id,
          templateId: updated.template_id,
          templateVersion: updated.version,
          status: updated.status,
          fieldCount: (await store.getTemplate(templateId))?.fields.length ?? 0,
        });

        return Response.json(updated);
      }

      if (templateId && request.method === "DELETE") {
        if (!await store.deleteTemplate({ templateId, deletedAt: nowIso() })) throw templateNotFound();

        return new Response(null, { status: 204 });
      }

      if (!templateId && request.method === "GET") {
        return Response.json({ templates: await store.listTemplates() });
      }

      if (!templateId && request.method === "POST") {
        const payload = parseJsonBody(await request.text());
        await assertAuthorized();

        const created = await createWorkspaceTemplate(store, payload);

        productAnalytics?.record({
          type: "template_created",
          workspaceId: workspace.id,
          templateId: created.template_id,
          templateVersion: created.version,
          status: created.status,
          fieldCount: (await store.getTemplate(created.template_id))?.fields.length ?? 0,
        });

        return Response.json(created, { status: 201 });
      }

      return routeNotFound();
    } catch (error) {
      if (error instanceof HttpError) return httpErrorResponse(error);
      throw error;
    }
  });
}

export async function handleTemplateTagRequest({
  product,
  request,
  tagId,
}: {
  product: ProductServices;
  request: Request;
  tagId: string;
}): Promise<Response> {
  return await withAuthorizedProductStore(product, request, async ({ store }) => {
    try {
      if (!tagId && request.method === "GET") return Response.json({ tags: await store.listTemplateTags() });

      if (tagId && request.method === "PATCH") {
        const body = parseJsonBody(await request.text());
        let name: string;

        try {
          name = normalizeTemplateTagName(isJsonObject(body) ? body.name : undefined);
        } catch (error) {
          throw new HttpError(400, "invalid_tags", error instanceof Error ? error.message : "Invalid Template tag");
        }

        const tag = await store.renameTemplateTag({ tagId, name, updatedAt: nowIso() });

        if (!tag) throw new HttpError(404, "tag_not_found", "Template tag not found");

        return Response.json(tag);
      }

      if (tagId && request.method === "DELETE") {
        if (!await store.deleteTemplateTag({ tagId, updatedAt: nowIso() }))
          throw new HttpError(404, "tag_not_found", "Template tag not found");

        return new Response(null, { status: 204 });
      }

      return routeNotFound();
    } catch (error) {
      if (error instanceof TemplateTagNameConflictError) return errorResponse(409, "tag_name_conflict", error.message);

      if (error instanceof HttpError) return httpErrorResponse(error);
      throw error;
    }
  });
}

export async function handleLocalDocumentSubmission({
  product,
  maxSourceFileBytes,
  liveUpdateHub,
  productAnalytics,
  request,
  scheduleQueuedJob,
  submissionId,
}: {
  product: ProductServices;
  maxSourceFileBytes: number;
  liveUpdateHub?: LocalLiveUpdateHub;
  productAnalytics?: LocalProductAnalytics;
  request: Request;
  scheduleQueuedJob: (job: LocalQueuedExtractionJob) => void | Promise<void>;
  submissionId?: string;
}): Promise<Response> {
  const { sourceFileStore, sourceStorage, stateDirectory, workspaceControl } = product;

  return await withAuthorizedProductStore(
    product,
    request,
    async ({ store: productStore, signal: workspaceSignal, workspace, assertAuthorized }) => {
      const workspaceId = workspace.id;

      const accept = async <T>(operation: () => T | Promise<T>) => {
        workspaceSignal.throwIfAborted();
        await assertAuthorized();

        return operation();
      };

      // Captured once, when the server begins accepting the upload; later setting changes apply to later uploads.
      const storage = await sourceStorage(workspaceId);
      const sourceRetained = newOriginalRetentionBlocker(storage, workspace.source_retention_disabled) === null;

      // The bucket is fixed with the decision: this upload finishes there even if the settings change meanwhile.
      const destination =
        sourceRetained && storage.provider === "s3" ? (await product.sourceObjects?.destinationFor(workspaceId) ?? null) : null;

      const maximumBytes = workspace.max_source_file_bytes ?? maxSourceFileBytes;
      const signal = AbortSignal.any([request.signal, workspaceSignal]);

      try {
        const configuration = await productStore.readModelConfiguration();

        if (!configuration) throw configurationMissing();
        // Refuse the upload early when the stored credential can no longer be used.
        createWorkspaceCredentialVault().decrypt(workspaceId, configuration.credential_ciphertext);
        assertKnownDocumentRequestBodyLength(request, maximumBytes);
        await ensureStarterTemplate(workspaceControl, productStore, workspaceId);

        let sourceMimeType: string;
        let sourceName: string | null;
        let sourceByteSize: number;
        let sourceBytes: ArrayBuffer;
        let temporaryPath: string | null = null;
        let stagedObjectKey: string | undefined;
        let releaseStagedObject: (() => Promise<void>) | undefined;
        let templateId: string | null;
        let templateTags: string[] = [];
        let pages: number[] | null = null;
        const processingPolicy = effectiveDocumentProcessingPolicy(await productStore.getDocumentProcessingSettings());

        if (sourceFileStore.promoteTemporary) {
          const streamed = await parseLocalMultipartSubmission({
            maxSourceFileBytes: maximumBytes,
            request: new Request(request, { signal }),
            stateDirectory,
            staging: sourceFileStore.staging && { store: sourceFileStore.staging, workspaceId },
          });

          templateId = streamed.templateId;
          templateTags = streamed.templateTags ?? [];
          pages = streamed.pages ?? null;
          sourceMimeType = streamed.source.mimeType;
          sourceName = streamed.source.name.trim() || null;
          sourceByteSize = streamed.source.size;
          temporaryPath = streamed.source.temporaryPath;
          stagedObjectKey = streamed.source.stagedObjectKey;
          releaseStagedObject = streamed.source.releaseStagedObject;
        } else {
          const validated = await validateExtractRequest(request, maximumBytes);
          templateId = validated.templateId;
          templateTags = validated.templateTags;
          pages = validated.pages;
          sourceMimeType = validated.source.type;
          sourceName = validated.source.name.trim() || null;
          sourceByteSize = validated.source.size;
          sourceBytes = await validated.source.arrayBuffer();
        }

        try {
          const template = templateId ? await productStore.getSubmissionTemplate(templateId) : null;

          if (templateId && !template) throw new HttpError(404, "template_not_found", "Template not found");

          if (temporaryPath && stagedObjectKey) {
            await restoreStagedSource({ temporaryPath, stagedObjectKey }, sourceFileStore.staging);
          }

          let sourceFilePageCount = await countLocalSourceFilePages(sourceMimeType, temporaryPath ?? sourceBytes!, signal);

          if (pages) validatePdfPageSelection(pages, sourceFilePageCount!);

          // Use the uploaded page count before applying any requested page selection.
          const isPacket =
            sourceMimeType === "application/pdf" &&
            processingPolicy.enable_smart_splitting &&
            (sourceFilePageCount ?? 0) > 1;

          const selectedPages = sourceFilePageCount
            ? (pages ?? Array.from({ length: sourceFilePageCount }, (_, index) => index + 1))
            : [];

          if (pages && !isPacket) {
            const pdf = temporaryPath
              ? await restoreStagedSource({ temporaryPath, stagedObjectKey }, sourceFileStore.staging)
              : sourceBytes!;

            const selected = await materializePdfPages(pdf, pages, signal);
            sourceBytes = Uint8Array.from(selected).buffer;
            sourceFilePageCount = pages.length;

            if (temporaryPath) {
              await rm(temporaryPath, { force: true });
              temporaryPath = null;
            }
          }

          signal.throwIfAborted();

          const templateFieldCount = template
            ? ((await productStore.getTemplate(template.template_id))?.fields.length ?? 0)
            : 0;

          const jobId = submissionId ?? newId(isPacket ? "pkt" : "job");
          const submittedAt = nowIso();

          const persistOriginal = (file: Blob | null | undefined) => publishRetainedOriginal({
            product, destination, workspaceId, jobId, file, sourceMimeType, signal, ownerKind: isPacket ? "packet" : "job",
          });

          let retainedObjectKey: string | null = null;
          let sourceFileKey: string;
          let pendingPublication = false;

          if (temporaryPath && stagedObjectKey) {
            await restoreStagedSource({ temporaryPath, stagedObjectKey }, sourceFileStore.staging);
          }

          signal.throwIfAborted();

          if (sourceRetained && destination?.id === INSTALLATION_DESTINATION_ID && sourceFileStore.referenceRetainedOriginal) {
            const file = temporaryPath ? Bun.file(temporaryPath) : new Blob([sourceBytes!]);
            sourceFileKey = await sourceFileStore.referenceRetainedOriginal({ workspaceId, jobId, temporaryPath, size: sourceByteSize });
            retainedObjectKey = await persistOriginal(file).catch(async (error) => {
              await deleteLocalSourceFileQuietly(sourceFileStore, sourceFileKey);
              throw error;
            });
          } else {
            const extension = sourceFileExtension(sourceMimeType);
            const destinationKey = extension && sourceFileStore.newJobKey?.({ workspaceId, jobId, extension });

            if (destinationKey) {
              await accept(() => productStore.prepareWorkingSourcePublication({
                jobId, sourceFileKey: destinationKey, startedAt: nowIso(),
              }));
              pendingPublication = true;
            }

            const source: Omit<Parameters<LocalSourceFileStore["write"]>[0], "bytes"> = { workspaceId, jobId, mimeType: sourceMimeType };

            if (destinationKey) source.destinationKey = destinationKey;

            sourceFileKey = temporaryPath
              ? await sourceFileStore.promoteTemporary!({ ...source, temporaryPath })
              : await sourceFileStore.write({ ...source, bytes: sourceBytes! });

            temporaryPath = null;

            if (sourceRetained && storage.provider === "s3") {
              try {
                retainedObjectKey = await persistOriginal(await sourceFileStore.open?.(sourceFileKey));
              } catch (error) {
                await deleteLocalSourceFileQuietly(sourceFileStore, sourceFileKey);
                throw error;
              }
            }
          }

          sourceBytes = new ArrayBuffer(0);

          const acceptSubmission = <T>(operation: () => Promise<T>) => accept(async () => {
            const result = await operation();

            if (pendingPublication && !await productStore.commitWorkingSourcePublication({ jobId, sourceFileKey, committedAt: nowIso() })) {
              throw new HttpError(503, "source_storage_unavailable", "The working Source publication expired. Please try again.");
            }

            return result;
          });

          if (isPacket) {
            let packet;

            try {
              packet = await acceptSubmission(() => productStore.createDocumentPacket({
                packetId: jobId,
                templateId: template?.template_id ?? null,
                templateVersion: template?.template_version ?? null,
                templateTags,
                selectedPages,
                processingPolicy,
                sourceFileKey,
                sourceMimeType,
                sourceName,
                sourceFilePageCount: sourceFilePageCount!,
                sourceRetained,
                retainedObjectKey,
                submittedAt,
              }));
            } catch (error) {
              if ((await productStore.getProcessingSource(jobId))?.source_file_key !== sourceFileKey) {
                if (retainedObjectKey) await product.sourceObjects!.manifest.markDeleting({ objectKey: retainedObjectKey, workspaceId });
                await deleteLocalSourceFileQuietly(sourceFileStore, sourceFileKey);
              }

              throw error;
            }

            if (retainedObjectKey) {
              try {
                await product.sourceObjects!.manifest.link({ objectKey: retainedObjectKey, workspaceId });
              } catch {
                /* Durable reconciliation links accepted originals. */
              }
            }

            try {
              await scheduleQueuedJob({
                kind: "packet",
                job_id: jobId,
                workspace_id: workspaceId,
                template_id: packet.template_id,
                template_version: packet.template_version,
                enqueued_at: submittedAt,
              });
            } catch {
              /* The durable packet will be picked up by recovery. */
            }

            return Response.json(publicDocumentPacket(packet), {
              status: 202,
              headers: { "cache-control": "no-store", location: `/v1/packets/${jobId}`, "retry-after": "2" },
            });
          }

          let queued;

          try {
            const submission: Parameters<typeof productStore.createQueuedExtractionJob>[0] = {
              jobId,
              templateId: template?.template_id ?? null,
              templateVersion: template?.template_version ?? null,
              sourceFileKey,
              sourceMimeType,
              sourceName,
              sourceFilePageCount,
              sourceRetained,
              retainedObjectKey,
              submittedAt,
            };

            if (templateTags.length || !template) submission.templateTags = templateTags;

            if (pages) submission.sourcePages = pages;
            queued = await acceptSubmission(() => productStore.createQueuedExtractionJob(submission));
          } catch (error) {
            // Another submission with this ID may have committed a different attempt.
            if ((await productStore.getProcessingSource(jobId))?.source_file_key !== sourceFileKey) {
              if (retainedObjectKey) await product.sourceObjects!.manifest.markDeleting({ objectKey: retainedObjectKey, workspaceId });
              await deleteLocalSourceFileQuietly(sourceFileStore, sourceFileKey);
            }

            throw error;
          }

          // The job transaction is the durable acceptance point. Linking only records it for recovery,
          // which links stale entries itself, so later bookkeeping failures must not undo acceptance.
          if (retainedObjectKey) {
            try {
              await product.sourceObjects!.manifest.link({ objectKey: retainedObjectKey, workspaceId });
            } catch (error) {
              console.warn("Retained object manifest link failed; recovery will link it", error);
            }
          }

          try {
            const queuedJob = liveUpdateHub?.observes(workspaceId) ? await productStore.getExtractionJob(jobId) : null;

            if (queuedJob) liveUpdateHub?.broadcastJob(workspaceId, queuedJob);
          } catch (error) {
            console.warn("Queued Document live update failed", error);
          }

          if (template)
            productAnalytics?.record({
              type: "document_submitted",
              workspaceId,
              templateId: template.template_id,
              templateVersion: template.template_version,
              extractionJobId: jobId,
              status: "queued",
              attempt: 1,
              sourceMimeType,
              sourceByteSize,
            });

          try {
            await scheduleQueuedJob({
              job_id: jobId,
              workspace_id: workspaceId,
              template_id: template?.template_id ?? null,
              template_version: template?.template_version ?? null,
              enqueued_at: submittedAt,
            });
          } catch (error) {
            // A failed job keeps its Source file for retention; an unrecorded one must not leak it.
            let failed = false;

            try {
              failed = await productStore.failQueuedExtractionJob({
                jobId,
                failedAt: nowIso(),
                errorCode: "local_runner_schedule_failed",
                errorMessage: error instanceof Error ? error.message : "Unknown error",
              });

              if (failed) {
                const failedJob = liveUpdateHub?.observes(workspaceId) ? await productStore.getExtractionJob(jobId) : null;

                if (failedJob) liveUpdateHub?.broadcastJob(workspaceId, failedJob);

                if (template)
                  productAnalytics?.record({
                    type: "extraction_failed",
                    workspaceId,
                    templateId: template.template_id,
                    templateVersion: template.template_version,
                    extractionJobId: jobId,
                    status: "failed",
                    attempt: 1,
                    sourceMimeType,
                    errorCode: "local_runner_schedule_failed",
                    fieldCount: templateFieldCount,
                  });
              }
            } finally {
              if (!failed) await deleteLocalSourceFileQuietly(sourceFileStore, sourceFileKey);
            }

            throw error;
          }

          return Response.json(queued, {
            status: 202,
            headers: {
              "cache-control": "no-store",
              location: `/v1/jobs/${encodeURIComponent(queued.job_id)}`,
              "retry-after": "2",
            },
          });
        } finally {
          if (temporaryPath) await rm(temporaryPath, { force: true });
          await releaseStagedObject?.().catch(() => {});
        }
      } catch (error) {
        if (error instanceof SourceStorageUnavailableError || error instanceof SourceObjectUnavailableError) {
          return errorResponse(
            503,
            "source_storage_unavailable",
            "The document couldn't be saved. Please try again.",
            { "cache-control": "no-store", "retry-after": "5" },
          );
        }

        if (signal.aborted) return errorResponse(499, "document_submission_cancelled", "Document submission cancelled");

        if (
          error instanceof PdfPageSelectionError ||
          error instanceof InvalidPdfSourceFileError ||
          error instanceof PdfSourceFileLimitError
        )
          return errorResponse(400, error.code, error.message);

        if (error instanceof PdfSourceFileCapacityError) return errorResponse(503, error.code, error.message);

        if (error instanceof HttpError) return httpErrorResponse(error);

        return errorResponse(500, "document_submission_failed", "Document submission could not be queued");
      } finally {
        destination?.release();
      }
    },
  );
}

export async function handleDocumentDeletion({
  product,
  jobId,
  request,
}: {
  product: ProductServices;
  jobId: string;
  request: Request;
}): Promise<Response> {
  const { operations, sourceFileStore } = product;

  return await withAuthorizedProductStore(product, request, async ({ store: productStore, workspace, assertAuthorized }) => {
    const workspaceId = workspace.id;

    if (product.documentDeletion) {
      const deletion = { workspace_id: workspaceId, id: jobId, packet: false };

      const requested = await commitDelegatedProductMutation(product.delegation, productStore, async () => {
        await assertAuthorized();

        const requested = await productStore.requestDocumentDeletion(deletion);

        if (!requested && product.delegation?.receipt) throw new HttpError(404, "not_found", "Document not found.");

        return requested;
      }).catch((error) => {
        if (error instanceof HttpError && error.status === 404) return false;

        throw error;
      });

      if (!requested) return errorResponse(404, "not_found", "Job not found");
      const completed = await product.documentDeletion.waitForDocument(deletion, productStore, [jobId]);

      return Response.json({ deleted: true, job_id: jobId }, { status: completed ? 200 : 202 });
    }

    let documentDeletionStarted = false;

    try {
      await operations.beginDocumentDeletion({ workspaceId, jobId });
      documentDeletionStarted = true;
      await assertAuthorized();

      const deleted = await commitDelegatedProductMutation(product.delegation, productStore, async () => {
        const removed = await productStore.deleteExtractionJob({ jobId });

        if (!removed && product.delegation?.receipt) throw new HttpError(404, "not_found", "Document not found.");

        return removed;
      });

      // A remote original is handed to durable object cleanup before the deletion intent clears;
      // without object cleanup configured, the intent stays for the sweep to retry.
      const releasedRemote = !deleted?.retained_object_key || Boolean(product.sourceObjects);

      if (deleted?.retained_object_key) await product.sourceObjects?.manifest.markJobDeleting({ workspaceId, jobId });

      if (
        deleted &&
        releasedRemote &&
        (await deleteLocalSourceFileQuietly(sourceFileStore, deleted.source_file_key))
      ) {
        await productStore.markSourceFileCleaned({
          jobId,
          sourceFileKey: deleted.source_file_key,
          cleanedAt: nowIso(),
          retainedObjectKey: deleted.retained_object_key,
        });
      }

      operations.completeDocumentDeletion({ workspaceId, jobId });
      documentDeletionStarted = false;

      return deleted
        ? Response.json({ deleted: true, job_id: deleted.job_id })
        : errorResponse(404, "not_found", "Job not found");
    } catch (error) {
      if (documentDeletionStarted) operations.failDocumentDeletion({ workspaceId, jobId });

      if (error instanceof LocalWorkspaceOperationError) return errorResponse(409, error.code, error.message);

      if (error instanceof HttpError) return httpErrorResponse(error);
      throw error;
    }
  });
}

export async function handleLocalJobRead({
  product,
  jobId,
  jobCursorSecret,
  jobPageSize,
  request,
}: {
  product: ProductServices;
  jobId: string;
  jobCursorSecret: Uint8Array;
  jobPageSize: number;
  request: Request;
}): Promise<Response> {
  return await withAuthorizedProductStore(product, request, async ({ store: productStore, workspace }) => {
    const workspaceId = workspace.id;

    try {
      if (jobId === "counts") {
        return Response.json(await productStore.getExtractionJobCounts(), { headers: { "cache-control": "no-store" } });
      }

      if (!jobId) {
        const { searchParams } = new URL(request.url);
        const search = (searchParams.get("search") || "").trim().toLowerCase();

        const filters = normalizeJobFilters({
          dateFrom: searchParams.get("date_from"),
          dateTo: searchParams.get("date_to"),
          model: searchParams.get("model"),
        });

        const groupPackets = searchParams.get("group_packets") === "true";

        const cursor = decodeJobCursor({
          cursor: searchParams.get("cursor"),
          filters,
          search,
          groupPackets,
          secret: jobCursorSecret,
        });

        if (groupPackets) {
          const candidates = await productStore.listDocumentEntries({ search, ...filters, cursor, limit: jobPageSize + 1 });
          const entries = candidates.slice(0, jobPageSize);
          const last = entries.at(-1);
          const hasMore = candidates.length > jobPageSize;

          // Hydrate the whole page with a fixed number of queries rather than per entry.
          const summaries = await productStore.getExtractionJobSummaries(
            entries.flatMap((entry) => (entry.kind === "document" ? [entry.id] : [])),
          );

          const packets = await productStore.getDocumentPackets(
            entries.flatMap((entry) => (entry.kind === "packet" ? [entry.id] : [])),
          );

          return Response.json(
            {
              jobs: entries.flatMap((entry) => {
                const summary = entry.kind === "document" ? summaries.get(entry.id) : undefined;

                return summary ? [{ ...summary, results: [] }] : [];
              }),
              packets: entries.flatMap((entry) => {
                const packet = entry.kind === "packet" ? packets.get(entry.id) : undefined;

                return packet ? [publicDocumentPacket(packet)] : [];
              }),
              ...await productStore.getExtractionJobCounts(),
              next_cursor:
                hasMore && last
                  ? encodeJobCursor({
                      createdAt: last.created_at,
                      jobId: last.entry_id,
                      filters,
                      search,
                      groupPackets,
                      secret: jobCursorSecret,
                    })
                  : null,
              has_more: hasMore,
            },
            { headers: { "cache-control": "private, no-store" } },
          );
        }

        const candidates = await productStore.listExtractionJobs({ search, ...filters, cursor, limit: jobPageSize + 1 });
        const hasMore = candidates.length > jobPageSize;
        const jobs = hasMore ? candidates.slice(0, jobPageSize) : candidates;
        const finalJob = jobs.at(-1);

        return Response.json({
          jobs: jobs.map((job) => ({ ...job, results: [] })),
          ...await productStore.getExtractionJobCounts(),
          next_cursor:
            hasMore && finalJob
              ? encodeJobCursor({
                  createdAt: finalJob.created_at,
                  filters,
                  jobId: finalJob.job_id,
                  search,
                  secret: jobCursorSecret,
                })
              : null,
          has_more: hasMore,
        });
      }

      const jobSummary = await productStore.getExtractionJobSummary(jobId);

      if (!jobSummary) return errorResponse(404, "not_found", "Job not found", { "cache-control": "no-store" });
      const entityTag = extractionJobEntityTag(workspaceId, jobSummary);
      const headers = new Headers({ "cache-control": "private, no-cache", etag: entityTag });

      if (jobSummary.status === "queued" || jobSummary.status === "processing") headers.set("retry-after", "5");

      if (ifNoneMatchIncludes(request.headers.get("if-none-match"), entityTag)) {
        return new Response(null, { status: 304, headers });
      }

      return Response.json(
        {
          ...jobSummary,
          results: jobSummary.status === "completed" ? await productStore.getExtractionJobResults(jobId) : [],
        },
        { headers },
      );
    } catch (error) {
      if (error instanceof LocalWorkspaceOperationError) return errorResponse(409, error.code, error.message);

      if (error instanceof HttpError) return httpErrorResponse(error);
      throw error;
    }
  });
}

export async function handleLocalJobExport(product: ProductServices, request: Request): Promise<Response> {
  const authorization = await authorizeLocalProductRequest(product, request);

  if ("response" in authorization) return authorization.response;
  const { workspace } = authorization;

  if (activeJobExports >= 2) {
    return errorResponse(503, "export_capacity_unavailable", "Two exports are already running; try again shortly", {
      "retry-after": "2",
    });
  }

  activeJobExports += 1;

  return product.access
    .run({ workspaceId: workspace.id, mode: "create" }, async ({ store: productStore, signal }) => {
      try {
        const payload = parseJsonBody(await request.text());
        const jobIds = validateJobExportPayload(payload);
        const format = readJobExportFormat(payload);
        let jobs;

        try {
          jobs = await productStore.getExtractionJobExports(jobIds);
        } catch (error) {
          if (error instanceof RangeError) throw new HttpError(413, "export_too_large", error.message);
          throw error;
        }

        if (!jobs.length)
          throw new HttpError(409, "no_exportable_jobs", "None of the selected jobs are completed or failed");

        const counts = {
          "x-exported-job-count": String(jobs.length),
          "x-skipped-job-count": String(jobIds.length - jobs.length),
        };

        if (format !== "xlsx") {
          const exported = buildTextJobExport({ format, jobs, workspaceName: workspace.name });

          return new Response(exported.body, {
            headers: {
              "cache-control": "no-store",
              "content-disposition": `attachment; filename="${exported.filename}"`,
              "content-type": exported.contentType,
              ...counts,
            },
          });
        }

        const exportWorkbook = await buildJobExportInWorker(
          { jobs, workspaceName: workspace.name },
          AbortSignal.any([signal, request.signal]),
        );

        return new Response(exportWorkbook.bytes, {
          status: 200,
          headers: {
            "cache-control": "no-store",
            "content-disposition": `attachment; filename="${exportWorkbook.filename}"`,
            "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ...counts,
          },
        });
      } catch (error) {
        if (error instanceof HttpError) return httpErrorResponse(error);

        return errorResponse(500, "job_export_failed", "Selected jobs could not be exported");
      }
    })
    .catch(workspaceProductDataAccessErrorResponse)
    .finally(() => {
      activeJobExports -= 1;
    });
}

export async function sourceRetentionSettings(sourceStorage: WorkspaceSourceStorageResolver, workspace: AuthorizedWorkspace) {
  const storage = await sourceStorage(workspace.id);

  return {
    workspace_id: workspace.id,
    storage_configured: storage.provider !== "none",
    storage_location: storage.location,
    installation_retains_originals: storage.originalRetentionEnabled,
    source_retention_disabled: workspace.source_retention_disabled,
    retains_new_originals: newOriginalRetentionBlocker(storage, workspace.source_retention_disabled) === null,
  };
}

class SourceStorageUnavailableError extends Error {}

async function publishRetainedOriginal({
  product,
  destination,
  workspaceId,
  jobId,
  file,
  sourceMimeType,
  signal,
  ownerKind,
}: {
  product: ProductServices;
  destination: HeldRetainedObjectDestination | null;
  workspaceId: string;
  jobId: string;
  ownerKind: "job" | "packet";
  file: Blob | null | undefined;
  sourceMimeType: string;
  signal: AbortSignal;
}): Promise<string> {
  const objects = product.sourceObjects;

  if (!objects || !destination || !file) {
    throw new SourceStorageUnavailableError("Object storage is not available for retained originals");
  }

  const objectKey = destination.keyFor({ workspaceId, jobId, mimeType: sourceMimeType, ownerKind });

  return publishLocalRetainedSourceObject({
    destination,
    manifest: objects.manifest,
    objectKey,
    workspaceId,
    ownerKind,
    ownerId: jobId,
    file,
    mimeType: sourceMimeType,
    signal,
    onUploadFailure: ({ error }) => {
      if (signal.aborted) throw error;
      console.warn("Retained original could not be saved to object storage", error);
      throw new SourceStorageUnavailableError("The original could not be saved");
    },
  });
}

async function ensureStarterTemplate(
  workspaceControl: LocalWorkspaceControl,
  store: LocalWorkspaceProductStoreHandle,
  workspaceId: string,
): Promise<void> {
  if (!await workspaceControl.hasPendingStarterTemplateBootstrap({ workspaceId })) return;
  await store.ensureStarterInvoiceTemplate({ createdAt: nowIso() });
  await workspaceControl.completeStarterTemplateBootstrap({ workspaceId });
}

function extractionJobEntityTag(workspaceId: string, job: LocalWorkspaceExtractionJobSummary): string {
  const visibleRepresentation = JSON.stringify([
    "job-v1",
    job.costs,
    workspaceId,
    job.job_id,
    job.status,
    job.source_name,
    job.source_mime_type,
    job.source_file_page_count,
    job.source_retained,
    job.template_id,
    job.template_version,
    job.model_name,
    job.error_code,
    job.error_message,
    job.created_at,
    job.updated_at,
    job.completed_at,
    job.current_attempt,
    job.completed_attempt,
    job.last_failed_attempt,
    job.template_tags,
    job.routing_status,
    job.selection_reason,
    job.routing_rounds,
    job.selection_mode,
    job.parent_packet_id,
    job.source_pages,
  ]);

  const digest = createHash("sha256").update(visibleRepresentation).digest("hex");

  return `W/"job-v1-${digest}"`;
}

function ifNoneMatchIncludes(value: string | null, currentEntityTag: string): boolean {
  if (!value) return false;
  const candidates = value.match(/(?:W\/)?"[^"\r\n]*"|\*/g) ?? [];
  const normalizedCurrent = currentEntityTag.replace(/^W\//, "");

  return candidates.some((candidate) => candidate === "*" || candidate.replace(/^W\//, "") === normalizedCurrent);
}

function validateJobExportPayload(input: JsonValue | undefined): string[] {
  if (!isJsonObject(input)) {
    throw new HttpError(400, "invalid_job_export", "Job export must be an object");
  }

  const jobIds = input.job_ids;

  if (!Array.isArray(jobIds) || jobIds.length === 0) {
    throw new HttpError(400, "invalid_job_export", "Select at least one job to export");
  }

  if (jobIds.length > 500) throw new HttpError(413, "export_too_large", "Select at most 500 Documents per export");
  const normalized = jobIds.map((jobId) => (isString(jobId) ? jobId.trim() : ""));

  if (normalized.some((jobId) => !jobId)) {
    throw new HttpError(400, "invalid_job_export", "Every exported job ID must be a non-empty string");
  }

  return [...new Set(normalized)];
}

type JobFilters = { dateFrom: string; dateTo: string; model: string };

function normalizeJobFilters({
  dateFrom,
  dateTo,
  model,
}: {
  dateFrom: string | null;
  dateTo: string | null;
  model: string | null;
}): JobFilters {
  const normalizedDateFrom = normalizeJobFilterDate(dateFrom, "date_from");
  const normalizedDateTo = normalizeJobFilterDate(dateTo, "date_to");
  const normalizedModel = (model || "").trim();

  if (normalizedModel.length > 255) {
    throw new HttpError(400, "invalid_job_filters", "model must be 255 characters or fewer");
  }

  if (normalizedDateFrom && normalizedDateTo && normalizedDateFrom > normalizedDateTo) {
    throw new HttpError(400, "invalid_job_filters", "date_from must be on or before date_to");
  }

  return { dateFrom: normalizedDateFrom, dateTo: normalizedDateTo, model: normalizedModel };
}

function normalizeJobFilterDate(value: string | null, parameterName: string): string {
  const normalized = (value || "").trim();

  if (!normalized) return "";

  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    throw new HttpError(400, "invalid_job_filters", `${parameterName} must use YYYY-MM-DD`);
  }

  const date = new Date(`${normalized}T00:00:00.000Z`);

  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== normalized) {
    throw new HttpError(400, "invalid_job_filters", `${parameterName} must be a valid date`);
  }

  return normalized;
}

function encodeJobCursor({
  createdAt,
  filters,
  jobId,
  search,
  groupPackets = false,
  secret,
}: {
  createdAt: string;
  filters: JobFilters;
  jobId: string;
  search: string;
  groupPackets?: boolean;
  secret: Uint8Array;
}): string {
  const payload = Buffer.from(
    JSON.stringify({
      created_at: createdAt,
      date_from: filters.dateFrom,
      date_to: filters.dateTo,
      job_id: jobId,
      model: filters.model,
      search,
      group_packets: groupPackets,
    }),
    "utf8",
  ).toString("base64url");

  const signature = createHmac("sha256", secret).update(payload).digest("base64url");

  return `${payload}.${signature}`;
}

/** Cursors are signed and bound to the filters they were issued for. */
function decodeJobCursor({
  cursor,
  filters,
  search,
  groupPackets = false,
  secret,
}: {
  cursor: string | null;
  filters: JobFilters;
  search: string;
  groupPackets?: boolean;
  secret: Uint8Array;
}): { createdAt: string; jobId: string } | null {
  if (!cursor) return null;
  const invalid = () => new HttpError(400, "invalid_cursor", "Job cursor is invalid or does not match these filters");
  const [payload, signature, ...extra] = cursor.split(".");

  if (!payload || !signature || extra.length) throw invalid();
  const signatureBytes = Buffer.from(signature, "base64url");
  const expectedBytes = createHmac("sha256", secret).update(payload).digest();

  if (signatureBytes.length !== expectedBytes.length || !timingSafeEqual(signatureBytes, expectedBytes))
    throw invalid();
  let parsed: JsonValue;

  try {
    parsed = parseJson(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }

  if (
    !isJsonObject(parsed) ||
    !isString(parsed.created_at) ||
    !isString(parsed.job_id) ||
    parsed.date_from !== filters.dateFrom ||
    parsed.date_to !== filters.dateTo ||
    parsed.model !== filters.model ||
    parsed.search !== search ||
    (parsed.group_packets ?? false) !== groupPackets
  ) {
    throw invalid();
  }

  return { createdAt: parsed.created_at, jobId: parsed.job_id };
}

async function deleteLocalSourceFileQuietly(
  sourceFileStore: LocalSourceFileStore,
  sourceFileKey: string,
): Promise<boolean> {
  try {
    await sourceFileStore.delete(sourceFileKey);

    return true;
  } catch {
    // Document deletion retains durable cleanup intent until a later sweep.
    return false;
  }
}

const templateNotFound = () => new HttpError(404, "not_found", "Template not found");
