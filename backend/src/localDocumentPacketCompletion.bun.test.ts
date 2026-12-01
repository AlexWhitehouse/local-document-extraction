import { testProductQueries, type TestProductLocation } from "./testing/productDatabaseFixture";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { testModelSnapshot } from "./testing/workspaceModelFixture";

import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { finishedPacketStatus } from "./documentPacketCompletion";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const at = (minute: number) => `2026-10-02T12:${String(minute).padStart(2, "0")}:00.000Z`;

async function harness() {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-packet-completion-"), ["test"]);
  let store = createLocalWorkspaceProductStore({ stateDirectory, workspaceId: "test" });
  cleanup.push(async () => {
    store.close();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  await store.createTemplate({
    templateId: "invoice",
    name: "Invoice",
    description: null,
    fields: [{ id: "total", name: "Total", description: "Amount due", data_type: "number" }],
    createdAt: at(0),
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

/** A packet with one materialized child per page; children are left queued. */
async function extractingPacket(store: LocalWorkspaceProductStore, pages = 3, finish = true) {
  const selectedPages = Array.from({ length: pages }, (_, index) => index + 1);
  await store.createDocumentPacket({
    packetId: "packet",
    templateId: "invoice",
    templateVersion: 1,
    templateTags: [],
    selectedPages,
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    sourceFileKey: "packet/source.pdf",
    sourceMimeType: "application/pdf",
    sourceName: "Packet.pdf",
    sourceFilePageCount: pages,
    submittedAt: at(0),
  });
  await store.claimPacketRound({ packetId: "packet", updatedAt: at(1), configurationSnapshot: testModelSnapshot });

  const accepted = (await store.acceptDocumentPacketPlan({
    packetId: "packet",
    revision: 1,
    expectedRound: 1,
    groups: selectedPages.map((page) => [page]),
    exclusions: [],
    updatedAt: at(1),
  }))!;

  const children = accepted.child_slots.map((slot) => slot.job_id);

  for (const jobId of children) {
    await store.materializePacketChild({
      packetId: "packet",
      jobId,
      sourceFileKey: `${jobId}/source.pdf`,
      sourceFilePageCount: 1,
      updatedAt: at(2),
    });
  }

  if (finish) expect(await store.finishPacketMaterialization({ packetId: "packet", updatedAt: at(2) })).toBe(true);

  return children;
}

async function complete(store: LocalWorkspaceProductStore, jobId: string, minute: number) {
  await store.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: at(minute) });

  return await store.completeExtractionJob({
    jobId,
    attempt: 1,
    completedAt: at(minute),
    modelName: "model",
    route: "test",
    results: [],
  });
}

async function fail(store: LocalWorkspaceProductStore, jobId: string, minute: number) {
  await store.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: at(minute) });

  return await store.failExtractionJob({
    jobId,
    attempt: 1,
    failedAt: at(minute),
    errorCode: "model_error",
    errorMessage: "Rejected",
  });
}

const packetRow = async (path: TestProductLocation) => {
  const db = testProductQueries(path);

  return await db.get<{ status: string; updated_at: string }>("SELECT status,updated_at FROM document_packets WHERE id='packet'");
};

test("the shared completion rule ignores deleted children and fails only on a remaining failure", () => {
  expect(finishedPacketStatus([])).toBe("completed");
  expect(finishedPacketStatus([{ status: "completed", deleted: false }, { status: "queued", deleted: false }])).toBe(
    null,
  );
  expect(finishedPacketStatus([{ status: "completed", deleted: false }, { status: "queued", deleted: true }])).toBe(
    "completed",
  );
  expect(finishedPacketStatus([{ status: "failed", deleted: true }, { status: "completed", deleted: false }])).toBe(
    "completed",
  );
  expect(finishedPacketStatus([{ status: "failed", deleted: false }, { status: "completed", deleted: false }])).toBe(
    "failed",
  );
});

test("finishing the last child persists packet completion and its time in the same write", async () => {
  const h = await harness();
  const [one, two, three] = await extractingPacket(h.store);
  await complete(h.store, one!, 3);
  await fail(h.store, two!, 4);
  expect(await packetRow(h.path)).toEqual({ status: "processing_children", updated_at: at(2) });
  await complete(h.store, three!, 5);
  expect(await packetRow(h.path)).toEqual({ status: "failed", updated_at: at(5) });
  expect(await h.reopen().getDocumentPacket("packet")).toMatchObject({ status: "failed", stage: "finished" });
});

test("deleting the last unfinished child completes the packet, and a deleted failure does not fail it", async () => {
  const h = await harness();
  const [one, two, three] = await extractingPacket(h.store);
  await fail(h.store, one!, 3);
  await complete(h.store, two!, 4);
  await h.store.deleteExtractionJob({ jobId: one! });
  expect((await packetRow(h.path))?.status).toBe("processing_children");
  await h.store.deleteExtractionJob({ jobId: three! });
  expect((await packetRow(h.path))?.status).toBe("completed");
});

test("children that finish before materialization ends complete the packet when it ends", async () => {
  const h = await harness();
  const children = await extractingPacket(h.store, 2, false);

  for (const [index, jobId] of children.entries()) await complete(h.store, jobId, 3 + index);
  expect((await packetRow(h.path))?.status).toBe("materializing");
  await h.store.finishPacketMaterialization({ packetId: "packet", updatedAt: at(9) });
  expect(await packetRow(h.path)).toEqual({ status: "completed", updated_at: at(9) });
});

test("exhausting a child's retries during recovery settles its packet", async () => {
  const h = await harness();
  const [one, two] = await extractingPacket(h.store, 2);
  await complete(h.store, one!, 3);
  await h.store.claimExtractionJobForProcessing({ jobId: two!, attempt: 1, claimedAt: at(3) });
  await h.store.recoverExtractionJobs({ maxAttempts: 1, recoveredAt: at(8), staleProcessingBefore: at(7) });
  expect(await packetRow(h.path)).toEqual({ status: "failed", updated_at: at(8) });
});

test("batched hydration returns the same packets and summaries as single reads", async () => {
  const h = await harness();
  const children = await extractingPacket(h.store, 3);
  await complete(h.store, children[0]!, 3);
  await fail(h.store, children[1]!, 4);

  const packets = await h.store.getDocumentPackets(["packet", "missing"]);
  expect([...packets.keys()]).toEqual(["packet"]);
  expect(packets.get("packet")).toEqual((await h.store.getDocumentPacket("packet"))!);

  const summaries = await h.store.getExtractionJobSummaries([...children, "missing"]);
  expect(summaries.size).toBe(3);

  for (const jobId of children) expect(summaries.get(jobId)).toEqual((await h.store.getExtractionJobSummary(jobId))!);
});
