import { type LocalWorkspaceProductStore } from "./testing/productDatabaseFixture";
import { createPostgresWorkspaceProductStore } from "./postgresWorkspaceProductStore";
import { afterEach, expect, test } from "bun:test";

import { readModelCallUsage } from "./consumer/modelUsage";
import { parseCostRange } from "../../shared/workspaceCosts";
import { costAmount } from "../../shared/processingCosts";
import { bindPostgresWorkspace, postgresDatabase } from "./postgresConnection";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const database = await createTestControlDatabase();
  await database.seedWorkspaces("test");
  cleanup.push(database.close);
  const workspace = bindPostgresWorkspace(database.pool, "test");
  const store = createPostgresWorkspaceProductStore(workspace);
  await store.close();

  return { store, workspace };
}

async function search(store: LocalWorkspaceProductStore, at: string, cost: number | null, finished = true) {
  const observer = store.workspaceModelCallObserver?.({
    model: "assistant",
    configurationRevision: 2,
    now: () => at,
  });

  if (!observer) throw new Error("Search accounting is unavailable in the fixture");
  const id = await observer.started();

  if (finished) await observer.finished(id, readModelCallUsage({ id: "req_1", usage: { cost, prompt_tokens: 40 } }));

  return { observer, id };
}

test("search calls are summed for the range, start inclusive and end exclusive", async () => {
  const { store } = await fixture();
  await search(store, "2026-09-02T23:59:59.999Z", 5);
  await search(store, "2026-09-03T00:00:00.000Z", 0.25);
  await search(store, "2026-09-03T12:00:00.000Z", 0.5);
  await search(store, "2026-09-03T13:00:00.000Z", null);
  await search(store, "2026-09-03T14:00:00.000Z", 0, false);
  await search(store, "2026-09-04T00:00:00.000Z", 7);

  const overview = await store.getCostOverview(parseCostRange("2026-09-03", "2026-09-04", "day"));

  expect(overview.searches).toEqual({ calls: 4, costs: costAmount(0.75, 2, 2) });
  // Search spend is the Workspace's and never enters Document totals.
  expect(overview.totals.costs.total).toEqual(costAmount());
  // No upload history before the range, so there is nothing to compare with.
  expect(overview.previous).toBeNull();
  expect(overview.previous_searches).toBeNull();
  expect((await store.getCostOverview(parseCostRange("2026-09-05", "2026-09-06", "day"))).searches).toEqual({
    calls: 0,
    costs: costAmount(),
  });
});

test("previous searches follow the same rule as previous Document totals", async () => {
  const { store } = await fixture();
  await store.createTemplate({
    templateId: "tpl",
    name: "Invoice",
    description: null,
    fields: [{ id: "total", name: "Total", description: "Total", data_type: "number" }],
    createdAt: "2026-09-01T00:00:00.000Z",
  });
  await store.createQueuedExtractionJob({
    jobId: "job",
    templateId: "tpl",
    templateVersion: 1,
    sourceFileKey: "job/source.pdf",
    sourceMimeType: "application/pdf",
    sourceName: "job.pdf",
    sourceFilePageCount: 1,
    submittedAt: "2026-09-01T10:00:00.000Z",
  });

  for (let attempts = 0; await store.processCostUpdates(50, 1000); attempts++)
    if (attempts > 1000) throw new Error("Cost backfill did not finish");

  await search(store, "2026-09-02T08:00:00.000Z", 0.1);
  await search(store, "2026-09-03T08:00:00.000Z", 0.2);

  const overview = await store.getCostOverview(parseCostRange("2026-09-03", "2026-09-04", "day"));

  expect(overview.previous).not.toBeNull();
  expect(overview.searches).toEqual({ calls: 1, costs: costAmount(0.2, 1, 0) });
  expect(overview.previous_searches).toEqual({ calls: 1, costs: costAmount(0.1, 1, 0) });
});

test("a receipt is written once and keeps no request content", async () => {
  const { store, workspace } = await fixture();
  const { observer, id } = await search(store, "2026-09-03T00:00:00.000Z", 0.3);
  await observer.finished(id, readModelCallUsage({ usage: { cost: 9 } }));

  const rows = await workspace.transaction((client) => postgresDatabase(client).all("SELECT * FROM workspace_model_costs"));

  expect(rows).toEqual([
    {
      workspace_id: "test",
      id,
      purpose: "search",
      model: "assistant",
      configuration_revision: 2,
      request_id: "req_1",
      amount: 0.3,
      currency: "USD",
      cost_source: "usage.cost",
      input_tokens: 40,
      output_tokens: null,
      cached_input_tokens: null,
      started_at: "2026-09-03T00:00:00.000Z",
      finished_at: "2026-09-03T00:00:00.000Z",
    },
  ]);
});
