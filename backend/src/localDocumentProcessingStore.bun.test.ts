import { testModelSnapshot } from "./testing/workspaceModelFixture";
import { type SQLQueryBindings, Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore } from "./localWorkspaceProductStore";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const at = "2026-10-02T12:00:00.000Z";

const earlier = "2026-09-01T12:00:00.000Z";

const fields = [{ id: "total", name: "Total", description: "Amount due", data_type: "number" as const }];

async function harness() {
  const stateDirectory = await mkdtemp(join(tmpdir(), "document-processing-store-"));
  let store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });
  cleanup.push(async () => {
    store.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  store.createTemplate({
    templateId: "invoice",
    name: "Invoice",
    description: "Payment due",
    fields,
    tags: ["finance"],
    createdAt: at,
  });
  store.createTemplate({
    templateId: "receipt",
    name: "Receipt",
    description: "Payment received",
    fields,
    tags: ["paid"],
    createdAt: at,
  });

  return {
    get store() {
      return store;
    },
    path: join(stateDirectory, "data/workspaces/test.sqlite"),
    reopen() {
      store.close();
      store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });

      return store;
    },
  };
}

function queued(store: LocalWorkspaceProductStore, jobId = "job_auto", templateId: string | null = null) {
  return store.createQueuedExtractionJob({
    jobId,
    templateId,
    templateVersion: templateId ? 1 : null,
    templateTags: ["finance"],
    sourceFileKey: `${jobId}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName: "Acme invoice packet.pdf",
    sourceFilePageCount: 2,
    submittedAt: at,
  });
}

function packet(
  store: LocalWorkspaceProductStore,
  packetId = "packet",
  overrides: Partial<Parameters<LocalWorkspaceProductStore["createDocumentPacket"]>[0]> = {},
) {
  return store.createDocumentPacket({
    packetId,
    templateId: "invoice",
    templateVersion: 1,
    templateTags: ["finance"],
    selectedPages: [1, 2],
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    sourceFileKey: `${packetId}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName: "Packet.pdf",
    sourceFilePageCount: 2,
    submittedAt: at,
    ...overrides,
  });
}

const round = (store: LocalWorkspaceProductStore, packetId = "packet") =>
  store.claimPacketRound({ packetId, updatedAt: at, configurationSnapshot: testModelSnapshot })!;

const accept = (store: LocalWorkspaceProductStore, packetId = "packet", expectedRound = 1) =>
  store.acceptDocumentPacketPlan({
    packetId,
    revision: 1,
    expectedRound,
    groups: [[1], [2]],
    exclusions: [],
    updatedAt: at,
  });

const blank = (page: number) => ({ page, reason: "Independently verified blank", verified_blank: true });

test("migration from the v10 jobs schema preserves rowids, search, counts, results and source ownership", async () => {
  const h = await harness();
  queued(h.store, "legacy", "invoice");
  h.store.close();
  const db = new Database(h.path);

  const readMigrations = (database: Database) =>
    database
      .query<{ version: number; applied_at: string }, []>(
        "SELECT version, applied_at FROM product_schema_version ORDER BY version",
      )
      .all();

  const freshVersions = readMigrations(db).map(({ version }) => version);
  expect(freshVersions).toEqual(Array.from({ length: 21 }, (_, index) => index + 1));
  const rowid = db.query("SELECT rowid FROM jobs WHERE id='legacy'").get();
  // Recreate the previous nonnullable jobs schema and remove later feature tables.
  // Preserve the populated Template, Source, search and count data.
  db.transaction(() => {
    // Remove the later dashboard migration before recreating a v10 database;
    // its triggers intentionally depend on the routing tables introduced in v11.
    const costTriggers = db
      .query<{ name: string }, SQLQueryBindings[]>(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'cost_%'",
      )
      .all();

    for (const { name } of costTriggers) db.exec(`DROP TRIGGER ${name}`);

    for (const table of [
      "cost_upload_search",
      "cost_uploads",
      "cost_documents",
      "cost_buckets",
      "cost_dirty",
      "cost_backfill",
      "model_call_costs",
    ])
      db.exec(`DROP TABLE ${table}`);
    db.exec("DELETE FROM product_schema_version WHERE version BETWEEN 12 AND 14");

    const schema = db
      .query<{ sql: string }, SQLQueryBindings[]>("SELECT sql FROM sqlite_master WHERE name='jobs'")
      .get()!.sql;

    const auxiliaries = db
      .query<{ sql: string }, SQLQueryBindings[]>(
        "SELECT sql FROM sqlite_master WHERE tbl_name='jobs' AND type IN ('index','trigger') AND sql IS NOT NULL",
      )
      .all();

    const columns = db
      .query<{ name: string }, SQLQueryBindings[]>("PRAGMA table_info(jobs)")
      .all()
      .map(({ name }) => `"${name}"`)
      .join(",");

    db.exec(
      schema
        .replace(/CREATE TABLE\s+"?jobs"?/i, "CREATE TABLE jobs_v10")
        .replace(/template_id TEXT,/i, "template_id TEXT NOT NULL,")
        .replace(/template_version INTEGER,/i, "template_version INTEGER NOT NULL,")
        .replace(/,\s*'awaiting_template'/, ""),
    );
    db.exec(`INSERT INTO jobs_v10(rowid,${columns}) SELECT rowid,${columns} FROM jobs`);
    db.exec("DROP TABLE jobs; ALTER TABLE jobs_v10 RENAME TO jobs");

    for (const auxiliary of auxiliaries) db.exec(auxiliary.sql);
    db.exec("DROP TABLE document_packet_children; DROP TABLE document_packets; DROP TABLE document_routing");

    for (const name of [
      "classification_model_name",
      "classification_supports_pdf_input",
      "classification_supports_structured_output",
    ])
      db.exec(`ALTER TABLE workspace_model_configuration DROP COLUMN ${name}`);
    db.exec(
      "DELETE FROM product_schema_version WHERE version IN (11, 21); DELETE FROM job_status_totals WHERE status='awaiting_template'",
    );
    db.query(
      "INSERT INTO job_results(job_id,field_id,status,answer_json,normalized_value,created_at,updated_at) VALUES('legacy','total','ok','123','123',?,?)",
    ).run(at, at);
  })();
  db.close();
  const store = h.reopen();
  expect(store.getExtractionJobCounts().total).toBe(1);
  expect(store.getExtractionJobCounts()).toMatchObject({
    total: 1,
    status_counts: { queued: 1, awaiting_template: 0 },
  });
  expect(store.listExtractionJobs({ search: "Acme" }).map((job) => job.job_id)).toEqual(["legacy"]);
  expect(store.getExtractionJobResults("legacy")[0]?.answer).toBe(123);
  expect(store.getProcessingSource("legacy")?.source_file_key).toBe("legacy/source.pdf");
  const after = new Database(h.path);
  expect(after.query("SELECT rowid FROM jobs WHERE id='legacy'").get()).toEqual(rowid);
  const upgradedMigrations = readMigrations(after);
  expect(upgradedMigrations.map(({ version }) => version)).toEqual(freshVersions);
  after.close();
  queued(store);
  store.holdDocumentRouting({ jobId: "job_auto", reason: "No match", updatedAt: at });
  expect(store.getExtractionJobCounts()).toMatchObject({
    total: 2,
    status_counts: { queued: 1, awaiting_template: 1 },
  });
  store.deleteExtractionJob({ jobId: "legacy" });
  expect(store.getExtractionJobCounts().total).toBe(1);
  expect(h.reopen().listExtractionJobs({ search: "Acme" })).toHaveLength(1);
  const reopened = new Database(h.path);
  expect(readMigrations(reopened)).toEqual(upgradedMigrations);
  reopened.close();
});

test("processing JSON written by the store decodes after reopening, including unset and assessed values", async () => {
  const h = await harness();
  queued(h.store);
  const processingPolicy = { enable_smart_splitting: true, exclude_blank_pages: true };
  packet(h.store, "packet", { processingPolicy });
  h.reopen();
  expect(h.store.getDocumentRouting("job_auto")).toMatchObject({
    template_tags: ["finance"],
    source_pages: null,
    candidates: [],
    evidence: [],
    configuration_snapshot: null,
  });
  expect(h.store.getDocumentPacket("packet")).toMatchObject({
    plan: { groups: [], exclusions: [] },
    evidence: [],
    configuration_snapshot: null,
    child_slots: [],
  });

  h.store.claimRoutingRound({ jobId: "job_auto", updatedAt: at, configurationSnapshot: testModelSnapshot });
  h.store.recordRoutingAssessment({
    jobId: "job_auto",
    round: 1,
    reason: "Invoice header",
    evidence: ["Invoice number"],
    updatedAt: at,
  });
  round(h.store);
  const groups = [[1]];
  const exclusions = [blank(2)];

  const assessment = {
    packetId: "packet",
    round: 1,
    reason: "One document",
    evidence: ["Page 2 is empty"],
    groups,
    exclusions,
    updatedAt: at,
  };

  h.store.recordPacketAssessment({
    ...assessment,
    exclusions: [{ page: 2, reason: "Awaiting blank verification" }],
  });
  expect(h.reopen().getDocumentPacket("packet")?.plan.exclusions).toEqual([
    { page: 2, reason: "Awaiting blank verification" },
  ]);
  h.store.recordPacketAssessment(assessment);

  const accepted = h.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups,
    exclusions,
    updatedAt: at,
  })!;

  const jobId = accepted.child_slots[0]!.job_id;
  h.reopen();
  expect(h.store.getDocumentRouting("job_auto")).toMatchObject({
    candidates: [{ id: "invoice", name: "Invoice", description: "Payment due", template_version: 1, tags: ["finance"] }],
    evidence: ["Invoice number"],
    configuration_snapshot: testModelSnapshot,
  });
  expect(h.store.getDocumentPacket("packet")).toMatchObject({
    template_tags: ["finance"],
    selected_pages: [1, 2],
    processing_policy: processingPolicy,
    plan: { groups: [{ pages: [1] }], exclusions },
    evidence: assessment.evidence,
    configuration_snapshot: testModelSnapshot,
    child_slots: [{ job_id: jobId, pages: [1] }],
  });
  expect(h.store.getDocumentPacketChild("packet", jobId)).toMatchObject({ pages: [1], template_tags: ["finance"] });
  h.store.materializePacketChild({
    packetId: "packet",
    jobId,
    sourceFileKey: "child/source.pdf",
    sourceFilePageCount: 1,
    updatedAt: at,
  });
  expect(h.reopen().getExtractionJobSummary(jobId)).toMatchObject({ source_pages: [1], parent_packet_id: "packet" });
});

test("snapshots from the original Bun processor still decode from routing and packet rows", async () => {
  const h = await harness();
  queued(h.store);
  packet(h.store);

  // The v11 Bun processor wrote the revision first. Go writes it last.
  const oldSnapshot = JSON.stringify({
    revision: 3,
    model_name: "old/model",
    gateway_url: "http://127.0.0.1:1/v1",
    supports_pdf_input: false,
    supports_structured_output: true,
    sequential_calls: true,
  });

  using db = new Database(h.path);
  db.query("UPDATE document_routing SET configuration_snapshot=? WHERE job_id='job_auto'").run(oldSnapshot);
  db.query("UPDATE document_packets SET configuration_snapshot=? WHERE id='packet'").run(oldSnapshot);
  h.reopen();
  expect(JSON.stringify(h.store.getDocumentRouting("job_auto")?.configuration_snapshot)).toBe(oldSnapshot);
  expect(JSON.stringify(h.store.getDocumentPacket("packet")?.configuration_snapshot)).toBe(oldSnapshot);
});

test.each([
  ["template_tags", "[1]"],
  ["source_pages", '["1"]'],
  ["candidates", '[{"id":"invoice","name":"Invoice","description":null,"template_version":1,"tags":[false]}]'],
  ["evidence", '["Invoice",null]'],
  ["configuration_snapshot", ""],
])("routing rejects invalid persisted %s from single and batch reads", async (column, raw) => {
  const h = await harness();
  queued(h.store);
  using db = new Database(h.path);
  db.query(`UPDATE document_routing SET ${column}=? WHERE job_id='job_auto'`).run(raw);
  const message = `Invalid persisted JSON in document_routing.${column}`;
  expect(() => h.store.getDocumentRouting("job_auto")).toThrow(message);
  expect(() => h.store.getExtractionJobSummaries(["job_auto"])).toThrow(message);
});

test.each([
  ["template_tags", '"finance"'],
  ["selected_pages", "[1,false]"],
  ["processing_policy", '{"enable_smart_splitting":true,"exclude_blank_pages":0}'],
  ["groups_json", '[[1],["2"]]'],
  ["exclusions_json", '[{"page":2,"reason":"Blank","verified_blank":"true"}]'],
  ["evidence", "[false]"],
  ["configuration_snapshot", JSON.stringify({ ...testModelSnapshot, supports_pdf_input: "true" })],
])("packet rejects invalid persisted %s", async (column, raw) => {
  const h = await harness();
  packet(h.store);
  using db = new Database(h.path);
  db.query(`UPDATE document_packets SET ${column}=? WHERE id='packet'`).run(raw);
  expect(() => h.store.getDocumentPacket("packet")).toThrow(`Invalid persisted JSON in document_packets.${column}`);
});

test("packet child pages are validated in both the slot list and the single-child read", async () => {
  const h = await harness();
  packet(h.store);
  round(h.store);
  const jobId = accept(h.store)!.child_slots[0]!.job_id;
  using db = new Database(h.path);
  db.query("UPDATE document_packet_children SET pages=? WHERE job_id=?").run("[1", jobId);
  const message = "Invalid persisted JSON in document_packet_children.pages";
  expect(() => h.store.getDocumentPacket("packet")).toThrow(message);
  expect(() => h.store.getDocumentPacketChild("packet", jobId)).toThrow(message);
});

test("routing binds only the assessed metadata, tags and exact field version, and keeps its budget across restart", async () => {
  const h = await harness();
  queued(h.store);

  const claim = () =>
    h.store.claimRoutingRound({ jobId: "job_auto", updatedAt: at, configurationSnapshot: testModelSnapshot })!;

  expect(claim().candidates[0]).toMatchObject({ id: "invoice", template_version: 1 });
  h.store.updateTemplate({
    templateId: "invoice",
    fields: [{ ...fields[0]!, description: "New total guidance" }],
    updatedAt: at,
  });
  expect(
    h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 1, updatedAt: at }),
  ).toBe(false);
  h.reopen();
  expect(claim().routing_rounds).toBe(2);
  h.store.updateTemplate({ templateId: "invoice", description: "Changed applicability", updatedAt: at });
  expect(
    h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 2, updatedAt: at }),
  ).toBe(false);
  expect(claim().routing_rounds).toBe(3);
  expect(claim()).toBeNull();
  expect(
    h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 2, updatedAt: at }),
  ).toBe(false);
  expect(
    h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 3, updatedAt: at }),
  ).toBe(true);
  h.store.updateTemplate({
    templateId: "invoice",
    fields: [{ ...fields[0]!, description: "A third version" }],
    updatedAt: at,
  });
  expect(h.store.getExtractionJobSummary("job_auto")?.template_version).toBe(2);
  expect(h.reopen().getDocumentRouting("job_auto")).toMatchObject({ routing_rounds: 3, routing_status: "resolved" });
});

test("tag removal prevents an automatic bind, while manual resolution is single-winner and may choose another authorized template", async () => {
  const h = await harness();
  queued(h.store);
  h.store.claimRoutingRound({ jobId: "job_auto", updatedAt: at, configurationSnapshot: testModelSnapshot });
  h.store.updateTemplate({ templateId: "invoice", tags: [], updatedAt: at });
  expect(
    h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 1, updatedAt: at }),
  ).toBe(false);
  h.store.holdDocumentRouting({ jobId: "job_auto", reason: "Candidate changed", updatedAt: at });
  expect(h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "receipt", manual: true, updatedAt: at })).toBe(
    true,
  );
  expect(h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", manual: true, updatedAt: at })).toBe(
    false,
  );
  expect(h.store.getExtractionJobSummary("job_auto")?.template_id).toBe("receipt");
});

test("packet commit rejects late rounds and concurrent manual revisions without changing stable child identities", async () => {
  const h = await harness();
  packet(h.store);
  round(h.store);
  round(h.store);
  expect(accept(h.store, "packet", 1)).toBeNull();
  expect(
    h.store.recordPacketAssessment({
      packetId: "packet",
      round: 1,
      reason: "Late result",
      evidence: [],
      updatedAt: at,
    }),
  ).toBe(false);
  h.store.holdDocumentPacket({ packetId: "packet", reason: "Boundary remains uncertain", updatedAt: at });
  const input = { packetId: "packet", revision: 1, manual: true, groups: [[1], [2]], exclusions: [], updatedAt: at };
  expect(h.store.acceptDocumentPacketPlan({ ...input, revision: 0 })).toBeNull();
  const accepted = h.store.acceptDocumentPacketPlan(input)!;
  expect(accepted.child_slots).toHaveLength(2);
  expect(h.store.acceptDocumentPacketPlan(input)).toBeNull();
  expect(h.reopen().getDocumentPacket("packet")?.child_slots).toEqual(accepted.child_slots);
});

test("stable fan-out pins the packet's explicit version and cannot resurrect a deleted child or packet", async () => {
  const h = await harness();
  packet(h.store);
  round(h.store);
  const accepted = accept(h.store)!;
  const [one, two] = accepted.child_slots;
  h.store.updateTemplate({
    templateId: "invoice",
    fields: [{ ...fields[0]!, description: "Changed later" }],
    updatedAt: at,
  });
  h.store.deleteTemplate({ templateId: "invoice", deletedAt: at });

  const materialize = (jobId: string) =>
    h.store.materializePacketChild({
      packetId: "packet",
      jobId,
      sourceFileKey: `${jobId}/source.pdf`,
      sourceFilePageCount: 1,
      updatedAt: at,
    });

  expect(materialize(one!.job_id)?.template_version).toBe(1);
  expect(materialize(one!.job_id)).toBeNull();
  h.store.deleteExtractionJob({ jobId: one!.job_id });
  h.reopen();
  expect(materialize(one!.job_id)).toBeNull();
  expect(h.store.getDocumentPacket("packet")?.child_slots[0]?.state).toBe("deleted");
  expect(materialize(two!.job_id)?.template_version).toBe(1);
  expect(h.store.finishPacketMaterialization({ packetId: "packet", updatedAt: at })).toBe(true);
  expect(h.store.getExtractionJobSummary(two!.job_id)?.source_pages).toEqual([2]);
  h.store.deleteDocumentPacket({ packetId: "packet" });
  expect(materialize(two!.job_id)).toBeNull();
  expect(h.store.getExtractionJobSummary(two!.job_id)).toBeNull();
  expect(h.store.recoverDocumentPackets({ limit: 100, staleProcessingBefore: at })).toEqual([]);
});

test("zero-child completion requires exact coverage, enabled blank removal, and trusted verification provenance", async () => {
  const h = await harness();
  packet(h.store, "packet", { processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: true } });
  round(h.store);

  const input = {
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [],
    exclusions: [blank(1), blank(2)],
    updatedAt: at,
  };

  expect(() => h.store.acceptDocumentPacketPlan({ ...input, exclusions: [] })).toThrow();
  expect(() => h.store.acceptDocumentPacketPlan({ ...input, exclusions: [blank(1)] })).toThrow();
  expect(() => h.store.acceptDocumentPacketPlan(input)).toThrow("independently verified");
  expect(h.store.getDocumentPacket("packet")?.plan_accepted).toBe(false);
  h.store.recordPacketAssessment({
    packetId: "packet",
    round: 1,
    groups: [],
    exclusions: input.exclusions,
    reason: "All pages independently verified blank",
    evidence: ["No text or marks"],
    updatedAt: at,
  });
  const accepted = h.store.acceptDocumentPacketPlan(input)!;
  expect(accepted).toMatchObject({ status: "completed", outcome: "no_documents", child_slots: [], children: [] });
  expect(h.reopen().getDocumentPacket("packet")).toMatchObject({ status: "completed", outcome: "no_documents" });
  expect(h.store.recoverDocumentPackets({ limit: 100, staleProcessingBefore: at })).toEqual([]);
  expect(h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier })).toMatchObject([{ job_id: "packet" }]);
  packet(h.store, "disabled");
  round(h.store, "disabled");
  expect(() => h.store.acceptDocumentPacketPlan({ ...input, packetId: "disabled" })).toThrow();
});

test("manual allblank review requires independently verified pages, not request booleans", async () => {
  const h = await harness();
  packet(h.store, "packet", { processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: true } });
  h.store.holdDocumentPacket({ packetId: "packet", reason: "Needs review", updatedAt: at });

  const input = {
    packetId: "packet",
    revision: 1,
    manual: true,
    groups: [],
    exclusions: [blank(1), blank(2)],
    updatedAt: at,
  };

  expect(() => h.store.acceptDocumentPacketPlan(input)).toThrow("independently verified");
  expect(() => h.store.acceptDocumentPacketPlan({ ...input, verifiedBlankPages: [1] })).toThrow(
    "independently verified",
  );
  expect(h.store.acceptDocumentPacketPlan({ ...input, verifiedBlankPages: [1, 2] })?.outcome).toBe("no_documents");
});

test("held originals survive cleanup, failed packets get ordinary failure retention, remote originals keep ownership", async () => {
  const h = await harness();
  packet(h.store, "held", { submittedAt: earlier });
  h.store.holdDocumentPacket({ packetId: "held", reason: "Review", updatedAt: earlier });
  packet(h.store, "failed");
  h.store.failDocumentPacket({ packetId: "failed", reason: "Failed processing", updatedAt: at });
  packet(h.store, "remote", { sourceRetained: true, retainedObjectKey: "remote-original" });
  h.store.failDocumentPacket({ packetId: "remote", reason: "Failed processing", updatedAt: at });
  expect(h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier }).map((source) => source.job_id)).toEqual([
    "remote",
  ]);
  expect(
    h.store
      .listRetainedTerminalSourceFiles({ failedBefore: at })
      .map((source) => source.job_id)
      .sort(),
  ).toEqual(["failed", "remote"]);
  expect(h.store.getRetainedSourceFile("remote")?.retained_object_key).toBe("remote-original");
});

test("deleting a cleaned packet still records a durable original cleanup pointer", async () => {
  const h = await harness();
  packet(h.store);
  h.store.markSourceFileCleaned({ jobId: "packet", sourceFileKey: "packet/source.pdf", cleanedAt: at, retainedObjectKey: null });
  expect(h.store.getProcessingSource("packet")).toBeNull();
  expect(h.store.deleteDocumentPacket({ packetId: "packet" })?.sources).toContainEqual({
    job_id: "packet",
    source_file_key: "packet/source.pdf",
    retained_object_key: null,
  });
  expect(h.reopen().listRetainedTerminalSourceFiles({ failedBefore: at })).toContainEqual({
    job_id: "packet",
    source_file_key: "packet/source.pdf",
    retained_object_key: null,
  });
});

test("terminal packet failure cleans crash-left reserved artifacts without deleting committed children", async () => {
  const h = await harness();
  packet(h.store);
  round(h.store);
  const accepted = accept(h.store)!;
  const [committed, abandoned] = accepted.child_slots;
  h.store.materializePacketChild({
    packetId: "packet",
    jobId: committed!.job_id,
    sourceFileKey: "committed/source.pdf",
    sourceFilePageCount: 1,
    updatedAt: at,
  });
  h.store.reservePacketChildSource({
    packetId: "packet",
    jobId: abandoned!.job_id,
    sourceFileKey: "abandoned/source.pdf",
    expectedSourceFileKey: null,
    updatedAt: at,
    retainedObjectKey: "abandoned-remote",
  });
  h.reopen();
  expect(
    h.store.failDocumentPacket({ packetId: "packet", reason: "Could not resume materialization", updatedAt: at }),
  ).toBe(true);
  expect(h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier })).toEqual([
    { job_id: abandoned!.job_id, source_file_key: "abandoned/source.pdf", retained_object_key: "abandoned-remote" },
  ]);
  expect(h.store.getExtractionJobSummary(committed!.job_id)).toMatchObject({ status: "queued" });
  expect(h.store.getDocumentPacket("packet")?.child_slots[1]?.state).toBe("deleted");
  expect(
    h.store.materializePacketChild({
      packetId: "packet",
      jobId: abandoned!.job_id,
      sourceFileKey: "late/source.pdf",
      sourceFilePageCount: 1,
      updatedAt: at,
    }),
  ).toBeNull();
});

test("a stale packet child reservation cannot replace or publish another attempt's Source", async () => {
  const h = await harness();
  packet(h.store);
  round(h.store);
  const [first, second] = accept(h.store)!.child_slots;
  const input = { packetId: "packet", updatedAt: at, sourceFilePageCount: 1 };

  const reserved = h.store.reservePacketChildSource({
    ...input, jobId: first!.job_id, sourceFileKey: "first-attempt", expectedSourceFileKey: null,
  });

  expect(reserved).toBe(true);
  expect(h.store.materializePacketChild({ ...input, jobId: first!.job_id, sourceFileKey: "first-attempt" })).not.toBeNull();
  expect(h.store.reservePacketChildSource({
    ...input, jobId: first!.job_id, sourceFileKey: "stale", expectedSourceFileKey: "first-attempt",
  })).toBe(false);

  expect(h.store.reservePacketChildSource({
    ...input, jobId: second!.job_id, sourceFileKey: "interrupted", expectedSourceFileKey: null,
  })).toBe(true);
  expect(h.reopen().reservePacketChildSource({
    ...input, jobId: second!.job_id, sourceFileKey: "recovered", expectedSourceFileKey: "interrupted",
  })).toBe(true);
  expect(h.store.reservePacketChildSource({
    ...input, jobId: second!.job_id, sourceFileKey: "stale", expectedSourceFileKey: "interrupted",
  })).toBe(false);
  expect(h.store.materializePacketChild({ ...input, jobId: second!.job_id, sourceFileKey: "interrupted" })).toBeNull();
  expect(h.store.materializePacketChild({ ...input, jobId: second!.job_id, sourceFileKey: "recovered" })).not.toBeNull();
  expect(h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier, now: "2026-10-02T12:11:00.000Z" })).toEqual([
    { job_id: second!.job_id, source_file_key: "interrupted", retained_object_key: null },
  ]);
});
