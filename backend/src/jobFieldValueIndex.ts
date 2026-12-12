import type { PostgresDatabase } from "./postgresConnection";

import { dayMonthYearToIso, normalizeSearchText, searchValueType, type SearchCatalogTemplate, type SearchValueState } from "../../shared/documentSearch";

type IndexedFieldValue = {
  value_state: SearchValueState;
  text_value: string | null;
  text_norm: string | null;
  num_value: number | null;
  date_value: string | null;
  bool_value: number | null;
};

const NO_VALUE = { text_value: null, text_norm: null, num_value: null, date_value: null, bool_value: null };

/**
 * Maps a stored result to its indexed state and typed column. Returns null for types that are not
 * indexed. A value that can't be read as its type is `invalid`, never a zero, false or empty value.
 */
export function indexedFieldValue(
  dataType: string,
  status: string,
  normalizedValue: string | null,
): IndexedFieldValue | null {
  const type = searchValueType(dataType);

  if (!type) return null;

  if (status === "invalid_type" || status === "error") return { value_state: "invalid", ...NO_VALUE };

  if (status !== "ok" || normalizedValue === null) return { value_state: "missing", ...NO_VALUE };

  if (!normalizedValue.trim()) return { value_state: "empty", ...NO_VALUE };

  const invalid: IndexedFieldValue = { value_state: "invalid", ...NO_VALUE };

  if (type === "text") {
    return { ...NO_VALUE, value_state: "value", text_value: normalizedValue, text_norm: normalizeSearchText(normalizedValue) };
  }

  if (type === "number") {
    const number = Number(normalizedValue);

    return Number.isFinite(number) ? { ...NO_VALUE, value_state: "value", num_value: number } : invalid;
  }

  if (type === "date") {
    const iso = dayMonthYearToIso(normalizedValue);

    return iso ? { ...NO_VALUE, value_state: "value", date_value: iso } : invalid;
  }

  if (normalizedValue === "true" || normalizedValue === "false")
    return { ...NO_VALUE, value_state: "value", bool_value: normalizedValue === "true" ? 1 : 0 };

  return invalid;
}

type StoredResultRow = {
  job_id: string;
  template_id: string;
  template_version: number;
  field_id: string;
  field_name: string;
  data_type: string;
  status: string;
  normalized_value: string | null;
};

/** Rebuild the typed values in the transaction that completes the job. */
export async function replacePostgresJobFieldValues(db: PostgresDatabase, jobId: string) {
  await db.run("DELETE FROM job_field_values WHERE job_id = $1", jobId);

  const results = await db.all<StoredResultRow>(
    `SELECT r.job_id, j.template_id, j.template_version, r.field_id, f.name AS field_name, f.data_type, r.status, r.normalized_value
     FROM job_results r
     JOIN jobs j ON (j.workspace_id, j.id) = (r.workspace_id, r.job_id)
     JOIN template_fields f
       ON (f.workspace_id, f.template_id, f.version, f.field_id) = (j.workspace_id, j.template_id, j.template_version, r.field_id)
     WHERE r.job_id = $1 AND j.status = 'completed'`,
    jobId,
  );

  // The indexed columns already carry the value; sending the stored result too adds another full copy.
  const rows = results.flatMap(({ normalized_value: value, ...row }) => {
    const indexed = indexedFieldValue(row.data_type, row.status, value);

    return indexed ? [{ ...row, ...indexed }] : [];
  });

  if (!rows.length) return;
  await db.run(
    `INSERT INTO job_field_values (
       job_id, template_id, template_version, field_id, field_name, data_type, value_state,
       text_value, text_norm, num_value, date_value, bool_value
     )
     SELECT job_id, template_id, template_version, field_id, field_name, data_type, value_state,
       text_value, text_norm, num_value, date_value, bool_value
     FROM jsonb_to_recordset($1::jsonb) AS values_by_field(
       job_id text, template_id text, template_version integer, field_id text, field_name text, data_type text,
       value_state text, text_value text, text_norm text, num_value double precision, date_value text, bool_value integer
     )`,
    JSON.stringify(rows),
  );
}

const KNOWN_VALUES_PER_FIELD = 20;

const KNOWN_VALUE_CHARACTERS = 60;

const KNOWN_VALUES_TOTAL = 1_500;

/**
 * Bound both the number of completed jobs inspected and the number of short text values counted.
 * Workspaces with few recent short answers may contribute fewer values than the sample limit.
 */
const KNOWN_VALUE_SAMPLE = 25_000;

type SearchFieldRow = {
  template_id: string;
  name: string;
  current_version: number;
  field_id: string | null;
  field_name: string | null;
  data_type: string | null;
};

/** Active Templates with their current-version fields, without known values. */
function searchFieldsFromRows(rows: SearchFieldRow[]) {
  const templates = new Map<string, SearchCatalogTemplate>();

  for (const row of rows) {
    let template = templates.get(row.template_id);

    if (!template) {
      template = { id: row.template_id, name: row.name, current_version: row.current_version, fields: [] };
      templates.set(row.template_id, template);
    }

    if (row.field_id === null || row.field_name === null || row.data_type === null) continue;
    template.fields.push({
      field_id: row.field_id,
      name: row.field_name,
      data_type: row.data_type,
      type: searchValueType(row.data_type),
    });
  }

  return [...templates.values()];
}

/** Up to 20 frequent values per field, most frequent first, from one grouped read. */
type KnownValueRow = { template_id: string; field_id: string; value: string };

function knownValuesFromRows(rows: KnownValueRow[]) {
  const values = new Map<string, string[]>();

  for (const row of rows) {
    const key = `${row.template_id}\u0000${row.field_id}`;
    const list = values.get(key) ?? [];

    list.push(row.value);
    values.set(key, list);
  }

  return values;
}

/** Active Templates with their current-version fields and frequent short text values. */
function assembleSearchCatalog(templates: SearchCatalogTemplate[], known: Map<string, string[]>, models: string[]) {
  let remaining = KNOWN_VALUES_TOTAL;

  for (const template of templates) {
    for (const field of template.fields) {
      if (field.type !== "text" || field.data_type !== "string") continue;
      const values = (known.get(`${template.id}\u0000${field.field_id}`) ?? []).slice(0, remaining);

      remaining -= values.length;
      field.known_values = values;
    }
  }

  return { templates, models };
}

export async function readPostgresSearchFields(db: PostgresDatabase) {
  const rows = await db.all<SearchFieldRow>(
    `SELECT t.id AS template_id, t.name, t.current_version, f.field_id, f.name AS field_name, f.data_type
     FROM templates t LEFT JOIN template_fields f ON (f.workspace_id, f.template_id, f.version) = (t.workspace_id, t.id, t.current_version)
     WHERE t.status = 'active' AND t.deleted_at IS NULL ORDER BY t.created_at DESC, t.id, f.position`,
  );

  return searchFieldsFromRows(rows);
}

export async function readPostgresSearchCatalog(db: PostgresDatabase) {
  const templates = await readPostgresSearchFields(db);

  const rows = await db.all<KnownValueRow>(
    `WITH recent_jobs AS (
       SELECT workspace_id, id, completed_at FROM jobs WHERE status = 'completed'
       ORDER BY completed_at DESC NULLS LAST, id DESC LIMIT ${KNOWN_VALUE_SAMPLE}
     ), recent AS (
       SELECT v.template_id, v.field_id, v.text_norm, v.text_value FROM recent_jobs j
       CROSS JOIN LATERAL (
         SELECT template_id, field_id, text_norm, text_value FROM job_field_values
         WHERE (workspace_id, job_id) = (j.workspace_id, j.id)
           AND data_type = 'string' AND value_state = 'value' AND length(text_value) <= ${KNOWN_VALUE_CHARACTERS}
         ORDER BY field_id LIMIT ${KNOWN_VALUE_SAMPLE}
       ) v
       ORDER BY j.completed_at DESC NULLS LAST, j.id DESC, v.field_id LIMIT ${KNOWN_VALUE_SAMPLE}
     ), counted AS (
       SELECT template_id, field_id, MIN(text_value COLLATE "C") AS value, COUNT(*) AS uses
       FROM recent GROUP BY template_id, field_id, text_norm
     ), ranked AS (
       SELECT template_id, field_id, value,
         ROW_NUMBER() OVER (PARTITION BY template_id, field_id ORDER BY uses DESC, value) AS position
       FROM counted
     )
     SELECT template_id, field_id, value FROM ranked
     WHERE position <= ${KNOWN_VALUES_PER_FIELD} ORDER BY template_id, field_id, position`,
  );

  const models = await db.all<{ model_name: string }>(
    `SELECT model_name FROM jobs WHERE model_name IS NOT NULL AND trim(model_name) <> ''
     GROUP BY model_name ORDER BY MAX(created_at) DESC, lower(model_name COLLATE "C")`,
  );

  return assembleSearchCatalog(templates, knownValuesFromRows(rows), models.map((row) => row.model_name));
}
