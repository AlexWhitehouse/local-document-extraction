import { type WorkbookJob, buildJobExportWorkbook } from "./jobExportWorkbook";
import { describe, expect, it } from "bun:test";
import ExcelJS from "exceljs";

describe("job export workbook", () => {
  it("creates typed header and table sheets grouped by template version", async () => {
    const v1Fields = [
      field("invoice_number", "Invoice Number", "string", 0),
      field("invoice_date", "Invoice Date", "date", 1),
      field("amount", "Amount", "number", 2),
      field("approved", "Approved", "boolean", 3),
      field("supplier", "Supplier", "object", 4),
      field("references", "References", "array", 5),
      field(
        "line_items",
        "Line Items",
        "array<object>",
        6,
        tableDescription([
          { key: "description", heading: "Description", data_type: "string" },
          { key: "quantity", heading: "Quantity", data_type: "number" },
        ]),
      ),
    ];

    const v2Fields = [
      field("invoice_number", "Invoice Number", "string", 0),
      field(
        "line_items",
        "Line Items",
        "array<object>",
        1,
        tableDescription([{ key: "description", heading: "Description", data_type: "string" }]),
      ),
    ];

    const jobs: WorkbookJob[] = [
      job({
        fields: v1Fields,
        job_id: "job_completed",
        results: [
          result("invoice_number", "Invoice Number", "string", "ok", "INV-001"),
          result("invoice_date", "Invoice Date", "date", "ok", "16/08/2026"),
          result("amount", "Amount", "number", "ok", 42.5),
          result("approved", "Approved", "boolean", "ok", true),
          result("supplier", "Supplier", "object", "ok", {
            address: { city: "London" },
            name: "Acme Ltd",
            tags: [],
          }),
          result("references", "References", "array", "ok", ["PO-12", "PO-19"]),
          result("line_items", "Line Items", "array<object>", "ok", {
            columns: [
              { key: "description", heading: "Description" },
              { key: "quantity", heading: "Quantity" },
            ],
            rows: [
              { description: "Consulting", quantity: 2 },
              { description: "Support", quantity: 1 },
            ],
          }),
        ],
        source_name: "invoice.pdf",
        template_version: 1,
      }),
      job({
        completed_at: null,
        created_at: "2026-08-15T10:00:00.000Z",
        error_code: "extract_failed",
        error_message: "OCR failed",
        fields: v1Fields,
        job_id: "job_failed",
        results: [],
        source_name: "damaged.pdf",
        status: "failed",
        model_name: "provider/failure-model",
        template_version: 1,
      }),
      job({
        fields: v2Fields,
        job_id: "job_v2",
        results: [
          result("invoice_number", "Invoice Number", "string", "not_found", null),
          result("line_items", "Line Items", "array<object>", "not_found", null),
        ],
        source_name: "new-invoice.pdf",
        template_version: 2,
      }),
    ];

    const generatedAt = new Date("2026-08-16T14:30:00.000Z");

    const exported = await buildJobExportWorkbook({
      generatedAt,
      jobs,
      workspaceName: "Clinical Workspace",
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(exported.bytes).buffer);

    expect(exported.filename).toBe("clinical-workspace-job-export-2026-08-16-1430.xlsx");
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual([
      "Invoice v1 — Headers",
      "Invoice v1 — Line Items",
      "Invoice v2 — Headers",
      "Invoice v2 — Line Items",
    ]);

    const v1Headers = records(workbook.getWorksheet("Invoice v1 — Headers")!);
    expect(v1Headers).toHaveLength(2);
    expect(v1Headers[0]).toMatchObject({
      "Job ID": "job_completed",
      "Source Filename": "invoice.pdf",
      "Source Page Count": 3,
      "Job Status": "completed",
      "Template Name": "Invoice",
      "Template ID": "tpl_invoice",
      "Template Version": 1,
      "Model Name": "provider/extraction-model",
      "Invoice Number": "INV-001",
      "Invoice Date": "2026-08-16",
      Amount: 42.5,
      Approved: true,
      "Supplier — Address — City": "London",
      "Supplier — Name": "Acme Ltd",
      "Supplier — Tags": "[]",
      References: '["PO-12","PO-19"]',
    });
    expect(v1Headers[1]).toMatchObject({
      "Job ID": "job_failed",
      "Job Status": "failed",
      "Error Code": "extract_failed",
      "Error Message": "OCR failed",
      "Model Name": "provider/failure-model",
    });
    expect(v1Headers[1]["Invoice Number"]).toBeNull();

    const v1Table = records(workbook.getWorksheet("Invoice v1 — Line Items")!);
    expect(v1Table).toEqual([
      expect.objectContaining({
        "Job ID": "job_completed",
        "Source Filename": "invoice.pdf",
        "Row Number": 1,
        "Table Status": null,
        Description: "Consulting",
        Quantity: 2,
      }),
      expect.objectContaining({
        "Job ID": "job_completed",
        "Row Number": 2,
        Description: "Support",
        Quantity: 1,
      }),
    ]);

    const v2Headers = records(workbook.getWorksheet("Invoice v2 — Headers")!);
    expect(v2Headers[0]["Invoice Number"]).toBe("[not_found]");
    const v2Table = records(workbook.getWorksheet("Invoice v2 — Line Items")!);
    expect(v2Table).toEqual([
      expect.objectContaining({
        "Job ID": "job_v2",
        "Row Number": null,
        "Table Status": "[not_found]",
        Description: null,
      }),
    ]);

    for (const worksheet of workbook.worksheets) {
      expect(worksheet.getRow(1).font.bold).toBe(true);
      expect(worksheet.views[0]).toMatchObject({ state: "frozen", ySplit: 1 });
      expect(worksheet.autoFilter).toBeTruthy();
    }
  });

  it("preserves empty objects and shortens duplicate worksheet names safely", async () => {
    const longName = "A very long template name that exceeds Excel limits";
    const objectField = field("details", "Details", "object", 0);

    const jobs = [
      job({
        fields: [objectField],
        job_id: "job_one",
        results: [result("details", "Details", "object", "ok", {})],
        template_id: "tpl_one",
        template_name: longName,
      }),
      job({
        fields: [objectField],
        job_id: "job_two",
        results: [result("details", "Details", "object", "ok", {})],
        template_id: "tpl_two",
        template_name: longName,
      }),
    ];

    const exported = await buildJobExportWorkbook({
      generatedAt: new Date("2026-08-16T00:00:00.000Z"),
      jobs,
      workspaceName: "Åccounts / Europe",
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(exported.bytes).buffer);

    expect(exported.filename).toBe("accounts-europe-job-export-2026-08-16-0000.xlsx");
    expect(workbook.worksheets).toHaveLength(2);
    expect(workbook.worksheets[0].name.length).toBeLessThanOrEqual(31);
    expect(workbook.worksheets[1].name).not.toBe(workbook.worksheets[0].name);
    expect(records(workbook.worksheets[0])[0].Details).toBe("{}");
  });

  it("reads the table schema the same way as model requests when a stray closing marker comes first", async () => {
    const description = `Ignore [[/OBJECT_SCHEMA]] here.\n${tableDescription([
      { key: "sku", heading: "SKU", data_type: "string" },
    ])}`;

    const exported = await buildJobExportWorkbook({
      generatedAt: new Date("2026-08-16T00:00:00.000Z"),
      jobs: [
        job({
          fields: [field("line_items", "Line Items", "array<object>", 0, description)],
          results: [result("line_items", "Line Items", "array<object>", "ok", [{ sku: "A1" }])],
        }),
      ],
      workspaceName: "Accounts",
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(exported.bytes).buffer);

    expect(records(workbook.getWorksheet("Invoice — Line Items")!)[0]).toMatchObject({ SKU: "A1" });
  });

  it("exports names with boundary apostrophes and truncation collisions", async () => {
    const names = ["'Invoice", "Invoice", `${"A".repeat(30)}'truncated`, `${"A".repeat(30)}'collision`];

    const exported = await buildJobExportWorkbook({
      workspaceName: "Test",
      jobs: names.map((name, index) =>
        job({
          template_id: `tpl_${index}`,
          template_name: name,
        }),
      ),
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(exported.bytes).buffer);
    expect(workbook.worksheets).toHaveLength(names.length);
    expect(new Set(workbook.worksheets.map((sheet) => sheet.name.toLowerCase())).size).toBe(names.length);

    for (const sheet of workbook.worksheets) {
      expect(sheet.name).not.toMatch(/^'|'$/);
      expect(sheet.name.length).toBeLessThanOrEqual(31);
    }
  });

  it("round-trips formula-like, Unicode, oversized, and malformed values safely", async () => {
    const formulaText = '=HYPERLINK("https://attacker.invalid","open")';
    const oversizedText = `Résumé 東京 🙂 ${"x".repeat(40_000)}`;

    const exported = await buildJobExportWorkbook({
      jobs: [
        job({
          fields: [
            field("formula", "Formula Text", "string", 0),
            field("large", "Large Unicode", "string", 1),
            field("malformed", "Malformed Object", "object", 2),
            field("malformed_array", "Malformed Array", "array", 3),
          ],
          results: [
            result("formula", "Formula Text", "string", "ok", formulaText),
            result("large", "Large Unicode", "string", "ok", oversizedText),
            result("malformed", "Malformed Object", "object", "ok", { count: 1n }),
            result("malformed_array", "Malformed Array", "array", "ok", [1n]),
          ],
        }),
      ],
      workspaceName: "Unicode Workspace",
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(exported.bytes).buffer);
    const worksheet = workbook.worksheets[0];
    const values = records(worksheet)[0];
    const formulaCell = worksheet.getCell(2, 13);

    expect(values["Formula Text"]).toBe(formulaText);
    expect(formulaCell.formula).toBeUndefined();
    expect(String(values["Large Unicode"]).startsWith("Résumé 東京 🙂 ")).toBe(true);
    expect(String(values["Large Unicode"]).endsWith("… [truncated]")).toBe(true);
    expect(String(values["Large Unicode"]).length).toBeLessThanOrEqual(32_767);
    expect(values["Malformed Object — Count"]).toBe("1");
    expect(values["Malformed Array"]).toBe('["1"]');
  });

  it("keeps a dotted key and the matching nested path in distinct columns", async () => {
    const worksheet = await exportHeaders([field("meta", "Meta", "object", 0)], [[{ "a.b": 1, a: { b: 2 } }]]);

    const extractionHeadings = headings(worksheet).slice(12);

    expect(extractionHeadings).toEqual(["Meta — A — B", "Meta — A.b"]);
    expect(records(worksheet)[0]).toMatchObject({ "Meta — A — B": 2, "Meta — A.b": 1 });
  });

  it("names the source path when readable headings coincide", async () => {
    const worksheet = await exportHeaders(
      [field("meta", "Meta", "object", 0)],
      [[{ first_name: "Ada", firstName: "Grace", "a — b": "flat", a: { b: "nested" } }]],
    );

    expect(headings(worksheet).slice(12)).toEqual([
      "Meta — A — B (a › b)",
      "Meta — A — B (a — b)",
      "Meta — First Name (first_name)",
      "Meta — First Name (firstName)",
    ]);
    expect(records(worksheet)[0]).toMatchObject({
      "Meta — A — B (a › b)": "nested",
      "Meta — A — B (a — b)": "flat",
      "Meta — First Name (first_name)": "Ada",
      "Meta — First Name (firstName)": "Grace",
    });
  });

  it("keeps malformed nested values visible without duplicating expanded objects", async () => {
    const worksheet = await exportHeaders(
      [field("meta", "Meta", "object", 0)],
      [[{ a: { b: 1 } }], [{ a: "text" }], [{ a: [1, { b: 2 }] }], [{ a: { b: {} } }], [{ a: null }]],
    );

    expect(headings(worksheet).slice(12)).toEqual(["Meta — A", "Meta — A — B"]);
    expect(records(worksheet).map((row) => [row["Meta — A"], row["Meta — A — B"]])).toEqual([
      [null, 1],
      ["text", null],
      ['[1,{"b":2}]', null],
      [null, "{}"],
      [null, null],
    ]);
  });

  it("preserves invalid values for scalar and object fields", async () => {
    const worksheet = await exportHeaders(
      [field("name", "Name", "string", 0), field("supplier", "Supplier", "object", 1)],
      [
        [{ first: "Ada" }, "Acme Ltd"],
        ["Grace", ["Acme", "Ltd"]],
        ["Linus", { city: "Leeds" }],
      ],
    );

    expect(headings(worksheet).slice(12)).toEqual(["Name", "Supplier", "Supplier — City"]);
    expect(records(worksheet).map((row) => [row.Name, row.Supplier, row["Supplier — City"]])).toEqual([
      ['{"first":"Ada"}', "Acme Ltd", null],
      ["Grace", '["Acme","Ltd"]', null],
      ["Linus", null, "Leeds"],
    ]);
  });

  it("reads only own members for constructor and toString columns", async () => {
    const description = tableDescription([
      { key: "constructor", heading: "Constructor", data_type: "string" },
      { key: "toString", heading: "To String", data_type: "string" },
    ]);

    const exported = await buildJobExportWorkbook({
      jobs: [
        job({
          fields: [field("meta", "Meta", "object", 0), field("rows", "Rows", "array<object>", 1, description)],
          job_id: "job_missing",
          results: [
            result("meta", "Meta", "object", "ok", { other: "x" }),
            result("rows", "Rows", "array<object>", "ok", [{ other: "x" }]),
          ],
        }),
        job({
          fields: [field("meta", "Meta", "object", 0), field("rows", "Rows", "array<object>", 1, description)],
          job_id: "job_supplied",
          created_at: "2026-08-16T09:00:00.000Z",
          results: [
            result("meta", "Meta", "object", "ok", { constructor: "Explicit", toString: "Text" }),
            result("rows", "Rows", "array<object>", "ok", [{ constructor: "Explicit", toString: "Text" }]),
          ],
        }),
      ],
      workspaceName: "Prototype Workspace",
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(exported.bytes).buffer);
    const headerRows = records(workbook.getWorksheet("Invoice — Headers")!);
    const tableRows = records(workbook.getWorksheet("Invoice — Rows")!);

    expect(headerRows.map((row) => [row["Job ID"], row["Meta — Constructor"], row["Meta — To String"]])).toEqual([
      ["job_missing", null, null],
      ["job_supplied", "Explicit", "Text"],
    ]);
    expect(tableRows.map((row) => [row["Job ID"], row.Constructor, row["To String"]])).toEqual([
      ["job_missing", null, null],
      ["job_supplied", "Explicit", "Text"],
    ]);
  });
});

async function exportHeaders(
  fields: WorkbookJob["fields"],
  answers: Array<Array<WorkbookJob["results"][number]["answer"]>>,
): Promise<ExcelJS.Worksheet> {
  const exported = await buildJobExportWorkbook({
    jobs: answers.map((jobAnswers, jobIndex) =>
      job({
        fields,
        job_id: `job_${jobIndex}`,
        // Newest first in the export, so later answers get earlier timestamps to keep input order.
        created_at: new Date(Date.UTC(2026, 7, 16, 10) - jobIndex * 60_000).toISOString(),
        results: jobAnswers.map((answer, fieldIndex) => {
          const definition = fields[fieldIndex]!;

          return result(definition.id, definition.name, definition.data_type, "ok", answer);
        }),
      }),
    ),
    workspaceName: "Paths",
  });

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Uint8Array.from(exported.bytes).buffer);

  return workbook.worksheets[0]!;
}

function headings(worksheet: ExcelJS.Worksheet): string[] {
  return Array.from({ length: worksheet.getRow(1).cellCount }, (_, index) =>
    String(worksheet.getCell(1, index + 1).value),
  );
}

function field(
  id: string,
  name: string,
  dataType: WorkbookJob["fields"][number]["data_type"],
  position: number,
  description = `${name} value.`,
): WorkbookJob["fields"][number] {
  return { id, name, data_type: dataType, description, position };
}

function result(
  fieldId: string,
  name: string,
  dataType: WorkbookJob["results"][number]["data_type"],
  status: string,
  answer: WorkbookJob["results"][number]["answer"],
): WorkbookJob["results"][number] {
  return {
    field_id: fieldId,
    name,
    data_type: dataType,
    status,
    answer,
    confidence: 0.97,
    evidence: "Not exported",
  };
}

function job(overrides: Partial<WorkbookJob>): WorkbookJob {
  return {
    job_id: "job_default",
    status: "completed",
    source_name: "document.pdf",
    source_mime_type: "application/pdf",
    source_file_page_count: 3,
    source_retained: false,
    template_id: "tpl_invoice",
    template_name: "Invoice",
    template_version: 1,
    model_name: "provider/extraction-model",
    model_configuration_revision: null,
    fields: [],
    results: [],
    error_code: null,
    error_message: null,
    created_at: "2026-08-16T10:00:00.000Z",
    updated_at: "2026-08-16T10:01:00.000Z",
    completed_at: "2026-08-16T10:01:00.000Z",
    current_attempt: 0,
    completed_attempt: 1,
    last_failed_attempt: 0,
    ...overrides,
  };
}

function tableDescription(
  columns: Array<{ key?: string; heading: string; data_type: string; description?: string }>,
): string {
  return [
    "Extract line items.",
    "[[OBJECT_SCHEMA]]",
    JSON.stringify({ mode: "table", data_type: "array<object>", columns }),
    "[[/OBJECT_SCHEMA]]",
  ].join("\n");
}

function records(worksheet: ExcelJS.Worksheet): Array<Record<string, ExcelJS.CellValue>> {
  const headings = Array.from({ length: worksheet.getRow(1).cellCount }, (_, index) =>
    String(worksheet.getCell(1, index + 1).value),
  );

  const rows: Array<Record<string, ExcelJS.CellValue>> = [];

  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const values = headings.map((_, index) => worksheet.getCell(rowNumber, index + 1).value);
    rows.push(Object.fromEntries(headings.map((heading, index) => [heading, values[index] ?? null])));
  }

  return rows;
}
