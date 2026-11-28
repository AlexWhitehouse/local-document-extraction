import { isBoolean, isNumber, isString, type JsonValue } from "./json";

export const EXPECTED_SCALAR_TYPES = ["string", "number", "boolean", "date"] as const;

export type ExpectedScalarType = (typeof EXPECTED_SCALAR_TYPES)[number];

export function isExpectedScalarType(value: JsonValue | undefined): value is ExpectedScalarType {
  return EXPECTED_SCALAR_TYPES.some((type) => type === value);
}

export const fieldIdentity = (field: { name: string; data_type: string }) =>
  `${field.name.trim().toLocaleLowerCase()}:${field.data_type}`;

const text = (value: string) =>
  value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\p{P}\p{S}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

export const isBlankValue = (value: JsonValue | undefined) =>
  value === undefined || value === null || (isString(value) && !value.trim());

type Scalar = { valid: false } | { valid: true; value: string | number | boolean };

const invalidScalar = (): Scalar => ({ valid: false });

/** Parses stored Expected answers without assuming an order for ambiguous dates. */
export function scalarValue(value: JsonValue | undefined, type: string, exact = false): Scalar {
  if (isBlankValue(value)) return invalidScalar();

  if (type === "string") return isString(value) ? { valid: true, value: exact ? value : text(value) } : invalidScalar();

  if (type === "number") {
    if (isNumber(value)) return Number.isFinite(value) ? { valid: true, value } : invalidScalar();

    if (!isString(value)) return invalidScalar();
    const cleaned = value.trim().replace(/^[£$€]\s*/, "");

    if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(cleaned)) return invalidScalar();
    const number = Number(cleaned.replaceAll(",", ""));

    return Number.isFinite(number) ? { valid: true, value: number } : invalidScalar();
  }

  if (type === "boolean") {
    if (isBoolean(value)) return { valid: true, value };

    if (isString(value) && /^(true|false|yes|no)$/i.test(value.trim()))
      return { valid: true, value: /^(true|yes)$/i.test(value.trim()) };

    return invalidScalar();
  }

  return type === "date" ? calendarDateValue(value) : invalidScalar();
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

type DateOrder = "dmy" | "mdy";

/** Applies an explicit numeric date order when the caller supplies one. */
export function calendarDateValue(value: JsonValue | undefined, dateOrder?: DateOrder): Scalar {
  if (!isString(value)) return invalidScalar();

  const source = value.trim();
  let year: number, month: number, day: number;
  let match = source.match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (match) [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else {
    match = source.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);

    if (match) {
      const a = Number(match[1]),
        b = Number(match[2]);

      if (!dateOrder && a <= 12 && b <= 12 && a !== b) return invalidScalar();
      year = Number(match[3]);
      month = dateOrder === "dmy" ? b : dateOrder === "mdy" ? a : a > 12 ? b : a;
      day = dateOrder === "dmy" ? a : dateOrder === "mdy" ? b : a > 12 ? a : b;
    } else {
      match = source.toLowerCase().match(/^(?:(\d{1,2})\s+([a-z]+)|([a-z]+)\s+(\d{1,2})),?\s+(\d{4})$/);

      if (!match) return invalidScalar();
      day = Number(match[1] || match[4]);
      year = Number(match[5]);
      const name = match[2] || match[3];
      month = MONTHS.findIndex((m) => m === name || m.slice(0, 3) === name) + 1;
    }
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  return year >= 1000 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? { valid: true, value: date.toISOString().slice(0, 10) }
    : invalidScalar();
}
