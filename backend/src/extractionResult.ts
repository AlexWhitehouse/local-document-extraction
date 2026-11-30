import { parseJson, type JsonValue } from "../../shared/json";

export function parseStoredAnswer(answerJson: string | null): JsonValue {
  if (answerJson === null) return null;

  try {
    return parseJson(answerJson);
  } catch {
    return null;
  }
}
