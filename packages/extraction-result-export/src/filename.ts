const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WINDOWS_ILLEGAL = /[<>:"/\\|?*]|\p{Cc}/gu;
const MAX_NAME_LENGTH = 255;

export type ExportFormat = "csv" | "xlsx" | "json";

/** Builds `<source-name>-<suffix>.<format>` as a Windows-safe name. */
export function createExportFilename(
  sourceName: string,
  format: ExportFormat,
  kind = "extraction-result",
): string {
  const leaf = sourceName.split(/[\\/]/).at(-1) ?? "";
  let name = leaf
    .replace(/\.[^.]+$/, "")
    .replace(WINDOWS_ILLEGAL, "-")
    .replace(/\s+/g, " ")
    .replace(/[ .]+$/g, "")
    .trim();

  if (WINDOWS_RESERVED.test(name)) name = `_${name}`;
  if (name.length === 0) name = "result";

  const suffix = `-${kind}.${format}`;
  // A UTF-16 cut through a surrogate pair would not be a valid native filename.
  const stem = name.slice(0, MAX_NAME_LENGTH - suffix.length).replace(/[\uD800-\uDBFF]$/u, "");
  return `${stem.replace(/[ .]+$/g, "")}${suffix}`;
}
