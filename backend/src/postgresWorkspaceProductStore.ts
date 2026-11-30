import type { JsonObject } from "../../shared/json";
import { createPostgresJobSearchStore } from "./jobSearchQuery";
import { createPostgresJobRetryStore } from "./jobRetry";
import { createPostgresModelCostStore } from "./localModelCosts";
import type { DocumentProcessingJobs } from "./documentProcessingJobs";
import { createPostgresMcpProductReceipts } from "./mcp/operations";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { retainDeletedPostgresCostDocument, retainDeletedPostgresCostPacket } from "./postgresCostProjection";
import { createPostgresDocumentPacketStore, deletePostgresDocumentPacket } from "./postgresDocumentPackets";
import { createPostgresDocumentRoutingStore } from "./postgresDocumentRouting";
import { createPostgresExtractionQueueStore, deletePostgresExtractionJob } from "./postgresExtractionQueue";
import { createPostgresExtractionReadStore } from "./postgresExtractionReads";
import { createPostgresSourceRecordStore } from "./postgresSourceRecords";
import { createPostgresWorkspaceCostStore } from "./postgresWorkspaceCosts";
import { scheduleWorkspaceCostUpdates } from "./workspaceCosts";
import { createPostgresWorkspaceProcessingSettingsStore } from "./workspaceDocumentProcessing";
import { createPostgresWorkspaceModelConfigurationStore } from "./workspaceModelConfigurationStore";
import { createWorkspaceModelCostStore } from "./workspaceModelCosts";
import { createPostgresWorkspaceTemplateStore } from "./workspaceTemplates";

export function createPostgresWorkspaceProductStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  function transaction<T>(work: (db: PostgresDatabase) => Promise<T>) {
    return workspace.transaction((client) => work(postgresDatabase(client)));
  }

  const modelCosts = createPostgresModelCostStore(workspace);
  const workspaceModelCosts = createWorkspaceModelCostStore(workspace);
  const workspaceCosts = createPostgresWorkspaceCostStore(workspace, workspaceModelCosts.readSearchCosts);
  const modelConfiguration = createPostgresWorkspaceModelConfigurationStore(workspace);

  return {
    ...createPostgresWorkspaceTemplateStore(workspace),
    ...createPostgresExtractionQueueStore(workspace),
    ...createPostgresExtractionReadStore(workspace),
    ...createPostgresDocumentRoutingStore(workspace),
    ...createPostgresDocumentPacketStore(workspace),
    ...createPostgresSourceRecordStore(workspace),
    ...createPostgresJobRetryStore(workspace),
    ...createPostgresJobSearchStore(workspace),
    ...createPostgresWorkspaceProcessingSettingsStore(workspace),
    ...modelCosts,
    ...workspaceCosts,
    postgresModelConfiguration: modelConfiguration,
    readModelConfiguration: modelConfiguration.get,
    getModelConfiguration: modelConfiguration.get,
    putModelConfiguration: modelConfiguration.put,
    clearModelConfiguration: modelConfiguration.clear,
    workspaceModelCallObserver: workspaceModelCosts.workspaceModelCallObserver,
    runMcpProductOperation: (id: string, inputHash: string, work: () => JsonObject | Promise<JsonObject>) =>
      transaction((db) => createPostgresMcpProductReceipts(db).runMcpProductOperation(id, inputHash, async () => work())),
    deleteExtractionJob: (input: Parameters<DocumentProcessingJobs["deleteExtractionJob"]>[0]) =>
      transaction((db) => deletePostgresExtractionJob(db, input, retainDeletedPostgresCostDocument)),
    deleteDocumentPacket: ({ packetId }: { packetId: string }) =>
      transaction((db) => deletePostgresDocumentPacket(db, packetId, retainDeletedPostgresCostPacket)),
    transaction: <T>(work: () => T | Promise<T>) => transaction(async () => work()),
    close: scheduleWorkspaceCostUpdates(workspaceCosts.processCostUpdates),
  };
}
