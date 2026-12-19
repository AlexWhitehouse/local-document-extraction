import { expect, test } from "bun:test";
import type { ModelCallUsage } from "./consumer/modelUsage";
import { createPostgresModelCostStore } from "./localModelCosts";
import { bindPostgresWorkspace } from "./postgresConnection";
import { createPostgresCostProjectionSweep, retainDeletedPostgresCostPacket } from "./postgresCostProjection";
import { createPostgresDocumentPacketStore, deletePostgresDocumentPacket } from "./postgresDocumentPackets";
import { createPostgresExtractionReadStore } from "./postgresExtractionReads";
import { createPostgresExtractionQueueStore } from "./postgresExtractionQueue";
import { createPostgresWorkspaceCostStore } from "./postgresWorkspaceCosts";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { runUnclaimedScheduledItem } from "./scheduledTaskItem";
import { createPostgresWorkspaceTemplateStore, STARTER_INVOICE_FIELDS } from "./workspaceTemplates";

test("PostgreSQL packet materialization retains accepted children and settles when the last child finishes", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);
  const jobs = createPostgresExtractionQueueStore(workspace);

  const reads = createPostgresExtractionReadStore(workspace);
  const costs = createPostgresModelCostStore(workspace);
  const packets = createPostgresDocumentPacketStore(workspace);
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const updatedAt = "2026-01-01T00:01:00.000Z";
  const templateId = "invoice";
  const packetId = "packet";
  await templates.createTemplate({ templateId, name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt });
  expect(await packets.createDocumentPacket({
    packetId, templateId, templateVersion: 1, templateTags: [], sourceFileKey: "packet.pdf", sourceMimeType: "application/pdf",
    sourceName: "packet.pdf", sourceFilePageCount: 2, selectedPages: [1, 2], submittedAt, sourceRetained: true,
    processingPolicy: { enable_smart_splitting: true, exclude_blank_pages: false },
  })).toMatchObject({ status: "queued", source_retained: true, plan_revision: 1 });
  expect(await packets.claimPacketRound({
    packetId, updatedAt, configurationSnapshot: {
      revision: 1, model_name: "model", gateway_url: "http://localhost",
      supports_pdf_input: true, supports_structured_output: true, sequential_calls: false,
    },
  })).toMatchObject({ status: "processing", assessment_rounds: 1 });

  const split = costs.modelCallObserver({ ownerId: packetId, stage: "split", model: "model", configurationRevision: 1, now: () => updatedAt });
  const id = await split.started();

  const usage: ModelCallUsage = {
    cost: 0.4, currency: "USD", cost_source: "usage.cost", request_id: null,
    input_tokens: null, output_tokens: null, cached_input_tokens: null,
  };

  await split.finished(id, usage);
  await split.finished(id, { ...usage, cost: 0.8 });

  const plan = { packetId, revision: 1, groups: [[1], [2]], exclusions: [], updatedAt, expectedRound: 1 };
  const alternatives = await Promise.all([packets.acceptDocumentPacketPlan(plan), packets.acceptDocumentPacketPlan(plan)]);
  expect(alternatives.filter(Boolean)).toHaveLength(1);
  const accepted = alternatives.find(Boolean);
  expect(accepted).toMatchObject({ plan_revision: 2, status: "materializing" });
  const [first, second] = accepted?.child_slots ?? [];

  expect(await packets.finishPacketMaterialization({ packetId, updatedAt })).toBe(false);

  for (const slot of [first, second]) {
    const sourceFileKey = `${slot.job_id}.pdf`;
    const child = { packetId, jobId: slot.job_id, sourceFileKey, sourceFilePageCount: 1, updatedAt };
    expect(await packets.reservePacketChildSource({ ...child, expectedSourceFileKey: null })).toBe(true);
    expect(await packets.materializePacketChild(child)).toMatchObject({ job_id: slot.job_id, status: "queued" });
    expect(await packets.materializePacketChild(child)).toBeNull();
  }

  const [firstClaim, secondClaim] = await Promise.all([first, second].map((slot) => jobs.claimExtractionJobForProcessing({
    jobId: slot.job_id, attempt: 1, claimedAt: updatedAt,
  })));

  expect(firstClaim).toMatchObject({ source_retained: true });
  expect(secondClaim).toMatchObject({ source_retained: true });

  const finish = (jobId: string) => jobs.completeExtractionJob({
    jobId, attempt: 1, completedAt: updatedAt, modelName: "model", route: "/chat", results: [],
  });

  expect(await finish(first.job_id)).toBe(true);
  expect(await Promise.all([packets.finishPacketMaterialization({ packetId, updatedAt }), finish(second.job_id)])).toEqual([true, true]);
  expect(await packets.getDocumentPacket(packetId)).toMatchObject({
    status: "completed", children: [{ job_id: first.job_id, status: "completed" }, { job_id: second.job_id, status: "completed" }],
  });
  expect(await reads.getExtractionJob(first.job_id)).toMatchObject({
    status: "completed", parent_packet_id: packetId, source_pages: [1], results: [],
    costs: { split: { amount: 0.2 }, total: { amount: 0.2 } },
  });
  expect((await costs.getPacketCostsBatch([packetId])).get(packetId)).toMatchObject({
    split: { amount: 0.4 }, total: { amount: 0.4 },
  });
  expect((await costs.getDocumentCostsBatch([second.job_id])).get(second.job_id)).toMatchObject({
    split: { amount: 0.2 },
  });
  expect(await reads.hasPendingExtractionWork()).toBe(false);
  expect(await packets.listDocumentPackets()).toMatchObject([{ packet_id: packetId, status: "completed" }]);
  expect(await packets.listDocumentPackets({ cursor: { createdAt: submittedAt, packetId } })).toEqual([]);
  expect(await reads.listDocumentEntries({ model: "model", limit: 10 })).toMatchObject([{ id: packetId, kind: "packet" }]);

  const { admin } = database;
  const generation = () => admin.get("SELECT generation FROM cost_dirty WHERE workspace_id = 'first' AND id = $1", packetId);
  const beforeRenewal = await generation();
  expect(beforeRenewal).not.toBeNull();
  await admin.run("UPDATE document_packets SET lease_expires_at = clock_timestamp() WHERE id = $1", packetId);
  expect(await generation()).toEqual(beforeRenewal);
  await admin.run("UPDATE document_packets SET source_name = source_name WHERE id = $1", packetId);
  expect(await generation()).toEqual(beforeRenewal);
  await admin.run("UPDATE document_packets SET source_name = $2 WHERE id = $1", packetId, "renamed.pdf");
  expect(await generation()).not.toEqual(beforeRenewal);

  await admin.run(`
    CREATE TABLE document_projection_statements (marker boolean);
    CREATE FUNCTION count_document_projection() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
    BEGIN
      INSERT INTO document_projection_statements VALUES (true);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER count_document_projection AFTER INSERT ON cost_documents
      FOR EACH STATEMENT EXECUTE FUNCTION count_document_projection()
  `);

  // The projection lock is a database-wide advisory lock keyed by Workspace id. Test schemas share one
  // database, so a parallel test file using the same Workspace id can hold it. A contended run projects nothing.
  const sweep = createPostgresCostProjectionSweep();

  for (let attempt = 0; attempt < 50 && await admin.get("SELECT 1 FROM cost_dirty WHERE id = $1", packetId); attempt += 1) {
    await sweep.run(admin, (id) => bindPostgresWorkspace(database.pool, id), runUnclaimedScheduledItem, new AbortController().signal);

    if (await admin.get("SELECT 1 FROM cost_dirty WHERE id = $1", packetId)) await Bun.sleep(20);
  }

  expect(await admin.get("SELECT count(*)::integer AS statements FROM document_projection_statements")).toEqual({ statements: 1 });
  expect(await admin.get("SELECT count(*)::integer AS documents FROM cost_documents WHERE upload_id = $1", packetId)).toEqual({ documents: 2 });
  expect(await generation()).toBeNull();

  const deleted = await workspace.transaction((db) =>
    deletePostgresDocumentPacket(db, packetId, retainDeletedPostgresCostPacket),
  );

  expect(deleted?.sources.map((source) => source.job_id)).toEqual([first.job_id, second.job_id, packetId]);
  expect(await packets.getDocumentPacket(packetId)).toBeNull();
  expect(await reads.getExtractionJob(first.job_id)).toBeNull();

  const projections = createPostgresWorkspaceCostStore(workspace);
  expect(await projections.getCostUpload(packetId)).toMatchObject({ deleted: true, documentCount: 2 });

  while (await projections.processCostUpdates()) {
    // Consume the remaining child and packet dirty IDs.
  }

  expect(await projections.getCostUpload(packetId)).toMatchObject({
    deleted: true, documentCount: 2, costs: { total: { amount: 0.4 } },
    children: [{ deleted: true }, { deleted: true }],
  });
});
