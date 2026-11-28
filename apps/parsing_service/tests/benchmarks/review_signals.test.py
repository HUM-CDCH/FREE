"""Opt-in review-signal checks: pytest --import-mode=importlib tests/benchmarks/review_signals.test.py."""
from types import SimpleNamespace
import json

from experiments.review_signals.lineage import json_spans, raw_path, token_doubt, token_max_doubt


def test_spans_are_utf8_bytes_of_each_payload_inside_wrappers():
    text = '<think>x</think>\n```json\n{"title": "Ærø \\"ny\\"", "year": 1853, "themes": ["a", null, "b"],' \
           ' "flag": false, "none": null, "box": {"id": "B1"}}\n```'
    spans, duplicates = json_spans(text)
    body = text.encode()
    assert body[slice(*spans[("title",)])].decode() == 'Ærø \\"ny\\"'
    assert body[slice(*spans[("year",)])] == b"1853"
    assert body[slice(*spans[("themes", 2)])] == b"b" and ("themes", 1) not in spans
    assert body[slice(*spans[("flag",)])] == b"false" and ("none",) not in spans
    assert body[slice(*spans[("box", "id")])] == b"B1" and not duplicates
    assert json_spans('{"a": 1} trailing') is None


def test_a_duplicate_key_marks_its_path_ambiguous():
    _, duplicates = json_spans('{"a": {"b": 1}, "a": {"b": 2}, "c": 3}')
    assert duplicates == {("a",)}  # every path below it is ambiguous too
    assert json_spans('{"x": null, "x": 1}')[1] == {("x",)}


def test_doubt_weights_tokens_by_their_bytes_inside_the_span():
    tokens = [{"bytes": list(b'{"v":"'), "logprob": -9.0}, {"bytes": list(b"ab"), "logprob": -1.0},
              {"bytes": list(b'c"'), "logprob": -3.0}, {"bytes": list(b"}"), "logprob": -9.0}]
    sidecar = {"tokens": tokens, "text_tokens": 4}
    assert token_doubt(sidecar, (6, 9)) == (1.0 * 1 + 0.5 * 3) / 1.5  # "ab" whole, half of 'c"'
    assert token_max_doubt(sidecar, (6, 9)) == 3.0
    tokens[1]["logprob"] = None
    assert token_doubt(sidecar, (6, 9)) is None and token_max_doubt(sidecar, (6, 9)) is None
    assert token_doubt(sidecar, (0, 6)) == 9.0 and token_max_doubt(sidecar, (0, 6)) == 9.0


def test_raw_paths_map_conformed_list_positions_and_refuse_coercions():
    raw = json.loads('{"themes": ["", "trade", null, "craft"], "rows": [3, {"n": 2.0}], "year": "1853"}')
    conformed = {"themes": ["trade", "craft"], "rows": [{"n": 2.0}], "year": 1853}
    assert raw_path(raw, conformed, ("themes", 1)) == ("themes", 3)
    assert raw_path(raw, conformed, ("rows", 0, "n")) == ("rows", 1, "n")
    assert raw_path(raw, {**conformed, "rows": [{"n": 2}]}, ("rows", 0, "n")) is None  # a float read as an integer
    assert raw_path(raw, conformed, ("year",)) is None


def test_a_record_whose_id_names_no_gold_record_takes_the_id_of_the_record_it_matches():
    from experiments.review_signals.labels import realigned

    truth = {"array_identities": {}, "items": [
        {"record_id": "A-1", "title": "River", "year": 1801, "box": "B1"},
        {"record_id": "A-2", "title": "Harbour", "year": 1802, "box": "B2"}]}
    artifact = {"strategy": "catalog", "records": [
        {"record_id": "A-7", "title": "River", "year": 1801, "box": "B1"},   # a misread ID
        {"record_id": None, "title": "Mill", "year": 1802, "box": "B9"}]}   # one value of three: too weak
    aligned, original = realigned(truth, artifact)
    assert [r["record_id"] for r in aligned["records"]] == ["A-1", None]
    assert original == {0: "A-7"} and artifact["records"][0]["record_id"] == "A-7"


def test_a_second_copy_of_a_claimed_record_stays_an_extra_record():
    from experiments.review_signals.labels import realigned

    truth = {"array_identities": {}, "items": [
        {"record_id": "A-1", "title": "River", "year": 1801, "box": "B1"},
        {"record_id": "A-2", "title": "River", "year": 1802, "box": "B1"}]}  # a near neighbour
    artifact = {"strategy": "catalog", "records": [
        {"record_id": "A-1", "title": "River", "year": 1801, "box": "B1"},
        {"record_id": None, "title": "River", "year": 1801, "box": "B1"}]}  # A-1 again, no ID
    aligned, original = realigned(truth, artifact)
    assert [r["record_id"] for r in aligned["records"]] == ["A-1", None] and original == {}


def test_work_is_one_unit_per_scalar_and_the_area_integrates_the_step_curve():
    from experiments.review_signals.analyze import area, curve, found_by, ordered

    row = lambda key, value, error, cell=False: {"key": key, "value": value, "error": error, "wrong": error,  # noqa: E731
                                                  "cell": cell, "class": "content" if error else None}
    rows = [row("a", "A", False), row("b#0", "B", False, cell=True), row("b#1", "B", False), *(
        row(f"c{n}", f"C{n}", n == 0) for n in range(4))]
    whole_then_cell = [{"key": "b#1", "owner": "B", "cell": False}, {"key": "b#0", "owner": "B", "cell": True},
                       {"key": "a", "owner": "A", "cell": False}, *({"key": f"c{n}", "owner": f"C{n}", "cell": False}
                                                                     for n in range(4))]
    points = curve(rows, whole_then_cell)
    assert [cost for cost, _ in points] == [2, 2, 3, 4, 5, 6, 7]  # the cell was inspected with its value
    assert [r["key"] for r in found_by(points, 7, 0.4, "error")] == []  # c0 ends at cost 4 > ⌈0.4·7⌉ = 3
    assert len(found_by(points, 7, 0.6, "error")) == 1
    # One error found at cost 3 of 7: ∫ over (2/7, 0.4] of 1, divided by 0.4.
    assert abs(area([(3, [rows[3]]), (7, [])], 7, "error") - (0.4 - 2 / 7) / 0.4) < 1e-12
    assert [a["cell"] for a in ordered(rows, [1, 2, 0, 3, 4, 5, 6])][:2] == [True, False]


def test_colliding_gold_id_realigns_best_displaced_record_and_flags_ties():
    from experiments.review_signals.labels import _align

    truth = {"array_identities": {}, "items": [
        {"record_id": "A-11", "title": "Workshop", "year": 1825, "box": "B947"},
        {"record_id": "A-17", "title": "River", "year": 1815, "box": "B660"}]}
    artifact = {"strategy": "catalog", "records": [
        {"record_id": "A-17", "title": "Workshop", "year": 1825, "box": "B947"},   # OCR 11->17 collision
        {"record_id": "A-17", "title": "River", "year": 1815, "box": "B660"}]}      # true A-17
    aligned, original, disputed = _align(truth, artifact)
    assert [r["record_id"] for r in aligned["records"]] == ["A-11", "A-17"]
    assert original == {0: "A-17"} and not disputed

    # Ambiguous copy of an already-claimed record stays unaligned and is marked disputed.
    dup = {"strategy": "catalog", "records": [
        {"record_id": "A-17", "title": "River", "year": 1815, "box": "B660"},
        {"record_id": None, "title": "River", "year": 1815, "box": "B660"}]}
    aligned_dup, orig_dup, disputed_dup = _align(truth, dup)
    assert [r["record_id"] for r in aligned_dup["records"]] == ["A-17", None]
    assert orig_dup == {} and disputed_dup == {1}


def test_premises_include_cited_segment_table_headers_and_record_heading():
    from experiments.review_signals.population import hypothesis, premises, row_identity

    cells = [
        SimpleNamespace(cell_id="r0_c0", row=0, column=0, role="column_header", text="Sample ID", start=0, end=9),
        SimpleNamespace(cell_id="r0_c1", row=0, column=1, role="column_header", text="Count", start=10, end=15),
        SimpleNamespace(cell_id="r1_c0", row=1, column=0, role="data", text="S1", start=16, end=18),
        SimpleNamespace(cell_id="r1_c1", row=1, column=1, role="data", text="42", start=19, end=21),
    ]
    passages = {
        "p1_s1": SimpleNamespace(id="p1_s1", text="Catalogue entry / OBJ-1", table=None),
        "p1_s2": SimpleNamespace(id="p1_s2", text="Title: River register", table=None),
        "p1_s3": SimpleNamespace(id="p1_s3", text="Sample ID\tCount\nS1\t42", table=SimpleNamespace(cells=cells)),
    }
    # 1. Article heading-only context still includes the cited segment.
    val_art = {"path": ["records", 0, "items"], "evidence": [{"producer": {
        "path": ["records", 0, "items", 0, "title"], "segment": "p1_s2",
        "context": [{"segment": "p1_s1", "start": 0, "end": 23}],
        "location": {"spans": [{"segment": "p1_s2", "start": 7, "end": 21}]}}}]}
    p_art = premises(val_art, {"path": [0, "title"], "name": "items"}, passages)
    assert len(p_art) == 1 and "Title: River register" in p_art[0] and "OBJ-1" in p_art[0]

    # 2. Same-segment disjoint context still includes the cited passage text.
    val_same = {"path": ["records", 0, "items"], "evidence": [{"producer": {
        "path": ["records", 0, "items", 0, "title"], "segment": "p1_s2",
        "context": [{"segment": "p1_s2", "start": 0, "end": 5}],
        "location": {"spans": [{"segment": "p1_s2", "start": 7, "end": 21}]}}}]}
    p_same = premises(val_same, {"path": [0, "title"], "name": "items"}, passages)
    assert "Title: River register" in p_same[0]

    # 3. Table cell with row-only context gets both record heading and column headers, and row_identity qualifies count.
    val_obs = {"path": ["records", 0, "observations"], "modelValue": [{"sample_id": "S1", "count": 42}],
               "evidence": [{"producer": {
                   "path": ["records", 0, "observations", 0, "count"], "segment": "p1_s3", "cell": "r1_c1",
                   "spans": [{"segment": "p1_s3", "start": 19, "end": 21}],
                   "context": [{"segment": "p1_s3", "start": 16, "end": 21}]}}]}
    scalar_obs = {"path": [0, "count"], "name": "observations", "scalar": 42}
    p_obs = premises(val_obs, scalar_obs, passages, record_heading="Catalogue entry / OBJ-1")
    assert p_obs == ["Catalogue entry / OBJ-1\nSample ID\tCount\nS1\t42"]
    rid = row_identity(val_obs, scalar_obs)
    assert rid == ("sample id", "S1")
    assert hypothesis(scalar_obs, "OBJ-1", rid) == "The observations count of OBJ-1 (sample id S1) is 42."
    assert hypothesis({"path": [0, "sample_id"], "name": "observations", "scalar": "S1"}, "OBJ-1",
                      row_identity(val_obs, {"path": [0, "sample_id"], "name": "observations"})) == \
        "The observations sample id of OBJ-1 is S1."


def test_multiset_quantiles_and_scalar_ranking_oracle_and_sentinel(tmp_path):
    from experiments.review_signals.analyze import (
        QUANTILES, QUANTILES as Q, _auroc_ap, curve, oracle_order, report, scalar_measured, sentinel,
    )

    # Multiset quantiles: 1000 zeros + 10 non-zeros should keep upper quantiles at 0.0 until 0.99+.
    multiset = sorted([0.0] * 1000 + [0.1 * (k + 1) for k in range(10)])
    distinct = sorted(set(multiset))
    c_multi = [multiset[min(len(multiset) - 1, int(-(-q * (len(multiset) - 1) // 1)))] for q in Q]
    c_set = [distinct[min(len(distinct) - 1, int(-(-q * (len(distinct) - 1) // 1)))] for q in Q]
    assert c_multi[:7] == [0.0] * 7 and c_set[0] > 0.0
    assert len(QUANTILES) == 9

    # Scalar-level ranking decouples Article whole-value collapse from ranking quality.
    rows = [{"key": f"v#[\"records\",0,\"items\",{n},\"title\"]", "value": "v", "error": n in (1, 3),
             "wrong": n in (1, 3), "cell": False, "class": "content" if n in (1, 3) else None,
             "token": 0.9 if n in (1, 3) else 0.01 * n} for n in range(10)]
    actions = [{"key": rows[0]["key"], "owner": "v", "cell": False}]
    assert [cost for cost, _ in curve(rows, actions)] == [10]  # whole-value collapses to 10
    s_metrics = scalar_measured(rows, oracle_order(rows, "error"), "error")
    assert s_metrics["error@0.2"] == 2
    auroc, ap = _auroc_ap([(r["token"], r["error"]) for r in rows])
    assert auroc == 1.0 and ap == 1.0
    assert callable(report)

    # Sentinel scalar agreement distinguishes 1 changed leaf out of 5 (0.8) from whole-value collapse (0.0).
    res_dir = tmp_path / "results"
    for rep, title0 in ((0, "A"), (1, "CHANGED")):
        cdir = res_dir / "cells" / f"doc--p1--article--{rep}"
        cdir.mkdir(parents=True)
        (cdir / "finished.json").write_text(json.dumps({"status": "completed"}))
        (cdir / "started.json").write_text(json.dumps({
            "generation": "g1",
            "cell": {"document": "doc", "method": "article", "provider": "p1", "repeat": rep},
            "request": {"schema": {"recordDescription": "Test", "recordScope": "document", "schemaNodes": [
                {"id": "items", "name": "items", "type": "array", "children": [
                    {"id": "t", "name": "title", "type": "string"}]}]}},
        }))
        (cdir / "artifact.json").write_text(json.dumps({
            "strategy": "article",
            "records": [{"items": [{"title": title0}, *({"title": f"T{k}"} for k in range(1, 5))]}],
            "evidence": [],
        }))
    out = sentinel(res_dir)
    pair = out["same provider"]["pairs"][0]
    assert pair["scalar_agreement"] == 0.8 and pair["value_agreement"] == 0.0


def test_the_oracle_takes_the_cheaper_values_when_they_hold_more_errors():
    from experiments.review_signals.analyze import attainable

    big = [{"value": "B", "error": n == 0} for n in range(4)]  # one error among four scalars
    small = [{"value": f"S{n}", "error": True} for n in range(2)] + [{"value": f"C{n}", "error": False} for n in range(4)]
    assert attainable(big + small, "error")["error@0.2"] == 2  # ⌈0.2·10⌉ = 2 units buy both single-scalar errors


def test_tied_scores_share_one_precision_whatever_their_row_order():
    from experiments.review_signals.analyze import _auroc_ap

    tied = [(0.0, True), (0.0, False), (0.0, False), (0.0, False)]
    assert _auroc_ap(tied) == (0.5, 0.25) and _auroc_ap(tied[::-1]) == (0.5, 0.25)
    assert _auroc_ap([(2.0, True), (1.0, False), (1.0, True)]) == (0.75, (1 / 1 + 1 * 2 / 3) / 2)
