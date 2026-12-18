import type { CellValue, Table } from "./table.js";

const FORMULA_PREFIX = /^[\s\p{Cc}\p{Cf}]*[=+@-]/u;
const MAX_EXCEL_ROWS = 1_048_576;
const MAX_EXCEL_COLUMNS = 16_384;

/** Excel holds 32,767 characters in a cell; a longer value is cut with a note, never silently. */
export const EXCEL_CELL_LIMIT = 32_000;
export const EXCEL_TRUNCATION_SUFFIX = "… [cut: the full value is in FREE]";

/**
 * Keeps a formula-looking string (including NFKC and leading whitespace/control/format-character variants)
 * a string in Excel, Calc, and Sheets while preserving the author's original characters.
 */
export const protectFormula = (value: string): string =>
  FORMULA_PREFIX.test(value.normalize("NFKC")) ? `'${value}` : value;

/**
 * Protects spreadsheet column headers against formula interpretation and deterministically
 * disambiguates any protected header that collides with another column header (for example,
 * `＝total` and `'＝total` both protecting to `'＝total`).
 */
export function protectHeaders(columns: readonly string[]): string[] {
  const protectedNames = columns.map(protectFormula);
  const unchanged = new Set<string>();
  for (let index = 0; index < columns.length; index += 1) {
    if (protectedNames[index] === columns[index]) unchanged.add(protectedNames[index]!);
  }
  const reserved = new Set<string>([...columns, ...protectedNames]);
  const used = new Set<string>();
  return columns.map((raw, index) => {
    const safe = protectedNames[index]!;
    if (safe === raw) {
      used.add(safe);
      return safe;
    }
    let candidate = safe;
    if (unchanged.has(candidate) || used.has(candidate)) {
      for (let ordinal = 2; ; ordinal += 1) {
        candidate = `${safe} (${ordinal})`;
        if (!reserved.has(candidate) && !used.has(candidate)) break;
      }
    }
    used.add(candidate);
    return candidate;
  });
}

/** Truncates a string cell past Excel's safe character limit with a visible note. */
export const fitExcelCell = (value: CellValue): CellValue =>
  typeof value === "string" && value.length > EXCEL_CELL_LIMIT
    ? `${value.slice(0, EXCEL_CELL_LIMIT)}${EXCEL_TRUNCATION_SUFFIX}`
    : value;

/** Applies Excel's cell-length truncation across every cell in a table. */
export const fitExcelTable = (table: Table): Table => ({
  ...table,
  rows: table.rows.map((row) =>
    Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fitExcelCell(value)])),
  ),
});

/** Rejects a workbook that Excel cannot hold. The export never truncates. */
export function validateSpreadsheetDimensions(rowCount: number, columnCount: number): void {
  const totalRows = rowCount + 1;
  if (totalRows > MAX_EXCEL_ROWS) {
    throw new RangeError(
      `Excel holds at most ${MAX_EXCEL_ROWS.toLocaleString("en-US")} rows including the header; this export has ${totalRows.toLocaleString("en-US")}.`,
    );
  }
  if (columnCount > MAX_EXCEL_COLUMNS) {
    throw new RangeError(
      `Excel holds at most ${MAX_EXCEL_COLUMNS.toLocaleString("en-US")} columns; this export has ${columnCount.toLocaleString("en-US")}.`,
    );
  }
}
