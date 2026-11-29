# 0044: A Catalog keeps its Value Disagreements

Date: 2026-11-29. Status: accepted, not yet implemented: it ships with the new Catalog method version
([#428](https://github.com/HUM-CDCH/FREE/issues/428), M9); amends [0018](0018-value-disagreements-stay-saved.md)
(Article only) and [0019](0019-article-parts-are-resolved-by-the-model.md) (resolution).

## Context

The product contract describes Value Disagreements for Article only; CONTEXT.md and the export treat them as generic.
A Catalog record read in several windows sends located scalars that differ to one arbitration call. When it chooses
none, fails or does not fit, every reading becomes a proposal with `competing_value`, the place stays empty and the
conflict is kept only as a `competitors_unresolved` issue and a diagnostics entry. Document-level fields of both
strategies leave a disagreeing scalar null with its conflict in diagnostics. Review never sees these readings as one
value to decide, and export cannot list them. It is also one reason publication still branches on the strategy.

## Decision

- **0018 holds for every Record Scope.** A place whose readings differ, and that resolution does not settle, is saved
  as a Value Disagreement in the value itself: the place empty, each distinct typed reading an alternative with where
  it was read, none picked, all marked not checked. This applies to Catalog record fields and to document-level
  fields under either strategy.
- **What arbitration leaves unsettled stays.** Catalog's arbitration still settles a place when it chooses a
  reading. When it answers NONE, fails or does not fit its budget, the place stays a Value Disagreement instead of
  proposals and a diagnostic. Unlike an Article (0019), where NONE settles the place as empty, a Catalog's NONE
  leaves it a Value Disagreement, so the researcher can tell two plausible readings from two wrong ones and reject
  both.
- **Review and export are unchanged.** Deciding, finalizing and exporting a Catalog Value Disagreement follow the
  same rules as an Article's (0018 and the review decisions after it).

## Consequences

- Publication and export no longer branch on the strategy for disagreements.
- A Catalog run that today ends with an empty field and a diagnostic will instead have a value to decide, so review
  takes more decisions and a JSON export can fail where it used to pass with a blank.
- Extractions already saved keep their snapshots; the change ships as a new Catalog method version, so older runs
  replay as before.
- Lists are unchanged: a disagreement is never inside a list (0018).
