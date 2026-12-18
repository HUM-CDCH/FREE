import assert from "node:assert/strict";
import { test } from "node:test";
import { createExportFilename } from "./filename.js";

test("uses the source name without its path and extension", () => {
  assert.equal(
    createExportFilename("C:\\uploads\\report.final.pdf", "xlsx"),
    "report.final-extraction-result.xlsx",
  );
});

test("removes Windows hazards, reserved names, and trailing dots", () => {
  assert.equal(
    createExportFilename('bad<>:"|?* name...pdf', "csv"),
    "bad------- name-extraction-result.csv",
  );
  assert.equal(createExportFilename("CON.pdf", "csv"), "_CON-extraction-result.csv");
  assert.equal(createExportFilename("...", "csv"), "result-extraction-result.csv");
});

test("stays within the Windows name limit", () => {
  assert.equal(createExportFilename(`${"a".repeat(300)}.pdf`, "xlsx").length, 255);
});

test("keeps a Unicode filename valid at the native save boundary and preserves the version", () => {
  for (const prefix of ["", "A"]) {
    const filename = createExportFilename(prefix + "📝".repeat(150), "xlsx", "extraction-result-s17");
    assert.ok(filename.length <= 255);
    assert.ok(filename.endsWith("-extraction-result-s17.xlsx"));
    assert.equal(Buffer.from(filename, "utf8").toString("utf8"), filename);
  }
});

test("strips paths and neutralizes markup-like filename characters", () => {
  const filename = createExportFilename(
    'C:\\private\\<img src=x onerror="credential-secret">.pdf',
    "xlsx",
  );

  assert.equal(
    filename,
    '-img src=x onerror=-credential-secret---extraction-result.xlsx',
  );
  assert.doesNotMatch(filename, /[<>:"/\\|?*]/u);
  assert.doesNotMatch(filename, /C:|private/u);
});
