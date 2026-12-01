import type { LocalProcessingCapacity } from "./localExtractionQueue";
import type { LocalProductAnalytics } from "./localProductAnalytics";
import { INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import { join, basename } from "node:path";
import { link, stat } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { isJsonObject, isJsonArray, isString, isNumber, parseJson, type JsonValue, type JsonObject } from "../../shared/json";
import { nowIso, newId } from "./lib/ids";
import { HttpError } from "./lib/http";
import { SourceObjectMissingError, SourceObjectUnavailableError } from "./s3SourceObjectStore";
import { extractionRetryDelay, EXTRACTION_MAX_ATTEMPTS } from "./extractionRetryPolicy";
import {
  buildExtractionRequest, buildChatCompletionsUrl, getModelGatewayRouteLabel, buildModelResponseFormat, parseExtractionContent,
  readRunResultContent, type ModelRequest, type ModelGatewayConfiguration,
} from "./consumer/modelGateway";
import {
  CLASSIFICATION_RULES, SPLIT_RULES, classificationSchema, splitSchema, candidateMetadata, feedback,
  validateDocumentClassification, validateSplitPlan, DocumentAssessmentValidationError,
  record, keys, explanation, evidence,
} from "./consumer/documentAssessmentContract";
import { readModelCallUsage, type ModelCallObserver, type ModelCallUsage } from "./consumer/modelUsage";
import { normalizeModelResults } from "./consumer/modelResultNormalizer";
import { verifyPdfBlankPages, withPdfOperationCapacity, PdfPageSelectionError } from "./lib/pdfPageOperations";
import { workspaceModelForRole, configurationMissing, createWorkspaceCredentialVault } from "./workspaceModelConfiguration";
import type { LocalWorkspaceProductStoreHandle } from "./localWorkspaceProductStoreRegistry";
import type { LocalQueuedExtractionJob } from "./localExtractionQueue";
import type { LocalSourceFileStore } from "./sourceFileStore";
import { writeBoundedSourceStream } from "./sourceFileStreams";
import type { LocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import type { DocumentRouting, LocalWorkspaceExtractionJobSummary } from "./documentProcessingJobs";
import type { LocalClaimedExtractionJob } from "./localWorkspaceProductStore";
import type { PacketChildSlot, DocumentPacket, DocumentProcessingStore, ProcessingSource } from "./localDocumentProcessingStore";

export type GoProcessingContext = {
  capacity?: LocalProcessingCapacity;
  job: LocalQueuedExtractionJob;
  store: LocalWorkspaceProductStoreHandle;
  signal: AbortSignal;
};

export type GoProcessingOptions = {
  now?: () => string;
  random?: () => number;
  maxAttempts?: number;
  maxRetryDelayMs?: number;
  productAnalytics?: LocalProductAnalytics;
  stateDirectory: string;
  sourceFiles: LocalSourceFileStore;
  sourceObjects?: LocalRetainedSourceObjects;
  timeoutMs: number;
  retryDelayMs: number;
  schedule(job: LocalQueuedExtractionJob): void | Promise<void>;
  notify(workspaceId: string, job: LocalWorkspaceExtractionJobSummary): void;
  /** When false, job summaries are not built for notify; completion is still reported. */
  observes?(workspaceId: string): boolean;
  completed?(workspaceId: string): void;
  outcome(outcome: "success" | "failed" | "throttled" | "timeout"): void;
};

export function processingSourceError(error: Error): HttpError | null {
  if (error instanceof SourceObjectUnavailableError)
    return new HttpError(503, "source_storage_unavailable", "Source storage is temporarily unavailable");

  if (error instanceof SourceObjectMissingError)
    return new HttpError(404, "missing_source_file", "Source file is missing from storage");

  return null;
}

function decodeReceiptUsage(receipt: JsonObject): ModelCallUsage {
  const headers = new Headers();

  if (isJsonObject(receipt.headers)) {
    for (const [name, value] of Object.entries(receipt.headers)) {
      if (isString(value)) headers.set(name, value);
    }
  }

  return readModelCallUsage(receipt.body, headers);
}

/** The adapter owns authoritative product mutations. Go owns execution and byte transport.
 * The lease and deletion signal span the entire run, just as in the Bun processor.
 */
export function createGoProcessingSession(context: GoProcessingContext, options: GoProcessingOptions, directory: string) {
  const { job, store, signal } = context;
  const now = options.now ?? nowIso;
  const ownerId = job.job_id;
  const workspaceId = job.workspace_id;
  const attempt = job.attempt ?? 1;
  const vault = createWorkspaceCredentialVault();
  let sourceByteSize = 0;
  let modelCallStarted = false;
  let sourceMetadata: ProcessingSource | null = null;
  let sourceView: { path: string; pages?: number[]; identity: string } | null = null;
  let routing: DocumentRouting | null = null;
  let packet: DocumentPacket | null = null;
  let claimed: LocalClaimedExtractionJob | null = null;
  let children: PacketChildSlot[] = [];
  const childWorkingKeys = new Map<string, string>();
  let observer: ModelCallObserver | null = null;
  let model: { modelName: string; route: string } | null = null;
  const receipts = new Map<string, ModelCallObserver>();
  let pendingUsage: { id: string; observer: ModelCallObserver; usage: ModelCallUsage } | null = null;
  // The stage most recently claimed through "next", for failures reported without one.
  let currentStage = "";

  const write = async <T>(
    operation: () => T | Promise<T>, transaction = store.transaction,
  ): Promise<T> => {
    const usage = pendingUsage;

    const apply = async () => {
      signal.throwIfAborted();

      if (job.claim_token && !await store.lockProcessingLease({ jobId: ownerId, packet: job.kind === "packet", token: job.claim_token })) {
        throw new HttpError(409, "processing_lease_lost", "Processing lease expired or was transferred");
      }

      if (usage) await usage.observer.finished(usage.id, usage.usage);

      return operation();
    };

    const result = await transaction(apply);

    if (usage && pendingUsage === usage) {
      receipts.delete(usage.id);
      pendingUsage = null;
    }

    return result;
  };

  const notify = async (id = ownerId) => {
    if (options.observes?.(workspaceId) === false) return;
    const summary = await store.getExtractionJobSummary(id);

    if (summary) {
      try { options.notify(workspaceId, summary); }
      catch { /* Live-update observers cannot change a durable outcome. */ }
    }
  };

  const outcome = (value: Parameters<GoProcessingOptions["outcome"]>[0]) => {
    try { options.outcome(value); }
    catch { /* Diagnostics cannot change processing outcomes. */ }
  };

  const loadSourcePath = async () => {
    if (sourceView && await Bun.file(sourceView.path).exists()) return sourceView.path;
    const source = sourceMetadata ?? await store.getProcessingSource(ownerId);

    if (!source) throw new SourceObjectMissingError();
    signal.throwIfAborted();

    const resolved = options.sourceFiles.resolveProcessingSource
      ? await options.sourceFiles.resolveProcessingSource(source.source_file_key, directory, workspaceId)
      : { path: join(directory, "source-missing"), identity: source.source_file_key };

    const path = resolved.path;

    if (await Bun.file(path).exists()) {
      sourceView = resolved;

      return path;
    }

    const key = source.retained_object_key;
    const objects = options.sourceObjects;

    if (key && objects) {
      const restored = join(directory, "restored-source");
      const maxBytes = 32 * 1024 * 1024;
      const release = await objects.acquireRead(key, workspaceId);

      if (!release) throw new SourceObjectUnavailableError("No retained Source read capacity");

      const load = async (path: string) => {
        const remote = await objects.store.open(key, workspaceId);

        if (remote.size > maxBytes) throw new Error("Source exceeds processing limit");
        const received = await writeBoundedSourceStream(remote.stream(), path, remote.size, signal);

        if (received !== remote.size) throw new SourceObjectUnavailableError("Retained Source size changed while downloading");
      };

      try {
        if (options.sourceFiles.cachedFile) {
          const cached = await options.sourceFiles.cachedFile({ workspaceId, identity: key, load });

          try {
            if (cached.file.size > maxBytes) throw new Error("Source exceeds processing limit");
            await link(cached.path, restored);
          } finally {
            cached.release();
          }
        } else {
          await load(restored);
        }
      } finally {
        release();
      }

      signal.throwIfAborted();
      sourceView = { path: restored, identity: key };

      return restored;
    }

    throw new SourceObjectMissingError();
  };

  const sourcePath = async () => {
    for (let retry = 0; ; retry++) {
      signal.throwIfAborted();

      try {
        return await loadSourcePath();
      } catch (error) {
        if (!(error instanceof SourceObjectUnavailableError) || retry >= 2) throw error;
        await wait(250 * 2 ** retry, undefined, { signal });
      }
    }
  };

  const resolveModel = async (stage: "extraction" | "auto_template" | "split") => {
    const config = await store.readModelConfiguration();

    if (!config) throw configurationMissing();
    const credential = vault.decrypt(workspaceId, config.credential_ciphertext);
    const selected = workspaceModelForRole(config, stage === "extraction" ? "extraction" : "classification");
    const gateway = { ...selected, workspaceId, credential, requestTimeoutMs: options.timeoutMs };

    observer = store.modelCallObserver({ ownerId, stage, model: selected.model_name, configurationRevision: config.revision, now });
    model = { modelName: selected.model_name, route: getModelGatewayRouteLabel(gateway) };

    return { gateway, snapshot: { ...selected, revision: config.revision } };
  };

  const descriptor = async (gateway: ModelGatewayConfiguration, request: ModelRequest, mime: string, marker: string, pages?: number[]) => {
    const body = JSON.stringify(request);
    const sourceMarker = JSON.stringify({ type: "text", text: marker });
    const index = body.indexOf(sourceMarker);

    if (index < 0) throw new Error("Model source marker missing");

    const source = await sourcePath();
    sourceByteSize = (await stat(source)).size;
    const render = mime === "application/pdf" && !gateway.supports_pdf_input;
    const pageCount = (await store.getProcessingSource(ownerId))?.source_file_page_count ?? undefined;
    let selected = sourceView?.pages ? (pages ? pages.map((page) => sourceView!.pages![page - 1]!) : sourceView.pages) : pages;

    // Every page in order is the original file, so a PDF-input model needs no subset
    // copy. Rendering keeps the page list, which keys the shared page cache.
    if (!render && !sourceView?.pages && selected && selected.length === pageCount && selected.every((page, index) => page === index + 1)) selected = undefined;

    return {
      url: buildChatCompletionsUrl(gateway.gateway_url), credential: gateway.credential,
      prefix: body.slice(0, index), suffix: body.slice(index + sourceMarker.length),
      source, mime, pages: selected,
      // Lets Go split long whole-document renders across PDF workers.
      page_count: selected ? undefined : pageCount,
      cache_id: sourceView?.identity ?? source,
      render,
      sequential: gateway.sequential_calls,
      timeout_ms: options.timeoutMs,
      maximum_response_bytes: job.kind === "packet" || !claimed ? 192 * 1024 : 32 * 1024 * 1024,
    };
  };

  const assessment = (gateway: ModelGatewayConfiguration, rules: string, input: JsonObject, schema: JsonObject, name: string, mime: string, pages?: number[]) => {
    const marker = newId("source");

    const request: ModelRequest = {
      model: gateway.model_name,
      messages: [
        { role: "system", content: `${rules}\nOutput contract:\n${JSON.stringify(schema)}` },
        { role: "user", content: [{ type: "text", text: JSON.stringify(input) }, { type: "text", text: marker }] },
      ],
    };

    if (gateway.supports_structured_output) request.response_format = buildModelResponseFormat(request.model, name, schema);

    return descriptor(gateway, request, mime, marker, pages);
  };

  const cleanup = async () => {
    const source = await store.getProcessingSource(ownerId);

    if (!source || (source.source_retained && !source.retained_object_key)) return;

    try {
      await (options.sourceFiles.deferDelete ?? options.sourceFiles.delete)(source.source_file_key, workspaceId);
      // Only the local working copy goes; an intent naming a remote original stays for the sweep.
      await write(async () => await store.markSourceFileCleaned({ jobId: ownerId, sourceFileKey: source.source_file_key, cleanedAt: now(), retainedObjectKey: null }));
    } catch {
      // The durable retention sweep retries interrupted cleanup.
    }
  };

  const parsedAssessment = (body: JsonValue) => {
    const content = readRunResultContent(body);

    if (Buffer.byteLength(content) > 64 * 1024) throw new DocumentAssessmentValidationError("Assessment exceeds the response limit");

    try { return parseJson(content); } catch { throw new DocumentAssessmentValidationError("Assessment must be valid JSON without markdown fences"); }
  };

  const execute = async (operation: string, body: JsonValue): Promise<JsonObject> => {
    if (operation !== "call/finish") signal.throwIfAborted();
    const payload = isJsonObject(body) ? body : {};
    const updatedAt = now();

    switch (operation) {
      case "capacity/suspend":
        context.capacity?.suspend();

        return {};
      case "capacity/resume":
        await context.capacity?.resume();
        signal.throwIfAborted();

        return {};
      case "next": {
        let stage: "split" | "route" | "extract" | "materialize";

        if (job.kind === "packet") {
          const current = await store.getDocumentPacket(ownerId);

          if (current?.status === "completed" && current.outcome === "no_documents") await cleanup();

          if (!current || ["awaiting_review", "failed", "processing_children", "completed"].includes(current.status)) return { stage: "done" };
          stage = current.plan_accepted ? "materialize" : "split";
        } else if (job.template_id) {
          // The attempt-gated extraction claim already rejects settled or stale queue entries.
          stage = "extract";
        } else {
          const current = await store.getExtractionJobSummary(ownerId);

          if (!current || ["awaiting_template", "failed", "completed"].includes(current.status)) return { stage: "done" };
          stage = current.template_id == null ? "route" : "extract";
        }

        currentStage = stage;

        return { stage, task: await execute(`${stage}/claim`, null) };
      }

      case "route/claim": {
        await sourcePath();

        const gateway = await write(async () => {
          const current = await store.getDocumentRouting(ownerId);

          if (!current) return null;
          const candidates = await store.getRoutingCandidates(current.template_tags);

          const exhausted = current.routing_rounds >= 3 && (!job.claim_token || !await store.processingRoundPending(ownerId, false));

          if (exhausted || !candidates.length || candidates.length > 100) {
            const reason = exhausted
              ? current.selection_reason || "Automatic template selection remains unresolved after reassessment."
              : !candidates.length ? "No eligible templates match the supplied tags. Select a template to continue." : "Too many templates match the supplied tags. Select a template to continue.";

            await store.holdDocumentRouting({ jobId: ownerId, reason, evidence: current.evidence, updatedAt });

            return null;
          }

          const resolved = await resolveModel("auto_template");
          routing = await store.claimRoutingRound({ jobId: ownerId, updatedAt, configurationSnapshot: resolved.snapshot, resume: Boolean(job.claim_token) });
          sourceMetadata = routing ? await store.getProcessingSource(ownerId) : null;

          return resolved.gateway;
        });

        await notify();

        if (!routing || !gateway || !sourceMetadata) return { done: true };
        const projected = candidateMetadata(routing.candidates.map((c) => ({ id: c.id, name: c.name, description: c.description ?? "" })));
        const previous = routing.selection_reason ? feedback({ reason: routing.selection_reason, evidence: routing.evidence }) : undefined;
        const input: JsonObject = { candidates: projected, task: previous ? "Resolve the prior uncertainty using the attached source evidence" : "Choose the best fitting candidate for this document" };

        if (previous) input.previous = { ...previous };

        return assessment(gateway, CLASSIFICATION_RULES, input, classificationSchema(projected.map((c) => c.id)), "document_classification", sourceMetadata.source_mime_type);
      }

      case "route/complete": {
        outcome("success");

        if (!routing) throw new Error("No claimed routing round");
        let result;

        try { result = validateDocumentClassification(parsedAssessment(body), routing.candidates.map((c) => ({ ...c, description: c.description ?? "" }))); }
        catch (error) {
          if (!(error instanceof DocumentAssessmentValidationError) && !(error instanceof PdfPageSelectionError)) throw error;
          result = { status: "uncertain", template_id: null, reason: error.message, evidence: [] };
        }

        const round = routing.routing_rounds;
        await write(async () => {
          if (!await store.recordRoutingAssessment({ jobId: ownerId, round, reason: result.reason, evidence: result.evidence, updatedAt })) return;

          if (result.status === "selected" && result.template_id) {
            if (!await store.bindDocumentTemplate({ jobId: ownerId, templateId: result.template_id, expectedRound: round, updatedAt }))
              await store.recordRoutingAssessment({ jobId: ownerId, round, reason: "The selected template changed or no longer matches the supplied tags. Reassess the current candidates.", evidence: [], updatedAt });
          } else if (result.status === "no_match") await store.holdDocumentRouting({ jobId: ownerId, reason: result.reason, evidence: result.evidence, updatedAt });
        }, result.status === "selected" && result.template_id ? store.templateTransaction : store.transaction);
        await notify();

        return {};
      }

      case "split/claim": {
        await sourcePath();

        const gateway = await write(async () => {
          const current = await store.getDocumentPacket(ownerId);

          if (!current) return null;

          if (current.assessment_rounds >= 3 && (!job.claim_token || !await store.processingRoundPending(ownerId, true))) {
            await store.holdDocumentPacket({ packetId: ownerId, reason: current.reason || "Document boundaries remain uncertain after reassessment.", updatedAt });

            return null;
          }

          const resolved = await resolveModel("split");
          packet = await store.claimPacketRound({ packetId: ownerId, updatedAt, configurationSnapshot: resolved.snapshot, resume: Boolean(job.claim_token) });
          sourceMetadata = packet ? await store.getProcessingSource(ownerId) : null;

          return resolved.gateway;
        });

        if (!packet || !gateway) return { done: true };

        if (packet.selected_pages.length > 128) throw new Error("PDF selection exceeds automatic assessment limit");
        const previous = packet.reason ? feedback({ reason: packet.reason, evidence: packet.evidence }) : undefined;
        const input: JsonObject = { pages: packet.selected_pages.map((page, index) => ({ attachment_page: index + 1, original_page: page })), excludeBlankPages: packet.processing_policy.enable_smart_splitting && packet.processing_policy.exclude_blank_pages };

        if (previous) input.previous = { ...previous };

        return assessment(gateway, SPLIT_RULES, input, splitSchema, "document_split", "application/pdf", packet.selected_pages);
      }

      case "split/complete": {
        outcome("success");

        if (!packet) throw new Error("No claimed split round");
        let result;

        try {
          const value = record(parsedAssessment(body));
          keys(value, ["status", "groups", "exclusions", "reason", "evidence"]);

          if (value.status !== "resolved" && value.status !== "uncertain") throw new DocumentAssessmentValidationError("Unknown split assessment status");
          const plan = validateSplitPlan(value.groups, value.exclusions, packet.selected_pages, packet.processing_policy.exclude_blank_pages);
          const observations = evidence(value.evidence);

          if (value.status === "resolved" && !observations.length) throw new DocumentAssessmentValidationError("A resolved split plan requires document evidence");

          if (plan.exclusions.length) {
            const path = await sourcePath();
            const blank = new Set(await withPdfOperationCapacity(() => verifyPdfBlankPages(path, plan.exclusions.map((exclusion) => exclusion.page), signal), signal));

            if (plan.exclusions.some((exclusion) => !blank.has(exclusion.page))) throw new DocumentAssessmentValidationError("Proposed blank exclusions contain visible content, text, or annotations; retain those pages and reassess their placement");
          }

          result = { status: value.status, ...plan, reason: explanation(value.reason, "Split assessment reason"), evidence: observations };
        } catch (error) {
          if (!(error instanceof DocumentAssessmentValidationError) && !(error instanceof PdfPageSelectionError)) throw error;
          result = { status: "uncertain", groups: [], exclusions: [], reason: error.message, evidence: [] };
        }

        const round = packet.assessment_rounds;

        const accepted = await write(async () => {
          if (!await store.recordPacketAssessment({ packetId: ownerId, round, ...result, updatedAt }) || result.status !== "resolved") return null;
          const current = await store.getDocumentPacket(ownerId);

          return current ? await store.acceptDocumentPacketPlan({ packetId: ownerId, revision: current.plan_revision, expectedRound: round, groups: result.groups, exclusions: result.exclusions, updatedAt }) : null;
        });

        if (accepted && !accepted.child_slots.length) await cleanup();

        return {};
      }

      case "materialize/claim": {
        packet = await store.getDocumentPacket(ownerId);
        children = packet?.child_slots.filter((slot) => slot.state === "reserved") ?? [];
        childWorkingKeys.clear();

        if (!children.length) return { groups: [] };
        const source = await sourcePath();
        const packetSource = await store.getProcessingSource(ownerId);
        const newJobKey = options.sourceFiles.newJobKey;
        const handoff = [];

        if (newJobKey && !packetSource?.retained_object_key && !sourceView?.pages) {
          for (const slot of children) {
            const key = newJobKey({ workspaceId, jobId: slot.job_id, extension: "pdf" });
            childWorkingKeys.set(slot.job_id, key);
            handoff.push({ source_key: key, pages: slot.pages });
          }
        }

        return { source, groups: children.map((slot) => slot.pages), handoff };
      }

      case "materialize/complete": {
        const artifacts = payload.artifacts;

        if (!isJsonArray(artifacts) || artifacts.length !== children.length) throw new Error("Invalid materialized children");

        for (let index = 0; index < children.length; index++) {
          signal.throwIfAborted();
          const slot = children[index]!;
          const artifact = artifacts[index];

          if (!isString(artifact) || basename(artifact) !== artifact || !/^artifact-[a-zA-Z0-9]+$/.test(artifact)) throw new Error("Invalid child artifact");
          const temporaryPath = join(directory, artifact);
          const info = await stat(temporaryPath);

          if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("Invalid child artifact size");

          const packetSource = await store.getProcessingSource(ownerId);
          const objects = options.sourceObjects;

          // Child originals stay beside the packet's, so they never depend on a later settings change.
          const destination = packetSource?.source_retained && packetSource.retained_object_key
            ? await objects?.destinationOf(packetSource.retained_object_key, workspaceId)
            : null;

          const reuseOriginal = destination && destination.id === INSTALLATION_DESTINATION_ID && options.sourceFiles.referenceRetainedOriginal;
          const artifactFile = Bun.file(temporaryPath);
          signal.throwIfAborted();

          const sourceFileKey = reuseOriginal
            ? await reuseOriginal({ workspaceId, jobId: slot.job_id, temporaryPath, size: artifactFile.size })
            : childWorkingKeys.get(slot.job_id) ?? options.sourceFiles.newJobKey?.({ workspaceId, jobId: slot.job_id, extension: "pdf" }) ??
              `workspaces/${workspaceId}/jobs/${slot.job_id}/source.pdf`;

          const workingObjectKey = !reuseOriginal && objects ? options.sourceFiles.workingObjectKey?.(sourceFileKey) : undefined;

          if (packetSource?.source_retained && packetSource.retained_object_key && !destination) {
            throw new Error("Retained document storage unavailable");
          }

          const retainedObjectKey = destination?.keyFor({ workspaceId, jobId: slot.job_id, mimeType: "application/pdf" }) ?? null;
          const uploads: NonNullable<Parameters<DocumentProcessingStore["reservePacketChildSource"]>[0]["uploads"]> = [];

          if (workingObjectKey) uploads.push({ objectKey: workingObjectKey, destinationId: INSTALLATION_DESTINATION_ID, byteSize: info.size });

          if (destination && retainedObjectKey) uploads.push({ objectKey: retainedObjectKey, destinationId: destination.id, byteSize: info.size });

          // Start each bounded PUT while its manifest still has ample late-write grace.
          const uploadDeadline = performance.now() + 5 * 60_000;

          const assertUploadWindow = () => {
            signal.throwIfAborted();

            if (performance.now() >= uploadDeadline) throw new Error("Packet child Source upload window expired");
          };

          const reservation = { packetId: ownerId, jobId: slot.job_id, sourceFileKey, retainedObjectKey };

          if (!await write(() => store.reservePacketChildSource({
            ...reservation, expectedSourceFileKey: slot.source_file_key, uploads,
          }))) continue;
          let accepted = false;

          try {
            if (!reuseOriginal) {
              if (options.sourceFiles.promoteTemporary) {
                assertUploadWindow();
                await options.sourceFiles.promoteTemporary({ workspaceId, jobId: slot.job_id, mimeType: "application/pdf", temporaryPath, destinationKey: sourceFileKey });
              } else {
                const bytes = await artifactFile.arrayBuffer();
                assertUploadWindow();
                await options.sourceFiles.write({ workspaceId, jobId: slot.job_id, mimeType: "application/pdf", bytes, destinationKey: sourceFileKey });
              }
            }

            if (destination && retainedObjectKey) {
              const file = reuseOriginal ? artifactFile : await options.sourceFiles.open?.(sourceFileKey, workspaceId);

              if (!file) throw new Error("Working document Source is missing");
              assertUploadWindow();
              await destination.store.put({ key: retainedObjectKey, file, mimeType: "application/pdf" });
            }

            assertUploadWindow();
            const publication = { ...reservation, sourceFilePageCount: slot.pages.length, updatedAt: now() };
            const queued = await write(() => store.materializePacketChild(workingObjectKey ? { ...publication, workingObjectKey } : publication));
            accepted = Boolean(queued);

            if (!accepted) continue;

            await notify(slot.job_id);

            if (queued) await options.schedule({ ...queued, workspace_id: workspaceId, enqueued_at: now() });
          } finally {
            if (!accepted) {
              const committed = await store.hasCommittedPacketChildSource(reservation).catch((error) => {
                console.warn("Could not verify the packet child's Source publication", error);

                return null;
              });

              if (committed === false) {
                for (const { objectKey } of uploads) await objects?.manifest.markDeleting({ objectKey, workspaceId, ifPreparing: true });
                await options.sourceFiles.delete(sourceFileKey, workspaceId).catch(() => {});
              }
            }
          }
        }

        if (await write(async () => await store.finishPacketMaterialization({ packetId: ownerId, updatedAt: now() }))) await cleanup();

        return {};
      }

      case "extract/claim": {
        // Resolve the configuration first so the claim and model record share one
        // commit; a configuration failure still surfaces after the claim, as before.
        const claim = await write(async () => {
          let resolved: Awaited<ReturnType<typeof resolveModel>> | null = null;

          try { resolved = await resolveModel("extraction"); } catch { /* Re-raised after the claim below. */ }

          const claimInput: Parameters<typeof store.claimExtractionJobForProcessing>[0] = { jobId: ownerId, attempt, claimedAt: updatedAt };

          if (job.claim_token) claimInput.claimToken = job.claim_token;

          if (resolved) {
            claimInput.model = {
              configurationRevision: resolved.snapshot.revision,
              modelName: resolved.gateway.model_name,
              route: getModelGatewayRouteLabel(resolved.gateway),
            };
          }

          const current = await store.claimExtractionJobForProcessing(claimInput);

          if (!current) return null;
          sourceMetadata = await store.getProcessingSource(ownerId);

          return { current, resolved };
        });

        if (!claim) return { done: true };
        claimed = claim.current;
        await notify();
        const { gateway } = claim.resolved ?? await resolveModel("extraction");

        if (!claim.resolved) return { done: true };
        const marker = newId("source");

        return { ...await descriptor(gateway, buildExtractionRequest(gateway, claimed.fields, claimed.source_mime_type, [{ type: "text", text: marker }]), claimed.source_mime_type, marker) };
      }

      case "extract/complete": {
        if (!claimed || !model) throw new Error("No claimed extraction");
        const results = normalizeModelResults(claimed.fields, parseExtractionContent(readRunResultContent(body)));
        outcome("success");

        if (await write(async () => await store.completeExtractionJob({ jobId: ownerId, attempt, completedAt: updatedAt, modelName: model!.modelName, route: model!.route, results }))) {
          await notify();

          try { options.completed?.(workspaceId); }
          catch { /* Diagnostics cannot change processing outcomes. */ }

          options.productAnalytics?.record({ type: "extraction_completed", workspaceId, templateId: claimed.template_id, templateVersion: claimed.template_version, extractionJobId: ownerId, status: "completed", attempt, sourceMimeType: claimed.source_mime_type, sourceByteSize, modelName: model.modelName, fieldCount: claimed.fields.length });

          await cleanup();
        }

        return {};
      }

      case "call/start": {
        if (!observer) throw new Error("No model attempt");
        modelCallStarted = true;
        const currentObserver = observer;
        const id = await write(() => currentObserver.started());
        receipts.set(id, observer);
        // The provider wait needs no local permit; Go resumes before reading the response.
        context.capacity?.suspend();

        return { id };
      }

      case "call/finish": {
        if (!isString(payload.id)) throw new Error("Invalid accounting receipt");
        const id = payload.id;
        const receiptObserver = receipts.get(id);

        if (!receiptObserver) throw new Error("Unknown accounting receipt");
        const usage = decodeReceiptUsage(payload);

        // A paid call can settle after its processing lease expired. Only
        // document mutations need the lease, and the receipt update is idempotent.
        await receiptObserver.finished(id, usage);
        receipts.delete(id);

        return {};
      }

      case "failure": {
        const failure = isJsonObject(payload.failure) ? payload.failure : {};
        const message = isString(failure.message) ? failure.message : "Document processing failed";

        const stage = isString(payload.stage) && payload.stage ? payload.stage : currentStage;

        // Nothing was claimed: interrupt the run so durable recovery retries it.
        if (!stage) throw new Error("Document processing interrupted before a stage was claimed");

        if (failure.code === "source_storage_unavailable") {
          // The queue's normal recovery schedules the deferred stage. Retrying a child PUT
          // starts a fresh reservation, and a read outage doesn't spend a model attempt.
          await write(() => store.deferSourceStorageRetry({
            ownerId, packet: job.kind === "packet", attempt, claimed: Boolean(claimed), retryDelayMs: 30_000,
          }));

          return {};
        }

        if (modelCallStarted) outcome(failure.status === 429 ? "throttled" : /timed out|timeout/i.test(message) ? "timeout" : "failed");

        const failureOutcome = await write(async () => {
          if (stage === "route") {
            if (failure.code === "missing_source_file") {
              await store.failQueuedExtractionJob({ jobId: ownerId, errorCode: failure.code, errorMessage: message, failedAt: updatedAt });
            } else {
              await store.holdDocumentRouting({ jobId: ownerId, reason: message, updatedAt });
            }

            return null;
          }

          if (job.kind === "packet") {
            const current = await store.getDocumentPacket(ownerId);

            if (!current || !["queued", "processing", "materializing"].includes(current.status)) return null;
            const errorCode = failure.code === "missing_source_file" ? failure.code : "packet_processing_failed";

            if (errorCode === "missing_source_file" || current.plan_accepted) {
              await store.failDocumentPacket({ packetId: ownerId, reason: message, errorCode, expectedStatus: current.status, updatedAt });
            } else {
              await store.holdDocumentPacket({ packetId: ownerId, reason: message, updatedAt });
            }

            return null;
          }

          if (!claimed) return null;

          if (failure.retryable === true && attempt < (options.maxAttempts ?? EXTRACTION_MAX_ATTEMPTS)) {
            const delay = extractionRetryDelay(attempt, options.retryDelayMs, isNumber(failure.retry_after_ms) ? failure.retry_after_ms : 0, options.maxRetryDelayMs ?? Math.max(options.retryDelayMs, 60000), options.random);

            const nextRetryAt = await store.requeueExtractionJob({
              jobId: ownerId, attempt, requeuedAt: updatedAt, errorCode: "model_gateway_retry", errorMessage: message, ...model, retryDelayMs: delay,
            });

            return nextRetryAt ? { nextRetryAt } : null;
          }

          const errorCode = isString(failure.code) ? failure.code : failure.retryable === true ? "retry_exhausted" : "processing_error";
          const failed = await store.failExtractionJob({ jobId: ownerId, attempt, failedAt: updatedAt, errorCode, errorMessage: message, ...model });

          return failed ? { errorCode, job: claimed } : null;
        });

        if (failureOutcome?.nextRetryAt) {
          await options.schedule({ ...job, attempt: attempt + 1, not_before: failureOutcome.nextRetryAt, enqueued_at: updatedAt });
        } else if (failureOutcome?.job) {
          const { job: failed, errorCode } = failureOutcome;
          options.productAnalytics?.record({ type: "extraction_failed", workspaceId, templateId: failed.template_id, templateVersion: failed.template_version, extractionJobId: ownerId, status: "failed", attempt, sourceMimeType: failed.source_mime_type, errorCode, fieldCount: failed.fields.length });
        }

        await notify();

        return {};
      }

      default: throw new HttpError(404, "unknown_processor_operation", "Unknown processor operation");
    }
  };

  return async (operation: string, body: JsonValue): Promise<JsonObject> => {
    if (!operation.endsWith("-with-usage")) return execute(operation, body);

    if (!isJsonObject(body) || !isJsonObject(body.receipt) || !isString(body.receipt.id)) throw new Error("Invalid completion receipt");
    const id = body.receipt.id;
    const receiptObserver = receipts.get(id);

    if (!receiptObserver || pendingUsage) throw new Error("Unknown or overlapping completion receipt");
    pendingUsage = { id, observer: receiptObserver, usage: decodeReceiptUsage(body.receipt) };

    try { return await execute(operation.replace("-with-usage", ""), body.result ?? null); }
    finally {
      // Usage and valid results share one commit. Invalid results still account
      // for the paid attempt; accounting failure must never trigger a new call.
      if (pendingUsage) {
        try {
          await receiptObserver.finished(id, pendingUsage.usage);
          receipts.delete(id);
        }
        catch { /* The durable receipt remains explicitly unknown. */ }

        pendingUsage = null;
      }
    }
  };
}
