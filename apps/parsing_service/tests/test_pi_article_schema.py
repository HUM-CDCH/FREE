"""Full Article schema coverage for Pi: anchor-only materialization, batches, nested objects, arrays, and derived values."""
from dataclasses import replace
import json
from pathlib import Path
import subprocess

import pytest

from kei_exp.kie.extract.durable import canonical
from kei_exp.kie.extract.pi_tools import MAX_READ_BYTES, ArticlePiTools, read_wire_size, tool_failure, tool_feedback
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.passages import Passage
from tests.test_extract_stages import evidence, passages
from tests.test_pi_tools import schema


def _read_all(tools: ArticlePiTools):
    while cursor := tools.execute("status", {})["nextUnread"]:
        tools.execute("read", cursor)


def test_anchor_only_verbatim_multi_segment_skips_furniture_and_stays_compact():
    p1, = passages(["Amphora neck and shoulder " + "x" * 1100])
    header, p2 = passages(["RUNNING HEADER", "y" * 1100 + " stamped handle."], page=2)
    header = replace(header, label="PageHeader")
    tools = ArticlePiTools(evidence([p1, header, p2]), schema({"id": "desc", "name": "description", "type": "verbatim-string"}))
    _read_all(tools)
    anchor = tools.execute("select_span", {
        "first": "p1_s0",
        "last": "p2_s1",
        "prefix": "Amphora neck",
        "suffix": "stamped handle.",
    })["anchor"]
    receipt = tools.execute("propose", {"field": "desc", "anchor": anchor}, capture_id="cap-1")
    candidate = receipt["candidate"]
    expected = p1.text + "\n" + p2.text
    assert candidate["value"] == expected
    inline = tools.execute("propose", {"items": [{"field": "desc", "anchor": {
        "first": p1.id, "last": p2.id, "prefix": "Amphora neck", "suffix": "stamped handle."}}]}, capture_id="inline")
    assert inline["candidates"] == [candidate]
    # The canonical selection is authoritative even when the optional transcription contains a typo.
    corrected = tools.execute("propose", {"field": "desc", "anchor": anchor, "value": expected.replace("Amphora", "Amphroa")},
                              capture_id="typo")["candidate"]
    assert corrected["id"] == candidate["id"] and corrected["value"] == expected
    with pytest.raises(ValueError, match="supplied quote differs"):
        tools.execute("propose", {"field": "desc", "anchor": anchor, "value": "A painted bowl."}, capture_id="wrong-span")
    assert candidate["evidence"]["verbatim"] is True
    assert candidate["evidence"]["location"] == {
        "raw": expected,
        "spans": [
            {"segment": "p1_s0", "start": 0, "end": len(p1.text)},
            {"segment": "p2_s1", "start": 0, "end": len(p2.text)},
        ],
    }
    feedback = tool_feedback("propose", {"ok": True, "value": receipt}, allowance=512)
    assert feedback == {"saved": 1}
    assert read_wire_size(feedback) <= 512

    restored = ArticlePiTools(evidence([p1, header, p2]), schema({"id": "desc", "name": "description", "type": "verbatim-string"}))
    for seg in (p1, header, p2):
        restored.execute("read", {"segment": seg.id})
    restored.restore("propose", {"field": "desc", "anchor": anchor}, json.loads(json.dumps(receipt)))
    restored.execute("finish", {})
    assert restored.artifact()["records"] == [{"description": expected}]


def test_anchor_only_table_cell_and_partial_boundaries():
    from tests.test_extraction_rendering import table_passage

    table = table_passage()
    tools = ArticlePiTools(evidence([table]), schema(
        {"id": "cell_full", "name": "cell_full", "type": "verbatim-string"},
        {"id": "cell_part", "name": "cell_part", "type": "verbatim-string"},
    ))
    _read_all(tools)
    a1 = tools.execute("select_span", {"first": table.id, "cell": "r2_c0"})["anchor"]
    a2 = tools.execute("select_span", {"first": table.id, "cell": "r0_c0", "prefix": "Gro", "suffix": "α"})["anchor"]
    batch = tools.execute("propose", {
        "items": [
            {"field": "cell_full", "anchor": a1},
            {"field": "cell_part", "anchor": a2},
        ],
    }, capture_id="cap-cell")
    assert [c["value"] for c in batch["candidates"]] == ["37", "Group α"]
    assert batch["candidates"][0]["sourceRef"]["cell"] == "r2_c0"
    assert batch["candidates"][1]["sourceRef"]["cell"] == "r0_c0"


def test_anchor_only_number_normalization_and_disambiguation():
    p, = passages(["ratio 1,25; signed −42; fixed 18.00; grouped 1,000.5; ambig 1,000; date 12.3.1937; frag 18.5"])
    tools = ArticlePiTools(evidence([p]), schema(
        {"id": "ratio", "name": "ratio", "type": "number"},
        {"id": "signed", "name": "signed", "type": "integer"},
        {"id": "fixed", "name": "fixed", "type": "number"},
        {"id": "grouped", "name": "grouped", "type": "number"},
        {"id": "ambig", "name": "ambig", "type": "integer"},
        {"id": "bad_int", "name": "bad_int", "type": "integer"},
    ))
    _read_all(tools)
    anchors = {
        key: tools.execute("select_span", {"first": p.id, "text": literal, **({"start": start} if start is not None else {})})["anchor"]
        for key, literal, start in [
            ("ratio", "1,25", None), ("signed", "−42", None), ("fixed", "18.00", None),
            ("grouped", "1,000.5", None), ("ambig", "1,000", p.text.index("1,000;")), ("bad_date", "12.3.1937", None),
        ]
    }
    res = tools.execute("propose", {
        "items": [
            {"field": "ratio", "anchor": anchors["ratio"]},
            {"field": "signed", "anchor": anchors["signed"]},
            {"field": "fixed", "anchor": anchors["fixed"]},
            {"field": "grouped", "anchor": anchors["grouped"]},
        ],
    }, capture_id="num-1")
    assert [c["value"] for c in res["candidates"]] == [1.25, -42, 18, 1000.5]
    assert all(c["evidence"]["verbatim"] is False and c["evidence"]["location"] for c in res["candidates"])

    with pytest.raises(ValueError, match="ambiguous"):
        tools.execute("propose", {"field": "ambig", "anchor": anchors["ambig"]}, capture_id="num-2")
    disambiguated = tools.execute("propose", {"field": "ambig", "value": 1000, "anchor": anchors["ambig"]}, capture_id="num-2")
    assert disambiguated["candidate"]["value"] == 1000
    assert disambiguated["candidate"]["evidence"]["verbatim"] is False

    with pytest.raises(ValueError, match="not a valid number"):
        tools.execute("propose", {"field": "bad_int", "anchor": anchors["bad_date"]}, capture_id="num-3")
    with pytest.raises(ValueError, match="not an integer"):
        tools.execute("propose", {"field": "bad_int", "anchor": anchors["ratio"]}, capture_id="num-4")
    frag = tools.execute("select_span", {"first": p.id, "text": "18", "start": p.text.index("18.5")})["anchor"]
    with pytest.raises(ValueError, match="fragment"):
        tools.execute("propose", {"field": "bad_int", "anchor": frag}, capture_id="num-5")


@pytest.mark.parametrize("printing", ["12%", "12 ‰", "(12)", "( 12 )"])
def test_printed_magnitude_with_scale_or_accounting_sign_is_contextual(printing):
    p, = passages([f"Value {printing}."])
    tools = ArticlePiTools(evidence([p]), schema({"id": "amount", "name": "amount", "type": "number"}))
    _read_all(tools)
    anchor = tools.execute("select_span", {"first": p.id, "text": "12"})["anchor"]
    for proposal in ({}, {"value": 12}):
        candidate = tools.execute("propose", {"field": "amount", "anchor": anchor, **proposal},
                                  capture_id="materialize")["candidate"]
        assert candidate["value"] == 12
        assert candidate["evidence"]["verbatim"] is False
        assert candidate["evidence"]["context"] and not candidate["evidence"].get("location")


def test_explicit_measurement_with_attached_unit_and_unambiguous_grouped_calculation():
    p, = passages(["Depth 12m. Initial 1,250.5 m, final 800.0 m."])
    tools = ArticlePiTools(evidence([p]), schema(
        {"id": "depth", "name": "depth", "type": "integer"},
        {"id": "delta", "name": "delta", "type": "number", "evidencePolicy": "derived", "calculation": "difference"}))
    _read_all(tools)
    for args in ({}, {"value": 12}):
        depth = tools.execute("propose", {"items": [{"field": "depth", **args,
                              "anchor": {"first": p.id, "text": "12"}}]}, capture_id="measured")["candidates"][0]
        assert depth["value"] == 12 and depth["evidence"]["context"] and "location" not in depth["evidence"]
    anchors = [tools.execute("select_span", {"first": p.id, "text": printed})["anchor"] for printed in ("1,250.5", "800.0")]
    delta = tools.execute("propose", {"items": [{"field": "delta", "operands": anchors}]}, capture_id="computed")
    assert delta["candidates"][0]["value"] == 450.5


@pytest.mark.parametrize("printed", ["12e3", "12E+3", "12e−3"])
def test_scientific_mantissa_is_not_an_attached_unit(printed):
    passage, = passages(["Depth " + printed])
    tools = ArticlePiTools(evidence([passage]), schema({"id": "d", "name": "depth", "type": "integer"}))
    _read_all(tools)
    with pytest.raises(ValueError, match="fragment"):
        tools.execute("propose", {"items": [{"field": "d", "value": 12,
            "anchor": {"first": passage.id, "text": "12"}}]}, capture_id="exponent")


def test_anchor_only_date_normalization_and_validation():
    p, = passages(["iso 2024-03-08; it 8 marzo 2024; us March 8, 2024; bad 2024-02-30; slash 03/08/2024"])
    tools = ArticlePiTools(evidence([p]), schema(
        {"id": "d_iso", "name": "d_iso", "type": "date"},
        {"id": "d_it", "name": "d_it", "type": "date"},
        {"id": "d_us", "name": "d_us", "type": "date"},
        {"id": "d_bad", "name": "d_bad", "type": "date"},
        {"id": "d_slash", "name": "d_slash", "type": "date"},
    ))
    _read_all(tools)
    anchors = {
        key: tools.execute("select_span", {"first": p.id, "text": literal})["anchor"]
        for key, literal in [
            ("iso", "2024-03-08"), ("it", "8 marzo 2024"), ("us", "March 8, 2024"),
            ("bad", "2024-02-30"), ("slash", "03/08/2024"),
        ]
    }
    batch = tools.execute("propose", {
        "items": [
            {"field": "d_iso", "anchor": anchors["iso"]},
            {"field": "d_it", "anchor": anchors["it"]},
            {"field": "d_us", "anchor": anchors["us"]},
        ],
    }, capture_id="date-1")
    assert [c["value"] for c in batch["candidates"]] == ["2024-03-08", "2024-03-08", "2024-03-08"]
    assert batch["candidates"][1]["evidence"]["location"]["raw"] == "8 marzo 2024"
    assert batch["candidates"][1]["evidence"]["verbatim"] is False

    with pytest.raises(ValueError, match="normalized"):
        tools.execute("propose", {"field": "d_bad", "anchor": anchors["bad"]}, capture_id="date-2")
    with pytest.raises(ValueError, match="normalized"):
        tools.execute("propose", {"field": "d_slash", "anchor": anchors["slash"]}, capture_id="date-3")
    slash = tools.execute("propose", {"field": "d_slash", "value": "2024-03-08", "anchor": anchors["slash"]}, capture_id="date-4")
    assert slash["candidate"]["evidence"]["verbatim"] is False
    with pytest.raises(ValueError, match="differs from its canonical text"):
        tools.execute("propose", {"field": "d_bad", "value": "2024-03-09", "anchor": anchors["it"]}, capture_id="date-5")


def test_boolean_and_enum_with_supporting_non_verbatim_and_multi_span_evidence():
    p1, p2 = passages(["Status: Open to", "all visitors. Flag: true."])
    tools = ArticlePiTools(evidence([p1, p2]), schema(
        {"id": "status", "name": "status", "type": "string", "allowedValues": ["open", "closed"]},
        {"id": "visitable", "name": "visitable", "type": "boolean"},
        {"id": "flag", "name": "flag", "type": "boolean"},
    ))
    _read_all(tools)
    a_status = tools.execute("select_span", {"first": p1.id, "text": "Open"})["anchor"]
    a_multi = tools.execute("select_span", {"first": p1.id, "last": p2.id, "prefix": "Open to", "suffix": "visitors."})["anchor"]
    a_true = tools.execute("select_span", {"first": p2.id, "text": "true"})["anchor"]

    batch = tools.execute("propose", {
        "items": [
            {"field": "status", "anchor": a_status},
            {"field": "visitable", "value": True, "anchor": a_multi},
            {"field": "flag", "anchor": a_true},
        ],
    }, capture_id="enum-bool")
    c_status, c_visitable, c_flag = batch["candidates"]
    assert c_status["value"] == "open" and c_status["evidence"]["verbatim"] is False
    assert c_visitable["value"] is True and c_visitable["evidence"]["verbatim"] is False
    assert "location" not in c_visitable["evidence"]
    assert len(c_visitable["evidence"]["context"]) == 2
    assert c_flag["value"] is True and c_flag["evidence"]["verbatim"] is True

    with pytest.raises(ValueError, match="differs from its canonical text"):
        tools.execute("propose", {"field": "flag", "value": False, "anchor": a_true}, capture_id="bad-bool")
    with pytest.raises(ValueError, match="schema field"):
        tools.execute("propose", {"field": "status", "value": "pending", "anchor": a_status}, capture_id="bad-enum")


def test_batch_propose_is_atomic_idempotent_and_compacts_feedback():
    p, = passages(["Alpha Beta Gamma"])
    tools = ArticlePiTools(evidence([p]), schema(
        {"id": "a", "name": "a", "type": "string"},
        {"id": "b", "name": "b", "type": "integer"},
    ))
    _read_all(tools)
    a_alpha = tools.execute("select_span", {"first": p.id, "text": "Alpha"})["anchor"]
    with pytest.raises(ValueError, match="schema field"):
        tools.execute("propose", {
            "items": [
                {"field": "a", "anchor": a_alpha},
                {"field": "missing", "anchor": a_alpha},
            ],
        }, capture_id="atomic-fail")
    assert tools.candidates == {}

    with pytest.raises(ValueError, match="Extra inputs"):
        tools.execute("propose", {"field": "a", "anchor": a_alpha, "items": [{"field": "a", "anchor": a_alpha}]}, capture_id="mixed")

    ok = tools.execute("propose", {
        "items": [
            {"field": "a", "anchor": a_alpha},
            {"field": "a", "anchor": a_alpha},
        ],
    }, capture_id="batch-ok")
    assert len(ok["candidates"]) == 2 and ok["candidates"][0]["id"] == ok["candidates"][1]["id"]
    assert len(tools.candidates) == 1
    assert tool_feedback("propose", {"ok": True, "value": ok}, allowance=120) == {"saved": 2}


def test_nested_objects_arrays_nested_arrays_duplicate_ids_and_disagreements():
    p1, p2 = passages([
        "Author: Ada. Tag: ceramic. Tag: ceramic. Site A (depth 10; note red). Site B (note blue).",
        "Author: Ada Lovelace. Site A extra note.",
    ])
    full_schema = Schema.model_validate({
        "recordDescription": "Structured report",
        "recordScope": "document",
        "schemaNodes": [
            {
                "id": "meta",
                "name": "meta",
                "type": "object",
                "children": [
                    {"id": "author", "name": "author", "type": "string"},
                    {"id": "empty_child", "name": "empty_child", "type": "string"},
                ],
            },
            {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
            {
                "id": "sites",
                "name": "sites",
                "type": "array",
                "children": [
                    {"id": "site_name", "name": "name", "type": "string"},
                    {"id": "depth", "name": "depth", "type": "integer"},
                    {"id": "notes", "name": "notes", "type": "array", "itemType": "string"},
                ],
            },
            {
                "id": "left_box",
                "name": "left_box",
                "type": "object",
                "children": [{"id": "label", "name": "label", "type": "string"}],
            },
            {
                "id": "right_box",
                "name": "right_box",
                "type": "object",
                "children": [{"id": "label", "name": "label", "type": "string"}],
            },
        ],
    })
    tools = ArticlePiTools(evidence([p1, p2]), full_schema)
    _read_all(tools)

    a_ada = tools.execute("select_span", {"first": p1.id, "text": "Ada", "start": p1.text.index("Ada")})["anchor"]
    a_ada2 = tools.execute("select_span", {"first": p2.id, "text": "Ada Lovelace"})["anchor"]
    a_tag = tools.execute("select_span", {"first": p1.id, "text": "ceramic", "start": p1.text.index("ceramic")})["anchor"]
    a_tag2 = tools.execute("select_span", {"first": p1.id, "text": "ceramic", "start": p1.text.rindex("ceramic")})["anchor"]
    with pytest.raises(ValueError, match="another occurrence"):
        tools.execute("propose", {"items": [
            {"field": "tags", "occurrence": "a", "anchor": a_tag},
            {"field": "tags", "occurrence": "b", "anchor": a_tag},
        ]}, capture_id="same-print")
    assert not tools.candidates
    a_site_a = tools.execute("select_span", {"first": p1.id, "text": "Site A"})["anchor"]
    a_site_b = tools.execute("select_span", {"first": p1.id, "text": "Site B"})["anchor"]
    a_depth = tools.execute("select_span", {"first": p1.id, "text": "10"})["anchor"]
    a_red = tools.execute("select_span", {"first": p1.id, "text": "red"})["anchor"]
    a_blue = tools.execute("select_span", {"first": p1.id, "text": "blue"})["anchor"]
    a_extra = tools.execute("select_span", {"first": p2.id, "text": "extra"})["anchor"]

    # Ambiguous leaf ID requires path.
    with pytest.raises(ValueError, match="ambiguous leaf field ID"):
        tools.execute("propose", {"field": "label", "anchor": a_red}, capture_id="dup-id")

    # Array field without occurrence fails; scalar field with occurrence fails.
    with pytest.raises(ValueError, match="occurrence key"):
        tools.execute("propose", {"field": "tags", "anchor": a_tag}, capture_id="no-occ")
    with pytest.raises(ValueError, match="inside an array"):
        tools.execute("propose", {"field": "author", "occurrence": 0, "anchor": a_ada}, capture_id="bad-occ")

    tools.execute("propose", {
        "items": [
            {"path": ["meta", "author"], "anchor": a_ada},
            {"field": "author", "anchor": a_ada2},
            {"field": "tags", "occurrence": 0, "anchor": a_tag},
            {"path": ["tags", 1], "anchor": a_tag2},
            {"path": ["sites", "s1", "site_name"], "anchor": a_site_a},
            {"field": "depth", "occurrence": "s1", "anchor": a_depth},
            {"path": ["sites", "notes"], "occurrence": ["s1", 0], "anchor": a_red},
            {"path": ["sites", "s1", "notes", 1], "anchor": a_extra},
            {"path": ["sites", "s2", "site_name"], "anchor": a_site_b},
            {"path": ["sites", "s2", "notes", 0], "anchor": a_blue},
            {"path": ["left_box", "label"], "anchor": a_red},
        ],
    }, capture_id="nested-1")

    # The second source offers an incompatible reading of the first row.
    tools.execute("propose", {"path": ["sites", "s1", "site_name"], "anchor": a_extra}, capture_id="nested-2")

    with pytest.raises(ValueError, match="account for each field"):
        tools.execute("finish", {"absentFields": ["right_box"]})
    tools.execute("finish", {
        "absentFields": [["meta", "empty_child"], ["sites", "s2", "depth"], "right_box"],
        "completeLists": [["tags"], ["sites"], ["sites", "s1", "notes"], ["sites", "s2", "notes"]],
    })
    artifact = tools.artifact()
    assert artifact["records"] == [{
        "meta": {"author": None, "empty_child": None},
        "tags": ["ceramic", "ceramic"],
        "sites": [
            {"name": None, "depth": 10, "notes": ["red", "extra"]},
            {"name": "Site B", "depth": None, "notes": ["blue"]},
        ],
        "left_box": {"label": "red"},
        "right_box": None,
    }]
    assert artifact["disagreements"] == [{
        "path": ["meta", "author"],
        "names": ["meta", "author"],
        "alternatives": [
            {"value": "Ada", "segments": [p1.id]},
            {"value": "Ada Lovelace", "segments": [p2.id]},
        ],
    }, {
        "path": ["sites", "0", "site_name"], "names": ["sites", 0, "name"],
        "alternatives": [{"value": "Site A", "segments": [p1.id]}, {"value": "extra", "segments": [p2.id]}],
    }]
    link_paths = [link["path"] for link in artifact["evidence"]]
    assert ["records", 0, "tags", 0] in link_paths
    assert ["records", 0, "tags", 1] in link_paths
    assert ["records", 0, "sites", 0, "notes", 1] in link_paths
    assert ["records", 0, "left_box", "label"] in link_paths


def test_finish_distinguishes_empty_lists_failed_receipts_and_unread_leaves_after_restore():
    p, = passages(["Ostia 12"])
    source = evidence([p])
    tree = Schema.model_validate({"recordScope": "document", "recordDescription": "Sites", "schemaNodes": [
        {"id": "sites", "name": "sites", "type": "array", "children": [
            {"id": "name", "name": "name", "type": "string"},
            {"id": "notes", "name": "notes", "type": "array", "itemType": "string"},
            {"id": "depth", "name": "depth", "type": "integer"},
        ]},
        {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
    ]})
    tools = ArticlePiTools(source, tree)
    read = tools.execute("read", {"segment": p.id})
    site = {"field": "name", "occurrence": "row-a", "segment": p.id, "value": "Ostia"}
    proposal = tools.execute("propose", site, capture_id="first")
    failed = {"field": "depth", "occurrence": "row-a", "anchor": "unknown"}
    batch = {"items": [failed, {"field": "tags", "occurrence": "unused", "anchor": "unknown"}]}
    with pytest.raises(ValueError, match="unknown anchor") as exc:
        tools.execute("propose", batch, capture_id="second")
    refusal = tool_failure(exc.value)
    assert refusal["failedItems"] == [0]
    tools.observe_failure("propose", batch, refusal)
    tools.observe_failure("propose", {"path": {"invalid": 0}}, {"ok": False})
    assert tools.execute("status", {"field": "tags"})["places"] == [{"path": ["tags"], "state": "list"}]
    status = tools.execute("status", {"field": "sites"})
    assert {tuple(row["path"]): row["state"] for row in status["places"]} == {
        ("sites",): "list", ("sites", "row-a", "name"): "saved",
        ("sites", "row-a", "notes"): "list", ("sites", "row-a", "depth"): "failed",
    }
    assert "Ostia" not in json.dumps(tools.execute("status", {}))
    absent = [["sites", "row-a", "depth"]]
    complete = [["sites"], ["sites", "row-a", "notes"], ["tags"]]
    for absent_fields, lists in [
        ([], complete), (absent, complete[:-1]), (absent, complete + [["tags"]]),
        (absent, complete + [["sites", "unknown", "notes"]]), (["sites"], complete),
    ]:
        with pytest.raises(ValueError):
            tools.execute("finish", {"absentFields": absent_fields, "completeLists": lists})
    with pytest.raises(ValueError, match="unresolved failed proposals"):
        tools.execute("finish", {"absentFields": absent, "completeLists": complete})
    select = {"first": p.id, "text": "12"}
    anchor = tools.execute("select_span", select)
    correction = {**failed, "anchor": anchor["anchor"]}
    corrected = tools.execute("propose", correction, capture_id="repair")
    args = {"absentFields": [], "completeLists": complete}
    receipt = tools.execute("finish", args)
    restored = ArticlePiTools(source, tree)
    restored.restore("read", {"segment": p.id}, read)
    restored.restore("propose", site, proposal)
    restored.observe_failure("propose", batch, refusal)
    restored.restore("select_span", select, anchor)
    restored.restore("propose", correction, corrected)
    restored.restore("finish", args, receipt)
    result = restored.artifact()
    assert result == tools.artifact()
    assert result["records"] == [{"sites": [{"name": "Ostia", "notes": None, "depth": 12}], "tags": None}]
    assert result["completeness"] == {"processing": True, **args, "failedProposals": absent}


def test_shared_evidence_can_describe_distinct_identified_rows_and_survives_replay():
    passage, = passages(["Section North. First jar, second bowl."])
    spec = schema({"id": "rows", "name": "rows", "type": "array", "children": [
        {"id": "name", "name": "name", "type": "string"}, {"id": "section", "name": "section", "type": "string"},
    ]})
    tools = ArticlePiTools(evidence([passage]), spec)
    read = tools.execute("read", {"segment": passage.id})
    shared, first, second = [tools.execute("select_span", {"first": passage.id, "text": text})["anchor"]
                             for text in ("North", "jar", "bowl")]
    args = {"items": [{"path": ["rows", key, field], "anchor": anchor}
                      for key, field, anchor in [(0, "name", first), (1, "name", second),
                                                  (0, "section", shared), (1, "section", shared)]]}
    receipt = tools.execute("propose", args, capture_id="rows")
    restored = ArticlePiTools(evidence([passage]), spec)
    restored.restore("read", {"segment": passage.id}, read)
    restored.restore("propose", args, receipt)
    restored.execute("finish", {"completeLists": [["rows"]]})
    assert restored.artifact()["records"][0]["rows"] == [
        {"name": "jar", "section": "North"}, {"name": "bowl", "section": "North"}]
    assert [c["evidence"]["path"] for c in receipt["candidates"]][-2:] == [
        ["records", 0, "rows", 0, "section"], ["records", 0, "rows", 1, "section"]]


def test_adopting_a_disputed_list_appends_the_disagreement_at_its_new_index():
    from kei_exp.kie.extract.retained import adopted

    node = {"id": "rows", "name": "rows", "type": "array", "children": [
        {"id": "label", "name": "name", "type": "string"}]}
    alternatives = [{"value": "A", "segments": ["p1_s0"]}, {"value": "B", "segments": ["p1_s1"]}]
    new = [{"path": ["0", "label"], "alternatives": alternatives}]
    values, disputes, conflicts = adopted(node, [{"name": "old"}], [], [{"name": None}], new)
    assert values == [{"name": "old"}, {"name": None}]
    assert disputes == [{"path": ["1", "label"], "alternatives": alternatives}]
    assert not conflicts


def test_derived_calculations_synthesis_unverified_and_value_source():
    p, = passages(["Opening 20, closing 25, ratio 1 over 3, grouped 1,000, scaled 50%, paren (5). Title: Bronze Age. Note: local report."])
    s = Schema.model_validate({
        "recordDescription": "Document with derived and metadata fields",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "diff", "name": "diff", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
            {"id": "rat", "name": "rat", "type": "number", "evidencePolicy": "derived", "calculation": "ratio"},
            {"id": "summary", "name": "summary", "type": "string", "evidencePolicy": "derived"},
            {"id": "notes", "name": "notes", "type": "string", "evidencePolicy": "unverified"},
            {"id": "doc_title", "name": "doc_title", "type": "string", "valueSource": "document"},
            {"id": "doc_note", "name": "doc_note", "type": "string", "valueSource": "document"},
            {"id": "fname", "name": "fname", "type": "string", "valueSource": "source-filename"},
        ],
    })
    src = replace(evidence([p]), source_name="site-report.pdf")
    tools = ArticlePiTools(src, s)
    _read_all(tools)

    a20 = tools.execute("select_span", {"first": p.id, "text": "20"})["anchor"]
    a25 = tools.execute("select_span", {"first": p.id, "text": "25"})["anchor"]
    a1 = tools.execute("select_span", {"first": p.id, "text": "1", "start": p.text.index("1 over")})["anchor"]
    a3 = tools.execute("select_span", {"first": p.id, "text": "3", "start": p.text.index("3,")})["anchor"]
    a1000 = tools.execute("select_span", {"first": p.id, "text": "1,000"})["anchor"]
    a50 = tools.execute("select_span", {"first": p.id, "text": "50"})["anchor"]
    a5 = tools.execute("select_span", {"first": p.id, "text": "5", "start": p.text.index("(5)") + 1})["anchor"]
    a_title = tools.execute("select_span", {"first": p.id, "text": "Bronze Age"})["anchor"]

    # Manual propose for source-filename is refused.
    with pytest.raises(ValueError, match="automatically"):
        tools.execute("propose", {"field": "fname", "value": "other.pdf", "ungroundedReason": "test"}, capture_id="c-fn")

    # Calculation guard rails.
    with pytest.raises(ValueError, match="repeat the same printing"):
        tools.execute("propose", {"field": "diff", "operands": [a20, a20]}, capture_id="c-dup")
    with pytest.raises(ValueError, match="ambiguous decimal"):
        tools.execute("propose", {"field": "diff", "operands": [a1000, a20]}, capture_id="c-amb")
    with pytest.raises(ValueError, match="scaled operand"):
        tools.execute("propose", {"field": "diff", "operands": [a50, a20]}, capture_id="c-pct")
    with pytest.raises(ValueError, match="scaled operand"):
        tools.execute("propose", {"field": "diff", "operands": [a5, a20]}, capture_id="c-paren")
    with pytest.raises(ValueError, match="represented exactly"):
        tools.execute("propose", {"field": "rat", "operands": [a1, a3]}, capture_id="c-rat")
    with pytest.raises(ValueError, match="calculated operands"):
        tools.execute("propose", {"field": "diff", "value": 99, "operands": [a25, a20]}, capture_id="c-wrong")

    batch = tools.execute("propose", {
        "items": [
            {"field": "diff", "operands": [a25, a20], "premises": [a_title]},
            {"field": "summary", "value": "Inventory increased by 5.", "premises": [a20, a25]},
            {"field": "notes", "value": "Observed during audit."},
            {"field": "doc_title", "anchor": a_title},
            {"field": "doc_note", "value": "Reading A"},
            {"field": "doc_note", "value": "Reading B"},
        ],
    }, capture_id="c-ok")
    c_diff, c_summary, c_notes, c_doc_title, _, _ = batch["candidates"]
    assert c_diff["value"] == 5 and c_diff["evidence"]["verbatim"] is False
    assert len(c_diff["evidence"]["context"]) == 3
    assert c_summary["evidence"]["verbatim"] is False and len(c_summary["evidence"]["context"]) == 2
    assert c_notes["evidence"] is None
    assert c_doc_title["value"] == "Bronze Age" and c_doc_title["evidence"] is None

    # Auto-populated source-filename does not need to be in absentFields.
    tools.execute("finish", {"absentFields": ["rat"]})
    artifact = tools.artifact()
    assert artifact["records"] == [{
        "diff": 5,
        "rat": None,
        "summary": "Inventory increased by 5.",
        "notes": "Observed during audit.",
        "doc_title": "Bronze Age",
        "doc_note": None,
        "fname": "site-report.pdf",
    }]
    assert artifact["unverified"] == ["doc_title", "doc_note"]
    assert artifact["disagreements"] == [{
        "path": ["doc_note"],
        "names": ["doc_note"],
        "alternatives": [
            {"value": "Reading A", "segments": ["p1_s0"]},
            {"value": "Reading B", "segments": ["p1_s0"]},
        ],
    }]
    assert [link["path"] for link in artifact["evidence"]] == [
        ["records", 0, "diff"],
        ["records", 0, "summary"],
    ]


def test_status_pages_one_wide_object_at_8k_and_keeps_paths_and_field_guidance():
    children = [{"id": f"f{i}", "name": f"quantity_{i}", "type": "string"} for i in range(90)]
    children[-1].update(allowedValues=["large", "small"], description="Printed size class.")
    root = {"id": "meta", "name": "metadata", "type": "object", "children": children}
    source = evidence(passages(["Printed size class: large."]))
    tools = ArticlePiTools(source, schema(root))
    fields = []
    cursor = 0
    while True:
        allowance = 2048 if cursor == 0 else 1024
        page = tools.execute("status", {"cursor": cursor}, read_bytes=allowance)
        assert read_wire_size(page) <= allowance
        fields.extend(page["fields"])
        if page.get("nextCursor") is None:
            break
        assert page["nextCursor"] == len(fields)
        cursor = page["nextCursor"]
    assert fields[0]["id"] == "meta" and fields[0]["coverage"] == {"unprocessed": 90}
    assert [field["id"] for field in fields[1:]] == [child["id"] for child in children]
    assert all(field["parent"] == ["meta"] for field in fields[1:])
    assert fields[-1]["description"] == "Printed size class."
    assert fields[-1]["allowedValues"] == ["large", "small"]


def test_tool_definitions_fit_compact_wire_budget():
    wire = canonical(ArticlePiTools.definitions).encode("utf-8")
    assert len(wire) <= 3342
    for definition in ArticlePiTools.definitions:
        assert "$defs" not in canonical(definition)
        assert definition["parameters"]["type"] == "object"


def test_single_anchor_derived_synthesis_and_nonverbatim_document_or_unverified():
    p, = passages(["Stratigraphy shows two burning layers above bedrock."])
    s = Schema.model_validate({
        "recordDescription": "Doc with anchored non-verbatim derived/unverified/document fields",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "summary", "name": "summary", "type": "string", "evidencePolicy": "derived"},
            {"id": "notes", "name": "notes", "type": "string", "evidencePolicy": "unverified"},
            {"id": "doc_topic", "name": "doc_topic", "type": "string", "valueSource": "document"},
        ],
    })
    tools = ArticlePiTools(evidence([p]), s)
    _read_all(tools)
    anchor = tools.execute("select_span", {"first": p.id, "text": "two burning layers"})["anchor"]

    batch = tools.execute("propose", {
        "items": [
            {"field": "summary", "value": "Two fire events predating abandonment.", "anchor": anchor},
            {"field": "notes", "value": "Likely Archaic horizon.", "anchor": anchor},
            {"field": "doc_topic", "value": "Stratigraphic burning report", "anchor": anchor},
        ],
    }, capture_id="single-anchor")
    c_sum, c_notes, c_doc = batch["candidates"]
    assert c_sum["value"] == "Two fire events predating abandonment."
    assert c_sum["evidence"]["verbatim"] is False
    assert len(c_sum["evidence"]["context"]) == 1
    assert c_notes["value"] == "Likely Archaic horizon."
    assert c_notes["evidence"] is None
    assert c_doc["value"] == "Stratigraphic burning report"
    assert c_doc["evidence"] is None


def test_full_article_schema_compiles_for_typescript_contract_and_deterministic_json_export(tmp_path):
    p1, = passages([
        "Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. "
        "Count 12 or 14. Opening 20 closing 25. Verified TRUE. Ceramic site Ostia. Inspector A. Tag clay.",
    ])
    header, p2 = passages([
        "PAGE HEADER",
        "Second line continuation. Vessel is completely preserved. Inspector B. Find Jar-1 subtag rim.",
    ], page=2)
    header = replace(header, label="PageHeader")

    raw_schema = {
        "recordDescription": "Full Article schema verification",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "summary_text", "name": "summary_text", "type": "verbatim-string"},
            {"id": "found_on", "name": "found_on", "type": "date"},
            {"id": "weight", "name": "weight", "type": "number"},
            {"id": "count", "name": "count", "type": "integer"},
            {"id": "verified", "name": "verified", "type": "boolean"},
            {"id": "material", "name": "material", "type": "string", "allowedValues": ["ceramic", "bronze"]},
            {
                "id": "meta",
                "name": "meta",
                "type": "object",
                "children": [
                    {"id": "site", "name": "site", "type": "string"},
                    {"id": "inspector", "name": "inspector", "type": "string"},
                    {"id": "optional_note", "name": "optional_note", "type": "string"},
                ],
            },
            {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
            {
                "id": "finds",
                "name": "finds",
                "type": "array",
                "children": [
                    {"id": "find_name", "name": "find_name", "type": "string"},
                    {"id": "subtags", "name": "subtags", "type": "array", "itemType": "string"},
                ],
            },
            {"id": "span", "name": "span", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
            {"id": "synthesis", "name": "synthesis", "type": "string", "evidencePolicy": "derived"},
            {"id": "notes", "name": "notes", "type": "string", "evidencePolicy": "unverified"},
            {"id": "doc_title", "name": "doc_title", "type": "string", "valueSource": "document"},
            {"id": "fname", "name": "fname", "type": "string", "valueSource": "source-filename"},
        ],
    }
    schema_obj = Schema.model_validate(raw_schema)
    src = replace(evidence([p1, header, p2]), source_name="ostia-report.pdf")
    tools = ArticlePiTools(src, schema_obj)
    _read_all(tools)

    a_desc = tools.execute("select_span", {"first": p1.id, "last": p2.id, "prefix": "Long description", "suffix": "continuation."})["anchor"]
    a_date = tools.execute("select_span", {"first": p1.id, "text": "8 marzo 2024"})["anchor"]
    a_weight = tools.execute("select_span", {"first": p1.id, "text": "1,25"})["anchor"]
    a_c1 = tools.execute("select_span", {"first": p1.id, "text": "12"})["anchor"]
    a_c2 = tools.execute("select_span", {"first": p1.id, "text": "14"})["anchor"]
    a_bool = tools.execute("select_span", {"first": p1.id, "text": "TRUE"})["anchor"]
    a_mat = tools.execute("select_span", {"first": p1.id, "text": "Ceramic"})["anchor"]
    a_site = tools.execute("select_span", {"first": p1.id, "text": "Ostia"})["anchor"]
    a_ins_a = tools.execute("select_span", {"first": p1.id, "text": "Inspector A"})["anchor"]
    a_ins_b = tools.execute("select_span", {"first": p2.id, "text": "Inspector B"})["anchor"]
    a_tag = tools.execute("select_span", {"first": p1.id, "text": "clay"})["anchor"]
    a_jar = tools.execute("select_span", {"first": p2.id, "text": "Jar-1"})["anchor"]
    a_rim = tools.execute("select_span", {"first": p2.id, "text": "rim", "start": p2.text.index("subtag rim") + len("subtag ")})["anchor"]
    a_20 = tools.execute("select_span", {"first": p1.id, "text": "20", "start": p1.text.index("Opening 20") + len("Opening ")})["anchor"]
    a_25 = tools.execute("select_span", {"first": p1.id, "text": "25", "start": p1.text.index("closing 25") + len("closing ")})["anchor"]
    a_doc = tools.execute("select_span", {"first": p2.id, "text": "Vessel is completely preserved."})["anchor"]

    tools.execute("propose", {
        "items": [
            {"field": "summary_text", "anchor": a_desc},
            {"field": "found_on", "anchor": a_date},
            {"field": "weight", "anchor": a_weight},
            {"field": "count", "anchor": a_c1},
            {"field": "count", "anchor": a_c2},
            {"field": "verified", "anchor": a_bool},
            {"field": "material", "anchor": a_mat, "value": "ceramic"},
            {"path": ["meta", "site"], "anchor": a_site},
            {"path": ["meta", "inspector"], "anchor": a_ins_a},
            {"path": ["meta", "inspector"], "anchor": a_ins_b},
            {"field": "tags", "occurrence": 0, "anchor": a_tag},
            {"path": ["finds", 0, "find_name"], "anchor": a_jar},
            {"path": ["finds", 0, "subtags", 0], "anchor": a_rim},
            {"field": "span", "operands": [a_25, a_20]},
            {"field": "synthesis", "value": "Completely preserved ceramic vessel.", "anchor": a_doc},
            {"field": "notes", "value": "Check storage box 4."},
            {"field": "doc_title", "anchor": a_doc},
        ],
    }, capture_id="full-1")
    tools.execute("finish", {
        "absentFields": [["meta", "optional_note"]],
        "completeLists": [["tags"], ["finds"], ["finds", 0, "subtags"]],
    })

    result = {**tools.artifact(), "strategy": "article"}
    captured: list[dict] = []

    class _MockLease:
        attempt = "11111111-1111-4111-8111-111111111111"
        state = {
            "generation": 1,
            "source": {"sourceRevisionId": "22222222-2222-4222-8222-222222222222", "generation": 1},
            "selection": {
                "id": "33333333-3333-4333-8333-333333333333",
                "schemaRevisionId": "44444444-4444-4444-8444-444444444444",
                "schemaTree": raw_schema,
            },
        }

        def call(self, routine, *args):
            if routine == "historical_coverage":
                return {"snapshot": None, "manifest": {"coverage": {"reprocessValueIds": []}}}
            if routine == "read_latest_snapshot":
                return None
            if routine == "publish_snapshot":
                captured.extend(args[2])
                return {}
            raise AssertionError(f"unexpected routine {routine}")

    publish_final(_MockLease(), result)

    # Validate Python-compiled values directly against TypeScript's durableValueSchema & durableJsonResults.
    payload_file = tmp_path / "published.json"
    payload_file.write_text(json.dumps({
        "values": captured,
        "schemaNodes": raw_schema["schemaNodes"],
        "schemaRevisionId": "44444444-4444-4444-8444-444444444444",
    }))
    repo_root = Path(__file__).resolve().parents[3]
    ts_script = """
import { readFileSync } from "node:fs";
import { durableValueSchema } from "extraction/durable-contract";
import { durableJsonResults } from "./src/json.js";

const payload = JSON.parse(readFileSync(process.argv[1], "utf8"));
const parsed = payload.values.map((v) => durableValueSchema.parse(v));
const nodeById = new Map(payload.schemaNodes.map((n) => [n.id, n]));
const exportValues = parsed.map((v) => ({
  ...v,
  node: nodeById.get(v.fieldId),
  schemaRevisionId: payload.schemaRevisionId,
  correction: null,
}));
const initialJson = durableJsonResults(exportValues);
const afterEditValues = exportValues.map((v) =>
  v.fieldId === "notes"
    ? { ...v, correction: { decision: { action: "EDITED", value: "Manual researcher note" } } }
    : v
);
const editedJson = durableJsonResults(afterEditValues);
console.log(JSON.stringify({ initialJson, editedJson }));
"""
    proc = subprocess.run(
        ["pnpm", "--filter", "extraction-result-export", "exec", "tsx", "--input-type=module", "-e", ts_script, str(payload_file)],
        text=True,
        capture_output=True,
        cwd=repo_root,
        check=False,
    )
    assert proc.returncode == 0, f"tsx failed ({proc.returncode}):\n{proc.stderr}\n{proc.stdout}"
    exported = json.loads(proc.stdout)
    initial_json = exported["initialJson"]
    assert initial_json["document"] == {
        "doc_title": "Vessel is completely preserved.",
        "fname": "ostia-report.pdf",
    }
    assert initial_json["records"] == [{
        "summary_text": (
            "Long description on first line. Amphora dated 8 marzo 2024. Weight 1,25 kg. "
            "Count 12 or 14. Opening 20 closing 25. Verified TRUE. Ceramic site Ostia. Inspector A. Tag clay.\n"
            "Second line continuation."
        ),
        "found_on": "2024-03-08",
        "weight": 1.25,
        "count": None,
        "verified": True,
        "material": "ceramic",
        "meta": {"site": "Ostia", "inspector": None, "optional_note": None},
        "tags": ["clay"],
        "finds": [{"find_name": "Jar-1", "subtags": ["rim"]}],
        "span": 5,
        "synthesis": "Completely preserved ceramic vessel.",
        "notes": "Check storage box 4.",
    }]
    disagree_fields = {(d["field"], tuple(d["path"])) for d in initial_json["disagreements"]}
    assert disagree_fields == {("count", ()), ("meta", ("inspector",))}
    assert exported["editedJson"]["records"][0]["notes"] == "Manual researcher note"
