import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster } from "sonner";
import { createNotifier, defaultToast } from "./lib/notify";
import { createDelegatedAuthClient as createRuntimeDelegatedAuthClient, createRuntimeAuthClient } from "./lib/authClient";
import { DEFAULT_RUNTIME_CONFIGURATION } from "./lib/runtimeConfiguration";
import { appPath, invitationContinuationPath, parseAppRoute, readInvitationLink } from "./lib/appRoutes";
import { templateImprovementRequest } from "./features/documents/templateImprovement.js";
import { useAppNavigation } from "./lib/useAppNavigation";
import { createAppRuntimeCore, createWorkspaceRequestLayer } from "./lib/appRuntime";
import { AuthScreen } from "./features/auth/AuthScreen.jsx";
import { unmetAccountPasswordRequirements } from "../../shared/accountPasswordPolicy.ts";
import { useAuthProfileController } from "./features/auth/useAuthProfileController.js";
import { ApplicationAdminPage } from "./features/admin/ApplicationAdminPage.jsx";
import { AdminContextFooter, AdminContextList } from "./features/admin/AdminContextList.jsx";
import { useApplicationAdminController } from "./features/admin/useApplicationAdminController.js";
import { ContextSidebar } from "./features/context/ContextSidebar.jsx";
import { ConnectedAppsPage } from "./features/delegation/ConnectedAppsPage.jsx";
import { DelegatedAccessRoute } from "./features/delegation/DelegatedAccessRoute.jsx";
import { createDelegationRequests } from "./features/delegation/delegationRequests.js";
import { DocumentContextList } from "./features/documents/DocumentContextList.jsx";
import { DocumentLifecycleAnnouncer } from "./features/documents/DocumentLifecycleAnnouncer.jsx";
import { DocumentPage } from "./features/documents/DocumentPage.jsx";
import { DocumentUploadModal } from "./features/documents/DocumentUploadModal.jsx";
import { createDocumentRequestAdapter } from "./features/documents/documentRequestAdapter.js";
import { useDocumentController } from "./features/documents/useDocumentController.js";
import { useDocumentViewingPreference } from "./features/documents/documentViewing.js";
import { EvaluationsPage } from "./features/evaluations/EvaluationsPage.jsx";
import { useEvaluations } from "./features/evaluations/useEvaluations.js";
import { MainLayout } from "./features/layout/MainLayout.jsx";
import { WorkspacePageHeader } from "./features/layout/WorkspacePageHeader.jsx";
import { OnboardingTour } from "./features/onboarding/OnboardingTour.jsx";
import { CommandPalette } from "./features/palette/CommandPalette.jsx";
import { parseSearchCatalog, usePaletteShortcut } from "./features/palette/paletteState.js";
import { utcToday } from "./features/palette/utcToday.js";
import { ProfileMenu } from "./features/profile/ProfileMenu.jsx";
import { TemplateContextList } from "./features/templates/TemplateContextList.jsx";
import { TemplateGenerationModal } from "./features/templates/TemplateGenerationModal.jsx";
import { TemplateJsonModal } from "./features/templates/TemplateJsonModal.jsx";
import { TemplatePage } from "./features/templates/TemplatePage.jsx";
import { useTemplateController } from "./features/templates/useTemplateController.js";
import { WorkspaceContextList } from "./features/workspaces/WorkspaceContextList.jsx";
import {
  AcceptedWorkspacePage,
  WorkspaceInvitationPage,
  WorkspaceUserActionModal,
} from "./features/workspaces/WorkspacePages.jsx";
import { useWorkspaceController } from "./features/workspaces/useWorkspaceController.js";
import { useWorkspaceLiveUpdates } from "./features/workspaces/useWorkspaceLiveUpdates.js";
import { useWorkspaceDocumentProcessingSettings } from "./features/workspaces/useWorkspaceDocumentProcessingSettings.js";
import { useWorkspaceModelConfiguration } from "./features/workspaces/useWorkspaceModelConfiguration.js";
import { useWorkspaceSourceRetention } from "./features/workspaces/useWorkspaceSourceRetention.js";
import { useWorkspaceSourceStorage } from "./features/workspaces/useWorkspaceSourceStorage.js";
import { WorkspaceCosts } from "./features/workspaces/costs/WorkspaceCosts.jsx";
import {
  confirmLeavingUnsavedEdits,
  runDiscardChecks,
  unsavedEditsLeavingFor,
  useUnsavedGuard,
} from "./lib/unsavedChanges.js";
import { Field, TextInput } from "./features/ui/Field.jsx";
import { Callout } from "./features/ui/Callout.jsx";
import { LoadingState, PageSkeleton, PageState } from "./features/ui/States.jsx";
import { AdminIcon, DocumentIcon, TemplateIcon, WorkspaceIcon } from "./features/layout/Icons.jsx";
import { Button } from "./features/ui/Button.jsx";
import { useDocumentTitle } from "./lib/documentTitle.js";
import "./features/layout/StudioLayouts.css";

const API_BASE = "/v1";

const PAGE_TITLES = {
  workspace: "Workspace",
  templates: "Templates",
  documents: "Documents",
  evaluations: "Evaluations",
  costs: "Costs",
  admin: "Admin",
  "connected-apps": "Connected apps",
};

// Account-level pages: no Workspace route state, header or context list.
const ACCOUNT_PAGES = new Set(["admin", "connected-apps"]);

const PAGE_LABELS = {
  workspace: "Workspace overview",
  templates: "Template editor",
  documents: "Documents",
};

const CONTEXT_SIDEBAR_TITLES = {
  documents: "Documents",
  templates: "Templates",
  admin: "Accounts",
  workspace: "Workspaces",
};

export function App({
  configuration = DEFAULT_RUNTIME_CONFIGURATION,
  createAuthClient = createRuntimeAuthClient,
  createDelegatedAuthClient = createRuntimeDelegatedAuthClient,
  notifications = defaultToast,
  navigateTo,
}) {
  const navigation = useAppNavigation();

  const resetPasswordRoute =
    navigation.route.page === "reset-password" ? getAccountPasswordResetRoute(window.location) : null;

  return (
    <>
      <Toaster richColors closeButton theme="dark" position="top-center" />
      {navigation.route.delegated ? (
        <DelegatedAccessRoute
          route={navigation.route}
          configuration={configuration}
          createAuthClient={createAuthClient}
          createDelegatedAuthClient={createDelegatedAuthClient}
          toast={notifications}
          {...(navigateTo ? { navigateTo } : {})}
        />
      ) : resetPasswordRoute ? (
        <AccountPasswordResetRoute
          authOptions={configuration.auth}
          createAuthClient={createAuthClient}
          toast={notifications}
          resetState={resetPasswordRoute}
          onResetComplete={() => navigation.navigate("/", { replace: true, force: true })}
        />
      ) : (
        <AuthenticatedApp
          configuration={configuration}
          navigation={navigation}
          createAuthClient={createAuthClient}
          toast={notifications}
        />
      )}
    </>
  );
}

function AuthenticatedApp({ configuration, navigation, createAuthClient, toast }) {
  const { route, navigate } = navigation;
  const authClient = useMemo(() => createAuthClient(), [createAuthClient]);

  const { data: session, isPending: isSessionPending, refetch: refetchSession } = authClient.useSession();
  // Set while signing out from an invite link meant for another address, so sign-in returns to it.
  const signOutReturnPathRef = useRef("");

  const [isTourActive, setIsTourActive] = useState(false);
  const [isStoppingImpersonation, setIsStoppingImpersonation] = useState(false);
  const activePage = route.page;
  const isAccountPage = ACCOUNT_PAGES.has(activePage);

  const sessionUserId = String(session?.user?.id || "").trim();
  const hasSession = Boolean(session?.user?.id);
  const impersonatedBy = String(session?.session?.impersonatedBy || "").trim();
  const sessionId = hasSession ? `${sessionUserId}:${session.session?.id || ""}:${impersonatedBy}` : "";
  const sessionUserName = String(session?.user?.name || "").trim();
  const sessionUserEmail = String(session?.user?.email || "").trim();
  const isImpersonating = Boolean(impersonatedBy);

  const invitationLink = route.invitationId
    ? { invitationId: route.invitationId, ...readInvitationLink(new URL(navigation.location, window.location.origin).search) }
    : null;

  // An invite link for one address opened while signed in as another explains that instead of failing.
  const invitationEmailMismatch = Boolean(
    hasSession && invitationLink?.email && invitationLink.email.toLowerCase() !== sessionUserEmail.toLowerCase(),
  );

  const isApplicationAdmin = String(session?.user?.role || "").trim() === "admin";
  const visiblePage = activePage === "admin" && !isApplicationAdmin ? "workspace" : activePage;
  const maxSourceFileBytes = configuration.limits.maxSourceFileBytes;
  const sourceStorageConfigured = configuration.sourceStorage?.configured === true;

  const [documentViewingLayout, setDocumentViewingLayout] = useDocumentViewingPreference({
    userId: sessionUserId,
    readOnly: isImpersonating,
  });

  // A 401 checks the session again, once however many requests saw it. An ended session shows sign-in.
  const refetchSessionRef = useRef(refetchSession);
  refetchSessionRef.current = refetchSession;

  const {
    request: coreRequest,
    showActionToast,
    showDocumentUploadToast,
  } = useMemo(() => {
    let sessionCheck = null;

    return createAppRuntimeCore({
      apiBase: API_BASE,
      toast,
      onUnauthorized: () => {
        sessionCheck ||= Promise.resolve()
          .then(() => refetchSessionRef.current())
          .catch(() => {})
          .finally(() => {
            sessionCheck = null;
          });
      },
    });
  }, [toast]);

  const delegationRequests = useMemo(() => createDelegationRequests(coreRequest), [coreRequest]);

  const workspaceController = useWorkspaceController({
    coreRequest,
    showActionToast,
    toast,
    hasSession,
    sessionUserId,
    sessionId,
    onActivePageChange: setActivePage,
    requestedWorkspaceId: route.workspaceId,
    requestedInvitationId: route.invitationId,
    requestedInvitationEmail: invitationLink?.email || "",
    sessionUserEmail,
    persistWorkspacePreference: !isAccountPage,
    onWorkspaceNavigation: (id, options = {}) =>
      navigate(appPath({ workspaceId: id, invitationId: options.invitationId }), options),
    beforeWorkspaceSelection: () => evaluation.confirmDiscard(),
    onClearWorkspaceScopedData: (options) => {
      evaluation.clear();
      templateController.actions.clearWorkspaceScopedTemplates();
      clearWorkspaceScopedDocuments(options);
    },
  });

  const workspaceContext = workspaceController.context;

  const { workspaceId, hasWorkspaceApiAccess, isWorkspaceInvitationSelected } = workspaceContext;

  const hasApiAccess = workspaceContext.hasApiAccess;

  const { recoverForbiddenWorkspaceAccess, refreshSelectedWorkspaceContext } = workspaceController.actions;

  const workspaceToolbar = workspaceController.toolbar;

  const documentRequests = useMemo(() => {
    const { request } = createWorkspaceRequestLayer({
      coreRequest,
      hasSession,
      workspaceId,
      onForbiddenWorkspaceAccess: recoverForbiddenWorkspaceAccess,
    });

    return { request, documents: createDocumentRequestAdapter({ request }) };
  }, [coreRequest, hasSession, recoverForbiddenWorkspaceAccess, workspaceId]);

  const workspaceModel = useWorkspaceModelConfiguration({
    coreRequest,
    showActionToast,
    workspaceId,
    sessionUserId,
    role: workspaceContext.selectedWorkspaceRole,
    enabled: hasApiAccess && !isWorkspaceInvitationSelected,
  });

  const workspaceDocumentProcessing = useWorkspaceDocumentProcessingSettings({
    coreRequest,
    showActionToast,
    workspaceId,
    sessionUserId,
    role: workspaceContext.selectedWorkspaceRole,
    enabled: hasApiAccess && !isWorkspaceInvitationSelected,
  });

  const workspaceSourceRetention = useWorkspaceSourceRetention({
    coreRequest,
    showActionToast,
    workspaceId,
    sessionUserId,
    role: workspaceContext.selectedWorkspaceRole,
    enabled: hasApiAccess && !isWorkspaceInvitationSelected,
  });

  // Saving or removing a bucket changes where originals go, so the retention status reloads.
  const workspaceSourceStorage = useWorkspaceSourceStorage({
    coreRequest,
    showActionToast,
    workspaceId,
    sessionUserId,
    role: workspaceContext.selectedWorkspaceRole,
    enabled: hasApiAccess && !isWorkspaceInvitationSelected,
    onChanged: workspaceSourceRetention.reload,
  });

  const templateController = useTemplateController({
    maxSourceFileBytes,
    request: documentRequests.request,
    showActionToast,
    toast,
    hasApiAccess,
    workspaceId,
    sessionId,
    activePage,
    onActivePageChange: setActivePage,
    routeTemplateId: activePage === "templates" ? route.templateId || "" : undefined,
    onTemplateNavigation: (templateId, options) =>
      options?.force && activePage !== "templates"
        ? true
        : navigate(appPath({ workspaceId, page: "templates", templateId }), options),
  });

  const templates = templateController.templates;

  const navigateDocument = useCallback(
    (selection, options) => navigate(appPath({ workspaceId, page: "documents", ...selection }), options),
    [navigate, workspaceId],
  );

  const evaluation = useEvaluations({
    workspaceId,
    sessionId,
    enabled: hasApiAccess && !isWorkspaceInvitationSelected,
    active: activePage === "evaluations",
    onForbidden: recoverForbiddenWorkspaceAccess,
  });

  const workspaceLiveUpdates = useWorkspaceLiveUpdates({
    apiBase: API_BASE,
    workspaceId,
    sessionId,
    hasApiAccess,
    isWorkspaceDeletionInProgress: workspaceContext.isDeletingWorkspace,
    onWorkspaceCapacityRefresh: refreshSelectedWorkspaceContext,
    onWorkspaceAccessRevalidation: recoverForbiddenWorkspaceAccess,
    onModelConfigurationInvalidation: workspaceModel.invalidate,
    onEvaluationDocumentChanged: evaluation.documentChanged,
  });

  const documentController = useDocumentController({
    maxSourceFileBytes,
    templates,
    workspaceTags: templateController.templatePage.tagPicker.tags,
    onTagsRefresh: templateController.templatePage.tagPicker.onReload,
    onProcessingPolicyRefresh: workspaceDocumentProcessing.reload,
    selectedUploadTemplateId: templateController.selectedUploadTemplateId,
    onSelectedUploadTemplateChange: templateController.setSelectedUploadTemplateId,
    documentRequests: documentRequests.documents,
    showActionToast,
    showDocumentUploadToast,
    hasApiAccess,
    hasWorkspaceApiAccess,
    workspaceId,
    sessionId,
    onActivePageChange: setActivePage,
    liveUpdates: workspaceLiveUpdates,
    modelReady: workspaceModel.ready,
    routeDocumentId: activePage === "documents" ? route.documentId : "",
    routePacketId: activePage === "documents" ? route.packetId : "",
    onDocumentNavigation: navigateDocument,
  });

  const documentToolbar = documentController.toolbar;

  function clearWorkspaceScopedDocuments(options) {
    workspaceLiveUpdates.resetCapacityRefresh();
    documentController.actions.clearWorkspaceScopedDocuments(options);
  }

  // The command palette (⌘K / Ctrl+K and the sidebar Search button). Its catalogue of Templates
  // and fields loads when it opens, and again on each open. A closing palette stays mounted while
  // it animates out; each opening gets a new `key`, so ⌘K during that animation reopens it fresh.
  const [palette, setPalette] = useState({ status: "closed", key: 0, workspaceId: "" });
  // A closing palette keeps the context it was open with, so the fade-out never shows (or acts
  // on) the workspace it is leaving behind.
  const paletteContextRef = useRef(null);
  const [paletteCatalog, setPaletteCatalog] = useState({ status: "idle", catalog: null, workspaceId: "" });
  const catalogRequest = useRef(null);
  const catalogWorkspaceRef = useRef(workspaceId);
  catalogWorkspaceRef.current = workspaceId;
  const workspaceRequest = documentRequests.request;

  const loadCatalog = useCallback(() => {
    if (catalogRequest.current?.workspaceId === workspaceId) return catalogRequest.current.promise;
    const requestedFor = workspaceId;

    setPaletteCatalog((current) =>
      current.workspaceId === requestedFor && current.catalog
        ? current
        : { status: "loading", catalog: null, workspaceId: requestedFor },
    );

    const promise = workspaceRequest("/search/catalog", { method: "GET" })
      .then((value) => {
        const catalog = parseSearchCatalog(value);

        if (catalogWorkspaceRef.current === requestedFor)
          setPaletteCatalog({ status: "ready", catalog, workspaceId: requestedFor });

        return catalog;
      })
      .catch(() => {
        if (catalogWorkspaceRef.current === requestedFor)
          setPaletteCatalog((current) =>
            current.workspaceId === requestedFor && current.catalog
              ? current
              : { status: "error", catalog: null, workspaceId: requestedFor },
          );

        return null;
      })
      .finally(() => {
        if (catalogRequest.current?.promise === promise) catalogRequest.current = null;
      });

    catalogRequest.current = { workspaceId: requestedFor, promise };

    return promise;
  }, [workspaceRequest, workspaceId]);

  const canUsePalette = hasSession && hasWorkspaceApiAccess;
  // The palette's results, targets and flows belong to one workspace: changing workspace closes it.
  const isPaletteOpen = palette.status === "open" && palette.workspaceId === workspaceId && canUsePalette;

  const togglePalette = useCallback(() => {
    if (isPaletteOpen) {
      setPalette((current) => ({ ...current, status: "closing" }));

      return;
    }

    void loadCatalog();
    setPalette((current) => ({ status: "open", key: current.key + 1, workspaceId }));
  }, [isPaletteOpen, loadCatalog, workspaceId]);

  const requestPaletteClose = useCallback(
    () => setPalette((current) => (current.status === "open" ? { ...current, status: "closing" } : current)),
    [],
  );

  // Only the palette that finished closing unmounts; one reopened since stays.
  const closePalette = useCallback(
    (key) => setPalette((current) => (current.key === key ? { ...current, status: "closed" } : current)),
    [],
  );

  usePaletteShortcut({ enabled: canUsePalette, onToggle: togglePalette });

  // Changing workspace, or losing access to it (a switch passes through that), closes it too.
  useEffect(() => {
    setPalette((current) =>
      current.status === "open" && (!canUsePalette || current.workspaceId !== workspaceId)
        ? { ...current, status: "closing" }
        : current,
    );
  }, [canUsePalette, workspaceId]);

  const acceptedWorkspaces = useMemo(
    () =>
      workspaceContext.availableWorkspaces.flatMap((workspace) =>
        workspace.type === "workspace" ? [{ id: workspace.id, name: workspace.name }] : [],
      ),
    [workspaceContext.availableWorkspaces],
  );

  function pagePath(page) {
    const target = { page, workspaceId: hasApiAccess ? workspaceId : route.workspaceId };

    if (page === "workspace" && route.invitationId) target.invitationId = route.invitationId;

    if (hasApiAccess && page === "templates") {
      target.templateId =
        templateController.toolbar.selectedTemplateId || (templateController.navigation.isDraft ? "new" : "");
    }

    if (hasApiAccess && page === "documents") {
      const documentPage = documentController.documentPage;

      if (documentPage.selectedPacketId) {
        target.packetId = documentPage.selectedPacketId;
        target.documentId = documentPage.isSingleDocument ? "" : documentPage.packetPage.activeDocumentId;
      } else {
        target.documentId = documentPage.selectedDocument?.job_id;
      }
    }

    return appPath(target);
  }

  function setActivePage(page) {
    return navigate(pagePath(page));
  }

  // Asks the navigation guard (for example "Discard changes?") about `path` without navigating.
  // Resolves true once leaving is approved and the edits it loses are discarded; then navigate
  // with { force: true }. `navigate` itself only reports false while a confirmation is pending.
  function confirmNavigation(path) {
    return Promise.resolve(navigation.guard.current?.(parseAppRoute(new URL(path, window.location.origin).pathname)) ?? true);
  }

  // "Improve template" on a completed document: open its Template with the assistant, this job and
  // its retained original as evidence. The request is held in memory only after navigation is approved.
  function improveTemplate(job) {
    const path = appPath({ workspaceId, page: "templates", templateId: job.template_id });

    void confirmNavigation(path).then((allowed) => {
      if (!allowed) return;
      templateController.actions.prepareAssistant({
        templateId: job.template_id,
        instructions: templateImprovementRequest(job.results),
        jobId: job.job_id,
        useOriginal: job.source_retained === true,
      });
      navigate(path, { force: true });
    });
  }

  navigation.guard.current = (next) => {
    const changingWorkspace = Boolean(
      (next.workspaceId && next.workspaceId !== workspaceId) ||
      (next.invitationId !== route.invitationId && next.invitationId) ||
      next.root,
    );

    // Editors registered through useUnsavedGuard (the Template editor, Evaluation
    // dialogs) decide whether this route loses their edits. Accepted Evaluation inputs
    // and results live in the controller and survive section navigation.
    const unsaved = unsavedEditsLeavingFor(next);

    return runDiscardChecks(
      [unsaved.confirm, () => !changingWorkspace || evaluation.confirmDiscard()],
      () => {
        unsaved.discard();
        templateController.navigation.invalidatePendingLoad();
      },
    );
  };

  // Evaluation inputs survive navigation, and Workspace changes ask through
  // evaluation.confirmDiscard, so they only warn on page unload.
  useUnsavedGuard(
    hasSession && Boolean(evaluation.state.documents.length || evaluation.state.candidates.length),
    "Evaluation",
    { leaves: () => false },
  );
  const navigationGuard = navigation.guard;
  useEffect(
    () => () => {
      navigationGuard.current = null;
    },
    [navigationGuard],
  );

  useEffect(() => {
    if (!hasSession || !hasApiAccess || isWorkspaceInvitationSelected) return;

    if (route.root) {
      navigate(appPath({ workspaceId }), { replace: true, force: true });

      return;
    }

    if (activePage === "templates" && !route.templateId) {
      const templateId =
        templateController.toolbar.selectedTemplateId ||
        (templateController.navigation.hasUnsavedChanges || templateController.navigation.isDraft
          ? "new"
          : templates[0]?.id);

      if (templateId) navigate(appPath({ workspaceId, page: "templates", templateId }), { replace: true, force: true });
    }

    if (
      activePage === "documents" &&
      !route.documentId &&
      !route.packetId &&
      documentController.documentPage.selectedDocument?.job_id
    ) {
      navigateDocument(
        { documentId: documentController.documentPage.selectedDocument.job_id },
        { replace: true, force: true },
      );
    }
  }, [
    hasSession,
    hasApiAccess,
    isWorkspaceInvitationSelected,
    route.root,
    route.templateId,
    route.documentId,
    route.packetId,
    activePage,
    workspaceId,
    templates,
    templateController.toolbar.selectedTemplateId,
    templateController.navigation.hasUnsavedChanges,
    templateController.navigation.isDraft,
    documentController.documentPage.selectedDocument?.job_id,
    navigate,
    navigateDocument,
  ]);

  // A one-time key and invitation link are shown only on the Workspace page that produced them.
  const { dismissApiKey, dismissCreatedInvitation } = workspaceController.actions;
  useEffect(() => {
    if (activePage === "workspace") return;

    dismissApiKey();
    dismissCreatedInvitation();
  }, [activePage, dismissApiKey, dismissCreatedInvitation]);

  async function handleImpersonationStarted() {
    workspaceController.actions.clearSessionWorkspaceData();
    await refetchSession();
    navigate("/", { replace: true, force: true });
  }

  async function handleStopImpersonating() {
    setIsStoppingImpersonation(true);

    try {
      documentController.actions.cancelPendingSubmissions();
      const result = await authClient.admin.stopImpersonating();

      if (result?.error) {
        throw new Error(result.error.message || "Couldn't stop impersonating.");
      }

      workspaceController.actions.clearSessionWorkspaceData();
      await refetchSession();
      navigate("/admin", { replace: true, force: true });
      showActionToast("applicationUser.stopImpersonating", "success");
    } catch {
      showActionToast("applicationUser.stopImpersonating", "failure");
    } finally {
      setIsStoppingImpersonation(false);
    }
  }

  const adminController = useApplicationAdminController({
    authClient,
    isActive: visiblePage === "admin",
    sessionUserId,
    showActionToast,
    onImpersonationStarted: handleImpersonationStarted,
    onImpersonationStarting: documentController.actions.cancelPendingSubmissions,
  });

  const { authScreen, profileMenu } = useAuthProfileController({
    toast,
    authOptions: configuration.auth,
    authClient,
    refetchSession,
    hasSession,
    sessionUserName,
    sessionUserEmail,
    onClearWorkspaceScopedTemplates: templateController.actions.clearWorkspaceScopedTemplates,
    onClearWorkspaceScopedDocuments: clearWorkspaceScopedDocuments,
    // The next account signs in at /, not at a Workspace route that belonged to the last one,
    // unless it signs out to open an invite link with the right address.
    onClearSessionWorkspaceData: () => {
      workspaceController.actions.clearSessionWorkspaceData();
      navigate(signOutReturnPathRef.current || "/", { replace: true, force: true });
    },
    confirmSignOut: () => confirmLeavingUnsavedEdits({ page: "workspace", root: true }),
    showSignInRedirectError: true,
    // An invite link opens sign-up or sign-in for its address, and every way in returns to it.
    invitationLink,
    continuationURL: invitationLink ? invitationContinuationPath(invitationLink.invitationId, invitationLink.email) : "",
    onSessionChanging: () => {
      evaluation.clear();
      documentController.actions.cancelPendingSubmissions();
    },
  });

  // The menu is a modal, so it closes before the page changes.
  const profileMenuProps = {
    ...profileMenu,
    connectedAppsHref: appPath({ page: "connected-apps" }),
    onOpenConnectedApps: () => {
      if (profileMenu.isOpen) profileMenu.onToggle();
      navigate(appPath({ page: "connected-apps" }));
    },
  };

  async function signOutForInvitation() {
    signOutReturnPathRef.current = navigation.location;

    try {
      await profileMenu.onSignOut();
    } finally {
      signOutReturnPathRef.current = "";
    }
  }

  function handleSidebarNavigation(pageId) {
    if (pageId === "admin" && !isApplicationAdmin) {
      setActivePage("workspace");

      return;
    }

    setActivePage(pageId);
  }

  if (isSessionPending) {
    return <AppLoadingShell />;
  }

  if (!hasSession) {
    return (
      <>
        <DocumentTitle page="Sign in" />
        <AuthScreen {...authScreen} />
      </>
    );
  }

  const workspaceUnavailable = !isAccountPage && !route.root && workspaceContext.unavailableRoute;

  const workspaceResolutionFailed = !isAccountPage && !route.root && workspaceContext.hasWorkspaceResolutionError;

  const templateLoad = templateController.navigation.load;
  const requestedTemplate = activePage === "templates" && route.templateId && route.templateId !== "new";

  const templateUnavailable =
    requestedTemplate && templateLoad.id === route.templateId && ["missing", "error"].includes(templateLoad.status);

  const templateLoading =
    requestedTemplate && !templateUnavailable && templateController.toolbar.selectedTemplateId !== route.templateId;

  const documentUnavailable = activePage === "documents" && route.documentId && documentController.navigation.error;
  const packetUnavailable = activePage === "documents" && route.packetId && documentController.navigation.packetError;

  // A packet's documents load inside the packet page, which keeps its tabs mounted while one opens.
  const documentLoading =
    activePage === "documents" &&
    route.documentId &&
    !route.packetId &&
    !documentUnavailable &&
    documentController.documentPage.selectedDocument?.job_id !== route.documentId;

  const adminUnavailable = activePage === "admin" && !isApplicationAdmin;

  const documentRouteError = packetUnavailable || documentUnavailable;

  // A route that can't show its page: what to call it, why, its section's icon, and a retry for load failures.
  const routeState =
    activePage === "not-found"
      ? {
          title: "Page not found",
          message: "Check the address, or go back to your workspaces.",
          icon: DocumentIcon,
        }
      : adminUnavailable
        ? {
            title: "Page unavailable",
            message: "This page is not available to your account.",
            icon: AdminIcon,
          }
        : workspaceUnavailable && route.invitationId
          ? invitationEmailMismatch
            ? {
                title: "Invitation for another email",
                message: `This invitation was sent to ${invitationLink.email}, but you're signed in as ${sessionUserEmail}. Sign out, then use ${invitationLink.email} to accept it.`,
                icon: WorkspaceIcon,
                signOut: true,
              }
            : {
                title: "Invitation unavailable",
                message: "This invitation has expired, was cancelled or was already used. Ask whoever invited you to send it again.",
                icon: WorkspaceIcon,
              }
          : workspaceUnavailable
          ? {
              title: "Workspace unavailable",
              message: "This workspace or invitation is unavailable. You may no longer have access.",
              icon: WorkspaceIcon,
            }
          : workspaceResolutionFailed
            ? {
                title: "Couldn't load workspace",
                message: "Couldn't load workspace. Try again.",
                icon: WorkspaceIcon,
                retry: workspaceController.sidebar.onRetryResolution,
              }
            : documentRouteError
              ? documentRouteError === "missing"
                ? {
                    title: "Document unavailable",
                    message: "This document is unavailable. It may have been deleted.",
                    icon: DocumentIcon,
                  }
                : {
                    title: "Couldn't load document",
                    message: "Couldn't load document. Try again.",
                    icon: DocumentIcon,
                    retry: packetUnavailable
                      ? documentController.navigation.retryPacket
                      : documentController.navigation.retry,
                  }
              : templateUnavailable
                ? templateLoad.status === "missing"
                  ? {
                      title: "Template unavailable",
                      message: "This template is unavailable. It may have been deleted.",
                      icon: TemplateIcon,
                    }
                  : {
                      title: "Couldn't load template",
                      message: "Couldn't load template. Try again.",
                      icon: TemplateIcon,
                      retry: templateController.navigation.retry,
                    }
                : null;

  const packetLoading =
    activePage === "documents" &&
    route.packetId &&
    documentController.documentPage.packetPage.packet?.packet_id !== route.packetId;

  const routeLoading =
    !routeState &&
    !route.root &&
    !isAccountPage &&
    (workspaceContext.isWorkspaceContextLoading || templateLoading || documentLoading || packetLoading);

  const showPage = !routeState && !routeLoading;

  // A load failure keeps the page header so its breadcrumbs stay; an unavailable route has no page to head.
  // Without the page, item actions in the header are off, since the selection may be the previous item.
  const showPageHeader =
    (!routeState || Boolean(routeState.retry)) &&
    !["admin", "connected-apps", "evaluations", "costs"].includes(visiblePage);

  const selectedDocument = documentController.documentPage.selectedDocument;

  const selectedDocumentName = documentController.documentPage.selectedPacketId
    ? documentController.documentPage.packetPage.packet?.source_name || "Document"
    : selectedDocument?.source_name || "";

  const workspaceName = workspaceToolbar.workspaceName;
  const templatePage = templateController.templatePage;
  // Until a linked template opens, the editor still holds the previous draft, so it isn't named.
  const templateName = requestedTemplate && (templateLoading || templateUnavailable) ? "" : templatePage.templateName || "";

  // The open template or document, named in the title and the last breadcrumb.
  const pageItem = visiblePage === "templates" ? templateName : visiblePage === "documents" ? selectedDocumentName : "";

  const pageTitle =
    visiblePage === "workspace"
      ? workspaceName || PAGE_TITLES.workspace
      : visiblePage === "templates"
        ? templateName || (requestedTemplate ? PAGE_TITLES.templates : "Create template")
        : selectedDocumentName || PAGE_TITLES.documents;

  // Descriptions only where they add information: a saved template's own description,
  // and what a selected document was extracted with. An open packet always has a line
  // (its document count when no document is selected) so the header keeps one height.
  const openPacket = documentController.documentPage.selectedPacketId
    ? documentController.documentPage.packetPage.packet
    : null;

  const packetDocumentCount = Array.isArray(openPacket?.children) ? openPacket.children.length : 0;

  const pageDescription =
    visiblePage === "templates"
      ? (templatePage.isEditingTemplate && templatePage.templateDescription?.trim()) || ""
      : visiblePage === "documents"
        ? documentController.documentPage.selectedDocumentTemplateName ||
          (openPacket ? `${packetDocumentCount} ${packetDocumentCount === 1 ? "document" : "documents"}` : "")
        : visiblePage === "workspace"
          ? "Your extraction environment, connections and people."
          : "";

  const workspaceCrumb = workspaceName ? { label: workspaceName, href: pagePath("workspace"), onClick: () => setActivePage("workspace") } : null;
  const sectionCrumb = (page) => ({ label: PAGE_TITLES[page], href: pagePath(page), onClick: () => setActivePage(page) });
  const withWorkspace = (...crumbs) => [workspaceCrumb, ...crumbs].filter(Boolean);

  const headerBreadcrumbs =
    visiblePage === "admin"
      ? [sectionCrumb("admin"), { label: "Accounts" }]
      : visiblePage === "templates"
        ? templateName || !requestedTemplate
          ? withWorkspace(sectionCrumb("templates"), { label: pageTitle })
          : withWorkspace({ label: PAGE_TITLES.templates })
        : visiblePage === "documents" && selectedDocumentName
          ? withWorkspace(sectionCrumb("documents"), { label: selectedDocumentName })
          : withWorkspace({ label: visiblePage === "documents" ? PAGE_TITLES.documents : "Overview" });

  // The browser tab title: "{item} · {page} · {workspace} — Studio".
  const documentTitle = routeState
    ? { page: routeState.title }
    : {
        item: visiblePage === "workspace" ? workspaceName : pageItem,
        page: PAGE_TITLES[visiblePage],
        workspace: visiblePage === "workspace" || ACCOUNT_PAGES.has(visiblePage) ? "" : workspaceName,
      };

  // A closing palette keeps the context it was open with (see paletteContextRef).
  if (isPaletteOpen || !paletteContextRef.current)
    paletteContextRef.current = {
      workspaceId,
      workspaceName,
      role: workspaceContext.selectedWorkspaceRole,
      workspaces: acceptedWorkspaces,
      request: workspaceRequest,
      notify: showActionToast,
      navigate,
      confirmNavigation,
      appPath,
      catalog: paletteCatalog.workspaceId === workspaceId ? paletteCatalog.catalog : null,
      catalogStatus: paletteCatalog.workspaceId === workspaceId ? paletteCatalog.status : "loading",
      refreshCatalog: loadCatalog,
      today: utcToday(),
      templateController,
      recentDocuments: documentController.contextList.documents,
      documentStatusCounts: documentController.statusCounts,
      documentCount: documentToolbar.documentCount,
      applyDocumentSearchFilter: documentController.actions.applySearchFilter,
      refreshDocumentList: documentController.contextList.onRetryDocumentList,
      maxSourceFileBytes,
      uploadDocumentEntries: documentController.actions.uploadEntries,
      refreshWorkspaceInvitations: workspaceController.actions.refreshWorkspaceInvitations,
      evaluation,
      modelReady: workspaceModel.ready,
    };

  const paletteContext = paletteContextRef.current;

  return (
    <>
      <DocumentTitle {...documentTitle} />
      <MainLayout
        contentClassName={`studio-main studio-main-${visiblePage}`}
        activePage={visiblePage === "costs" ? "workspace" : visiblePage}
        contentSelection={
          visiblePage === "documents"
            ? packetContentSelection(documentController.documentPage) || documentToolbar.selectedDocumentId
            : visiblePage === "templates"
              ? templateController.toolbar.selectedTemplateId
              : visiblePage === "workspace"
                ? workspaceToolbar.workspaceId
                : visiblePage === "admin"
                  ? String(adminController.selectedUser?.id || "")
                  : ""
        }
        counts={{
          workspace: workspaceContext.availableWorkspaces.length,
          templates: hasApiAccess ? templates.length : 0,
          documents: hasApiAccess ? documentToolbar.documentCount : 0,
        }}
        isUploadDisabled={!hasWorkspaceApiAccess}
        isModelSetupRequired={hasWorkspaceApiAccess && !workspaceModel.ready}
        liveUpdatesPaused={workspaceLiveUpdates.liveUpdatesPaused}
        showAdminNavigation={isApplicationAdmin}
        impersonationSlot={
          isImpersonating ? (
            <Callout
              tone="warning"
              role="status"
              aria-label="Impersonation mode"
              title={`Viewing as ${sessionUserEmail || sessionUserName || "this user"}`}
              action={
                <Button
                  variant="secondary"
                  pending={isStoppingImpersonation}
                  pendingLabel="Stopping…"
                  onClick={handleStopImpersonating}
                >
                  Stop impersonating
                </Button>
              }
            />
          ) : null
        }
        onNavigate={handleSidebarNavigation}
        navigationHref={pagePath}
        onUploadDocument={documentToolbar.onUploadDocument}
        onOpenSearch={togglePalette}
        isSearchDisabled={!canUsePalette}
        profileSlot={
          isImpersonating ? (
            <ProfileMenu ref={profileMenu.panelRef} {...profileMenuProps} />
          ) : (
            <OnboardingTour
              key={sessionUserId}
              userId={sessionUserId}
              ready={hasWorkspaceApiAccess}
              workspaceId={workspaceId}
              workspace={workspaceController.acceptedPage}
              template={templateController.templatePage}
              model={workspaceModel}
              upload={documentController.uploadModal}
              busy={workspaceToolbar.isCreatingWorkspace}
              canCreateWorkspace={workspaceToolbar.canCreateWorkspace}
              workspaceRole={workspaceContext.selectedWorkspaceRole}
              onActiveChange={setIsTourActive}
              returnFocusRef={profileMenu.panelRef}
              renderProfile={(tourAction) => (
                <ProfileMenu ref={profileMenu.panelRef} {...profileMenuProps} tourAction={tourAction} />
              )}
              onStart={() => {
                if (profileMenu.isOpen) profileMenu.onToggle();
                setActivePage("workspace");
                documentController.uploadModal.onClose();
              }}
            />
          )
        }
        contextListLabel={CONTEXT_SIDEBAR_TITLES[visiblePage === "costs" ? "workspace" : visiblePage] || ""}
        contextSidebar={
          visiblePage === "evaluations" || visiblePage === "connected-apps" ? null : visiblePage === "documents" &&
            hasApiAccess ? (
            // The Documents list renders its own sidebar so a selection or search can take the heading's place.
            <DocumentContextList
              {...documentController.contextList}
              title={CONTEXT_SIDEBAR_TITLES.documents}
              workspaceId={workspaceId}
            />
          ) : (
            <ContextSidebar
              title={CONTEXT_SIDEBAR_TITLES[visiblePage === "costs" ? "workspace" : visiblePage]}
              footer={visiblePage === "admin" ? <AdminContextFooter admin={adminController} /> : null}
            >
              {visiblePage === "admin" ? (
                <AdminContextList admin={adminController} />
              ) : !hasApiAccess && ["documents", "templates"].includes(visiblePage) ? (
                <p className="muted">
                  {workspaceContext.isWorkspaceContextLoading
                    ? "Loading…"
                    : "Choose a workspace you can access."}
                </p>
              ) : visiblePage === "templates" ? (
                <TemplateContextList {...templateController.contextList} workspaceId={workspaceId} />
              ) : (
                <WorkspaceContextList {...workspaceController.sidebar} routed />
              )}
            </ContextSidebar>
          )
        }
        modalSlot={
          <>
            <WorkspaceUserActionModal {...workspaceController.userActionModal} />
            {activePage === "templates" ? <TemplateGenerationModal {...templateController.generationModal} /> : null}
            {activePage === "templates" ? <TemplateJsonModal {...templateController.jsonModal} /> : null}
            <DocumentUploadModal {...documentController.uploadModal} />
            {palette.status !== "closed" ? (
              <CommandPalette
                key={palette.key}
                context={paletteContext}
                closing={!isPaletteOpen}
                onRequestClose={requestPaletteClose}
                onClose={() => closePalette(palette.key)}
              />
            ) : null}
          </>
        }
      >
        {showPageHeader ? (
          <WorkspacePageHeader
            activePage={visiblePage}
            label={PAGE_LABELS[visiblePage]}
            breadcrumbs={headerBreadcrumbs}
            title={pageTitle}
            description={pageDescription}
            isWorkspaceInvitationSelected={isWorkspaceInvitationSelected}
            hasApiAccess={hasApiAccess}
            workspaceId={workspaceToolbar.workspaceId}
            workspacePrimaryAction={workspaceToolbar.workspacePrimaryAction}
            isDeletingWorkspace={workspaceToolbar.isDeletingWorkspace}
            canCreateWorkspace={workspaceToolbar.canCreateWorkspace}
            isCreatingWorkspace={workspaceToolbar.isCreatingWorkspace}
            isDeletingTemplate={templateController.toolbar.isDeletingTemplate}
            isDeletingDocument={documentToolbar.isDeletingDocument}
            isExportingDocuments={documentToolbar.isExportingDocuments}
            selectedDocumentId={showPage ? documentToolbar.selectedDocumentId : ""}
            selectedDocumentCount={showPage ? documentToolbar.selectedDocumentCount : 0}
            exportableDocumentCount={documentToolbar.exportableDocumentCount}
            updateTemplateId={showPage ? templateController.toolbar.selectedTemplateId : ""}
            onAutoGenerateTemplate={templateController.toolbar.onAutoGenerateTemplate}
            onCreateTemplate={() => templateController.toolbar.onCreateTemplate({ empty: isTourActive })}
            onCreateWorkspace={workspaceToolbar.onCreateWorkspace}
            onViewCosts={
              hasApiAccess &&
              !isWorkspaceInvitationSelected &&
              ["owner", "admin"].includes(workspaceContext.selectedWorkspaceRole)
                ? () => navigate(appPath({ workspaceId, page: "costs" }))
                : undefined
            }
            onExportDocuments={documentToolbar.onExportDocuments}
            onWorkspacePrimaryAction={workspaceToolbar.onWorkspacePrimaryAction}
            onDeleteTemplate={templateController.toolbar.onDeleteTemplate}
            onOpenJsonModal={templateController.toolbar.onOpenJsonModal}
            onDeleteDocument={documentToolbar.onDeleteDocument}
            canDownloadOriginal={showPage && documentToolbar.canDownloadOriginal}
            isDownloadingOriginal={documentToolbar.isDownloadingOriginal}
            onDownloadOriginal={documentToolbar.onDownloadOriginal}
          />
        ) : null}

        {routeState ? (
          <PageState
            icon={routeState.icon}
            title={routeState.title}
            titleLevel={showPageHeader ? 2 : 1}
            message={routeState.message}
            actions={
              <>
                {routeState.retry ? <Button onClick={routeState.retry}>Try again</Button> : null}
                {routeState.signOut ? (
                  <Button pending={profileMenu.isSigningOut} pendingLabel="Signing out…" onClick={signOutForInvitation}>
                    Sign out
                  </Button>
                ) : null}
                <Button
                  variant={routeState.retry || routeState.signOut ? "secondary" : "primary"}
                  onClick={() =>
                    navigate(
                      appPath({
                        workspaceId: workspaceUnavailable ? "" : workspaceId,
                        page: templateUnavailable ? "templates" : documentRouteError ? "documents" : "workspace",
                      }),
                    )
                  }
                >
                  {templateUnavailable
                    ? "Back to Templates"
                    : documentRouteError
                      ? "Back to Documents"
                      : "Back to Workspaces"}
                </Button>
              </>
            }
          />
        ) : null}
        {routeLoading ? <PageSkeleton /> : null}
        {showPage && visiblePage === "admin" ? (
          <ApplicationAdminPage admin={adminController} breadcrumbs={headerBreadcrumbs} />
        ) : null}

        {showPage && visiblePage === "connected-apps" ? (
          <ConnectedAppsPage key={sessionId} requests={delegationRequests} toast={toast} />
        ) : null}

        {showPage && visiblePage === "costs" ? (
          <WorkspaceCosts
            key={`${sessionUserId}:${workspaceId}`}
            workspaceId={workspaceId}
            workspaceCrumb={workspaceCrumb}
            role={hasApiAccess ? workspaceContext.selectedWorkspaceRole : null}
            request={coreRequest}
            tab={route.costTab}
            onTab={(costTab) => navigate(appPath({ workspaceId, page: "costs", costTab }))}
          />
        ) : null}

        {showPage && visiblePage === "workspace" ? (
          isWorkspaceInvitationSelected && workspaceContext.selectedWorkspaceInvitation ? (
            <WorkspaceInvitationPage {...workspaceController.invitationPage} />
          ) : (
            <AcceptedWorkspacePage
              {...workspaceController.acceptedPage}
              workspaceId={workspaceId}
              workspaceRole={workspaceContext.selectedWorkspaceRole}
              modelConfiguration={workspaceModel}
              sourceRetention={workspaceSourceRetention}
              sourceStorage={workspaceSourceStorage}
              processingSettings={workspaceDocumentProcessing}
              modelConfigurationKey={`${sessionUserId}:${workspaceId}`}
            />
          )
        ) : null}

        {showPage && visiblePage === "templates" ? <TemplatePage {...templateController.templatePage} /> : null}
        {showPage && visiblePage === "evaluations" ? (
          <EvaluationsPage
            evaluation={evaluation}
            toast={toast}
            templates={templates}
            enabled={hasApiAccess}
            onTemplateSaved={templateController.actions.listTemplates}
            maxSourceFileBytes={maxSourceFileBytes}
            suggestedModels={documentController.availableModels}
            workspaceCrumb={workspaceCrumb}
            onOpenWorkspace={() => setActivePage("workspace")}
            modelConfiguration={workspaceModel}
          />
        ) : null}
        {showPage && visiblePage === "documents" ? (
          <>
            <DocumentLifecycleAnnouncer documents={documentController.contextList.documents} />
            <DocumentPage
              {...documentController.documentPage}
              viewingLayout={documentViewingLayout}
              onViewingLayoutChange={setDocumentViewingLayout}
              sourceStorageConfigured={
                sourceStorageConfigured || workspaceSourceRetention.settings?.storage_configured === true
              }
              onImproveTemplate={hasApiAccess ? improveTemplate : undefined}
              onOpenWorkspace={() => setActivePage("workspace")}
            />
          </>
        ) : null}
      </MainLayout>
    </>
  );
}

// Renders nothing; keeps document.title in step with the open page and selection.
function DocumentTitle(parts) {
  useDocumentTitle(parts);

  return null;
}

// Keeps the app frame while the session loads, so the sign-in screen never flashes in.
function AppLoadingShell() {
  return (
    <div className="app-frame">
      <aside className="left-sidebar" aria-hidden="true">
        <div className="sidebar-brand">
          <div className="sidebar-brand-text">
            <p className="eyebrow">Document Extraction</p>
          </div>
        </div>
        <div className="sidebar-spacer" />
      </aside>
      <main className="main-content">
        <LoadingState variant="panel" label="Loading…" />
      </main>
    </div>
  );
}

function AccountPasswordResetRoute({ resetState, onResetComplete, authOptions, createAuthClient, toast }) {
  const [isRequestingNewLink, setIsRequestingNewLink] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const notify = useMemo(() => createNotifier(toast), [toast]);
  const authClient = useMemo(() => createAuthClient(), [createAuthClient]);
  useDocumentTitle({ page: "Reset password" });

  const authProfileController = useAuthProfileController({
    toast,
    authOptions,
    authClient,
    refetchSession: async () => {},
    initialAuthMode: "reset-request",
    hasSession: false,
    sessionUserName: "",
    sessionUserEmail: "",
    busy,
    setBusy,
    onClearWorkspaceScopedTemplates: () => {},
    onClearWorkspaceScopedDocuments: () => {},
    onClearSessionWorkspaceData: () => {},
  });

  if (!authOptions.emailPasswordEnabled || isRequestingNewLink) {
    return <AuthScreen {...authProfileController.authScreen} />;
  }

  if (resetState.token) {
    const unmetPasswordRequirements = unmetAccountPasswordRequirements(newPassword);

    const shouldShowPasswordRequirements = passwordTouched || submitAttempted;

    const hasPasswordMismatch = confirmNewPassword.length > 0 && newPassword !== confirmNewPassword;

    async function submitNewPassword(event) {
      event.preventDefault();
      setSubmitAttempted(true);

      const errors = {
        password: !newPassword.trim()
          ? "Enter a new password."
          : unmetPasswordRequirements.length > 0
            ? "Password doesn't meet all the requirements below."
            : "",
        confirmPassword: !confirmNewPassword.trim()
          ? "Confirm your new password."
          : hasPasswordMismatch
            ? "Passwords do not match."
            : "",
      };

      if (errors.password || errors.confirmPassword) {
        setFieldErrors(errors);
        document.getElementById(errors.password ? "reset-new-password" : "reset-confirm-password")?.focus();
        notify("auth.form", "failure", { message: errors.password || errors.confirmPassword, id: "auth-form" });

        return;
      }

      setFieldErrors({});
      setBusy(true);

      try {
        const result = await authClient.resetPassword({
          newPassword,
          token: resetState.token,
        });

        if (result?.error) {
          throw new Error(result.error.message || "Account password reset failed");
        }

        setNewPassword("");
        setConfirmNewPassword("");
        setPasswordTouched(false);
        setSubmitAttempted(false);
        notify("auth.resetPassword", "success");
        onResetComplete();
      } catch {
        notify("auth.resetPassword", "failure");
      } finally {
        setBusy(false);
      }
    }

    return (
      <>
          <div className="auth-shell">
          <section className="auth-card">
            <div className="auth-header">
              <p className="eyebrow">Document Extraction</p>
              <h1>Studio</h1>
            </div>
            <form className="panel auth-panel" onSubmit={submitNewPassword}>
              <h2>Set new password</h2>
              <div className="row auth-form-grid">
                <Field label="New password" invalid={Boolean(fieldErrors.password)} className="auth-field">
                  <TextInput
                    id="reset-new-password"
                    type="password"
                    value={newPassword}
                    autoComplete="new-password"
                    aria-describedby={
                      shouldShowPasswordRequirements && unmetPasswordRequirements.length > 0
                        ? "reset-password-requirements"
                        : undefined
                    }
                    onChange={(event) => {
                      setNewPassword(event.target.value);
                      setPasswordTouched(true);
                      setFieldErrors((previous) => ({ ...previous, password: "" }));
                    }}
                  />
                </Field>
                <Field label="Confirm new password" invalid={Boolean(fieldErrors.confirmPassword)} className="auth-field">
                  <TextInput
                    id="reset-confirm-password"
                    type="password"
                    value={confirmNewPassword}
                    autoComplete="new-password"
                    onChange={(event) => {
                      setConfirmNewPassword(event.target.value);
                      setFieldErrors((previous) => ({ ...previous, confirmPassword: "" }));
                    }}
                    onBlur={() => {
                      if (confirmNewPassword && hasPasswordMismatch) {
                        setFieldErrors((previous) => ({ ...previous, confirmPassword: "Passwords do not match." }));
                        notify("auth.form", "failure", { message: "Passwords do not match.", id: "auth-form" });
                      }
                    }}
                  />
                </Field>
              </div>
              {shouldShowPasswordRequirements && unmetPasswordRequirements.length > 0 ? (
                <ul id="reset-password-requirements" className="auth-password-requirements">
                  {unmetPasswordRequirements.map((requirement) => (
                    <li key={requirement.id}>{requirement.label}</li>
                  ))}
                </ul>
              ) : null}
              <Button type="submit" className="auth-primary-action" pending={busy} pendingLabel="Setting password…">
                Set new password
              </Button>
            </form>
          </section>
        </div>
      </>
    );
  }

  const isTokenError = resetState.error === "token";

  return (
    <>
      <div className="auth-shell">
        <section className="auth-card">
          <div className="auth-header">
            <p className="eyebrow">Document Extraction</p>
            <h1>Studio</h1>
          </div>
          <div className="panel auth-verification-prompt" role="status">
            <h2>{isTokenError ? "Reset link has expired or is invalid" : "Reset link is missing or invalid"}</h2>
            <p>
              {isTokenError
                ? "This link has expired or was already used."
                : "Request a new link to continue."}
            </p>
            <Button className="auth-primary-action" disabled={busy} onClick={() => setIsRequestingNewLink(true)}>
              Request a new reset link
            </Button>
          </div>
        </section>
      </div>
    </>
  );
}

function getAccountPasswordResetRoute(location) {
  if (location.pathname !== "/reset-password") {
    return null;
  }

  const params = new URLSearchParams(location.search);

  if (params.has("error")) {
    return { error: "token" };
  }

  const token = params.get("token");

  return token ? { token } : { error: "missing-token" };
}

// Each packet tab counts as its own selection so switching tabs fades like opening a document.
// An opening packet keys on the tab it is opening, so the fade runs once rather than again on load.
function packetContentSelection({ selectedPacketId, packetPage }) {
  if (!selectedPacketId) return "";
  const tab = packetPage.isOpeningDocument ? packetPage.pendingDocumentId : packetPage.activeDocumentId;

  return `${selectedPacketId}:${tab || "overview"}`;
}
