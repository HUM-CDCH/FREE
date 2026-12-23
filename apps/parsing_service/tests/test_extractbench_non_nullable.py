"""Black-box acceptance & regression tests for R4: strict non-nullable public JSON Schema compliance,
_INVALID_OBJECT isolation, allOf nullability, root-failure preservation, and post-sanitization citation remapping."""
from __future__ import annotations

import sys
from pathlib import Path

import jsonschema
import pytest

PILOT_DIR = Path(__file__).resolve().parents[3] / "tools" / "extractbench-pilot"
if str(PILOT_DIR) not in sys.path:
    sys.path.insert(0, str(PILOT_DIR))

import adapter_constraints
import adapter_routing


def _grant_schedule_schema() -> dict:
    """Synthetic strict public JSON Schema with required non-nullable scalar/object fields in array items."""
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "required": ["org_name", "grants", "required_summary"],
        "additionalProperties": False,
        "properties": {
            "org_name": {"type": "string"},
            "optional_note": {"type": "string"},
            "optional_nullable_note": {"type": ["string", "null"]},
            "required_summary": {
                "type": "object",
                "required": ["total_grants"],
                "additionalProperties": False,
                "properties": {
                    "total_grants": {"type": "integer"},
                },
            },
            "optional_obj": {
                "type": "object",
                "required": ["code"],
                "additionalProperties": False,
                "properties": {"code": {"type": "string"}},
            },
            "nullable_obj": {
                "anyOf": [
                    {
                        "type": "object",
                        "required": ["label", "count"],
                        "additionalProperties": False,
                        "properties": {
                            "label": {"type": "string"},
                            "count": {"type": "integer"},
                        },
                    },
                    {"type": "null"},
                ],
            },
            "grants": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["recipient", "cash_amount", "ratio", "active", "address"],
                    "additionalProperties": False,
                    "properties": {
                        "recipient": {"type": "string"},
                        "cash_amount": {"type": "integer"},
                        "ratio": {"type": "number"},
                        "active": {"type": "boolean"},
                        "note": {"type": "string"},
                        "address": {
                            "type": "object",
                            "required": ["city"],
                            "additionalProperties": False,
                            "properties": {"city": {"type": "string"}},
                        },
                        "sub_awards": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": ["code", "qty"],
                                "additionalProperties": False,
                                "properties": {
                                    "code": {"type": "string"},
                                    "qty": {"type": "integer"},
                                },
                            },
                        },
                    },
                },
            },
        },
    }


def _complete_grant(recipient: str, cash: int, *, sub_awards: list[dict] | None = None) -> dict:
    item = {
        "recipient": recipient,
        "cash_amount": cash,
        "ratio": 0.5,
        "active": True,
        "address": {"city": "Denver"},
    }
    if sub_awards is not None:
        item["sub_awards"] = sub_awards
    return item


def test_array_items_missing_required_non_nullable_scalar_or_object_are_pruned_and_validate():
    schema = _grant_schedule_schema()
    raw = {
        "org_name": "Civic Foundation",
        "optional_note": None,
        "optional_nullable_note": None,
        "required_summary": {"total_grants": 2},
        "optional_obj": {"code": None},  # missing required non-nullable inside optional object -> omit key
        "nullable_obj": {"label": "Meta", "count": None},  # missing required non-nullable inside nullable object -> None
        "grants": [
            _complete_grant("Alpha Fund", 1000),
            # Incomplete split-page items: missing integer, string, number, boolean, or nested required object field
            {"recipient": "Broken Int", "cash_amount": None, "ratio": 0.2, "active": True, "address": {"city": "X"}},
            {"recipient": None, "cash_amount": 200, "ratio": 0.2, "active": True, "address": {"city": "X"}},
            {"recipient": "Broken Num", "cash_amount": 200, "ratio": None, "active": True, "address": {"city": "X"}},
            {"recipient": "Broken Bool", "cash_amount": 200, "ratio": 0.2, "active": None, "address": {"city": "X"}},
            {"recipient": "Broken Obj", "cash_amount": 200, "ratio": 0.2, "active": True, "address": {"city": None}},
            _complete_grant("Beta Fund", 2500),
        ],
    }

    cleaned, idx_maps = adapter_constraints.sanitize_for_public_schema_with_map(raw, schema)
    assert cleaned is adapter_constraints.sanitize_for_public_schema(raw, schema) or cleaned == adapter_constraints.sanitize_for_public_schema(raw, schema)
    assert "optional_note" not in cleaned
    assert cleaned["optional_nullable_note"] is None
    assert "optional_obj" not in cleaned
    assert cleaned["nullable_obj"] is None
    assert [g["recipient"] for g in cleaned["grants"]] == ["Alpha Fund", "Beta Fund"]
    assert idx_maps[("grants",)] == {0: 0, 6: 1}
    # Never fabricate 0 / "" / False and never leak sentinel
    assert cleaned["grants"][0]["cash_amount"] == 1000
    assert cleaned["grants"][1]["cash_amount"] == 2500
    jsonschema.validate(instance=cleaned, schema=schema)


def test_rows_without_any_value_are_dropped_and_citations_follow_the_remaining_rows():
    nullable = {"type": ["string", "null"]}
    row = {
        "type": "object",
        "required": ["name", "amount", "tags"],
        "additionalProperties": False,
        "properties": {
            "name": nullable,
            "amount": {"type": ["number", "null"]},
            "tags": {"type": "array", "items": nullable},
        },
    }
    schema = {"type": "object", "required": ["rows"], "properties": {"rows": {"type": "array", "items": row}}}
    empty = {"name": None, "amount": None, "tags": None}
    raw = {"rows": [empty, {**empty, "name": " ", "tags": []}, {**empty, "amount": 0}, empty, {**empty, "name": "B"}]}

    cleaned, idx_maps = adapter_constraints.sanitize_for_public_schema_with_map(raw, schema)

    assert cleaned["rows"] == [{"name": None, "amount": 0, "tags": []}, {"name": "B", "amount": None, "tags": []}]
    assert idx_maps == {("rows",): {2: 0, 4: 1}}
    assert adapter_constraints.remap_citation_parts(["rows", 4, "name"], idx_maps) == ["rows", 1, "name"]
    assert len(adapter_constraints.sanitize_for_public_schema(raw, schema)["rows"]) == len(raw["rows"])
    jsonschema.validate(instance=cleaned, schema=schema)


@pytest.mark.parametrize("adapter", [adapter_constraints, adapter_routing])
@pytest.mark.parametrize("minimum", [2, 3, 4])
def test_empty_row_removal_respects_min_items_and_only_remaps_removed_rows(adapter, minimum):
    row = {"type": "object", "required": ["name"], "properties": {"name": {"type": ["string", "null"]}}}
    schema = {
        "$defs": {"list": {"type": "array", "items": row, "minItems": minimum}},
        "type": "object",
        "properties": {"rows": {"$ref": "#/$defs/list"}},
    }
    data = {"rows": [{"name": None}, {"name": None}, {"name": "A"}, {"name": "B"}]}
    result = {
        "records": [data],
        "evidence": [
            {"path": ["records", 0, "rows", i, "name"], "page": i, "value": name}
            for i, name in enumerate(("A", "B"), 2)
        ],
    }

    projected = adapter.project(None, result, {}, public_schema=schema)

    assert projected["extracted_data"] == {"rows": data["rows"][4 - minimum:]}
    assert [(c["field_path"], c["page"]) for c in projected["field_citations"]] == [
        (f"rows[{minimum - 2}].name", 2), (f"rows[{minimum - 1}].name", 3),
    ]
    jsonschema.validate(instance=projected["extracted_data"], schema=schema)
    assert len(result["records"][0]["rows"]) == 4


@pytest.mark.parametrize("wrapper", [
    {"$ref": "#/$defs/list", "minItems": 1},
    {"anyOf": [{"$ref": "#/$defs/list"}, {"const": None}]},
    {"oneOf": [{"$ref": "#/$defs/list"}, {"enum": [None]}]},
    {"anyOf": [{"$ref": "#/$defs/list"}, {"type": ["string", "null"]}]},
    {"anyOf": [{"$ref": "#/$defs/list"}, {"type": "null"}]},
    {"oneOf": [{"type": "null"}, {"$ref": "#/$defs/list"}]},
    {"allOf": [{"$ref": "#/$defs/list"}]},
    {"allOf": [{"$ref": "#/$defs/list"}, {"minItems": 1}]},
])
def test_wrapped_array_preserves_minimum_and_still_removes_surplus_empty_rows(wrapper):
    row = {"type": "object", "properties": {"name": {"type": ["string", "null"]}}}
    schema = {
        "$defs": {"list": {"type": "array", "items": row, "minItems": 2}},
        "type": "object",
        "properties": {"rows": wrapper},
    }
    data = {"rows": [{"name": None}, {"name": None}, {"name": "A"}]}

    cleaned, maps = adapter_constraints.sanitize_for_public_schema_with_map(data, schema)

    assert cleaned == {"rows": [{"name": None}, {"name": "A"}]}
    assert maps == {("rows",): {1: 0, 2: 1}}
    jsonschema.validate(instance=cleaned, schema=schema)


def test_empty_row_required_by_a_separate_schema_constraint_keeps_its_position_and_map():
    row = {"type": "object", "properties": {"name": {"type": ["string", "null"]}}}
    schema = {
        "type": "object",
        "properties": {"rows": {"type": "array", "items": row}},
        "allOf": [{"properties": {"rows": {"contains": {"const": {"name": None}}}}}],
    }
    data = {"rows": [{"name": None}, {"name": "A"}]}

    cleaned, maps = adapter_constraints.sanitize_for_public_schema_with_map(data, schema)

    assert cleaned == data and maps == {}
    jsonschema.validate(instance=cleaned, schema=schema)


def test_filter_after_sanitizing_children_keeps_false_zero_and_only_live_citation_paths():
    child = {
        "type": "object",
        "required": ["qty", "active"],
        "properties": {"qty": {"type": "integer"}, "active": {"type": "boolean"}},
    }
    row = {"type": "object", "properties": {"items": {"type": "array", "items": child}}}
    schema = {"type": "object", "properties": {"rows": {"type": "array", "items": row}}}
    broken = {"qty": 1, "active": None}
    valid = {"qty": 0, "active": False}
    data = {"rows": [{"items": [broken]}, {"items": [broken, valid]}]}

    cleaned, maps = adapter_constraints.sanitize_for_public_schema_with_map(data, schema)

    assert cleaned == {"rows": [{"items": [valid]}]}
    assert maps == {("rows",): {1: 0}, ("rows", 1, "items"): {1: 0}}
    assert adapter_constraints.remap_citation_parts(["rows", 1, "items", 1, "active"], maps) == [
        "rows", 0, "items", 0, "active",
    ]
    assert adapter_constraints.remap_citation_parts(["rows", 0, "items", 0, "qty"], maps) is None
    assert adapter_constraints.sanitize_for_public_schema(data, schema) == {"rows": [{"items": []}, {"items": [valid]}]}
    jsonschema.validate(instance=cleaned, schema=schema)


def test_allof_nullability_and_required_non_nullable_array_handling():
    schema = {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$defs": {
            "NullableStr": {"type": ["string", "null"]},
        },
        "type": "object",
        "required": ["strict_allof", "nullable_allof", "req_list"],
        "additionalProperties": False,
        "properties": {
            "strict_allof": {"allOf": [{"type": "string"}, {"minLength": 1}]},
            "nullable_allof": {"allOf": [{"$ref": "#/$defs/NullableStr"}]},
            "opt_strict_allof": {"allOf": [{"type": "string"}, {"minLength": 1}]},
            "opt_nullable_allof": {"allOf": [{"$ref": "#/$defs/NullableStr"}]},
            "req_list": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["tag"],
                    "properties": {"tag": {"allOf": [{"type": "string"}, {"minLength": 1}]}},
                },
            },
        },
    }
    raw = {
        "strict_allof": "ok",
        "nullable_allof": None,
        "opt_strict_allof": None,
        "opt_nullable_allof": None,
        "req_list": None,
    }
    cleaned = adapter_constraints.sanitize_for_public_schema(raw, schema)
    assert cleaned["strict_allof"] == "ok"
    assert cleaned["nullable_allof"] is None
    assert "opt_strict_allof" not in cleaned
    assert cleaned["opt_nullable_allof"] is None
    assert cleaned["req_list"] == []
    jsonschema.validate(instance=cleaned, schema=schema)

    # Array item using strict allOf non-nullable string is pruned when None
    raw_items = {**raw, "req_list": [{"tag": None}, {"tag": "keep"}]}
    cleaned_items = adapter_constraints.sanitize_for_public_schema(raw_items, schema)
    assert cleaned_items["req_list"] == [{"tag": "keep"}]
    jsonschema.validate(instance=cleaned_items, schema=schema)


def test_root_none_on_required_non_nullable_fields_is_preserved_so_validation_fails_loudly():
    schema = _grant_schedule_schema()
    # Both root-level required scalar `org_name: None` AND required non-nullable nested `required_summary.total_grants: None`
    bad_root = {
        "org_name": None,
        "required_summary": {"total_grants": None},
        "grants": [_complete_grant("Alpha Fund", 1000)],
    }
    cleaned = adapter_constraints.sanitize_for_public_schema(bad_root, schema)
    assert cleaned["org_name"] is None
    assert cleaned["required_summary"]["total_grants"] is None
    with pytest.raises(jsonschema.ValidationError):
        jsonschema.validate(instance=cleaned, schema=schema)


@pytest.mark.parametrize("adapter_mod", [adapter_constraints, adapter_routing], ids=["constraints", "routing"])
def test_citation_projection_runs_after_sanitization_remaps_indices_and_preserves_supports_provenance(adapter_mod):
    schema = _grant_schedule_schema()
    sizes = {3: (612.0, 792.0), 4: (612.0, 792.0)}

    # Simulate 5 grants where grants[1] and grants[2] are incomplete split-page rows and get pruned,
    # shifting grants[3] -> grants[1] and grants[4] -> grants[2], AND nested sub_awards[0] pruned -> [1] becomes [0]!
    grants = [
        _complete_grant("Grant Zero", 100),
        {"recipient": None, "cash_amount": 0, "ratio": 0.1, "active": True, "address": {"city": "X"}},
        {"recipient": "Grant Two Broken", "cash_amount": None, "ratio": 0.1, "active": True, "address": {"city": "X"}},
        _complete_grant(
            "Grant Three",
            300,
            sub_awards=[{"code": "BAD", "qty": None}, {"code": "SA-OK", "qty": 5}],
        ),
        _complete_grant("Grant Four", 400),
    ]
    result = {
        "records": [
            {
                "org_name": "Civic Foundation",
                "required_summary": {"total_grants": 3},
                "grants": grants,
            }
        ],
        "schema": {"schemaNodes": []},
        "evidence": [
            # Citation on kept item [0]
            {
                "path": ["records", 0, "grants", 0, "recipient"],
                "record": 0,
                "segment": "p3_s0",
                "page": 3,
                "value": "Grant Zero",
                "bbox_pt": [50.0, 100.0, 150.0, 120.0],
                "spans": [
                    {
                        "path": ["records", 0, "grants", 0, "recipient"],
                        "record": 0,
                        "segment": "p3_s0",
                        "page": 3,
                        "value": "Grant Zero",
                        "bbox_pt": [55.0, 102.0, 145.0, 118.0],
                    }
                ],
                "value_boxes_pt": [[56.0, 103.0, 144.0, 117.0]],
            },
            # Citation on pruned item [2] -> MUST be dropped
            {
                "path": ["records", 0, "grants", 2, "recipient"],
                "record": 0,
                "segment": "p3_s2",
                "page": 3,
                "value": "Grant Two Broken",
                "bbox_pt": [50.0, 200.0, 180.0, 220.0],
            },
            # Citation on shifted item [3] -> MUST remap to grants[1]!
            {
                "path": ["records", 0, "grants", 3, "recipient"],
                "record": 0,
                "segment": "p4_s0",
                "page": 4,
                "value": "Grant Three",
                "bbox_pt": [50.0, 300.0, 160.0, 320.0],
                "spans": [
                    # Mismatched span path must still be rejected by supports(span) against original link["path"]!
                    {
                        "path": ["records", 0, "grants", 99, "recipient"],
                        "record": 0,
                        "segment": "p4_s0",
                        "page": 4,
                        "value": "Grant Three",
                        "bbox_pt": [10.0, 10.0, 20.0, 20.0],
                    },
                    {
                        "path": ["records", 0, "grants", 3, "recipient"],
                        "record": 0,
                        "segment": "p4_s0",
                        "page": 4,
                        "value": "Grant Three",
                        "bbox_pt": [52.0, 302.0, 158.0, 318.0],
                    },
                ],
            },
            # Nested array citation: grants[3].sub_awards[1].code -> grants[1].sub_awards[0].code!
            {
                "path": ["records", 0, "grants", 3, "sub_awards", 1, "code"],
                "record": 0,
                "segment": "p4_s1",
                "page": 4,
                "value": "SA-OK",
                "bbox_pt": [200.0, 300.0, 260.0, 320.0],
            },
            # Citation on pruned nested item grants[3].sub_awards[0].code -> MUST be dropped
            {
                "path": ["records", 0, "grants", 3, "sub_awards", 0, "code"],
                "record": 0,
                "segment": "p4_s1",
                "page": 4,
                "value": "BAD",
                "bbox_pt": [200.0, 280.0, 250.0, 295.0],
            },
            # Citation on shifted item [4] -> MUST remap to grants[2]!
            {
                "path": ["records", 0, "grants", 4, "cash_amount"],
                "record": 0,
                "segment": "p4_s2",
                "page": 4,
                "value": 400,
                "bbox_pt": [300.0, 340.0, 350.0, 360.0],
            },
        ],
    }

    projected = adapter_mod.project(None, result, sizes, public_schema=schema)
    jsonschema.validate(instance=projected["extracted_data"], schema=schema)
    assert [g["recipient"] for g in projected["extracted_data"]["grants"]] == [
        "Grant Zero",
        "Grant Three",
        "Grant Four",
    ]
    assert projected["extracted_data"]["grants"][1]["sub_awards"] == [{"code": "SA-OK", "qty": 5}]

    by_field = {c["field_path"]: c for c in projected["field_citations"]}
    assert "grants[0].recipient" in by_field
    assert "grants[2].recipient" not in by_field  # pruned [2] dropped, and [4] was cash_amount not recipient
    assert "grants[3].recipient" not in by_field
    assert by_field["grants[1].recipient"]["bbox"] == pytest.approx(
        [52.0 / 612.0, 302.0 / 792.0, 106.0 / 612.0, 16.0 / 792.0]
    )  # span [3] remapped to [1], bad span [99] rejected
    assert by_field["grants[1].sub_awards[0].code"]["bbox"] == pytest.approx(
        [200.0 / 612.0, 300.0 / 792.0, 60.0 / 612.0, 20.0 / 792.0]
    )
    assert by_field["grants[2].cash_amount"]["bbox"] == pytest.approx(
        [300.0 / 612.0, 340.0 / 792.0, 50.0 / 612.0, 20.0 / 792.0]
    )


def test_allof_wrapping_ref_to_oneof_union_preserves_valid_items_and_root_branch():
    schema = {
        "$defs": {
            "BranchA": {
                "type": "object",
                "required": ["kind", "a_val"],
                "additionalProperties": False,
                "properties": {
                    "kind": {"const": "A", "type": "string"},
                    "a_val": {"type": "string"},
                },
            },
            "BranchB": {
                "type": "object",
                "required": ["kind", "b_val"],
                "additionalProperties": False,
                "properties": {
                    "kind": {"const": "B", "type": "string"},
                    "b_val": {"type": "integer"},
                },
            },
            "UnionItem": {
                "oneOf": [
                    {"$ref": "#/$defs/BranchA"},
                    {"$ref": "#/$defs/BranchB"},
                ]
            },
        },
        "type": "object",
        "required": ["entries", "root_choice"],
        "additionalProperties": False,
        "properties": {
            "entries": {
                "type": "array",
                "items": {"allOf": [{"$ref": "#/$defs/UnionItem"}]},
            },
            "root_choice": {"allOf": [{"$ref": "#/$defs/UnionItem"}]},
        },
    }
    raw = {
        "entries": [
            {"kind": "A", "a_val": "ok", "b_val": None},
            {"kind": "B", "a_val": None, "b_val": 42},
            {"kind": "A", "a_val": None, "b_val": None},
        ],
        "root_choice": {"kind": "A", "a_val": "top"},
    }
    cleaned, idx_maps = adapter_constraints.sanitize_for_public_schema_with_map(raw, schema)
    jsonschema.validate(instance=cleaned, schema=schema)
    assert cleaned["entries"] == [
        {"kind": "A", "a_val": "ok"},
        {"kind": "B", "b_val": 42},
    ]
    assert cleaned["root_choice"] == {"kind": "A", "a_val": "top"}
    assert idx_maps[("entries",)] == {0: 0, 1: 1}


def test_nested_anyof_ref_to_oneof_array_converts_none_to_empty_list():
    schema = {
        "$defs": {
            "StrictArr": {"type": "array", "items": {"type": "string"}},
            "NonNullArr": {"anyOf": [{"$ref": "#/$defs/StrictArr"}]},
            "NullableArr": {"oneOf": [{"$ref": "#/$defs/StrictArr"}, {"type": "null"}]},
        },
        "type": "object",
        "required": ["req_arr", "nullable_arr"],
        "additionalProperties": False,
        "properties": {
            "req_arr": {"anyOf": [{"$ref": "#/$defs/NonNullArr"}]},
            "nullable_arr": {"anyOf": [{"$ref": "#/$defs/NullableArr"}]},
        },
    }
    raw = {"req_arr": None, "nullable_arr": None}
    cleaned = adapter_constraints.sanitize_for_public_schema(raw, schema)
    assert cleaned == {"req_arr": [], "nullable_arr": None}
    jsonschema.validate(instance=cleaned, schema=schema)
