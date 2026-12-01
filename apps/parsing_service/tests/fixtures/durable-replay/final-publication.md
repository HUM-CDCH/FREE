# Atomic final publication

The references at `1d42c3c8` captured a sequence of final value publications followed by a completion proof. Commit `617050e0` writes those values, the run diagnostics and the proof in one snapshot. The table compares every old row with the replay on the merged code at `15f70f2a`. The live rows match byte for byte at the same versions.

| Case | Identical live rows | Old rows combined, in order | New final row | Retained values | Final row SHA-256 prefix¹ |
| --- | --- | --- | --- | ---: | --- |
| native-report | v1–2 | v3 document, v4 proof | v3 | 3 | `d363142821ae622d` |
| article-small | v1–2 | v3 document, v4 proof | v3 | 4 | `4c9596155bb4882f` |
| article-long | v1–2 | v3 document, v4 proof | v3 | 4 | `ef53f6ea876c9112` |
| catalog-cross-page | v1–4 | v5 document fields, v6–8 one row per record, v9 proof | v5 | 21 | `f95db42eacd0762d` |
| long-contradiction | v1–2 | v3 document, v4 proof | v3 | 4 | `e8658255b088f8fa` |
| scan | v1–5 | v6 document fields, v7–10 one row per record, v11 proof | v6 | 27 | `e7096525f854fe9d` |

¹ Hash of the complete PostgreSQL row including its trailing LF, obtainable with `gzip -dc reference/snapshots.jsonl.gz | tail -n 1 | sha256sum` from the case directory at `15f70f2a`.

We reconstructed the expected final row from the old rows before comparing the replay bytes. In every case the entire `values` array, selection, extraction, completion proof and accumulated coverage match the old proof row. The new `coverage.diagnostics` equals the diagnostics on every old final value publication, down to the recorded calls and issues. We used those old values in publication order (document fields, then records, each in schema order) and the combined coverage to compute the UUID from `publish_final` and both SHA-256 digests from `publish_snapshot`. With the new version number, all six reconstructed rows matched the PostgreSQL output byte for byte. All six SQL histories also matched the original bytes.

Each surviving live cut has the same JSON, CSV and XLSX bytes. Comparing each new final export with the **old final** export, the CSV is byte-identical, the JSON changes only its `resultsVersion`, and the workbook changes only the Results version cell (`Extraction!B7`) across all unzipped members. At the reused filename `catalog-cross-page/reference/v5.xlsx`, the old v5 still had provisional record Evidence. Its `Evidence!F6` now reads “No Evidence linked”, exactly as it did in the old final v9.
