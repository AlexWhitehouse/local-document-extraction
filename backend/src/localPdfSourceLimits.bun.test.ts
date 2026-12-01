import { createLocalWorkspaceProductStoreRegistry, createTestProductDirectory } from "./testing/productDatabaseFixture";
import { createLocalApplication } from "./testing/productRuntimeFixture";
import { workspaceControlFixture, workspaceFixture } from "./testing/workspaceControlFixture";
import { afterEach, expect, mock } from "bun:test";
import { fixtureTest as test } from "./testing/fixtureTest";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";

import { createTestSourceStorage } from "./testing/installationSourceFilesFixture";

import { configureTestWorkspace } from "./testing/workspaceModelFixture";
import { pdfWithPageTreeInObjectStream } from "./testing/pdfSourceFixtures";
import { PDF_INSPECTION_LIMITS } from "./lib/pdfInspectionLimits";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test.each(["/v1/extract", "/v1/templates/generate"])(
  "%s rejects compressed PDF expansion before durable or gateway side effects",
  async (path) => {
    const stateDirectory = await createTestProductDirectory(join(tmpdir(), "pdf-admission-limits-"));
    cleanups.push(() => rm(stateDirectory, { recursive: true, force: true }));

    const workspace = workspaceFixture({
      id: "workspace_pdf_limits",
      name: "PDF limits",
      max_source_file_bytes: 1024 * 1024,
    });

    await configureTestWorkspace({ stateDirectory, workspaceId: workspace.id });
    const registry = createLocalWorkspaceProductStoreRegistry({ stateDirectory });
    cleanups.push(registry.closeAll);
    const lease = registry.acquire({ workspaceId: workspace.id })!;

    try {
      await lease.store.createTemplate({
        templateId: "tpl_invoice",
        name: "Invoice",
        description: null,
        fields: [{ id: "total", name: "Total", data_type: "number", description: "Invoice total" }],
        createdAt: new Date().toISOString(),
      });
    } finally {
      lease.release();
    }

    const scheduled: string[] = [];

    const sourceStorage = createTestSourceStorage(stateDirectory);

    const application = createLocalApplication({
      auth: { handler: async () => new Response(null), getSession: async () => null },
      workspaceControl: workspaceControlFixture({
        authorizeApiKey: async ({ apiKey }: { apiKey: string }) => (apiKey === "test-workspace-key" ? workspace : null),
        hasPendingStarterTemplateBootstrap: async () => false,
      }),
      stateDirectory,
      productStoreRegistry: registry,
      sourceFileStore: sourceStorage.files,
      scheduleQueuedJob: async (job) => {
        scheduled.push(job.job_id);
      },
    });

    const originalFetch = globalThis.fetch;

    const gateway = mock(
        async () =>
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    name: "Invoice",
                    description: "Invoice details",
                    fields: [{ name: "Total", description: "Invoice total", data_type: "number" }],
                  }),
                },
              },
            ],
          }),
    );

    globalThis.fetch = Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = input instanceof Request ? input.url : String(input);

        return url.startsWith(sourceStorage.s3.endpoint + "/") ? originalFetch(input, init) : gateway();
      },
      { preconnect: originalFetch.preconnect },
    );
    cleanups.push(() => { globalThis.fetch = originalFetch; });

    const submit = (bytes: Uint8Array) => {
      const body = new FormData();
      body.set("document", new File([new Uint8Array(bytes)], "invoice.pdf", { type: "application/pdf" }));

      if (path === "/v1/extract") body.set("template_id", "tpl_invoice");

      return application(
        new Request(`http://localhost${path}`, {
          method: "POST",
          body,
          headers: { authorization: "Bearer test-workspace-key" },
        }),
      );
    };

    // The page tree must be decoded to count pages, past the inspector's memory ceiling.
    const bomb = pdfWithPageTreeInObjectStream(PDF_INSPECTION_LIMITS.workerHardRssBytes + 64 * 1024 * 1024);
    expect(bomb.byteLength).toBeLessThan(1024 * 1024);
    const response = await submit(bomb);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "pdf_source_file_limit_exceeded" } });
    expect(gateway).not.toHaveBeenCalled();
    expect(scheduled).toEqual([]);
    expect(await readdir(join(stateDirectory, "scratch", "active", "submissions"))).toEqual([]);
    expect(sourceStorage.s3.objects.size).toBe(0);
    const afterRejection = registry.acquire({ workspaceId: workspace.id })!;

    try {
      expect(await afterRejection.store.listExtractionJobs({ limit: 10 })).toEqual([]);
    } finally {
      afterRejection.release();
    }

    // A rejected parser must release its process/permit so ordinary work remains usable.
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const valid = await submit(await pdf.save());
    expect(valid.status).toBe(path === "/v1/extract" ? 202 : 200);
    expect(await readdir(join(stateDirectory, "scratch", "active", "submissions"))).toEqual([]);

    if (path === "/v1/extract") {
      expect(scheduled).toHaveLength(1);
      expect(gateway).not.toHaveBeenCalled();
    } else {
      expect(gateway).toHaveBeenCalledTimes(1);
    }
  },
);
