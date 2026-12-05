import assert from "node:assert/strict";
import { test } from "node:test";
import type { SchemaNode } from "extraction/schema";
import { reviewedLinks } from "extraction/value-disagreement";
import {
  buildDurableEvidenceTable,
  buildDurableDisagreementsTable,
  buildDurableExportTable,
  conform,
  createFieldRegistry,
  durableRecords,
  durableSchemaNodes,
  exportedValue,
  type DurableExportValue,
} from "./durable.js";
import { ROOT_ROWS } from "./table.js";

const title: SchemaNode = { id: "title", name: "title", type: "string" };
const year: SchemaNode = { id: "year", name: "year", type: "integer" };
const gilded: SchemaNode = { id: "gilded", name: "gilded", type: "boolean" };
const names: SchemaNode = { id: "names", name: "names", type: "array", itemType: "string" };
const finds: SchemaNode = { id: "finds", name: "finds", type: "array", children: [
  { id: "name", name: "name", type: "string" }, { id: "count", name: "count", type: "integer" },
] };
const work: SchemaNode = { id: "work", name: "work", type: "object", children: [
  { id: "name", name: "name", type: "string" }, { id: "included", name: "included", type: "boolean" },
] };
const catalogue: SchemaNode = { id: "catalogue", name: "catalogue", type: "string", valueSource: "document" };

function saved(record: number, node: SchemaNode, modelValue: unknown, extra: Partial<DurableExportValue> = {}): DurableExportValue {
  return {
    id: `record-${record}:${node.id}`, recordId: `record-${record}`, path: ["records", record, node.name], node,
    schemaRevisionId: "revision-1", modelValue, processing: "saved", grounding: "ungrounded", links: [], correction: null,
    historicalCorrection: null, ...extra,
  };
}
const decided = (action: "APPROVED" | "EDITED" | "REJECTED" | "PENDING", value?: unknown) =>
  ({ correction: { decision: { action, ...(value === undefined ? {} : { value }) } } });
const root = { rowsRepresent: ROOT_ROWS, otherRepeatedFields: "preserve" as const };

test("exports the reviewed value when edited, nothing when rejected or unsaved, and the model's value otherwise", () => {
  assert.equal(exportedValue(saved(0, title, "Model")), "Model");
  assert.equal(exportedValue(saved(0, title, "Model", decided("APPROVED"))), "Model");
  assert.equal(exportedValue(saved(0, title, "Model", decided("PENDING"))), "Model");
  assert.equal(exportedValue(saved(0, title, "Model", decided("EDITED", "Corrected"))), "Corrected");
  assert.equal(exportedValue(saved(0, title, "Model", decided("REJECTED"))), null);
  assert.equal(exportedValue(saved(0, title, "Model", { processing: "absent" })), undefined);
  assert.equal(exportedValue(saved(0, title, "Model", { processing: "unprocessed" })), undefined);
});

test("exports a missing value the researcher filled in, and a set-back one as missing", () => {
  assert.equal(exportedValue(saved(0, title, null, { processing: "absent", ...decided("EDITED", "Filled") })), "Filled");
  assert.equal(exportedValue(saved(0, title, null, { processing: "absent", ...decided("PENDING", null) })), undefined);
});

test("projects one row per record with the producing schema's fields as columns, in schema order", () => {
  const values = [
    saved(0, title, "Grave 8"), saved(0, year, 0), saved(0, gilded, false), saved(0, names, ["Ada", "Bob"]),
    saved(0, finds, [{ name: "Nadel", count: 2 }, { name: "Ring", count: 1 }]), saved(0, work, { name: "Book", included: true }),
    saved(1, title, "Grave 9"), saved(1, year, 1902), saved(1, gilded, true), saved(1, names, []),
    saved(1, finds, null), saved(1, work, null),
  ];
  const table = buildDurableExportTable(values, root);
  assert.deepEqual(table.columns, [
    "title", "year", "gilded", "names", "finds.0.name", "finds.0.count", "finds.1.name", "finds.1.count", "work.name", "work.included",
  ]);
  assert.deepEqual(table.rows.map((row) => ({ ...row })), [
    { title: "Grave 8", year: 0, gilded: false, names: "Ada, Bob", "finds.0.name": "Nadel", "finds.0.count": 2, "finds.1.name": "Ring", "finds.1.count": 1, "work.name": "Book", "work.included": true },
    { title: "Grave 9", year: 1902, gilded: true, names: "", "work.name": null, "work.included": null },
  ]);
  const byFind = buildDurableExportTable(values, { rowsRepresent: "finds", otherRepeatedFields: "omit" });
  assert.deepEqual(byFind.columns, ["title", "year", "gilded", "names", "finds.name", "finds.count", "work.name", "work.included"]);
  assert.deepEqual(byFind.rows.map((row) => [row.title, row["finds.name"], row["finds.count"]]), [["Grave 8", "Nadel", 2], ["Grave 8", "Ring", 1]]);
});

test("applies compatible decisions: edits replace the value, rejections leave the cell empty, unsaved fields stay empty", () => {
  const values = [
    saved(0, title, "Model title", decided("EDITED", "Corrected title")),
    saved(0, year, 1901, decided("REJECTED")),
    saved(0, gilded, true, decided("APPROVED")),
    saved(0, names, ["Ada"], decided("EDITED", ["Ada", "Grace"])),
    saved(0, work, { name: "Model", included: false }, { processing: "unprocessed", modelValue: null }),
  ];
  const table = buildDurableExportTable(values, root);
  assert.deepEqual(table.columns, ["title", "year", "gilded", "names", "work.name", "work.included"]);
  assert.deepEqual({ ...table.rows[0] }, { title: "Corrected title", year: null, gilded: true, names: "Ada, Grace", "work.name": null, "work.included": null });
});

test("uses the declared order of matching producing fields even when model values arrived out of order", () => {
  const values = [saved(1, finds, [{ name: "Ring", count: 1 }]), saved(1, year, 1902), saved(0, title, "First"), saved(1, title, "Second")];
  const declared = [title, year, finds];
  const table = buildDurableExportTable(values, root, declared);
  assert.deepEqual(table.columns, ["title", "year", "finds.0.name", "finds.0.count"]);
  assert.deepEqual(durableSchemaNodes(values, declared).map(node => node.name), ["title", "year", "finds"]);
  // A later unrelated declaration is only an order hint; it never changes the saved values' names or types.
  const unrelated: SchemaNode = { ...year, name: "renamed year", type: "string" };
  const old = buildDurableExportTable(values, root, [unrelated, title]);
  assert.deepEqual(old.columns, ["title", "finds.0.name", "finds.0.count", "year"]);
  assert.equal(old.rows[1]!.year, 1902);
});

test("keeps actual field names distinct from generated type labels and prototype property names", () => {
  const stringYear: SchemaNode = { ...year, type: "string" };
  const labelled: SchemaNode = { id: "labelled", name: "year (string)", type: "string" };
  const special: SchemaNode = { id: "special", name: "__proto__", type: "string" };
  const values = [saved(0, year, 1901), saved(1, stringYear, "c. 1902"), saved(0, labelled, "Real field"), saved(0, special, "Literal name")];
  const table = buildDurableExportTable(values, root);
  assert.equal(new Set(table.columns).size, table.columns.length);
  assert.equal(table.rows[0]!["year (string)"], "Real field");
  assert.equal(table.rows[0]!["__proto__"], "Literal name");
  assert.equal(table.rows[1]!["year (string, 2)"], "c. 1902");
});

test("orders records by the ordinal the run found them at and repeats document-level fields on every row", () => {
  const values = [
    saved(2, title, "Third"), saved(0, title, "First"), saved(1, title, "Second"),
    { ...saved(0, catalogue, "Fundkatalog Süd"), id: "catalogue", recordId: "document", path: ["records", 0, "catalogue"] },
  ];
  const table = buildDurableExportTable(values, root);
  assert.deepEqual(table.columns, ["title", "catalogue"]);
  assert.deepEqual(table.rows.map((row) => [row.title, row.catalogue]), [["First", "Fundkatalog Süd"], ["Second", "Fundkatalog Süd"], ["Third", "Fundkatalog Süd"]]);
  const article = buildDurableExportTable([{ ...saved(0, catalogue, "Only the document"), recordId: "document" }], root);
  assert.deepEqual(article.rows.map((row) => ({ ...row })), [{ catalogue: "Only the document" }]);
  assert.deepEqual(buildDurableExportTable([], root), { columns: [], rows: [] });
});

test("keeps a field produced under two types as two named columns instead of guessing or dropping one", () => {
  const yearAsText: SchemaNode = { id: "year", name: "year", type: "string" };
  const values = [
    saved(0, title, "Old"), saved(0, year, 1901),
    { ...saved(1, title, "New"), schemaRevisionId: "revision-2" },
    { ...saved(1, yearAsText, "c. 1902"), schemaRevisionId: "revision-2" },
  ];
  const registry = createFieldRegistry();
  const records = durableRecords(values, registry);
  assert.deepEqual(registry.schemaNodes.map((node) => node.name), ["title", "year", "year (string)"]);
  assert.deepEqual(registry.ambiguous, [{ name: "year", columns: ["year", "year (string)"] }]);
  assert.deepEqual(records.map((record) => record.fields), [{ title: "Old", year: 1901 }, { title: "New", "year (string)": "c. 1902" }]);
  // Another revision with the same shape shares the column: an id or description change is not a new type.
  assert.equal(registry.column({ ...year, id: "year-v3", description: "The year" }).name, "year");
  assert.deepEqual(durableSchemaNodes(values).map((node) => node.name), ["title", "year", "year (string)"]);
});

test("fits a value to its producing node so the projection never drops it", () => {
  assert.deepEqual(conform(names, "Ada"), ["Ada"]);
  assert.deepEqual(conform(names, [1, true, null, { a: 1 }]), [1, true, null, '{"a":1}']);
  assert.equal(conform(title, { nested: 1 }), '{"nested":1}');
  assert.equal(conform(year, Number.NaN), "NaN");
  assert.deepEqual(conform(finds, { name: "Lone", count: 1 }), [{ name: "Lone", count: 1 }]);
  assert.deepEqual(conform(work, { name: "Book", included: true, extra: "dropped by schema" }), { name: "Book", included: true });
  assert.equal(conform(work, null), null);
  assert.equal(conform(title, undefined), undefined);
  // Unicode and formula-looking text pass through untouched; the writers protect formulas.
  assert.equal(conform(title, "=1+1 😀"), "=1+1 😀");
});

test("the Evidence sheet keeps one row per field with its decision, reviewed value and Evidence status", () => {
  const values = [
    saved(0, title, "Model", { ...decided("EDITED", "Corrected"), links: [{ evidenceAnchorId: "a_p1_s1" }], grounding: "grounded" }),
    saved(0, year, 1901, { ...decided("REJECTED"), grounding: "provisional" }),
    saved(0, finds, [{ name: "Nadel", count: 2 }], { historicalCorrection: { revision: 1 } }),
    saved(0, gilded, null, { processing: "absent" }),
    { ...saved(0, catalogue, "Fundkatalog"), recordId: "document" },
    saved(1, gilded, null, { processing: "absent", ...decided("EDITED", true) }),
  ];
  const table = buildDurableEvidenceTable(values);
  assert.deepEqual(table.columns, ["Record", "Field", "Extracted value", "Decision",
    "Reviewed value", "Evidence",
    "Evidence anchors", "Schema revision", "Note",
    "Extracted evidence anchors", "Correction evidence occurrences"]);
  assert.deepEqual(table.rows.map((row) => [row.Record, row.Field, row["Extracted value"], row.Decision, row["Reviewed value"], row.Evidence, row["Evidence anchors"], row.Note]), [
    [1, "title", "Model", "Edited", "Corrected", "No correction Evidence linked", null, null],
    [1, "year", 1901, "Rejected", null, "Evidence still being checked", null, null],
    [1, "finds", '[{"name":"Nadel","count":2}]', "To check", null, "No Evidence linked", null, "An earlier correction does not fit this value; it stays saved and is not applied."],
    [1, "gilded", null, "No value", null, "No Evidence linked", null, null],
    ["Document", "catalogue", "Fundkatalog", "To check", null, "No Evidence linked", null, null],
    [2, "gilded", null, "Filled in", true, "No correction Evidence linked", null, null],
  ]);
  assert.equal(table.rows.every((row) => row["Schema revision"] === "revision-1"), true);
  assert.equal(table.rows[0]["Extracted evidence anchors"], "a_p1_s1");
});

test("an edit exports its own Evidence and occurrences separately from the model's anchors", () => {
  const evidence = [{ anchorId: "a_p1_s1", occurrenceIds: ["o_p1_s1"] },
    { anchorId: "a_p2_s0", occurrenceIds: ["o_p2_s0", "o_p2_s1"] }];
  const edited = saved(0, title, "Scope", {
    links: [{ evidenceAnchorId: "a_p1_s0" }],
    correction: { decision: { action: "EDITED", value: "Synthetic document.", evidence } },
  });
  const [row] = buildDurableEvidenceTable([edited]).rows;
  assert.equal(row.Evidence, "Correction Evidence linked");
  assert.equal(row["Evidence anchors"], "a_p1_s1, a_p2_s0");
  assert.equal(row["Extracted evidence anchors"], "a_p1_s0");
  assert.deepEqual(JSON.parse(String(row["Correction evidence occurrences"])), evidence);
});

const disputed = (node: SchemaNode = title): DurableExportValue => saved(0,node,null,{
  disagreement:[{path:[],alternatives:(node.type==='integer'?[1827,1828]:['Article title','Cited title'])
    .map(value=>({value,segments:['p3_s0','p4_s0','p9_s1']}))}],
});
test('a draft disagreement export leaves typed cells empty and names the undecided readings beside them',()=> {
  const values=[disputed(),disputed(year),saved(0,gilded,false)];
  const registry=createFieldRegistry(values);
  assert.deepEqual(registry.schemaNodes.map(node=>node.name),['title','year','gilded']);
  const table=buildDurableExportTable(values,root);
  assert.deepEqual(table.columns,['title','title (review)','title (alternatives)','year','year (review)','year (alternatives)','gilded']);
  assert.equal(table.rows[0].title,null);
  assert.equal(table.rows[0]['title (review)'],'Readings differ');
  assert.deepEqual(JSON.parse(String(table.rows[0]['title (alternatives)'])),[{part:'',values:['Article title','Cited title']}]);
  assert.equal(table.rows[0].year,null);
  assert.equal(buildDurableEvidenceTable(values).rows[0].Evidence,'Not checked');
});
test('chosen values stay typed and exported with their review status',()=> {
  const value=disputed(year);
  for(const [action,expected] of [['APPROVED','Chosen'],['EDITED','Edited'],['REJECTED','Rejected']] as const) {
    const decided={...value,correction:{decision:{action,value:1827,choices:action==='APPROVED'?[{path:[],value:1827}]:undefined}}};
    const table=buildDurableExportTable([decided],root);
    assert.equal(table.rows[0].year,action==='REJECTED'?null:1827);
    assert.equal(table.rows[0]['year (review)'],expected);
    assert.equal(buildDurableEvidenceTable([decided]).rows[0]['Reviewed value'],action==='REJECTED'?null:1827);
  }
});
test('a historical unbound source stays in extracted evidence after a reading is chosen', () => {
  const prior = disputed(year);
  const [row] = buildDurableEvidenceTable([{
    ...prior,
    links: [{ resultPath: prior.path, evidenceAnchorId: "a_p3_s0" }, { evidenceAnchorId: "a_p9_s1" }],
    correction: { decision: { action: "APPROVED", value: 1827, choices: [{ path: [], value: 1827 }] } },
  }]).rows;
  assert.equal(row["Reviewed value"], 1827);
  assert.equal(row["Extracted evidence anchors"], "a_p3_s0, a_p9_s1");
  assert.equal(row["Evidence anchors"], null);
  assert.equal(row.Evidence, "Not checked");
});

test('generated review columns never overwrite actual field names, even across a batch registry',()=> {
  const values=[disputed(),saved(1,{id:'actual',name:'title (review)',type:'string'},'Actual field')];
  const table=buildDurableExportTable(values,root);
  assert.deepEqual(table.columns,['title','title (review) (2)','title (alternatives)','title (review)']);
  assert.equal(table.rows[1]['title (review)'],'Actual field');
});

test("the Evidence sheet includes individually approved table cells alongside their parent field", () => {
  const itemsNode: SchemaNode = {
    id: "items", name: "items", type: "array", children: [
      { id: "sample", name: "sample_id", type: "string" },
      { id: "obs", name: "observations", type: "array", children: [
        { id: "id", name: "sample_id", type: "string" },
        { id: "count", name: "count", type: "integer" },
      ] },
    ],
  };
  const cellPath = ["records", 0, "items", 1, "observations", 0, "count"];
  const modelValue = [
    { sample_id: "A", observations: [{ sample_id: "S1", count: 10 }] },
    { sample_id: "B", observations: [{ sample_id: "S1", count: 42 }, { sample_id: "S2", count: 9 }] },
  ];
  const links = [
    { resultPath: ["records", 0, "items", 1, "observations", 0, "sample_id"], evidenceAnchorId: "a_p2_s9_r1_c0" },
    { resultPath: cellPath, evidenceAnchorId: "a_p2_s9_r1_c1" },
  ];
  const pending = saved(0, itemsNode, modelValue, {
    grounding: "grounded",
    links,
    approvedCells: [cellPath],
  });
  const pendingRows = buildDurableEvidenceTable([pending]).rows;
  assert.equal(pendingRows.length, 2);
  assert.equal(pendingRows[0].Field, "items");
  assert.equal(pendingRows[0].Decision, "To check");
  assert.deepEqual(
    [pendingRows[1].Record, pendingRows[1].Field, pendingRows[1]["Extracted value"], pendingRows[1].Decision, pendingRows[1].Evidence, pendingRows[1]["Evidence anchors"], pendingRows[1].Note],
    [1, "items.1.observations.0.count", 42, "Approved", "Evidence linked", "a_p2_s9_r1_c1", "Individual cell approval."],
  );

  const wholeApproved = { ...pending, correction: { decision: { action: "APPROVED" as const } } };
  const approvedRows = buildDurableEvidenceTable([wholeApproved]).rows;
  assert.equal(approvedRows.length, 2);
  assert.equal(approvedRows[0].Decision, "Approved");
  assert.equal(approvedRows[1].Field, "items.1.observations.0.count");
  assert.equal(approvedRows[1].Decision, "Approved");

  const emptyCells = { ...pending, approvedCells: [] };
  assert.equal(buildDurableEvidenceTable([emptyCells]).rows.length, 1);

  // A cell the researcher edited: its own row says so with its value, and the field's reviewed value carries it.
  const cellEdited = { ...pending, approvedCells: [], editedCells: [{ path: cellPath, value: 40 }] };
  const editedRows = buildDurableEvidenceTable([cellEdited]).rows;
  assert.deepEqual(
    [editedRows[1].Field, editedRows[1]["Extracted value"], editedRows[1].Decision, editedRows[1]["Reviewed value"], editedRows[1].Evidence, editedRows[1]["Evidence anchors"], editedRows[1].Note],
    ["items.1.observations.0.count", 42, "Edited", 40, "No correction Evidence linked", null, "Individual cell edit."],
  );
  assert.match(String(editedRows[0]["Reviewed value"]), /"count":40/);
  assert.deepEqual((exportedValue(cellEdited) as typeof modelValue)[1].observations[0], { sample_id: "S1", count: 40 });
  // The parent's reviewed Evidence no longer names the passage that printed 42; its extracted anchors still do.
  assert.equal(editedRows[0]["Evidence anchors"], "a_p2_s9_r1_c0");
  assert.equal(editedRows[0]["Extracted evidence anchors"], "a_p2_s9_r1_c0, a_p2_s9_r1_c1");

  // A table whose only linked cell was edited has no Evidence for its reviewed value.
  const onlyLinked = buildDurableEvidenceTable([{ ...cellEdited, links: [links[1]!] }]).rows[0]!;
  assert.deepEqual([onlyLinked.Evidence, onlyLinked['Evidence anchors'], onlyLinked['Extracted evidence anchors']], ['No Evidence linked', null, 'a_p2_s9_r1_c1']);
  const editedParent = { ...pending, correction: { decision: { action: "EDITED" as const, value: [] } } };
  assert.equal(buildDurableEvidenceTable([editedParent]).rows.length, 1);

  const dotted: SchemaNode = { id: "d", name: "a.b", type: "array", children: [{ id: "n", name: "0", type: "integer" }] };
  const dottedValue = saved(0, dotted, [{ "0": 7 }], { approvedCells: [["records", 0, "a.b", 0, "0"]] });
  const exportCols = buildDurableExportTable([dottedValue], root).columns;
  const dottedEvidence = buildDurableEvidenceTable([dottedValue]).rows;
  assert.equal(dottedEvidence[1].Field, exportCols[0]);
});

test("exports both individual decisions beside a chosen reading and keeps the original anchors", () => {
  const node: SchemaNode = { id: "entry", name: "entry", type: "object", children: [year, finds] };
  const model = { year: null, finds: [{ name: "Ring", count: 2 }] };
  const row = ["records", 0, "entry", "finds", 0], name = [...row, "name"], count = [...row, "count"];
  const value = saved(0, node, model, {
    disagreement: [{ path: ["year"], alternatives: [1827, 1828].map(value => ({ value, segments: ["p1_s1"] })) }],
    correction: { decision: { action: "APPROVED", choices: [{ path: ["year"], value: 1827 }], value: { ...model, year: 1827 } } },
    approvedCells: [name], editedCells: [{ path: count, value: 3 }],
    links: [{ resultPath: name, evidenceAnchorId: "a_p1_s1" }, { resultPath: count, evidenceAnchorId: "a_p1_s2" }],
  });
  assert.deepEqual(exportedValue(value), { year: 1827, finds: [{ name: "Ring", count: 3 }] });
  const rows = buildDurableEvidenceTable([value]).rows;
  assert.deepEqual(rows.slice(1).map(row => [row.Field, row.Decision, row["Extracted value"], row["Reviewed value"],
    row["Evidence anchors"], row["Extracted evidence anchors"]]), [
    ["entry.finds.0.name", "Approved", "Ring", null, "a_p1_s1", "a_p1_s1"],
    ["entry.finds.0.count", "Edited", 2, 3, null, "a_p1_s2"],
  ]);
});

test("undecided and rejected readings retain extracted sources without receiving a reviewed anchor", () => {
  const prior = disputed(year);
  const links = [1827, 1828].map((alternativeValue, i) => ({
    evidenceAnchorId: "a_p1_s" + i, resultPath: prior.path, alternativeValue,
  }));
  const evidence: DurableExportValue["evidence"] = links.map((link, i) => ({
    anchorId: link.evidenceAnchorId, occurrenceIds: [],
    producer: { path: [...prior.path], segment: "p1_s" + i, page: 1, bbox_pt: null, verbatim: true,
      linked_by: "model", alternativeValue: link.alternativeValue,
      location: { raw: String(link.alternativeValue), spans: [{ segment: "p1_s" + i, start: 0, end: 4 }] } },
  }));
  for (const correction of [null, decided("PENDING").correction, decided("REJECTED").correction]) {
    const value: DurableExportValue = { ...prior, links, evidence, correction };
    assert.deepEqual(reviewedLinks(value), []);
    const [row] = buildDurableEvidenceTable([value]).rows;
    assert.equal(row["Evidence anchors"], null);
    assert.equal(row["Extracted evidence anchors"], "a_p1_s0, a_p1_s1");
    assert.equal(row.Evidence, "Not checked");
    const readings = buildDurableDisagreementsTable([value]).rows;
    assert.deepEqual(readings.map(reading => [reading.Value, reading.Evidence]), [
      [1827, "Source evidence linked"], [1828, "Source evidence linked"],
    ]);
  }
  const chosen = { ...prior, links, evidence, correction: {
    decision: { action: "APPROVED" as const, value: 1828, choices: [{ path: [], value: 1828 }] },
  }};
  assert.deepEqual(reviewedLinks(chosen), [links[1]]);
  assert.equal(buildDurableEvidenceTable([chosen]).rows[0]["Evidence anchors"], "a_p1_s1");
});

test("a composite distinguishes evidence for a sibling from evidence for the chosen reading", () => {
  const node: SchemaNode = { id: "entry", name: "entry", type: "object", children: [year, title] };
  const path = ["records", 0, "entry"];
  const yearPath = [...path, "year"], titlePath = [...path, "title"];
  const earlier = { resultPath: yearPath, evidenceAnchorId: "a_p1_s0", alternativeValue: 1827 };
  const sibling = { resultPath: titlePath, evidenceAnchorId: "a_p1_s1" };
  const prior = saved(0, node, { year: null, title: "Record" }, {
    links: [earlier, sibling],
    disagreement: [{ path: ["year"], alternatives: [1827, 1828].map(value => ({ value, segments: ["p1_s0"] })) }],
  });
  const approve = (choice: number): DurableExportValue => ({ ...prior, correction: { decision: {
    action: "APPROVED", choices: [{ path: ["year"], value: choice }], value: { title: "Record", year: choice },
  }}});
  for (const value of [prior, approve(1828)]) {
    assert.deepEqual(reviewedLinks(value), [sibling]);
    const [row] = buildDurableEvidenceTable([value]).rows;
    assert.equal(row["Evidence anchors"], sibling.evidenceAnchorId);
    assert.equal(row["Extracted evidence anchors"], "a_p1_s0, a_p1_s1");
    assert.equal(row.Evidence, "Source evidence for other parts only");
  }
  assert.equal(buildDurableEvidenceTable([approve(1827)]).rows[0].Evidence, "Source evidence linked");
  assert.deepEqual(reviewedLinks({ ...prior, ...decided("REJECTED") }), []);
});
