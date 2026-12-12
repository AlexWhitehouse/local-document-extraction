import { costAmount, type CostAmount } from "../../shared/processingCosts";
import type { ModelCallObserver } from "./consumer/modelUsage";
import { newId } from "./lib/ids";
import { postgresDatabase, type bindPostgresWorkspace, type PostgresDatabase } from "./postgresConnection";

type WorkspaceModelCostSummary = { calls: number; costs: CostAmount };

type Range = { start: string; end: string };

type CostRow = { calls: number; amount: number; reported: number };

const searchCosts = (row: CostRow): WorkspaceModelCostSummary =>
  ({ calls: row.calls, costs: costAmount(row.amount, row.reported, row.calls - row.reported) });

/** Search interpretation bills the Workspace and belongs to no Document. */
export function createWorkspaceModelCostStore(workspace: ReturnType<typeof bindPostgresWorkspace>) {
  return {
    workspaceModelCallObserver(input: { model: string; configurationRevision: number; now(): string }): ModelCallObserver {
      return {
        async started() {
          const id = newId("wcall");
          await workspace.transaction((client) => postgresDatabase(client).run(
            `INSERT INTO workspace_model_costs (id, purpose, model, configuration_revision, started_at)
             VALUES ($1, 'search', $2, $3, $4)`,
            id, input.model, input.configurationRevision, input.now(),
          ));

          return id;
        },
        async finished(id, usage) {
          // A replay cannot add spend or overwrite the original receipt.
          await workspace.transaction((client) => postgresDatabase(client).run(
            `UPDATE workspace_model_costs SET amount = $1, currency = $2, cost_source = $3, request_id = $4,
             input_tokens = $5, output_tokens = $6, cached_input_tokens = $7, finished_at = $8
             WHERE id = $9 AND finished_at IS NULL`,
            usage.cost, usage.currency, usage.cost_source, usage.request_id, usage.input_tokens,
            usage.output_tokens, usage.cached_input_tokens, input.now(), id,
          ));
        },
      };
    },
  };
}

/**
 * Search spend is read from its receipts, not from the Document cost projection,
 * so it is current as of the caller's snapshot and never waits for projection.
 */
export async function readPostgresSearchCosts(db: PostgresDatabase, range: Range, previous: Range | null) {
  const [current, prior] = await db.all<CostRow>(
    `SELECT COUNT(cost.id)::integer AS calls, COALESCE(SUM(cost.amount), 0) AS amount,
            COUNT(cost.amount)::integer AS reported
     FROM (VALUES (0, $1::text, $2::text), (1, $3::text, $4::text)) AS bounds(position, start_at, end_at)
     LEFT JOIN workspace_model_costs cost ON cost.purpose = 'search'
       AND cost.started_at >= bounds.start_at AND cost.started_at < bounds.end_at
     WHERE bounds.start_at IS NOT NULL
     GROUP BY bounds.position ORDER BY bounds.position`,
    range.start, range.end, previous?.start ?? null, previous?.end ?? null,
  );

  if (!current) throw new Error("Search cost totals are missing");

  return { searches: searchCosts(current), previous_searches: prior ? searchCosts(prior) : null };
}
