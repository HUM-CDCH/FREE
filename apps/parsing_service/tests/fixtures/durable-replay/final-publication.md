# Atomic final publication

The references at `1d42c3c8` captured a sequence of final value publications followed by a completion proof. Commit `617050e0` writes those values, the run diagnostics and the proof in one snapshot. The table compares every old row with the replay on the merged code at `15f70f2a`. The live rows match byte for byte at the same versions.

| Case | Identical live rows | Old rows combined, in order | New final row | Retained values | Final row SHA-256 prefix¹ |
| --- | --- | --- | --- | ---: | --- |
| native-report | v1–2 | v3 document, v4 proof | v3 | 3 | `9c58f33e0368b3bf`³ |
| article-small | v1–2 | v3 document, v4 proof | v3 | 4 | `131959e729f61f65`³ |
| article-long | v1–2 | v3 document, v4 proof | v3 | 4 | `a8618f290c240cdf`³ |
| catalog-cross-page | v1–4 | v5 document fields, v6–8 one row per record, v9 proof | v5 | 21 | `9351d53a624ec59c`⁴ |
| long-contradiction | v1–2 | v3 document, v4 proof | v3 | 4 | `720002099b98294d`³ |
| scan | v1–5 | v6 document fields, v7–10 one row per record, v11 proof | v6 | 27 | `d23c6267969d2d7b`² |

¹ Hash of the complete PostgreSQL row including its trailing LF, obtainable with `gzip -dc reference/snapshots.jsonl.gz | tail -n 1 | sha256sum` from the case directory.

² Replayed again on 2026-12-02 for unified Catalog entry version 9 (a kept proposal whose located quote does not print its value links that quote as supporting Evidence). The comparison below used the earlier final rows, `f95db42eacd0762d` and `e7096525f854fe9d`. In each Catalog case the new final row differs from the earlier one in `execution.entry_version` and in the six digests and the row identifier computed over it; no value and no Evidence link differs, since neither capture keeps such a proposal. One plan of the SQL history differs in the same version, its digest and its stage name. The live rows, the tape, the durable steps, the cuts and every export keep their bytes.

³ Replayed on 2026-12-02 for Article version 23 and on 2026-12-26 for version 24. All four Article cases read one complete context and ask no arbitration question. Each time their final rows change only the Article version, its fingerprint, the publication and snapshot digests, and the snapshot ID. Every live row, saved value, Evidence link, SQL history, cut and export retains its bytes. The version 23 final rows were, in table order, `1598bd111d7270cd`, `8f4b2eb944601401`, `06b74fa2845ac39d` and `84cc598cb5bb2ca2`.

⁴ Replayed again on 2026-12-07 for issue #488 (multi-occurrence value boxes and occurrence-identity metadata). `records[0].record_id` (`"OBJ-917241-001"`) adds `alternative_boxes_pt` for its second occurrence on segment `p3_s1` across snapshots v1–v5, carrying `occurrence: 1` and canonical `spans: [{"segment": "p3_s1", "start": 23, "end": 37}]` alongside `boxes_pt` (and in v5 `coverage.diagnostics.evidence[0]`), updating the derived `coverage.publicationDigest`, `digest`, and `id` digests/UUIDs (changing the final row SHA-256 prefix from `ffbaa0aed60c776f`² via `6e9881cfab03c5af` to `9351d53a624ec59c`). Extracted values, attributed evidence links, box coordinates, `history.json.gz`, `cuts.json`, every versioned export, and all other five cases retain their bytes.

We reconstructed the expected final row from the old rows before comparing the replay bytes. In every case the entire `values` array, selection, extraction, completion proof and accumulated coverage match the old proof row. The new `coverage.diagnostics` equals the diagnostics on every old final value publication, down to the recorded calls and issues. We used those old values in publication order (document fields, then records, each in schema order) and the combined coverage to compute the UUID from `publish_final` and both SHA-256 digests from `publish_snapshot`. With the new version number, all six reconstructed rows matched the PostgreSQL output byte for byte. All six SQL histories also matched the original bytes.

Each surviving live cut has the same JSON, CSV and XLSX bytes. Comparing each new final export with the **old final** export, the CSV is byte-identical, the JSON changes only its `resultsVersion`, and the workbook changes only the Results version cell (`Extraction!B7`) across all unzipped members. At the reused filename `catalog-cross-page/reference/v5.xlsx`, the old v5 still had provisional record Evidence. Its `Evidence!F6` now reads “No Evidence linked”, exactly as it did in the old final v9.
