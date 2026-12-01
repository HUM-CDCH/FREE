# 0044: A Catalog keeps its Value Disagreements

Date: 2026-11-29. Status: accepted for M9, pending implementation for both strategies
([#428](https://github.com/HUM-CDCH/FREE/issues/428)). Amends [0018](0018-value-disagreements-stay-saved.md)
and [0019](0019-article-parts-are-resolved-by-the-model.md).

## Context

Catalog sends competing accepted readings of a record scalar to arbitration. If it cannot choose, the readings
become proposals. Arbitration groups numbers by JSON spelling, but retention compares their values. It can
therefore report an unresolved contest for `1` and `1.0` and then publish `1`. Several distinct proposals can
also leave a place empty without ever entering arbitration. Both strategies assemble document-level fields
separately and keep scalar conflicts there in diagnostics. The model-reply decoder can also round distinct
decimals such as `0.1000000000000000001` and `0.1000000000000000002` to the same float before assembly.

Article review already exposes a precision limit. JavaScript decodes the saved integers `9007199254740992` and
`9007199254740993` as the same number. Studio submits that number, and the server takes the first matching
alternative. The saved decision cannot tell us which reading the researcher meant.

## Decision

- **A contest needs two distinct readings of the same scalar.** For Catalog records, use only the typed,
  located readings accepted into arbitration. For document-level fields under either strategy, use the
  non-null, correctly typed readings of that place across contexts and keep the segments each was read in.
  Preserve numeric tokens losslessly from model-reply decoding through Field type checks, assembly, comparison
  and publication.
  Use PostgreSQL `jsonb` scalar equality in arbitration, retention and publication. Thus `1` and `1.0` are one
  reading with both locations and cannot by themselves form a contest. If a Catalog record has only the
  proposals `"42"` and `"43"`, the place stays empty. Disagreements never descend into lists.
- **Save what resolution leaves unsettled.** A Catalog arbitration choice still fills the place. On NONE,
  failure or a request that does not fit, save the contest as a Value Disagreement. An unresolved document-field
  contest is saved the same way. The place holds null and every alternative is marked not checked. Article
  record resolution keeps 0019's meaning of NONE: the model settled the place as empty.
- **Choose by identity.** For both strategies Studio must show each exact saved reading and submit its
  alternative's identity within the named snapshot, value and path. The server checks that identity there
  and saves the exact typed choice. Binding a decision to a later snapshot compares the exact value and sets
  of readings under 0018, independent of order or additional segments. A legacy decision whose choice is
  ambiguous stays in history and cannot approve a later snapshot by inference.
- **Keep the original Finalized Review readable.** If the exact choice cannot be recovered, “Latest reviewed”
  and exports of that pair must show the saved decision value, even if it matches none of the exact stored
  alternatives. Both must list the alternatives without marking a winner and flag the value as possibly
  rounded. Only a new decision and finalization can establish an exact reviewed choice.
- **Export from the saved readings.** In single and batch JSON an undecided place is null. Its disagreement
  entry gives the review status, typed alternatives and where each was read. A path that cannot be resolved
  against the producing schema fails export. JSON must emit exact numeric tokens for the choice and its
  alternatives, and CSV must write their exact digits. This requires a lossless path to both serializers.

## Consequences

- Export already uses the same rule for both strategies. Publication must now carry eligible conflicts all
  the way to review, including the segments from document assembly even when a Catalog has no records.
  A review digest that rounds these readings cannot bind an exact choice. Its replacement needs the
  versioned migration and the numeric form defined in [0047](0047-saved-json-has-one-contract.md).
- The defaults 11 to 12 migration preserved Catalog snapshots but moved Resume and Retry to 12. This change
  requires executable versions of both the old and new disagreement rules for Catalog and Article. Pin the
  behaviour on each Producing Input Selection before rollout. Existing selections use the pre-change rules
  on Resume and Retry, including for document fields. New selections pin the new rules. Saved snapshots stay
  as published.

## Open question

When a choice or a listed alternative exceeds the precision of an XLSX numeric cell, should FREE refuse
that workbook and direct the researcher to exact JSON, or write the exact digits as text and make an
exception to the typed-column contract? Rounding would change the reading.
