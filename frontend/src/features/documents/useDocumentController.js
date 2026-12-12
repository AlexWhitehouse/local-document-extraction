import { isString } from "../../../../shared/json.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { documentScopeKey } from "./documentReconciliation";
import { usePacketController } from "./usePacketController.js";
import { isSingleDocumentPacket, listedEntryIds, owningPacketId, singlePacketDocument } from "./packetListing.js";
import { useDocumentReconciliation } from "./useDocumentReconciliation";
import { confirmDialog } from "../ui/confirm.jsx";
import { validateSourceFiles } from "./sourceFileValidation.js";
import { downloadBlob } from "../../lib/download.js";

const LIVE_DOCUMENT_STATUSES = new Set(["queued", "processing"]);

const EXPORTABLE_DOCUMENT_STATUSES = new Set(["completed", "failed"]);

// The export route takes at most this many documents at a time.
const EXPORT_LIMIT = 500;

const FALLBACK_POLL_INITIAL_DELAY_MS = 5000;

const FALLBACK_POLL_ACTIVE_DELAY_MS = 8000;

const FALLBACK_POLL_MAX_FAILURE_DELAY_MS = 30000;

export function useDocumentController({
  initialWorkspace,
  templates,
  workspaceTags = [],
  onProcessingPolicyRefresh,
  onTagsRefresh,
  selectedUploadTemplateId,
  onSelectedUploadTemplateChange,
  documentRequests,
  showActionToast,
  showDocumentUploadToast,
  hasApiAccess,
  hasWorkspaceApiAccess,
  sessionId,
  workspaceId,
  onActivePageChange,
  liveUpdates,
  modelReady = true,
  maxSourceFileBytes,
  routeDocumentId = "",
  routePacketId = "",
  onDocumentNavigation,
}) {
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [uploadTemplateId, setUploadTemplateId] = useState("");
  const [uploadFiles, setUploadFiles] = useState([]);
  // Reasons the last picked files were refused, shown inline in the drop zone.
  const [uploadRejections, setUploadRejections] = useState([]);
  const [uploadTags, setUploadTags] = useState([]);
  // Bumped each time the modal opens so a finished batch never closes a newer modal.
  const uploadSessionRef = useRef(0);
  const [isResolvingTemplate, setIsResolvingTemplate] = useState(false);
  const actionScopeRef = useRef(null);
  const actionScope = useMemo(() => ({ sessionId, workspaceId, hasApiAccess }), [sessionId, workspaceId, hasApiAccess]);
  actionScopeRef.current = actionScope;
  const documentRequestsRef = useRef(documentRequests);
  documentRequestsRef.current = documentRequests;
  const [isDownloadingOriginal, setIsDownloadingOriginal] = useState(false);
  // The packet tab showing a child document; empty shows the packet overview.
  const [packetChildId, setPacketChildId] = useState("");
  // The packet tab being opened, { id, status: "loading" | "error", isOpening }. A loading tab highlights
  // at once, but its panel replaces the current one only when loaded. A failed one waits for an explicit retry.
  const [packetTabLoad, setPacketTabLoad] = useState(null);
  const packetTabRequestRef = useRef(0);
  const automaticSingleDocumentRef = useRef("");
  // Ticked packet rows; bulk actions apply to a packet and all of its documents.
  const [selectedPacketIds, setSelectedPacketIds] = useState([]);
  const [isSelectingAll, setIsSelectingAll] = useState(false);
  const normalizedWorkspaceId = String(workspaceId || "").trim();
  const subscribeToDocuments = liveUpdates?.subscribeToDocuments;
  const scheduleCapacityRefresh = liveUpdates?.scheduleCapacityRefresh;
  const revalidateAccess = liveUpdates?.revalidateAccess;
  const shouldUseLiveUpdates = liveUpdates?.shouldUseLiveUpdates ?? false;
  const scopeKey = documentScopeKey(sessionId, normalizedWorkspaceId, hasApiAccess);

  const { reconciliation, snapshot } = useDocumentReconciliation({
    sessionId,
    workspaceId: normalizedWorkspaceId,
    enabled: hasApiAccess,
    requests: documentRequests,
    initialWorkspace,
    routeDocumentId,
    callbacks: {
      onCapacityChange: scheduleCapacityRefresh,
      onAccessDenied: revalidateAccess,
    },
  });

  useLayoutEffect(() => {
    if (!scopeKey || !subscribeToDocuments) return;

    return subscribeToDocuments({
      receive: (jobs) => reconciliation.receiveLiveUpdates(jobs, scopeKey),
      scheduleRefresh: reconciliation.scheduleRefresh,
    });
  }, [reconciliation, scopeKey, subscribeToDocuments]);

  const {
    documents,
    selectedDocument,
    selectedDocumentId,
    selectedDocumentIds,
    totalDocuments,
    loadingDocumentId: loadingDocumentDetailsId,
    uploading: isUploadingDocuments,
    deleting: isDeletingDocument,
    exporting: isExportingDocuments,
  } = snapshot;

  const packetController = usePacketController({
    requests: documentRequests,
    sessionId,
    workspaceId: normalizedWorkspaceId,
    enabled: hasApiAccess,
    onAccessDenied: revalidateAccess,
    onJobsChanged: () => reconciliation.refresh(),
    showActionToast,
    listing: documentRequests.listDocumentEntries
      ? {
          packets: snapshot.packets,
          loading: snapshot.loadingMore,
          refresh: reconciliation.refresh,
          receivePackets: reconciliation.receivePackets,
          removePackets: reconciliation.removePackets,
        }
      : undefined,
  });

  const packetControllerRef = useRef(packetController);
  packetControllerRef.current = packetController;

  const clearWorkspaceScopedDocuments = useCallback(
    (options) => {
      reconciliation.clear(options);
      packetControllerRef.current.clear();
      setSelectedPacketIds([]);
      packetTabRequestRef.current += 1;
      setPacketChildId("");
      setPacketTabLoad(null);
      actionScopeRef.current = null;
    },
    [reconciliation],
  );

  useEffect(() => {
    setShowUploadModal(false);
    setUploadFiles([]);
    setUploadRejections([]);
    setUploadTags([]);
    setIsResolvingTemplate(false);
    packetTabRequestRef.current += 1;
    setPacketChildId("");
    setPacketTabLoad(null);
    setSelectedPacketIds([]);

    if (hasApiAccess) {
      void reconciliation.refresh();
      void reconciliation.loadModels();
    }
  }, [reconciliation, sessionId, normalizedWorkspaceId, hasApiAccess]);
  useEffect(() => {
    if (hasApiAccess && selectedDocumentId) void reconciliation.ensureSelectedDetails();
  }, [
    reconciliation,
    hasApiAccess,
    selectedDocumentId,
    selectedDocument?.status,
    selectedDocument?.updated_at,
    selectedDocument?.current_attempt,
    loadingDocumentDetailsId,
  ]);
  useEffect(() => {
    if (hasApiAccess && routeDocumentId) void reconciliation.loadDetails(routeDocumentId, { showLoading: true });
  }, [reconciliation, hasApiAccess, normalizedWorkspaceId, sessionId, routeDocumentId]);
  useEffect(() => {
    if (!onDocumentNavigation || !hasApiAccess) return;
    packetControllerRef.current.select(routePacketId);
    packetTabRequestRef.current += 1;
    setPacketChildId("");
    setPacketTabLoad(null);
  }, [hasApiAccess, normalizedWorkspaceId, sessionId, routePacketId, routeDocumentId, onDocumentNavigation]);

  function openUploadModal() {
    if (!modelReady) {
      return;
    }

    void onProcessingPolicyRefresh?.();
    void onTagsRefresh?.();
    uploadSessionRef.current += 1;
    setUploadTags([]);
    setUploadTemplateId(selectedUploadTemplateId || templates[0]?.id || "");
    setUploadFiles([]);
    setUploadRejections([]);
    setShowUploadModal(true);
  }

  // Closing during an upload only hides the modal; the upload keeps running and reports
  // through its toast.
  function closeUploadModal() {
    setUploadRejections([]);
    setShowUploadModal(false);
  }

  function appendUploadFiles(nextFiles) {
    if (!nextFiles.length) {
      return;
    }

    const { accepted, rejections } = validateSourceFiles(nextFiles, maxSourceFileBytes);
    setUploadRejections(rejections);

    if (!accepted.length) {
      return;
    }

    setUploadFiles((prev) => {
      const existingKeys = new Set(prev.map((entry) => fileDedupKey(entry.file)));
      const additions = [];

      for (const file of accepted) {
        const key = fileDedupKey(file);

        if (existingKeys.has(key)) {
          continue;
        }

        existingKeys.add(key);
        additions.push({
          id: `${key}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
          file,
          queueStatus: "pending",
          queueError: "",
        });
      }

      return [...prev, ...additions];
    });
  }

  function removeUploadFile(uploadId) {
    setUploadFiles((prev) => prev.filter((entry) => entry.id !== uploadId));
  }

  async function uploadFromModal() {
    if (!modelReady || isUploadingDocuments) return;

    if (!uploadTemplateId.trim() || (uploadTemplateId === "automatic" && !uploadTags.length)) {
      showActionToast("document.upload", "validation", { reason: "template" });

      return;
    }

    // Files already queued by an earlier partial attempt are not sent again.
    const pendingFiles = uploadFiles.filter((entry) => entry.queueStatus !== "success");

    if (!pendingFiles.length) {
      showActionToast("document.upload", "validation", { reason: "files" });

      return;
    }

    const session = uploadSessionRef.current;
    onSelectedUploadTemplateChange(uploadTemplateId.trim());
    let lastSelection;
    await reconciliation.submitBatch({
      templateId: uploadTemplateId === "automatic" ? "" : uploadTemplateId.trim(),
      templateTags: uploadTemplateId === "automatic" ? uploadTags : undefined,
      entries: pendingFiles,
      onPacket: (packet) => {
        lastSelection = { packetId: packet.packet_id };
        packetController.admitted(packet);
      },
      onDocument: (documentId) => {
        lastSelection = { documentId };
      },
      onProgress: (id, queueStatus, queueError) =>
        setUploadFiles((rows) => rows.map((row) => (row.id === id ? { ...row, queueStatus, queueError } : row))),
      onComplete: (outcome) => {
        showDocumentUploadToast(outcome);

        if (lastSelection && onDocumentNavigation) onDocumentNavigation(lastSelection);
        else onActivePageChange("documents");

        // A full success is done, so the modal closes. Partial failures stay open with the failed rows listed.
        if (outcome.failed === 0 && session === uploadSessionRef.current) closeUploadModal();
      },
    });
  }

  // Uploads entries ({ id, file }) picked outside the modal, e.g. in the command palette. Reports and
  // navigates like the modal. Resolves with { queued, failed }; { interrupted: true } when the batch was
  // cancelled, e.g. by a workspace change; or null when it couldn't start because another upload is running.
  async function uploadEntries({ entries, templateId = "", templateTags, onProgress }) {
    if (!modelReady || isUploadingDocuments || !entries.length) return null;
    let lastSelection;
    let outcome = { interrupted: true };
    await reconciliation.submitBatch({
      templateId,
      templateTags,
      entries,
      onPacket: (packet) => {
        lastSelection = { packetId: packet.packet_id };
        packetController.admitted(packet);
      },
      onDocument: (documentId) => {
        lastSelection = { documentId };
      },
      onProgress,
      onComplete: (result) => {
        outcome = result;
        showDocumentUploadToast(result);

        if (lastSelection && onDocumentNavigation) onDocumentNavigation(lastSelection);
        else onActivePageChange("documents");
      },
    });

    return outcome;
  }

  async function resolveTemplate(documentId, templateId) {
    if (isResolvingTemplate) return;
    const scope = actionScopeRef.current;
    const targetName = selectedDocument?.job_id === documentId ? selectedDocument.source_name : "";
    const templateName = templates.find((template) => String(template.id) === String(templateId))?.name || "";
    setIsResolvingTemplate(true);

    try {
      const result = await documentRequests.resolveTemplate(documentId, templateId);

      if (scope !== actionScopeRef.current) return;
      reconciliation.receiveLiveUpdates([result], scopeKey);
      showActionToast("document.useTemplate", "success", { targetName, templateName });
      await reconciliation.loadDetails(documentId);
      void reconciliation.refresh();
    } catch (error) {
      if (scope !== actionScopeRef.current) return;
      showActionToast("document.useTemplate", "failure", { error, targetName });

      if (error.status === 403) revalidateAccess?.();

      if (error.status === 409) await reconciliation.loadDetails(documentId);
    } finally {
      if (scope === actionScopeRef.current) setIsResolvingTemplate(false);
    }
  }

  function selectPacket(id) {
    if (onDocumentNavigation) {
      onDocumentNavigation({ packetId: id });

      return;
    }

    packetController.select(id);
    // Packets that have split open on their first document; the rest open on the overview.
    const packet = packetController.packets.find((row) => row.packet_id === id);
    const firstChild = packet?.status !== "awaiting_review" ? packet?.children?.[0]?.job_id : "";
    setPacketChildId("");

    if (firstChild) void selectPacketChild(firstChild, { isOpening: true });
    else cancelPacketTab();
  }

  function cancelPacketTab() {
    packetTabRequestRef.current += 1;
    setPacketTabLoad(null);
  }

  const selectPacketChild = useCallback(
    async (id, { isOpening = false } = {}) => {
      const request = ++packetTabRequestRef.current;

      if (!id) {
        setPacketTabLoad(null);
        setPacketChildId("");

        return;
      }

      setPacketTabLoad({ id, status: "loading", isOpening });
      const scope = actionScopeRef.current;
      const job = await reconciliation.loadDetails(id);

      if (request !== packetTabRequestRef.current || scope !== actionScopeRef.current) return;

      if (!job) {
        setPacketTabLoad({ id, status: "error", isOpening: false });

        return;
      }

      setPacketTabLoad(null);
      reconciliation.selectDocument(id);
      setPacketChildId(id);
    },
    [reconciliation],
  );

  useEffect(() => {
    if (
      !routePacketId ||
      !routeDocumentId ||
      !hasApiAccess ||
      packetController.selectedPacket?.packet_id !== routePacketId
    )
      return;

    if (!packetController.selectedPacket.children?.some((child) => child.job_id === routeDocumentId)) return;

    // A tab that is loading or failed for this route is not requested again; a failure waits for retry.
    if (packetChildId !== routeDocumentId && packetTabLoad?.id !== routeDocumentId)
      void selectPacketChild(routeDocumentId, { isOpening: true });
  }, [
    routePacketId,
    routeDocumentId,
    hasApiAccess,
    packetController.selectedPacket,
    packetChildId,
    packetTabLoad?.id,
    selectPacketChild,
  ]);

  function selectDocument(id) {
    if (onDocumentNavigation) {
      onDocumentNavigation({ documentId: id });

      return;
    }

    packetController.select("");
    cancelPacketTab();
    setPacketChildId("");
    reconciliation.selectDocument(id);
  }

  const openPacket = packetController.selectedId ? packetController.selectedPacket : null;
  const soleChild = singlePacketDocument(openPacket);
  const singleDocument = soleChild && (documents.find((document) => document.job_id === soleChild.job_id) || soleChild);
  const isSingleDocument = isSingleDocumentPacket(openPacket);

  const activePacketChild =
    openPacket?.children?.some((child) => child.job_id === packetChildId) && selectedDocument?.job_id === packetChildId
      ? selectedDocument
      : null;

  // The packet tab the user asked for: the route's document, or the tab being opened or shown.
  const intendedPacketChildId = onDocumentNavigation
    ? routeDocumentId
    : (packetTabLoad?.status === "loading" && packetTabLoad.id) || packetChildId;

  // What the toolbar acts on when no rows are ticked. A packet tab that is still opening or failed to
  // open leaves it unresolved, so actions wait instead of widening to the whole packet.
  let actionTarget = null;

  if (!packetController.selectedId) actionTarget = selectedDocument ? { document: selectedDocument } : null;
  else if (isSingleDocument) actionTarget = { document: singleDocument, hiddenPacket: openPacket };
  else if (intendedPacketChildId)
    actionTarget = activePacketChild?.job_id === intendedPacketChildId ? { document: activePacketChild } : null;
  else actionTarget = openPacket ? { packet: openPacket } : null;

  const actionDocument = actionTarget?.document || null;
  const actionPacket = actionTarget?.packet || actionTarget?.hiddenPacket || null;
  const selectedDocumentTemplateName = documentTemplateName(actionDocument, templates);

  const automaticSingleDocumentKey = singleDocument
    ? `${sessionId}\0${normalizedWorkspaceId}\0${openPacket.packet_id}\0${singleDocument.job_id}`
    : "";

  const singleDocumentId = singleDocument?.job_id || "";
  useEffect(() => {
    if (automaticSingleDocumentRef.current === automaticSingleDocumentKey) return;
    automaticSingleDocumentRef.current = automaticSingleDocumentKey;

    if (singleDocumentId && packetChildId !== singleDocumentId && packetTabLoad?.id !== singleDocumentId) {
      void selectPacketChild(singleDocumentId, { isOpening: true });
    }
  }, [automaticSingleDocumentKey, singleDocumentId, packetChildId, packetTabLoad?.id, selectPacketChild]);

  const { searchFilter } = snapshot;
  // A search lists matching documents on their own, so packet rows only show without one.
  const listedPackets = searchFilter ? [] : packetController.packets;
  const checkedPackets = listedPackets.filter((packet) => selectedPacketIds.includes(packet.packet_id));
  const checkedDocumentIds = selectedDocumentIds;
  const checkedRowCount = checkedDocumentIds.length + checkedPackets.length;
  const checkedDocumentIdSet = new Set(checkedDocumentIds);
  const listedDocumentIds = new Set(documents.map((job) => job.job_id));

  // Loaded rows first, newest first, then documents picked by ID from a search that aren't loaded yet.
  const checkedDocuments = [
    ...documents.filter((job) => checkedDocumentIdSet.has(job.job_id)),
    ...checkedDocumentIds.flatMap((id) =>
      listedDocumentIds.has(id) ? [] : [{ job_id: id, status: snapshot.selectionStatuses[id] || "" }],
    ),
  ];

  // The documents a selection covers: a packet row stands for each of its documents.
  const selectedDocumentCount =
    checkedDocumentIds.length +
    checkedPackets.reduce((sum, packet) => sum + Math.max(1, packet.children?.length || 0), 0);

  const packetChildren = (packet) =>
    (Array.isArray(packet?.children) ? packet.children : []).map(
      (child) => documents.find((document) => document.job_id === child.job_id) || child,
    );

  // Export covers ticked rows; otherwise the open document, or every document in the open packet.
  const exportCandidates = checkedRowCount
    ? [...checkedDocuments, ...checkedPackets.flatMap(packetChildren)]
    : actionDocument
      ? [actionDocument]
      : packetChildren(actionPacket);

  const exportableSelectedDocumentIds = [
    ...new Set(exportCandidates.flatMap((job) => (EXPORTABLE_DOCUMENT_STATUSES.has(job.status) ? [job.job_id] : []))),
  ];

  function togglePacketSelection(id, selected) {
    setSelectedPacketIds((current) =>
      selected ? [...new Set([...current, id])] : current.filter((value) => value !== id),
    );
  }

  function clearSelection() {
    reconciliation.clearSelection();
    setSelectedPacketIds([]);
  }

  // Selects every document, loaded or not. With a search applied that's every match, picked by ID;
  // otherwise the remaining list pages load so packets keep their own rows and bulk actions.
  async function selectAllDocuments() {
    if (isSelectingAll) return;
    const scope = actionScopeRef.current;
    setIsSelectingAll(true);

    try {
      if (searchFilter) {
        await reconciliation.selectAllMatches();

        return;
      }

      if (!(await reconciliation.loadAll()) || scope !== actionScopeRef.current) return;
      const current = reconciliation.getSnapshot();
      const packets = documentRequests.listDocumentEntries ? current.packets : packetControllerRef.current.packets;
      const listed = listedEntryIds(packets, current.documents);
      reconciliation.toggleSelection(listed.documentIds, true);
      setSelectedPacketIds(listed.packetIds);
    } catch (error) {
      if (scope === actionScopeRef.current) showActionToast("document.selectAll", "failure", { error });
    } finally {
      setIsSelectingAll(false);
    }
  }

  function applySearchFilter(search) {
    setSelectedPacketIds([]);
    reconciliation.setSearchFilter(search);
  }

  async function deleteSelectedPacket() {
    const id = packetController.selectedId;
    const scope = actionScopeRef.current;
    const name = openPacket?.source_name;

    if (!id || packetController.busy) return;

    await confirmDialog({
      title: name ? `Delete "${name}"?` : "Delete this packet?",
      body: "Its documents and their results are deleted too. This can't be undone.",
      confirmLabel: "Delete packet",
      pendingLabel: "Deleting…",
      action: async () => {
        setPacketChildId("");
        const removed = await packetController.removeMany([id]);

        if (!removed.length) throw new Error("Packet could not be deleted.");

        if (scope !== actionScopeRef.current) return;
        setSelectedPacketIds((current) => current.filter((value) => !removed.includes(value)));
        showActionToast("document.delete", "success", { targetName: name || id });
      },
    });
  }

  async function deleteSelectedDocument() {
    if (isDeletingDocument || isExportingDocuments || packetController.busy) return;

    if (!checkedRowCount) {
      // A normal-looking single document owns a hidden packet and its original too.
      if (actionTarget?.hiddenPacket) await deleteDocuments([], [actionTarget.hiddenPacket]);
      else if (actionDocument) await deleteDocuments([actionDocument], []);
      else if (actionPacket) await deleteSelectedPacket();

      return;
    }

    await deleteDocuments(checkedDocuments, checkedPackets);
  }

  async function deleteDocuments(targetDocuments, targetPackets) {
    const scope = actionScopeRef.current;
    const packetId = packetController.selectedId;
    const singlePackets = targetPackets.filter(isSingleDocumentPacket);
    const visiblePackets = targetPackets.filter((packet) => !isSingleDocumentPacket(packet));
    const documentCount = targetDocuments.length + singlePackets.length;
    const isBulkDelete = targetDocuments.length + targetPackets.length > 1 || visiblePackets.length > 0;
    const target = targetDocuments[0] || targetPackets[0];

    if (!target) return;

    const parts = [
      documentCount ? `${documentCount} document${documentCount === 1 ? "" : "s"}` : "",
      visiblePackets.length ? `${visiblePackets.length} packet${visiblePackets.length === 1 ? "" : "s"}` : "",
    ]
      .filter(Boolean)
      .join(" and ");

    const title = isBulkDelete
      ? `Delete ${parts.replace(/^(\d+) /, "$1 selected ")}?`
      : target.source_name
        ? `Delete "${target.source_name}"?`
        : "Delete this document?";

    const body = `${isBulkDelete ? "Their" : "Its"} ${visiblePackets.length ? "documents and " : ""}results are deleted too. This can't be undone.`;
    let confirmLabel = "Delete document";

    if (isBulkDelete) confirmLabel = visiblePackets.length ? `Delete ${parts}` : `Delete ${documentCount} documents`;

    await confirmDialog({
      title,
      body,
      confirmLabel,
      pendingLabel: "Deleting…",
      action: () => removeSelection(targetDocuments, targetPackets, { scope, packetId, isBulkDelete, target }),
    });
  }

  // Runs the confirmed removal. Partial failures are reported by toast; a removal that
  // removed nothing throws so the confirmation shows the error inline instead.
  async function removeSelection(targetDocuments, targetPackets, { scope, packetId, isBulkDelete, target }) {
    let removedPackets = [];

    if (targetPackets.length) {
      removedPackets = await packetController.removeMany(targetPackets.map((packet) => packet.packet_id));

      if (scope !== actionScopeRef.current) return;
      setSelectedPacketIds((current) => current.filter((value) => !removedPackets.includes(value)));

      if (removedPackets.includes(packetId)) setPacketChildId("");
    }

    const report = (removedDocuments, documentTotal) => {
      if (isBulkDelete) {
        const removedTotal = removedDocuments + removedPackets.length;
        const total = documentTotal + targetPackets.length;

        showActionToast("document.bulkDelete", removedTotal === total ? "success" : "failure", {
          removed: removedTotal,
          total,
        });
      }
    };

    if (!targetDocuments.length) {
      if (!removedPackets.length) throw new Error("Could not be deleted.");

      if (isBulkDelete) report(0, 0);
      else showActionToast("document.delete", "success", { targetName: target.source_name || target.packet_id });

      return;
    }

    let results = [];

    await reconciliation.deleteDocuments(
      targetDocuments.map((job) => job.job_id),
      {
        onComplete: (outcome) => {
          results = outcome;
        },
      },
    );

    if (scope !== actionScopeRef.current) return;

    const removed = results.filter((result) => result.removed);

    if (!removed.length && !removedPackets.length) throw new Error("Could not be deleted.");

    if (packetId && !removedPackets.includes(packetId)) {
      setPacketChildId("");
      packetController.select(packetId);
    }

    if (isBulkDelete) report(removed.length, results.length);
    else {
      showActionToast("document.delete", results[0].alreadyRemoved ? "alreadyRemoved" : "success", {
        targetName: target.source_name || target.job_id,
      });
    }
  }

  async function exportSelectedDocuments() {
    if (!exportableSelectedDocumentIds.length || isExportingDocuments) return;

    // Ticked rows send every id so the export can report skipped in-progress documents.
    const candidateIds = checkedRowCount
      ? [...new Set(exportCandidates.map((job) => job.job_id))]
      : exportableSelectedDocumentIds;

    // Past the export limit, only the first documents that are ready go, and the toast says how many of the selection.
    const isLimited = candidateIds.length > EXPORT_LIMIT;
    const ids = isLimited ? exportableSelectedDocumentIds.slice(0, EXPORT_LIMIT) : candidateIds;

    await reconciliation.exportDocuments(ids, {
      onComplete: (exported) => {
        downloadBlob(exported.blob, exported.filename);
        const outcome = { exportedCount: exported.exportedCount, skippedCount: exported.skippedCount };

        if (isLimited) Object.assign(outcome, { selectedCount: candidateIds.length, limit: EXPORT_LIMIT });
        showActionToast("document.export", "success", outcome);
      },
      onError: () => showActionToast("document.export", "failure"),
    });
  }

  // UI interactions can replace the request adapter without changing the Source file.
  // Keep the loader stable within this scope so the preview retains its request and URL.
  const loadOriginal = useCallback(
    (documentId, options) => {
      if (!actionScope.hasApiAccess || actionScopeRef.current !== actionScope) {
        return Promise.reject(new DOMException("Workspace changed", "AbortError"));
      }

      return documentRequestsRef.current.getOriginal(documentId, options);
    },
    [actionScope],
  );

  async function downloadSelectedOriginal() {
    const packetOriginal = !actionDocument && actionPacket?.source_retained === true;
    const documentId = packetOriginal ? actionPacket.packet_id : actionDocument?.job_id;

    if (!documentId || (!packetOriginal && actionDocument.source_retained !== true) || isDownloadingOriginal) return;
    setIsDownloadingOriginal(true);

    try {
      const original = packetOriginal
        ? await packetController.loadOriginal(documentId)
        : await loadOriginal(documentId);

      downloadBlob(original.blob, original.filename);
    } catch (error) {
      showActionToast(
        error?.code === "source_missing" ? "document.downloadOriginalMissing" : "document.downloadOriginal",
        "failure",
      );
    } finally {
      setIsDownloadingOriginal(false);
    }
  }

  useEffect(() => {
    if (!scopeKey || !selectedDocumentId.trim() || shouldUseLiveUpdates) {
      return;
    }

    const liveStatus = String(selectedDocument?.status || "").toLowerCase();

    if (!LIVE_DOCUMENT_STATUSES.has(liveStatus)) {
      return;
    }

    let cancelled = false;
    let timeoutId = null;
    let nextDelayMs = FALLBACK_POLL_INITIAL_DELAY_MS;

    const schedulePoll = () => {
      const jitteredDelayMs = Math.ceil(nextDelayMs * (1 + Math.random() * 0.2));
      timeoutId = window.setTimeout(async () => {
        const job = await reconciliation.loadDetails(selectedDocumentId);

        if (cancelled) {
          return;
        }

        if (job === null) {
          nextDelayMs = Math.min(
            FALLBACK_POLL_MAX_FAILURE_DELAY_MS,
            Math.max(FALLBACK_POLL_ACTIVE_DELAY_MS, nextDelayMs * 2),
          );
          schedulePoll();

          return;
        }

        if (!LIVE_DOCUMENT_STATUSES.has(String(job?.status || "").toLowerCase())) {
          return;
        }

        nextDelayMs = FALLBACK_POLL_ACTIVE_DELAY_MS;
        schedulePoll();
      }, jitteredDelayMs);
    };

    schedulePoll();

    return () => {
      cancelled = true;

      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [scopeKey, reconciliation, selectedDocumentId, selectedDocument?.status, shouldUseLiveUpdates]);

  return {
    navigation: {
      error:
        snapshot.selectedDocumentError ||
        (routePacketId &&
        routeDocumentId &&
        packetController.selectedPacket?.packet_id === routePacketId &&
        !packetController.selectedPacket.children?.some((child) => child.job_id === routeDocumentId)
          ? "missing"
          : ""),
      packetError: packetController.detailStatus,
      retryPacket: () => packetController.select(routePacketId),
      retry: () =>
        routePacketId
          ? selectPacketChild(routeDocumentId, { isOpening: true })
          : reconciliation.loadDetails(routeDocumentId, { showLoading: true }),
      // Where /documents opens: the newest document, or the packet that owns it.
      defaultSelection: defaultDocumentSelection(selectedDocument, packetController.packets),
    },
    contextList: {
      documents,
      selectedDocumentId: packetController.selectedId ? "" : selectedDocument?.job_id || "",
      packets: listedPackets,
      selectedPacketId: packetController.selectedId,
      packetError: packetController.error,
      onRetryPackets: () => packetController.refresh(),
      onSelectPacket: selectPacket,
      selectedPacketIds: checkedPackets.map((packet) => packet.packet_id),
      onTogglePacketSelection: togglePacketSelection,
      hasMorePackets: !searchFilter && packetController.hasMore,
      loadingPackets: packetController.loading,
      onLoadMorePackets: () => packetController.refresh({ append: true }),
      selectedDocumentIds,
      selectedDocumentCount,
      totalDocuments,
      searchFilter,
      matchTotal: snapshot.matchTotal,
      matchTotalCapped: snapshot.matchTotalCapped,
      onClearSearchFilter: () => reconciliation.setSearchFilter(null),
      isSelectingAll,
      onSelectAllDocuments: selectAllDocuments,
      onClearSelection: clearSelection,
      hasMoreDocuments: snapshot.hasMore,
      isLoadingMoreDocuments: snapshot.loadingMore,
      listStatus: snapshot.listStatus,
      listError: snapshot.listError,
      loadMoreError: snapshot.loadMoreError,
      onRetryDocumentList: () => reconciliation.refresh(),
      canUploadDocuments: hasWorkspaceApiAccess && modelReady,
      onUploadDocument: openUploadModal,
      isDeletingDocuments: isDeletingDocument,
      isExportingDocuments,
      onSelectDocument: selectDocument,
      onToggleAllDocumentSelections: reconciliation.toggleSelection,
      onToggleDocumentSelection: (id, selected) => reconciliation.toggleSelection([id], selected),
      onLoadMoreDocuments: () => reconciliation.refresh({ append: true }),
    },
    uploadModal: {
      maxSourceFileBytes,
      isOpen: showUploadModal,
      templates,
      selectedTemplateId: uploadTemplateId,
      selectedTags: uploadTags,
      availableTags: [
        ...new Set([
          ...workspaceTags.map((tag) => (isString(tag) ? tag : tag.name)),
          ...templates.flatMap((template) => template.tags || []),
        ]),
      ].sort(),
      onSelectTags: setUploadTags,
      sourceFiles: uploadFiles,
      uploadRejections,
      isUploadingDocuments,
      hasApiAccess: hasWorkspaceApiAccess && modelReady,
      onClose: closeUploadModal,
      onSelectTemplate: setUploadTemplateId,
      onSelectSourceFiles: appendUploadFiles,
      onRemoveSourceFile: removeUploadFile,
      onSubmit: uploadFromModal,
    },
    toolbar: {
      documentCount: totalDocuments,
      isDeletingDocument: isDeletingDocument || packetController.busy,
      isExportingDocuments,
      selectedDocumentId: actionDocument?.job_id || actionPacket?.packet_id || "",
      selectedDocumentCount,
      exportableDocumentCount: exportableSelectedDocumentIds.length,
      onExportDocuments: exportSelectedDocuments,
      onUploadDocument: openUploadModal,
      onDeleteDocument: deleteSelectedDocument,
      canDownloadOriginal: actionDocument
        ? actionDocument.source_retained === true
        : actionPacket?.source_retained === true,
      isDownloadingOriginal,
      onDownloadOriginal: downloadSelectedOriginal,
    },
    documentPage: {
      selectedDocument,
      selectedPacketId: packetController.selectedId,
      isSingleDocument,
      templates,
      onResolveTemplate: resolveTemplate,
      isResolvingTemplate,
      packetPage: {
        packet: packetController.selectedPacket,
        busy: packetController.busy,
        error: packetController.error,
        documentError: packetTabLoad?.status === "error" ? "Couldn't load document details. Try again." : "",
        documentErrorId: packetTabLoad?.status === "error" ? packetTabLoad.id : "",
        activeDocumentId: packetChildId,
        activeDocument: activePacketChild,
        templates,
        pendingDocumentId: packetTabLoad?.status === "loading" ? packetTabLoad.id : "",
        isOpeningDocument: packetTabLoad?.status === "loading" && packetTabLoad.isOpening,
        onConfirmPlan: packetController.confirmPlan,
        onSelectDocument: onDocumentNavigation
          ? (id) => onDocumentNavigation({ packetId: packetController.selectedId, documentId: id })
          : selectPacketChild,
        // Reopening the tab the route already names doesn't navigate, so a retry loads it directly.
        onRetryDocument: (id) => selectPacketChild(id, { isOpening: true }),
        loadPagePreview: packetController.loadPagePreview,
        showActionToast,
      },
      hasDocuments: documents.length > 0 || packetController.packets.length > 0,
      // Only a loaded list with no search and nothing in it means the workspace has no documents.
      isWorkspaceEmpty:
        snapshot.listStatus === "ready" &&
        !packetController.loading &&
        documents.length === 0 &&
        packetController.packets.length === 0 &&
        !searchFilter,
      canUploadDocuments: hasWorkspaceApiAccess && modelReady,
      onUploadDocument: openUploadModal,
      selectedDocumentTemplateName,
      loadingDocumentDetailsId,
      loadOriginal,
    },
    statusCounts: snapshot.statusCounts,
    // Models the workspace's documents used, suggested when setting up an evaluation.
    availableModels: snapshot.availableModels,
    actions: {
      cancelPendingSubmissions: reconciliation.cancelPendingSubmissions,
      clearWorkspaceScopedDocuments,
      uploadEntries,
      applySearchFilter,
    },
  };
}

function defaultDocumentSelection(document, packets) {
  if (!document?.job_id) return null;
  const packetId = owningPacketId(document, packets);

  return packetId ? { packetId } : { documentId: document.job_id };
}

function documentTemplateName(document, templates) {
  if (!document) return "";

  if (!document.template_id)
    return document.selection_mode === "automatic" ? "Automatic template selection" : "Unknown template";
  const templateId = String(document.template_id).trim();
  const match = templates.find((template) => String(template.id || "").trim() === templateId);

  return [
    String(match?.name || "").trim() || templateId,
    document.template_version ? `version ${document.template_version}` : "",
    document.selection_mode === "automatic" ? "selected automatically" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function fileDedupKey(file) {
  return `${file.name}::${file.size}::${file.lastModified}`;
}
