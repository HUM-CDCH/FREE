# U2 amendment 05 · 2026-11-30

**Status.** This applies the product owner's AMENDMENT-03 §2 decision to every selected paper in the same situation.
No holdout cell has started, and no holdout draft is sealed. REGISTRATION.md and AMENDMENT-01 to -04 stay
byte-identical. Where they conflict with this file, this file governs.

## Papers whose tables need OCR

AMENDMENT-03 §2 named one paper. The operator's preparation then stopped on a second, so a probe tried native
conversion of every selected paper not yet prepared. The probe ran on the CPU, called no model, and wrote to scratch
storage. Native conversion refused five of the 12, each for the same reason: a table has no readable embedded cells.

| Paper | Pages with such a table |
|---|---|
| `pone-0218326` | 8, 10, 11, 18 |
| `pone-0236961` | 34 |
| `pone-0248803` | 11, 12 |
| `pone-0254360` | 15 |
| `pone-0263823` | 6, 7, 8 |

The other seven convert natively and keep the native generation.

**Rule.** These five papers are prepared by AMENDMENT-03 §2: production's `ocr.resolve` on the full PDF with the
deployment's OCR model, an OCR receipt for each paper, the same generation for both arms and the gold unchanged. If
`resolve` does not choose `hybrid` for one of them, or its conversion fails, the deciding run stops. `compare.py`
accepts a hybrid generation for these five IDs only.

**Correction to AMENDMENT-03 §2.** Production's hybrid route OCRs every crop that `ocr.resolve` selects. That means
the tables without readable cells and also substantial artwork without text. It is not limited to the tables:
`pone-0218326` had 20 crops, of which 4 are those tables. This is the route FREE's users get, and it is used as is.

## What the result covers

- Seven of the 12 papers are native PDF generations. Five use production's hybrid route.
- Any claim the comparison makes covers PLOS archaeological isotope papers as FREE's automatic route prepares them,
  not native text layers only.
- Both arms always read the same generation, so the paired design is unchanged.
