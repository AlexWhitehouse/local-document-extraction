import { isString, isBoolean, isJsonArray, type JsonValue, type JsonObject } from "../../../shared/json";
import {
  EXPECTED_SCALAR_TYPES,
  fieldIdentity,
  isExpectedScalarType,
  scalarValue,
  type ExpectedScalarType,
} from "../../../shared/expectedAnswers";
import { HttpError } from "./http";

/** The Expected answer set of a Saved Evaluation document, stored exactly as validated. */
export type ExpectedAnswerSet = {
  version: 1;
  definitions: Record<string, ReferenceDefinition>;
  references: Record<string, ExpectedAnswer>;
};

type TableColumn = { key: string; heading: string; data_type: ExpectedScalarType; description?: string };

export type ReferenceDefinition = {
  id?: string;
  name: string;
  data_type: ExpectedScalarType | "array<object>" | "object" | "array";
  description?: string;
  object_schema?: { mode: "table"; columns: TableColumn[] };
};

export type ExpectedAnswer = {
  verified: boolean;
  absent?: boolean;
  exact?: boolean;
  value?: JsonValue | undefined;
  rows?: { mode: string; key?: string } | null;
  cellStates?: Array<Record<string, "absent" | "ignored">>;
};

export type ReferenceFieldSummary = {
  identity: string;
  name: string;
  data_type: ReferenceDefinition["data_type"];
  verified: boolean;
};

export const MAX_REFERENCE_BYTES = 1024 * 1024;

export const MAX_REFERENCE_DEFINITIONS = 500;

const MAX_TABLE_COLUMNS = 20;

const DATA_TYPES: readonly string[] = [...EXPECTED_SCALAR_TYPES, "array<object>", "object", "array"];

const invalid = (message: string) => new HttpError(400, "invalid_reference", message);

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  Boolean(value) && typeof value === "object" && !isJsonArray(value);

function onlyKeys(value: JsonObject, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));

  if (unknown !== undefined) throw invalid(`${label} has an unsupported property: ${unknown}`);
}

const optionalString = (value: JsonValue | undefined) => value === undefined || isString(value);

const optionalBoolean = (value: JsonValue | undefined) => value === undefined || isBoolean(value);

/**
 * Validates an Expected answer set without changing it. Verification is only ever carried over from
 * the input: nothing becomes verified here, and draft values of unverified answers are kept as drafts.
 */
export function parseExpectedAnswerSet(input: JsonValue | undefined): ExpectedAnswerSet {
  if (!isObject(input)) throw invalid("reference must be an object");
  onlyKeys(input, ["version", "definitions", "references"], "reference");

  if (input.version !== 1) throw invalid("reference version must be 1");
  const { definitions, references } = input;

  if (!isObject(definitions) || !isObject(references))
    throw invalid("reference definitions and references must be objects");

  if (new TextEncoder().encode(JSON.stringify(input)).byteLength > MAX_REFERENCE_BYTES) {
    throw new HttpError(413, "reference_too_large", `Expected answers exceed ${MAX_REFERENCE_BYTES} bytes`);
  }

  const identities = Object.keys(definitions);

  if (identities.length > MAX_REFERENCE_DEFINITIONS)
    throw invalid(`reference may define at most ${MAX_REFERENCE_DEFINITIONS} fields`);

  const validatedDefinitions = new Map<string, ReferenceDefinition>();

  for (const identity of identities) {
    const definition = definitions[identity];
    validateDefinition(identity, definition);
    validatedDefinitions.set(identity, definition);
  }

  for (const [identity, answer] of Object.entries(references)) {
    const definition = validatedDefinitions.get(identity);

    if (!Object.hasOwn(definitions, identity) || !definition)
      throw invalid(`Expected answer ${identity} has no field definition`);
    validateAnswer(identity, definition, answer);
  }

  // SAFETY: The version and both dictionaries were checked; every definition and answer passed their complete validators without mutation.
  return input as ExpectedAnswerSet;
}

function validateDefinition(identity: string, value: JsonValue | undefined): asserts value is ReferenceDefinition {
  const label = `Field ${identity}`;

  if (!isObject(value)) throw invalid(`${label} must be an object`);
  onlyKeys(value, ["id", "name", "data_type", "description", "object_schema"], label);

  if (!isString(value.name) || !value.name.trim()) throw invalid(`${label} needs a name`);

  if (!isString(value.data_type) || !DATA_TYPES.includes(value.data_type))
    throw invalid(`${label} has an unsupported data type`);

  if (!optionalString(value.id) || !optionalString(value.description))
    throw invalid(`${label} id and description must be strings`);

  if (fieldIdentity({ name: value.name, data_type: value.data_type }) !== identity)
    throw invalid(`${label} does not match its name and data type`);

  if (value.object_schema === undefined) return;
  const schema = value.object_schema;

  if (value.data_type !== "array<object>" || !isObject(schema))
    throw invalid(`${label} may only describe a table schema for a table field`);
  onlyKeys(schema, ["mode", "columns"], `${label} table schema`);

  if (
    schema.mode !== "table" ||
    !isJsonArray(schema.columns) ||
    schema.columns.length < 1 ||
    schema.columns.length > MAX_TABLE_COLUMNS
  ) {
    throw invalid(`${label} tables need 1 to ${MAX_TABLE_COLUMNS} columns`);
  }

  const keys = new Set<string>();

  for (const column of schema.columns) {
    if (!isObject(column)) throw invalid(`${label} has an invalid column`);
    onlyKeys(column, ["key", "heading", "data_type", "description"], `${label} column`);

    if (
      !isString(column.key) ||
      !column.key ||
      keys.has(column.key) ||
      !isString(column.heading) ||
      !isExpectedScalarType(column.data_type) ||
      !optionalString(column.description)
    ) {
      throw invalid(`${label} columns need unique keys, headings and scalar data types`);
    }

    keys.add(column.key);
  }
}

function validateAnswer(identity: string, definition: ReferenceDefinition, value: JsonValue | undefined): void {
  const label = `Expected answer ${identity}`;

  if (!isObject(value)) throw invalid(`${label} must be an object`);
  onlyKeys(value, ["verified", "absent", "exact", "value", "rows", "cellStates"], label);

  if (!isBoolean(value.verified) || !optionalBoolean(value.absent) || !optionalBoolean(value.exact)) {
    throw invalid(`${label} verified, absent and exact must be booleans`);
  }

  // The browser keeps an unchosen `{ mode: "", key: "" }` draft; a verified table needs a real choice.
  const rows = value.rows;

  if (
    rows !== undefined &&
    rows !== null &&
    (!isObject(rows) ||
      !isString(rows.mode) ||
      !optionalString(rows.key) ||
      Object.keys(rows).some((key) => key !== "mode" && key !== "key"))
  ) {
    throw invalid(`${label} has an invalid row-matching choice`);
  }

  const columns = definition.data_type === "array<object>" ? (definition.object_schema?.columns ?? []) : [];

  if (value.cellStates !== undefined) {
    const states = value.cellStates;

    if (
      !columns.length ||
      !isJsonArray(value.value) ||
      !isJsonArray(states) ||
      states.length !== value.value.length ||
      states.some(
        (record) =>
          !isObject(record) ||
          Object.entries(record).some(
            ([key, state]) =>
              !columns.some((column) => column.key === key) || (state !== "absent" && state !== "ignored"),
          ),
      )
    ) {
      throw invalid(`${label} has invalid table cell statuses`);
    }
  }

  // Unverified answers are drafts: kept as entered, never scored and never promoted.
  if (!value.verified || value.absent) return;
  // SAFETY: The checks above validate every optional flag, row choice, and cell-state entry; draft answer values intentionally remain JSON.
  const answer = value as ExpectedAnswer;

  if (isExpectedScalarType(definition.data_type)) {
    if (!scalarValue(answer.value, definition.data_type, answer.exact).valid)
      throw invalid(`${label} is not a valid ${definition.data_type} value`);

    return;
  }

  if (!columns.length) throw invalid(`${label} cannot be verified: this field is not automatically scored`);

  if (
    !isJsonArray(answer.value) ||
    answer.value.some(
      (row, index) =>
        !isObject(row) ||
        columns.some(
          (column) =>
            !answer.cellStates?.[index]?.[column.key] && !scalarValue(row[column.key], column.data_type).valid,
        ),
    )
  ) {
    throw invalid(`${label} must be the complete table with valid values for every declared column`);
  }

  if (!answer.rows || !["position", "key"].includes(answer.rows.mode))
    throw invalid(`${label} needs a row-matching choice before it can be verified`);

  if (answer.rows.mode === "key") {
    const key = answer.rows.key;
    const column = columns.find((candidate) => candidate.key === key);

    if (!column) throw invalid(`${label} must identify rows with one of its columns`);

    if (answer.cellStates?.some((states) => states[column.key]))
      throw invalid(`${label} row identifiers must have an expected value`);

    const keys = answer.value.map((row) => {
      if (!isObject(row)) throw invalid(`${label} must contain table row objects`);
      const parsed = scalarValue(row[column.key], column.data_type);

      return parsed.valid ? parsed.value : null;
    });

    if (new Set(keys).size !== keys.length) throw invalid(`${label} row identifiers must be unique`);
  }
}

/** Field progress shown in library listings, without any values. */
export function referenceFields(set: ExpectedAnswerSet): ReferenceFieldSummary[] {
  return Object.entries(set.definitions).map(([identity, definition]) => ({
    identity,
    name: definition.name,
    data_type: definition.data_type,
    verified: set.references[identity]?.verified === true,
  }));
}
