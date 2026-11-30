# U2 amendment 03 · 2026-11-30

**Status.** The product owner decided this after the first synthetic pilot and before any holdout inference: no
holdout cell has started, and no one has read the Danish cells or its review packet. REGISTRATION.md, AMENDMENT-01.md
and AMENDMENT-02.md stay byte-identical. Where they conflict with this file, this file governs.

## 1. Pilot signal and the candidate reader (v2)

The pilot ran both arms on the two registered synthetic families. Baseline: micro F1 0.99, 59/59 gold claims supported.
Candidate: micro F1 0, 0/59. The fields model read the right values and exact quotes, but the reader dropped every
reading: 51 for an origin it could not match, 10 for list shape. The calls themselves did not fail. The run showed
three defects in the reader, not in the method it tests:

- **Origin wording.** The instruction asked for "the printed origin label". NuExtract copies a verbatim string, and
  it copied the field name printed in the paper (for example "Document reference") instead of the passage tag.
- **Brackets.** The request heads each passage with `[p1_s4]`. When the model copied that tag, it kept the brackets,
  which the reader's lookup (`p1_s4`) did not accept.
- **List members.** For a list of scalars, the model returned each member's single alternative as an object, without
  the surrounding list of alternatives.

The fix, `article-candidates-v2`:
- the instruction names the bracketed tag as the origin and says a printed field name never is one;
- the reader accepts the tag with its brackets;
- the reader reads an object where it expects a list of alternatives as a list of one.

A reply whose origin is not a tag in the request is still rejected. The tests now include the reply shapes the pilot
recorded. Nothing else about either arm changes: the same roles, models, partitioning and the same resolve call.

The resolve call never ran in the v1 pilot, because the reader admitted no candidate. The v2 pilot is its first live
test. The pilot is therefore collected again under v2, in new output directories, before any holdout cell.
The v1 pilot and its receipts are kept.

## 2. A selected paper whose tables need OCR

The README says to stop the deciding run if preparation fails after selection. The native converter refused
`pone-0218326`: four of its tables (pages 8, 10, 11 and 18) have no readable embedded cells.

**Rule for this paper only.** Prepare it with production's own automatic route: `kei_exp.kie.stages.ocr.resolve` on
the full PDF, using the deployment's OCR model. That route keeps the native text and adds OCR for those table crops
only (`hybrid`).
- Both arms receive this one generation, as for every other paper.
- Its OCR server's image digest, model revision and launch arguments join the deployment receipt.
- The gold is unchanged. A value the OCR misses stays in the denominator.
- If `resolve` does not choose `hybrid`, or the hybrid conversion also fails, the deciding run stops as the README
  says.
- `compare.py` accepts a hybrid generation for this paper ID only.

Every claim about native PDFs now covers 11 of the 12 papers. The 12th uses production's hybrid route.

This rule is made before any holdout prediction exists. It does not change the draw. A paper is never replaced after
selection, because that would choose papers by how hard they are to process.

## 3. The Danish document collected under v1

The operator collected the Danish document under v1, after the pilot and before this amendment. Both cells
completed, and the packet has 6 rows.

- That run stays as collected. It is reviewed blind and scored under the v1 code (commit `8bf50abd`), and reported
  as v1.
- A separate v2 run of the same document is collected in its own directory. It is reported beside v1 and never
  replaces it.
- Both stay outside the M9 gate (AMENDMENT-01 section 3).

## 4. Model route

The evaluation relays accept only the evaluation stack's own containers. The operator therefore reaches the same
production model servers that the relays forward to, directly, through an SSH forward from the workstation. The
servers, models and pins are unchanged. The operator's endpoint record is kept with the deployment receipt.
