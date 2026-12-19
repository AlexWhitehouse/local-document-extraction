import { isJsonArray, parseJson } from "../../shared/json";
import {
  allocateCost,
  costAmount,
  emptyStageCosts,
  totalStageCost,
  type StageCosts,
  type ProcessingCosts,
  type ProcessingCostStage,
} from "../../shared/processingCosts";
import type { ModelCallObserver } from "./consumer/modelUsage";
import { newId } from "./lib/ids";
import type { bindPostgresWorkspace, PostgresDatabase } from "./postgresConnection";

function summary(costs: StageCosts): ProcessingCosts {
  return { currency: "USD", ...costs, total: totalStageCost(costs) };
}

type Aggregate = { stage: ProcessingCostStage; amount: number; reported: number; unreported: number };

type Lineage = { job_id: string; packet_id: string; source_pages: string; selected_pages: string };

type PacketCostPages = { id: string; selected_pages: string; exclusions_json: string };

function documentCostSummaries(
  jobIds: readonly string[], owned: Map<string, StageCosts>, lineages: Lineage[], packetStages: Map<string, StageCosts>,
) {
  const lineageByJob = new Map(lineages.map((lineage) => [lineage.job_id, lineage]));
  const result = new Map<string, ProcessingCosts>();

  for (const jobId of jobIds) {
    const costs = owned.get(jobId) ?? emptyStageCosts();
    const lineage = lineageByJob.get(jobId);

    if (!lineage) {
      result.set(jobId, summary(costs));
      continue;
    }

    const documentPages = pageCount(lineage.source_pages);
    const packetPages = pageCount(lineage.selected_pages);
    costs.split = allocateCost(
      (packetStages.get(lineage.packet_id) ?? emptyStageCosts()).split,
      documentPages,
      packetPages,
    );
    result.set(jobId, {
      ...summary(costs),
      split_allocation: { document_pages: documentPages, packet_pages: packetPages },
    });
  }

  return result;
}

function packetCostSummaries(packetIds: readonly string[], owned: Map<string, StageCosts>, packets: Map<string, PacketCostPages>) {
  const result = new Map<string, ProcessingCosts>();

  for (const packetId of packetIds) {
    const costs = owned.get(packetId) ?? emptyStageCosts();
    const packet = packets.get(packetId);
    const total = summary(costs);

    if (packet)
      total.excluded_pages_cost = allocateCost(
        costs.split,
        pageCount(packet.exclusions_json),
        pageCount(packet.selected_pages),
      );
    result.set(packetId, total);
  }

  return result;
}

function pageCount(encoded: string): number {
  const pages = parseJson(encoded);

  if (!isJsonArray(pages)) throw new Error("Stored page list is invalid");

  return pages.length;
}

async function postgresStagesByOwner(db: PostgresDatabase, column: "owner_id" | "packet_id", ids: readonly string[]) {
  const costs = new Map<string, StageCosts>();

  if (!ids.length) return costs;

  const rows = await db.all<Aggregate & { id: string }>(
    `SELECT ${column} AS id, stage, COALESCE(SUM(amount), 0) AS amount, COUNT(amount)::integer AS reported,
       (COUNT(*) - COUNT(amount))::integer AS unreported
     FROM model_call_costs WHERE ${column} = ANY($1) GROUP BY ${column}, stage`,
    ids,
  );

  for (const row of rows) {
    const stages = costs.get(row.id) ?? emptyStageCosts();
    stages[row.stage] = costAmount(row.amount, row.reported, row.unreported);
    costs.set(row.id, stages);
  }

  return costs;
}

export async function readPostgresDocumentCosts(db: PostgresDatabase, jobIds: readonly string[]) {
  const owned = await postgresStagesByOwner(db, "owner_id", jobIds);

  const lineages = await db.all<Lineage>(
    `SELECT r.job_id, r.parent_packet_id AS packet_id, r.source_pages, p.selected_pages FROM document_routing r
     JOIN document_packets p ON (p.workspace_id, p.id) = (r.workspace_id, r.parent_packet_id) WHERE r.job_id = ANY($1)`,
    jobIds,
  );

  const packetStages = await postgresStagesByOwner(db, "owner_id", [...new Set(lineages.map((lineage) => lineage.packet_id))]);

  return documentCostSummaries(jobIds, owned, lineages, packetStages);
}

export async function readPostgresPacketCosts(db: PostgresDatabase, packetIds: readonly string[]) {
  const owned = await postgresStagesByOwner(db, "packet_id", packetIds);

  const rows = await db.all<PacketCostPages>(
    "SELECT id, selected_pages, exclusions_json FROM document_packets WHERE id = ANY($1)",
    packetIds,
  );

  return packetCostSummaries(packetIds, owned, new Map(rows.map((row) => [row.id, row])));
}

type ModelCostObserverInput = {
  ownerId: string;
  stage: ProcessingCostStage;
  model: string;
  configurationRevision: number;
  claimToken?: string;
  now: () => string;
};

export function createPostgresModelCostStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  const { transaction, read } = workspace;

  return {
    modelCallObserver(input: ModelCostObserverInput): ModelCallObserver {
      return {
        started: async () => {
          if (input.claimToken) {
            const id = newId("call");
            await workspace.invoke("start_document_call", input.ownerId, input.claimToken, id, input.stage,
              input.model, input.configurationRevision, input.now());

            return id;
          }

          return transaction(async (db) => {
            const id = newId("call");

            const owner = input.stage === "split"
              ? "SELECT id AS packet_id FROM document_packets WHERE id = $2"
              : `SELECT r.parent_packet_id AS packet_id FROM jobs j
                 LEFT JOIN document_routing r ON (r.workspace_id, r.job_id) = (j.workspace_id, j.id) WHERE j.id = $2`;

            const inserted = await db.run(
              `INSERT INTO model_call_costs (id, owner_id, packet_id, stage, model, configuration_revision, started_at)
               SELECT $1, $2, owner.packet_id, $3, $4, $5, $6 FROM (${owner}) owner`,
              id, input.ownerId, input.stage, input.model, input.configurationRevision, input.now(),
            );

            if (!inserted) throw new Error("Cost owner is no longer available");

            return id;
          });
        },
        finished: (id, usage) => transaction(async (db) => {
          await db.run(
            `UPDATE model_call_costs SET amount = $3, currency = $4, cost_source = $5, request_id = $6,
               input_tokens = $7, output_tokens = $8, cached_input_tokens = $9, finished_at = $10
             WHERE id = $1 AND owner_id = $2 AND finished_at IS NULL`,
            id, input.ownerId, usage.cost, usage.currency, usage.cost_source, usage.request_id, usage.input_tokens,
            usage.output_tokens, usage.cached_input_tokens, input.now(),
          );
        }),
      };
    },
    getDocumentCostsBatch: (jobIds: readonly string[]) => read((db) => readPostgresDocumentCosts(db, jobIds)),
    getPacketCostsBatch: (packetIds: readonly string[]) => read((db) => readPostgresPacketCosts(db, packetIds)),
  };
}
