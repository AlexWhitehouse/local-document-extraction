/** Values carried by JSON payloads. Optional object members may be absent before encoding. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

export type JsonObject = { [key: string]: JsonValue | undefined };

export function parseJson(text: string): JsonValue {
  // SAFETY: JSON.parse without a reviver produces only JSON primitives, arrays and objects.
  return JSON.parse(text) as JsonValue;
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number";
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/** Narrow an already decoded JSON value without erasing its member types. */
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isJsonArray(value: JsonValue | undefined): value is JsonValue[] {
  return Array.isArray(value);
}
