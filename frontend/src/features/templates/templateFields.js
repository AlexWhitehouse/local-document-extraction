import { isString } from "../../../../shared/json.ts";
import { diagnoseTemplateDraft } from "../../../../shared/templateDiagnostics.ts";
import {
  OBJECT_GUIDANCE_END,
  OBJECT_GUIDANCE_START,
  OBJECT_SCHEMA_END,
  OBJECT_SCHEMA_START,
  readObjectSchemaBlock,
  stripObjectMarkers,
} from "../../../../shared/templateMarkers.ts";
import { normalizeTemplateTags } from "../../../../shared/templateTags.ts";
import {
  MAX_TEMPLATE_OBJECT_COLUMNS,
  isTableType,
  isTemplateColumnDataType,
  isTemplateDataType,
  normalizeTemplateName,
  templateIdentity,
} from "../../../../shared/templateVocabulary.ts";

const DATA_TYPE_LABELS = {
  string: "Text",
  number: "Number",
  boolean: "Yes / No",
  date: "Date",
  object: "Group of fields",
  array: "List",
  "array<object>": "Table",
};

export function getDataTypeLabel(dataType) {
  return DATA_TYPE_LABELS[dataType] ?? dataType;
}

export const EMPTY_OBJECT_COLUMN = {
  key: "",
  heading: "",
  data_type: "string",
  description: "",
};

export const EMPTY_FIELD = {
  id: "",
  name: "",
  description: "",
  data_type: "string",
};

// Runs after diagnoseTemplateDraft accepted the draft, so names, types, duplicates and the table limit
// are already valid. A table field without a usable column schema still fails here.
function normalizeFields(fields, options = {}) {
  return fields.map((field, index) => {
    const name = normalizeTemplateName(field.name);
    const dataType = normalizeDataType(field.data_type);
    const { baseDescription, objectSchema: descriptionObjectSchema } = extractObjectMetadata(field.description);

    const objectColumns = isObjectLikeType(dataType)
      ? validateObjectColumns(normalizeObjectSchema(field.object_schema || descriptionObjectSchema).columns, index)
      : null;

    const normalizedField = {
      name,
      description: objectColumns ? appendObjectMetadata(baseDescription, objectColumns, dataType) : baseDescription,
      data_type: dataType,
    };

    if (options.includeFieldIds) {
      normalizedField.id = templateIdentity(name);
    }

    if (options.includeObjectSchema && objectColumns) {
      normalizedField.object_schema = {
        mode: "table",
        columns: objectColumns.map(({ heading, data_type, description }) => ({
          heading,
          data_type,
          description,
        })),
      };
    }

    return normalizedField;
  });
}

export function isObjectLikeType(dataType) {
  return isTableType(normalizeDataType(dataType));
}

export function normalizeDataType(value) {
  const raw = String(value || "").trim();

  if (!raw) {
    return "";
  }

  if (/^array\s*<\s*object\s*>$/i.test(raw)) {
    return "array<object>";
  }

  const lowered = raw.toLowerCase();

  if (isTemplateDataType(lowered)) {
    return lowered;
  }

  return raw;
}

export function sanitizeFieldName(value) {
  return String(value || "").replace(/[^a-zA-Z0-9 ]+/g, "");
}

function normalizeObjectSchema(schema) {
  const rawColumns = Array.isArray(schema?.columns) ? schema.columns : [];

  const columns = rawColumns.map((column) => ({
    heading: sanitizeFieldName(String(column?.heading || "")).replace(/\s+/g, " "),
    key: templateIdentity(String(column?.heading || "")),
    data_type: isTemplateColumnDataType(String(column?.data_type || "")) ? String(column.data_type) : "string",
    description: String(column?.description || ""),
  }));

  return {
    mode: "table",
    columns,
  };
}

function validateObjectColumns(columns, fieldIndex) {
  if (columns.length === 0) {
    throw new Error(`Field ${fieldIndex + 1}: object fields require at least one table column`);
  }

  if (columns.length > MAX_TEMPLATE_OBJECT_COLUMNS) {
    throw new Error(
      `Field ${fieldIndex + 1}: object fields may contain at most ${MAX_TEMPLATE_OBJECT_COLUMNS} table columns`,
    );
  }

  const keys = new Set();

  return columns.map((column, columnIndex) => {
    const heading = String(column.heading || "").trim();
    const key = templateIdentity(heading);
    const description = String(column.description || "").trim();
    const dataType = String(column.data_type || "").trim();

    if (!heading) {
      throw new Error(`Field ${fieldIndex + 1}, column ${columnIndex + 1}: heading is required`);
    }

    if (!key) {
      throw new Error(`Field ${fieldIndex + 1}, column ${columnIndex + 1}: heading must include letters or numbers`);
    }

    if (!isTemplateColumnDataType(dataType)) {
      throw new Error(`Field ${fieldIndex + 1}, column ${columnIndex + 1}: unsupported column type`);
    }

    if (keys.has(key)) {
      throw new Error(`Field ${fieldIndex + 1}: duplicate object column heading "${heading}"`);
    }

    keys.add(key);

    return {
      key,
      heading,
      data_type: dataType,
      description,
    };
  });
}

function appendObjectMetadata(baseDescription, columns, dataType) {
  const schema = {
    mode: "table",
    data_type: dataType,
    columns,
  };

  const compactColumns = columns.map((column) => ({
    key: column.key,
    heading: column.heading,
    type: column.data_type,
  }));

  const guidance = [
    "Return this field in table form with `columns` and `rows`.",
    "Use `columns` as the heading list in order.",
    "Use `rows` as objects that include every column key.",
    "If a row value is missing, set the value to null.",
    "Preserve row order from the source document.",
    `Expected columns: ${JSON.stringify(compactColumns)}`,
  ].join(" ");

  return [
    baseDescription,
    "",
    OBJECT_GUIDANCE_START,
    guidance,
    OBJECT_GUIDANCE_END,
    "",
    OBJECT_SCHEMA_START,
    JSON.stringify(schema),
    OBJECT_SCHEMA_END,
  ].join("\n");
}

function extractObjectMetadata(description) {
  const raw = String(description || "");

  const schemaJson = readObjectSchemaBlock(raw);
  let objectSchema = null;

  if (schemaJson) {
    try {
      objectSchema = normalizeObjectSchema(JSON.parse(schemaJson));
    } catch {
      // A malformed embedded schema reads as no schema.
    }
  }

  return { baseDescription: stripObjectMarkers(raw), objectSchema };
}

export function hydrateFieldFromTemplate(field) {
  const { baseDescription, objectSchema } = extractObjectMetadata(field.description);

  const sanitizedName = normalizeTemplateName(String(field.name || ""));
  const normalizedDataType = normalizeDataType(field.data_type);

  const hydrated = {
    ...field,
    id: templateIdentity(sanitizedName),
    name: sanitizedName,
    description: baseDescription,
    data_type: normalizedDataType || "string",
  };

  if (objectSchema) hydrated.object_schema = objectSchema;

  return hydrated;
}

export function validateTemplateJsonPayload(input, options = {}) {
  const diagnostics = diagnoseTemplateDraft(input);

  if (diagnostics.length) {
    throw Object.assign(new Error(diagnostics[0].title), { diagnostics });
  }

  return {
    name: input.name.trim(),
    description: input.description === null ? null : String(input.description || "").trim(),
    tags: normalizeTemplateTags(input.tags === undefined ? [] : input.tags),
    fields: normalizeFields(input.fields, options),
  };
}

export function serializeTemplatePayload(payload) {
  return JSON.stringify(validateTemplateJsonPayload(payload));
}

// Names the line of a JSON syntax error when the engine reports one. Engines word
// positions differently, so a message without a line or position gets the generic copy.
export function describeJsonSyntaxError(error, text) {
  const message = isString(error?.message) ? error.message : "";
  const line = /\bline (\d+)/i.exec(message)?.[1];
  const position = /\bposition (\d+)/i.exec(message)?.[1];

  const lineNumber =
    Number(line) || (position === undefined ? 0 : String(text).slice(0, Number(position)).split("\n").length);

  return lineNumber ? `This isn't valid JSON (line ${lineNumber}).` : "This isn't valid JSON.";
}
