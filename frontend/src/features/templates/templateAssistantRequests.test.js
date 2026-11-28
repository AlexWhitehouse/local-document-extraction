import { describe, expect, it, vi } from "vitest";
import { requestSuggestions } from "../palette/flows/templateDrafts.js";
import {
  getTemplateAssistantEvidence,
  readTemplateAssistantProposal,
  requestTemplateAssistance,
  requestTemplateAssistantSuggestions,
} from "./templateAssistantRequests.js";

describe("Template assistant requests", () => {
  const draft = { name: "Invoice", fields: [] };
  const base = { editorId: "editor", revision: 2, requestId: 3, scopeGeneration: 1, templateId: "invoice" };

  it("posts the payload and only attaches a document when supplied", async () => {
    const response = { base };
    const request = vi.fn(async () => response);
    const signal = new AbortController().signal;
    const payload = { draft, action: "edit", instructions: "Review", base, jobId: "job", useRetainedSource: false };
    const sample = new File(["sample"], "sample.pdf", { type: "application/pdf" });

    await expect(requestTemplateAssistance(request, payload, { sample, signal })).resolves.toBe(response);
    await requestTemplateAssistance(request, payload, { signal });

    const [[path, options], [, withoutSample]] = request.mock.calls;

    expect(path).toBe("/templates/assist");
    expect(options).toEqual({ method: "POST", body: expect.any(FormData), signal });
    expect([...options.body.keys()]).toEqual(["payload", "document"]);
    expect(options.body.get("payload")).toBe(JSON.stringify(payload));
    expect(options.body.get("document")).toBe(sample);
    expect([...withoutSample.body.keys()]).toEqual(["payload"]);
  });

  it("requires the echoed base and returns only the model output and evidence", () => {
    const output = { explanation: "Ready", observations: [], groups: [] };
    const evidence = { job: { job_id: "job" } };
    const answer = { ...output, base: { ...base }, evidence, extra: "unused" };

    expect(readTemplateAssistantProposal(answer, base)).toEqual({ output, evidence });
    expect(readTemplateAssistantProposal({ ...answer, base: { ...base, revision: 1 } }, base)).toBeNull();
    expect(readTemplateAssistantProposal(null, base)).toBeNull();
  });

  it("forwards suggestion context and leaves the palette cap and malformed-response fallback to the palette", async () => {
    const data = { source: "model", suggestions: ["One", "Two", "Three", "Four"] };
    const request = vi.fn().mockResolvedValueOnce(data).mockResolvedValueOnce(data).mockResolvedValueOnce({ suggestions: {} });
    const signal = new AbortController().signal;
    const payload = { draft, jobId: "job", sampleName: "sample.pdf", evaluation: { sample_document: null } };

    await expect(requestTemplateAssistantSuggestions(request, payload, signal)).resolves.toBe(data);
    expect(request).toHaveBeenNthCalledWith(1, "/templates/assist/suggestions", {
      method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    await expect(requestSuggestions({ request, draft, signal })).resolves.toEqual(["One", "Two", "Three"]);
    expect(request.mock.calls[1][1].body).toBe(JSON.stringify({ draft }));
    await expect(requestSuggestions({ request, draft, signal })).resolves.toEqual([]);
  });

  it("encodes the evidence job ID and passes through the abort signal", async () => {
    const detail = { job_id: "job/with spaces" };
    const request = vi.fn(async () => detail);
    const signal = new AbortController().signal;

    await expect(getTemplateAssistantEvidence(request, detail.job_id, signal)).resolves.toBe(detail);
    expect(request).toHaveBeenCalledExactlyOnceWith("/templates/assist/evidence/job%2Fwith%20spaces", { method: "GET", signal });
  });
});
