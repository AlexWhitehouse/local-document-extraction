import { createLocalSourceObjectCleanup } from "./localSourceObjectCleanup";
import { createLocalSourceObjectManifest, INSTALLATION_DESTINATION_ID } from "./localSourceObjectManifest";
import { testProductDatabase, testProductQueries } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { testModelSnapshot } from "./testing/workspaceModelFixture";

import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const at = "2026-10-02T12:00:00.000Z";

const earlier = "2026-09-01T12:00:00.000Z";

const fields = [{ id: "total", name: "Total", description: "Amount due", data_type: "number" as const }];

async function harness() {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-processing-store-"), ["test"]);
  let store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });
  cleanup.push(async () => {
    store.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  await store.createTemplate({
    templateId: "invoice",
    name: "Invoice",
    description: "Payment due",
    fields,
    tags: ["finance"],
    createdAt: at,
  });
  await store.createTemplate({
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
    path: { stateDirectory, workspaceId: "test" },
    reopen() {
      store.close();
      store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });

      return store;
    },
  };
}

async function queued(store: LocalWorkspaceProductStore, jobId = "job_auto", templateId: string | null = null) {
  return await store.createQueuedExtractionJob({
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

async function packet(
  store: LocalWorkspaceProductStore,
  packetId = "packet",
  overrides: Partial<Parameters<LocalWorkspaceProductStore["createDocumentPacket"]>[0]> = {},
) {
  return await store.createDocumentPacket({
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

const round = async (store: LocalWorkspaceProductStore, packetId = "packet") =>
  (await store.claimPacketRound({ packetId, updatedAt: at, configurationSnapshot: testModelSnapshot }))!;

const accept = async (store: LocalWorkspaceProductStore, packetId = "packet", expectedRound = 1) =>
  await store.acceptDocumentPacketPlan({
    packetId,
    revision: 1,
    expectedRound,
    groups: [[1], [2]],
    exclusions: [],
    updatedAt: at,
  });

const blank = (page: number) => ({ page, reason: "Independently verified blank", verified_blank: true });

test("processing JSON written by the store decodes after reopening, including unset and assessed values", async () => {
  const h = await harness();
  await queued(h.store);
  const processingPolicy = { enable_smart_splitting: true, exclude_blank_pages: true };
  await packet(h.store, "packet", { processingPolicy });
  h.reopen();
  expect(await h.store.getDocumentRouting("job_auto")).toMatchObject({
    template_tags: ["finance"],
    source_pages: null,
    candidates: [],
    evidence: [],
    configuration_snapshot: null,
  });
  expect(await h.store.getDocumentPacket("packet")).toMatchObject({
    plan: { groups: [], exclusions: [] },
    evidence: [],
    configuration_snapshot: null,
    child_slots: [],
  });

  await h.store.claimRoutingRound({ jobId: "job_auto", updatedAt: at, configurationSnapshot: testModelSnapshot });
  await h.store.recordRoutingAssessment({
    jobId: "job_auto",
    round: 1,
    reason: "Invoice header",
    evidence: ["Invoice number"],
    updatedAt: at,
  });
  await round(h.store);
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

  await h.store.recordPacketAssessment({
    ...assessment,
    exclusions: [{ page: 2, reason: "Awaiting blank verification" }],
  });
  expect((await h.reopen().getDocumentPacket("packet"))?.plan.exclusions).toEqual([
    { page: 2, reason: "Awaiting blank verification" },
  ]);
  await h.store.recordPacketAssessment(assessment);

  const accepted = (await h.store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups,
    exclusions,
    updatedAt: at,
  }))!;

  const jobId = accepted.child_slots[0]!.job_id;
  h.reopen();
  expect(await h.store.getDocumentRouting("job_auto")).toMatchObject({
    candidates: [{ id: "invoice", name: "Invoice", description: "Payment due", template_version: 1, tags: ["finance"] }],
    evidence: ["Invoice number"],
    configuration_snapshot: testModelSnapshot,
  });
  expect(await h.store.getDocumentPacket("packet")).toMatchObject({
    template_tags: ["finance"],
    selected_pages: [1, 2],
    processing_policy: processingPolicy,
    plan: { groups: [{ pages: [1] }], exclusions },
    evidence: assessment.evidence,
    configuration_snapshot: testModelSnapshot,
    child_slots: [{ job_id: jobId, pages: [1] }],
  });
  expect(await h.store.getDocumentPacketChild("packet", jobId)).toMatchObject({ pages: [1], template_tags: ["finance"] });
  await h.store.materializePacketChild({
    packetId: "packet",
    jobId,
    sourceFileKey: "child/source.pdf",
    sourceFilePageCount: 1,
    updatedAt: at,
  });
  expect(await h.reopen().getExtractionJobSummary(jobId)).toMatchObject({ source_pages: [1], parent_packet_id: "packet" });
});

test("snapshots from the original Bun processor still decode from routing and packet rows", async () => {
  const h = await harness();
  await queued(h.store);
  await packet(h.store);

  // The v11 Bun processor wrote the revision first. Go writes it last.
  const oldSnapshot = JSON.stringify({
    revision: 3,
    model_name: "old/model",
    gateway_url: "http://127.0.0.1:1/v1",
    supports_pdf_input: false,
    supports_structured_output: true,
    sequential_calls: true,
  });

  const db = testProductQueries(h.path);
  await db.run("UPDATE document_routing SET configuration_snapshot=$1 WHERE job_id='job_auto'", oldSnapshot);
  await db.run("UPDATE document_packets SET configuration_snapshot=$1 WHERE id='packet'", oldSnapshot);
  h.reopen();
  expect(JSON.stringify((await h.store.getDocumentRouting("job_auto"))?.configuration_snapshot)).toBe(oldSnapshot);
  expect(JSON.stringify((await h.store.getDocumentPacket("packet"))?.configuration_snapshot)).toBe(oldSnapshot);
});

test.each([
  ["template_tags", "[1]"],
  ["source_pages", '["1"]'],
  ["candidates", '[{"id":"invoice","name":"Invoice","description":null,"template_version":1,"tags":[false]}]'],
  ["evidence", '["Invoice",null]'],
  ["configuration_snapshot", ""],
])("routing rejects invalid persisted %s from single and batch reads", async (column, raw) => {
  const h = await harness();
  await queued(h.store);
  const db = testProductQueries(h.path);
  await db.run(`UPDATE document_routing SET ${column}=$1 WHERE job_id='job_auto'`, raw);
  const message = `Invalid persisted JSON in document_routing.${column}`;
  expect(async () => await h.store.getDocumentRouting("job_auto")).toThrow(message);
  expect(async () => await h.store.getExtractionJobSummaries(["job_auto"])).toThrow(message);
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
  await packet(h.store);
  const db = testProductQueries(h.path);
  await db.run(`UPDATE document_packets SET ${column}=$1 WHERE id='packet'`, raw);
  expect(async () => await h.store.getDocumentPacket("packet")).toThrow(`Invalid persisted JSON in document_packets.${column}`);
});

test("packet child pages are validated in both the slot list and the single-child read", async () => {
  const h = await harness();
  await packet(h.store);
  await round(h.store);
  const jobId = (await accept(h.store))!.child_slots[0]!.job_id;
  const db = testProductQueries(h.path);
  await db.run("UPDATE document_packet_children SET pages=$1 WHERE job_id=$2", "[1", jobId);
  const message = "Invalid persisted JSON in document_packet_children.pages";
  expect(async () => await h.store.getDocumentPacket("packet")).toThrow(message);
  expect(async () => await h.store.getDocumentPacketChild("packet", jobId)).toThrow(message);
});

test("routing binds only the assessed metadata, tags and exact field version, and keeps its budget across restart", async () => {
  const h = await harness();
  await queued(h.store);

  const claim = async () =>
    (await h.store.claimRoutingRound({ jobId: "job_auto", updatedAt: at, configurationSnapshot: testModelSnapshot }))!;

  expect((await claim()).candidates[0]).toMatchObject({ id: "invoice", template_version: 1 });
  await h.store.updateTemplate({
    templateId: "invoice",
    fields: [{ ...fields[0]!, description: "New total guidance" }],
    updatedAt: at,
  });
  expect(
    await h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 1, updatedAt: at }),
  ).toBe(false);
  h.reopen();
  expect((await claim()).routing_rounds).toBe(2);
  await h.store.updateTemplate({ templateId: "invoice", description: "Changed applicability", updatedAt: at });
  expect(
    await h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 2, updatedAt: at }),
  ).toBe(false);
  expect((await claim()).routing_rounds).toBe(3);
  expect(await claim()).toBeNull();
  expect(
    await h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 2, updatedAt: at }),
  ).toBe(false);
  expect(
    await h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 3, updatedAt: at }),
  ).toBe(true);
  await h.store.updateTemplate({
    templateId: "invoice",
    fields: [{ ...fields[0]!, description: "A third version" }],
    updatedAt: at,
  });
  expect((await h.store.getExtractionJobSummary("job_auto"))?.template_version).toBe(2);
  expect(await h.reopen().getDocumentRouting("job_auto")).toMatchObject({ routing_rounds: 3, routing_status: "resolved" });
});

test("tag removal prevents an automatic bind, while manual resolution is single-winner and may choose another authorized template", async () => {
  const h = await harness();
  await queued(h.store);
  await h.store.claimRoutingRound({ jobId: "job_auto", updatedAt: at, configurationSnapshot: testModelSnapshot });
  await h.store.updateTemplate({ templateId: "invoice", tags: [], updatedAt: at });
  expect(
    await h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", expectedRound: 1, updatedAt: at }),
  ).toBe(false);
  await h.store.holdDocumentRouting({ jobId: "job_auto", reason: "Candidate changed", updatedAt: at });
  expect(await h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "receipt", manual: true, updatedAt: at })).toBe(
    true,
  );
  expect(await h.store.bindDocumentTemplate({ jobId: "job_auto", templateId: "invoice", manual: true, updatedAt: at })).toBe(
    false,
  );
  expect((await h.store.getExtractionJobSummary("job_auto"))?.template_id).toBe("receipt");
});

test("packet commit rejects late rounds and concurrent manual revisions without changing stable child identities", async () => {
  const h = await harness();
  await packet(h.store);
  await round(h.store);
  await round(h.store);
  expect(await accept(h.store, "packet", 1)).toBeNull();
  expect(
    await h.store.recordPacketAssessment({
      packetId: "packet",
      round: 1,
      reason: "Late result",
      evidence: [],
      groups: [],
      exclusions: [],
      updatedAt: at,
    }),
  ).toBe(false);
  await h.store.holdDocumentPacket({ packetId: "packet", reason: "Boundary remains uncertain", updatedAt: at });
  const input = { packetId: "packet", revision: 1, manual: true, groups: [[1], [2]], exclusions: [], updatedAt: at };
  expect(await h.store.acceptDocumentPacketPlan({ ...input, revision: 0 })).toBeNull();
  const accepted = (await h.store.acceptDocumentPacketPlan(input))!;
  expect(accepted.child_slots).toHaveLength(2);
  expect(await h.store.acceptDocumentPacketPlan(input)).toBeNull();
  expect((await h.reopen().getDocumentPacket("packet"))?.child_slots).toEqual(accepted.child_slots);
});

test("stable fan-out pins the packet's explicit version and cannot resurrect a deleted child or packet", async () => {
  const h = await harness();
  await packet(h.store);
  await round(h.store);
  const accepted = (await accept(h.store))!;
  const [one, two] = accepted.child_slots;
  await h.store.updateTemplate({
    templateId: "invoice",
    fields: [{ ...fields[0]!, description: "Changed later" }],
    updatedAt: at,
  });
  await h.store.deleteTemplate({ templateId: "invoice", deletedAt: at });

  const materialize = async (jobId: string) =>
    await h.store.materializePacketChild({
      packetId: "packet",
      jobId,
      sourceFileKey: `${jobId}/source.pdf`,
      sourceFilePageCount: 1,
      updatedAt: at,
    });

  expect((await materialize(one!.job_id))?.template_version).toBe(1);
  expect(await materialize(one!.job_id)).toBeNull();
  await h.store.deleteExtractionJob({ jobId: one!.job_id });
  h.reopen();
  expect(await materialize(one!.job_id)).toBeNull();
  expect((await h.store.getDocumentPacket("packet"))?.child_slots[0]?.state).toBe("deleted");
  expect((await materialize(two!.job_id))?.template_version).toBe(1);
  expect(await h.store.finishPacketMaterialization({ packetId: "packet", updatedAt: at })).toBe(true);
  expect((await h.store.getExtractionJobSummary(two!.job_id))?.source_pages).toEqual([2]);
  await h.store.deleteDocumentPacket({ packetId: "packet" });
  expect(await materialize(two!.job_id)).toBeNull();
  expect(await h.store.getExtractionJobSummary(two!.job_id)).toBeNull();
  expect(await h.store.recoverDocumentPackets({ limit: 100, staleProcessingBefore: at })).toEqual([]);
});

test("zero-child completion requires exact coverage, enabled blank removal, and trusted verification provenance", async () => {
  const h = await harness();
  await packet(h.store, "packet", { processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: true } });
  await round(h.store);

  const input = {
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: [],
    exclusions: [blank(1), blank(2)],
    updatedAt: at,
  };

  expect(async () => await h.store.acceptDocumentPacketPlan({ ...input, exclusions: [] })).toThrow();
  expect(async () => await h.store.acceptDocumentPacketPlan({ ...input, exclusions: [blank(1)] })).toThrow();
  expect(async () => await h.store.acceptDocumentPacketPlan(input)).toThrow("independently verified");
  expect((await h.store.getDocumentPacket("packet"))?.plan_accepted).toBe(false);
  await h.store.recordPacketAssessment({
    packetId: "packet",
    round: 1,
    groups: [],
    exclusions: input.exclusions,
    reason: "All pages independently verified blank",
    evidence: ["No text or marks"],
    updatedAt: at,
  });
  const accepted = (await h.store.acceptDocumentPacketPlan(input))!;
  expect(accepted).toMatchObject({ status: "completed", outcome: "no_documents", child_slots: [], children: [] });
  expect(await h.reopen().getDocumentPacket("packet")).toMatchObject({ status: "completed", outcome: "no_documents" });
  expect(await h.store.recoverDocumentPackets({ limit: 100, staleProcessingBefore: at })).toEqual([]);
  expect(await h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier })).toMatchObject([{ job_id: "packet" }]);
  await packet(h.store, "disabled");
  await round(h.store, "disabled");
  expect(async () => await h.store.acceptDocumentPacketPlan({ ...input, packetId: "disabled" })).toThrow();
});

test("manual allblank review requires independently verified pages, not request booleans", async () => {
  const h = await harness();
  await packet(h.store, "packet", { processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: true } });
  await h.store.holdDocumentPacket({ packetId: "packet", reason: "Needs review", updatedAt: at });

  const input = {
    packetId: "packet",
    revision: 1,
    manual: true,
    groups: [],
    exclusions: [blank(1), blank(2)],
    updatedAt: at,
  };

  expect(async () => await h.store.acceptDocumentPacketPlan(input)).toThrow("independently verified");
  expect(async () => await h.store.acceptDocumentPacketPlan({ ...input, verifiedBlankPages: [1] })).toThrow(
    "independently verified",
  );
  expect((await h.store.acceptDocumentPacketPlan({ ...input, verifiedBlankPages: [1, 2] }))?.outcome).toBe("no_documents");
});

test("held originals survive cleanup, failed packets get ordinary failure retention, remote originals keep ownership", async () => {
  const h = await harness();
  await packet(h.store, "held", { submittedAt: earlier });
  await h.store.holdDocumentPacket({ packetId: "held", reason: "Review", updatedAt: earlier });
  await packet(h.store, "failed");
  await h.store.failDocumentPacket({ packetId: "failed", reason: "Failed processing", updatedAt: at });
  await packet(h.store, "remote", { sourceRetained: true, retainedObjectKey: "remote-original" });
  await h.store.failDocumentPacket({ packetId: "remote", reason: "Failed processing", updatedAt: at });
  expect((await h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier })).map((source) => source.job_id)).toEqual([
    "remote",
  ]);
  expect(
    (await h.store
      .listRetainedTerminalSourceFiles({ failedBefore: at }))
      .map((source) => source.job_id)
      .sort(),
  ).toEqual(["failed", "remote"]);
  expect((await h.store.getRetainedSourceFile("remote"))?.retained_object_key).toBe("remote-original");
});

test("deleting a cleaned packet still records a durable original cleanup pointer", async () => {
  const h = await harness();
  await packet(h.store);
  await h.store.markSourceFileCleaned({ jobId: "packet", sourceFileKey: "packet/source.pdf", cleanedAt: at, retainedObjectKey: null });
  expect(await h.store.getProcessingSource("packet")).toBeNull();
  expect((await h.store.deleteDocumentPacket({ packetId: "packet" }))?.sources).toContainEqual({
    job_id: "packet",
    source_file_key: "packet/source.pdf",
    retained_object_key: null,
  });
  expect(await h.reopen().listRetainedTerminalSourceFiles({ failedBefore: at })).toContainEqual({
    job_id: "packet",
    source_file_key: "packet/source.pdf",
    retained_object_key: null,
  });
});

test("terminal packet failure cleans crash-left reserved artifacts without deleting committed children", async () => {
  const h = await harness();
  await packet(h.store);
  await round(h.store);
  const accepted = (await accept(h.store))!;
  const [committed, abandoned] = accepted.child_slots;
  await h.store.materializePacketChild({
    packetId: "packet",
    jobId: committed!.job_id,
    sourceFileKey: "committed/source.pdf",
    sourceFilePageCount: 1,
    updatedAt: at,
  });
  await h.store.reservePacketChildSource({
    packetId: "packet",
    jobId: abandoned!.job_id,
    sourceFileKey: "abandoned/source.pdf",
    expectedSourceFileKey: null,
    retainedObjectKey: "abandoned-remote",
  });
  h.reopen();
  expect(
    await h.store.failDocumentPacket({ packetId: "packet", reason: "Could not resume materialization", updatedAt: at }),
  ).toBe(true);
  expect(await h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier })).toEqual([
    { job_id: abandoned!.job_id, source_file_key: "abandoned/source.pdf", retained_object_key: "abandoned-remote" },
  ]);
  expect(await h.store.getExtractionJobSummary(committed!.job_id)).toMatchObject({ status: "queued" });
  expect((await h.store.getDocumentPacket("packet"))?.child_slots[1]?.state).toBe("deleted");
  expect(
    await h.store.materializePacketChild({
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
  await packet(h.store);
  await round(h.store);
  const [first, second] = (await accept(h.store))!.child_slots;
  const input = { packetId: "packet", updatedAt: at, sourceFilePageCount: 1 };

  const reserved = await h.store.reservePacketChildSource({
    ...input, jobId: first!.job_id, sourceFileKey: "first-attempt", expectedSourceFileKey: null,
  });

  expect(reserved).toBe(true);
  expect(await h.store.materializePacketChild({ ...input, jobId: first!.job_id, sourceFileKey: "first-attempt" })).not.toBeNull();
  expect(await h.store.reservePacketChildSource({
    ...input, jobId: first!.job_id, sourceFileKey: "stale", expectedSourceFileKey: "first-attempt",
  })).toBe(false);

  expect(await h.store.reservePacketChildSource({
    ...input, jobId: second!.job_id, sourceFileKey: "interrupted", expectedSourceFileKey: null,
  })).toBe(true);
  expect(await h.reopen().reservePacketChildSource({
    ...input, jobId: second!.job_id, sourceFileKey: "recovered", expectedSourceFileKey: "interrupted",
  })).toBe(true);
  expect(await h.store.reservePacketChildSource({
    ...input, jobId: second!.job_id, sourceFileKey: "stale", expectedSourceFileKey: "interrupted",
  })).toBe(false);
  expect(await h.store.materializePacketChild({ ...input, jobId: second!.job_id, sourceFileKey: "interrupted" })).toBeNull();
  expect(await h.store.materializePacketChild({ ...input, jobId: second!.job_id, sourceFileKey: "recovered" })).not.toBeNull();
  await testProductQueries(h.path).run(
    "UPDATE source_file_deletion_intents SET not_before = '2000-01-01T00:00:00.000Z' WHERE source_file_key = 'interrupted'",
  );
  expect(await h.store.listRetainedTerminalSourceFiles({ failedBefore: earlier })).toEqual([
    { job_id: second!.job_id, source_file_key: "interrupted", retained_object_key: null },
  ]);
});

test("packet deletion preserves cleanup records for both uploads that can still land", async () => {
  const h = await harness();
  await packet(h.store);
  await round(h.store);
  const [first, second] = (await accept(h.store))!.child_slots;
  const db = testProductDatabase(h.path.stateDirectory);
  const manifest = createLocalSourceObjectManifest(db);
  const input = { packetId: "packet", sourceFilePageCount: 1, updatedAt: at };

  const reserve = async (jobId: string) => {
    const publication = {
      ...input, jobId, sourceFileKey: `${jobId}/working.pdf`, workingObjectKey: `${jobId}/object/working.pdf`,
      retainedObjectKey: `${jobId}/original.pdf`,
    };

    expect(await h.store.reservePacketChildSource({
      ...publication, expectedSourceFileKey: null,
      uploads: [publication.workingObjectKey, publication.retainedObjectKey].map((objectKey) =>
        ({ objectKey, destinationId: INSTALLATION_DESTINATION_ID, byteSize: 8 })),
    })).toBe(true);

    return publication;
  };

  const accepted = await reserve(first!.job_id);
  expect(await h.store.materializePacketChild(accepted)).not.toBeNull();
  expect(await manifest.entry(accepted.workingObjectKey)).toBeNull();
  expect(await manifest.entry(accepted.retainedObjectKey)).toMatchObject({ phase: "linked" });

  const inFlight = await reserve(second!.job_id);
  const keys = [inFlight.workingObjectKey, inFlight.retainedObjectKey];

  for (const objectKey of keys) expect(await manifest.entry(objectKey)).toMatchObject({ phase: "preparing" });
  await h.store.deleteDocumentPacket({ packetId: input.packetId });
  expect(await h.store.materializePacketChild(inFlight)).toBeNull();

  // Model a fast cleanup pass before the blocked PUTs reach storage, followed by their late arrival.
  const bucket = new Set<string>();
  let now = Date.now();

  const cleanup = createLocalSourceObjectCleanup({
    manifest,
    productStoreRegistry: { acquire: () => ({ store: h.store, release() {} }) },
    workspaceControl: { workspaceExists: async () => true },
    storeFor: async () => ({ delete: async (key) => { bucket.delete(key); } }),
    now: () => now,
  });

  for (const objectKey of keys) await manifest.markDeleting({ objectKey, workspaceId: h.path.workspaceId });
  now += 1_000;
  await cleanup.run();

  for (const objectKey of keys) {
    expect(await manifest.entry(objectKey)).toMatchObject({ phase: "deleting" });
    bucket.add(objectKey);
  }

  now += 11 * 60_000;
  await cleanup.run();
  expect(bucket.size).toBe(0);

  for (const objectKey of keys) expect(await manifest.entry(objectKey)).toBeNull();
});
