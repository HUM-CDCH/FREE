"""Unit tests for the pure per-leaf Pi Article compiler (`pi_values.py`)."""
from __future__ import annotations

from dataclasses import replace
import json

import pytest

from kei_exp.kie.extract.pi_values import (
    SchemaIndex,
    any_saved_value,
    compile_record,
    parse_name_path,
    require_storable,
)
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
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
        "label": "true 7 1,5\nriver bank 1e5 10/20 12-34",
        "bad": None,
    }
    for link in out.links:
        assert "location" not in link and link["precision"] == "input" and link["context"]

    for frag in ("1e", "10/", "12-"):
        err_out = compile_record({"bad": {"value": 10, "sources": [f"@2|{frag}"]}}, s, source)
        assert err_out.fields["bad"] is None and len(err_out.leaf_errors) == 1
