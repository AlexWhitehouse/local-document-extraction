import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createDocumentRequestAdapter } from "../../documents/documentRequestAdapter.js";
import { ExportFlow } from "./ExportFlow.jsx";

describe("Document export request", () => {
  it.each([
    {
      disposition: `attachment; filename=" report; March.xlsx "; filename*=UTF-8''%FF`,
      toolbarFilename: " report; March.xlsx ",
      paletteFilename: "report",
    },
    {
      disposition: `attachment; filename="plain.xlsx"; filename*=UTF-8''caf%C3%A9`,
      toolbarFilename: "café",
      paletteFilename: "café",
    },
    { disposition: "", toolbarFilename: "job-export.xlsx", paletteFilename: "documents.json" },
  ])("preserves toolbar and palette export policies for $toolbarFilename", async ({ disposition, toolbarFilename, paletteFilename }) => {
    const blob = new Blob(["export"]);
    const headers = new Headers({ "content-disposition": disposition, "x-skipped-job-count": "2" });
    const request = vi.fn(async () => ({ blob, headers }));
    const adapter = createDocumentRequestAdapter({ request });
    const jobIds = [" one ", "one"];
    const context = { request, notify: vi.fn() };
    const onFinish = vi.fn();
    const downloaded = vi.fn();
    URL.createObjectURL = vi.fn(() => "blob:export");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click() {
      downloaded(this.download);
    });

    await expect(adapter.exportDocuments([...jobIds, ""])).resolves.toEqual({
      blob, filename: toolbarFilename, exportedCount: 0, skippedCount: 2,
    });

    render(<ExportFlow interpretation={{ args: { format: "json" } }} targets={{ jobIds }} context={context} onFinish={onFinish} />);
    fireEvent.click(await screen.findByRole("button", { name: "Export 2 documents" }));
    await waitFor(() => expect(onFinish).toHaveBeenCalledOnce());
    expect(downloaded).toHaveBeenCalledWith(paletteFilename);
    expect(context.notify).toHaveBeenCalledWith("document.export", "success", { exportedCount: 2, skippedCount: 2 });

    const options = { method: "POST", headers: { "content-type": "application/json" }, responseType: "blob" };

    expect(request.mock.calls).toEqual([
      ["/jobs/export", { ...options, body: JSON.stringify({ job_ids: ["one"] }), recoverForbiddenAccess: false }],
      ["/jobs/export", { ...options, body: JSON.stringify({ job_ids: jobIds, format: "json" }) }],
    ]);
  });

  it("keeps the toolbar's missing-blob error", async () => {
    const request = vi.fn(async () => ({ headers: new Headers() }));
    const adapter = createDocumentRequestAdapter({ request });

    await expect(adapter.exportDocuments(["one"])).rejects.toThrow("Job export returned an invalid response");
  });
});
