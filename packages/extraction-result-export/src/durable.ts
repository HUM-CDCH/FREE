import type { SchemaNode } from "extraction/schema";
import type { DurableValue } from "extraction/durable-contract";
import { filledIn, originPages, partName, reviewedValue } from "extraction/value-disagreement";
import { buildExportTable, formatExportPath, type CellValue, type ExportChoices, type Table } from "./table.js";

/**
 * One saved value of a durable Extraction, as its fixed result page projects it: one top-level schema field of one
 * record, with the node that produced it and the researcher's compatible decision on it. Only the fields the export
 * reads are declared here; a page value carries more (Evidence, lineage, identities), which the export leaves alone.
 */
export interface DurableExportValue {
  readonly id: string;
  readonly recordId: string;
  readonly path: readonly (string | number)[];
  readonly node: SchemaNode;
  readonly schemaRevisionId: string;
  readonly modelValue: unknown;
  readonly processing: "saved" | "absent" | "unprocessed" | "failed";
  readonly grounding: "grounded" | "ungrounded" | "provisional";
  readonly lineage?: readonly string[];
  readonly links?: readonly { readonly evidenceAnchorId: string; readonly resultPath?: readonly (string | number)[] }[];
  readonly disagreement?: DurableValue["disagreement"];
  readonly approvedCells?: readonly (readonly (string | number)[])[];
  readonly editedCells?: readonly { readonly path: readonly (string | number)[]; readonly value: string | number | boolean }[];
  readonly correction?: {
    readonly decision: {
      readonly action: "APPROVED" | "EDITED" | "REJECTED" | "PENDING";
      readonly value?: unknown;
      readonly choices?: readonly unknown[];
      readonly evidence?: readonly {
        readonly anchorId: string;
        readonly occurrenceIds: readonly string[];
      }[];
    };
  } | null;
  /** A saved correction that no longer fits this value's producing type: shown, never applied. */
  readonly historicalCorrection?: unknown;
}

export const DOCUMENT_RECORD = "Document";
export const EXTRACTION_SHEET = "Extraction";
export const EVIDENCE_SHEET = "Evidence";
export const DISAGREEMENTS_SHEET = "Disagreements";

/** The value a researcher sees and exports: the edit when edited (a missing value filled in included), nothing when
 *  rejected or never saved. */
export function exportedValue(value: DurableExportValue): unknown {
  if (filledIn(value)) return reviewedValue(value);
  if (value.processing !== "saved") return undefined;
  if (value.correction?.decision.action === "REJECTED") return null;
  return reviewedValue(value);
}

/** The shape of a field's producing type, without ids or descriptions: two revisions that declare the same shape share a column. */
function typeShape(node: SchemaNode): unknown {
  return [node.type, node.itemType ?? null, node.children?.map((child) => [child.name, typeShape(child)]) ?? null];
}

/** Words for a producing type, used to tell apart columns of one name produced under different types. */
export function typeWords(node: SchemaNode): string {
  if (node.type === "array") return node.children ? "list of objects" : `list of ${node.itemType}`;
  return node.type;
}

/**
 * The fields of one export: matching declarations first, then other producing nodes in first-appearance order,
 * keyed by name and type shape.
 * A name produced under two different types keeps the first as the plain column and names the others by their type
 * (`year (string)`), so neither is dropped or silently merged. One registry may span a batch's members.
 */
export interface FieldRegistry {
  /** The column node for a producing node: the node itself, or a copy renamed to tell its type apart. */
  column(node: SchemaNode): SchemaNode;
  /** The nodes in column order. */
  readonly schemaNodes: readonly SchemaNode[];
  readonly columns: readonly SchemaNode[];
  review(column: SchemaNode): { review: string; alternatives: string } | undefined;
  /** Names produced under more than one type, with the column each type got. */
  readonly ambiguous: readonly { readonly name: string; readonly columns: readonly string[] }[];
}

const fieldKey = (node: SchemaNode): string => JSON.stringify([node.name, typeShape(node)]);

export function isRetiredNativePlaceholder(value: { readonly lineage?: readonly string[] }): boolean {
  return Array.isArray(value.lineage) && value.lineage.includes("native-empty-reconciled");
}

export function createFieldRegistry(values: readonly DurableExportValue[] = [], declared: readonly SchemaNode[] = []): FieldRegistry {
  const activeValues = values.filter((value) => !isRetiredNativePlaceholder(value));
  const byShape = new Map<string, SchemaNode>();
  const byName = new Map<string, SchemaNode[]>();
  const nodes: SchemaNode[] = [];
  const reservedNames = new Set(activeValues.map(value => value.node.name));
  const reviews = new Map<string, { review: string; alternatives: string }>();
  const registry: FieldRegistry = {
    column(node) {
      const key = fieldKey(node);
      const known = byShape.get(key);
      if (known) return known;
      const siblings = byName.get(node.name) ?? [];
      let column: SchemaNode = node;
      if (siblings.length > 0 || nodes.some(each => each.name === node.name)) {
        let name = `${node.name} (${typeWords(node)})`;
        for (let ordinal = 2; reservedNames.has(name) || nodes.some((each) => each.name === name); ordinal += 1)
          name = `${node.name} (${typeWords(node)}, ${ordinal})`;
        column = { ...node, name } as SchemaNode;
      }
      byShape.set(key, column);
      byName.set(node.name, [...siblings, column]);
      nodes.push(column);
      return column;
    },
    get schemaNodes() { return nodes; },
    get columns() { return nodes.flatMap(node => {
      const review = reviews.get(node.name);
      return review ? [node, ...Object.values(review).map(name => ({ id: name, name, type: "string" as const }))] : [node];
    }); },
    review(column) { return reviews.get(column.name); },
    get ambiguous() {
      return [...byName].filter(([, columns]) => columns.length > 1)
        .map(([name, columns]) => ({ name, columns: columns.map((column) => column.name) }));
    },
  };
  // Declarations only order matching saved fields. An adopted schema must never rename or retype older values.
  const producing = new Map(activeValues.map(value => [fieldKey(value.node), value.node]));
  for (const node of declared) {
    const own = producing.get(fieldKey(node));
    if (own) registry.column(own);
  }
  for (const value of activeValues) registry.column(value.node);
  const disputed = new Set(activeValues.filter(value => value.disagreement).map(value => registry.column(value.node).name));
  const names = nodes.map(node => node.name);
  for (const node of nodes) if (disputed.has(node.name)) {
    const review = unusedColumn(`${node.name} (review)`, names); names.push(review);
    const alternatives = unusedColumn(`${node.name} (alternatives)`, names); names.push(alternatives);
    reviews.set(node.name, { review, alternatives });
  }
  return registry;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const scalarCell = (value: unknown): CellValue =>
  value === undefined || value === null || typeof value === "string" || typeof value === "boolean" ? value ?? null
    : typeof value === "number" && Number.isFinite(value) ? value
      : typeof value === "number" ? String(value) : JSON.stringify(value);

/** Fits a saved value to its producing node so the schema-led projection never drops it: a composite value at a
 *  scalar node becomes its JSON text; a lone item at a list node becomes a one-item list. */
export function conform(node: SchemaNode, value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (node.type === "object")
    return isObject(value) ? Object.fromEntries(node.children.map((child) => [child.name, conform(child, value[child.name])])) : { [node.children[0]?.name ?? ""]: scalarCell(value) };
  if (node.type === "array") {
    const items = Array.isArray(value) ? value : [value];
    if (node.children) {
      const children = node.children;
      return items.map((item) => conform({ id: node.id, name: node.name, type: "object", children }, item));
    }
    return items.map(scalarCell);
  }
  return scalarCell(value);
}

/** One record of a durable result: its fields by column name, and where it stands among the records. */
export interface DurableRecord {
  readonly recordId: string;
  /** The record's ordinal among those the run found (0-based), or null for the document itself. */
  readonly ordinal: number | null;
  readonly fields: Readonly<Record<string, unknown>>;
}

/**
 * The records a fixed result page holds, one object per record with its fields under their column names (each
 * schema field once, document-level fields repeated on every record), in the order the run found the records.
 */
export function durableRecords(values: readonly DurableExportValue[], registry: FieldRegistry = createFieldRegistry(values)): DurableRecord[] {
  const shared: Record<string, unknown> = Object.create(null);
  const records = new Map<string, { ordinal: number | null; fields: Record<string, unknown> }>();
  for (const value of values) {
    if (isRetiredNativePlaceholder(value)) continue;
    const node = registry.column(value.node);
    const column = node.name;
    const review = registry.review(node);
    const exported = exportedValue(value);
    const cell = exported === undefined ? undefined : conform(value.node, exported);
    const fields: Record<string, unknown> = Object.create(null);
    if (cell !== undefined) fields[column] = cell;
    if (review) {
      fields[review.review] = decisionWords(value);
      fields[review.alternatives] = value.disagreement ? JSON.stringify(value.disagreement.map(entry => ({
        part: partName(value.node, entry.path), values: entry.alternatives.map(a => a.value),
      }))) : null;
    }
    if (value.node.valueSource) { Object.assign(shared,fields); continue; }
    let record = records.get(value.recordId);
    if (!record) {
      record = { ordinal: typeof value.path[1] === "number" ? value.path[1] : null, fields: Object.create(null) };
      records.set(value.recordId, record);
    }
    Object.assign(record.fields,fields);
  }
  if (records.size === 0)
    return Object.keys(shared).length > 0 ? [{ recordId: DOCUMENT_RECORD, ordinal: null, fields: shared }] : [];
  return [...records].map(([recordId, record]) => ({ recordId, ordinal: record.ordinal, fields: { ...shared, ...record.fields } }))
    .sort((left, right) => (left.ordinal ?? Number.MAX_SAFE_INTEGER) - (right.ordinal ?? Number.MAX_SAFE_INTEGER));
}

/** The fields a fixed result page declares, for the Rows represent choices before any table is built. */
export function durableSchemaNodes(values: readonly DurableExportValue[], declared: readonly SchemaNode[] = []): readonly SchemaNode[] {
  return createFieldRegistry(values, declared).schemaNodes;
}

/** The ordinary research table of one fixed result page: schema fields as columns, one row per record (or per
 *  selected repeated object), the researcher's edits applied and rejected values left empty. */
export function buildDurableExportTable(values: readonly DurableExportValue[], choices: ExportChoices, declared: readonly SchemaNode[] = []): Table {
  const registry = createFieldRegistry(values, declared);
  const records = durableRecords(values, registry);
  return buildExportTable(registry.columns, records.map((record) => record.fields), choices);
}

export const decisionWords = (value: DurableExportValue): string => {
  if (filledIn(value)) return "Filled in";
  if (value.processing !== "saved") return value.processing === "absent" ? "No value" : value.processing === "failed" ? "Failed" : "Not read";
  switch (value.correction?.decision.action) {
    case "APPROVED": return value.disagreement ? "Chosen" : "Approved";
    case "EDITED": return "Edited";
    case "REJECTED": return "Rejected";
    default: return value.disagreement ? "Readings differ" : "To check";
  }
};

const evidenceWords = (value: DurableExportValue): string => {
  if (value.correction?.decision.action === "EDITED") {
    return value.correction.decision.evidence?.length
      ? "Correction Evidence linked" : "No correction Evidence linked";
  }
  if (value.disagreement) return "Not checked";
  const edited = value.editedCells?.map(edit => edit.path) ?? [];
  if (value.links?.some(link => !edited.some(path => link.resultPath !== undefined && samePath(link.resultPath, path)))) return "Evidence linked";
  return value.grounding === "provisional" ? "Evidence still being checked" : "No Evidence linked";
};

/** Generated review and attribution columns move aside for genuine schema fields. */
export function unusedColumn(base: string, columns: readonly string[]): string {
  let column = base;
  for (let ordinal = 2; columns.includes(column); ordinal += 1) column = `${base} (${ordinal})`;
  return column;
}

export function buildDurableDisagreementsTable(values: readonly DurableExportValue[], registry: FieldRegistry = createFieldRegistry(values)): Table {
  const activeValues = values.filter((value) => !isRetiredNativePlaceholder(value));
  const ordinals = new Map(durableRecords(activeValues,registry).map(record=>[record.recordId,record.ordinal]));
  return {columns:["Record","Field","Part","Value","Read in","Evidence","Review"], rows:activeValues.flatMap(value=> {
    const ordinal=value.node.valueSource?null:ordinals.get(value.recordId)??null;
    return value.disagreement?.flatMap(entry=>entry.alternatives.map(alternative=>({
      Record:ordinal===null?DOCUMENT_RECORD:ordinal+1, Field:registry.column(value.node).name,
      Part:partName(value.node,entry.path), Value:scalarCell(alternative.value), "Read in":originPages(alternative.segments),
      Evidence:"Not checked", Review:decisionWords(value),
    })))??[];
  })};
}

const samePath = (left: readonly (string | number)[], right: readonly (string | number)[]) =>
  left.length === right.length && left.every((step, index) => step === right[index]);

const valueAtPath = (root: unknown, relative: readonly (string | number)[]): unknown => {
  let current = root;
  for (const step of relative) {
    if (typeof step === "number") {
      if (!Array.isArray(current) || step < 0 || step >= current.length) return null;
      current = current[step];
    } else {
      if (!isObject(current) || !Object.hasOwn(current, step)) return null;
      current = current[step];
    }
  }
  return current ?? null;
};

/** The compact Evidence sheet: one row per saved field with its extracted value, decision, reviewed value, Evidence
 *  status and anchors, plus rows for any individually approved or edited table cells so a workbook preserves them. */
export function buildDurableEvidenceTable(values: readonly DurableExportValue[], registry: FieldRegistry = createFieldRegistry(values)): Table {
  const activeValues = values.filter((value) => !isRetiredNativePlaceholder(value));
  const ordinals = new Map(durableRecords(activeValues, registry).map((record) => [record.recordId, record.ordinal]));
  return {
    columns: ["Record", "Field", "Extracted value", "Decision", "Reviewed value", "Evidence",
      "Evidence anchors", "Schema revision", "Note",
      "Extracted evidence anchors", "Correction evidence occurrences"],
    rows: activeValues.flatMap((value) => {
      const ordinal = value.node.valueSource ? null : ordinals.get(value.recordId) ?? null;
      const record = ordinal === null ? DOCUMENT_RECORD : ordinal + 1;
      const field = registry.column(value.node).name;
      const extractedAnchors = value.links?.map(link => link.evidenceAnchorId).join(", ") || null;
      const decision = value.correction?.decision;
      const correctionEvidence = decision?.evidence ?? [];
      // A passage that printed a cell the researcher edited supports the extracted value only, never the reviewed one.
      const editedPaths = value.editedCells?.map(edit => edit.path) ?? [];
      const anchors = decision?.action === "EDITED"
        ? correctionEvidence.map(evidence => evidence.anchorId).join(", ") || null
        : value.links?.filter(link => !editedPaths.some(path => link.resultPath !== undefined && samePath(link.resultPath, path)))
          .map(link => link.evidenceAnchorId).join(", ") || null;
      const rows: Record<string, CellValue>[] = [{
        Record: record,
        Field: field,
        "Extracted value": value.processing === "saved" ? scalarCell(value.modelValue) : null,
        Decision: decisionWords(value),
        "Reviewed value": scalarCell(value.editedCells?.length ? reviewedValue(value) : reviewedValue(value, null)),
        Evidence: evidenceWords(value),
        "Evidence anchors": anchors,
        "Schema revision": value.schemaRevisionId,
        Note: value.historicalCorrection ? "An earlier correction does not fit this value; it stays saved and is not applied." : null,
        "Extracted evidence anchors": extractedAnchors,
        "Correction evidence occurrences": correctionEvidence.length
          ? JSON.stringify(correctionEvidence) : null,
      }];
      if (value.processing === "saved" && decision?.action !== "EDITED" && decision?.action !== "REJECTED") {
        for (const { path: cellPath, edit } of [...(value.approvedCells ?? []).map(path => ({ path, edit: undefined })),
          ...(value.editedCells ?? []).map(edit => ({ path: edit.path, edit }))]) {
          if (cellPath.length <= value.path.length || !value.path.every((step, index) => cellPath[index] === step)) continue;
          const relative = cellPath.slice(value.path.length);
          const cellLinks = value.links?.filter((link) => link.resultPath !== undefined && samePath(link.resultPath, cellPath)) ?? [];
          const cellAnchors = cellLinks.map((link) => link.evidenceAnchorId).join(", ") || null;
          rows.push({
            Record: record,
            Field: formatExportPath(field, relative),
            "Extracted value": scalarCell(valueAtPath(value.modelValue, relative)),
            Decision: edit ? "Edited" : "Approved",
            "Reviewed value": edit ? scalarCell(edit.value) : null,
            Evidence: edit ? "No correction Evidence linked"
              : cellLinks.length ? "Evidence linked" : value.grounding === "provisional" ? "Evidence still being checked" : "No Evidence linked",
            "Evidence anchors": edit ? null : cellAnchors,
            "Schema revision": value.schemaRevisionId,
            Note: edit ? "Individual cell edit." : "Individual cell approval.",
            "Extracted evidence anchors": cellAnchors,
            "Correction evidence occurrences": null,
          });
        }
      }
      return rows;
    }),
  };
}

/** The Extraction sheet: one Item/Value row per identity entry, in the given order. */
export function buildIdentityTable(identity: readonly (readonly [string, CellValue])[]): Table {
  return { columns: ["Item", "Value"], rows: identity.map(([item, value]) => ({ Item: item, Value: value })) };
}
