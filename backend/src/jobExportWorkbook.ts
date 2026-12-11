import { parseJson, isString, isNumber, isBoolean } from "../../shared/json";
import { readObjectSchemaBlock } from "../../shared/templateMarkers";
import { isTemplateDataType, type TemplateDataType } from "../../shared/templateVocabulary";
import ExcelJS from "exceljs";

import { exportFilename } from "./jobExportFormats";
import type { FieldDefinition } from "./lib/types";
import type {
  LocalWorkspaceExtractionJobExport as StoredExtractionJobExport,
  LocalWorkspaceExtractionResult as StoredExtractionResult,
} from "./localWorkspaceProductStore";

/** Spreadsheet exports also tolerate malformed in-memory values without losing other results. */
export type WorkbookValue = string | number | boolean | bigint | null | undefined | WorkbookValue[] | WorkbookObject;

type WorkbookObject = { [key: string]: WorkbookValue };

type LocalWorkspaceExtractionResult = Omit<StoredExtractionResult, "answer"> & { answer: WorkbookValue };

export type WorkbookJob = Omit<StoredExtractionJobExport, "results"> & { results: LocalWorkspaceExtractionResult[] };

type LocalWorkspaceExtractionJobExport = WorkbookJob;

function isWorkbookObject(value: WorkbookValue): value is WorkbookObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isWorkbookArray(value: WorkbookValue): value is WorkbookValue[] {
  return Array.isArray(value);
}

function isBigInt(value: WorkbookValue): value is bigint {
  return typeof value === "bigint";
}

const EXCEL_MAX_SHEET_NAME_LENGTH = 31;

const TABLE_DATA_TYPE = "array<object>";

const HEADER_SEPARATOR = " — ";

const EXCEL_MAX_CELL_TEXT_LENGTH = 32_767;

const TRUNCATED_CELL_SUFFIX = "… [truncated]";

type ExportField = FieldDefinition & { position: number };

type ExportColumn = {
  key: string;
  fieldId?: string;
  heading: string;
  dataType?: TemplateDataType;
  path?: string[];
  statusTarget?: boolean;
};

type TemplateGroup = {
  templateId: string;
  templateName: string;
  templateVersion: number;
  fields: ExportField[];
  jobs: LocalWorkspaceExtractionJobExport[];
};

type CompletedFieldResult = {
  job: LocalWorkspaceExtractionJobExport;
  result: LocalWorkspaceExtractionResult;
};

type TableAnswer = {
  columns: ExportColumn[];
  rows: WorkbookObject[];
};

export type JobExportWorkbook = {
  bytes: Uint8Array<ArrayBuffer>;
  filename: string;
};

export async function buildJobExportWorkbook({
  generatedAt = new Date(),
  jobs,
  workspaceName,
}: {
  generatedAt?: Date;
  jobs: LocalWorkspaceExtractionJobExport[];
  workspaceName: string;
}): Promise<JobExportWorkbook> {
  if (!jobs.length) {
    throw new Error("At least one exportable job is required");
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Document Extraction Studio";
  workbook.created = generatedAt;
  workbook.modified = generatedAt;

  const groups = groupJobsByTemplateVersion(jobs);
  const usedSheetNames = new Set<string>();

  for (const group of groups) {
    const hasSeveralVersions = groups.some(
      (other) => other.templateId === group.templateId && other.templateVersion !== group.templateVersion,
    );

    const versionSuffix = hasSeveralVersions ? ` v${group.templateVersion}` : "";
    const groupLabel = `${group.templateName}${versionSuffix}`;
    addHeaderWorksheet({
      group,
      sheetName: uniqueSheetName(`${groupLabel}${HEADER_SEPARATOR}Headers`, usedSheetNames),
      workbook,
    });

    for (const field of group.fields) {
      if (field.data_type !== TABLE_DATA_TYPE) continue;
      const results = completedFieldResults(group.jobs, field.id);

      if (!results.length) continue;
      addTableWorksheet({
        field,
        results,
        sheetName: uniqueSheetName(`${groupLabel}${HEADER_SEPARATOR}${field.name}`, usedSheetNames),
        workbook,
      });
    }
  }

  const buffer = await workbook.xlsx.writeBuffer();

  return {
    bytes: new Uint8Array(buffer),
    filename: exportFilename(workspaceName, generatedAt),
  };
}

function groupJobsByTemplateVersion(jobs: LocalWorkspaceExtractionJobExport[]): TemplateGroup[] {
  const groups = new Map<string, TemplateGroup>();

  for (const job of jobs) {
    const key = `${job.template_id}::${job.template_version}`;
    const existing = groups.get(key);

    if (existing) {
      existing.jobs.push(job);
      continue;
    }

    groups.set(key, {
      templateId: job.template_id,
      templateName: job.template_name || job.template_id,
      templateVersion: job.template_version,
      fields: [...job.fields].sort((left, right) => left.position - right.position),
      jobs: [job],
    });
  }

  for (const group of groups.values()) {
    group.jobs.sort(
      (left, right) => right.created_at.localeCompare(left.created_at) || right.job_id.localeCompare(left.job_id),
    );
  }

  return [...groups.values()].sort((left, right) => {
    const nameOrder = left.templateName.localeCompare(right.templateName, undefined, {
      sensitivity: "base",
    });

    return nameOrder || left.templateVersion - right.templateVersion || left.templateId.localeCompare(right.templateId);
  });
}

function addHeaderWorksheet({
  group,
  sheetName,
  workbook,
}: {
  group: TemplateGroup;
  sheetName: string;
  workbook: ExcelJS.Workbook;
}): void {
  const worksheet = workbook.addWorksheet(sheetName, {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  const extractionColumns = collectHeaderExtractionColumns(group);

  const columns: ExportColumn[] = [
    { key: "meta:job-id", heading: "Job ID" },
    { key: "meta:source-filename", heading: "Source Filename" },
    { key: "meta:source-page-count", heading: "Source Page Count", dataType: "number" },
    { key: "meta:job-status", heading: "Job Status" },
    { key: "meta:template-name", heading: "Template Name" },
    { key: "meta:template-id", heading: "Template ID" },
    { key: "meta:template-version", heading: "Template Version", dataType: "number" },
    { key: "meta:model-name", heading: "Model Name" },
    { key: "meta:created-at", heading: "Created At", dataType: "date" },
    { key: "meta:completed-at", heading: "Completed At", dataType: "date" },
    { key: "meta:error-code", heading: "Error Code" },
    { key: "meta:error-message", heading: "Error Message" },
    ...extractionColumns,
  ];

  setWorksheetColumns(worksheet, columns);

  for (const job of group.jobs) {
    const row: WorkbookObject = {};
    Object.assign(row, {
      "meta:job-id": job.job_id,
      "meta:source-filename": job.source_name,
      "meta:source-page-count": job.source_file_page_count,
      "meta:job-status": job.status,
      "meta:template-name": group.templateName,
      "meta:template-id": group.templateId,
      "meta:template-version": group.templateVersion,
      "meta:model-name": job.model_name,
      "meta:created-at": job.created_at,
      "meta:completed-at": job.completed_at,
      "meta:error-code": job.error_code,
      "meta:error-message": job.error_message,
    });

    const results = new Map(job.results.map((result) => [result.field_id, result]));

    for (const column of extractionColumns) {
      row[column.key] = headerCellValue(results.get(column.fieldId!), column);
    }

    worksheet.addRow(row);
  }

  finishWorksheet(worksheet);
}

function collectHeaderExtractionColumns(group: TemplateGroup): ExportColumn[] {
  const columns: ExportColumn[] = [];

  for (const field of group.fields) {
    if (field.data_type === TABLE_DATA_TYPE) {
      continue;
    }

    if (field.data_type !== "object") {
      columns.push({
        key: `field:${field.id}`,
        fieldId: field.id,
        heading: field.name,
        dataType: field.data_type,
        statusTarget: true,
      });
      continue;
    }

    const firstObjectColumnIndex = columns.length;

    const resultValues = group.jobs.flatMap((job) => {
      const answer = job.results.find((result) => result.field_id === field.id)?.answer;

      return answer !== null && answer !== undefined ? [answer] : [];
    });

    const discoveredPaths = new Map<string, { path: string[]; headingPath?: string[]; dataType?: TemplateDataType }>();

    const expectedColumns = readObjectSchemaColumns(field.description);

    for (const expected of expectedColumns) {
      const path = expected.path || [expected.key];
      discoveredPaths.set(pathKey(path), {
        path,
        headingPath: [expected.heading],
        dataType: expected.dataType,
      });
    }

    let needsParentColumn = resultValues.length === 0;

    for (const value of resultValues) {
      if (!isWorkbookObject(value) || Object.keys(value).length === 0) {
        needsParentColumn = true;
        continue;
      }

      for (const discovered of discoverObjectPaths(value)) {
        const key = pathKey(discovered.path);

        if (!discoveredPaths.has(key)) {
          discoveredPaths.set(key, discovered);
        }
      }
    }

    if (needsParentColumn || discoveredPaths.size === 0) {
      columns.push({
        key: `field:${field.id}:object`,
        fieldId: field.id,
        heading: field.name,
        dataType: "object",
        path: [],
      });
    }

    for (const discovered of [...discoveredPaths.values()].sort((left, right) => comparePaths(left.path, right.path))) {
      columns.push({
        key: `field:${field.id}:${pathKey(discovered.path)}`,
        fieldId: field.id,
        heading: [field.name, ...(discovered.headingPath || discovered.path.map(readableObjectKey))].join(
          HEADER_SEPARATOR,
        ),
        dataType: discovered.dataType,
        path: discovered.path,
      });
    }

    if (columns[firstObjectColumnIndex]) {
      columns[firstObjectColumnIndex].statusTarget = true;
    }
  }

  return columns;
}

function headerCellValue(result: LocalWorkspaceExtractionResult | undefined, column: ExportColumn): WorkbookValue {
  if (!result) {
    return null;
  }

  if (result.answer === null || result.answer === undefined) {
    return column.statusTarget ? statusSentinel(result.status) : null;
  }

  if (!column.path) {
    return cellValue(result.answer, column.dataType);
  }

  const value = readPath(result.answer, column.path);

  // Discovery gives every member of a non-empty object its own column. Any other value, including an invalid
  // scalar or array where an object was expected, stays visible in the column for its own path.
  if (isWorkbookObject(value) && Object.keys(value).length > 0) {
    return null;
  }

  return cellValue(value, column.dataType);
}

function addTableWorksheet({
  field,
  results,
  sheetName,
  workbook,
}: {
  field: ExportField;
  results: CompletedFieldResult[];
  sheetName: string;
  workbook: ExcelJS.Workbook;
}): void {
  const worksheet = workbook.addWorksheet(sheetName, {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  const tableColumns = collectTableColumns(results, field);

  const columns: ExportColumn[] = [
    { key: "meta:job-id", heading: "Job ID" },
    { key: "meta:source-filename", heading: "Source Filename" },
    { key: "meta:row-number", heading: "Row Number", dataType: "number" },
    { key: "meta:table-status", heading: "Table Status" },
    ...tableColumns,
  ];

  setWorksheetColumns(worksheet, columns);

  for (const { job, result } of results) {
    const table = readTableAnswer(result.answer);

    if (table.rows.length === 0) {
      worksheet.addRow({
        "meta:job-id": job.job_id,
        "meta:source-filename": job.source_name,
        "meta:row-number": null,
        "meta:table-status": statusSentinel(result.status),
      });
      continue;
    }

    table.rows.forEach((sourceRow, index) => {
      const row: WorkbookObject = {};
      Object.assign(row, {
        "meta:job-id": job.job_id,
        "meta:source-filename": job.source_name,
        "meta:row-number": index + 1,
        "meta:table-status": null,
      });

      for (const column of tableColumns) {
        const sourceKey = column.path?.[0] || "";
        row[column.key] = cellValue(ownValue(sourceRow, sourceKey), column.dataType);
      }

      worksheet.addRow(row);
    });
  }

  finishWorksheet(worksheet);
}

function completedFieldResults(jobs: LocalWorkspaceExtractionJobExport[], fieldId: string): CompletedFieldResult[] {
  return jobs.flatMap((job) => {
    const result =
      job.status === "completed" ? job.results.find((candidate) => candidate.field_id === fieldId) : undefined;

    return result ? [{ job, result }] : [];
  });
}

function collectTableColumns(results: CompletedFieldResult[], field: ExportField): ExportColumn[] {
  const columns = new Map<string, ExportColumn>();

  for (const expected of readObjectSchemaColumns(field.description)) {
    columns.set(expected.key, {
      ...expected,
      key: `table:${field.id}:${expected.key}`,
      path: [expected.key],
    });
  }

  const extras = new Set<string>();

  for (const { result } of results) {
    const table = readTableAnswer(result.answer);

    for (const answerColumn of table.columns) {
      const sourceKey = answerColumn.path?.[0] || answerColumn.key;

      if (!columns.has(sourceKey)) {
        columns.set(sourceKey, {
          ...answerColumn,
          key: `table:${field.id}:${sourceKey}`,
          path: [sourceKey],
        });
      }
    }

    for (const row of table.rows) {
      for (const sourceKey of Object.keys(row)) {
        if (!columns.has(sourceKey)) {
          extras.add(sourceKey);
        }
      }
    }
  }

  for (const sourceKey of [...extras].sort((left, right) => left.localeCompare(right))) {
    columns.set(sourceKey, {
      key: `table:${field.id}:${sourceKey}`,
      heading: sourceKey,
      path: [sourceKey],
    });
  }

  return [...columns.values()];
}

function readTableAnswer(answer: WorkbookValue): TableAnswer {
  if (isWorkbookArray(answer)) {
    return {
      columns: [],
      rows: answer.filter(isWorkbookObject),
    };
  }

  if (!isWorkbookObject(answer)) {
    return { columns: [], rows: [] };
  }

  const rows = isWorkbookArray(answer.rows) ? answer.rows.filter(isWorkbookObject) : [];
  const rawColumns = isWorkbookArray(answer.columns) ? answer.columns : [];

  const columns = rawColumns.flatMap((rawColumn, index): ExportColumn[] => {
    if (isString(rawColumn) && rawColumn.trim()) {
      return [
        {
          key: rawColumn,
          heading: rawColumn,
          path: [rawColumn],
        },
      ];
    }

    return schemaColumn(rawColumn, index);
  });

  return { columns, rows };
}

function readObjectSchemaColumns(description: string): ExportColumn[] {
  const rawJson = readObjectSchemaBlock(description);

  if (rawJson === undefined) return [];

  try {
    const schema = parseJson(rawJson);

    if (!isWorkbookObject(schema) || !isWorkbookArray(schema.columns)) {
      return [];
    }

    return schema.columns.flatMap((value) => schemaColumn(value));
  } catch {
    return [];
  }
}

function schemaColumn(value: WorkbookValue, fallbackKey: string | number = ""): ExportColumn[] {
  if (!isWorkbookObject(value)) return [];
  const key = String(value.key || fallbackKey).trim();

  if (!key) return [];

  return [
    {
      key,
      heading: String(value.heading || key),
      dataType: readDataType(value.data_type || value.type),
      path: [key],
    },
  ];
}

function discoverObjectPaths(
  value: WorkbookObject,
  parent: string[] = [],
): Array<{ path: string[]; dataType?: TemplateDataType }> {
  const paths: Array<{ path: string[]; dataType?: TemplateDataType }> = [];

  for (const key of Object.keys(value).sort((left, right) => left.localeCompare(right))) {
    const child = value[key];
    const path = [...parent, key];

    if (isWorkbookObject(child) && Object.keys(child).length > 0) {
      paths.push(...discoverObjectPaths(child, path));
    } else {
      paths.push({ path });
    }
  }

  return paths;
}

function readPath(value: WorkbookValue, path: string[]): WorkbookValue {
  let current = value;

  for (const key of path) {
    if (!isWorkbookObject(current)) {
      return null;
    }

    current = ownValue(current, key);
  }

  return current;
}

function cellValue(value: WorkbookValue, dataType?: TemplateDataType): WorkbookValue {
  if (value === null || value === undefined) {
    return null;
  }

  if (Array.isArray(value) || isWorkbookObject(value)) {
    return limitCellText(safeStringify(value));
  }

  if (dataType === "date" && isString(value)) {
    return limitCellText(isoDateText(value));
  }

  if (isNumber(value)) {
    return Number.isFinite(value) ? value : String(value);
  }

  if (isBoolean(value)) {
    return value;
  }

  return limitCellText(String(value));
}

function safeStringify(value: WorkbookValue): string {
  const seen = new WeakSet<object>();

  const serialized = JSON.stringify(value, (_key, nestedValue: WorkbookValue) => {
    if (isBigInt(nestedValue)) return nestedValue.toString();

    if (isWorkbookObject(nestedValue) || isWorkbookArray(nestedValue)) {
      if (seen.has(nestedValue)) {
        return "[Circular]";
      }

      seen.add(nestedValue);
    }

    return nestedValue;
  });

  return serialized ?? String(value);
}

function limitCellText(value: string): string {
  if (value.length <= EXCEL_MAX_CELL_TEXT_LENGTH) {
    return value;
  }

  const maximumPrefixLength = EXCEL_MAX_CELL_TEXT_LENGTH - TRUNCATED_CELL_SUFFIX.length;
  let prefix = value.slice(0, maximumPrefixLength);
  const finalCodeUnit = prefix.charCodeAt(prefix.length - 1);

  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
    prefix = prefix.slice(0, -1);
  }

  return `${prefix}${TRUNCATED_CELL_SUFFIX}`;
}

function isoDateText(value: string): string {
  const raw = value.trim();
  const dayFirst = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);

  if (dayFirst) {
    return `${dayFirst[3]}-${dayFirst[2]}-${dayFirst[1]}`;
  }

  const isoDate = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);

  return isoDate ? `${isoDate[1]}-${isoDate[2]}-${isoDate[3]}` : raw;
}

function statusSentinel(status: string): string {
  const normalized = String(status || "not_found")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");

  return `[${normalized || "not_found"}]`;
}

function setWorksheetColumns(worksheet: ExcelJS.Worksheet, columns: ExportColumn[]): void {
  const headings = distinctHeadings(columns);

  worksheet.columns = columns.map((column, index) => {
    const heading = headings[index] ?? column.heading;

    return {
      header: heading,
      key: column.key,
      width: Math.min(Math.max(heading.length + 2, 12), 42),
    };
  });
}

/** Readable headings can coincide for distinct paths, so shared headings name their source path and then a counter. */
function distinctHeadings(columns: ExportColumn[]): string[] {
  const headingCounts = new Map<string, number>();

  for (const column of columns) {
    const identity = headingIdentity(column.heading);
    headingCounts.set(identity, (headingCounts.get(identity) ?? 0) + 1);
  }

  const used = new Set<string>();

  return columns.map((column) => {
    const shared = (headingCounts.get(headingIdentity(column.heading)) ?? 0) > 1;
    const heading = shared && column.path?.length ? `${column.heading} (${column.path.join(" › ")})` : column.heading;
    let candidate = heading;
    let suffixNumber = 2;

    while (used.has(headingIdentity(candidate))) {
      candidate = `${heading} (${suffixNumber})`;
      suffixNumber += 1;
    }

    used.add(headingIdentity(candidate));

    return candidate;
  });
}

function headingIdentity(heading: string): string {
  return heading.toLocaleLowerCase();
}

function finishWorksheet(worksheet: ExcelJS.Worksheet): void {
  const header = worksheet.getRow(1);
  header.font = { bold: true };
  header.alignment = { vertical: "top", wrapText: true };
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber > 1) {
      row.alignment = { vertical: "top", wrapText: true };
    }
  });

  worksheet.columns.forEach((column) => {
    let width = Number(column.width || 12);
    column.eachCell?.({ includeEmpty: false }, (cell) => {
      const value = cell.value === null || cell.value === undefined ? "" : String(cell.value);
      width = Math.max(width, Math.min(value.length + 2, 42));
    });
    column.width = Math.min(Math.max(width, 12), 42);
  });

  if (worksheet.columnCount > 0) {
    worksheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: Math.max(worksheet.rowCount, 1), column: worksheet.columnCount },
    };
  }
}

function uniqueSheetName(label: string, usedNames: Set<string>): string {
  const cleaned =
    replaceControlCharacters(label)
      .replace(/[\\/*?:[\]]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s']+|[\s']+$/g, "") || "Export";

  let candidate = cleaned.slice(0, EXCEL_MAX_SHEET_NAME_LENGTH).replace(/[\s']+$/g, "") || "Export";
  let suffixNumber = 2;

  while (usedNames.has(candidate.toLocaleLowerCase())) {
    const suffix = ` (${suffixNumber})`;
    candidate = `${cleaned.slice(0, EXCEL_MAX_SHEET_NAME_LENGTH - suffix.length).trim()}${suffix}`;
    suffixNumber += 1;
  }

  usedNames.add(candidate.toLocaleLowerCase());

  return candidate;
}

function replaceControlCharacters(value: string): string {
  return [...value].map((character) => (character.charCodeAt(0) < 32 ? " " : character)).join("");
}

/** Structural identity: `["a.b"]` and `["a", "b"]` are different paths even though both read as "a.b". */
function pathKey(path: string[]): string {
  return JSON.stringify(path);
}

function comparePaths(left: string[], right: string[]): number {
  const sharedLength = Math.min(left.length, right.length);

  for (let index = 0; index < sharedLength; index += 1) {
    const leftSegment = left[index] ?? "";
    const rightSegment = right[index] ?? "";

    const order =
      leftSegment.localeCompare(rightSegment, undefined, { sensitivity: "base" }) || leftSegment.localeCompare(rightSegment);

    if (order) return order;
  }

  return left.length - right.length;
}

/** Answers are plain JSON, so absent keys such as `constructor` must not resolve to prototype members. */
function ownValue(value: WorkbookObject, key: string): WorkbookValue {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function readableObjectKey(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  return words.map((word) => `${word[0]?.toUpperCase() || ""}${word.slice(1)}`).join(" ") || value;
}

function readDataType(value: WorkbookValue): TemplateDataType | undefined {
  const normalized = String(value || "").trim();

  return isTemplateDataType(normalized) ? normalized : undefined;
}
