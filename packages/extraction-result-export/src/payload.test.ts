import assert from "node:assert/strict";
import { test } from "node:test";
import { strFromU8, unzipSync } from "fflate";
import type { SchemaNode } from "extraction/schema";
import {
  buildDurableBatchExportPayload,
  buildDurableExportPayload,
  buildSpreadsheetPayload,
  CSV_MIME_TYPE,
  DEFAULT_EXPORT_CHOICES,
  EXCEL_CELL_LIMIT,
  EXCEL_TRUNCATION_SUFFIX,
  fitExcelCell,
  JSON_MIME_TYPE,
  payloadToBlob,
  protectFormula,
  protectHeaders,
  XLSX_MIME_TYPE,
  type DurableBatchExportMember,
  type DurableExportFixed,
  type DurableExportValue,
} from "./index.js";

const title: SchemaNode = { id: "title", name: "title", type: "string" };
const finds: SchemaNode = {
  id: "finds",
  name: "finds",
  type: "array",
  children: [
    { id: "name", name: "name", type: "string" },
    { id: "count", name: "count", type: "integer" },
  ],
};

function saved(
  record: number,
  node: SchemaNode,
  modelValue: unknown,
  extra: Partial<DurableExportValue> = {},
): DurableExportValue {
  return {
    id: `record-${record}:${node.id}`,
    recordId: `record-${record}`,
    path: ["records", record, node.name],
    node,
    schemaRevisionId: "rev-1",
    modelValue,
    processing: "saved",
    grounding: "ungrounded",
    links: [],
    correction: null,
    historicalCorrection: null,
    ...extra,
  };
}

const fixed: DurableExportFixed = {
  state: {
    extractionId: "ext-1",
    strategy: "CATALOG",
    sourceRevisionId: "src-1",
    selection: { ordinal: 1, schemaTree: { schemaNodes: [title, finds] } },
  },
  page: {
    status: "COMPLETED",
    snapshotVersion: 3,
    feedbackVersion: 2,
    finalization: null,
    review: { changed: false },
    reviewCounts: { approved: 1, edited: 0, rejected: 0, toCheck: 1 },
  },
};

function unzipXml(bytes: Uint8Array): Record<string, string> {
  const archive = unzipSync(bytes);
  return Object.fromEntries(Object.entries(archive).map(([path, raw]) => [path, strFromU8(raw)]));
}

test("protectFormula guards NFKC, leading whitespace, control, and format-character formula prefixes while preserving characters", () => {
  assert.equal(protectFormula("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(protectFormula(" \t\n+1"), "' \t\n+1");
  assert.equal(protectFormula("\u0007-1"), "'\u0007-1");
  assert.equal(protectFormula("\u200B@cmd"), "'\u200B@cmd");
  assert.equal(protectFormula("\uFF1D1+1"), "'\uFF1D1+1");
  assert.equal(protectFormula("\uFE621"), "'\uFE621");
  assert.equal(protectFormula("normal text"), "normal text");
  assert.equal(protectFormula("a = b"), "a = b");
});

test("protectHeaders disambiguates NFKC formula-protected header collisions in CSV and XLSX exports", async () => {
  assert.deepEqual(protectHeaders(["\uFF1Dtotal", "'\uFF1Dtotal"]), ["'\uFF1Dtotal (2)", "'\uFF1Dtotal"]);
  assert.deepEqual(protectHeaders(["'\uFF1Dtotal", "\uFF1Dtotal"]), ["'\uFF1Dtotal", "'\uFF1Dtotal (2)"]);
  assert.deepEqual(protectHeaders(["\uFF1Dtotal", "plain"]), ["'\uFF1Dtotal", "plain"]);

  const fwField: SchemaNode = { id: "fw_total", name: "\uFF1Dtotal", type: "integer" };
  const quotedField: SchemaNode = { id: "q_total", name: "'\uFF1Dtotal", type: "integer" };
  const collisionFixed: DurableExportFixed = {
    ...fixed,
    state: {
      ...fixed.state,
      selection: { ordinal: 1, schemaTree: { schemaNodes: [fwField, quotedField] } },
    },
  };
  const collisionValues = [saved(0, fwField, 11), saved(0, quotedField, 22)];

  const csv = await buildDurableExportPayload(
    collisionFixed,
    collisionValues,
    "csv",
    DEFAULT_EXPORT_CHOICES,
    "totals.pdf",
    "2026-12-18T00:00:00.000Z",
  );
  assert.equal(new TextDecoder().decode(csv.bytes), "'\uFF1Dtotal (2),'\uFF1Dtotal\r\n11,22");

  const xlsx = await buildDurableExportPayload(
    collisionFixed,
    collisionValues,
    "xlsx",
    DEFAULT_EXPORT_CHOICES,
    "totals.pdf",
    "2026-12-18T00:00:00.000Z",
  );
  const files = unzipXml(xlsx.bytes);
  const shared = [...files["xl/sharedStrings.xml"]!.matchAll(/<t[^>]*>(.*?)<\/t>/gs)].map((m) => m[1]);
  assert.ok(shared.includes("'\uFF1Dtotal (2)"));
  assert.ok(shared.includes("'\uFF1Dtotal"));
  assert.match(files["xl/worksheets/sheet1.xml"]!, /<c r="A2"[^>]*><v>11<\/v>/);
  assert.match(files["xl/worksheets/sheet1.xml"]!, /<c r="B2"[^>]*><v>22<\/v>/);
});

test("fitExcelCell truncates past 32,000 characters with a generic FREE notice", () => {
  const exact = "a".repeat(EXCEL_CELL_LIMIT);
  assert.equal(fitExcelCell(exact), exact);
  const long = "b".repeat(EXCEL_CELL_LIMIT + 10);
  const cut = fitExcelCell(long);
  assert.equal(cut, `${"b".repeat(EXCEL_CELL_LIMIT)}${EXCEL_TRUNCATION_SUFFIX}`);
  assert.match(String(cut), /in FREE\]$/);
  assert.doesNotMatch(String(cut), /in Studio/);
  assert.ok(String(cut).length <= 32_767);
});

test("buildDurableExportPayload builds CSV, XLSX, and JSON payloads with consistent filenames and MIME types", async () => {
  const longText = `=${"x".repeat(EXCEL_CELL_LIMIT + 50)}`;
  const values = [
    saved(0, title, "\uFF1D1+1"),
    saved(0, finds, [{ name: longText, count: 2 }]),
  ];

  const csv = await buildDurableExportPayload(
    fixed,
    values,
    "csv",
    { rowsRepresent: "finds", otherRepeatedFields: "omit" },
    "C:\\docs\\Beretning.pdf",
    "2026-12-18T00:00:00.000Z",
  );
  assert.equal(csv.filename, "Beretning-extraction-result-s3.csv");
  assert.equal(csv.mimeType, CSV_MIME_TYPE);
  const csvText = new TextDecoder().decode(csv.bytes);
  assert.ok(csvText.startsWith("title,finds.name,finds.count\r\n'\uFF1D1+1,'="));

  const xlsx = await buildDurableExportPayload(
    fixed,
    values,
    "xlsx",
    DEFAULT_EXPORT_CHOICES,
    "Beretning.pdf",
    "2026-12-18T00:00:00.000Z",
  );
  assert.equal(xlsx.filename, "Beretning-extraction-result-s3.xlsx");
  assert.equal(xlsx.mimeType, XLSX_MIME_TYPE);
  const files = unzipXml(xlsx.bytes);
  assert.match(files["xl/workbook.xml"]!, /name="Results"/);
  assert.match(files["xl/workbook.xml"]!, /name="Extraction"/);
  assert.match(files["xl/workbook.xml"]!, /name="Evidence"/);
  assert.match(files["xl/sharedStrings.xml"]!, /'\uFF1D1\+1/);
  assert.match(files["xl/sharedStrings.xml"]!, /\[cut: the full value is in FREE\]/);
  assert.doesNotMatch(files["xl/sharedStrings.xml"]!, /in Studio/);

  const json = await buildDurableExportPayload(
    fixed,
    values,
    "json",
    DEFAULT_EXPORT_CHOICES,
    "Beretning.pdf",
    "2026-12-18T00:00:00.000Z",
  );
  assert.equal(json.filename, "Beretning-extraction-result-s3.json");
  assert.equal(json.mimeType, JSON_MIME_TYPE);
  const parsed = JSON.parse(new TextDecoder().decode(json.bytes));
  assert.equal(parsed.sourceDocument, "Beretning.pdf");
  assert.equal(parsed.reviewed, true);
  assert.equal(parsed.exportedAt, "2026-12-18T00:00:00.000Z");
  assert.equal(parsed.records[0].title, "\uFF1D1+1");
  assert.equal(parsed.records[0].finds[0].name, longText);

  const blob = payloadToBlob(json);
  assert.equal(blob.type, JSON_MIME_TYPE);
  assert.equal(await blob.text(), new TextDecoder().decode(json.bytes));
});

test("buildDurableExportPayload handles empty values without crashing", async () => {
  const xlsx = await buildDurableExportPayload(fixed, [], "xlsx", DEFAULT_EXPORT_CHOICES, "empty.pdf");
  assert.equal(xlsx.filename, "empty-extraction-result-s3.xlsx");
  assert.ok(xlsx.bytes.length > 0);
});

test("buildDurableBatchExportPayload builds unified CSV, XLSX, and JSON payloads", async () => {
  const members: DurableBatchExportMember[] = [
    { extractionId: "ext-1", sourceDocumentId: "doc-1", sourceDocumentName: "one.pdf", sourceRevisionId: "src-1", status: "COMPLETED" },
  ];
  const snapshots = [{ fixed, values: [saved(0, title, "  =1+1")], member: members[0]! }];

  const csv = await buildDurableBatchExportPayload(
    { batchExtractionId: "batch-1", name: "Batch One" },
    members,
    snapshots,
    "csv",
    DEFAULT_EXPORT_CHOICES,
    "2026-12-18T00:00:00.000Z",
  );
  assert.equal(csv.filename, "Batch One-batch-extraction-results.csv");
  assert.equal(
    new TextDecoder().decode(csv.bytes),
    "Source Document,Source Document ID,Batch Extraction ID,title\r\none.pdf,doc-1,batch-1,'  =1+1",
  );

  const xlsx = await buildDurableBatchExportPayload(
    { batchExtractionId: "batch-1", name: "Batch One" },
    members,
    snapshots,
    "xlsx",
    DEFAULT_EXPORT_CHOICES,
    "2026-12-18T00:00:00.000Z",
  );
  const files = unzipXml(xlsx.bytes);
  assert.match(files["xl/workbook.xml"]!, /name="Results"/);
  assert.match(files["xl/workbook.xml"]!, /name="Members"/);
  assert.match(files["xl/workbook.xml"]!, /name="Evidence"/);
  assert.match(files["xl/sharedStrings.xml"]!, /'  =1\+1/);
});

test("buildDurableBatchExportPayload preserves valid completed empty Catalog snapshots (0 values) in JSON and Members sheet (P3 R1 #15)", async () => {
  const members: DurableBatchExportMember[] = [
    { extractionId: "ext-1", sourceDocumentId: "doc-1", sourceDocumentName: "one.pdf", sourceRevisionId: "src-1", status: "COMPLETED" },
    { extractionId: "ext-2", sourceDocumentId: "doc-2", sourceDocumentName: "empty-catalog.pdf", sourceRevisionId: "src-2", status: "COMPLETED" },
  ];
  const emptyCatalogFixed: DurableExportFixed = {
    state: {
      extractionId: "ext-2",
      strategy: "CATALOG",
      sourceRevisionId: "src-2",
      selection: { ordinal: 1, schemaTree: { schemaNodes: [title, finds] } },
    },
    page: {
      status: "COMPLETED",
      snapshotVersion: 1,
      feedbackVersion: 0,
      finalization: null,
      review: null,
      reviewCounts: { approved: 0, edited: 0, rejected: 0, toCheck: 0 },
    },
  };
  const snapshots = [
    { fixed, values: [saved(0, title, "Atlante")], member: members[0]! },
    { fixed: emptyCatalogFixed, values: [], member: members[1]! },
  ];

  const json = await buildDurableBatchExportPayload(
    { batchExtractionId: "batch-cat", name: "Catalog Batch" },
    members,
    snapshots,
    "json",
    DEFAULT_EXPORT_CHOICES,
    "2026-12-18T00:00:00.000Z",
  );
  const parsed = JSON.parse(new TextDecoder().decode(json.bytes));
  assert.equal(parsed.documents.length, 2);
  assert.equal(parsed.documents[0].sourceDocument, "one.pdf");
  assert.equal(parsed.documents[0].records.length, 1);
  assert.equal(parsed.documents[1].sourceDocument, "empty-catalog.pdf");
  assert.equal(parsed.documents[1].sourceDocumentId, "doc-2");
  assert.equal(parsed.documents[1].extractionId, "ext-2");
  assert.deepEqual(parsed.documents[1].records, []);

  const xlsx = await buildDurableBatchExportPayload(
    { batchExtractionId: "batch-cat", name: "Catalog Batch" },
    members,
    snapshots,
    "xlsx",
    DEFAULT_EXPORT_CHOICES,
    "2026-12-18T00:00:00.000Z",
  );
  const files = unzipXml(xlsx.bytes);
  assert.match(files["xl/sharedStrings.xml"]!, /empty-catalog\.pdf/);

  // JSON also retains incomplete batch members absent from snapshots, matching the Members sheet.
  const incompleteMembers: DurableBatchExportMember[] = [
    ...members,
    { extractionId: "ext-3", sourceDocumentId: "doc-3", sourceDocumentName: "pending.pdf", sourceRevisionId: "src-3", status: "FAILED" },
  ];
  const jsonWithIncomplete = await buildDurableBatchExportPayload(
    { batchExtractionId: "batch-cat", name: "Catalog Batch" },
    incompleteMembers,
    snapshots,
    "json",
    DEFAULT_EXPORT_CHOICES,
    "2026-12-18T00:00:00.000Z",
  );
  const parsedWithIncomplete = JSON.parse(new TextDecoder().decode(jsonWithIncomplete.bytes));
  assert.equal(parsedWithIncomplete.documents.length, 3);
  assert.equal(parsedWithIncomplete.documents[2].sourceDocument, "pending.pdf");
  assert.equal(parsedWithIncomplete.documents[2].sourceDocumentId, "doc-3");
  assert.equal(parsedWithIncomplete.documents[2].extractionId, "ext-3");
  assert.equal(parsedWithIncomplete.documents[2].resultsVersion, 0);
  assert.deepEqual(parsedWithIncomplete.documents[2].records, []);
});

test("buildSpreadsheetPayload supports custom primary sheet name and truncates oversized XLSX cells", async () => {
  const long = "z".repeat(EXCEL_CELL_LIMIT + 5);
  const xlsx = await buildSpreadsheetPayload({
    primary: { columns: ["Field", "Value"], rows: [{ Field: "note", Value: long }] },
    companions: [{ sheet: "Summary", table: { columns: ["Item", "Value"], rows: [{ Item: "Formula", Value: "\t+1" }] } }],
    primarySheet: "Comparison",
    format: "xlsx",
    filename: "doc-compare-runs.xlsx",
  });
  assert.equal(xlsx.filename, "doc-compare-runs.xlsx");
  assert.equal(xlsx.mimeType, XLSX_MIME_TYPE);
  const files = unzipXml(xlsx.bytes);
  assert.match(files["xl/workbook.xml"]!, /name="Comparison"/);
  assert.match(files["xl/workbook.xml"]!, /name="Summary"/);
  assert.match(files["xl/sharedStrings.xml"]!, /\[cut: the full value is in FREE\]/);
  assert.match(files["xl/sharedStrings.xml"]!, /'\t\+1/);
});
