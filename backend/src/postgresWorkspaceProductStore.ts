import type { JsonObject } from "../../shared/json";
import { postgresEventPublisher } from "./installationEvents";
import { createPostgresJobSearchStore } from "./jobSearchQuery";
import { createPostgresJobRetryStore } from "./jobRetry";
import { createPostgresModelCostStore } from "./localModelCosts";
import type { DocumentProcessingJobs } from "./documentProcessingJobs";
import { createPostgresMcpProductReceipts } from "./mcp/operations";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";
import { retainDeletedPostgresCostDocument, retainDeletedPostgresCostPacket } from "./postgresCostProjection";
import { createPostgresDocumentPageStore } from "./postgresDocumentPage";
import { createPostgresDocumentPacketStore, deletePostgresDocumentPacket } from "./postgresDocumentPackets";
import { createPostgresDocumentRoutingStore } from "./postgresDocumentRouting";
import { createPostgresExtractionQueueStore, deletePostgresExtractionJob } from "./postgresExtractionQueue";
import { createPostgresExtractionReadStore } from "./postgresExtractionReads";
import { createPostgresSourceRecordStore } from "./postgresSourceRecords";
import { createPostgresWorkspaceCostStore } from "./postgresWorkspaceCosts";
import { createPostgresWorkspaceProcessingSettingsStore } from "./workspaceDocumentProcessing";
import { createPostgresWorkspaceModelConfigurationStore } from "./workspaceModelConfigurationStore";
import { createWorkspaceModelCostStore } from "./workspaceModelCosts";
import { createPostgresWorkspaceTemplateStore, lockWorkspaceTemplateWrites } from "./workspaceTemplates";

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
    ...createPostgresDocumentPageStore(workspace),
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
    requestDocumentDeletion: (input: { id: string; packet: boolean }) =>
      transaction(async (db) => {
        const table = input.packet ? "document_packets" : "jobs";
        const exists = await db.run(`UPDATE ${table} SET deletion_requested = true WHERE id = $1`, input.id);

        if (!exists) return false;

        if (input.packet) {
          await db.run(`UPDATE jobs SET deletion_requested = true WHERE id IN (
            SELECT job_id FROM document_packet_children WHERE packet_id = $1
          )`, input.id);
        }

        await db.run("INSERT INTO document_deletion_jobs (id, packet) VALUES ($1, $2) ON CONFLICT DO NOTHING", input.id, input.packet);

        return true;
      }),
    documentDeletionPending: (input: { id: string; packet: boolean }) =>
      workspace.read(async (client) => Boolean(await postgresDatabase(client).get(
        "SELECT 1 FROM document_deletion_jobs WHERE id = $1 AND packet = $2", input.id, input.packet,
      ))),
    finishDocumentDeletion: (input: { id: string; packet: boolean; claimToken: string }) =>
      transaction(async (db) => {
        const lease = await db.get(
          `WITH locked AS MATERIALIZED (
             SELECT lease_expires_at FROM document_deletion_jobs
             WHERE id = $1 AND packet = $2 AND claim_token = $3 FOR UPDATE
           )
           SELECT 1 FROM locked WHERE lease_expires_at > clock_timestamp()`,
          input.id, input.packet, input.claimToken,
        );

        if (!lease) return false;

        // Renewal and replacement both need this row. The lock fences the
        // transaction even if a large packet takes longer than its lease.
        if (input.packet) await deletePostgresDocumentPacket(db, input.id, retainDeletedPostgresCostPacket);
        else await deletePostgresExtractionJob(db, { jobId: input.id }, retainDeletedPostgresCostDocument);

        const completed = await db.get<{ workspace_id: string }>(
          `DELETE FROM document_deletion_jobs WHERE id = $1 AND packet = $2
           AND claim_token = $3 RETURNING workspace_id`,
          input.id, input.packet, input.claimToken,
        );

        if (!completed) throw new Error("Locked document deletion job disappeared");
        await postgresEventPublisher(db)({ kind: "deletion", workspaceId: completed.workspace_id, documentId: input.id });

        return true;
      }),
    deleteExtractionJob: (input: Parameters<DocumentProcessingJobs["deleteExtractionJob"]>[0]) =>
      transaction((db) => deletePostgresExtractionJob(db, input, retainDeletedPostgresCostDocument)),
    deleteDocumentPacket: ({ packetId }: { packetId: string }) =>
      transaction((db) => deletePostgresDocumentPacket(db, packetId, retainDeletedPostgresCostPacket)),
    transaction: <T>(work: () => T | Promise<T>) => transaction(async () => work()),
    templateTransaction: <T>(work: () => T | Promise<T>) => workspace.transaction(async (client) => {
      // Match bulk retry: Workspace fence, Template advisory lock, then job rows.
      await lockWorkspaceTemplateWrites(postgresDatabase(client));

      return work();
    }, { retry: true }),
    close: async () => {},
  };
}
