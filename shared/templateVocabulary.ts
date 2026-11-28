import { isString, type JsonValue } from "./json";

export const COLUMN_DATA_TYPES = ["string", "number", "boolean", "date"] as const;

export const TABLE_DATA_TYPES = ["object", "array<object>"] as const;

const [objectType, arrayOfObjectsType] = TABLE_DATA_TYPES;

export const TEMPLATE_DATA_TYPES = [...COLUMN_DATA_TYPES, objectType, "array", arrayOfObjectsType] as const;

export type TemplateDataType = (typeof TEMPLATE_DATA_TYPES)[number];

export type TemplateColumnDataType = (typeof COLUMN_DATA_TYPES)[number];

export type TemplateTableDataType = (typeof TABLE_DATA_TYPES)[number];

export const MAX_TEMPLATE_FIELDS = 50;

export const MAX_TEMPLATE_OBJECT_COLUMNS = 20;

export const MAX_TEMPLATE_TABLE_FIELDS = 1;

export function isTemplateDataType(value: unknown): value is TemplateDataType {
  return TEMPLATE_DATA_TYPES.some((type) => type === value);
}

export function isTemplateColumnDataType(value: unknown): value is TemplateColumnDataType {
  return COLUMN_DATA_TYPES.some((type) => type === value);
}

export function isTableType(value: unknown): value is TemplateTableDataType {
  return TABLE_DATA_TYPES.some((type) => type === value);
}

export function normalizeTemplateName(value: JsonValue | undefined): string {
  return isString(value)
    ? value
        .replace(/[^a-zA-Z0-9 ]+/g, "")
        .trim()
        .replace(/\s+/g, " ")
    : "";
}

export function templateIdentity(value: JsonValue | undefined): string {
  return normalizeTemplateName(value).toLowerCase().replace(/\s+/g, "_");
}
