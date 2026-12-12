import { expect } from "bun:test";
import { createLocalWorkspaceProductStore, type LocalWorkspaceProductStore, createTestProductDirectory } from "./productDatabaseFixture";
import { testModelSnapshot } from "./workspaceModelFixture";

export const at = (minute: number) => `2026-10-02T12:${String(minute).padStart(2, "0")}:00.000Z`;

export async function packetFixture() {
  const stateDirectory = await createTestProductDirectory("document-packet-completion-", ["test"]);
  const path = { stateDirectory, workspaceId: "test" };
  let store = createLocalWorkspaceProductStore(path);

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
    path,
    stateDirectory,
    reopen() {
      store.close();
      store = createLocalWorkspaceProductStore(path);

      return store;
    },
  };
}

/** A packet with one materialized child per page; children are left queued. */
export async function extractingPacket(store: LocalWorkspaceProductStore, pages = 3, finish = true) {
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

export async function finishJob(store: LocalWorkspaceProductStore, jobId: string, outcome: "completed" | "failed", minute: number) {
  const attempt = 1;
  await store.claimExtractionJobForProcessing({ jobId, attempt, claimedAt: at(minute) });

  if (outcome === "failed")
    return await store.failExtractionJob({ jobId, attempt, failedAt: at(minute), errorCode: "model_error", errorMessage: "Rejected" });

  return await store.completeExtractionJob({ jobId, attempt, completedAt: at(minute), modelName: "model", route: "test", results: [] });
}
