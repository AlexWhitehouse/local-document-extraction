import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { normalizeSearchText } from "../../shared/documentSearch";
import { createPostgresJobSearchStore } from "./jobSearchQuery";
import { createPostgresJobRetryStore } from "./jobRetry";
import { createPostgresDocumentRoutingStore } from "./postgresDocumentRouting";
import { createPostgresExtractionQueueStore } from "./postgresExtractionQueue";
import { bindPostgresWorkspace } from "./postgresConnection";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { createPostgresWorkspaceTemplateStore, STARTER_INVOICE_FIELDS } from "./workspaceTemplates";

test("PostgreSQL extraction claims and recovery preserve attempt gating and packet completion", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first", "second");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);
  const jobs = createPostgresExtractionQueueStore(workspace);
  const other = createPostgresExtractionQueueStore(bindPostgresWorkspace(database.pool, "second"));
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const claimedAt = "2026-01-01T00:01:00.000Z";
  const recoveredAt = "2026-01-01T00:02:00.000Z";
  const retryAt = "2026-01-01T00:03:00.000Z";
  const futureRetryAt = "2999-01-01T00:00:00.000Z";
  const templateId = "template";
  const packetId = "packet";
  const jobId = "job";
  await templates.createTemplate({ templateId, name: "Test", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt });
  await workspace.transaction(async (client) => {
    await client.query(
      `INSERT INTO source_files (key, job_id, mime_type, page_count, created_at) VALUES ('packet.pdf', $1, 'application/pdf', 2, $2)`,
      [packetId, submittedAt],
    );
    await client.query(
      `INSERT INTO document_packets (
         id, status, source_file_key, source_mime_type, source_file_page_count, template_tags,
         selected_pages, processing_policy, created_at, updated_at
       ) VALUES ($1, 'materializing', 'packet.pdf', 'application/pdf', 2, '[]', '[1,2]', '{}', $2, $2)`,
      [packetId, submittedAt],
    );
  });

  const packetRecovery = { limit: 10, staleProcessingBefore: claimedAt };
  expect(await jobs.recoverDocumentPackets(packetRecovery)).toEqual([
    { job_id: packetId, template_id: null, template_version: null, kind: "packet", attempt: 1 },
  ]);
  expect(await jobs.recoverDocumentPackets({ ...packetRecovery, isJobActive: (id) => id === packetId })).toEqual([]);
  expect(await other.recoverDocumentPackets(packetRecovery)).toEqual([]);

  const submission = {
    jobId, templateId, templateVersion: 1, sourceFileKey: "job.pdf", sourceMimeType: "application/pdf",
    sourceName: "job.pdf", sourceFilePageCount: 1, submittedAt, parentPacketId: packetId, sourcePages: [1],
    retainedObjectKey: "object",
  };

  await expect(jobs.createQueuedExtractionJob({ ...submission, templateId: "missing" })).rejects.toMatchObject({ code: "23503" });
  await jobs.createQueuedExtractionJob(submission);
  await workspace.transaction(async (client) => {
    await client.query(
      "INSERT INTO document_packet_children (packet_id, job_id, position, pages, state) VALUES ($1, $2, 0, '[1]', 'materialized')",
      [packetId, jobId],
    );
    await client.query("UPDATE document_packets SET status = 'processing_children' WHERE id = $1", [packetId]);
    await client.query("UPDATE jobs SET next_retry_at = $2 WHERE id = $1", [jobId, futureRetryAt]);
  });

  const claim = { jobId, attempt: 1, claimedAt };
  const recovery = { maxAttempts: 2, staleProcessingBefore: retryAt, recoveredAt };
  expect(await jobs.claimExtractionJobForProcessing({ ...claim, claimedAt: futureRetryAt })).toBeNull();
  expect(await jobs.recoverExtractionJobs(recovery)).toEqual([
    { job_id: jobId, template_id: templateId, template_version: 1, attempt: 1, not_before: futureRetryAt },
  ]);
  await workspace.transaction((client) => client.query("UPDATE jobs SET next_retry_at = $2 WHERE id = $1", [jobId, retryAt]));

  const claims = await Promise.all([
    jobs.claimExtractionJobForProcessing({ ...claim, claimedAt: retryAt }),
    jobs.claimExtractionJobForProcessing({ ...claim, claimedAt: retryAt }),
    other.claimExtractionJobForProcessing({ ...claim, claimedAt: retryAt }),
  ]);

  expect(claims.filter(Boolean)).toEqual([{
    job_id: jobId, template_id: templateId, template_version: 1, source_file_key: "job.pdf",
    source_mime_type: "application/pdf", source_retained: true, source_retained_remotely: true,
    fields: STARTER_INVOICE_FIELDS,
  }]);
  expect(await jobs.recoverExtractionJobs({ ...recovery, isJobActive: (id) => id === jobId })).toEqual([]);
  expect(await jobs.recoverExtractionJobs(recovery)).toEqual([
    { job_id: jobId, template_id: templateId, template_version: 1, attempt: 2 },
  ]);
  expect(await jobs.claimExtractionJobForProcessing({ ...claim, attempt: 2, claimedAt: retryAt })).not.toBeNull();
  expect(await jobs.recoverExtractionJobs(recovery)).toEqual([]);

  await workspace.transaction(async (client) => {
    const job = await client.query("SELECT status, error_code, last_failed_attempt FROM jobs WHERE id = $1", [jobId]);
    const packet = await client.query("SELECT status FROM document_packets WHERE id = $1", [packetId]);
    expect(job.rows).toEqual([{ status: "failed", error_code: "retry_exhausted", last_failed_attempt: 2 }]);
    expect(packet.rows).toEqual([{ status: "failed" }]);
  });
  await templates.updateTemplate({ templateId, fields: STARTER_INVOICE_FIELDS, updatedAt: recoveredAt });
  const retries = createPostgresJobRetryStore(workspace);
  const retried = await retries.retryFailedExtractionJobs({ jobIds: [jobId, jobId, "missing"], retriedAt: retryAt });
  expect(retried).toEqual({
    retried: [{ job_id: jobId, template_id: templateId, template_version: 2, attempt: 1 }],
    skipped: [{ job_id: jobId, reason: "not_failed" }, { job_id: "missing", reason: "not_found" }],
    reopened_packet_ids: [packetId],
  });
  expect(await jobs.claimExtractionJobForProcessing({ ...claim, claimedAt: retryAt })).toMatchObject({
    template_id: templateId, template_version: 2,
  });

});

test("PostgreSQL routing rejects stale candidates and preserves manual selection", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);
  const jobs = createPostgresExtractionQueueStore(workspace);
  const routing = createPostgresDocumentRoutingStore(workspace);
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const updatedAt = "2026-01-01T00:01:00.000Z";
  const templateId = "invoice";
  const jobId = "auto";
  await templates.createTemplate({
    templateId, name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, tags: ["invoice"], createdAt: submittedAt,
  });
  await jobs.createQueuedExtractionJob({
    jobId, sourceFileKey: "auto.pdf", sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 1,
    submittedAt, templateId: null, templateVersion: null, templateTags: ["invoice"],
  });

  expect(await routing.getRoutingCandidates(["invoice"])).toEqual([
    { id: templateId, name: "Invoice", description: null, template_version: 1, tags: ["invoice"] },
  ]);
  expect(await routing.claimRoutingRound({
    jobId, updatedAt, configurationSnapshot: {
      revision: 1, model_name: "model", gateway_url: "http://localhost",
      supports_pdf_input: true, supports_structured_output: true, sequential_calls: false,
    },
  })).toMatchObject({ job_id: jobId, routing_rounds: 1, routing_status: "assessing" });
  expect(await routing.recordRoutingAssessment({ jobId, round: 2, reason: "Wrong round", evidence: [], updatedAt })).toBe(false);
  expect(await routing.recordRoutingAssessment({ jobId, round: 1, reason: "Invoice", evidence: [], updatedAt })).toBe(true);
  await templates.updateTemplate({ templateId, fields: STARTER_INVOICE_FIELDS, updatedAt });
  expect(await routing.bindDocumentTemplate({ jobId, templateId, expectedRound: 1, updatedAt })).toBe(false);
  expect(await routing.holdDocumentRouting({ jobId, reason: "Changed Template", updatedAt })).toBe(true);
  expect(await routing.bindDocumentTemplate({ jobId, templateId, manual: true, updatedAt })).toBe(true);
  const resolved = await routing.getDocumentRouting(jobId);
  expect(resolved).toMatchObject({ routing_status: "resolved", selection_mode: "manual", routing_rounds: 1 });
  expect(resolved).not.toHaveProperty("workspace_id");
  expect(await jobs.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: updatedAt })).toMatchObject({
    template_id: templateId, template_version: 2,
  });
});

test("PostgreSQL completion persists results and typed search values for the accepted attempt", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);
  const jobs = createPostgresExtractionQueueStore(workspace);
  const search = createPostgresJobSearchStore(workspace);
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const completedAt = "2026-01-01T00:01:00.000Z";
  const templateId = "invoice";
  const jobId = "extraction";
  await templates.createTemplate({
    templateId, name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt,
  });
  await jobs.createQueuedExtractionJob({
    jobId, sourceFileKey: "source.pdf", sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 1,
    submittedAt, templateId, templateVersion: 1,
  });
  await jobs.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: submittedAt });
  expect(await jobs.recordExtractionJobModel({ jobId, attempt: 1, modelName: "model", route: "/chat", configurationRevision: 4 })).toBe(true);

  const input: Parameters<typeof jobs.completeExtractionJob>[0] = {
    jobId, attempt: 1, completedAt, modelName: "model", route: "/chat",
    results: [
      { field_id: "total_amount", status: "ok", answer: 5.5, normalized_value: "5.5", confidence: 0.9, evidence: "total" },
      { field_id: "invoice_number", status: "not_found", answer: undefined, normalized_value: null, confidence: null, evidence: null },
      { field_id: "vendor_name", status: "ok", answer: "Paperware _100", normalized_value: "Paperware _100", confidence: 1, evidence: null },
    ],
  };

  expect(await jobs.completeExtractionJob({ ...input, attempt: 2 })).toBe(false);
  expect(await jobs.completeExtractionJob(input)).toBe(true);
  expect(await jobs.completeExtractionJob({ ...input, results: [] })).toBe(false);

  await workspace.transaction(async (client) => {
    const results = await client.query("SELECT field_id, answer_json, confidence FROM job_results ORDER BY field_id");
    const indexed = await client.query("SELECT field_id, num_value, value_state FROM job_field_values ORDER BY field_id");
    expect(results.rows).toEqual([
      { field_id: "invoice_number", answer_json: null, confidence: null },
      { field_id: "total_amount", answer_json: "5.5", confidence: 0.9 },
      { field_id: "vendor_name", answer_json: JSON.stringify("Paperware _100"), confidence: 1 },
    ]);
    expect(indexed.rows).toEqual([
      { field_id: "invoice_number", num_value: null, value_state: "missing" },
      { field_id: "total_amount", num_value: 5.5, value_state: "value" },
      { field_id: "vendor_name", num_value: null, value_state: "value" },
    ]);
  });
  const catalog = await search.getSearchCatalog();
  expect(catalog.models).toEqual(["model"]);
  expect(catalog.templates[0].fields.find((field) => field.field_id === "vendor_name")?.known_values).toEqual(["Paperware _100"]);

  const query: Parameters<typeof search.searchExtractionJobs>[0] = {
    catalog, cursor: null, limit: 10, countCap: 10, withMatches: true,
    filter: {
      text: "_100",
      statuses: ["completed"],
      template_ids: [templateId],
      conditions: [
        { template_id: templateId, field_id: "total_amount", op: "gte", value: 5.5 },
        { any: [
          { cost: { op: "eq", value: 0 } },
          { template_id: templateId, field_id: "invoice_number", op: "not_found" },
        ] },
      ],
    },
  };

  expect(await search.searchExtractionJobs(query)).toMatchObject({
    total: 1, total_capped: false, has_more: false,
    jobs: [{ job_id: jobId, template_name: "Invoice", matches: [
      { field_id: "total_amount", display: "5.5" },
      { field_id: "invoice_number", value_state: "missing" },
      { field_id: "vendor_name", display: "Paperware _100" },
    ] }],
  });
  expect((await search.searchExtractionJobs({ ...query, cursor: { createdAt: submittedAt, jobId } })).jobs).toEqual([]);

});

test("PostgreSQL completion stores and searches a 10 KiB string answer", async () => {
  await using database = await createTestControlDatabase();
  await database.seedWorkspaces("first");
  const workspace = bindPostgresWorkspace(database.pool, "first");
  const templates = createPostgresWorkspaceTemplateStore(workspace);
  const jobs = createPostgresExtractionQueueStore(workspace);
  const search = createPostgresJobSearchStore(workspace);
  const submittedAt = "2026-01-01T00:00:00.000Z";
  const completedAt = "2026-01-01T00:01:00.000Z";
  const templateId = "invoice";
  const jobId = "extraction";
  const fieldId = "vendor_name";
  const answer = randomBytes(7_680).toString("base64url");
  await templates.createTemplate({
    templateId, name: "Invoice", description: null, fields: STARTER_INVOICE_FIELDS, createdAt: submittedAt,
  });
  await jobs.createQueuedExtractionJob({
    jobId, sourceFileKey: "source.pdf", sourceMimeType: "application/pdf", sourceName: null, sourceFilePageCount: 1,
    submittedAt, templateId, templateVersion: 1,
  });
  await jobs.claimExtractionJobForProcessing({ jobId, attempt: 1, claimedAt: submittedAt });
  expect(await jobs.completeExtractionJob({
    jobId, attempt: 1, completedAt, modelName: "model", route: "/chat",
    results: [{ field_id: fieldId, status: "ok", answer, normalized_value: answer, confidence: 1, evidence: null }],
  })).toBe(true);

  await workspace.transaction(async (client) => {
    const result = await client.query(
      `SELECT j.status, r.answer_json, v.text_value, v.text_norm FROM jobs j
       JOIN job_results r ON (r.workspace_id, r.job_id) = (j.workspace_id, j.id)
       JOIN job_field_values v ON (v.workspace_id, v.job_id, v.field_id) = (r.workspace_id, r.job_id, r.field_id)
       WHERE j.id = $1 AND r.field_id = $2`,
      [jobId, fieldId],
    );

    expect(result.rows).toEqual([{
      status: "completed", answer_json: JSON.stringify(answer), text_value: answer, text_norm: normalizeSearchText(answer),
    }]);

    // Show the available exact-match plan on a fixture with one value.
    await client.query("SET LOCAL enable_seqscan = off");

    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (COSTS OFF) SELECT job_id FROM job_field_values
       WHERE template_id = $1 AND field_id = $2 AND data_type = 'string' AND value_state = 'value'
         AND md5(text_norm) = md5($3::text) AND text_norm = $3`,
      [templateId, fieldId, normalizeSearchText(answer)],
    );

    const details = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(details).toContain("idx_job_field_values_text_digest");
    expect(details).toMatch(/Index Cond: .*md5\(text_norm\)/);
  });
  const catalog = await search.getSearchFields();

  const matchingIds = async (op: "is" | "starts_with" | "contains" | "ends_with", value: string) => {
    const result = await search.searchExtractionJobs({
      catalog, cursor: null, limit: 10, countCap: 10, withMatches: false,
      filter: { conditions: [{ template_id: templateId, field_id: fieldId, op, value }] },
    });

    return result.jobs.map((job) => job.job_id);
  };

  expect(await matchingIds("is", answer.toUpperCase())).toEqual([jobId]);
  expect(await matchingIds("is", `${answer}x`)).toEqual([]);
  expect(await matchingIds("starts_with", answer.slice(0, 2))).toEqual([jobId]);
  expect(await matchingIds("contains", answer.slice(-32, -16))).toEqual([jobId]);
  expect(await matchingIds("ends_with", answer.slice(-16))).toEqual([jobId]);
});
