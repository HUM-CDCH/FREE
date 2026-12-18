import { protectFormula, protectHeaders } from "./safety.js";
import type { CellValue, Table } from "./table.js";

function csvText(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvCell(value: CellValue): string {
  const text =
    value === null ? "" : typeof value === "string" ? protectFormula(value) : String(value);
  return csvText(text);
}

export function serializeCsv(table: Table): string {
  return [
    protectHeaders(table.columns).map(csvText).join(","),
    ...table.rows.map((row) => table.columns.map((column) => csvCell(row[column] ?? null)).join(",")),
  ].join("\r\n");
}
