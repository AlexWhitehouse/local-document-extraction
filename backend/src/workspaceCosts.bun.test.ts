import { createPostgresPool } from "./postgresConnection";
import { testProductQueries, testProductDatabase } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { testModelSnapshot } from "./testing/workspaceModelFixture";

import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readModelCallUsage } from "./consumer/modelUsage";
import { expectBucketsMatchUploads, expectSameMetrics, readCostAccounting, sumUploadMetrics } from "./testing/costBucketAccounting";
import { parseCostRange } from "../../shared/workspaceCosts";

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

const uploaded = "2026-09-01T10:30:00.000Z",
  later = "2026-10-04T12:00:00.000Z";

const range = parseCostRange("2026-09-01", "2026-09-03", "day");

async function fixture() {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "workspace-costs-"), ["test"]);
  let store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });
  await store.close();
  cleanup.push(() => {
    store.close();
    rmSync(stateDirectory, { recursive: true, force: true });
  });
  await store.createTemplate({
    templateId: "tpl",
    name: "Invoice",
    description: null,
    fields: [{ id: "total", name: "Total", description: "Total", data_type: "number" }],
    createdAt: uploaded,
  });

  return {
    get store() {
      return store;
    },
    path: { stateDirectory, workspaceId: "test" },
    async reopen() {
      store.close();
      store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });
      await store.close();
    },
  };
}

async function job(store: LocalWorkspaceProductStore, id = "job", at = uploaded, pages = 2) {
  await store.createQueuedExtractionJob({
    jobId: id,
    templateId: "tpl",
    templateVersion: 1,
    sourceFileKey: `${id}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName: `${id}.pdf`,
    sourceFilePageCount: pages,
    submittedAt: at,
  });
}

async function finish(store: LocalWorkspaceProductStore, id: string) {
  await store.claimExtractionJobForProcessing({ jobId: id, attempt: 1, claimedAt: later });
  await store.completeExtractionJob({
    jobId: id,
    attempt: 1,
    completedAt: later,
    modelName: "model",
    route: "text",
    results: [],
  });
}

async function charge(
  store: LocalWorkspaceProductStore,
  id: string,
  amount: number | null,
  stage: "split" | "auto_template" | "extraction" = "extraction",
) {
  const call = store.modelCallObserver({
    ownerId: id,
    stage,
    model: "model",
    configurationRevision: 1,
    now: () => later,
  });

  const receipt = await call.started();
  await call.finished(receipt, readModelCallUsage({ usage: { cost: amount } }));

  return { call, receipt };
}

async function drain(store: LocalWorkspaceProductStore) {
  for (let attempts = 0; attempts < 1000; attempts++) if (!await store.processCostUpdates(50, 1000)) return;
  throw new Error("Cost backfill did not finish");
}

test("upload-date totals include all calls once; averages and samples use finished fully costed documents", async () => {
  const f = await fixture();
  await job(f.store, "priced");
  await charge(f.store, "priced", 0.3);
  await finish(f.store, "priced");
  await job(f.store, "partial");
  await charge(f.store, "partial", 0.2);
  await charge(f.store, "partial", null);
  await finish(f.store, "partial");
  await job(f.store, "unknown");
  await charge(f.store, "unknown", null);
  await finish(f.store, "unknown");
  await job(f.store, "queued");
  await job(f.store, "zero");
  await charge(f.store, "zero", 0);
  await finish(f.store, "zero");
  await drain(f.store);
  const overview = await f.store.getCostOverview(range);
  expect(overview.totals).toMatchObject({
    documents: 5,
    pages: 10,
    fullyCostedDocuments: 2,
    fullyCostedPages: 4,
    fullyCostedAmount: 0.3,
  });
  expect(overview.totals.costs.total).toMatchObject({
    amount: 0.5,
    complete: false,
    reported_calls: 3,
    unreported_calls: 2,
  });
  expect(overview.samples.map((item) => item.id).sort()).toEqual(["priced", "zero"]);
  expect(overview.buckets[0]!.costs.total.amount).toBe(0.5);
  expect((await f.store.getCostOverview(parseCostRange("2026-10-04", "2026-10-05", "day"))).totals.costs.total.amount).toBe(0);
  const receipt = await charge(f.store, "priced", 0.1);
  await receipt.call.finished(receipt.receipt, readModelCallUsage({ usage: { cost: 1000 } }));
  await drain(f.store);
  await f.reopen();
  await drain(f.store);
  expect((await f.store.getCostOverview(range)).totals.costs.total.amount).toBeCloseTo(0.6, 12);
});

test("deleting before backfill preserves metadata and late receipts without resurrecting product records", async () => {
  const f = await fixture();
  await job(f.store);
  await charge(f.store, "job", 0.3);
  await finish(f.store, "job");

  const pending = f.store.modelCallObserver({
    ownerId: "job",
    stage: "extraction",
    model: "new-model",
    configurationRevision: 2,
    now: () => later,
  });

  const id = await pending.started();
  await f.store.deleteExtractionJob({ jobId: "job" });
  await pending.finished(id, readModelCallUsage({ usage: { cost: 0.2 } }));
  await drain(f.store);
  await f.reopen();
  await drain(f.store);
  expect(await f.store.getExtractionJob("job")).toBeNull();
  expect(await f.store.getCostUpload("job")).toMatchObject({
    name: "job.pdf",
    deleted: true,
    pages: 2,
    children: [{ template: "Invoice", deleted: true, costs: { total: { amount: 0.5 } } }],
  });
  expect((await f.store.getCostOverview(range)).totals).toMatchObject({
    documents: 1,
    fullyCostedDocuments: 1,
    fullyCostedAmount: 0.5,
  });
});

async function packet(store: LocalWorkspaceProductStore) {
  await store.createDocumentPacket({
    packetId: "packet",
    templateId: "tpl",
    templateVersion: 1,
    templateTags: [],
    selectedPages: [2, 3, 5, 8],
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: true },
    sourceFileKey: "packet/source.pdf",
    sourceMimeType: "application/pdf",
    sourceName: "packet.pdf",
    sourceFilePageCount: 10,
    submittedAt: uploaded,
  });
  await store.claimPacketRound({ packetId: "packet", updatedAt: later, configurationSnapshot: testModelSnapshot });
}

test("split children retain resolved template names when costs were projected before materialization", async () => {
  const f = await fixture();
  await packet(f.store);

  const planned = (await f.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [[2, 3], [5, 8]],
    exclusions: [],
    updatedAt: later,
  }))!;

  await drain(f.store);

  for (const slot of planned.child_slots) {
    await f.store.materializePacketChild({
      packetId: "packet",
      jobId: slot.job_id,
      sourceFileKey: `${slot.job_id}/source.pdf`,
      sourceFilePageCount: slot.pages.length,
      updatedAt: later,
    });
    await charge(f.store, slot.job_id, 0.2);
    await finish(f.store, slot.job_id);
    await drain(f.store);
  }

  expect((await f.store.getCostOverview(range)).samples.map((document) => document.template)).toEqual(["Invoice", "Invoice"]);
  await f.store.updateTemplate({ templateId: "tpl", name: "Renamed invoice", updatedAt: later });
  await f.store.deleteDocumentPacket({ packetId: "packet" });
  await drain(f.store);
  expect((await f.store.getCostUpload("packet"))!.children.map((document) => document.template)).toEqual(["Invoice", "Invoice"]);
});

test("the export lists every upload in range oldest first with its documents", async () => {
  const f = await fixture();
  await packet(f.store);

  const planned = (await f.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [[2, 3], [5, 8]],
    exclusions: [],
    updatedAt: later,
  }))!;

  for (const slot of planned.child_slots) {
    await f.store.materializePacketChild({
      packetId: "packet",
      jobId: slot.job_id,
      sourceFileKey: `${slot.job_id}/source.pdf`,
      sourceFilePageCount: slot.pages.length,
      updatedAt: later,
    });
    await charge(f.store, slot.job_id, 0.2);
    await finish(f.store, slot.job_id);
  }

  await job(f.store, "single");
  await charge(f.store, "single", 0.3);
  await finish(f.store, "single");
  await drain(f.store);

  const exported = await f.store.listCostExport(range);
  expect(exported.truncated).toBe(false);
  expect(exported.uploadCount).toBe(2);
  const capped = await f.store.listCostExport(range, 1);
  expect([capped.truncated, capped.uploadCount, capped.uploads.map((upload) => upload.id)]).toEqual([true, 2, ["packet"]]);
  expect(exported.uploads.map((upload) => [upload.id, upload.children.length])).toEqual([
    ["packet", 2],
    ["single", 1],
  ]);
  expect(exported.uploads[0]!.children.map((document) => document.template)).toEqual(["Invoice", "Invoice"]);
  expect(exported.uploads[1]!.children[0]!.costs.total.amount).toBe(0.3);
  expect((await f.store.listCostExport(parseCostRange("2026-10-04", "2026-10-05", "day"))).uploads).toEqual([]);
});

test("cost snapshots preserve the Template label across rename, deletion and reopening", async () => {
  const f = await fixture();

  await job(f.store);
  await charge(f.store, "job", 0.25);
  await finish(f.store, "job");
  await drain(f.store);
  await f.store.updateTemplate({ templateId: "tpl", name: "Renamed invoice", updatedAt: later });
  await f.store.deleteExtractionJob({ jobId: "job" });
  await f.reopen();
  await drain(f.store);

  expect((await f.store.getCostUpload("job"))?.children[0]).toMatchObject({ template: "Invoice", deleted: true });
  expect((await f.store.getCostOverview(range)).totals.costs.total.amount).toBe(0.25);
});

test("packet totals reconcile after child and parent deletion, retain original pages, and exclude overhead from averages", async () => {
  const f = await fixture();
  await packet(f.store);
  await charge(f.store, "packet", 0.4, "split");

  const planned = (await f.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [[2, 3], [5]],
    exclusions: [{ page: 8, reason: "Blank", verified_blank: true }],
    updatedAt: later,
  }))!;

  for (const slot of planned.child_slots) {
    await f.store.materializePacketChild({
      packetId: "packet",
      jobId: slot.job_id,
      sourceFileKey: `${slot.job_id}/source.pdf`,
      sourceFilePageCount: slot.pages.length,
      updatedAt: later,
    });
    await charge(f.store, slot.job_id, 0.2);
    await finish(f.store, slot.job_id);
  }

  await drain(f.store);
  const before = await f.store.getCostOverview(range);
  expect(before.totals.costs.total.amount).toBeCloseTo(0.8, 12);
  expect(before.totals.fullyCostedAmount).toBeCloseTo(0.7, 12);
  expect(before.totals).toMatchObject({ documents: 2, pages: 3, fullyCostedPages: 3 });
  const details = (await f.store.getCostUpload("packet"))!;
  expect(details.costs.excluded_pages_cost?.amount).toBeCloseTo(0.1, 12);
  expect(details.children.flatMap((child) => child.pageNumbers).sort()).toEqual([2, 3, 5]);
  expect(details.children.every((child) => child.created_at === uploaded)).toBe(true);
  await f.store.deleteExtractionJob({ jobId: planned.child_slots[0]!.job_id });
  await drain(f.store);
  expect((await f.store.getCostOverview(range)).totals.costs.total.amount).toBeCloseTo(0.8, 12);
  await f.store.deleteDocumentPacket({ packetId: "packet" });
  await drain(f.store);
  await f.reopen();
  await drain(f.store);
  const deleted = (await f.store.getCostUpload("packet"))!;
  expect(deleted.deleted).toBe(true);
  expect(deleted.children.every((child) => child.deleted)).toBe(true);
  expect(deleted.documentCount).toBe(2);
  expect(
    deleted.children.reduce(
      (sum, child) => sum + child.costs.total.amount!,
      deleted.costs.excluded_pages_cost!.amount!,
    ),
  ).toBeCloseTo(deleted.costs.total.amount!, 12);
});

test("all-blank packets contribute spend but never documents or a zero unit cost", async () => {
  const f = await fixture();
  await packet(f.store);
  await charge(f.store, "packet", 0.4, "split");
  const exclusions = [2, 3, 5, 8].map((page) => ({ page, reason: "Blank", verified_blank: true }));
  await f.store.recordPacketAssessment({
    packetId: "packet",
    round: 1,
    reason: "Blank",
    evidence: [],
    groups: [],
    exclusions,
    updatedAt: later,
  });
  await f.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [],
    exclusions,
    updatedAt: later,
  });
  await drain(f.store);
  expect((await f.store.getCostOverview(range)).totals).toMatchObject({
    documents: 0,
    fullyCostedDocuments: 0,
    costs: { total: { amount: 0.4 } },
  });
  expect(await f.store.getCostUpload("packet")).toMatchObject({ children: [], excludedPageNumbers: [2, 3, 5, 8] });
});

test("bulk packet deletion retains history with linear accounting writes", async () => {
  const f = await fixture();
  const pages = Array.from({ length: 80 }, (_, index) => index + 1);
  await f.store.createDocumentPacket({
    packetId: "packet",
    templateId: "tpl",
    templateVersion: 1,
    templateTags: [],
    selectedPages: pages,
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    sourceFileKey: "packet/source.pdf",
    sourceMimeType: "application/pdf",
    sourceName: "packet.pdf",
    sourceFilePageCount: pages.length,
    submittedAt: uploaded,
  });
  await f.store.claimPacketRound({ packetId: "packet", updatedAt: later, configurationSnapshot: testModelSnapshot });
  await charge(f.store, "packet", 0.8, "split");

  const planned = (await f.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: pages.map((page) => [page]),
    exclusions: [],
    updatedAt: later,
  }))!;

  for (const slot of planned.child_slots)
    await f.store.materializePacketChild({
      packetId: "packet",
      jobId: slot.job_id,
      sourceFileKey: `${slot.job_id}/source.pdf`,
      sourceFilePageCount: 1,
      updatedAt: later,
    });
  await drain(f.store);
  const db = testProductQueries(f.path);
  await configureCostTrigger(f.path.stateDirectory, `
    CREATE TABLE observed_cost_writes(n integer);
    INSERT INTO observed_cost_writes VALUES (0);
    GRANT SELECT, UPDATE ON observed_cost_writes TO PUBLIC;
    CREATE FUNCTION observe_cost_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE observed_cost_writes SET n=n+1;
      RETURN NEW;
    END $$;
    CREATE TRIGGER observe_cost_write AFTER UPDATE ON cost_documents FOR EACH ROW EXECUTE FUNCTION observe_cost_write();
  `);
  await f.store.deleteDocumentPacket({ packetId: "packet" });
  await drain(f.store);
  expect(
    (await db.get<{ n: number }>("SELECT n FROM observed_cost_writes"))!.n,
  ).toBeLessThanOrEqual(pages.length * 4);

  expect((await f.store.getCostUpload("packet"))?.children).toHaveLength(pages.length);
  expect((await f.store.getCostUpload("packet"))?.children.every((child) => child.deleted)).toBe(true);
  expect((await f.store.getCostOverview(range)).totals.costs.total.amount).toBeCloseTo(0.8, 12);
});

test("bounded pagination searches sparse matches without truncation and sorts the full range", async () => {
  const f = await fixture();

  for (let i = 0; i < 241; i++) {
    const id = `job_${String(i).padStart(4, "0")}`;
    await job(f.store, id, `2026-09-${i % 2 ? "01" : "02"}T10:00:00.000Z`, 1 + (i % 3));
    await charge(f.store, id, i % 7);
    await finish(f.store, id);
  }

  await drain(f.store);

  for (const sort of ["recent", "total", "perPage"] as const) {
    const ids: string[] = [];
    const amounts: number[] = [];
    let cursor: string | null = null;

    do {
      const page = await f.store.listCostUploads({ ...range, sort, kind: "all", search: "", cursor });
      expect(page.items.length).toBeLessThanOrEqual(50);
      ids.push(...page.items.map((item) => item.id));
      amounts.push(
        ...page.items.map((item) =>
          sort === "perPage" ? item.costs.total.amount! / item.pages : item.costs.total.amount!,
        ),
      );
      cursor = page.cursor;
    } while (cursor);

    expect(ids.length).toBe(241);
    expect(new Set(ids).size).toBe(241);

    if (sort !== "recent") expect(amounts).toEqual([...amounts].sort((a, b) => b - a));
  }

  let cursor: string | null = null,
    requests = 0;

  const found: string[] = [];

  do {
    const page = await f.store.listCostUploads({ ...range, sort: "recent", kind: "all", search: "job_0001.pdf", cursor });
    found.push(...page.items.map((item) => item.id));
    cursor = page.cursor;
    requests += 1;
  } while (cursor);

  expect(found).toEqual(["job_0001"]);
  expect(requests).toBe(1);
  // Short literal terms use bounded scans and still reach older matches.
  let shortCursor: string | null = null;
  const shortFound: string[] = [];

  do {
    const page = await f.store.listCostUploads({ ...range, sort: "recent", kind: "all", search: "01", cursor: shortCursor });
    shortFound.push(...page.items.map((item) => item.id));
    shortCursor = page.cursor;
  } while (shortCursor);

  expect(new Set(shortFound).size).toBe(shortFound.length);
  expect(shortFound).toContain("job_0001");
  const page = await f.store.listCostUploads({ ...range, sort: "total", kind: "all", search: "" });
  expect(async () =>
    await f.store.listCostUploads({ ...range, sort: "recent", kind: "all", search: "", cursor: page.cursor }),
  ).toThrow("Invalid cost cursor");
});

test("sampling is bounded, stable, complete-only and weighted by the exact bucket populations", async () => {
  const f = await fixture();

  // Seeding through the production APIs performs thousands of durable writes;
  // slower CI disks need more than the default five seconds for this fixture.
  for (let i = 0; i < 600; i++) {
    await job(f.store, `job_${i}`);
    await charge(f.store, `job_${i}`, i / 10000);
    await finish(f.store, `job_${i}`);
  }

  await drain(f.store);
  const summary = await f.store.getCostOverview(range);
  expect(summary.sampled).toBe(true);
  expect(summary.samples.length).toBe(512);
  expect(summary.samples.reduce((sum, item) => sum + item.weight, 0)).toBeCloseTo(600, 8);
  expect((await f.store.getCostOverview(range)).samples.map((item) => item.id)).toEqual(summary.samples.map((item) => item.id));
}, 15000);

test("summary transactions roll back together and resume after a failed update", async () => {
  const f = await fixture();
  await job(f.store);
  await charge(f.store, "job", 0.3);
  await drain(f.store);
  await configureCostTrigger(f.path.stateDirectory, `
    CREATE FUNCTION reject_cost_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'retry later';
    END $$;
    CREATE TRIGGER reject_cost_update BEFORE UPDATE ON cost_uploads FOR EACH ROW EXECUTE FUNCTION reject_cost_update();
  `);
  await charge(f.store, "job", 0.2);
  await expect(f.store.processCostUpdates(50, 1000)).rejects.toThrow("retry later");
  expect((await f.store.getCostOverview(range)).totals.costs.total.amount).toBe(0.3);
  await configureCostTrigger(f.path.stateDirectory, "DROP TRIGGER reject_cost_update ON cost_uploads");
  await f.reopen();
  await drain(f.store);
  expect((await f.store.getCostOverview(range)).totals.costs.total.amount).toBe(0.5);
});

test("buckets equal SQL re-aggregation of upload snapshots across deletion, late receipts, UTC boundaries, packets and unknown costs", async () => {
  const f = await fixture();
  const db = testProductQueries(f.path);
  await job(f.store, "earlier", "2026-08-30T00:00:00.000Z");
  await charge(f.store, "earlier", 0.05);
  await finish(f.store, "earlier");

  for (const [id, at, amounts] of [
    ["zero", uploaded, [0]], ["unknown", uploaded, [null]], ["partial", uploaded, [0.2, null]], ["retried", uploaded, [0.1, 0.15]],
    ["before-midnight", "2026-09-01T23:59:59.999Z", [0.07]], ["after-midnight", "2026-09-02T00:00:00.000Z", [0.09]],
  ] as const) {
    await job(f.store, id, at);

    for (const amount of amounts) await charge(f.store, id, amount);
    await finish(f.store, id);
  }

  await packet(f.store);
  await charge(f.store, "packet", 0.4, "split");

  const planned = (await f.store.acceptDocumentPacketPlan({
    packetId: "packet", revision: 1, expectedRound: 1, groups: [[2, 3], [5]],
    exclusions: [{ page: 8, reason: "Blank", verified_blank: true }], updatedAt: later,
  }))!;

  for (const slot of planned.child_slots) {
    await f.store.materializePacketChild({
      packetId: "packet", jobId: slot.job_id, sourceFileKey: `${slot.job_id}/source.pdf`, sourceFilePageCount: slot.pages.length, updatedAt: later,
    });
    await charge(f.store, slot.job_id, 0.2);
    await finish(f.store, slot.job_id);
  }

  await drain(f.store);
  await expectBucketsMatchUploads(db);

  // Deleted history stays in its buckets, and a receipt finishing after deletion still lands there.
  const pending = f.store.modelCallObserver({ ownerId: "retried", stage: "extraction", model: "model", configurationRevision: 1, now: () => later });
  const late = await pending.started();
  await f.store.deleteExtractionJob({ jobId: "retried" });
  await f.store.deleteExtractionJob({ jobId: planned.child_slots[0]!.job_id });
  await pending.finished(late, readModelCallUsage({ usage: { cost: 0.3 } }));
  await drain(f.store);
  expect(await expectBucketsMatchUploads(db)).toBe(7);

  const { uploads } = await readCostAccounting(db);

  for (const window of [range, parseCostRange("2026-09-01T23:00:00.000Z", "2026-09-02T01:00:00.000Z", "hour")]) {
    const overview = await f.store.getCostOverview(window);
    const duration = Date.parse(window.end) - Date.parse(window.start);
    const previousStart = new Date(Date.parse(window.start) - duration).toISOString();
    expectSameMetrics(overview.totals, sumUploadMetrics(uploads, window.start, window.end), `${window.start} totals`);

    for (const bucket of overview.buckets) {
      const end = new Date(Date.parse(bucket.start) + (window.unit === "hour" ? 3_600_000 : 86_400_000)).toISOString();
      expectSameMetrics(bucket, sumUploadMetrics(uploads, bucket.start, end), bucket.key);
    }

    // History reaches back past both prior windows, so each overview compares against one.
    expectSameMetrics(overview.previous!, sumUploadMetrics(uploads, previousStart, window.start), `${window.start} previous`);
    expect(overview.samples.reduce((sum, sample) => sum + sample.weight, 0)).toBeCloseTo(overview.totals.fullyCostedDocuments, 12);
  }

  // UTC attribution: the last millisecond of a day and the first of the next fall in different hours and days.
  const hours = parseCostRange("2026-09-01T23:00:00.000Z", "2026-09-02T01:00:00.000Z", "hour");
  const hourly = await f.store.getCostOverview(hours);
  expect(hourly.buckets.map((bucket) => [bucket.key, bucket.documents, bucket.costs.total.amount])).toEqual([
    ["2026-09-01T23", 1, 0.07], ["2026-09-02T00", 1, 0.09],
  ]);
  expect(hourly.samples.map((sample) => sample.id)).toEqual(["before-midnight", "after-midnight"]);
  expect((await f.store.listCostUploads({ ...hours, sort: "total", kind: "all", search: "" })).items.map((item) => item.id))
    .toEqual(["after-midnight", "before-midnight"]);
});

test("range validation enforces complete UTC buckets and twelve-month bounded queries", () => {
  expect(parseCostRange("2025-01-01", "2026-01-01", "day").unit).toBe("day");

  for (const [from, to, unit] of [
    ["2025-01-01", "2027-01-01", "day"],
    ["2026-01-01T01:02Z", "2026-01-02T01:02Z", "hour"],
    ["bad", "bad", "day"],
    ["2026-01-01", "2026-01-01", "day"],
  ])
    expect(() => parseCostRange(from!, to!, unit!)).toThrow();
});

async function configureCostTrigger(stateDirectory: string, sql: string) {
  const pool = createPostgresPool(testProductDatabase(stateDirectory).url, { max: 1 });

  try {
    await pool.query(sql);
  } finally {
    await pool.end();
  }
}
