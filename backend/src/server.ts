import { localMachineAddress } from "./machineAddresses";
import { reconcileManagedPostgresAccess } from "./managedPostgresAccess";
import { renewServiceCertificates } from "./managedServiceCertificates";
import { createServicesTrustSync, registerWithServicesTrust } from "./managedServiceCaRotation";
import { readInstallationRestoreState } from "./installationRestoreState";
import { reloadManagedPostgres } from "./localManagedServiceResources";
import {
  confirmMachineRelocation, installationMachineId, prepareMachineRelocation, restartRelocatedMachine,
} from "./installationRelocation";
import { deleteDeferredInstallationObjects, protectInstallationObjectDelete, queueInstallationObjectDeletes } from "./postgresInstallationObjects";
import { startInstallationEvents } from "./installationEvents";
import { expirePostgresRateLimits } from "./postgresRateLimits";
import { createLocalWorkspaceConcurrencyLimits } from "./localWorkspaceConcurrency";
import { createPostgresWorkspaceModelConfigurationStore } from "./workspaceModelConfigurationStore";
import type { RunScheduledItem } from "./scheduledTaskItem";
import { startLocalDeletionWorker } from "./localDeletionWorker";
import { createPostgresDeletionJobs } from "./postgresDeletionJobs";
import { sweepPostgresCostUpdates } from "./postgresCostProjection";
import { createPostgresMachineRegistry, type MachineReadiness } from "./postgresMachineRegistry";
import { startLocalScheduledTasks } from "./localScheduledTasks";
import { scheduledInstallationExport } from "./localScheduledExport";
import { createPostgresWorkspaceProcessingSettingsStore } from "./workspaceDocumentProcessing";
import { errorResponse } from "./lib/http";
import { startGoProcessor } from "./goProcessor";
import { createPostgresEvaluationActions, expirePostgresEvaluationActions } from "./postgresEvaluationActions";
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
import { createS3SourceObjectStore, probeS3SourceStorage, sourceObjectDestination } from "./s3SourceObjectStore";
import { createWorkspaceSourceObjectMoveHttp } from "./workspaceSourceObjectMoveHttp";
import { createWorkspaceSourceStorageHttp } from "./workspaceSourceStorageHttp";
import { createLocalApplication } from "./localApplication";
import { localBrowserOrigin, requireInstallationSecrets, publicLocalConfiguration, type S3SourceStorageConfiguration } from "./localConfiguration";
import { loadInstallationConfiguration, readInstallationConfiguration } from "./localInstallationSettings";
import { createLocalAuthRuntime } from "./localAuthRuntime";
import { setLocalAuthRequestPeerAddress } from "./localAuthClientAddress";
import { localDocumentRequestBodyLimit, localDocumentServerBodyLimit } from "./localDocumentBodyLimit";
import { createLocalExtractionQueue, type LocalQueuedExtractionJob } from "./localExtractionQueue";
import { createPostgresProcessingLeases } from "./postgresProcessingLeases";
import { createLocalExtractionRunner } from "./localExtractionRunner";
import { createLocalLiveUpdateHub } from "./localLiveUpdateHub";
import { LOCAL_LIVE_UPDATE_WEBSOCKET_POLICY } from "./localLiveUpdatePolicy";
import { upgradeLocalLiveUpdate } from "./localLiveUpdateUpgrade";
import { registerLocalMemoryPressureListener } from "./localMemoryPressure";
import { createLocalProductAnalytics } from "./localProductAnalytics";
import { createLocalPostgresTelemetry } from "./localPostgresTelemetry";
import { erasePostgresWorkspaceData } from "./localWorkspacePostgresErasure";
import { assertInstallationRestoreReady, bindPostgresWorkspace, createApplicationPostgresPool, createPostgresMaintenanceDatabase, listEvaluationCleanupWorkspaces, listPostgresProductWorkspaces, postgresDatabase, postgresMachineUrl, readPostgresApplicationConnectionLimit, recoverAbandonedInstallationMaintenance } from "./postgresConnection";
import { protectInstallationSourcePublication } from "./postgresSourcePublications";
import { createManagedServiceResourceSampler } from "./localManagedServiceResources";
import { createLocalResourceController } from "./localResourceController";
import { startLocalScalingMetrics } from "./localScalingMetrics";
import { createLocalRuntimeFetchHandler, ensureLocalStateDirectories, isApiPath } from "./localRuntime";
import { createLocalRuntimeRequestDrain } from "./localRuntimeRequestDrain";
import { createLocalRuntimeBackgroundWork, createLocalRuntimeShutdown } from "./localRuntimeShutdown";
import { createInstallationSourceFiles } from "./installationSourceFiles";
import { createLocalSourceFileRetention } from "./localSourceFileRetention";
import { createLocalSubmissionAdmission } from "./localSubmissionAdmission";
import { createLocalWorkspaceDeletion } from "./localWorkspaceDeletion";
import { createLocalWorkspaceProductOperations } from "./localWorkspaceProductOperations";
import { createLocalWorkspaceProductStoreRegistry } from "./localWorkspaceProductStoreRegistry";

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
  coordination,
  submissionMaxConcurrency,
  submissionMaxReservedBytes,
  extractionAdaptiveConcurrency,
  extractionMaximumConcurrency,
  localCpuLimitRatio,
  memoryLimits,
  memoryPressureLargeSubmissionBytes,
  localDiskReserveBytes,
  postgresUrl: configuredPostgresUrl,
  sourceRetentionSweepIntervalMs,
  drainTimeoutMs,
} = configuration;

if (!configuredPostgresUrl) throw new Error("PostgreSQL must be configured before starting the application.");

if ((await readInstallationRestoreState(stateDirectory))?.phase === "pending") {
  throw new Error("Installation restore is incomplete. Rerun the installer with the same --restore archive and directories.");
}

const configFile = configuration.installationConfigFile;

const machineId = await installationMachineId(configFile, configuration.machineId);

const postgresUrl = postgresMachineUrl(configuredPostgresUrl, machineId);

const maintenancePostgres = createPostgresMaintenanceDatabase(postgresUrl, { runtime: true });

try {
  await assertInstallationRestoreReady(maintenancePostgres.db);
} catch (error) {
  await maintenancePostgres.close();
  throw error;
}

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

let machineState: MachineReadiness | null = null;

let shutdownObserved = false;

let relocating = false;

const maintenanceRetryHeaders = { "retry-after": "15", "cache-control": "no-store" };

const localRuntimeRequestDrain = createLocalRuntimeRequestDrain();

function allowsMaintenanceRequest(method: string, pathname: string) {
  if (pathname === "/api/auth/get-session") return method === "GET";

  // Better Auth callbacks and MCP Source downloads can write even on GET.
  if (!pathname.startsWith("/v1/") || pathname.startsWith("/v1/mcp/sources/")) return false;

  if (method === "POST") return pathname === "/v1/jobs/search" || pathname === "/v1/jobs/export";

  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

const server = Bun.serve<{ workspaceId: string }>({
  fetch: (request, bunServer) => {
    const { pathname } = new URL(request.url);
    const api = isApiPath(pathname);
    const health = pathname === "/v1/health";
    const readiness = pathname === "/v1/ready" && ["GET", "HEAD", "OPTIONS"].includes(request.method);

    if (pathname === "/metrics") return new Response(null, { status: 404 });

    if (!runtimeReady) {
      return errorResponse(503, "runtime_starting", "Local Bun Runtime is starting", { "retry-after": "1" });
    }

    if (api && shutdownObserved && !health) return errorResponse(503, "machine_unavailable", "This machine is unavailable", maintenanceRetryHeaders);

    return localRuntimeRequestDrain.run(async (allowMaintenance) => {
      setLocalAuthRequestPeerAddress(request, bunServer.requestIP(request)?.address);

      const state = api ? machineState : null;
      const maintenance = state?.maintenance ?? false;

      if (api) {
        if (!state?.registered) return errorResponse(503, "machine_unavailable", "This machine is unavailable", maintenanceRetryHeaders);

        if (!state.release_supported) return errorResponse(503, "release_mismatch", "Update this machine", maintenanceRetryHeaders);

      }

      if (readiness) {
        if (maintenance) return errorResponse(503, "maintenance", "Installation maintenance is in progress", maintenanceRetryHeaders);

        if (state?.draining) return errorResponse(503, "machine_unavailable", "This machine is unavailable", maintenanceRetryHeaders);

        return Response.json({ ready: true }, { headers: { "cache-control": "no-store" } });
      }

      if (request.method === "GET" && pathname === "/v1/config") {
        return Response.json(
          { ...publicLocalConfiguration(configuration), maintenance },
          { headers: { "cache-control": "no-store" } },
        );
      }

      if (maintenance && api) {
        if (!allowsMaintenanceRequest(request.method, pathname)) {
          return errorResponse(503, "maintenance", "Installation maintenance is in progress", maintenanceRetryHeaders);
        }

        allowMaintenance();
      }

      // Model-backed requests and browser uploads can outlast Bun's idle timeout.
      if (request.method === "POST" && (pathname === "/mcp" || /^\/v1\/mcp\/(uploads|approvals)\//.test(pathname) || LONG_RUNNING_SUBMISSION_PATHS.includes(pathname))) {
        bunServer.timeout(request, 0);
      }

      if (request.method === "POST" && SUBMISSION_PATHS.includes(pathname)) {
        return localSubmissionAdmission.run(request, () => runtimeFetch(request));
      }

      if (/^\/v1\/workspaces\/[^/]+\/live$/.test(pathname)) {
        return upgradeLocalLiveUpdate({
          auth: localAuth.auth,
          request,
          server: bunServer,
          workspaceControl: localAuth.workspaceControl,
        });
      }

      return runtimeFetch(request, maintenance);
    }, api && !health);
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

const listeningPort = server.port!;

const serverOrigin = localBrowserOrigin(configuration.host, listeningPort);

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

const backgroundWork = createLocalRuntimeBackgroundWork();

// Keep the local limit shared with transient Evaluation work. Durable claims also
// enforce it in PostgreSQL across all machines.
const workspaceConcurrencyLimits = createLocalWorkspaceConcurrencyLimits({
  read: async (workspaceId) => {
    const model = createPostgresWorkspaceModelConfigurationStore(bindPostgresWorkspace(applicationPostgres, workspaceId));

    return (await model.get())?.sequential_calls ? 1 : Number.MAX_SAFE_INTEGER;
  },
  onUpdated: () => localExtractionQueue.recheckWorkspaceLimits(),
});

const localExtractionQueue = createLocalExtractionQueue({
  maxBuffered: extractionMaxBuffered,
  maxWaiting: configuration.extractionMaxWaiting,
  maxConcurrent: extractionMaxConcurrency,
  getWorkspaceMaxConcurrent: workspaceConcurrencyLimits.get,
  onProcessingCapacity: () => wakeExtraction(),
  trackTransientWork: backgroundWork.track,
});

let wakeExtraction = () => {};

const scheduleExtraction = (_job: LocalQueuedExtractionJob) => localExtractionRunner.notify();

const machineRegistry = createPostgresMachineRegistry(maintenancePostgres.db);

const usesServicesCa = configuration.joinedManagedPostgres || configuration.joinedManagedObjects ||
  (configuration.machineAddress !== undefined && configuration.managedServices.length > 0);

const syncServicesTrust = usesServicesCa
  ? createServicesTrustSync(maintenancePostgres.db, configuration, machineId)
  : undefined;

let readinessRefresh = Promise.resolve();

function refreshMachineState() {
  const refresh = readinessRefresh.then(async () => {
    try {
      machineState = await machineRegistry.readiness(machineId, coordination.release);

      if (!machineState) console.warn("Installation readiness row is unavailable");
    } catch (error) {
      machineState = null;
      console.warn("Could not refresh installation readiness", error);
    }

    return machineState;
  });

  readinessRefresh = refresh.then(() => {});

  return refresh;
}

const localLiveUpdateHub = createLocalLiveUpdateHub();

const localProductAnalytics = configuration.analyticsEnabled
  ? createLocalProductAnalytics({ stateDirectory, appendWorkspace: telemetry?.appendAnalytics })
  : undefined;

localAuth.invitationEmails.setAnalytics(localProductAnalytics);

const localWorkspaceProductOperations = createLocalWorkspaceProductOperations({ waitForLocalDrain: false });

const localProductStoreRegistry = createLocalWorkspaceProductStoreRegistry({ postgres: applicationPostgres });

const evaluationStoreFor = (workspaceId: string) => createEvaluationDocumentStore(bindPostgresWorkspace(applicationPostgres, workspaceId));

const localOriginals = createLocalRetainedOriginals({ productStoreRegistry: localProductStoreRegistry, evaluationStoreFor });

const sourceObjectManifest = localAuth.sourceObjectManifest;

const sourceNamespace = await sourceObjectManifest.namespace();

const localSourceFiles = createInstallationSourceFiles({
  stateDirectory,
  configuration: s3SourceStorage,
  namespace: sourceNamespace,
  useLegacyStaging: () => machineState?.legacy_staging_required ?? true,
  protectPublication: (workspaceId, key, put) => protectInstallationSourcePublication(applicationPostgres, workspaceId, key, put),
  protectDelete: (key, remove) => protectInstallationObjectDelete(maintenancePostgres.db, key, remove),
  queueDeletes: (keys) => queueInstallationObjectDeletes(maintenancePostgres.db, keys),
});

await localSourceFiles.clearCache();

const localResourceController = createLocalResourceController({
  adaptive: extractionAdaptiveConcurrency,
  cpuLimitRatio: localCpuLimitRatio,
  diskReserveBytes: localDiskReserveBytes,
  evictIdleStores: localProductStoreRegistry.evictIdleStores,
  getQueueSnapshot: localExtractionQueue.snapshot,
  hasDurableBacklog: () => localExtractionRunner.mayHaveBacklog(),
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

const sourceStorageDestinations = localAuth.sourceStorageDestinations;

function withManagedObjectTrust(candidate: S3SourceStorageConfiguration) {
  if (s3SourceStorage?.caFile && candidate.endpoint === s3SourceStorage.endpoint)
    return { ...candidate, caFile: s3SourceStorage.caFile };

  return candidate;
}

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
  overridesEnabled: () => configuration.sourceStorage.workspaceOverridesEnabled,
  createStore: (storage) => createS3SourceObjectStore(withManagedObjectTrust(storage)),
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
  overridesEnabled: () => configuration.sourceStorage.workspaceOverridesEnabled,
  probe: (storage) => probeS3SourceStorage(withManagedObjectTrust(storage)),
  moves: createWorkspaceSourceObjectMoveHttp({
    moves: localAuth.sourceObjectMoves,
    manifest: sourceObjectManifest,
    destinations: sourceStorageDestinations,
    sourceObjects: retainedSourceObjects,
    installation: s3SourceStorage,
    originals: localOriginals,
    onStarted: () => {
      void scheduledTasks.wake("original-moves").catch((error) => console.warn("Could not wake original moves", error));
    },
  }),
});

let failedSourceRetentionMs = configuration.failedSourceRetentionMs;

const reloadInstallationSettings = async () => {
  const settings = await loadInstallationConfiguration(applicationPostgres);
  failedSourceRetentionMs = settings.failedSourceRetentionMs;
  // Request handlers and retained object routing share this live policy.
  Object.assign(configuration.sourceStorage, settings.sourceStorage);
};

const localSourceFileRetention = createLocalSourceFileRetention({
  listCleanupWorkspaces: () => listPostgresProductWorkspaces(postgresUrl, "source-cleanup"),
  failedSourceRetentionMs: () => failedSourceRetentionMs,
  productStoreRegistry: localProductStoreRegistry,
  releaseRetainedObject: ({ objectKey }) => sourceObjectManifest.markDeleting({ objectKey }),
  sourceFileStore: localSourceFiles,
  workspaceControl: localAuth.workspaceControl,
});

const localWorkspaceDeletion = createLocalWorkspaceDeletion({
  durable: { pool: applicationPostgres, wake: () => deletionWorker.wake() },
  eraseWorkspaceData: async (workspaceId, lease) => {
    await localProductAnalytics?.flush();
    await erasePostgresWorkspaceData(postgresUrl, workspaceId, lease);
  },
  hasPendingSourceObjects: async (workspaceId) => {
    const pending = await sourceObjectManifest.hasWorkspaceObjects(workspaceId);

    if (pending) {
      void scheduledTasks.wake("retained-objects").catch((error) => console.warn("Could not wake retained object cleanup", error));
    }

    return pending;
  },
  sourceFileStore: localSourceFiles,
  workspaceControl: localAuth.workspaceControl,
  workspaceProductOperations: localWorkspaceProductOperations,
  productStoreRegistry: localProductStoreRegistry,
  sourceObjectManifest,
  sourceStorageDestinations,
});

const deletionWorker = startLocalDeletionWorker({
  jobs: createPostgresDeletionJobs(maintenancePostgres.db, machineId, coordination.leaseMs),
  workspaceDeletion: localWorkspaceDeletion,
  workspaceControl: localAuth.workspaceControl,
  registry: localProductStoreRegistry,
  operations: localWorkspaceProductOperations,
  pollMs: coordination.pollMs,
  renewalMs: coordination.renewalMs,
  onDocumentDeleted: () => {
    void scheduledTasks.wake("source-retention").catch((error) => console.warn("Could not wake Source retention", error));
  },
});

const goProcessor = await startGoProcessor(configuration.goProcessor, {
  productAnalytics: localProductAnalytics,
  stateDirectory,
  sourceFiles: localSourceFiles,
  sourceObjects: retainedSourceObjects,
  timeoutMs: configuration.modelGatewayRequestTimeoutMs,
  retryDelayMs: extractionRetryDelayMs,
  schedule: scheduleExtraction,
  notify: () => {},
  observes: () => false,
  completed: () => localResourceController.recordCompletedJob(),
  outcome: localResourceController.recordGatewayOutcome,
  trackCallback: backgroundWork.track,
});

const processingLeases = createPostgresProcessingLeases(
  maintenancePostgres.db, machineId, coordination.leaseMs, postgresDatabase(applicationPostgres),
);

const localExtractionRunner = createLocalExtractionRunner({
  execute: goProcessor.run,
  queue: localExtractionQueue,
  leases: processingLeases,
  productStoreRegistry: localProductStoreRegistry,
  operations: localWorkspaceProductOperations,
  maxWaiting: configuration.extractionMaxWaiting,
  pollMs: coordination.pollMs,
  renewalMs: coordination.renewalMs,
});

wakeExtraction = localExtractionRunner.wake;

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
  maxSourceFileBytes,
});

const localEvaluations = createLocalEvaluations({
  actions: createPostgresEvaluationActions(postgresDatabase(applicationPostgres)),
  runWithProcessingPermit: (workspaceId, waitSignal, capacity, work) => processingLeases.runEvaluation({
    workspaceId, waitSignal, capacity, pollMs: Math.min(250, coordination.pollMs), renewalMs: coordination.renewalMs,
  }, work),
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
});

const application = createLocalApplication({
  mcpOperationLeases: { machineId, leaseMs: coordination.leaseMs, renewalMs: coordination.renewalMs },
  readSharedProcessingSettings: (workspaceId) =>
    createPostgresWorkspaceProcessingSettingsStore(bindPostgresWorkspace(applicationPostgres, workspaceId)).getDocumentProcessingSettings(),
  submissionAdmission: localSubmissionAdmission,
  evaluationDocuments: localEvaluationDocuments,
  evaluations: localEvaluations,
  modelGatewayRequestTimeoutMs: configuration.modelGatewayRequestTimeoutMs,
  auth: localAuth.auth,
  installationStatus: machineRegistry.installationStatus,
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
  maxSourceFileBytes,
  maxJsonRequestBytes,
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
  documentDeletion: deletionWorker,
  workspaceProductOperations: localWorkspaceProductOperations,
  productStoreRegistry: localProductStoreRegistry,
});

const managedNetworkAddress = configuration.machineAddress;

const managesNetworkPostgres = managedNetworkAddress && configuration.managedServices.includes("postgres");

const recurringTasks = [
  { name: "cost-projection", intervalMs: 3_000, run: (runItem: RunScheduledItem, signal: AbortSignal) =>
    sweepPostgresCostUpdates(maintenancePostgres.db, (id) => bindPostgresWorkspace(applicationPostgres, id), runItem, signal) },
  ...(managesNetworkPostgres ? [{
    name: "managed-postgres-access",
    intervalMs: 1_000,
    run: (_runItem: RunScheduledItem, signal: AbortSignal) => reconcileManagedPostgresAccess(
      maintenancePostgres.db, configuration.serviceStateDirectory,
      () => reloadManagedPostgres(configuration.serviceStateDirectory), [], signal,
    ),
  }] : []),
  ...(managedNetworkAddress && configuration.managedServices.length ? [{
    name: "managed-service-certificates",
    intervalMs: 24 * 60 * 60_000,
    run: async (_runItem: RunScheduledItem, signal: AbortSignal) => {
      await renewServiceCertificates(configuration.serviceStateDirectory, configuration.managedServices, [
        "127.0.0.1", configuration.host, managedNetworkAddress,
      ], Date.now(), signal);

      // A previous run may have installed the new certificate and stopped before reloading it.
      signal.throwIfAborted();

      if (managesNetworkPostgres) reloadManagedPostgres(configuration.serviceStateDirectory);
    },
  }] : []),
  { name: "source-retention", intervalMs: sourceRetentionSweepIntervalMs, run: localSourceFileRetention.run },
  { name: "source-staging", intervalMs: sourceRetentionSweepIntervalMs, run: localSourceFiles.sweepStaging },
  { name: "evaluation-library", intervalMs: sourceRetentionSweepIntervalMs, run: localEvaluationDocuments.sweep },
  { name: "retained-objects", intervalMs: 60_000, run: sourceObjectCleanup.run },
  { name: "original-moves", intervalMs: 5_000, run: sourceObjectMover.run },
  { name: "deferred-object-deletes", intervalMs: 10_000, run: (runItem: RunScheduledItem) =>
    deleteDeferredInstallationObjects(maintenancePostgres.db, localSourceFiles.objects.deleteMany, runItem) },
  { name: "rate-limit-expiry", intervalMs: 60_000, run: () => expirePostgresRateLimits(maintenancePostgres.db) },
  {
    name: "stale-machines",
    intervalMs: Math.min(60_000, configuration.machineStaleAfterMs),
    run: () => machineRegistry.removeStale(configuration.machineStaleAfterMs),
  },
  { name: "expired-rows", intervalMs: 60_000, run: async (runItem: RunScheduledItem, signal: AbortSignal) => {
    await maintenancePostgres.db.run(
      `WITH expired AS (
         SELECT id FROM "session" WHERE "expiresAt" <= clock_timestamp() LIMIT 1000 FOR UPDATE SKIP LOCKED
       ) DELETE FROM "session" WHERE id IN (SELECT id FROM expired)`,
    );
    signal.throwIfAborted();
    await maintenancePostgres.db.run(
      `WITH expired AS (
         SELECT ctid FROM scheduled_task_items WHERE claim_expires_at <= clock_timestamp()
         LIMIT 1000 FOR UPDATE SKIP LOCKED
       ) DELETE FROM scheduled_task_items WHERE ctid IN (SELECT ctid FROM expired)`,
    );
    signal.throwIfAborted();
    await expirePostgresEvaluationActions(maintenancePostgres.db);
    signal.throwIfAborted();
    await processingLeases.expireEvaluationLeases();
    signal.throwIfAborted();
    await application.maintainMcp(runItem, signal);
  } },
].map((task) => ({ ...task, intervalMs: coordination.taskIntervalMs ?? task.intervalMs }));

const scheduledTasks = await startLocalScheduledTasks({
  db: maintenancePostgres.db,
  machineId,
  leaseMs: coordination.leaseMs,
  renewalMs: coordination.renewalMs,
  pollMs: coordination.taskPollMs,
  tasks: [...recurringTasks, scheduledInstallationExport(maintenancePostgres.db, configuration.serviceBinaryDirectory)],
});

let reconciling: Promise<void> | undefined;

function reconcileRelocation() {
  if (!runtimeReady || shutdownObserved || relocating || reconciling) return;
  const key = configuration.modelCredentialKey;

  if (!key || !configuredPostgresUrl) return;
  const credentials = { machineId, configFile, key, postgresUrl: configuredPostgresUrl };

  reconciling = (async () => {
    const state = await machineRegistry.readiness(machineId, coordination.release);

    if (!state?.registered || !state.release_supported || state.draining || shutdownObserved) return;
    const db = maintenancePostgres.db;
    const maintenanceId = await machineRegistry.maintenanceId();

    if (maintenanceId && !await recoverAbandonedInstallationMaintenance(db, maintenanceId)) {
      // Include API requests that have not yet checked the maintenance flag.
      while (!shutdownObserved && (localRuntimeRequestDrain.hasMaintenanceBlockers() || backgroundWork.activeCount() > 0)) {
        await Bun.sleep(100);
      }

      if (shutdownObserved) return;
      await localProductAnalytics?.flush();
      await machineRegistry.acknowledgeMaintenance(machineId, maintenanceId);
    }

    if (await prepareMachineRelocation({ db, stateDirectory, ...credentials })) {
      relocating = true;
      requestShutdown();

      return;
    }

    await confirmMachineRelocation({ db, ...credentials });
  })().catch(() => console.warn("Could not reconcile the installation data move. Retrying.")).finally(() => {
    reconciling = undefined;
  });
}

const installationEvents = startInstallationEvents(postgresUrl, configuration.auth.secret, machineId, {
  revalidate: localLiveUpdateHub.revalidate,
  wakeWorkers(event) {
    if (event.kind === "deletion" || event.kind === "work") deletionWorker.wake();

    if (event.kind === "job" || event.kind === "model" || event.kind === "workspace" || event.kind === "work") localExtractionRunner.notify();
  },
  async subscribed() {
    localExtractionRunner.notify();
    deletionWorker.wake();
    await refreshMachineState();
    reconcileRelocation();
    workspaceConcurrencyLimits.clear();
    localExtractionQueue.recheckWorkspaceLimits();
    localExtractionRunner.renewActiveClaims();
    await Promise.all([
      localSourceFiles.clearCache(), reloadInstallationSettings(), localProductStoreRegistry.refresh(),
      localLiveUpdateHub.revalidate(), syncServicesTrust?.(),
    ]);
  },
  async event(event) {
    const occurredAt = new Date().toISOString();

    switch (event.kind) {
      case "readiness":
        if (!event.machineId || event.machineId === machineId) {
          await refreshMachineState();
          localExtractionRunner.notify();
          deletionWorker.wake();
          reconcileRelocation();
        }

        return;
      case "work":
        return;
      case "servicesCa":
        return syncServicesTrust?.();
      case "settings":
        return reloadInstallationSettings();
      case "model":
      case "workspace":
        workspaceConcurrencyLimits.invalidate(event.workspaceId);
        localExtractionQueue.recheckWorkspaceLimits();
        await Promise.all([
          localProductStoreRegistry.refresh(event.workspaceId),
          localLiveUpdateHub.broadcastWorkspaceContextInvalidation({
            workspaceId: event.workspaceId,
            reason: event.kind === "model" ? "model_configuration_changed" : "workspace_membership_changed",
            occurredAt,
          }),
        ]);

        return;
      case "deletion": {
        const aborted = localExtractionRunner.abort(event);
        localWorkspaceProductOperations.abort(event);
        // A packet's reserved child Sources may have no corresponding job rows.
        const erased = localSourceFiles.eraseWorkspaceCache(event.workspaceId);

        if (event.documentId) {
          await Promise.all([aborted, erased]);

          return;
        }

        workspaceConcurrencyLimits.invalidate(event.workspaceId);
        await Promise.all([
          aborted, erased,
          localLiveUpdateHub.broadcastWorkspaceContextInvalidation({
            workspaceId: event.workspaceId, reason: "workspace_access", occurredAt,
          }),
        ]);

        return;
      }

      case "job": {
        if (!localLiveUpdateHub.observes(event.workspaceId)) return;
        const lease = localProductStoreRegistry.acquire({ workspaceId: event.workspaceId });

        if (!lease) return;

        try {
          const job = await lease.store.getExtractionJobSummary(event.jobId);

          if (job) await localLiveUpdateHub.broadcastJob(event.workspaceId, job);
          else await localLiveUpdateHub.revalidateJobs(event.workspaceId);
        } finally {
          lease.release();
        }

        return;
      }

      case "evaluation": {
        if (!localLiveUpdateHub.observes(event.workspaceId)) return;
        const document = await evaluationStoreFor(event.workspaceId).getEvaluationDocument(event.documentId);

        await localLiveUpdateHub.broadcastEvaluationDocument(event.workspaceId, {
          documentId: event.documentId, revision: document?.revision ?? null, deleted: !document, occurredAt,
        });

        return;
      }

      case "relocation":
        if (event.machineId === machineId) reconcileRelocation();

        return;
    }
  },
});

const runtimeFetch = createLocalRuntimeFetchHandler({
  api: application,
  assetsDirectory,
});

const metricsServer = configuration.metrics && startLocalScalingMetrics(configuration.metrics, maintenancePostgres.db, () => {
  const processing = localExtractionQueue.processingCounts();

  return {
    permitsInUse: processing.active,
    permitsAvailable: processing.available,
    activeJobs: processing.inFlight,
    uploadsInProgress: localSubmissionAdmission.uploadsInProgress(),
    webSocketConnections: server.pendingWebSockets,
    draining: shutdownObserved,
  };
});

const machineAddress = configuration.machineAddress
  ? await localMachineAddress(configuration.machineAddress)
  : configuration.advertisedAddress !== configuration.host ? configuration.advertisedAddress : undefined;

const trustPath = usesServicesCa ? configuration.serviceCaFile : undefined;

await registerWithServicesTrust(maintenancePostgres.db, trustPath, () =>
  machineRegistry.register({
    id: machineId,
    name: configuration.machineName,
    address: localBrowserOrigin(configuration.advertisedAddress, listeningPort),
    release: coordination.release,
    machineAddress,
    hostsManagedServices: configuration.managedServices.length > 0,
    usesServicesCa,
  }),
);

await syncServicesTrust?.().catch((error) => console.warn("Managed services trust synchronization failed", error));

const runtimeShutdown = createLocalRuntimeShutdown({
  backgroundWork,
  closeAuth: async () => {
    clearInterval(machineHeartbeat);

    try {
      // The source retains its registry during the move so retirement can still verify the handoff.
      if (!relocating) await machineRegistry.remove(machineId);
    } finally {
      try {
        await Promise.all([installationEvents.close(), metricsServer?.stop(true)]);
      } finally {
        await Promise.all([applicationPostgres.end(), maintenancePostgres.close()]);
      }
    }
  },
  closePdfPools: async () => {
    await Promise.all([closePdfPageOperations(), closePdfInspection()]);
  },
  closeProcessor: async () => {
    await goProcessor.close();
    await localExtractionRunner.close();
  },
  closeProductStores: localProductStoreRegistry.closeAll,
  drainQueue: async () => {
    await localExtractionRunner.stopClaiming();
    // An admitted HTTP stream can still enqueue local Evaluation steps during drain.
    await localExtractionQueue.waitForIdle();
  },
  drainRequests: (signal) => localRuntimeRequestDrain.waitForIdle(server, signal),
  drainTimeoutMs,
  flushAnalytics: () => localProductAnalytics?.flush() ?? Promise.resolve(),
  interruptWork: async () => {
    const results = await Promise.allSettled([localExtractionRunner.interrupt(), deletionWorker.interrupt(), scheduledTasks.interrupt()]);
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);

    if (failures.length) throw new AggregateError(failures, "Could not release interrupted work");
  },
  stopRecurringWork: async () => {
    await Promise.all([
      scheduledTasks.stop(), deletionWorker.stop(),
      machineRegistry.drain(machineId).catch((error) => console.warn("Could not record machine drain", error)),
    ]);
  },
  stopServer: async (force) => {
    removeMemoryPressureListener();
    localResourceController.stop();
    const requestsClosed = localRuntimeRequestDrain.close();
    const admissionClosed = localSubmissionAdmission.close();
    const queueClosed = localExtractionQueue.close();
    localLiveUpdateHub.closeAll();
    await server.stop(force);

    if (!force) await Promise.all([requestsClosed, admissionClosed, queueClosed]);
    localEvaluations.close();
  },
});

function requestShutdown() {
  if (shutdownObserved) return;
  shutdownObserved = true;
  console.log("Stopping Local Bun Runtime; finishing active work.");
  void runtimeShutdown.request().then(async () => {
    console.log("Local Bun Runtime stopped.");

    if (relocating && configFile) await restartRelocatedMachine(configFile, import.meta.path, listeningPort);

    // Bun's --watch keeps the event loop alive after the server and stores close.
    process.exit(process.exitCode ?? 0);
  }).catch((error) => {
    console.error("Local Bun Runtime shutdown failed", error);
    process.exit(1);
  });
}

process.on("SIGINT", () => shutdownObserved ? process.exit(130) : requestShutdown());

process.on("SIGTERM", () => shutdownObserved ? process.exit(143) : requestShutdown());

process.on("SIGUSR2", requestShutdown);

process.once("beforeExit", requestShutdown);

const machineHeartbeat = setInterval(() => {
  if (shutdownObserved) return;

  void machineRegistry.heartbeat(machineId).then(async (registered) => {
    if (!registered) {
      requestShutdown();

      return;
    }

    await Promise.all([refreshMachineState().then((state) => {
      if (state && (!state.registered || !state.release_supported)) requestShutdown();
    }), syncServicesTrust?.().catch((error) => console.warn("Managed services trust synchronization failed", error))]);

    reconcileRelocation();
  }).catch((error) => {
    machineState = null;
    console.warn("Machine heartbeat failed", error);
  });
}, Math.min(15_000, Math.floor(configuration.machineStaleAfterMs / 3)));

localExtractionRunner.notify();

deletionWorker.wake();

await refreshMachineState();

runtimeReady = true;

console.log(`LOCAL_RUNTIME_READY ${JSON.stringify({ origin: serverOrigin, drainTimeoutMs, metricsPort: metricsServer?.port })}`);

reconcileRelocation();
