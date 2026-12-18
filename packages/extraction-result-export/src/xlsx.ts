import type { Feature, SheetData } from "write-excel-file/universal";
import { protectFormula, protectHeaders, validateSpreadsheetDimensions } from "./safety.js";
import type { CellValue, Table } from "./table.js";

const protectCell = (value: CellValue): CellValue =>
  typeof value === "string" ? protectFormula(value) : value;

const sheetData = (table: Table): SheetData => [
  protectHeaders(table.columns).map((column) => ({ value: column, fontWeight: "bold" })),
  ...table.rows.map((row) =>
    table.columns.map((column) => protectCell(row[column] ?? null)),
  ),
];

export const XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" as const;

/** A sheet after Results, such as durable Producing inputs, Calls, or Corrections history. */
export interface CompanionSheet {
  readonly sheet: string;
  readonly table: Table;
}

/** The primary sheet (default "Results"), then each companion with rows, in order; companions leave the primary sheet as it was. */
export async function createXlsxBlob(
  table: Table,
  companions: readonly CompanionSheet[] = [],
  primarySheet = "Results",
): Promise<Blob> {
  validateSpreadsheetDimensions(table.rows.length, table.columns.length);
  const sheets = companions.filter((companion) => companion.table.rows.length > 0);
  for (const { table: companion } of sheets)
    validateSpreadsheetDimensions(companion.rows.length, companion.columns.length);

  const data = sheetData(table);
  const options = {
    features:
      table.columns.length === 0
        ? []
        : [autoFilter(table.columns.length, table.rows.length + 1)],
  };
  // Loaded here, so a CSV export never pays for the workbook writer.
  const { default: writeXlsxFile } = await import("write-excel-file/universal");
  return (sheets.length > 0
    ? writeXlsxFile([
        { data, sheet: primarySheet, stickyRowsCount: 1 },
        ...sheets.map((companion) => ({ data: sheetData(companion.table), sheet: companion.sheet, stickyRowsCount: 1 })),
      ], options)
    : writeXlsxFile(data, { sheet: primarySheet, stickyRowsCount: 1 }, options)
  ).toBlob();
}

/** Builds an XLSX workbook as raw bytes, usable from both browsers and Node without DOM APIs. */
export async function createXlsxBytes(
  table: Table,
  companions: readonly CompanionSheet[] = [],
  primarySheet = "Results",
): Promise<Uint8Array> {
  const blob = await createXlsxBlob(table, companions, primarySheet);
  return new Uint8Array(await blob.arrayBuffer());
}

/** `write-excel-file` writes no filter, so this hook adds the element the sheet needs. */
function autoFilter(columnCount: number, rowCount: number): Feature<Blob> {
  const reference = `A1:${columnName(columnCount)}${rowCount}`;
  return {
    files: {
      transform: {
        "xl/worksheets/sheet{id}.xml": {
          // `<autoFilter/>` must follow `<sheetData/>` to keep the worksheet element order.
          // The Results sheet's alone: a companion sheet carries no filter.
          transform: (xml, _options, { sheetIndex }) =>
            sheetIndex === 0 ? xml.replace("</sheetData>", `</sheetData><autoFilter ref="${reference}"/>`) : xml,
        },
      },
    },
  };
}

function columnName(count: number): string {
  let index = count;
  let name = "";
  while (index > 0) {
    index--;
    name = String.fromCharCode(65 + (index % 26)) + name;
    index = Math.floor(index / 26);
  }
  return name;
}
