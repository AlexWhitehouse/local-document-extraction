import { describe, expect, it } from "bun:test";
import { SUGGESTION_LIMITS, validateSuggestionOutput } from "../../../shared/templateRequestSuggestions";

describe("suggestion output contract", () => {
  const suggestion = {
    label: "Review Total",
    request: "Is Total clear about currency?",
    reason: "Review its instructions",
  };

  it("accepts an empty list and rejects output without a usable suggestion", () => {
    expect(validateSuggestionOutput({ suggestions: [] })).toEqual([]);
    expect(validateSuggestionOutput({ suggestions: [suggestion] })).toEqual([suggestion]);

    for (const value of [
      null,
      [],
      {},
      { suggestions: null },
      { suggestions: [{ ...suggestion, reason: "" }] },
      { suggestions: [{ ...suggestion, request: "x".repeat(SUGGESTION_LIMITS.requestCharacters + 1) }] },
    ])
      expect(() => validateSuggestionOutput(value)).toThrow();
  });

  it("normalises imperfect model output instead of rejecting it", () => {
    const label = ` ${"L".repeat(SUGGESTION_LIMITS.labelCharacters + 1)} `;
    const reason = "x".repeat(SUGGESTION_LIMITS.reasonCharacters + 9);

    const [first] = validateSuggestionOutput({
      extra: true,
      suggestions: [{ ...suggestion, label, reason, reason_placeholder: "" }],
    });

    expect(first.label).toHaveLength(SUGGESTION_LIMITS.labelCharacters);
    expect(first.label.endsWith("…")).toBe(true);
    expect(first.reason).toHaveLength(SUGGESTION_LIMITS.reasonCharacters);
    expect(first.request).toBe(suggestion.request);

    const extras = Array.from({ length: SUGGESTION_LIMITS.suggestions }, (_, index) => `Review ${index}`);

    const kept = validateSuggestionOutput({
      suggestions: [
        suggestion,
        { ...suggestion, request: "Duplicate label" },
        { ...suggestion, label: "Too long", request: "x".repeat(SUGGESTION_LIMITS.requestCharacters + 1) },
        { label: "Missing reason", request: "Request" },
        "not an object",
        ...extras.map((extra) => ({ ...suggestion, label: extra })),
      ],
    });

    expect(kept.map((entry) => entry.label)).toEqual([suggestion.label, ...extras.slice(0, -1)]);
  });
});
