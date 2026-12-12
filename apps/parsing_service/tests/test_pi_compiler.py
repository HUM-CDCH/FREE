"""Unit tests for the pure per-leaf Pi Article compiler (`pi_values.py`)."""
from __future__ import annotations

from dataclasses import replace
import json

import pytest

from kei_exp.kie.passages import Passage
from kei_exp.kie.extract.pi_values import (
    ArticleCompiler,
    SchemaIndex,
    any_saved_value,
    compile_record,
    expand_block_range,
    format_name_path,
    parse_name_path,
    require_storable,
    select_pi_pointer,
)
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.source_batch import select_pointer
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.extract.value_mark import place_links
from tests.test_extract_stages import evidence, passages


def schema(*nodes):
    return Schema.model_validate({
        "recordDescription": "One document",
        "recordScope": "document",
        "schemaNodes": list(nodes) or [{"id": "t", "name": "title", "type": "string"}],
    })


def test_parse_name_path_valid_and_invalid():
    assert parse_name_path("title") == ("title",)
    assert parse_name_path("publication.journal") == ("publication", "journal")
    assert parse_name_path("authors[0].name") == ("authors", 0, "name")
    assert parse_name_path("tags[12]") == ("tags", 12)
    assert parse_name_path("matrix[0][1]") == ("matrix", 0, 1)

    for bad in [
        "", " ", " title", "title ", ".title", "title.", "a..b", "tags[]",
        "tags[-1]", "tags[01]", "tags[abc]", "[0]", "a[0]b", "a]b", "a[0",
    ]:
        with pytest.raises(ValueError):
            parse_name_path(bad)


def test_require_storable_enforces_safe_json_numbers_and_unicode():
    require_storable({"ok": "text", "int": 2**53 - 1, "neg": -(2**53 - 1), "f": 1.5, "flag": True, "none": None})
    for bad in [
        "a\0b",
        "bad\ud800",
        {"\0": "key"},
        {"n": 2**53},
        {"n": -(2**53)},
        {"n": float("nan")},
        {"n": float("inf")},
        [{"n": float("-inf")}],
    ]:
        with pytest.raises(ValueError):
            require_storable(bad)


def test_schema_index_rejects_non_document_scope_and_duplicate_nested_ids():
    with pytest.raises(ValueError, match="document Record Scope"):
        SchemaIndex(Schema.model_validate({
            "recordDescription": "Catalog records",
            "recordScope": "records",
            "schemaNodes": [{"id": "t", "name": "title", "type": "string"}],
        }))
    with pytest.raises(ValueError, match="unique field IDs"):
        SchemaIndex(schema({
            "id": "outer",
            "name": "outer",
            "type": "object",
            "children": [
                {"id": "dup", "name": "a", "type": "string"},
                {"id": "dup", "name": "b", "type": "string"},
            ],
        }))


def test_pointer_code_point_offsets_and_escape():
    text = "🏺 e\u0301 repeats e\u0301 and @at"
    item, = passages([text])
    source = evidence([item])
    s = schema(
        {"id": "t", "name": "title", "type": "string"},
        {"id": "at", "name": "at_literal", "type": "string"},
        {"id": "wrapped", "name": "wrapped_at", "type": "string"},
        {"id": "n", "name": "n", "type": "integer"},
    )
    at = text.index("e\u0301")
    out = compile_record({
        "title": {"value": "e\u0301", "sources": [f"@1|{text[at:at+2]}"]},
    }, s, source)
    assert out.leaf_errors == [(("title",), "boundary is absent or ambiguous")]
    assert out.fields["title"] is None

    # Escaped @@ literal and {"value": "@..."} literal
    out = compile_record({
        "title": "@1|repeats",
        "at_literal": "@@at",
        "wrapped_at": {"value": "@at"},
        "n": "@@123",
    }, s, source)
    assert out.fields == {"title": "repeats", "at_literal": "@at", "wrapped_at": "@at", "n": None}
    assert len(out.leaf_errors) == 1 and out.leaf_errors[0][0] == ("n",)
    assert out.links[0]["location"]["raw"] == "repeats"
    pos = text.index("repeats")
    assert out.links[0]["location"]["spans"] == [{"segment": item.id, "start": pos, "end": pos + len("repeats")}]


@pytest.mark.parametrize(("kind", "raw", "proposed", "expected", "location"), [
    ("number", "1.234", 1.234, 1.234, False),
    ("number", "about eighteen", 18, 18, False),
    ("boolean", "TRUE", True, True, True),
    ("date", "8 marzo 2024", None, "2024-03-08", True),
    ("date", "03/08/2024", "2024-03-08", "2024-03-08", False),
    ("string", "Amphora", "storage jar", "storage jar", False),
])
def test_normalized_printings_and_contextual_readings(kind, raw, proposed, expected, location):
    item, = passages([f"Find: {raw}."])
    s = schema({"id": "f", "name": "find", "type": kind})
    val = f"@1|{raw}" if proposed is None else {"value": proposed, "sources": [f"@1|{raw}"]}
    out = compile_record({"find": val}, s, evidence([item]))
    assert not out.leaf_errors
    assert out.fields["find"] == expected
    link, = out.links
    assert not link["verbatim"] and link["linked_by"] == "model"
    if location:
        assert link["location"]["raw"] == raw
    else:
        assert "location" not in link and link["context"]


def test_wrapped_value_validation_errors():
    item, = passages(["Alpha Beta"])
    s = schema({"id": "t", "name": "title", "type": "string"})
    for bad in [
        {"value": None, "sources": ["@1"]},
        {"value": "Alpha", "sources": []},
        {"value": "Alpha", "sources": ["@@not-a-pointer"]},
        {"value": "Alpha", "extra": 1},
    ]:
        out = compile_record({"title": bad}, s, evidence([item]))
        assert out.fields["title"] is None and len(out.leaf_errors) == 1


def test_array_compaction_drops_nulls_and_empty_objects_and_remaps_links():
    p, = passages(["Jar Bowl Rim"])
    s = schema(
        {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
        {"id": "finds", "name": "finds", "type": "array", "children": [
            {"id": "name", "name": "name", "type": "string"},
            {"id": "sub", "name": "sub", "type": "array", "itemType": "string"},
        ]},
    )
    raw = {
        "tags": [None, "@1|Jar", None, "@1|Bowl"],
        "finds": [
            None,
            {"name": None, "sub": [None]},
            {"name": "@1|Bowl", "sub": [None, "@1|Rim"]},
        ],
    }
    out = compile_record(raw, s, evidence([p]))
    assert not out.leaf_errors
    assert out.fields == {
        "tags": ["Jar", "Bowl"],
        "finds": [{"name": "Bowl", "sub": ["Rim"]}],
    }
    assert out.raw == {
        "tags": ["@1|Jar", "@1|Bowl"],
        "finds": [{"name": "@1|Bowl", "sub": ["@1|Rim"]}],
    }
    link_paths = [link["path"] for link in out.links]
    assert link_paths == [
        ["records", 0, "tags", 0],
        ["records", 0, "tags", 1],
        ["records", 0, "finds", 0, "name"],
        ["records", 0, "finds", 0, "sub", 0],
    ]
    assert ("records", 0, "finds", 0) in out.item_segments
    assert ("records", 0, "finds", 0, "sub", 0) in out.item_segments


def test_pdf_value_marks_and_mid_run_publish(tmp_path):
    from tests.test_durable_extraction import MemoryLease
    from tests.test_value_mark import assert_at, block, write_pdf

    lines = [(72, 100, "Amphora 4 of 12")]
    write_pdf(tmp_path / "input.pdf", [lines])
    passage = block(lines[0][2], lines)
    source = evidence([passage])
    tree = {
        "recordDescription": "Doc",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "t", "name": "title", "type": "string"},
            {"id": "u", "name": "unproduced", "type": "string"},
            {"id": "d", "name": "docNote", "type": "string", "valueSource": "document"},
        ],
    }
    s = Schema.model_validate(tree)
    out = compile_record({"title": "@1|Amphora"}, s, source, source_name="s")
    assert any_saved_value(out, s)
    place_links(out.links, source.passages, tmp_path / "input.pdf")
    (box,) = out.links[0]["value_boxes_pt"]
    assert_at(box, 72, 100, 0, 7)

    lease = MemoryLease(tree)
    produced = out.record_field_ids | out.document_field_ids
    partial_fields = {n.name: out.fields[n.name] for n in s.nodes if n.id in produced}
    progress = {"runtime": "pi-native-session-v3", "attemptId": lease.attempt, "sourceName": "s", "state": out.raw}
    publish_final(
        lease,
        {"strategy": "article", "records": [partial_fields], "evidence": out.links,
         "disagreements": [], "completeness": {"processing": False}, "piProgress": progress},
        final=False,
    )
    snap, = lease.publications.values()
    assert "finalizedAttempt" not in snap["coverage"]
    assert snap["coverage"]["incomplete"] is True
    saved, = snap["values"]
    assert saved["fieldId"] == "t" and saved["modelValue"] == "Amphora" and saved["processing"] == "saved"
    assert snap["coverage"]["diagnostics"]["piProgress"] == progress


def test_coarse_input_readings_and_unparseable_numeric_fragments():
    first, second = passages(["true 7 1,5", "river bank 1e5 10/20 12-34"])
    source = evidence([replace(first, extent="input"), second])
    s = schema(
        {"id": "flag", "name": "flag", "type": "boolean"},
        {"id": "count", "name": "count", "type": "integer"},
        {"id": "ratio", "name": "ratio", "type": "number"},
        {"id": "label", "name": "label", "type": "string"},
        {"id": "bad", "name": "bad", "type": "number"},
    )
    out = compile_record({
        "flag": "@1|true",
        "count": "@1|7",
        "ratio": "@1|1,5",
        "label": "@1..2",
    }, s, source)
    assert not out.leaf_errors
    assert out.fields == {
        "flag": True,
        "count": 7,
        "ratio": 1.5,
        "label": "true 7 1,5 river bank 1e5 10/20 12-34",
        "bad": None,
    }
    for link in out.links:
        assert "location" not in link and link["precision"] == "input" and link["context"]

    for frag in ("1e", "10/", "12-"):
        err_out = compile_record({"bad": {"value": 10, "sources": [f"@2|{frag}"]}}, s, source)
        assert err_out.fields["bad"] is None and len(err_out.leaf_errors) == 1


def test_select_pointer_code_point_offsets_and_open_ended_anchors():
    p1, p2, p3 = passages([
        "Alpha 🏺 e\u0301 beta gamma",
        "RUNNING HEADER",
        "delta epsilon zeta",
    ])
    p2 = replace(p2, label="PageHeader")
    src = evidence([p1, p2, p3])
    tools = SourceTools(src)

    # Half-open code-point offsets on single block and ranges (auto-skipping furniture)
    a_start = p1.text.index("🏺")
    a_end = p1.text.index(" beta")
    s1 = select_pi_pointer(f"@1[{a_start}:{a_end}]", tools)
    assert s1["value"] == "🏺 e\u0301"
    assert s1["spans"] == [{"segment": p1.id, "start": a_start, "end": a_end}]

    s2 = select_pi_pointer(f"@1[{a_start}:]", tools)
    assert s2["value"] == p1.text[a_start:]
    s3 = select_pi_pointer(f"@1[:{a_end}]", tools)
    assert s3["value"] == p1.text[:a_end]

    s4 = select_pi_pointer(f"@1[{a_start}:]..3", tools)
    assert s4["value"] == p1.text[a_start:] + "\n" + p3.text
    assert s4["spans"] == [
        {"segment": p1.id, "start": a_start, "end": len(p1.text)},
        {"segment": p3.id, "start": 0, "end": len(p3.text)},
    ]

    end3 = p3.text.index(" zeta")
    s5 = select_pi_pointer(f"@1..3[:{end3}]", tools)
    assert s5["value"] == p1.text + "\n" + p3.text[:end3]
    s6 = select_pi_pointer(f"@1[{a_start}:]..3[:{end3}]", tools)
    assert s6["value"] == p1.text[a_start:] + "\n" + p3.text[:end3]

    # Open-ended boundary anchors
    s7 = select_pi_pointer("@1|beta|", tools)
    assert s7["value"] == "beta gamma"
    s8 = select_pi_pointer("@1..3|beta|", tools)
    assert s8["value"] == "beta gamma\ndelta epsilon zeta"
    s9 = select_pi_pointer("@1..3||epsilon", tools)
    assert s9["value"] == p1.text + "\ndelta epsilon"
    s10 = select_pi_pointer("@1||beta", tools)
    assert s10["value"] == p1.text[: p1.text.index("beta") + len("beta")]

    for bad in ("@1[:]", "@1||", "@1..3||", "@1|", "@1[0:5]|Alpha", "@1[0:5]..3"):
        with pytest.raises(ValueError):
            select_pi_pointer(bad, tools)

    # P1 #4: Shared source_batch.select_pointer grammar remains completely isolated from Pi slice/open-boundary syntax
    with pytest.raises(ValueError, match="unrecognized source selection"):
        select_pointer("@1[0:2]", tools, set(), raw=True)
    pipe_tools = SourceTools(evidence(passages(["left | right"])))
    assert select_pointer("@1||", pipe_tools, set(), raw=True)["value"] == "|"


def test_verbatim_pointer_enforcement_and_plain_string_direct_pointer_spans():
    p1, p2 = passages(["OCR   raw 'text' - 2024.", "English report."])
    src = evidence([p1, p2])
    s = schema(
        {"id": "v", "name": "quoted_verbatim", "type": "verbatim-string"},
        {"id": "vu", "name": "unverified_verbatim", "type": "verbatim-string", "evidencePolicy": "unverified"},
        {"id": "plain", "name": "plain_text", "type": "string"},
        {"id": "lang", "name": "primary_language", "type": "string"},
    )
    # Quoted non-enum verbatim-string rejects unanchored literals, @@ escapes, non-verbatim {value, sources},
    # empty sources, and pointer-wrapped {value: "@1", sources: [...]}
    for bad in (
        "OCR raw",
        "@@literal",
        {"value": p1.text},
        {"value": "OCR raw text", "sources": ["@1"]},
        {"value": "2024", "sources": []},
        {"value": "@1", "sources": ["@1"]},
    ):
        err = compile_record({"quoted_verbatim": bad}, s, src)
        assert err.fields["quoted_verbatim"] is None and len(err.leaf_errors) == 1
    non_verbatim_err = compile_record({"quoted_verbatim": {"value": "OCR raw text", "sources": ["@1"]}}, s, src)
    assert "not found verbatim in cited source(s)" in non_verbatim_err.leaf_errors[0][1]

    # Exact verbatim substring {value, sources} grounds to exact [start, end] character spans with verbatim=True
    sub_out = compile_record({"quoted_verbatim": {"value": "'text' - 2024", "sources": ["@1"]}}, s, src)
    assert not sub_out.leaf_errors
    assert sub_out.fields["quoted_verbatim"] == "'text' - 2024"
    sub_link = sub_out.links[0]
    assert sub_link["verbatim"] is True
    sub_start = p1.text.index("'text' - 2024")
    assert sub_link["location"] == {
        "raw": "'text' - 2024",
        "spans": [{"segment": p1.id, "start": sub_start, "end": sub_start + len("'text' - 2024")}],
    }

    # Multi-block verbatim substring across '\n'-joined cited blocks grounds to exact multi-segment spans
    cross_literal = "2024.\nEnglish"
    for cross_sources in (["@1..2"], ["@1", "@2"]):
        cross_out = compile_record({"quoted_verbatim": {"value": cross_literal, "sources": cross_sources}}, s, src)
        assert not cross_out.leaf_errors
        assert cross_out.fields["quoted_verbatim"] == cross_literal
        assert cross_out.links[0]["verbatim"] is True
        assert cross_out.links[0]["location"] == {
            "raw": cross_literal,
            "spans": [
                {"segment": p1.id, "start": p1.text.index("2024."), "end": len(p1.text)},
                {"segment": p2.id, "start": 0, "end": len("English")},
            ],
        }

    # Table-cell verbatim substring grounding with cell.start > 0 works for BOTH @1/r1_c1 and bare @1 table citations
    from kei_exp.pagefile import PageTable, TableCell
    tbl_text = "Summary 1\nField\tValue\nSite\tExcavated in 2013 at Ostia\n"
    tbl_cells = []
    for row, col, val in [(0, 0, "Field"), (0, 1, "Value"), (1, 0, "Site"), (1, 1, "Excavated in 2013 at Ostia")]:
        c_start = tbl_text.index(val)
        tbl_cells.append(TableCell(
            cell_id=f"r{row}_c{col}", row=row, column=col, rowspan=1, colspan=1,
            role="column_header" if row == 0 else "data", text=val,
            start=c_start, end=c_start + len(val), bbox_pt=(10.0, 20.0, 100.0, 40.0),
        ))
    tbl = replace(passages([tbl_text])[0], label="Table", table=PageTable(
        rows=2, columns=2, cells=tbl_cells, producer="docling"))
    tbl_src = evidence([tbl])
    target_cell = next(c for c in tbl.table.cells if c.cell_id == "r1_c1")
    assert target_cell.start > 0
    expected_start = target_cell.start + target_cell.text.index("2013")
    for tbl_source in ("@1/r1_c1", "@1"):
        tbl_out = compile_record({"quoted_verbatim": {"value": "2013", "sources": [tbl_source]}}, s, tbl_src)
        assert not tbl_out.leaf_errors
        assert tbl_out.fields["quoted_verbatim"] == "2013"
        tbl_link = tbl_out.links[0]
        assert tbl_link["verbatim"] is True
        assert tbl_link["cell"] == "r1_c1"
        assert tbl_link["precision"] == "cell"
        assert tbl_link["location"] == {
            "raw": "2013",
            "spans": [{"segment": tbl.id, "start": expected_start, "end": expected_start + 4}],
        }
    # Bare @1 on a table also grounds non-cell caption/footnote substrings
    cap_out = compile_record({"quoted_verbatim": {"value": "Summary 1", "sources": ["@1"]}}, s, tbl_src)
    assert not cap_out.leaf_errors
    assert cap_out.fields["quoted_verbatim"] == "Summary 1"
    assert cap_out.links[0]["verbatim"] is True
    assert cap_out.links[0]["cell"] is None
    assert cap_out.links[0]["location"] == {
        "raw": "Summary 1",
        "spans": [{"segment": tbl.id, "start": 0, "end": len("Summary 1")}],
    }

    # Quoted verbatim-string accepts @ pointer; unverified verbatim accepts literal;
    # plain string accepts normalized {value, sources} AND direct @ pointer preserves exact canonical OCR & location.spans
    out = compile_record({
        "quoted_verbatim": "@1",
        "unverified_verbatim": "Free note",
        "plain_text": "@1",
        "primary_language": {"value": "en", "sources": ["@2|English"]},
    }, s, src)
    assert not out.leaf_errors
    assert out.fields == {
        "quoted_verbatim": p1.text,
        "unverified_verbatim": "Free note",
        "plain_text": p1.text,
        "primary_language": "en",
    }
    by_path = {tuple(link["path"]): link for link in out.links}
    assert by_path[("records", 0, "quoted_verbatim")]["location"]["spans"] == [
        {"segment": p1.id, "start": 0, "end": len(p1.text)}
    ]
    plain_link = by_path[("records", 0, "plain_text")]
    assert plain_link["verbatim"] is True
    assert plain_link["location"] == {
        "raw": p1.text,
        "spans": [{"segment": p1.id, "start": 0, "end": len(p1.text)}],
    }
    assert "location" not in by_path[("records", 0, "primary_language")]


def test_expand_block_range_joins_cuts_composition_cross_batch_and_guards():
    p1 = passages(["Ref A start"], page=1)[0]
    p2 = replace(passages(["RUNNING HEADER"], page=1)[0], label="PageHeader", index=1, id="p1_s1")
    p3 = passages(["Ref A continuation"], page=2)[0]
    p4 = passages(["Ref B part1."], page=2)[0]
    p5 = passages(["https://doi.org/10.1000/xyz123.   Ref C full"], page=2)[0]
    p6 = passages(["Ref D one.   Ref E head.   Ref F start."], page=2)[0]
    p7 = passages(["(accessed 2024)."], page=2)[0]
    p8 = passages(["Excluded note"], page=2)[0]
    p9 = passages(["Ref G"], page=2)[0]
    p10 = replace(passages(["10"], page=2)[0], label="PageFooter", index=9, id="p2_s9")
    p11 = passages(["Ref G tail"], page=3)[0]
    all_p = [
        p1, p2,
        replace(p3, index=0, id="p2_s0"),
        replace(p4, index=1, id="p2_s1"),
        replace(p5, index=2, id="p2_s2"),
        replace(p6, index=3, id="p2_s3"),
        replace(p7, index=4, id="p2_s4"),
        replace(p8, index=5, id="p2_s5"),
        replace(p9, index=6, id="p2_s6"),
        p10,
        replace(p11, index=0, id="p3_s0"),
    ]
    src = evidence(all_p)
    tools = SourceTools(src)

    s = schema(
        {
            "id": "refs",
            "name": "references",
            "type": "array",
            "children": [
                {"id": "num", "name": "number", "type": "integer"},
                {"id": "cit", "name": "citation", "type": "string"},
            ],
        },
        {"id": "tags", "name": "tags", "type": "array", "itemType": "verbatim-string"},
    )
    refs_node = s.nodes[0]
    tags_node = s.nodes[1]

    # Batch 1: @1..@9 with whole join across furniture (@3), partial join (@5), multi-cut (@6 passed out of order)
    # composed with whole join (@7), and explicit exclude (@8). Auto-infers field="citation".
    batch1 = expand_block_range(
        {
            "from": "@1",
            "to": 9,
            "exclude": ["@8"],
            "joins": [
                {"block": 3},
                {"block": "@5", "through": "xyz123."},
                {"block": 7},
            ],
            "cuts": [
                {"block": 6, "before": "Ref F start."},
                {"block": "@6", "before": "Ref E head."},
            ],
        },
        refs_node,
        [],
        tools,
    )
    assert batch1 == [
        {"citation": "@1..3"},
        {"citation": f"@4..5[:{p5.text.index('xyz123.') + len('xyz123.')}]"},
        {"citation": f"@5[{p5.text.index('Ref C full')}:{len(p5.text)}]"},
        {"citation": f"@6[0:{len('Ref D one.')}]"},
        {"citation": f"@6[{p6.text.index('Ref E head.')}:{p6.text.index('Ref E head.') + len('Ref E head.')}]"},
        {"citation": f"@6[{p6.text.index('Ref F start.')}:]..7"},
        {"citation": "@9"},
    ]

    # Batch 2: cross-batch boundary join on @11 across furniture @10 extends batch1[-1] (@9 -> @9..11) in place!
    batch2 = expand_block_range(
        {"from": 11, "to": 11, "joins": [{"block": 11}]},
        refs_node,
        batch1,
        tools,
    )
    assert len(batch2) == len(batch1)
    assert batch2[-1] == {"citation": "@9..11"}

    compiled = compile_record({"references": batch2}, s, src)
    assert not compiled.leaf_errors
    assert [r["citation"] for r in compiled.fields["references"]] == [
        "Ref A start Ref A continuation",
        "Ref B part1. https://doi.org/10.1000/xyz123.",  # ZERO trailing whitespace leaked!
        "Ref C full",
        "Ref D one.",
        "Ref E head.",
        "Ref F start. (accessed 2024).",
        "Ref G Ref G tail",
    ]
    # Multi-block plain string links preserve verbatim=True, location.spans, and LF location.raw
    links_by_path = {tuple(lnk["path"]): lnk for lnk in compiled.links}
    ref0_link = links_by_path[("records", 0, "references", 0, "citation")]
    assert ref0_link["verbatim"] is True
    assert ref0_link["location"]["raw"] == "Ref A start\nRef A continuation"
    assert [sp["segment"] for sp in ref0_link["location"]["spans"]] == [p1.id, "p2_s0"]

    # Overlap guard rejects re-saving already covered block unless replace=True
    with pytest.raises(ValueError, match="overlaps already-saved blocks"):
        expand_block_range({"from": 1, "to": 3}, refs_node, batch2, tools)
    replaced = expand_block_range({"from": 1, "to": 3, "joins": [{"block": 3}], "replace": True}, refs_node, batch2, tools)
    assert replaced == [{"citation": "@1..3"}]

    # Rejects joining across an excluded non-furniture block (@8 excluded, trying to join @9 onto @7)
    with pytest.raises(ValueError, match="across non-furniture block @8"):
        expand_block_range({"from": 7, "to": 9, "exclude": [8], "joins": [{"block": 9}]}, refs_node, [], tools)

    # Scalar verbatim-string array works cleanly
    scalar_entries = expand_block_range({"from": 1, "to": 3, "joins": [{"block": 3}]}, tags_node, [], tools)
    assert scalar_entries == ["@1..3"]
    scalar_out = compile_record({"tags": scalar_entries}, s, src)
    assert not scalar_out.leaf_errors
    assert scalar_out.fields["tags"] == ["Ref A start\nRef A continuation"]

    # Prefix numbering extracts integer pointer and strips prefix
    num_src = evidence(passages(["1. First item", "2. Second item"]))
    num_tools = SourceTools(num_src)
    num_entries = expand_block_range(
        {"from": 1, "to": 2, "number": "prefix", "numberField": "number"},
        refs_node,
        [],
        num_tools,
    )
    num_out = compile_record({"references": num_entries}, s, num_src)
    assert not num_out.leaf_errors
    assert num_out.fields["references"] == [
        {"number": 1, "citation": "First item"},
        {"number": 2, "citation": "Second item"},
    ]


def test_expand_block_range_bare_join_structural_guards_and_whole_override():
    # Build a synthetic page with hanging-indented continuation (@2) + unindented partial-continuation (@4)
    # + unindented merged-entries block (@5) + hanging-indented tail (@6).
    items = [
        Passage(id="p1_s0", page=1, index=0, text="Author A, 2020. First entry start without terminal", label="List-item", bbox_pt=(37.6, 10.0, 280.0, 24.0), extent="block"),
        Passage(id="p1_s1", page=1, index=1, text="continuation phrase in hanging indent. Journal of Field Notes 12, 10-20.", label="List-item", bbox_pt=(49.6, 26.0, 280.0, 40.0), extent="block"),
        Passage(id="p1_s2", page=1, index=2, text="Author B, 2021. Second entry title in archive volume 5, pages 295-322.", label="List-item", bbox_pt=(37.6, 44.0, 280.0, 58.0), extent="block"),
        Passage(
            id="p1_s3",
            page=1,
            index=3,
            text="https://doi.org/10.1000/example.0001. Author C, 2022. Third full entry in the same block with journal details 125-128.",
            label="List-item",
            bbox_pt=(37.6, 62.0, 280.0, 86.0),
            extent="block",
        ),
        Passage(
            id="p1_s4",
            page=1,
            index=4,
            text="Author D, 2023. Fourth complete entry ending cleanly 00583.x. Organization E, 2024. Catalog resource online.",
            label="List-item",
            bbox_pt=(37.6, 90.0, 280.0, 114.0),
            extent="block",
        ),
        Passage(id="p1_s5", page=1, index=5, text="(accessed July 14, 2024).", label="List-item", bbox_pt=(49.6, 118.0, 220.0, 130.0), extent="block"),
    ]
    src = evidence(items)
    tools = SourceTools(src)
    s = schema({
        "id": "refs",
        "name": "references",
        "type": "array",
        "children": [{"id": "cit", "name": "citation", "type": "string"}],
    })
    refs_node = s.nodes[0]

    # Bare joins on BOTH @4 (URL + new entry) and @5 (unindented new entry after '.') are rejected together with actionable guidance
    with pytest.raises(ValueError) as exc_info:
        expand_block_range(
            {"from": 1, "to": 6, "joins": [{"block": 2}, {"block": 4}, {"block": 5}, {"block": 6}]},
            refs_node,
            [],
            tools,
        )
    msg = str(exc_info.value)
    assert "bare join on @4" in msg and '"through": "https://doi.org/10.1000/example.0001."' in msg
    assert "Keep all other valid joins and cuts unchanged." in msg
    assert "bare join on unindented @5" in msg and "cuts:" in msg and '"whole": true' in msg

    # Partial join 'through' that consumes the entire block (0 chars remain) is rejected
    with pytest.raises(ValueError) as full_through_err:
        expand_block_range(
            {"from": 3, "to": 4, "joins": [{"block": 4, "through": "125-128."}]},
            refs_node,
            [],
            tools,
        )
    assert "reaches the end of the block (0 chars remain)" in str(full_through_err.value)
    assert '"whole": true' in str(full_through_err.value)

    # Fixing @4 with through and @5 with cuts succeeds cleanly while hanging-indented @2 and @6 pass as bare joins
    fixed = expand_block_range(
        {
            "from": 1,
            "to": 6,
            "joins": [{"block": 2}, {"block": 4, "through": "example.0001."}, {"block": 6}],
            "cuts": [{"block": 5, "before": "Organization E, 2024."}],
        },
        refs_node,
        [],
        tools,
    )
    compiled = compile_record({"references": fixed}, s, src)
    assert not compiled.leaf_errors
    assert [r["citation"] for r in compiled.fields["references"]] == [
        "Author A, 2020. First entry start without terminal continuation phrase in hanging indent. Journal of Field Notes 12, 10-20.",
        "Author B, 2021. Second entry title in archive volume 5, pages 295-322. https://doi.org/10.1000/example.0001.",
        "Author C, 2022. Third full entry in the same block with journal details 125-128.",
        "Author D, 2023. Fourth complete entry ending cleanly 00583.x.",
        "Organization E, 2024. Catalog resource online. (accessed July 14, 2024).",
    ]

    # Explicit whole: true overrides both bare-join guards when genuinely one unbroken item
    overridden = expand_block_range(
        {"from": 1, "to": 6, "joins": [{"block": 2}, {"block": 4, "whole": True}, {"block": 5, "whole": True}, {"block": 6}]},
        refs_node,
        [],
        tools,
    )
    assert len(overridden) == 2

    # Combining whole: true and through is rejected
    with pytest.raises(ValueError, match="cannot combine 'whole' and 'through'"):
        expand_block_range(
            {"from": 3, "to": 4, "joins": [{"block": 4, "through": "example.0001.", "whole": True}]},
            refs_node,
            [],
            tools,
        )


def test_expand_block_range_continuation_prefix_cut_guard():
    items = [
        Passage(id="p1_s0", page=1, index=0, text="Author A, 2020. First entry.", label="List-item", bbox_pt=(10, 10, 280, 24), extent="block"),
        Passage(id="p1_s1", page=1, index=1, text="https://doi.org/10.1000/abc.123. Author B, 2021. Second entry.", label="List-item", bbox_pt=(10, 30, 280, 44), extent="block"),
        Passage(id="p1_s2", page=1, index=2, text="continued lowercase tail. Author C, 2022. Third entry.", label="List-item", bbox_pt=(10, 50, 280, 64), extent="block"),
        Passage(id="p1_s3", page=1, index=3, text="(accessed 2024). Author D, 2023. Fourth entry.", label="List-item", bbox_pt=(10, 70, 280, 84), extent="block"),
        Passage(id="p1_s4", page=1, index=4, text="Author E, 2024. Fifth entry. Organization F, 2025. Sixth entry.", label="List-item", bbox_pt=(10, 90, 280, 104), extent="block"),
    ]
    src = evidence(items)
    tools = SourceTools(src)
    s = schema({
        "id": "refs",
        "name": "references",
        "type": "array",
        "children": [
            {"id": "num", "name": "number", "type": "integer"},
            {"id": "cit", "name": "citation", "type": "string"},
        ],
    })
    refs_node = s.nodes[0]

    # URL/DOI prefix cut without joins is rejected with actionable partial-join hint
    with pytest.raises(ValueError) as url_err:
        expand_block_range(
            {"from": 1, "to": 2, "cuts": [{"block": 2, "before": "Author B, 2021."}]},
            refs_node,
            [],
            tools,
        )
    assert "block @2 cut before 'Author B, 2021.' leaves a continuation fragment" in str(url_err.value)
    assert '"through": "https://doi.org/10.1000/abc.123."' in str(url_err.value)
    assert "Keep all other valid cuts unchanged; do NOT add any other block to joins." in str(url_err.value)

    # Lowercase prefix cut without joins is rejected
    with pytest.raises(ValueError) as low_err:
        expand_block_range(
            {"from": 1, "to": 3, "cuts": [{"block": 3, "before": "Author C, 2022."}]},
            refs_node,
            [],
            tools,
        )
    assert "block @3 cut before 'Author C, 2022.' leaves a continuation fragment" in str(low_err.value)
    assert '"through": "continued lowercase tail."' in str(low_err.value)

    # Continuation punctuation prefix cut without joins is rejected
    with pytest.raises(ValueError) as punct_err:
        expand_block_range(
            {"from": 1, "to": 4, "cuts": [{"block": 4, "before": "Author D, 2023."}]},
            refs_node,
            [],
            tools,
        )
    assert "block @4 cut before 'Author D, 2023.' leaves a continuation fragment" in str(punct_err.value)

    # Normal two-entry block cut (@5) is accepted cleanly
    ok_cut = expand_block_range(
        {"from": 5, "to": 5, "cuts": [{"block": 5, "before": "Organization F, 2025."}]},
        refs_node,
        [{"citation": "@1"}],
        tools,
    )
    compiled = compile_record({"references": ok_cut}, s, src)
    assert [r["citation"] for r in compiled.fields["references"]] == [
        "Author A, 2020. First entry.",
        "Author E, 2024. Fifth entry.",
        "Organization F, 2025. Sixth entry.",
    ]

    # Numbered prefix "(1) ... (2) ..." with number="prefix" is NOT falsely flagged as continuation punctuation
    num_src = evidence(passages(["(1) First numbered. (2) Second numbered."]))
    num_tools = SourceTools(num_src)
    num_entries = expand_block_range(
        {"from": 1, "to": 1, "number": "prefix", "numberField": "number", "cuts": [{"block": 1, "before": "(2)"}]},
        refs_node,
        [{"number": 0, "citation": "Zero"}],
        num_tools,
    )
    assert len(num_entries) == 3

    # Intuitive bare-join + cut composition attaches text[:first_cut].rstrip() to prev and starts next item at first_cut
    composed = expand_block_range(
        {
            "from": 1,
            "to": 2,
            "joins": [{"block": 2}],
            "cuts": [{"block": 2, "before": "Author B, 2021."}],
        },
        refs_node,
        [],
        tools,
    )
    comp_out = compile_record({"references": composed}, s, src)
    assert not comp_out.leaf_errors
    assert [r["citation"] for r in comp_out.fields["references"]] == [
        "Author A, 2020. First entry. https://doi.org/10.1000/abc.123.",
        "Author B, 2021. Second entry.",
    ]

    # Partial-join + cut conflict errors explicitly instruct removing @K from joins if K starts a new item
    with pytest.raises(ValueError) as conflict_eof:
        expand_block_range(
            {
                "from": 1,
                "to": 5,
                "joins": [{"block": 5, "through": "Sixth entry."}],
                "cuts": [{"block": 5, "before": "Organization F, 2025."}],
            },
            refs_node,
            [],
            tools,
        )
    assert "has no text remaining after partial join" in str(conflict_eof.value)
    assert "REMOVE @5 from joins" in str(conflict_eof.value)

    with pytest.raises(ValueError) as conflict_order:
        expand_block_range(
            {
                "from": 1,
                "to": 5,
                "joins": [{"block": 5, "through": "Organization F, 2025."}],
                "cuts": [{"block": 5, "before": "Fifth entry."}],
            },
            refs_node,
            [],
            tools,
        )
    assert "must follow the partial join ending" in str(conflict_order.value)
    assert "REMOVE @5 from joins" in str(conflict_order.value)

    with pytest.raises(ValueError) as conflict_start:
        expand_block_range(
            {
                "from": 1,
                "to": 5,
                "joins": [{"block": 5, "through": "Sixth entry."}],
                "cuts": [{"block": 5, "before": "Author E, 2024."}],
            },
            refs_node,
            [],
            tools,
        )
    assert "'before' matches start of block" in str(conflict_start.value)
    assert "REMOVE @5 from joins" in str(conflict_start.value)


def test_expand_block_range_unsplit_merged_url_guards_keep_whole_and_prefix_aggregation():
    items = [
        Passage(id="p1_s0", page=1, index=0, text="Author A, 2020. First entry without trailing URL, pages 295-322.", label="List-item", bbox_pt=(10, 10, 280, 24), extent="block"),
        Passage(
            id="p1_s1",
            page=1,
            index=1,
            text="https://doi.org/10.1000/lead.001. Author B, 2021. Second full entry in the same block with journal details 125-128.",
            label="List-item",
            bbox_pt=(10, 30, 280, 54),
            extent="block",
        ),
        Passage(
            id="p1_s2",
            page=1,
            index=2,
            text="Author C, 2022. Third entry with OCR spaced DOI https://doi. org/10.1000/j.00583.x. Organization D, 2024. Catalog resource online.",
            label="List-item",
            bbox_pt=(10, 60, 280, 84),
            extent="block",
        ),
        Passage(
            id="p1_s3",
            page=1,
            index=3,
            text="Author E, 2023. Fourth entry with angle-bracketed URL 〈https://example.org/data〉. Institute F, 2025. Digital archive report.",
            label="List-item",
            bbox_pt=(10, 90, 280, 114),
            extent="block",
        ),
        # Safe single-entry URLs that MUST NOT trigger false positives:
        Passage(
            id="p1_s4",
            page=1,
            index=4,
            text="Author G, 2024. Single entry ending cleanly at https://example.org/resource. (accessed July 14, 2024 in digital archive).",
            label="List-item",
            bbox_pt=(10, 120, 280, 144),
            extent="block",
        ),
        Passage(
            id="p1_s5",
            page=1,
            index=5,
            text="Author H, 2024. Single entry with access sentence at https://example.org/page. Accessed July 14, 2024 from the national archive.",
            label="List-item",
            bbox_pt=(10, 150, 280, 174),
            extent="block",
        ),
        Passage(
            id="p1_s6",
            page=1,
            index=6,
            text="Author I, 2024. Single entry with retrieval note at https://example.org/item. Retrieved March 2025 from university repository.",
            label="List-item",
            bbox_pt=(10, 180, 280, 204),
            extent="block",
        ),
    ]
    src = evidence(items)
    tools = SourceTools(src)
    s = schema({
        "id": "refs",
        "name": "references",
        "type": "array",
        "children": [
            {"id": "num", "name": "number", "type": "integer"},
            {"id": "cit", "name": "citation", "type": "string"},
        ],
    })
    refs_node = s.nodes[0]

    # Single-pass aggregation: number='prefix' mismatch + Case A (@2) + Case B (@3, @4) ALL reported in ONE ValueError!
    with pytest.raises(ValueError) as agg_err:
        expand_block_range({"from": 1, "to": 7, "number": "prefix"}, refs_node, [], tools)
    msg = str(agg_err.value)
    assert "range has number='prefix' but blocks have no leading numeric labels" in msg
    assert 'block @2 starts with a URL/DOI continuation followed by a new entry' in msg
    assert '"through": "https://doi.org/10.1000/lead.001."' in msg
    assert 'block @3 appears to merge two entries after an internal URL/DOI' in msg
    assert 'Organization D, 2024.' in msg
    assert 'block @4 appears to merge two entries after an internal URL/DOI' in msg
    assert 'Institute F, 2025.' in msg
    assert "Keep all other valid joins and cuts unchanged." in msg
    # Safe single-entry URLs (@5, @6, @7) MUST NOT be flagged!
    for safe_blk in ("@5", "@6", "@7"):
        assert safe_blk not in msg

    # Applying the exact suggested fixes succeeds in one pass with all 9 entries cleanly separated!
    fixed = expand_block_range(
        {
            "from": 1,
            "to": 7,
            "number": "absent",
            "joins": [{"block": 2, "through": "https://doi.org/10.1000/lead.001."}],
            "cuts": [
                {"block": 3, "before": "Organization D, 2024."},
                {"block": 4, "before": "Institute F, 2025."},
            ],
        },
        refs_node,
        [],
        tools,
    )
    compiled = compile_record({"references": fixed}, s, src)
    assert not compiled.leaf_errors
    assert len(compiled.fields["references"]) == 9
    assert compiled.fields["references"][0]["citation"] == (
        "Author A, 2020. First entry without trailing URL, pages 295-322. https://doi.org/10.1000/lead.001."
    )
    assert compiled.fields["references"][1]["citation"].startswith("Author B, 2021.")
    assert compiled.fields["references"][2]["citation"].endswith("j.00583.x.")
    assert compiled.fields["references"][3]["citation"].startswith("Organization D, 2024.")
    assert compiled.fields["references"][4]["citation"].endswith("〈https://example.org/data〉.")
    assert compiled.fields["references"][5]["citation"].startswith("Institute F, 2025.")

    # keepWhole cleanly overrides both Case A and Case B when genuinely single unbroken items
    kept = expand_block_range(
        {"from": 1, "to": 7, "keepWhole": [2, "@3", 4]},
        refs_node,
        [],
        tools,
    )
    assert len(kept) == 7

    # Valid number='prefix' range with >=50% joined continuation blocks AND cross-batch continuation on rows[0] succeeds
    cont_src = evidence([
        passages(["1. First start", "first continuation", "2. Second start"], page=1)[0],
        replace(passages(["first continuation"], page=1)[0], index=1, id="p1_s1"),
        replace(passages(["2. Second start"], page=1)[0], index=2, id="p1_s2"),
        replace(passages(["second continuation"], page=2)[0], index=0, id="p2_s0"),
        replace(passages(["3. Third start"], page=2)[0], index=1, id="p2_s1"),
        replace(passages(["third continuation"], page=2)[0], index=2, id="p2_s2"),
    ])
    cont_tools = SourceTools(cont_src)
    b1 = expand_block_range(
        {"from": 1, "to": 3, "number": "prefix", "numberField": "number", "joins": [{"block": 2}]},
        refs_node,
        [],
        cont_tools,
    )
    b2 = expand_block_range(
        {"from": 4, "to": 6, "number": "prefix", "numberField": "number", "joins": [{"block": 4}, {"block": 6}]},
        refs_node,
        b1,
        cont_tools,
    )
    cont_out = compile_record({"references": b2}, s, cont_src)
    assert not cont_out.leaf_errors
    assert cont_out.fields["references"] == [
        {"number": 1, "citation": "First start first continuation"},
        {"number": 2, "citation": "Second start second continuation"},
        {"number": 3, "citation": "Third start third continuation"},
    ]


def test_resolve_exact_ambiguity_invalid_trailing_citation_gridless_table_and_at_handle():
    from kei_exp.pagefile import PageTable, TableCell

    # 1) Ambiguous duplicate match across two table cells rejected on bare @1; explicit @1/r2_c1 succeeds
    tbl_text = "Header\tYear\nRowA\t2013\nRowB\t2013\n"
    cells = [
        TableCell(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, role="column_header", text="Header", start=0, end=6, bbox_pt=(0, 0, 40, 10)),
        TableCell(cell_id="r0_c1", row=0, column=1, rowspan=1, colspan=1, role="column_header", text="Year", start=7, end=11, bbox_pt=(50, 0, 90, 10)),
        TableCell(cell_id="r1_c0", row=1, column=0, rowspan=1, colspan=1, role="data", text="RowA", start=12, end=16, bbox_pt=(0, 12, 40, 22)),
        TableCell(cell_id="r1_c1", row=1, column=1, rowspan=1, colspan=1, role="data", text="2013", start=17, end=21, bbox_pt=(50, 12, 90, 22)),
        TableCell(cell_id="r2_c0", row=2, column=0, rowspan=1, colspan=1, role="data", text="RowB", start=22, end=26, bbox_pt=(0, 24, 40, 34)),
        TableCell(cell_id="r2_c1", row=2, column=1, rowspan=1, colspan=1, role="data", text="2013", start=27, end=31, bbox_pt=(50, 24, 90, 34)),
    ]
    tbl = replace(passages([tbl_text])[0], label="Table", table=PageTable(rows=3, columns=2, cells=cells, producer="docling"))
    gridless = replace(passages(["Gridless OCR table: Sample 77"])[0], id="p1_s1", index=1, label="Table", table=None)
    prose = replace(passages(["Contact @handle at Ostia or Ostia."])[0], id="p1_s2", index=2)
    extra = replace(passages(["Unique token XYZ"])[0], id="p1_s3", index=3)
    src = evidence([tbl, gridless, prose, extra])
    s = schema({"id": "v", "name": "val", "type": "verbatim-string"})

    ambig_tbl = compile_record({"val": {"value": "2013", "sources": ["@1"]}}, s, src)
    assert ambig_tbl.fields["val"] is None
    assert "ambiguous across multiple table cells" in ambig_tbl.leaf_errors[0][1]

    disambig_tbl = compile_record({"val": {"value": "2013", "sources": ["@1/r2_c1"]}}, s, src)
    assert not disambig_tbl.leaf_errors
    assert disambig_tbl.links[0]["cell"] == "r2_c1"
    assert disambig_tbl.links[0]["location"]["spans"] == [{"segment": tbl.id, "start": 27, "end": 31}]

    # 2) Early table match MUST NOT skip validation of an invalid trailing citation
    bad_trailing = compile_record({"val": {"value": "RowA", "sources": ["@1", "@999"]}}, s, src)
    assert bad_trailing.fields["val"] is None and len(bad_trailing.leaf_errors) == 1

    # 3) Gridless Table passage (label="Table", table=None) grounds exact non-cell substring
    gridless_out = compile_record({"val": {"value": "Sample 77", "sources": ["@2"]}}, s, src)
    assert not gridless_out.leaf_errors
    assert gridless_out.fields["val"] == "Sample 77"
    assert gridless_out.links[0]["verbatim"] is True
    assert gridless_out.links[0]["location"]["spans"] == [{"segment": gridless.id, "start": 20, "end": 29}]

    # 4) Repeated prose occurrence rejected as ambiguous; deduplicated overlapping citations succeed
    ambig_prose = compile_record({"val": {"value": "Ostia", "sources": ["@3"]}}, s, src)
    assert ambig_prose.fields["val"] is None and "multiple times" in ambig_prose.leaf_errors[0][1]
    dedup_ok = compile_record({"val": {"value": "XYZ", "sources": ["@4", "@3..4"]}}, s, src)
    assert not dedup_ok.leaf_errors and dedup_ok.fields["val"] == "XYZ"

    # 5) Valid wrapped literal starting with '@' (@handle) is accepted on quoted verbatim-string
    handle_out = compile_record({"val": {"value": "@handle", "sources": ["@3"]}}, s, src)
    assert not handle_out.leaf_errors and handle_out.fields["val"] == "@handle"
    assert handle_out.links[0]["verbatim"] is True


def test_p2_wrapped_range_overlap_continuation_bool_block_ref_dotted_names_and_multilingual_url_guard():
    # 1) Wrapped {value, sources} array items are recognized by range overlap detection & cross-batch continuation
    src = evidence(passages(["Prefix item Alpha", "continued suffix.", "Second item."]))
    tools = SourceTools(src)
    s = schema({"id": "items", "name": "items", "type": "array", "itemType": "verbatim-string"})
    node = s.nodes[0]
    existing = [{"value": "Alpha", "sources": ["@1"]}]

    with pytest.raises(ValueError, match="overlaps already-saved blocks"):
        expand_block_range({"from": 1, "to": 2}, node, existing, tools)

    extended = expand_block_range({"from": 2, "to": 3, "joins": [{"block": 2}]}, node, existing, tools)
    out = compile_record({"items": extended}, s, src)
    assert not out.leaf_errors
    assert out.fields["items"] == ["Alpha\ncontinued suffix.", "Second item."]

    # 2) Boolean values are strictly rejected on all blockRef positions
    for bad_spec in (
        {"from": True, "to": 2},
        {"from": 1, "to": False},
        {"from": 1, "to": 3, "exclude": [True]},
        {"from": 1, "to": 3, "keepWhole": [False]},
        {"from": 1, "to": 3, "joins": [{"block": True}]},
    ):
        with pytest.raises(ValueError, match="positive block integer"):
            expand_block_range(bad_spec, node, [], tools)

    # 3) Literal dotted schema field names work via direct top-level match and backslash escaping
    dotted_schema = schema(
        {"id": "top", "name": "a.b", "type": "string"},
        {"id": "par", "name": "parent", "type": "object", "children": [{"id": "ch", "name": "x.y", "type": "string"}]},
    )
    compiler = ArticleCompiler(dotted_schema, src, source_tools=tools)
    assert compiler.index.parse_path("a.b") == ("a.b",)
    assert parse_name_path(r"parent.x\.y") == ("parent", "x.y")
    assert format_name_path(("parent", "x.y")) == r"parent.x\.y"
    batch = compiler.apply(
        {},
        compiler.restore({}),
        [
            {"path": "a.b", "value": "@1"},
            {"path": r"parent.x\.y", "value": "@3"},
        ],
    )
    assert not batch.errors
    assert batch.compiled.fields == {"a.b": "Prefix item Alpha", "parent": {"x.y": "Second item."}}

    # 4) Language-agnostic internal URL merged-entry guard: catches non-English merged entry, ignores German access note
    ml_src = evidence(passages([
        "Bianchi, L., 2020. Primo contributo archeologico con risorsa https://example.org/it. Rossi, M., 2021. Scavi archeologici a Ostia Antica.",
        "Müller, K., 2022. Einzelner Beitrag unter https://example.org/de. Abgerufen am 14. Juli 2024 im Landesarchiv.",
    ]))
    ml_tools = SourceTools(ml_src)
    with pytest.raises(ValueError) as ml_err:
        expand_block_range({"from": 1, "to": 2}, node, [], ml_tools)
    assert "block @1 appears to merge two entries" in str(ml_err.value)
    assert "@2" not in str(ml_err.value)
