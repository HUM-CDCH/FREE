# U2 amendment 04 · 2026-11-30

**Status.** Made under the product owner's AMENDMENT-03 decision to fix the candidate arm's software defects by a dated
amendment before any holdout inference. No holdout cell has started. REGISTRATION.md and AMENDMENT-01 to -03 stay
byte-identical. Where they conflict with this file, this file governs.

## Pilot signal and the candidate resolver (v3)

**The v2 pilot.** The v2 reader admitted all 72 readings. The resolve call then failed for every place. The reasoning
model returned the values themselves (for example `SUR-649800`) where the instruction asked for an offered candidate ID
(`C1`). The code accepts only IDs, so it took none of the 60 choices: 0/59 supported. The baseline again scored 0.99
F1 and 59/59.

**Cause.** The resolve reply schema let any string stand at a scalar. The shared system prefix tells the model to copy
values from the source as written, and the model followed it.

**The fix, `article-candidates-v3`.**
- In the resolve reply schema, each scalar is an enum of the candidate IDs offered for that field, plus null. The
  reasoning server enforces this schema through constrained decoding.
- The instruction adds that the answer is an ID such as C1, never the value itself.

Nothing else changes.

**Offline check.** The v2 pilot's recorded replies were replayed through v3, with no model call. Each literal value
was translated to the offered candidate at the same path. Every one of the 60 values was among the offered IDs.
Selection, evidence and scoring then ran end to end: F1 1.00 with 25/25 supported, and F1 0.99 with 34/34
supported. This tests the code past the resolver only; it is not a result.

## Runs

- The pilot is collected again under v3. The v1 and v2 pilots are kept as records.
- The separate Danish run of AMENDMENT-03 §3 uses the current version (v3), in its own directory, beside v1.
- AMENDMENT-03 §2 (`pone-0218326`) and §4 (model route) still apply.
