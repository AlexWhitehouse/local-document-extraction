import { isJsonArray, isJsonObject as isRecord, isString, type JsonValue } from "./json";
import { failAssistantContract as fail } from "./templateAssistantContractError";

export const SUGGESTION_LIMITS = Object.freeze({
  suggestions: 6,
  labelCharacters: 80,
  requestCharacters: 300,
  reasonCharacters: 160,
});

export type RequestSuggestion = { label: string; request: string; reason: string };

export const SUGGESTION_OUTPUT_CONTRACT = `Return exactly a JSON object {"suggestions":[{"label":string,"request":string,"reason":string}]} with 0 to ${SUGGESTION_LIMITS.suggestions} suggestions. Return an empty array when no grounded suggestions are available. No additional properties anywhere. label: a short, specific request the user could make about THIS draft (at most ${SUGGESTION_LIMITS.labelCharacters} characters). request: the full request text that will be sent if chosen (at most ${SUGGESTION_LIMITS.requestCharacters} characters). reason: why it is relevant, citing the draft field, column, problem or evidence it is based on (at most ${SUGGESTION_LIMITS.reasonCharacters} characters).`;

const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * Suggested requests only prefill the user's request box; they never change the draft, so model output is
 * normalised rather than rejected: unknown properties are ignored, long labels and reasons are shortened, and
 * unusable or duplicate suggestions are dropped. Requests are never shortened because they are sent verbatim.
 */
export function validateSuggestionOutput(value: JsonValue | undefined): RequestSuggestion[] {
  if (!isRecord(value) || !isJsonArray(value.suggestions)) fail("Return a JSON object with a suggestions array");
  const seen = new Set<string>();
  const suggestions: RequestSuggestion[] = [];

  for (const item of value.suggestions) {
    if (!isRecord(item) || !isString(item.label) || !isString(item.request) || !isString(item.reason)) continue;
    const label = clipText(item.label.trim(), SUGGESTION_LIMITS.labelCharacters);
    const request = item.request.trim();
    const reason = clipText(item.reason.trim(), SUGGESTION_LIMITS.reasonCharacters);

    if (!label || !request || !reason || request.length > SUGGESTION_LIMITS.requestCharacters || seen.has(label))
      continue;
    seen.add(label);
    suggestions.push({ label, request, reason });
  }

  if (value.suggestions.length && !suggestions.length)
    fail(
      `Each suggestion needs non-empty label, request and reason text, with requests of at most ${SUGGESTION_LIMITS.requestCharacters} characters`,
    );

  return suggestions.slice(0, SUGGESTION_LIMITS.suggestions);
}
