import { expect, test } from "bun:test";

import { createLocalProductAnalytics } from "./localProductAnalytics";

test("local product analytics appends whitelisted events in Workspace batches", async () => {

  const batches: string[][] = [];
  const timestamps = [new Date("2026-07-09T12:00:00.000Z"), new Date("2026-07-10T08:30:00.000Z")];

  const analytics = createLocalProductAnalytics({
    appendWorkspace: async (workspaceId, lines) => {
      expect(workspaceId).toBe("workspace_research");
      batches.push(lines);
    },
    now: () => timestamps.shift() ?? new Date("2026-07-10T08:30:00.000Z"),
  });

  analytics.record({
    type: "document_submitted",
    workspaceId: "workspace_research",
    templateId: "tpl_invoice",
    templateVersion: 2,
    extractionJobId: "job_invoice",
    status: "queued",
    attempt: 1,
    sourceMimeType: "application/pdf",
    sourceByteSize: 2048,
  });
  analytics.record({
    type: "extraction_completed",
    workspaceId: "workspace_research",
    templateId: "tpl_invoice",
    templateVersion: 2,
    extractionJobId: "job_invoice",
    status: "completed",
    attempt: 1,
    sourceMimeType: "application/pdf",
    sourceByteSize: 2048,
    modelName: "local-model",
    fieldCount: 3,
  });
  await analytics.flush();

  const submittedLines = batches[0]!;

  expect(submittedLines).toHaveLength(1);
  expect(JSON.parse(submittedLines[0]!)).toEqual({
    occurred_at: "2026-07-09T12:00:00.000Z",
    type: "document_submitted",
    workspace_id: "workspace_research",
    template_id: "tpl_invoice",
    template_version: 2,
    extraction_job_id: "job_invoice",
    status: "queued",
    attempt: 1,
    source_mime_type: "application/pdf",
    source_byte_size: 2048,
  });

  const completedLines = batches[1]!;

  expect(completedLines).toHaveLength(1);
  expect(JSON.parse(completedLines[0]!)).toMatchObject({
    occurred_at: "2026-07-10T08:30:00.000Z",
    type: "extraction_completed",
    extraction_job_id: "job_invoice",
    model_name: "local-model",
    field_count: 3,
  });
});

test("local product analytics serializes only the approved privacy-safe fields", async () => {

  const appended: string[] = [];

  const analytics = createLocalProductAnalytics({
    appendWorkspace: async (_workspaceId, lines) => { appended.push(...lines); },
    now: () => new Date("2026-07-09T12:00:00.000Z"),
  });

  const privateEvent = {
    type: "extraction_failed" as const,
    workspaceId: "workspace_research",
    templateId: "tpl_invoice",
    templateVersion: 2,
    extractionJobId: "job_invoice",
    status: "failed" as const,
    attempt: 2,
    sourceMimeType: "image/png",
    errorCode: "processing_error",
    fieldCount: 3,
    sourceName: "customer-invoice.png",
    accountEmail: "ada@example.com",
    apiKey: "workspace_secret_key",
    answer: "INV-001",
    evidence: "Invoice number is INV-001",
    sourceBytes: "binary document contents",
  };

  analytics.record(privateEvent);
  await analytics.flush();

  const content = appended.join("");
  expect(JSON.parse(content)).toEqual({
    occurred_at: "2026-07-09T12:00:00.000Z",
    type: "extraction_failed",
    workspace_id: "workspace_research",
    template_id: "tpl_invoice",
    template_version: 2,
    extraction_job_id: "job_invoice",
    status: "failed" as const,
    attempt: 2,
    source_mime_type: "image/png",
    error_code: "processing_error",
    field_count: 3,
  });
  expect(content).not.toContain("customer-invoice.png");
  expect(content).not.toContain("ada@example.com");
  expect(content).not.toContain("workspace_secret_key");
  expect(content).not.toContain("INV-001");
  expect(content).not.toContain("binary document contents");
});

test("local product analytics warnings do not fail the product operation that emitted an event", async () => {
  const warnings: Array<{ message: string; error: unknown }> = [];

  const analytics = createLocalProductAnalytics({
    appendWorkspace: async () => {
      throw new Error("database unavailable");
    },
    logger: {
      warn: (message, error) => warnings.push({ message, error }),
    },
  });

  expect(() =>
    analytics.record({
      type: "template_created",
      workspaceId: "workspace_research",
      templateId: "tpl_invoice",
      templateVersion: 1,
      status: "active",
      fieldCount: 3,
    }),
  ).not.toThrow();
  await analytics.flush();

  expect(warnings).toEqual([
    expect.objectContaining({
      message: "Local product analytics write failed",
      error: expect.any(Error),
    }),
  ]);
});

test("an event that cannot be serialized is dropped with a warning instead of throwing", async () => {
  const warnings: string[] = [];
  const appended: string[] = [];

  const analytics = createLocalProductAnalytics({
    appendWorkspace: async (_workspaceId, lines) => {
      appended.push(...lines);
    },
    logger: { warn: (message) => warnings.push(message) },
    now: () => new Date(Number.NaN),
  });

  expect(() =>
    analytics.record({ type: "template_created", workspaceId: "w", templateId: "t", templateVersion: 1, status: "active", fieldCount: 1 }),
  ).not.toThrow();
  await analytics.flush();

  expect(warnings).toEqual(["Local product analytics emission failed"]);
  expect(appended).toEqual([]);
});

test("a throwing logger cannot fail the operation that recorded an event", async () => {
  const analytics = createLocalProductAnalytics({
    appendWorkspace: async () => {
      throw new Error("database unavailable");
    },
    logger: {
      warn: () => {
        throw new Error("logger unavailable");
      },
    },
    now: () => new Date(Number.NaN),
  });

  const event = { type: "template_created", workspaceId: "w", templateId: "t", templateVersion: 1, status: "active", fieldCount: 1 } as const;
  expect(() => analytics.record(event)).not.toThrow();
  await expect(analytics.flush()).resolves.toBeUndefined();
});

test("analytics batches bursts and flushes events arriving during a write", async () => {
  const batches: string[] = [];
  let release!: () => void;

  const firstWrite = new Promise<void>((resolve) => {
    release = resolve;
  });

  const analytics = createLocalProductAnalytics({
    now: () => new Date("2026-09-05T12:00:00.000Z"),
    appendWorkspace: async (_workspaceId, lines) => {
      batches.push(lines.join(""));

      if (batches.length === 1) await firstWrite;
    },
  });

  const event = {
    type: "template_created",
    workspaceId: "workspace",
    templateId: "template",
    templateVersion: 1,
    status: "active",
    fieldCount: 1,
  } as const;

  for (let i = 0; i < 100; i++) analytics.record(event);
  await Bun.sleep(1);
  analytics.record(event);
  release();
  await analytics.flush();
  expect(batches).toHaveLength(2);
  expect(batches.join("").trim().split("\n")).toHaveLength(101);
});
