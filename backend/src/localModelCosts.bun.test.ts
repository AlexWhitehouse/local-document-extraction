import { withTestProductDatabase } from "./testing/productDatabaseFixture";
import { readPostgresPacketCosts } from "./localModelCosts";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { testModelSnapshot } from "./testing/workspaceModelFixture";
import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readModelCallUsage } from "./consumer/modelUsage";
import type { ProcessingCostStage } from "../../shared/processingCosts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const at = "2026-10-04T12:00:00.000Z";

async function fixture() {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "model-costs-"), ["test"]);
  let store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });
  cleanups.push(async () => {
    store.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  await store.createTemplate({
    templateId: "invoice",
    name: "Invoice",
    description: null,
    fields: [{ id: "total", name: "Total", description: "Total", data_type: "number" }],
    createdAt: at,
  });

  return {
    location: { stateDirectory, workspaceId: "test" },
    get store() {
      return store;
    },
    reopen() {
      store.close();
      store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });
    },
  };
}

async function addJob(store: LocalWorkspaceProductStore, jobId = "job") {
  await store.createQueuedExtractionJob({
    jobId,
    templateId: "invoice",
    templateVersion: 1,
    sourceFileKey: `${jobId}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName: "invoice.pdf",
    sourceFilePageCount: 3,
    submittedAt: at,
  });
}

function observer(store: LocalWorkspaceProductStore, ownerId: string, stage: ProcessingCostStage) {
  return store.modelCallObserver({ ownerId, stage, model: "any/model", configurationRevision: 1, now: () => at });
}

async function charge(store: LocalWorkspaceProductStore, ownerId: string, stage: ProcessingCostStage, amount: number | null) {
  const call = observer(store, ownerId, stage),
    id = await call.started();

  await call.finished(id, readModelCallUsage({ usage: { cost: amount } }));

  return { call, id };
}

async function addPacket(store: LocalWorkspaceProductStore, pages = [2, 3, 4, 7, 8]) {
  await store.createDocumentPacket({
    packetId: "packet",
    templateId: "invoice",
    templateVersion: 1,
    selectedPages: pages,
    templateTags: [],
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: true },
    sourceFileKey: "packet/source.pdf",
    sourceMimeType: "application/pdf",
    sourceName: "packet.pdf",
    sourceFilePageCount: 10,
    submittedAt: at,
  });
  await store.claimPacketRound({ packetId: "packet", updatedAt: at, configurationSnapshot: testModelSnapshot });
}

function packetCosts(location: Parameters<typeof withTestProductDatabase>[0]) {
  return withTestProductDatabase(location, async (db) => (await readPostgresPacketCosts(db, ["packet"])).get("packet")!);
}

test("accounts for retries once, preserves zero, and survives interrupted calls and restart", async () => {
  const f = await fixture();
  await addJob(f.store);
  const receipt = await charge(f.store, "job", "extraction", 0.0022842);
  await receipt.call.finished(receipt.id, readModelCallUsage({ usage: { cost: 42 } }));
  await charge(f.store, "job", "extraction", 0);
  await observer(f.store, "job", "extraction").started(); // process dies before the response
  f.reopen();
  await charge(f.store, "job", "extraction", 0.001);
  expect((await f.store.getExtractionJob("job"))?.costs?.total).toMatchObject({
    complete: false,
    reported_calls: 3,
    unreported_calls: 1,
  });
  expect((await f.store.getDocumentCostsBatch(["job"])).get("job")!.total.amount).toBeCloseTo(0.0032842, 12);
  expect((await f.store.getDocumentCostsBatch(["job"])).get("job")!.auto_template).toMatchObject({ amount: 0, complete: true });
});

test("allocates split by selected pages, retains excluded overhead, and rolls up child stages without duplication", async () => {
  const f = await fixture();
  await addPacket(f.store);
  await charge(f.store, "packet", "split", 0.01);
  await charge(f.store, "packet", "split", 0.01); // reassessment

  const packet = (await f.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [[2, 3, 4], [7]],
    exclusions: [{ page: 8, reason: "Blank", verified_blank: true }],
    updatedAt: at,
  }))!;

  const [first, second] = packet.child_slots;

  for (const child of packet.child_slots)
    await f.store.materializePacketChild({
      packetId: "packet",
      jobId: child.job_id,
      sourceFileKey: `${child.job_id}/source.pdf`,
      sourceFilePageCount: child.pages.length,
      updatedAt: at,
    });
  await charge(f.store, first!.job_id, "auto_template", 0.002);
  await charge(f.store, first!.job_id, "extraction", 0.003);
  await charge(f.store, second!.job_id, "extraction", 0.004);

  const firstCosts = (await f.store.getDocumentCostsBatch([first!.job_id])).get(first!.job_id)!,
    secondCosts = (await f.store.getDocumentCostsBatch([second!.job_id])).get(second!.job_id)!;

  const costs = (await f.store.getDocumentPacket("packet"))!.costs!;
  expect(firstCosts.split.amount).toBeCloseTo(0.012, 12);
  expect(firstCosts.split_allocation).toEqual({ document_pages: 3, packet_pages: 5 });
  expect(secondCosts.split.amount).toBeCloseTo(0.004, 12);
  expect(costs.excluded_pages_cost?.amount).toBeCloseTo(0.004, 12);
  expect(costs.total.amount).toBeCloseTo(0.029, 12);
  expect(costs.total.amount).toBeCloseTo(
    firstCosts.total.amount! + secondCosts.total.amount! + costs.excluded_pages_cost!.amount!,
    12,
  );
  await f.store.deleteExtractionJob({ jobId: first!.job_id });
  expect((await packetCosts(f.location)).total.amount).toBeCloseTo(0.029, 12);
  expect((await f.store.getDocumentCostsBatch([second!.job_id])).get(second!.job_id)!.split.amount).toBeCloseTo(0.004, 12);
  await f.store.deleteDocumentPacket({ packetId: "packet" });
  expect((await packetCosts(f.location)).total.amount).toBeCloseTo(0.029, 12);
});

test("all-blank packets keep the entire split cost and unknown stages make totals partial", async () => {
  const f = await fixture();
  await addPacket(f.store, [2, 4]);
  await charge(f.store, "packet", "split", 0.007);
  const exclusions = [2, 4].map((page) => ({ page, reason: "Verified blank", verified_blank: true }));
  await f.store.recordPacketAssessment({
    packetId: "packet",
    round: 1,
    reason: "Blank",
    evidence: [],
    groups: [],
    exclusions,
    updatedAt: at,
  });
  await f.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [],
    exclusions,
    updatedAt: at,
  });
  expect((await packetCosts(f.location)).excluded_pages_cost?.amount).toBe(0.007);
  await addJob(f.store);
  await charge(f.store, "job", "auto_template", null);
  expect((await f.store.getDocumentCostsBatch(["job"])).get("job")!.total).toMatchObject({ amount: null, complete: false });
  await charge(f.store, "job", "extraction", 0.003);
  expect((await f.store.getDocumentCostsBatch(["job"])).get("job")!.total).toMatchObject({ amount: 0.003, complete: false });
  await f.store.deleteExtractionJob({ jobId: "job" });
  expect(() => observer(f.store, "job", "extraction").started()).toThrow();
  expect((await f.store.getDocumentCostsBatch(["job"])).get("job")!.total.amount).toBe(0.003);
});
