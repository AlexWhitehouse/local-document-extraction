import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvaluationsPage } from "./EvaluationsPage.jsx";
import {
  accuracyVerdict,
  collectEvaluationEvidence,
  compareCandidates,
  documentFailures,
  improvementRequest,
  scoreResult,
} from "./candidateImprovement.js";

afterEach(cleanup);

const fields = [
  { id: "total", name: "Total", description: "Total due", data_type: "number" },
  { id: "vat", name: "VAT", description: "VAT amount", data_type: "number" },
  { id: "supplier", name: "Supplier", description: "Supplier name", data_type: "string" },
];

const template = { name: "Invoice", description: "", fields };

// Total is verified and wrong, VAT is wrong but unverified, Supplier is verified and right.
const reference = () => ({
  definitions: {},
  references: {
    "total:number": { verified: true, value: 12 },
    "vat:number": { verified: false, value: 2 },
    "supplier:string": { verified: true, value: "Acme" },
  },
});

const raw = (total) => [
  { field_id: "total", status: "ok", answer: total },
  { field_id: "vat", status: "ok", answer: 1 },
  { field_id: "supplier", status: "ok", answer: "Acme" },
];

const record = (id) => ({ recordId: id, revision: 0, fields, model: "m", processingMs: 1, attempts: 1 });

const documentFor = (key) => ({
  key,
  kind: "upload",
  file: new File(["%PDF"], `${key}.pdf`, { type: "application/pdf" }),
  name: `${key}.pdf`,
  reference: reference(),
  save: "idle",
  availability: "ok",
});

const pair = (id) => ({ status: "success", result: record(id), previous: null, detail: "retained" });

function evaluationWith({ documents = ["doc"], candidates = ["a"], details = {}, pairs } = {}) {
  const state = {
    id: "evaluation",
    mode: "templates",
    setup: { configured: true, model: "m" },
    library: { save_available: true },
    libraryVersion: 0,
    documents: documents.map(documentFor),
    candidates: candidates.map((id) => ({ id, revision: 0, model: "m", pdf: false, structured: false, template })),
    pairs: pairs || Object.fromEntries(documents.map((key) => [key, { a: pair(`${key}-a`) }])),
    alignments: {},
    columns: {},
  };

  const cache = {
    "doc-a": { raw: raw(10) },
    "doc2-a": { raw: raw(10) },
    ...details,
  };

  return {
    state,
    detail: vi.fn((id) => (id === "doc-a" ? cache[id] : null)),
    readDetail: vi.fn(async (id) => cache[id]),
    library: { source: vi.fn() },
  };
}

describe("evaluation evidence from candidate results", () => {
  it("sends only failing fields that have a verified expected answer", () => {
    const evaluation = evaluationWith();
    const document = evaluation.state.documents[0];
    const result = { ...record("doc-a"), raw: raw(10) };
    const failures = documentFailures(document, result, scoreResult(evaluation.state, document, "a", result));
    expect(failures).toEqual([
      expect.objectContaining({ field_id: "total", extracted: 10, expected: 12, expected_verified: true, verdict: "Mismatch" }),
    ]);
  });

  it("collects failures across documents, reading details that aren't on screen", async () => {
    const evaluation = evaluationWith({ documents: ["doc", "doc2"] });
    const candidate = evaluation.state.candidates[0];
    const collected = await collectEvaluationEvidence(evaluation, candidate, "Candidate 1: Invoice", "doc2");
    expect(evaluation.readDetail.mock.calls).toEqual([["doc-a"], ["doc2-a"]]);
    expect(evaluation.detail).not.toHaveBeenCalled();
    expect(collected.fieldNames).toEqual(["Total"]);
    expect(collected.evidence.accuracy).toEqual({ matched: 2, total: 4 });
    expect(collected.evidence.documents.map((document) => document.name)).toEqual(["doc.pdf", "doc2.pdf"]);
    expect(collected.sample.name).toBe("doc2.pdf");
    expect(await collected.sample.load()).toBe(evaluation.state.documents[1].file);
    expect(improvementRequest(collected.fieldNames)).toBe(
      "Improve the instructions for “Total” so the extracted values match the verified expected answers.",
    );
  });

  it("returns nothing when no verified field fails", async () => {
    const evaluation = evaluationWith({ details: { "doc-a": { raw: raw(12) } } });
    evaluation.detail.mockImplementation(() => null);
    expect(await collectEvaluationEvidence(evaluation, evaluation.state.candidates[0], "Candidate 1", "doc")).toBeNull();
  });
});

describe("before and after accuracy", () => {
  it("flags improved, regressed and unchanged accuracy", () => {
    expect(accuracyVerdict({ matched: 1, total: 2 }, { matched: 2, total: 2 })).toBe("improved");
    expect(accuracyVerdict({ matched: 2, total: 2 }, { matched: 1, total: 2 })).toBe("regressed");
    expect(accuracyVerdict({ matched: 1, total: 2 }, { matched: 2, total: 4 })).toBe("unchanged");
    expect(accuracyVerdict({ matched: 0, total: 0 }, { matched: 1, total: 1 })).toBe("unscored");
  });

  it("compares the original with its copy on the documents both ran", async () => {
    const evaluation = evaluationWith({
      candidates: ["a", "b"],
      details: { "doc-b": { raw: raw(12) } },
      pairs: { doc: { a: pair("doc-a"), b: pair("doc-b") } },
    });

    const comparison = await compareCandidates(evaluation, "a", "b", ["doc"]);
    expect(comparison.documents).toBe(1);
    expect(comparison.overall).toEqual({
      before: { matched: 1, total: 2 },
      after: { matched: 2, total: 2 },
      verdict: "improved",
    });
    expect(comparison.fields).toEqual([
      { name: "Total", before: { matched: 0, total: 1 }, after: { matched: 1, total: 1 }, verdict: "improved" },
      { name: "Supplier", before: { matched: 1, total: 1 }, after: { matched: 1, total: 1 }, verdict: "unchanged" },
    ]);
  });
});

describe("Improve failing fields and Test changes", () => {
  const groups = [
    {
      id: "total",
      title: "Include VAT in Total",
      rationale: "The verified total includes VAT.",
      dependsOn: [],
      operations: [
        { op: "update_field", fieldIndex: 0, expectName: "Total", set: { description: "Total due including VAT" } },
      ],
    },
  ];

  // `source` is the library template the candidate was chosen from.
  function setup({ source, patchResponse = async () => Response.json({ version: 4 }) } = {}) {
    const base = evaluationWith();

    if (source)
      base.state.candidates = base.state.candidates.map((c) => ({ ...c, template: { ...c.template, source } }));

    const evaluation = {
      ...base,
      patch: vi.fn(),
      edit: vi.fn(),
      editCandidates: vi.fn(),
      run: vi.fn(),
      clear: vi.fn(),
      duplicate: vi.fn(),
      remove: vi.fn(async () => () => {}),
      branch: vi.fn(() => "b"),
      hydrate: vi.fn(),
      setColumns: vi.fn(),
      setReference: vi.fn(),
      api: vi.fn(async (path, options) => {
        if (path === "/templates/assist") {
          const payload = JSON.parse(options.body.get("payload"));

          return Response.json({
            base: payload.base,
            evidence: { job: null, source: "no_binary_source_supplied", evaluation: { failures: 1 } },
            explanation: "Total misses VAT.",
            observations: [],
            groups,
          });
        }

        if (path === "/templates/tpl_1" && options?.method === "PATCH") return patchResponse();

        if (path === "/templates/tpl_1") return Response.json({ ...template, tags: ["finance"], current_version: 3 });

        return Response.json({ source: "model", suggestions: [] });
      }),
    };

    const page = (next) => (
      <EvaluationsPage evaluation={next} templates={[]} enabled maxSourceFileBytes={1000} toast={{ success: vi.fn(), error: vi.fn() }} />
    );

    const view = render(page(evaluation));

    return { evaluation, rerender: (state) => view.rerender(page({ ...evaluation, state: { ...evaluation.state, ...state } })) };
  }

  it("opens the assistant with the failing fields, then tests the edits on a copy and compares accuracy", async () => {
    const { evaluation, rerender } = setup();
    // Its own button beside the menu, not a menu item.
    fireEvent.click(screen.getByRole("button", { name: "Candidate 1 options" }));
    expect(screen.queryByRole("button", { name: "Improve failing fields" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Candidate 1 options" }));
    fireEvent.click(screen.getByRole("button", { name: "Improve failing fields for Candidate 1" }));
    // The assistant docks beside the evaluation; no template editor opens.
    const assistant = await screen.findByRole("complementary", { name: "Template assistant" });
    expect(screen.queryByRole("dialog", { name: "Edit template" })).toBeNull();
    expect(within(assistant).getByText("Candidate 1")).toBeTruthy();
    expect(within(assistant).getByRole("textbox").value).toContain("“Total”");
    expect(within(assistant).getByText(/1 failing field in 1 document/)).toBeTruthy();

    // Suggestions see the same failing fields.
    await waitFor(() =>
      expect(evaluation.api.mock.calls.some(([path]) => path === "/templates/assist/suggestions")).toBe(true),
    );
    const suggested = JSON.parse(evaluation.api.mock.calls.find(([path]) => path === "/templates/assist/suggestions")[1].body);
    expect(suggested.evaluation.documents[0].failures.map((failure) => failure.field_id)).toEqual(["total"]);

    fireEvent.click(within(assistant).getByRole("button", { name: "Send" }));
    fireEvent.click(await within(assistant).findByRole("button", { name: "Apply 1 change to draft" }));
    const sent = JSON.parse(evaluation.api.mock.calls.find(([path]) => path === "/templates/assist")[1].body.get("payload"));
    expect(sent.evaluation.documents[0].failures.map((failure) => failure.field_id)).toEqual(["total"]);
    expect(sent.evaluation.candidate.label).toBe("Candidate 1: Invoice");

    fireEvent.click(await within(assistant).findByRole("button", { name: "Test changes" }));
    await waitFor(() => expect(evaluation.branch).toHaveBeenCalled());
    expect(evaluation.branch.mock.calls[0][0]).toBe("a");
    expect(evaluation.branch.mock.calls[0][1].fields[0].description).toBe("Total due including VAT");
    expect(evaluation.edit).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Template assistant" })).toBeNull());

    const copy = { ...evaluation.state.candidates[0], id: "b", template: evaluation.branch.mock.calls[0][1] };
    const candidates = [...evaluation.state.candidates, copy];
    rerender({ candidates });
    await waitFor(() => expect(evaluation.run).toHaveBeenCalledWith(["b"], ["doc"]));
    expect(screen.getByRole("region", { name: "Test changes" })).toBeTruthy();

    evaluation.readDetail.mockImplementation(async (id) => (id === "doc-b" ? { raw: raw(12) } : { raw: raw(10) }));
    await act(async () => rerender({ candidates, pairs: { doc: { a: pair("doc-a"), b: pair("doc-b") } } }));
    const trial = screen.getByRole("region", { name: "Test changes" });
    await waitFor(() => expect(within(trial).getAllByText("Improved").length).toBeGreaterThan(0));
    expect(within(trial).getByText(/50% \(1\/2\) → 100% \(2\/2\)/)).toBeTruthy();

    fireEvent.click(within(trial).getByRole("button", { name: "Remove copy" }));
    await waitFor(() => expect(evaluation.remove).toHaveBeenCalledWith("b"));
    // A full journey through the assistant and the comparison; allow for slow runners.
  }, 20_000);

  it("saves the assistant's edits as a new template version and applies them to the candidate", async () => {
    const { evaluation } = setup({ source: { id: "tpl_1", version: 3 } });
    fireEvent.click(screen.getByRole("button", { name: "Candidate 1 options" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask assistant" }));
    const assistant = await screen.findByRole("complementary", { name: "Template assistant" });
    expect(within(assistant).getByRole("textbox").value).toBe("");

    fireEvent.click(within(assistant).getByRole("button", { name: "Review draft" }));
    fireEvent.click(await within(assistant).findByRole("button", { name: "Apply 1 change to draft" }));
    fireEvent.click(await within(assistant).findByRole("button", { name: "Apply and save" }));
    await waitFor(() => expect(evaluation.editCandidates).toHaveBeenCalledTimes(1));

    // Only the changed fields are sent, so the save creates one new version.
    const saved = evaluation.api.mock.calls.find(([path, options]) => path === "/templates/tpl_1" && options?.method === "PATCH");
    expect(Object.keys(JSON.parse(saved[1].body))).toEqual(["fields"]);
    expect(JSON.parse(saved[1].body).fields[0].description).toBe("Total due including VAT");
    // The update runs on the candidates at the time the save finished.
    const update = evaluation.editCandidates.mock.calls[0][0];
    const [candidate] = evaluation.state.candidates;
    const changes = update(candidate);
    expect(changes.template.fields[0].description).toBe("Total due including VAT");
    expect(changes.template.source).toEqual({ id: "tpl_1", version: 4 });
    // Another candidate, or this one with a template edited during the save, is left as it is.
    expect(update({ ...candidate, id: "other" })).toBeNull();
    expect(update({ ...candidate, template: { ...candidate.template, name: "Edited meanwhile" } })).toBeNull();
    expect(evaluation.edit).not.toHaveBeenCalled();
    expect(evaluation.branch).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Template assistant" })).toBeNull());
  });

  it("drops a save that finishes after the evaluation changed, and lets the next one save", async () => {
    let finish;

    const pending = new Promise((resolve) => {
      finish = resolve;
    });

    const { evaluation, rerender } = setup({ source: { id: "tpl_1", version: 3 }, patchResponse: () => pending });
    fireEvent.click(screen.getByRole("button", { name: "Candidate 1 options" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask assistant" }));
    const assistant = await screen.findByRole("complementary", { name: "Template assistant" });
    fireEvent.click(within(assistant).getByRole("button", { name: "Review draft" }));
    fireEvent.click(await within(assistant).findByRole("button", { name: "Apply 1 change to draft" }));
    fireEvent.click(await within(assistant).findByRole("button", { name: "Apply and save" }));
    await waitFor(() =>
      expect(evaluation.api.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(true),
    );

    rerender({ id: "evaluation-2" });
    await act(async () => finish(Response.json({ version: 4 })));
    expect(evaluation.editCandidates).not.toHaveBeenCalled();

    // The new evaluation isn't left waiting on the old save.
    fireEvent.click(screen.getByRole("button", { name: "Candidate 1 options" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask assistant" }));
    const next = await screen.findByRole("complementary", { name: "Template assistant" });
    fireEvent.click(within(next).getByRole("button", { name: "Review draft" }));
    fireEvent.click(await within(next).findByRole("button", { name: "Apply 1 change to draft" }));
    expect(within(next).getByRole("button", { name: "Apply and save" }).disabled).toBe(false);
  });

  it("keeps the assistant open and the candidate unchanged when its template isn't in the library", async () => {
    const { evaluation } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Candidate 1 options" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask assistant" }));
    const assistant = await screen.findByRole("complementary", { name: "Template assistant" });

    fireEvent.click(within(assistant).getByRole("button", { name: "Review draft" }));
    fireEvent.click(await within(assistant).findByRole("button", { name: "Apply 1 change to draft" }));
    fireEvent.click(await within(assistant).findByRole("button", { name: "Apply and save" }));
    await waitFor(() => expect(within(assistant).getByRole("button", { name: "Apply and save" }).disabled).toBe(false));
    expect(evaluation.editCandidates).not.toHaveBeenCalled();
    expect(screen.getByRole("complementary", { name: "Template assistant" })).toBeTruthy();
  });

  it("hides Improve failing fields when every verified field matches", () => {
    const passing = evaluationWith({ details: { "doc-a": { raw: raw(12) } } });
    passing.detail.mockImplementation((id) => (id === "doc-a" ? { raw: raw(12) } : null));
    render(
      <EvaluationsPage
        evaluation={{ ...passing, hydrate: vi.fn(), run: vi.fn(), patch: vi.fn(), edit: vi.fn() }}
        templates={[]}
        enabled
        maxSourceFileBytes={1000}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Candidate 1 options" }));
    expect(screen.queryByRole("button", { name: "Improve failing fields" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Improve failing fields for Candidate 1" })).toBeNull();
  });
});
