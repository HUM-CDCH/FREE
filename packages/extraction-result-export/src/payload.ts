import type { SchemaNode } from "extraction/schema";
import { serializeCsv } from "./csv.js";
import {
  buildDurableDisagreementsTable,
  buildDurableEvidenceTable,
  buildIdentityTable,
  createFieldRegistry,
  DISAGREEMENTS_SHEET,
  durableRecords,
  EVIDENCE_SHEET,
  EXTRACTION_SHEET,
  unusedColumn,
  type DurableExportValue,
} from "./durable.js";
import { createExportFilename, type ExportFormat } from "./filename.js";
import { durableJsonResults, type JsonResults } from "./json.js";
import { fitExcelTable } from "./safety.js";
import {
  buildExportTable,
  deriveRowsRepresentOptions,
  ROOT_ROWS,
  type ExportChoices,
  type Table,
} from "./table.js";
import { createXlsxBlob, createXlsxBytes, XLSX_MIME_TYPE, type CompanionSheet } from "./xlsx.js";

export const CSV_MIME_TYPE = "text/csv;charset=utf-8" as const;
export const JSON_MIME_TYPE = "application/json" as const;
export const DEFAULT_EXPORT_CHOICES: ExportChoices = {
  rowsRepresent: ROOT_ROWS,
  otherRepeatedFields: "preserve",
};
export const MEMBERS_SHEET = "Members";

const SOURCE_DOCUMENT = "Source Document";
const SOURCE_DOCUMENT_ID = "Source Document ID";
const BATCH_EXTRACTION_ID = "Batch Extraction ID";
const utf8 = new TextEncoder();

/** A pure serialized export ready for a browser download or a native desktop file save. */
export interface ExportPayload {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mimeType: string;
}

/** Structural contract for one fixed durable cut, satisfied by both Web Studio and Desktop sidecar models. */
export interface DurableExportFixed {
  readonly state: {
    readonly extractionId: string;
    readonly strategy: string;
    readonly sourceRevisionId: string;
    readonly selection?: {
      readonly ordinal?: number | null;
      readonly schemaTree?: { readonly schemaNodes?: readonly SchemaNode[] } | null;
    } | null;
  };
  readonly page: {
    readonly status: string;
    readonly snapshotVersion: number;
    readonly feedbackVersion: number;
    readonly finalization: unknown;
    readonly review?: { readonly changed: boolean } | null;
    readonly reviewCounts: {
      readonly approved: number;
      readonly edited: number;
      readonly rejected: number;
      readonly toCheck: number;
    };
  };
}

/** One member of a batch export. */
export interface DurableBatchExportMember {
  readonly extractionId: string;
  readonly sourceDocumentId: string;
  readonly sourceDocumentName: string;
  readonly sourceRevisionId: string;
  readonly status?: string;
  readonly batchExtractionId?: string;
  readonly review?: { readonly snapshotVersion: number; readonly feedbackVersion: number };
}

/** One member paired with its fixed durable cut and values. */
export interface DurableBatchExportSnapshot {
  readonly fixed: DurableExportFixed;
  readonly values: readonly DurableExportValue[];
  readonly member: DurableBatchExportMember;
}

/** One Source Document's durable JSON export shape. */
export interface DurableJsonDocument extends JsonResults {
  readonly sourceDocument: string;
  readonly extractionId: string;
  readonly resultsVersion: number;
  readonly decisionsVersion: number;
  readonly reviewed: boolean;
}

const toneOf = (status: string): string =>
  status ? status.charAt(0) + status.slice(1).toLowerCase() : "";

const isReviewed = (page: DurableExportFixed["page"]): boolean =>
  Boolean(page.finalization) || Boolean(page.review && !page.review.changed);

/** Standard filename for one Extraction's fixed results cut. */
export const exportFilename = (
  sourceName: string,
  snapshotVersion: number,
  format: ExportFormat,
): string => createExportFilename(sourceName, format, `extraction-result-s${snapshotVersion}`);

/** Wraps an `ExportPayload` in a `Blob` for browser downloads. */
export function payloadToBlob(payload: Pick<ExportPayload, "bytes" | "mimeType">): Blob {
  return new Blob([new Uint8Array(payload.bytes)], { type: payload.mimeType });
}

/**
 * One Source Document's results as JSON, keeping the template's hierarchy (groups as objects, lists as lists)
 * together with what identifies the cut it was read from.
 */
export function durableJsonDocument(
  fixed: DurableExportFixed,
  values: readonly DurableExportValue[],
  sourceName: string,
): DurableJsonDocument {
  return {
    sourceDocument: sourceName,
    extractionId: fixed.state.extractionId,
    resultsVersion: fixed.page.snapshotVersion,
    decisionsVersion: fixed.page.feedbackVersion,
    reviewed: isReviewed(fixed.page),
    ...durableJsonResults(
      values,
      createFieldRegistry(values, fixed.state.selection?.schemaTree?.schemaNodes),
    ),
  };
}

/** The tables of one fixed cut: the research table, the compact Extraction identity, Evidence, and Disagreements. */
export function durableExportTables(
  fixed: DurableExportFixed,
  values: readonly DurableExportValue[],
  choices: ExportChoices,
  sourceName: string,
  exportedAt = new Date().toISOString(),
): { results: Table; extraction: Table; evidence: Table; disagreements: Table } {
  const registry = createFieldRegistry(values, fixed.state.selection?.schemaTree?.schemaNodes);
  const records = durableRecords(values, registry);
  const results = buildExportTable(
    registry.columns,
    records.map((record) => record.fields),
    choices,
  );
  const revisions = [...new Set(values.map((value) => value.schemaRevisionId))];
  const extraction = buildIdentityTable([
    ["Extraction ID", fixed.state.extractionId],
    ["Strategy", fixed.state.strategy],
    ["Source Document", sourceName],
    ["Source Representation Revision ID", fixed.state.sourceRevisionId],
    ["State", toneOf(fixed.page.status)],
    ["Results version", fixed.page.snapshotVersion],
    ["Decisions version", fixed.page.feedbackVersion],
    ["Review saved", isReviewed(fixed.page) ? "Yes" : "Not saved"],
    ["Current inputs version", fixed.state.selection?.ordinal ?? null],
    ["Producing Schema Revision IDs", revisions.join(", ") || "None"],
    ["Records", records.length],
    ["Fields", registry.schemaNodes.length],
    ["Values", values.length],
    ["Approved", fixed.page.reviewCounts.approved],
    ["Edited", fixed.page.reviewCounts.edited],
    ["Rejected", fixed.page.reviewCounts.rejected],
    ["To check", fixed.page.reviewCounts.toCheck],
    ...registry.ambiguous.map(
      ({ name, columns }) =>
        [`Field "${name}" produced under more than one type`, columns.join(", ")] as const,
    ),
    ["Rows represent", choices.rowsRepresent === ROOT_ROWS ? "Root result" : choices.rowsRepresent],
    [
      "Other repeated fields",
      choices.otherRepeatedFields === "preserve" ? "Preserved as indexed columns" : "Omitted",
    ],
    ["Record recall", "Unmeasured"],
    ["Exported at", exportedAt],
  ]);
  return {
    results,
    extraction,
    evidence: buildDurableEvidenceTable(values, registry),
    disagreements: buildDurableDisagreementsTable(values, registry),
  };
}

/**
 * Pure single-extraction export payload builder shared by Web Studio and Desktop.
 * CSV holds the research table alone; XLSX adds Extraction, Evidence, and Disagreements sheets with 32,000-char cell
 * truncation; JSON keeps nested template values.
 */
export async function buildDurableExportPayload(
  fixed: DurableExportFixed,
  values: readonly DurableExportValue[],
  format: ExportFormat,
  choices: ExportChoices = DEFAULT_EXPORT_CHOICES,
  sourceName = fixed.state.extractionId,
  exportedAt = new Date().toISOString(),
): Promise<ExportPayload> {
  const filename = exportFilename(sourceName, fixed.page.snapshotVersion, format);
  const blob = await buildDurableExportBlob(fixed, values, format, choices, sourceName, exportedAt);
  return { bytes: new Uint8Array(await blob.arrayBuffer()), filename, mimeType: blob.type };
}

export async function buildDurableExportBlob(
  fixed: DurableExportFixed,
  values: readonly DurableExportValue[],
  format: ExportFormat,
  choices: ExportChoices = DEFAULT_EXPORT_CHOICES,
  sourceName = fixed.state.extractionId,
  exportedAt = new Date().toISOString(),
): Promise<Blob> {
  if (format === "json") {
    const document = { ...durableJsonDocument(fixed, values, sourceName), exportedAt };
    return new Blob([JSON.stringify(document, null, 2)], { type: JSON_MIME_TYPE });
  }
  const tables = durableExportTables(fixed, values, choices, sourceName, exportedAt);
  if (format === "csv") {
    return new Blob([serializeCsv(tables.results)], { type: CSV_MIME_TYPE });
  }
  if (format === "xlsx") {
    return createXlsxBlob(fitExcelTable(tables.results), [
      { sheet: EXTRACTION_SHEET, table: fitExcelTable(tables.extraction) },
      { sheet: EVIDENCE_SHEET, table: fitExcelTable(tables.evidence) },
      { sheet: DISAGREEMENTS_SHEET, table: fitExcelTable(tables.disagreements) },
    ]);
  }
  throw new Error(`Unsupported export format: ${String(format)}`);
}

/**
 * Pure batch export payload builder shared by Web Studio and Desktop: one unified table across members,
 * with Source Document attribution columns and Members/Evidence/Disagreements companion sheets for XLSX.
 */
export async function buildDurableBatchExportPayload(
  batch: { readonly batchExtractionId: string; readonly name?: string },
  members: readonly DurableBatchExportMember[],
  snapshots: readonly DurableBatchExportSnapshot[],
  format: ExportFormat,
  choices: ExportChoices = DEFAULT_EXPORT_CHOICES,
  exportedAt = new Date().toISOString(),
): Promise<ExportPayload> {
  const filename = createExportFilename(
    batch.name ?? (batch.batchExtractionId || "batch"),
    format,
    "batch-extraction-results",
  );
  const blob = await buildDurableBatchExportBlob(batch, members, snapshots, format, choices, exportedAt);
  return { bytes: new Uint8Array(await blob.arrayBuffer()), filename, mimeType: blob.type };
}

/** The browser can download this Blob directly. Only the native writer needs its bytes. */
export async function buildDurableBatchExportBlob(
  batch: { readonly batchExtractionId: string },
  members: readonly DurableBatchExportMember[],
  snapshots: readonly DurableBatchExportSnapshot[],
  format: ExportFormat,
  choices: ExportChoices = DEFAULT_EXPORT_CHOICES,
  exportedAt = new Date().toISOString(),
): Promise<Blob> {
  if (format === "json") {
    const byId = new Map(snapshots.map((snapshot) => [snapshot.member.extractionId, snapshot]));
    const ordered: DurableBatchExportSnapshot[] = [];
    for (const member of members) {
      const saved = byId.get(member.extractionId);
      if (saved) {
        ordered.push(saved);
        byId.delete(member.extractionId);
      } else {
        ordered.push({
          member,
          values: [],
          fixed: {
            state: {
              extractionId: member.extractionId,
              strategy: "ARTICLE",
              sourceRevisionId: member.sourceRevisionId,
              selection: null,
            },
            page: {
              status: member.status ?? "",
              snapshotVersion: 0,
              feedbackVersion: 0,
              finalization: null,
              review: null,
              reviewCounts: { approved: 0, edited: 0, rejected: 0, toCheck: 0 },
            },
          },
        });
      }
    }
    for (const extra of byId.values()) ordered.push(extra);
    const documents = ordered.map(({ fixed, values, member }) => ({
      ...durableJsonDocument(fixed, values, member.sourceDocumentName),
      sourceDocumentId: member.sourceDocumentId,
      ...((member.batchExtractionId ?? batch.batchExtractionId)
        ? { batchExtractionId: member.batchExtractionId ?? batch.batchExtractionId }
        : {}),
    }));
    return new Blob([JSON.stringify({ exportedAt, documents }, null, 2)], { type: JSON_MIME_TYPE });
  }
  const registry = createFieldRegistry(
    snapshots.flatMap((snapshot) => snapshot.values),
    snapshots.flatMap((snapshot) => snapshot.fixed.state.selection?.schemaTree?.schemaNodes ?? []),
  );
  if (!deriveRowsRepresentOptions(registry.schemaNodes).some((option) => option.value === choices.rowsRepresent)) {
    throw new Error(
      "These saved results have no such list to give its own rows. Choose “Each record”, or another list.",
    );
  }
  const projected = snapshots.map((snapshot) => ({
    snapshot,
    records: durableRecords(snapshot.values, registry),
  }));
  const attribution: string[] = [];
  for (const base of [SOURCE_DOCUMENT, SOURCE_DOCUMENT_ID, BATCH_EXTRACTION_ID]) {
    attribution.push(
      unusedColumn(base, [...registry.columns.map((node) => node.name), ...attribution]),
    );
  }
  const [document, documentId, batchId] = attribution as [string, string, string];
  const records = projected.flatMap(({ snapshot, records: memberRecords }) =>
    memberRecords.map((record) => ({
      [document]: snapshot.member.sourceDocumentName,
      [documentId]: snapshot.member.sourceDocumentId,
      [batchId]: snapshot.member.batchExtractionId ?? batch.batchExtractionId,
      ...record.fields,
    })),
  );
  const results = buildExportTable(
    [...attribution.map((name) => ({ id: name, name, type: "string" as const })), ...registry.columns],
    records,
    choices,
  );
  if (format === "csv") {
    return new Blob([serializeCsv(results)], { type: CSV_MIME_TYPE });
  }
  if (format === "xlsx") {
    const membersTable: Table = {
      columns: [
        SOURCE_DOCUMENT,
        SOURCE_DOCUMENT_ID,
        "Extraction ID",
        "State",
        "Results version",
        "Decisions version",
        "Review saved",
        "Values",
        "Source Representation Revision ID",
      ],
      rows: members.map((member) => {
        const saved = snapshots.find((snapshot) => snapshot.member.extractionId === member.extractionId);
        return {
          [SOURCE_DOCUMENT]: member.sourceDocumentName,
          [SOURCE_DOCUMENT_ID]: member.sourceDocumentId,
          "Extraction ID": member.extractionId,
          State: toneOf(saved?.fixed.page.status ?? member.status ?? ""),
          "Results version": saved?.fixed.page.snapshotVersion ?? null,
          "Decisions version": saved?.fixed.page.feedbackVersion ?? null,
          "Review saved": saved ? (isReviewed(saved.fixed.page) ? "Yes" : "Not saved") : null,
          Values: saved?.values.length ?? null,
          "Source Representation Revision ID":
            saved?.fixed.state.sourceRevisionId ?? member.sourceRevisionId,
        };
      }),
    };
    const evidenceRows = snapshots.flatMap((snapshot) =>
      buildDurableEvidenceTable(snapshot.values, registry).rows.map((row) => ({
        [SOURCE_DOCUMENT]: snapshot.member.sourceDocumentName,
        ...row,
      })),
    );
    const evidence: Table = {
      columns: [SOURCE_DOCUMENT, ...buildDurableEvidenceTable([]).columns],
      rows: evidenceRows,
    };
    const disagreementRows = snapshots.flatMap((snapshot) =>
      buildDurableDisagreementsTable(snapshot.values, registry).rows.map((row) => ({
        [SOURCE_DOCUMENT]: snapshot.member.sourceDocumentName,
        ...row,
      })),
    );
    const disagreements: Table = {
      columns: [SOURCE_DOCUMENT, ...buildDurableDisagreementsTable([]).columns],
      rows: disagreementRows,
    };
    const companions: CompanionSheet[] = [
      { sheet: MEMBERS_SHEET, table: fitExcelTable(membersTable) },
      { sheet: EVIDENCE_SHEET, table: fitExcelTable(evidence) },
      { sheet: DISAGREEMENTS_SHEET, table: fitExcelTable(disagreements) },
    ];
    return createXlsxBlob(fitExcelTable(results), companions);
  }
  throw new Error(`Unsupported export format: ${String(format)}`);
}

/** Pure CSV/XLSX payload builder for comparison and other generic multi-sheet tables. */
export async function buildSpreadsheetPayload(options: {
  readonly primary: Table;
  readonly format: "csv" | "xlsx";
  readonly filename: string;
  readonly companions?: readonly CompanionSheet[];
  readonly primarySheet?: string;
}): Promise<ExportPayload> {
  if (options.format === "csv") {
    return {
      bytes: utf8.encode(serializeCsv(options.primary)),
      filename: options.filename,
      mimeType: CSV_MIME_TYPE,
    };
  }
  if (options.format === "xlsx") {
    const bytes = await createXlsxBytes(
      fitExcelTable(options.primary),
      (options.companions ?? []).map((companion) => ({
        sheet: companion.sheet,
        table: fitExcelTable(companion.table),
      })),
      options.primarySheet,
    );
    return { bytes, filename: options.filename, mimeType: XLSX_MIME_TYPE };
  }
  throw new Error(`Unsupported export format: ${String(options.format)}`);
}
