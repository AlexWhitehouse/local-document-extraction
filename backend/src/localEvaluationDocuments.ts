import { runUnclaimedScheduledItem, type RunScheduledItem } from "./scheduledTaskItem";
import { readableFromWeb } from "./localWebStream";
import {
  isJsonObject,
  isJsonArray,
  parseJson,
  type JsonObject,
  type JsonValue,
  isString,
  isNumber,
} from "../../shared/json";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { parseExpectedAnswerSet, referenceFields, type ExpectedAnswerSet } from "./lib/evaluationReference";
import { HttpError } from "./lib/http";
import { newId, nowIso } from "./lib/ids";
import { boundLocalApiBody } from "./localApiBodyLimit";
import { attachmentDisposition, countLocalSourceFilePages, releaseWhenDone } from "./localSourceFileHttp";
import type { LocalAuth } from "./localAuth";
import type { LocalSourceStorageConfiguration } from "./localConfiguration";
import type { EvaluationDocumentSourceAccess } from "./localEvaluations";
import { createEvaluationStaging, evaluationStagingDirectory } from "./localEvaluationStaging";
import type { LocalLiveUpdateHub } from "./localLiveUpdateHub";
import { LOCAL_EVALUATION_DOCUMENT_METADATA_BYTES, parseLocalMultipartSubmission, restoreStagedSource } from "./localMultipartSubmission";
import { localRequestOriginFailure } from "./localRequestOrigin";
import type { LocalSourceFileStore } from "./sourceFileStore";
import type { LocalWorkspace, LocalWorkspaceControl } from "./localWorkspaceControl";
import {
  createLocalWorkspaceProductDataAccess,
  LocalWorkspaceProductDataAccessError,
} from "./localWorkspaceProductDataAccess";
import type { LocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import type {
  EvaluationDocumentStore,
  EvaluationDocumentStoreFor,
  LocalEvaluationDocumentDeletionIntent,
  LocalEvaluationDocumentSaveReceipt,
  LocalEvaluationDocumentSummary,
} from "./localEvaluationDocumentStore";
import { publishLocalRetainedSourceObject } from "./localRetainedSourceObjectPublication";
import type { HeldRetainedObjectDestination, LocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import { openRetainedSource } from "./localRetainedSourceRead";
import {
  newOriginalRetentionBlocker,
  workspaceSourceStorageResolver,
  type LocalSourceStorageDestinations,
  type WorkspaceSourceStorage,
} from "./localSourceStorageDestinations";

export type LocalEvaluationDocumentsSnapshot = {
  deletionsCompleted: number;
  failures: number;
  orphansReclaimed: number;
  lastCompletedAt: string | null;
};

/** Longer than any save can take, so an in-flight save's original is never treated as abandoned. */
const ORPHAN_GRACE_MS = 15 * 60_000;

const SWEEP_BATCH_SIZE = 500;

const ORPHAN_BATCH_SIZE = 1_000;

const DEFAULT_PAGE_SIZE = 50;

const NO_STORE = { "cache-control": "private, no-store" };

const OWNER_KIND = "evaluation_document";

class SourceUnavailableError extends Error {}

/**
 * The Workspace-shared Evaluation document library: session-only routes, a complete-save protocol
 * with idempotent receipts, conditional updates, logical deletion with background source cleanup,
 * and saved-original access for the temporary Evaluation runner.
 */
export function createLocalEvaluationDocuments({
  auth,
  workspaceControl,
  storeFor,
  listCleanupWorkspaces,
  operations,
  sourceFileStore,
  sourceStorage,
  sourceStorageDestinations,
  sourceObjects,
  stateDirectory,
  liveUpdateHub,
  maxSourceFileBytes,
  now = Date.now,
}: {
  auth: LocalAuth;
  workspaceControl: Pick<LocalWorkspaceControl, "getAcceptedWorkspaceContext" | "workspaceExists">;
  storeFor: EvaluationDocumentStoreFor;
  listCleanupWorkspaces(): Promise<string[]>;
  operations: LocalWorkspaceProductOperations;
  sourceFileStore: LocalSourceFileStore;
  /** The installation's storage; Workspaces with their own bucket override it for new saves. */
  sourceStorage: LocalSourceStorageConfiguration;
  sourceStorageDestinations?: Pick<LocalSourceStorageDestinations, "current">;
  sourceObjects?: LocalRetainedSourceObjects;
  stateDirectory: string;
  liveUpdateHub?: Pick<LocalLiveUpdateHub, "broadcastEvaluationDocument">;
  maxSourceFileBytes: number;
  now?: () => number;
}) {
  const access = createLocalWorkspaceProductDataAccess({
    registry: { acquire: ({ workspaceId }) => ({ store: storeFor(workspaceId), release() {} }) },
    operations,
  });

  const staging = createEvaluationStaging(stateDirectory, "evaluation-document");
  const evaluationDirectory = evaluationStagingDirectory(stateDirectory, "evaluation");
  const storageFor = workspaceSourceStorageResolver(sourceStorage, sourceStorageDestinations);
  let activeSweep: Promise<void> | null = null;
  let orphanCursor: string | null = null;

  const snapshot: LocalEvaluationDocumentsSnapshot = {
    deletionsCompleted: 0,
    failures: 0,
    orphansReclaimed: 0,
    lastCompletedAt: null,
  };

  const ready = staging.initialize();

  const broadcast = (workspaceId: string, documentId: string, revision: number | null) => {
    try {
      liveUpdateHub?.broadcastEvaluationDocument(workspaceId, {
        documentId,
        revision,
        deleted: revision === null,
        occurredAt: nowIso(),
      });
    } catch (error) {
      console.warn("Evaluation document live update failed", error);
    }
  };

  /** Hands a deleted entry's original to cleanup; the intent stays for the sweep until both succeed. */
  const releaseDeletedSource = async (
    workspaceId: string,
    store: Pick<EvaluationDocumentStore, "completeEvaluationDocumentDeletionIntent">,
    intent: LocalEvaluationDocumentDeletionIntent,
  ) => {
    if (intent.retained_object_key) {
      if (!sourceObjects) throw new Error("A remote library original cannot be released without object cleanup");
      await sourceObjects.manifest.markOwnerDeleting({ workspaceId, ownerKind: OWNER_KIND, ownerId: intent.document_id });
    }

    if (intent.source_file_key) await sourceFileStore.delete(intent.source_file_key, workspaceId);
    await store.completeEvaluationDocumentDeletionIntent(intent.document_id);
    snapshot.deletionsCompleted += 1;
  };

  const sources: EvaluationDocumentSourceAccess = {
    exists: async ({ workspaceId, documentId }) => Boolean(await storeFor(workspaceId).getEvaluationDocumentSource(documentId)),
    copyToTemporary: async ({ workspaceId, documentId, destinationPath, maxBytes, signal }) => {
      const path = relative(evaluationDirectory, resolve(destinationPath));

      if (!path || path.startsWith(".."))
        throw new Error("Evaluation working copies must stay in temporary Evaluation storage");
      const source = await storeFor(workspaceId).getEvaluationDocumentSource(documentId);

      if (!source) return { ok: false, reason: "not_found" };

      if (source.source_byte_size > maxBytes) return { ok: false, reason: "too_large" };
      const read = await openRetainedSource(source, { sourceObjects, sourceFileStore }, { workspaceId });

      if (!read.ok) return { ok: false, reason: read.reason };

      try {
        await mkdir(evaluationDirectory, { recursive: true, mode: 0o700 });
        const size = await writeBounded(read.stream(), destinationPath, maxBytes, signal);

        return { ok: true, mimeType: source.source_mime_type, size, name: source.source_name };
      } catch (error) {
        await rm(destinationPath, { force: true }).catch((cleanupError) =>
          console.warn("Could not remove partial Evaluation document copy", { workspaceId, documentId, error: cleanupError }));

        if (signal.aborted) throw error;
        console.warn("Evaluation document original could not be copied for processing", error);

        return { ok: false, reason: "unavailable" };
      } finally {
        read.release();
      }
    },
  };

  const save = async (
    request: Request,
    workspace: LocalWorkspace,
    current: () => Promise<LocalWorkspace | null>,
    author: { userId: string; name: string },
  ) => {
    // Captured once, when the server begins accepting the save; later setting changes apply to later saves.
    const storage = await storageFor(workspace.id);
    const status = saveStatus(storage, workspace);
    // The bucket is fixed with the decision: this save finishes there even if the settings change meanwhile.
    const destination = storage.provider === "s3" ? (await sourceObjects?.destinationFor(workspace.id) ?? null) : null;
    const workspaceId = workspace.id;

    return access.run({ workspaceId, mode: "create" }, async ({ store, signal: workspaceSignal }) => {
      const signal = AbortSignal.any([request.signal, workspaceSignal]);
      let temporaryPath: string | null = null;
      let releaseStagedObject: (() => Promise<void>) | undefined;

      try {
        const upload = await staging.stageUpload(() =>
          parseLocalMultipartSubmission({
            request: new Request(request, { signal }),
            stateDirectory,
            purpose: "evaluation-document",
            staging: sourceFileStore.staging && { store: sourceFileStore.staging, workspaceId },
            maxSourceFileBytes: workspace.max_source_file_bytes ?? maxSourceFileBytes,
          }),
        );

        temporaryPath = upload.source.temporaryPath;
        releaseStagedObject = upload.source.releaseStagedObject;

        const metadata = parseSaveMetadata(upload.metadata!);
        const file = await restoreStagedSource(upload.source, workspaceId, sourceFileStore.staging);
        const bytes = await file.arrayBuffer();
        const sourceName = upload.source.name.trim() || null;
        const mimeType = upload.source.mimeType;

        const digest = createHash("sha256")
          .update(
            JSON.stringify([
              "evaluation-document-v1",
              metadata.name,
              metadata.referenceJson,
              sourceName,
              mimeType,
              bytes.byteLength,
              createHash("sha256").update(new Uint8Array(bytes)).digest("hex"),
            ]),
          )
          .digest("hex");

        // A retry after a lost response recovers the original operation even if saving is now unavailable.
        const receipt = await store.getEvaluationDocumentSaveReceipt(metadata.operationId);

        if (receipt) return replay(store, receipt, digest);

        if (!status.save_available) {
          return failure(
            403,
            "save_unavailable",
            "New library saves need retained original storage for this Workspace.",
            { reason: status.reason },
          );
        }

        const pageCount = await countLocalSourceFilePages(mimeType, bytes, signal);
        signal.throwIfAborted();

        const documentId = newId("evd");
        let sourceFileKey: string | null = null;
        let objectKey: string | null = null;

        const release = async () => {
          if (objectKey) await sourceObjects?.manifest.markDeleting({ objectKey, workspaceId });

          // A leftover directory is reclaimed by the orphan sweep.
          if (sourceFileKey)
            await sourceFileStore.deleteEvaluationDocumentDirectory?.({ workspaceId, documentId }).catch((error) =>
              console.warn("Could not release uncommitted Evaluation document files", { workspaceId, documentId, error }));
        };

        if (storage.provider === "s3") {
          objectKey = await publishOriginal({
            objects: sourceObjects,
            destination,
            workspaceId,
            documentId,
            mimeType,
            file: new Blob([bytes]),
            signal,
          });
        } else {
          if (!sourceFileStore.promoteEvaluationDocument)
            throw new SourceUnavailableError("Local library storage is unavailable");

          try {
            sourceFileKey = await sourceFileStore.promoteEvaluationDocument({
              workspaceId,
              documentId,
              mimeType,
              temporaryPath,
            });
          } catch (error) {
            console.warn("Evaluation document original could not be saved", error);
            throw new SourceUnavailableError("The original could not be saved");
          }

          staging.release(temporaryPath);
          temporaryPath = null;
        }

        if (!await current() || signal.aborted) {
          await release();
          signal.throwIfAborted();

          return failure(403, "workspace_access_denied", "Workspace access is unavailable.");
        }

        const reference = parseExpectedAnswerSet(parseJson(metadata.referenceJson));
        let committed;

        try {
          committed = await store.insertEvaluationDocument({
            document: {
              id: documentId,
              name: metadata.name,
              source_name: sourceName,
              source_mime_type: mimeType,
              source_byte_size: bytes.byteLength,
              source_page_count: pageCount,
              source_file_key: sourceFileKey,
              retained_object_key: objectKey,
              reference_json: metadata.referenceJson,
              reference_fields_json: JSON.stringify(referenceFields(reference)),
              created_at: nowIso(),
            },
            author,
            operationId: metadata.operationId,
            digest,
          });
        } catch (error) {
          // Only an uncommitted entry may release its original; a committed one owns it.
          if (!await store.getEvaluationDocumentSource(documentId)) await release();
          throw error;
        }

        if (!committed.inserted) {
          await release();

          return replay(store, committed.receipt, digest);
        }

        // The entry transaction is the durable save. Linking only records it for recovery, which links stale entries itself.
        if (objectKey) {
          try {
            await sourceObjects!.manifest.link({ objectKey, workspaceId });
          } catch (error) {
            console.warn("Library object manifest link failed; recovery will link it", error);
          }
        }

        broadcast(workspaceId, documentId, committed.document.revision);

        return respond({ document: summary(committed.document), reference }, 201);
      } catch (error) {
        if (error instanceof SourceUnavailableError) {
          return failure(
            503,
            "source_unavailable",
            "The original document couldn't be saved. Nothing was added to the library.",
            undefined,
            { "retry-after": "5" },
          );
        }

        if (signal.aborted) return failure(499, "evaluation_document_save_cancelled", "Saving was cancelled.");

        if (error instanceof HttpError) return failure(error.status, error.code, error.message);
        throw error;
      } finally {
        if (temporaryPath) {
          await rm(temporaryPath, { force: true }).catch((error) =>
            console.warn("Could not remove Evaluation document upload scratch", { workspaceId, error }));
          staging.release(temporaryPath);
        }

        await releaseStagedObject?.().catch((error) =>
          console.warn("Could not release staged Evaluation document upload", { workspaceId, error }));
      }
      // Every exit releases the held bucket, including replays, rejections and failed uploads.
    }).finally(() => destination?.release());
  };

  const update = async (
    request: Request,
    workspaceId: string,
    documentId: string,
    author: { userId: string; name: string },
  ) => {
    let input: { expectedRevision: number; name?: string; reference?: ExpectedAnswerSet };

    try {
      const bounded = await boundLocalApiBody(request, LOCAL_EVALUATION_DOCUMENT_METADATA_BYTES);
      input = parseUpdate(await bounded.text());
    } catch (error) {
      if (error instanceof HttpError) return failure(error.status, error.code, error.message);

      return failure(400, "invalid_evaluation_document", "The update could not be read.");
    }

    return access.run({ workspaceId, mode: "existing" }, async ({ store }) => {
      if (!store) return notFound();

      const result = await store.updateEvaluationDocument({
        documentId,
        expectedRevision: input.expectedRevision,
        name: input.name,
        author,
        updatedAt: nowIso(),
        reference: input.reference && {
          json: JSON.stringify(input.reference),
          fieldsJson: JSON.stringify(referenceFields(input.reference)),
        },
      });

      if (result.status === "not_found") return notFound();
      const body = { document: summary(result.document), reference: JSON.parse(result.document.reference_json) };

      if (result.status === "conflict") {
        return respond(
          {
            error: { code: "revision_conflict", message: "Someone changed this saved document after you loaded it." },
            current: body,
          },
          409,
        );
      }

      broadcast(workspaceId, documentId, result.document.revision);

      return respond(body);
    });
  };

  const remove = (workspaceId: string, documentId: string) =>
    access.run({ workspaceId, mode: "existing" }, async ({ store }) => {
      if (!store) return notFound();
      const intent = await store.deleteEvaluationDocument({ documentId, deletedAt: nowIso() });

      if (!intent) return notFound();
      broadcast(workspaceId, documentId, null);

      // Logical deletion is complete; physical cleanup that fails here is retried by the sweep.
      try {
        await releaseDeletedSource(workspaceId, store, intent);
      } catch (error) {
        console.warn("Library original cleanup deferred", error);
      }

      return new Response(null, { status: 204, headers: NO_STORE });
    });

  const download = (request: Request, workspaceId: string, documentId: string) =>
    access.run({ workspaceId, mode: "existing" }, async ({ store }) => {
      const source = await store?.getEvaluationDocumentSource(documentId);

      if (!source) return notFound();
      const read = await openRetainedSource(source, { sourceObjects, sourceFileStore }, { workspaceId });

      if (!read.ok) {
        return read.reason === "missing"
          ? failure(404, "source_missing", "The original document is missing from storage.")
          : failure(503, "source_unavailable", "The original document is temporarily unavailable.", undefined, {
              "retry-after": "5",
            });
      }

      const headers = new Headers({
        ...NO_STORE,
        "content-type": source.source_mime_type,
        "content-disposition": attachmentDisposition(source.source_name, source.source_mime_type),
        "content-length": String(read.size),
        "x-content-type-options": "nosniff",
      });

      if (request.method === "HEAD") {
        read.release();

        return new Response(null, { headers });
      }

      return new Response(releaseWhenDone(read.stream(), read.release), { headers });
    });

  const list = (url: URL, workspaceId: string) => {
    const search = (url.searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 200);
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? DEFAULT_PAGE_SIZE : Number(rawLimit);

    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      return failure(400, "invalid_limit", "limit must be between 1 and 100");
    const cursor = decodeCursor(url.searchParams.get("cursor"), search);

    if (cursor === false)
      return failure(400, "invalid_cursor", "The library cursor is invalid or does not match this search.");

    return access.run({ workspaceId, mode: "existing" }, async ({ store }) => {
      const candidates = (await store?.listEvaluationDocuments({ cursor, search, limit: limit + 1 })) ?? [];
      const documents = candidates.slice(0, limit);
      const last = documents.at(-1);

      return respond({
        documents: documents.map(summary),
        next_cursor: candidates.length > limit && last ? encodeCursor(last.updated_at, last.id, search) : null,
      });
    });
  };

  const read = (workspaceId: string, documentId: string) =>
    access.run({ workspaceId, mode: "existing" }, async ({ store }) => {
      const document = await store?.getEvaluationDocument(documentId);

      return document
        ? respond({ document: summary(document), reference: JSON.parse(document.reference_json) })
        : notFound();
    });

  const retryDeletions = async (runItem: RunScheduledItem, signal?: AbortSignal) => {
    for (const workspaceId of await listCleanupWorkspaces()) {
      signal?.throwIfAborted();

      if (!await workspaceControl.workspaceExists({ workspaceId })) continue;

      try {
        const store = storeFor(workspaceId);

        for (const intent of await store.listEvaluationDocumentDeletionIntents({ limit: SWEEP_BATCH_SIZE })) {
          signal?.throwIfAborted();

          try {
            await runItem(`${workspaceId}/${intent.document_id}`, () => releaseDeletedSource(workspaceId, store, intent));
          } catch (error) {
            snapshot.failures += 1;
            console.warn("Library original cleanup failed; it will be retried", error);
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        snapshot.failures += 1;
        console.warn("Library cleanup could not read Workspace product data", error);
      }
    }
  };

  /** Reclaims local originals no committed entry references. Unreadable product data is uncertainty, not proof. */
  const reclaimOrphans = async (signal?: AbortSignal) => {
    const before = now() - ORPHAN_GRACE_MS;

    const directories =
      (await sourceFileStore.listEvaluationDocumentDirectories?.({ limit: ORPHAN_BATCH_SIZE, after: orphanCursor })) ??
      [];

    // Each sweep resumes where the last stopped, so large libraries are eventually covered.
    orphanCursor =
      directories.length < ORPHAN_BATCH_SIZE
        ? null
        : `${directories.at(-1)!.workspaceId}/${directories.at(-1)!.documentId}`;

    for (const directory of directories) {
      signal?.throwIfAborted();

      if (directory.modifiedAtMs > before) continue;

      // Workspace erasure removes a deleted Workspace's files.
      if (!await workspaceControl.workspaceExists({ workspaceId: directory.workspaceId })) continue;
      let committed: boolean;

      try {
        committed = Boolean(await storeFor(directory.workspaceId).getEvaluationDocumentSource(directory.documentId));
      } catch (error) {
        snapshot.failures += 1;
        console.warn("Library orphan recovery could not read Workspace product data", error);
        continue;
      }

      if (committed) continue;
      signal?.throwIfAborted();

      try {
        await sourceFileStore.deleteEvaluationDocumentDirectory!({
          workspaceId: directory.workspaceId,
          documentId: directory.documentId,
        });
        snapshot.orphansReclaimed += 1;
      } catch (error) {
        snapshot.failures += 1;
        console.warn("Library orphan cleanup failed; it will be retried", error);
      }
    }
  };

  // The code is repeated in a header because HEAD responses carry no body.
  const failure = (
    status: number,
    code: string,
    message: string,
    extra?: JsonObject,
    headers?: Record<string, string>,
  ) => respond({ error: { code, message, ...extra } }, status, { "x-error-code": code, ...headers });

  const notFound = () => failure(404, "document_not_found", "This saved Evaluation document was not found.");

  return {
    sources,
    snapshot: () => ({ ...snapshot }),
    /** Background recovery: abandoned uploads, unfinished deletion cleanup and uncommitted local originals. */
    sweep: (runItem = runUnclaimedScheduledItem, signal?: AbortSignal) => {
      activeSweep ??= (async () => {
        await ready;
        const stagingOptions: Parameters<typeof staging.sweep>[0] = { tolerateUnreadableDirectory: true };

        if (signal) stagingOptions.signal = signal;
        await staging.sweep(stagingOptions);
        signal?.throwIfAborted();
        await retryDeletions(runItem, signal);
        signal?.throwIfAborted();
        await reclaimOrphans(signal);
        snapshot.lastCompletedAt = new Date(now()).toISOString();
      })().finally(() => {
        activeSweep = null;
      });

      return activeSweep;
    },
    async handle(request: Request): Promise<Response> {
      await ready;
      const url = new URL(request.url);
      const match = url.pathname.match(/^\/v1\/evaluations\/documents(?:\/([A-Za-z0-9_-]{1,80})(\/source)?)?$/);

      if (!match) return failure(404, "not_found", "Evaluation library route not found.");
      const [, documentId = "", source] = match;
      const { method } = request;

      if (request.headers.has("authorization"))
        return failure(403, "session_required", "The Evaluation library requires a browser session.");

      if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
        const rejection = localRequestOriginFailure(request, auth);

        if (rejection) return failure(403, "untrusted_origin", "Request origin is not trusted.");
      }

      const session = await auth.getSession(request);
      const workspaceId = request.headers.get("x-workspace-id")?.trim() || "";

      // Membership is re-read on every request and again before a save commits.
      const current = async () => {
        try {
          if (!session || !(await session.isActive?.() ?? true) || !workspaceId) return null;

          return await workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId: session.id });
        } catch {
          return null;
        }
      };

      const workspace = await current();

      if (!workspace) return failure(403, "workspace_access_denied", "Workspace access is unavailable.");
      const author = { userId: session!.id, name: session!.name || session!.email };

      try {
        if (source)
          return method === "GET" || method === "HEAD"
            ? await download(request, workspaceId, documentId)
            : routeNotFound();

        if (documentId === "status")
          return method === "GET" ? respond(saveStatus(await storageFor(workspace.id), workspace)) : routeNotFound();

        if (!documentId) {
          if (method === "GET") return await list(url, workspaceId);

          if (method === "POST") return await save(request, workspace, current, author);

          return routeNotFound();
        }

        if (method === "GET") return await read(workspaceId, documentId);

        if (method === "PATCH") return await update(request, workspaceId, documentId, author);

        if (method === "DELETE") return await remove(workspaceId, documentId);

        return routeNotFound();
      } catch (error) {
        if (error instanceof LocalWorkspaceProductDataAccessError) {
          if (error.code === "workspace_deleting" || error.code === "workspace_invalidated")
            return failure(409, "workspace_deleting", "Workspace deletion is in progress");

          if (error.code === "capacity_exhausted" || error.code === "store_unavailable") {
            return failure(
              503,
              "local_product_store_unavailable",
              "Local Workspace product storage is temporarily unavailable.",
              undefined,
              { "retry-after": "1" },
            );
          }
        }

        console.error("Evaluation library request failed", error);

        return failure(500, "internal_error", "Unexpected server error");
      }
    },
  };

  function routeNotFound() {
    return failure(404, "not_found", "Evaluation library route not found.");
  }

  async function replay(
    store: Pick<EvaluationDocumentStore, "getEvaluationDocument">,
    receipt: LocalEvaluationDocumentSaveReceipt,
    digest: string,
  ): Promise<Response> {
    if (receipt.digest !== digest) {
      return failure(
        409,
        "operation_conflict",
        "This save operation was already used for a different document or answers.",
      );
    }

    const document = receipt.outcome === "saved" ? await store.getEvaluationDocument(receipt.document_id) : null;

    if (!document)
      return failure(410, "document_deleted", "This saved document was deleted from the Evaluation library.");

    return respond({ document: summary(document), reference: JSON.parse(document.reference_json) });
  }
}

function respond(body: JsonValue, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function summary(document: LocalEvaluationDocumentSummary) {
  return {
    id: document.id,
    name: document.name,
    source_name: document.source_name,
    mime_type: document.source_mime_type,
    byte_size: document.source_byte_size,
    page_count: document.source_page_count,
    revision: document.revision,
    created_at: document.created_at,
    updated_at: document.updated_at,
    updated_by_name: document.updated_by_name,
    fields: JSON.parse(document.reference_fields_json),
  };
}

function saveStatus(
  sourceStorage: WorkspaceSourceStorage,
  workspace: Pick<LocalWorkspace, "source_retention_disabled">,
) {
  const reason = newOriginalRetentionBlocker(sourceStorage, workspace.source_retention_disabled);

  return { save_available: reason === null, reason };
}

async function publishOriginal({
  objects,
  destination,
  workspaceId,
  documentId,
  mimeType,
  file,
  signal,
}: {
  objects?: LocalRetainedSourceObjects;
  destination: HeldRetainedObjectDestination | null;
  workspaceId: string;
  documentId: string;
  mimeType: string;
  file: Blob;
  signal: AbortSignal;
}): Promise<string> {
  if (!objects || !destination)
    throw new SourceUnavailableError("Object storage is not available for library originals");
  const objectKey = destination.documentKeyFor({ workspaceId, documentId, mimeType });

  return publishLocalRetainedSourceObject({
    destination,
    manifest: objects.manifest,
    objectKey,
    workspaceId,
    ownerKind: OWNER_KIND,
    ownerId: documentId,
    file,
    mimeType,
    signal,
    onPrepareFailure: ({ error }) => {
      console.warn("Library object manifest entry could not be recorded", error);
      throw new SourceUnavailableError("The original could not be saved");
    },
    onUploadFailure: ({ error }) => {
      if (signal.aborted) throw error;
      console.warn("Library original could not be saved to object storage", error);
      throw new SourceUnavailableError("The original could not be saved");
    },
  });
}

async function writeBounded(
  stream: ReadableStream<Uint8Array>,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<number> {
  let size = 0;

  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength;
      callback(size > maxBytes ? new Error("Library original exceeds the processing limit") : null, chunk);
    },
  });

  await pipeline(readableFromWeb(stream), limit, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });

  return size;
}

const invalidDocument = (message: string) => new HttpError(400, "invalid_evaluation_document", message);

function parseName(value: JsonValue | undefined): string {
  const name = isString(value) ? value.trim() : "";

  if (!name || name.length > 200) throw invalidDocument("name must be 1 to 200 characters");

  return name;
}

function parseSaveMetadata(raw: string) {
  let input: JsonValue;

  try {
    input = parseJson(raw);
  } catch {
    throw invalidDocument("metadata must be JSON");
  }

  if (!isJsonObject(input) || Object.keys(input).some((key) => !["operation_id", "name", "reference"].includes(key))) {
    throw invalidDocument("metadata needs operation_id, name and reference only");
  }

  if (!isString(input.operation_id) || !/^[A-Za-z0-9_-]{1,80}$/.test(input.operation_id)) {
    throw invalidDocument("operation_id must be 1 to 80 letters, digits, underscores or hyphens");
  }

  const name = parseName(input.name);

  return {
    operationId: input.operation_id,
    name,
    referenceJson: JSON.stringify(parseExpectedAnswerSet(input.reference)),
  };
}

function parseUpdate(raw: string) {
  let input: JsonValue;

  try {
    input = parseJson(raw);
  } catch {
    throw invalidDocument("The update must be JSON");
  }

  if (
    !isJsonObject(input) ||
    Object.keys(input).some((key) => !["expected_revision", "name", "reference"].includes(key))
  ) {
    throw invalidDocument("The update accepts expected_revision, name and reference only");
  }

  const revision = input.expected_revision;

  if (!isNumber(revision) || !Number.isSafeInteger(revision) || revision < 1)
    throw invalidDocument("expected_revision must be a positive integer");

  if (input.name === undefined && input.reference === undefined)
    throw invalidDocument("Provide a name or reference to update");

  type DocumentUpdate = { expectedRevision: number; name?: string; reference?: ExpectedAnswerSet };

  const update: DocumentUpdate = { expectedRevision: revision };

  if (input.name !== undefined) update.name = parseName(input.name);

  if (input.reference !== undefined) update.reference = parseExpectedAnswerSet(input.reference);

  return update;
}

function encodeCursor(updatedAt: string, documentId: string, search: string): string {
  return Buffer.from(JSON.stringify([updatedAt, documentId, search]), "utf8").toString("base64url");
}

/** Cursors are bound to the search they were issued for; false means invalid. */
function decodeCursor(cursor: string | null, search: string): { updatedAt: string; documentId: string } | null | false {
  if (!cursor) return null;

  try {
    const parsed = parseJson(Buffer.from(cursor, "base64url").toString("utf8"));

    if (
      !isJsonArray(parsed) ||
      parsed.length !== 3 ||
      !isString(parsed[0]) ||
      !isString(parsed[1]) ||
      parsed[2] !== search
    )
      return false;

    return { updatedAt: parsed[0], documentId: parsed[1] };
  } catch {
    return false;
  }
}
