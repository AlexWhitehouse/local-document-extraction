import { at, extractingPacket, finishJob, packetFixture } from "./testing/packetFixture";
import { testProductQueries, type TestProductLocation } from "./testing/productDatabaseFixture";

import { expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";

import { finishedPacketStatus } from "./documentPacketCompletion";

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
  const h = await packetFixture();
  const [one, two, three] = await extractingPacket(h.store);
  await finishJob(h.store, one!, "completed", 3);
  await finishJob(h.store, two!, "failed", 4);
  expect(await packetRow(h.path)).toEqual({ status: "processing_children", updated_at: at(2) });
  await finishJob(h.store, three!, "completed", 5);
  expect(await packetRow(h.path)).toEqual({ status: "failed", updated_at: at(5) });
  expect(await h.reopen().getDocumentPacket("packet")).toMatchObject({ status: "failed", stage: "finished" });
});

test("deleting the last unfinished child completes the packet, and a deleted failure does not fail it", async () => {
  const h = await packetFixture();
  const [one, two, three] = await extractingPacket(h.store);
  await finishJob(h.store, one!, "failed", 3);
  await finishJob(h.store, two!, "completed", 4);
  await h.store.deleteExtractionJob({ jobId: one! });
  expect((await packetRow(h.path))?.status).toBe("processing_children");
  await h.store.deleteExtractionJob({ jobId: three! });
  expect((await packetRow(h.path))?.status).toBe("completed");
});

test("children that finish before materialization ends complete the packet when it ends", async () => {
  const h = await packetFixture();
  const children = await extractingPacket(h.store, 2, false);

  for (const [index, jobId] of children.entries()) await finishJob(h.store, jobId, "completed", 3 + index);
  expect((await packetRow(h.path))?.status).toBe("materializing");
  await h.store.finishPacketMaterialization({ packetId: "packet", updatedAt: at(9) });
  expect(await packetRow(h.path)).toEqual({ status: "completed", updated_at: at(9) });
});

test("exhausting a child's retries during recovery settles its packet", async () => {
  const h = await packetFixture();
  const [one, two] = await extractingPacket(h.store, 2);
  await finishJob(h.store, one!, "completed", 3);
  await h.store.claimExtractionJobForProcessing({ jobId: two!, attempt: 1, claimedAt: at(3) });
  await h.store.recoverExtractionJobs({ maxAttempts: 1, recoveredAt: at(8), staleProcessingBefore: at(7) });
  expect(await packetRow(h.path)).toEqual({ status: "failed", updated_at: at(8) });
});

test("batched hydration returns the same packets and summaries as single reads", async () => {
  const h = await packetFixture();
  const children = await extractingPacket(h.store, 3);
  await finishJob(h.store, children[0]!, "completed", 3);
  await finishJob(h.store, children[1]!, "failed", 4);

  const packets = await h.store.getDocumentPackets(["packet", "missing"]);
  expect([...packets.keys()]).toEqual(["packet"]);
  expect(packets.get("packet")).toEqual((await h.store.getDocumentPacket("packet"))!);

  const summaries = await h.store.getExtractionJobSummaries([...children, "missing"]);
  expect(summaries.size).toBe(3);

  for (const jobId of children) expect(summaries.get(jobId)).toEqual((await h.store.getExtractionJobSummary(jobId))!);
});
