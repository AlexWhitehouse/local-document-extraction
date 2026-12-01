import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";
import { testModelSnapshot } from "./testing/workspaceModelFixture";
import { workspaceControlFixture, workspaceFixture } from "./testing/workspaceControlFixture";
import { afterEach, expect } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error The frontend adapter is JavaScript.
import { createDocumentRequestAdapter } from "../../frontend/src/features/documents/documentRequestAdapter.js";

import type { LocalAuth } from "./localAuth";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const at = (second: number) => `2026-10-02T12:00:${String(second).padStart(2, "0")}.000Z`;

async function fixture() {
  const stateDirectory = await createTestProductDirectory(join(tmpdir(), "document-listing-"), ["workspace"]);
  const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
  const lease = registry.acquire({ workspaceId: "workspace" })!;
  const store = lease.store;
  cleanups.push(async () => {
    lease.release();
    await registry.closeAll();
    await rm(stateDirectory, { recursive: true, force: true });
  });
  await store.createTemplate({
    templateId: "invoice",
    name: "Invoice",
    description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: at(0),
  });

  for (let index = 0; index < 50; index++) {
    const jobId = `job_${String(index).padStart(2, "0")}`;
    await store.createQueuedExtractionJob({
      jobId,
      templateId: "invoice",
      templateVersion: 1,
      sourceFileKey: `${jobId}/source.pdf`,
      sourceMimeType: "application/pdf",
      sourceName: `${jobId}.pdf`,
      sourceFilePageCount: 1,
      submittedAt: at(index),
    });
    await store.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: at(55) });
    await store.completeExtractionJob({
      jobId,
      attempt: 1,
      completedAt: at(56),
      modelName: "ordinary",
      route: "test",
      results: [],
    });
  }

  for (const [index, count] of [0, 1, 50, 2, 0].entries()) {
    const packetId = `packet_${index}`;
    const pages = Array.from({ length: count || 2 }, (_, n) => n + 1);
    await store.createDocumentPacket({
      packetId,
      templateId: "invoice",
      templateVersion: 1,
      templateTags: [],
      selectedPages: pages,
      processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
      sourceFileKey: `${packetId}/source.pdf`,
      sourceMimeType: "application/pdf",
      sourceName: `bundle_${index}.pdf`,
      sourceFilePageCount: pages.length,
      submittedAt: at(50 + index),
    });

    if (!count) continue;
    await store.claimPacketRound({ packetId, updatedAt: at(55), configurationSnapshot: { ...testModelSnapshot, model_name: "private/snapshot" } });

    const packet = (await store.acceptDocumentPacketPlan({
      packetId,
      revision: 1,
      expectedRound: 1,
      groups: pages.map((page) => [page]),
      exclusions: [],
      updatedAt: at(55),
    }))!;

    for (const child of packet.child_slots) {
      const jobId = child.job_id;
      await store.materializePacketChild({
        packetId,
        jobId,
        sourceFileKey: `${jobId}/source.pdf`,
        sourceFilePageCount: 1,
        updatedAt: at(55),
      });
      await store.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: at(55) });
      await store.completeExtractionJob({
        jobId,
        attempt: 1,
        completedAt: at(56),
        modelName: "split-model",
        route: "test",
        results: [],
      });
    }

    await store.finishPacketMaterialization({ packetId, updatedAt: at(56) });
  }

  const auth: LocalAuth = { getSession: async () => null, handler: async () => new Response(null) };

  const workspaceControl = workspaceControlFixture({
    authorizeApiKey: async () => workspaceFixture({ id: "workspace", name: "Workspace", role: "owner" }),
    hasPendingStarterTemplateBootstrap: async () => false,
  });

  const application = createLocalApplication({
    auth,
    workspaceControl,
    stateDirectory,
    productStoreRegistry: registry,
  });

  const adapter = createDocumentRequestAdapter({
    request: async (path: string) => {
      const response = await application(
        new Request(`http://localhost/v1${path}`, { headers: { authorization: "Bearer test" } }),
      );

      const data = await response.json();

      if (!response.ok) throw Object.assign(new Error("Request failed"), { status: response.status, ...data.error });

      return data;
    },
  });

  return { adapter, store };
}

test("50 visible entries include whole packets, with document totals independent of pagination", async () => {
  const { adapter } = await fixture();
  const first = await adapter.listDocumentEntries();
  expect(first.jobs).toHaveLength(45);
  expect(first.packets).toHaveLength(5);
  expect(first.packets.find((packet: { packet_id: string }) => packet.packet_id === "packet_2").children).toHaveLength(
    50,
  );
  expect(first.total).toBe(103);
  expect(first.status_counts.completed).toBe(103);
  expect(first.has_more).toBe(true);
  expect(JSON.stringify(first)).not.toContain("private/snapshot");

  for (const packet of first.packets) {
    expect(packet).not.toHaveProperty("child_slots");
    expect(packet).not.toHaveProperty("source_file_key");
  }

  const second = await adapter.listDocumentEntries({ cursor: first.next_cursor });
  expect(second.jobs.map((job: { job_id: string }) => job.job_id)).toEqual([
    "job_04",
    "job_03",
    "job_02",
    "job_01",
    "job_00",
  ]);
  expect(second.packets).toEqual([]);
  expect(second.has_more).toBe(false);
  expect(second.total).toBe(103);
  // The existing job API continues to paginate individual Documents.
  const jobs = await adapter.listDocuments();
  expect(jobs.jobs).toHaveLength(50);
  expect(jobs.jobs.every((job: { parent_packet_id: string }) => job.parent_packet_id)).toBe(true);
  await expect(adapter.listDocuments({ cursor: first.next_cursor })).rejects.toMatchObject({
    status: 400,
    code: "invalid_cursor",
  });
  await expect(adapter.listDocumentEntries({ cursor: jobs.next_cursor })).rejects.toMatchObject({
    status: 400,
    code: "invalid_cursor",
  });
});

test("packet and child queries match a single entry before pagination, including literal search characters", async () => {
  const { adapter, store } = await fixture();
  const child = (await store.getDocumentPacket("packet_2"))!.children[0]!;
  const byChild = await adapter.listDocumentEntries({ search: child.job_id });
  expect(byChild.jobs).toEqual([]);
  expect(byChild.packets.map((packet: { packet_id: string }) => packet.packet_id)).toEqual(["packet_2"]);
  const byModel = await adapter.listDocumentEntries({ filters: { model: "split-model" } });
  expect(byModel.jobs).toEqual([]);
  expect(byModel.packets).toHaveLength(3);
  expect(byModel.has_more).toBe(false);
  const byName = await adapter.listDocumentEntries({ search: "bundle_4" });
  expect(byName.packets.map((packet: { packet_id: string }) => packet.packet_id)).toEqual(["packet_4"]);
  const unmatched = await adapter.listDocumentEntries({ search: "%" });
  expect(unmatched.jobs).toEqual([]);
  expect(unmatched.packets).toEqual([]);
  const byDate = await adapter.listDocumentEntries({ filters: { dateTo: "2026-10-01" } });
  expect(byDate.jobs).toEqual([]);
  expect(byDate.packets).toEqual([]);
  expect(byDate.total).toBe(103);
});

test("combined cursors traverse equal timestamps and survive deletion of the boundary entry", async () => {
  const { store } = await fixture();
  await store.createDocumentPacket({
    packetId: "same_date",
    templateId: "invoice",
    templateVersion: 1,
    templateTags: [],
    selectedPages: [1],
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    sourceFileKey: "same_date/source.pdf",
    sourceMimeType: "application/pdf",
    sourceName: "same date.pdf",
    sourceFilePageCount: 1,
    submittedAt: at(49),
  });
  const seen: string[] = [];
  let cursor;

  for (;;) {
    const page = await store.listDocumentEntries({ cursor, limit: 2 });

    if (!page.length) break;
    seen.push(...page.map((entry) => entry.entry_id));
    const last = page.at(-1)!;
    cursor = { createdAt: last.created_at, jobId: last.entry_id };

    if (last.kind === "document") await store.deleteExtractionJob({ jobId: last.id });
  }

  expect(seen).toHaveLength(56);
  expect(new Set(seen).size).toBe(56);
  expect(seen.slice(5, 7)).toEqual(["packet:same_date", "document:job_49"]);
});

type FixtureStore = Awaited<ReturnType<typeof fixture>>["store"];

async function addPacket(store: FixtureStore, packetId: string, sourceName: string, submittedAt: string, templateId = "invoice") {
  await store.createDocumentPacket({
    packetId,
    templateId,
    templateVersion: 1,
    templateTags: [],
    selectedPages: [1],
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
    sourceFileKey: `${packetId}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName,
    sourceFilePageCount: 1,
    submittedAt,
  });
}

async function addDocument(store: FixtureStore, jobId: string, sourceName: string, submittedAt: string) {
  await store.createQueuedExtractionJob({
    jobId,
    templateId: "invoice",
    templateVersion: 1,
    sourceFileKey: `${jobId}/source.pdf`,
    sourceMimeType: "application/pdf",
    sourceName,
    sourceFilePageCount: 1,
    submittedAt,
  });
}

test("grouped search narrows Documents and packets through indexed metadata with literal semantics", async () => {
  const { adapter, store } = await fixture();
  await store.createTemplate({
    templateId: "northwind_tpl",
    name: "Northwind",
    description: null,
    fields: [{ id: "total", name: "Total", description: "Amount", data_type: "number" }],
    createdAt: at(0),
  });
  await addDocument(store, "northwind_doc", "Northwind receipt.pdf", at(57));
  await addPacket(store, "northwind_packet", "Northwind bundle.pdf", at(58));
  await addPacket(store, "contoso", "Contoso.pdf", at(59), "northwind_tpl");
  await store.claimPacketRound({ packetId: "contoso", updatedAt: at(59), configurationSnapshot: testModelSnapshot });

  const [child] = (await store.acceptDocumentPacketPlan({
    packetId: "contoso",
    revision: 1,
    expectedRound: 1,
    groups: [[1]],
    exclusions: [],
    updatedAt: at(59),
  }))!.child_slots;

  await store.materializePacketChild({
    packetId: "contoso",
    jobId: child!.job_id,
    sourceFileKey: `${child!.job_id}/source.pdf`,
    sourceFilePageCount: 1,
    updatedAt: at(59),
  });
  await addPacket(store, "held", "Held.pdf", at(40));
  await store.claimPacketRound({ packetId: "held", updatedAt: at(40), configurationSnapshot: testModelSnapshot });
  await store.holdDocumentPacket({ packetId: "held", reason: "Uncertain", updatedAt: at(40) });

  const entries = async (search: string) => (await store.listDocumentEntries({ search, limit: 100 })).map((entry) => entry.entry_id);

  // One packet matches by its own name, the other through its child's Template.
  expect(await entries("northwind")).toEqual(["packet:contoso", "packet:northwind_packet", "document:northwind_doc"]);
  expect(await entries("NORTHWIND")).toEqual(await entries("northwind"));
  expect(await entries("contoso")).toEqual(["packet:contoso"]);
  expect(await entries("ind bun")).toEqual(["packet:northwind_packet"]);
  // `_` and `%` are literal characters on both the indexed and the literal path.
  expect(await entries("wind_b")).toEqual([]);
  expect(await entries("wind_p")).toEqual(["packet:northwind_packet"]);
  expect(await entries("%")).toEqual([]);
  // Lifecycle terms are matched literally, including packet-only statuses.
  expect(await entries("review")).toEqual(["packet:held"]);
  expect(await entries("awaiting_rev")).toEqual(["packet:held"]);
  // With a model filter a packet matches only through a child, never by its own name.
  expect(await store.listDocumentEntries({ search: "northwind bundle", model: "split-model", limit: 100 })).toEqual([]);
  expect(
    (await store.listDocumentEntries({ search: "bundle_2", model: "split-model", limit: 100 })).map((entry) => entry.id),
  ).toEqual(["packet_2"]);

  const page = await adapter.listDocumentEntries({ search: "  Northwind " });
  expect(page.packets.map((packet: { packet_id: string }) => packet.packet_id)).toEqual([
    "contoso",
    "northwind_packet",
  ]);
  expect(page.jobs.map((job: { job_id: string }) => job.job_id)).toEqual(["northwind_doc"]);
  expect(page.packets[0].children.map((job: { job_id: string }) => job.job_id)).toEqual([child!.job_id]);
});

test("grouped cursors traverse Documents and packets that share a created_at exactly once, in order", async () => {
  const { store } = await fixture();

  for (const id of ["tie_a", "tie_b", "tie_c", "tie_d"]) await addDocument(store, id, `${id}.pdf`, at(30));

  for (const id of ["tie_p1", "tie_p2", "tie_p3"]) await addPacket(store, id, `${id}.pdf`, at(30));

  for (const query of [{}, { search: "tie_" }, { dateFrom: "2026-10-02" }]) {
    const all = await store.listDocumentEntries({ ...query, limit: 1000 });
    const tied = all.flatMap((entry) => (entry.created_at === at(30) ? [entry.entry_id] : []));

    // Equal timestamps order by kind-qualified identity, descending.
    expect(tied).toEqual([...tied].sort().reverse());
    expect(tied).toEqual(
      expect.arrayContaining(["packet:tie_p3", "packet:tie_p1", "document:tie_d", "document:tie_a"]),
    );

    for (const limit of [1, 2, 3]) {
      const seen: string[] = [];
      let cursor: { createdAt: string; jobId: string } | undefined;

      for (;;) {
        const page = await store.listDocumentEntries({ ...query, cursor, limit });

        if (!page.length) break;
        seen.push(...page.map((entry) => entry.entry_id));
        const last = page.at(-1)!;
        cursor = { createdAt: last.created_at, jobId: last.entry_id };
      }

      expect(seen).toEqual(all.map((entry) => entry.entry_id));
    }
  }
});

test("grouped pages and cursors skip packets pending deletion", async () => {
  const { adapter, store } = await fixture();
  await addPacket(store, "pending_newest", "bundle pending.pdf", at(59));
  expect(await store.requestDocumentDeletion({ id: "pending_newest", packet: true })).toBe(true);
  expect(await store.requestDocumentDeletion({ id: "packet_2", packet: true })).toBe(true);

  for (const filters of [{}, { dateFrom: "2026-10-02" }]) {
    const first = await adapter.listDocumentEntries({ filters });
    expect(first.jobs).toHaveLength(46);
    expect(first.packets.map((packet: { packet_id: string }) => packet.packet_id)).toEqual([
      "packet_4", "packet_3", "packet_1", "packet_0",
    ]);
    expect(first.has_more).toBe(true);

    const second = await adapter.listDocumentEntries({ filters, cursor: first.next_cursor });
    expect(second.jobs.map((job: { job_id: string }) => job.job_id)).toEqual([
      "job_03", "job_02", "job_01", "job_00",
    ]);
    expect(second.packets).toEqual([]);
    expect(second.has_more).toBe(false);
  }

  const filtered = await adapter.listDocumentEntries({ search: "bundle", filters: { model: "split-model" } });
  expect(filtered.jobs).toEqual([]);
  expect(filtered.packets.map((packet: { packet_id: string }) => packet.packet_id)).toEqual(["packet_3", "packet_1"]);
  expect(filtered.has_more).toBe(false);
});
