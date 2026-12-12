import { expect, test } from "bun:test";
import type { JsonValue } from "../../../shared/json";
import {
  candidateMetadata,
  DOCUMENT_ASSESSMENT_LIMITS,
  feedback,
  validateDocumentClassification,
  validateSplitPlan,
} from "./documentAssessmentContract";

const candidates = [
  { id: "invoice", name: "Invoice", description: "An invoice that requests payment" },
  { id: "receipt", name: "Receipt", description: "Proof of payment received" },
];

const selected = {
  status: "selected" as const,
  template_id: "invoice",
  reason: "This is a request for payment",
  evidence: ["The document says Invoice and states payment is due"],
};

const blank = (page: number) => ({ page, reason: "Page contains no content", verified_blank: true });

test("candidate projection keeps only allowed metadata and never silently truncates large pools", () => {
  const withPrivate = candidates.map((candidate) => ({
    ...candidate,
    fields: [{ name: "PRIVATE FIELD", description: "PRIVATE GUIDANCE" }],
    arbitrary: "PRIVATE EXTRA",
  }));

  expect(candidateMetadata(withPrivate)).toEqual(candidates);
  expect(() =>
    candidateMetadata(
      Array.from({ length: DOCUMENT_ASSESSMENT_LIMITS.candidates + 1 }, (_, i) => ({ ...candidates[0]!, id: String(i) })),
    ),
  ).toThrow(expect.objectContaining({ code: "document_assessment_limit_exceeded" }));
  expect(() =>
    candidateMetadata([{ ...candidates[0]!, description: "a".repeat(DOCUMENT_ASSESSMENT_LIMITS.candidateBytes) }]),
  ).toThrow(expect.objectContaining({ code: "document_assessment_limit_exceeded" }));
  expect(feedback({ reason: " Compare payment terms ", evidence: ["Footer"] })).toEqual({
    reason: "Compare payment terms",
    evidence: ["Footer"],
  });
});

test("a valid classification passes and an invalid one is rejected", () => {
  expect(validateDocumentClassification(selected, candidates)).toEqual(selected);

  for (const response of [
    "not json",
    { ...selected, template_id: "outside-tag-pool" },
    { ...selected, evidence: [] },
    { ...selected, fields: [] },
    { ...selected, status: "no_match" },
  ] satisfies JsonValue[])
    expect(() => validateDocumentClassification(response, candidates)).toThrow(
      expect.objectContaining({ code: "document_assessment_invalid" }),
    );
});

test("split plans cover every selected page exactly once and only verified blanks can be excluded", () => {
  expect(validateSplitPlan([[3, 4], [1]], [], [1, 3, 4], false).groups).toEqual([[1], [3, 4]]);
  expect(validateSplitPlan([], [blank(2)], [2], true)).toEqual({ groups: [], exclusions: [blank(2)] });

  for (const [groups, exclusions, exclude] of [
    [[[1]], [], false],
    [[[1, 2], [2, 3, 4]], [], false],
    [[[0, 1, 2, 3, 4]], [], false],
    [[[1, 3, 4]], [blank(2)], false],
    [[[1, 3, 4]], [{ ...blank(2), verified_blank: false }], true],
  ] satisfies [JsonValue, JsonValue, boolean][])
    expect(() => validateSplitPlan(groups, exclusions, [1, 2, 3, 4], exclude)).toThrow();
});

test("manual plans may exclude nonblank pages but cannot declare empty nonblank work completed", () => {
  const excluded = { page: 2, reason: "User explicitly excluded cover", verified_blank: false };
  expect(validateSplitPlan([[3, 1]], [excluded], [1, 2, 3], false, true).groups).toEqual([[1, 3]]);
  expect(() => validateSplitPlan([[1, 3]], [excluded], [1, 2, 3], false)).toThrow();
  expect(() => validateSplitPlan([], [excluded], [2], true, true)).toThrow();
});
