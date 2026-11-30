import { createPostgresWorkspaceModelConfigurationStore } from "./workspaceModelConfigurationStore";
import { createPostgresWorkspaceProcessingSettingsStore } from "./workspaceDocumentProcessing";
import { errorResponse } from "./lib/http";
import { startGoProcessor } from "./goProcessor";
import { createLocalEvaluations, EVALUATION_METADATA_BYTES } from "./localEvaluations";
import { createEvaluationDocumentStore } from "./localEvaluationDocumentStore";
import { createLocalRetainedOriginals } from "./localRetainedOriginals";
import { createLocalEvaluationDocuments } from "./localEvaluationDocuments";
import { getModelPreparationSnapshot, initializeModelPreparationBudget } from "./consumer/modelPreparationBudget";
import { closePdfPageOperations, getPdfPageOperationsSnapshot } from "./lib/pdfPageOperations";
import { closePdfInspection, getPdfInspectionSnapshot } from "./lib/sourceFilePageCount";
import { createLocalSourceObjectCleanup } from "./localSourceObjectCleanup";
import { createLocalSourceObjectMover } from "./localSourceObjectMover";
import { createLocalRetainedSourceObjects } from "./localRetainedSourceObjectRouting";
import { sourceObjectDestination } from "./s3SourceObjectStore";
import { createWorkspaceSourceObjectMoveHttp } from "./workspaceSourceObjectMoveHttp";
import { createWorkspaceSourceStorageHttp } from "./workspaceSourceStorageHttp";
import { createLocalApplication } from "./localApplication";
import { localBrowserOrigin, requireInstallationSecrets, publicLocalConfiguration } from "./localConfiguration";
import { readInstallationConfiguration } from "./localInstallationSettings";
import { createLocalAuthRuntime } from "./localAuthRuntime";
import { setLocalAuthRequestPeerAddress } from "./localAuthClientAddress";
import { localDocumentRequestBodyLimit, localDocumentServerBodyLimit } from "./localDocumentBodyLimit";
import { createLocalExtractionQueue, type LocalQueuedExtractionJob } from "./localExtractionQueue";
import { createLocalExtractionRunner } from "./localExtractionRunner";
import { createLocalLiveUpdateHub } from "./localLiveUpdateHub";
import { LOCAL_LIVE_UPDATE_WEBSOCKET_POLICY } from "./localLiveUpdatePolicy";
import { upgradeLocalLiveUpdate } from "./localLiveUpdateUpgrade";
import { registerLocalMemoryPressureListener } from "./localMemoryPressure";
import { createLocalProductAnalytics } from "./localProductAnalytics";
import { createLocalPostgresTelemetry, postgresWorkspaceTelemetryTables } from "./localPostgresTelemetry";
import { bindPostgresWorkspace, createApplicationPostgresPool, erasePostgresWorkspaceRows, listEvaluationCleanupWorkspaces, listPostgresProductWorkspaces, readPostgresApplicationConnectionLimit } from "./postgresConnection";
import { postgresWorkspaceProductTables } from "./postgresWorkspaceProductMigration";
import { createManagedServiceResourceSampler } from "./localManagedServiceResources";
import { createLocalResourceController } from "./localResourceController";
import { createLocalRuntimeFetchHandler, ensureLocalStateDirectories } from "./localRuntime";
import { createLocalRuntimeRequestDrain } from "./localRuntimeRequestDrain";
import { createLocalRuntimeBackgroundWork, createLocalRuntimeShutdown } from "./localRuntimeShutdown";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import { createLocalSourceFileRetention } from "./localSourceFileRetention";
import { createLocalSubmissionAdmission } from "./localSubmissionAdmission";
import { createLocalWorkspaceDeletion } from "./localWorkspaceDeletion";
import { createLocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";
import { createLocalWorkspaceConcurrencyLimits } from "./localWorkspaceConcurrency";

const configuration = await readInstallationConfiguration();

requireInstallationSecrets(configuration);

const s3SourceStorage = configuration.objectStorage;

if (!s3SourceStorage) throw new Error("Installation object storage requires DOCUMENT_EXTRACTION_S3_* settings.");

const {
  assetsDirectory,
  stateDirectory,
  port,
  maxSourceFileBytes,
  maxJsonRequestBytes,
  extractionRetryDelayMs,
  extractionMaxConcurrency,
  extractionMaxBuffered,
  extractionReconcileIntervalMs,
  submissionMaxConcurrency,
  submissionMaxReservedBytes,
  extractionAdaptiveConcurrency,
  extractionMaximumConcurrency,
  localCpuLimitRatio,
  memoryLimits,
  memoryPressureLargeSubmissionBytes,
  localDiskReserveBytes,
  postgresUrl,
  sourceRetentionSweepIntervalMs,
  failedSourceRetentionMs,
  shutdownTimeoutMs,
} = configuration;

const serviceResourceSampler = createManagedServiceResourceSampler(
  configuration.serviceStateDirectory, configuration.managedServices, configuration.serviceReserve,
);

const initialServiceResources = serviceResourceSampler.initial();

const preparationMemoryLimit = (serviceBytes: number) =>
  Math.max(1, Math.min(memoryLimits.preparationMaxBytes, Math.floor((memoryLimits.processLimitBytes - serviceBytes) * 0.9)));

const preparationBudget = initializeModelPreparationBudget(preparationMemoryLimit(initialServiceResources.memoryBytes));

const LONG_RUNNING_SUBMISSION_PATHS = ["/v1/templates/generate", "/v1/templates/assist", "/v1/evaluations/run"];

// Library saves stream one original, so they share upload admission with other submissions.
const SUBMISSION_PATHS = ["/v1/extract", "/v1/evaluations/documents", ...LONG_RUNNING_SUBMISSION_PATHS];

await ensureLocalStateDirectories(stateDirectory);

let runtimeReady = false;

const server = Bun.serve<{ workspaceId: string }>({
  fetch: async (request, bunServer) => {
    if (!runtimeReady) {
      return errorResponse(503, "runtime_starting", "Local Bun Runtime is starting", { "retry-after": "1" });
    }

    setLocalAuthRequestPeerAddress(request, bunServer.requestIP(request)?.address);
    const { pathname } = new URL(request.url);

    if (request.method === "GET" && pathname === "/v1/config") {
      return Response.json(publicLocalConfiguration(configuration), { headers: { "cache-control": "no-store" } });
    }

    // Model-backed requests and browser uploads can outlast Bun's idle timeout.
    if (request.method === "POST" && (pathname === "/mcp" || /^\/v1\/mcp\/(uploads|approvals)\//.test(pathname) || LONG_RUNNING_SUBMISSION_PATHS.includes(pathname))) {
      bunServer.timeout(request, 0);
    }

    if (request.method === "POST" && SUBMISSION_PATHS.includes(pathname)) {
      return localSubmissionAdmission.run(request, () => runtimeFetch(request));
    }

    return localRuntimeRequestDrain.run(async () => {
      if (/^\/v1\/workspaces\/[^/]+\/live$/.test(pathname)) {
        return await upgradeLocalLiveUpdate({
          auth: localAuth.auth,
          request,
          server: bunServer,
          workspaceControl: localAuth.workspaceControl,
        });
      }

      return runtimeFetch(request);
    });
  },
  hostname: configuration.host,
  maxRequestBodySize: Math.max(
    localDocumentServerBodyLimit(maxSourceFileBytes),
    maxSourceFileBytes + EVALUATION_METADATA_BYTES,
    maxJsonRequestBytes,
  ),
  port,
  websocket: {
    ...LOCAL_LIVE_UPDATE_WEBSOCKET_POLICY,
    close: (socket) => {
      if (!runtimeReady) return;
      const workspaceId = socket.data?.workspaceId;

      if (workspaceId) {
        localLiveUpdateHub.unsubscribe({ workspaceId, socket });
      }
    },
    drain: (socket) => {
      localLiveUpdateHub.drain(socket);
    },
    open: (socket) => {
      if (!runtimeReady) return;
      const workspaceId = socket.data?.workspaceId;

      if (workspaceId) {
        localLiveUpdateHub.subscribe({ workspaceId, socket });
      }
    },
    message: (socket) => {
      socket.close(1008, "Workspace live updates are receive-only");
    },
  },
});

const serverOrigin = localBrowserOrigin(configuration.host, server.port!);

if (!postgresUrl) throw new Error("PostgreSQL must be configured before starting the application.");

const postgresPoolMax = await readPostgresApplicationConnectionLimit(postgresUrl, configuration.postgresPoolMax);

const applicationPostgres = createApplicationPostgresPool(postgresUrl, configuration.auth.secret, postgresPoolMax);

const telemetry = applicationPostgres && createLocalPostgresTelemetry(applicationPostgres);

const localAuth = await createLocalAuthRuntime({
  ...configuration.auth,
  baseURL: configuration.auth.baseURL || serverOrigin,
  email: configuration.email,
  pool: applicationPostgres,
  stateDirectory,
  storeMail: telemetry?.captureMail,
});

const sharedModelConfigurationFor = (workspaceId: string) =>
  createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(applicationPostgres, workspaceId));

// The scheduler uses a conservative limit until the first scoped read settles.
const workspaceConcurrencyLimits = createLocalWorkspaceConcurrencyLimits({
  read: async (workspaceId) => (await sharedModelConfigurationFor(workspaceId).get())?.sequential_calls ? 1 : Number.MAX_SAFE_INTEGER,
  onUpdated: () => localExtractionQueue.recheckWorkspaceLimits(),
});

const backgroundWork = createLocalRuntimeBackgroundWork();

const localExtractionQueue = createLocalExtractionQueue({
  maxBuffered: extractionMaxBuffered,
  maxWaiting: configuration.extractionMaxWaiting,
  maxConcurrent: extractionMaxConcurrency,
  getWorkspaceMaxConcurrent: workspaceConcurrencyLimits.get,
  onWorkspaceIdle: (workspaceId) => refillExtraction(workspaceId),
  onCapacityAvailable: () => refillExtraction(),
  trackTransientWork: backgroundWork.track,
});

// Workspaces that may hold queued, retrying or processing work, for periodic reconciliation.
const pendingExtractionWorkspaceIds = new Set<string>();

// Every admission path records its Workspace before the memory queue, which may defer or drop it.
const scheduleExtraction = (job: LocalQueuedExtractionJob) => {
  localExtractionRunner.noteWorkspaceEnqueued(job.workspace_id);

  return localExtractionQueue.schedule(job);
};

const forgetWorkspace = (workspaceId: string) => {
  workspaceConcurrencyLimits.invalidate(workspaceId);
  pendingExtractionWorkspaceIds.delete(workspaceId);
};

const localLiveUpdateHub = createLocalLiveUpdateHub();

const localProductAnalytics = configuration.analyticsEnabled
  ? createLocalProductAnalytics({ stateDirectory, appendWorkspace: telemetry?.appendAnalytics })
  : undefined;

localAuth.invitationEmails.setAnalytics(localProductAnalytics);

const localWorkspaceProductOperations = createLocalWorkspaceProductOperations();

const localProductStoreRegistry = createLocalWorkspaceProductStoreRegistry({ postgres: applicationPostgres });

const evaluationStoreFor = (workspaceId: string) => createEvaluationDocumentStore(bindPostgresWorkspace(applicationPostgres, workspaceId));

const localOriginals = createLocalRetainedOriginals({ productStoreRegistry: localProductStoreRegistry, evaluationStoreFor });

const sourceObjectManifest = localAuth.sourceObjectManifest;

const sourceNamespace = await sourceObjectManifest.namespace();

const localSourceFiles = createInstallationSourceFiles({
  stateDirectory,
  configuration: s3SourceStorage,
  namespace: sourceNamespace,
});

const localResourceController = createLocalResourceController({
  adaptive: extractionAdaptiveConcurrency,
  cpuLimitRatio: localCpuLimitRatio,
  diskReserveBytes: localDiskReserveBytes,
  evictIdleStores: localProductStoreRegistry.evictIdleStores,
  getQueueSnapshot: localExtractionQueue.snapshot,
  initialPermits: extractionMaxConcurrency,
  maximumPermits: extractionMaximumConcurrency,
  memoryLimitRatio: memoryLimits.memoryLimitRatio,
  memoryPressureLargeSubmissionBytes,
  setPermits: localExtractionQueue.setMaxConcurrent,
  serviceResources: { initial: initialServiceResources, sample: serviceResourceSampler.sample },
  onServiceMemoryChanged: (bytes) => preparationBudget.setMaxBytes(preparationMemoryLimit(bytes)),
  stateDirectory,
  totalMemoryBytes: memoryLimits.totalMemoryBytes,
});

const removeMemoryPressureListener = registerLocalMemoryPressureListener({
  onPressure: localResourceController.handleMemoryPressure,
});

const localSubmissionAdmission = createLocalSubmissionAdmission({
  canReserve: localResourceController.canReserveSubmission,
  maxConcurrent: submissionMaxConcurrency,
  maxReservedBytes: submissionMaxReservedBytes,
  unknownRequestBytes: Math.max(
    localDocumentRequestBodyLimit(maxSourceFileBytes),
    maxSourceFileBytes + EVALUATION_METADATA_BYTES,
  ),
});

const localRuntimeRequestDrain = createLocalRuntimeRequestDrain();

const sourceStorageDestinations = localAuth.sourceStorageDestinations;

// An illegal destination change is a configuration error, unlike a storage outage: refuse to start.
await sourceObjectManifest.assertDestination(sourceObjectDestination(s3SourceStorage), { fixed: true });

// Routing is needed whenever any bucket can hold originals: the installation's, or one a Workspace saved
// earlier and whose objects are still readable even after Workspace storage is turned off.
const retainedSourceObjects = createLocalRetainedSourceObjects({
  manifest: sourceObjectManifest,
  destinations: sourceStorageDestinations,
  installation: s3SourceStorage,
  installationObjectStore: localSourceFiles.objects,
  namespace: sourceNamespace,
  overridesEnabled: configuration.sourceStorage.workspaceOverridesEnabled,
});

const sourceObjectCleanup = createLocalSourceObjectCleanup({
  manifest: sourceObjectManifest,
  storeFor: retainedSourceObjects.storeFor,
  destinations: sourceStorageDestinations,
  heldDestinations: retainedSourceObjects.heldDestinations,
  productStoreRegistry: localProductStoreRegistry,
  evaluationStoreFor,
  workspaceControl: localAuth.workspaceControl,
});

const sourceObjectMover = createLocalSourceObjectMover({
  manifest: sourceObjectManifest,
  moves: localAuth.sourceObjectMoves,
  sourceObjects: retainedSourceObjects,
  sourceFileStore: localSourceFiles,
  originals: localOriginals,
  workspaceControl: localAuth.workspaceControl,
});

const workspaceSourceStorageHttp = createWorkspaceSourceStorageHttp({
  workspaceControl: localAuth.workspaceControl,
  destinations: sourceStorageDestinations,
  manifest: sourceObjectManifest,
  installationProvider: configuration.sourceStorage.provider,
  overridesEnabled: configuration.sourceStorage.workspaceOverridesEnabled,
  moves: createWorkspaceSourceObjectMoveHttp({
    moves: localAuth.sourceObjectMoves,
    manifest: sourceObjectManifest,
    destinations: sourceStorageDestinations,
    sourceObjects: retainedSourceObjects,
    installation: s3SourceStorage,
    originals: localOriginals,
    onStarted: () => runRecurringWork("Original move", sourceObjectMover.run),
  }),
});

const localSourceFileRetention = createLocalSourceFileRetention({
  listCleanupWorkspaces: () => listPostgresProductWorkspaces(postgresUrl, "source-cleanup"),
  failedSourceRetentionMs,
  productStoreRegistry: localProductStoreRegistry,
  releaseRetainedObject: ({ objectKey }) => sourceObjectManifest.markDeleting({ objectKey }),
  sourceFileStore: localSourceFiles,
  workspaceControl: localAuth.workspaceControl,
});

const localWorkspaceDeletion = createLocalWorkspaceDeletion({
  eraseWorkspaceProductData: async (workspaceId) => {
    await localProductAnalytics?.flush();
    await erasePostgresWorkspaceRows(postgresUrl, workspaceId, [
      ...postgresWorkspaceTelemetryTables,
      ...postgresWorkspaceProductTables,
    ]);
  },
  sourceFileStore: localSourceFiles,
  workspaceControl: localAuth.workspaceControl,
  workspaceProductOperations: localWorkspaceProductOperations,
  productStoreRegistry: localProductStoreRegistry,
  sourceObjectManifest,
  sourceStorageDestinations,
  onWorkspaceAccessRevoked: (event) => {
    workspaceConcurrencyLimits.invalidate(event.workspaceId);
    localLiveUpdateHub.broadcastWorkspaceContextInvalidation(event);
  },
  onWorkspaceErased: forgetWorkspace,
});

const runRecurringWork = (description: string, work: () => Promise<void>) => {
  void backgroundWork.track(work().catch((error) => {
    console.error(`${description} failed`, error);
  }));
};

runRecurringWork("Workspace erasure", localWorkspaceDeletion.reconcileInterruptedDeletions);

const workspaceErasureTimer = setInterval(() => {
  runRecurringWork("Workspace erasure", localWorkspaceDeletion.reconcileInterruptedDeletions);
}, 30_000);

const goProcessor = await startGoProcessor(configuration.goProcessor, {
  productAnalytics: localProductAnalytics,
  stateDirectory,
  sourceFiles: localSourceFiles,
  sourceObjects: retainedSourceObjects,
  timeoutMs: configuration.modelGatewayRequestTimeoutMs,
  retryDelayMs: extractionRetryDelayMs,
  schedule: scheduleExtraction,
  notify: localLiveUpdateHub.broadcastJob,
  observes: localLiveUpdateHub.observes,
  completed: () => localResourceController.recordCompletedJob(),
  outcome: localResourceController.recordGatewayOutcome,
  trackCallback: backgroundWork.track,
});

const localExtractionRunner = createLocalExtractionRunner({
  execute: goProcessor.run,
  listRecoveryWorkspaces: () => listPostgresProductWorkspaces(postgresUrl, "extraction"),
  pendingWorkspaceIds: pendingExtractionWorkspaceIds,
  scheduleJob: localExtractionQueue.schedule,
  workspaceControl: localAuth.workspaceControl,
  workspaceProductOperations: localWorkspaceProductOperations,
  productStoreRegistry: localProductStoreRegistry,
});

localExtractionQueue.subscribe((job, capacity) => localExtractionRunner.run(job, capacity));

function refillExtraction(workspaceId?: string): Promise<void> {
  if (!localExtractionQueue.snapshot().accepting) return Promise.resolve();

  return backgroundWork.track(localExtractionRunner.recover(workspaceId));
}


// Retirement can write Workspace model configuration directly.
workspaceConcurrencyLimits.clear();

await localExtractionRunner.recover();

localResourceController.start();


const localEvaluationDocuments = createLocalEvaluationDocuments({
  auth: localAuth.auth,
  workspaceControl: localAuth.workspaceControl,
  storeFor: evaluationStoreFor,
  listCleanupWorkspaces: () => listEvaluationCleanupWorkspaces(postgresUrl),
  operations: localWorkspaceProductOperations,
  sourceFileStore: localSourceFiles,
  sourceStorage: configuration.sourceStorage,
  sourceStorageDestinations,
  sourceObjects: retainedSourceObjects,
  stateDirectory,
  liveUpdateHub: localLiveUpdateHub,
  maxSourceFileBytes,
});

runRecurringWork("Local Source retention sweep", localSourceFileRetention.run);

runRecurringWork("Evaluation library cleanup", localEvaluationDocuments.sweep);

runRecurringWork("Source staging cleanup", localSourceFiles.sweepStaging);

const extractionReconcileTimer = setInterval(() => {
  runRecurringWork("Local extraction reconciliation", localExtractionRunner.recover);
}, extractionReconcileIntervalMs);

const sourceRetentionTimer = setInterval(() => {
  runRecurringWork("Local Source retention sweep", localSourceFileRetention.run);
  runRecurringWork("Evaluation library cleanup", localEvaluationDocuments.sweep);
  runRecurringWork("Source staging cleanup", localSourceFiles.sweepStaging);
}, sourceRetentionSweepIntervalMs);

// Remote cleanup runs in the background and never blocks startup, uploads or deletion responses.
runRecurringWork("Retained object cleanup", sourceObjectCleanup.run);

const sourceObjectCleanupTimer = setInterval(() => {
  runRecurringWork("Retained object cleanup", sourceObjectCleanup.run);
}, 60_000);

// Moves resume after a restart; the first sweep also settles originals a crash left half-moved.
runRecurringWork("Original move", sourceObjectMover.run);

const sourceObjectMoveTimer = setInterval(() => {
  runRecurringWork("Original move", sourceObjectMover.run);
}, 5_000);

const localEvaluations = createLocalEvaluations({
  auth: localAuth.auth,
  workspaceControl: localAuth.workspaceControl,
  productStoreRegistry: localProductStoreRegistry,
  stateDirectory,
  queue: localExtractionQueue,
  maxSourceFileBytes,
  requestTimeoutMs: configuration.modelGatewayRequestTimeoutMs,
  retryDelayMs: extractionRetryDelayMs,
  onGatewayOutcome: localResourceController.recordGatewayOutcome,
  libraryDocuments: localEvaluationDocuments.sources,
  sourceStaging: localSourceFiles.staging,
});

const application = createLocalApplication({
  readSharedProcessingSettings: (workspaceId) =>
    createPostgresWorkspaceProcessingSettingsStore(bindPostgresWorkspace(applicationPostgres, workspaceId)).getDocumentProcessingSettings(),
  submissionAdmission: localSubmissionAdmission,
  evaluationDocuments: localEvaluationDocuments,
  evaluations: localEvaluations,
  modelGatewayRequestTimeoutMs: configuration.modelGatewayRequestTimeoutMs,
  auth: localAuth.auth,
  diagnostics: async () => {
    const snapshot = {
      goProcessor: await goProcessor.diagnostics().catch(() => ({})),
      admission: localSubmissionAdmission.snapshot(),
      extractionQueue: localExtractionQueue.snapshot(),
      modelPreparation: getModelPreparationSnapshot(),
      pdfInspection: getPdfInspectionSnapshot(),
      pdfPageOperations: getPdfPageOperationsSnapshot(),
      liveUpdates: {
        ...localLiveUpdateHub.diagnostics(),
        runtimePendingWebSockets: server.pendingWebSockets,
      },
      productStores: localProductStoreRegistry.diagnostics(),
      resources: localResourceController.snapshot(),
      runtime: {
        documentProcessor: "go",
        bunRevision: Bun.revision,
        bunVersion: Bun.version,
        nodeVersion: process.versions.node,
      },
      sourceRetention: localSourceFileRetention.snapshot(),
      evaluationDocuments: localEvaluationDocuments.snapshot(),
    };

    return { ...snapshot, retainedObjects: await sourceObjectCleanup.snapshot() };
  },
  liveUpdateHub: localLiveUpdateHub,
  maxSourceFileBytes,
  maxJsonRequestBytes,
  onWorkspaceModelConfigurationChanged: (workspaceId) => {
    workspaceConcurrencyLimits.invalidate(workspaceId);
    localExtractionQueue.recheckWorkspaceLimits();
  },
  productAnalytics: localProductAnalytics,
  scheduleQueuedJob: scheduleExtraction,
  sourceFileStore: localSourceFiles,
  sourceStorage: configuration.sourceStorage,
  sourceStorageDestinations,
  sourceStorageControl: workspaceSourceStorageHttp,
  sourceObjects: retainedSourceObjects,
  stateDirectory,
  workspaceControl: localAuth.workspaceControl,
  invitationEmails: localAuth.invitationEmails,
  workspaceDeletion: localWorkspaceDeletion,
  workspaceProductOperations: localWorkspaceProductOperations,
  productStoreRegistry: localProductStoreRegistry,
});

runRecurringWork("MCP maintenance", application.maintainMcp);

const mcpMaintenanceTimer = setInterval(() => {
  runRecurringWork("MCP maintenance", application.maintainMcp);
}, 60_000);

const runtimeFetch = createLocalRuntimeFetchHandler({
  api: application,
  assetsDirectory,
});

runtimeReady = true;

console.log(`LOCAL_RUNTIME_READY ${JSON.stringify({ origin: serverOrigin })}`);

const runtimeShutdown = createLocalRuntimeShutdown({
  backgroundWork,
  closeAdmission: async () => {
    localEvaluations.close();
    const admissionClosed = localSubmissionAdmission.close();
    const requestsClosed = localRuntimeRequestDrain.close();
    await Promise.all([admissionClosed, requestsClosed]);
  },
  closeAuth: async () => {
    await applicationPostgres.end();
  },
  closePdfPools: async () => {
    await Promise.all([closePdfPageOperations(), closePdfInspection()]);
  },
  closeProductStores: localProductStoreRegistry.closeAll,
  closeQueue: async () => {
    await localExtractionQueue.close();
    await goProcessor.close();
  },
  flushAnalytics: () => localProductAnalytics?.flush() ?? Promise.resolve(),
  forceAfterMs: shutdownTimeoutMs,
  stopRecurringWork: () => {
    clearInterval(extractionReconcileTimer);
    clearInterval(sourceRetentionTimer);

    clearInterval(mcpMaintenanceTimer);
    clearInterval(workspaceErasureTimer);
    clearInterval(sourceObjectCleanupTimer);
    clearInterval(sourceObjectMoveTimer);
    removeMemoryPressureListener();
    localResourceController.stop();
  },
  stopServer: (force) => {
    if (force) localLiveUpdateHub.closeAll();

    return server.stop(force);
  },
});

let shutdownObserved = false;

const requestShutdown = () => {
  const completion = runtimeShutdown.request();

  if (shutdownObserved) return;
  shutdownObserved = true;
  console.log("Stopping Local Bun Runtime; finishing active work (Ctrl+C again to force).");
  void completion.then(
    () => {
      console.log("Local Bun Runtime stopped.");
      // Bun's --watch keeps the event loop alive after the server and stores close.
      process.exit(process.exitCode ?? 0);
    },
    (error) => {
      console.error("Local Bun Runtime shutdown failed", error);
      process.exit(1);
    },
  );
};

process.on("SIGINT", requestShutdown);

process.on("SIGTERM", requestShutdown);

process.once("beforeExit", requestShutdown);
