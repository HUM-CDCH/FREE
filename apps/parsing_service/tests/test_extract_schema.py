"""FREE's schema tree, accepted verbatim and turned into the JSON schema and field notes a model call needs."""
import pytest
from pydantic import ValidationError

from kei_exp.kie.extract.schema import Schema, conform, describe, json_schema, notes

TREE = {
    "recordDescription": "One catalogue entry: a numbered find with its site and dating.",
    "schemaNodes": [
        {"id": "no", "name": "entry_no", "type": "verbatim-string", "description": "the printed entry number"},
        {"id": "site", "name": "site", "type": "string"},
        {"id": "sex", "name": "sex", "type": "string", "allowedValues": ["mand", "kvinde", "ukendt"]},
        {"id": "year", "name": "year", "type": "integer"},
        {"id": "finds", "name": "finds", "type": "array", "itemType": "string", "description": "one per object"},
        {"id": "dating", "name": "dating", "type": "object", "children": [
            {"id": "from", "name": "from", "type": "date"}, {"id": "to", "name": "to", "type": "date"}]},
        {"id": "refs", "name": "references", "type": "array", "children": [
            {"id": "author", "name": "author", "type": "string"}, {"id": "page", "name": "page", "type": "integer"}]},
        {"id": "title", "name": "title", "type": "string", "valueSource": "document"},
        {"id": "file", "name": "filename", "type": "string", "valueSource": "source-filename"},
    ],
}


def test_a_free_schema_round_trips_unchanged():
    schema = Schema.model_validate(TREE)
    assert schema.model_dump(by_alias=True, exclude_none=True) == TREE
    assert [n.name for n in schema.record_nodes] == ["entry_no", "site", "sex", "year", "finds", "dating", "references"]
    assert [n.name for n in schema.document_nodes] == ["title"]
    assert [n.name for n in schema.filename_nodes] == ["filename"]


@pytest.mark.parametrize("node, reason", [
    ({"id": "a", "name": "a", "type": "integer", "allowedValues": ["1"]}, "allowedValues"),
    ({"id": "a", "name": "a", "type": "array"}, "itemType or children"),
    ({"id": "a", "name": "a", "type": "object"}, "children"),
    ({"id": "a", "name": "a", "type": "string", "itemType": "string"}, "itemType"),
    ({"id": "a", "name": "a", "type": "object", "children": [
        {"id": "b", "name": "b", "type": "string", "valueSource": "document"}]}, "top-level"),
    ({"id": "a", "name": "a", "type": "string", "extra": 1}, "extra"),
    ({"id": "a", "name": "a", "type": "string", "allowedValues": ["mand"]}, "two or more"),
    ({"id": "a", "name": "a", "type": "string", "allowedValues": ["", "mand"]}, "empty value"),
    ({"id": "a", "name": "a", "type": "string", "allowedValues": ["mand", "string"]}, "field-type"),
])
def test_a_malformed_node_is_refused(node, reason):
    with pytest.raises(ValidationError, match=reason):
        Schema.model_validate({"recordDescription": "x", "schemaNodes": [node]})


@pytest.mark.parametrize("nodes, reason", [
    ([{"id": "1", "name": "a", "type": "string"}, {"id": "2", "name": "a", "type": "integer"}],
     "schema: .*'a' is used twice"),
    ([{"id": "1", "name": "b", "type": "object", "children": [
        {"id": "2", "name": "c", "type": "string"}, {"id": "3", "name": "c", "type": "date"}]}],
     "field 'b': .*'c' is used twice"),
    ([{"id": "1", "name": "b", "type": "array", "children": [
        {"id": "2", "name": "c", "type": "string"}, {"id": "3", "name": "c", "type": "string"}]}],
     "field 'b': .*'c' is used twice"),
])
def test_duplicate_sibling_names_are_refused(nodes, reason):
    """A record is a JSON object and the merge and the evidence paths address fields by name: two siblings sharing
    a name would silently lose one value while evidence still pointed at it."""
    with pytest.raises(ValidationError, match=reason):
        Schema.model_validate({"recordDescription": "x", "schemaNodes": nodes})


def test_the_same_name_at_different_levels_is_fine():
    schema = Schema.model_validate({"recordDescription": "x", "schemaNodes": [
        {"id": "1", "name": "a", "type": "string"},
        {"id": "2", "name": "b", "type": "object", "children": [{"id": "3", "name": "a", "type": "string"}]},
        {"id": "4", "name": "c", "type": "object", "children": [{"id": "5", "name": "a", "type": "string"}]}]})
    assert [node.name for node in schema.nodes] == ["a", "b", "c"]


def test_an_object_may_have_an_empty_children_list_free_has_no_minimum():
    """`children: SchemaNode[]` in FREE's union carries no `.min(1)`; only a missing `children` key is refused."""
    schema = Schema.model_validate(
        {"recordDescription": "x", "schemaNodes": [{"id": "a", "name": "a", "type": "object", "children": []}]})
    assert schema.nodes[0].children == []


def test_allowed_values_may_repeat_a_member_free_does_not_require_them_distinct():
    """FREE's `isAllowedValues` (allowed-values.ts:44-55) checks length >= 2, each member non-empty after trim,
    and none a field-type token — never uniqueness; a two-member list at that exact floor is also accepted."""
    schema = Schema.model_validate({"recordDescription": "x", "schemaNodes": [
        {"id": "a", "name": "a", "type": "string", "allowedValues": ["mand", "mand"]}]})
    assert schema.nodes[0].allowed_values == ["mand", "mand"]


def test_the_json_schema_makes_every_field_present_and_nullable_and_nothing_else_allowed():
    schema = Schema.model_validate(TREE)
    built = json_schema(schema.record_nodes)
    assert built["type"] == "object" and built["additionalProperties"] is False
    assert built["required"] == ["entry_no", "site", "sex", "year", "finds", "dating", "references"]
    # Each scalar carries FREE's own type under `x-free-type`, for a template extractor; OpenAIChat strips it.
    assert built["properties"]["site"] == {"type": ["string", "null"], "x-free-type": "string"}
    assert built["properties"]["year"] == {"type": ["integer", "null"], "x-free-type": "integer"}
    assert built["properties"]["sex"] == {"type": ["string", "null"], "enum": ["mand", "kvinde", "ukendt", None]}
    assert built["properties"]["finds"] == {"type": ["array", "null"],
                                            "items": {"type": "string", "x-free-type": "string"}}
    assert built["properties"]["dating"]["type"] == ["object", "null"]
    assert built["properties"]["dating"]["required"] == ["from", "to"]
    assert built["properties"]["references"]["items"]["properties"]["page"] == {"type": ["integer", "null"],
                                                                                "x-free-type": "integer"}


def test_notes_show_descriptions_and_enum_choices_that_decoding_does_not_put_in_the_prompt():
    schema = Schema.model_validate(TREE)
    assert notes(schema.record_nodes) == ["- entry_no: the printed entry number",
        "- sex: Allowed labels: 'mand', 'kvinde', 'ukendt'; null if unsupported.", "- finds: one per object"]
    assert describe(schema.record_nodes, ("finds", 2)) == "finds: one per object"
    assert describe(schema.record_nodes, ("dating", "from")) == "dating.from"
    assert describe(schema.record_nodes, ("references", 0, "page")) == "references.page"


def test_conform_keeps_schema_order_drops_strangers_and_nulls_the_missing_and_empty():
    schema = Schema.model_validate(TREE)
    raw = {"site": "Hjortlund", "entry_no": "31a", "bogus": 1, "finds": ["", "spear"], "year": "",
           "dating": {"to": "1900", "junk": 2}, "references": [{"page": 3, "author": ""}, "not an object"]}
    assert conform(raw, schema.record_nodes) == {
        "entry_no": "31a", "site": "Hjortlund", "sex": None, "year": None, "finds": ["spear"],
        "dating": {"from": None, "to": "1900"}, "references": [{"author": None, "page": 3}]}
    assert conform("not an object", schema.record_nodes) == {
        "entry_no": None, "site": None, "sex": None, "year": None, "finds": None, "dating": None, "references": None}


@pytest.mark.parametrize("field_type", ["verbatim-string", "string", "date", "number", "integer"])
def test_record_identity_round_trips_and_exposes_identity_node(field_type):
    raw = {
        "recordDescription": "Catalog records.",
        "schemaNodes": [
            {"id": "rid", "name": "record_id", "type": field_type, "recordIdentity": True},
            {"id": "title", "name": "title", "type": "string"},
        ],
    }
    schema = Schema.model_validate(raw)
    assert schema.model_dump(by_alias=True, exclude_none=True) == raw
    assert schema.identity_node is schema.nodes[0]
    assert Schema.model_validate(TREE).identity_node is None


@pytest.mark.parametrize("nodes, reason", [
    ([{"id": "r", "name": "record_id", "type": "string", "recordIdentity": False}], "recordIdentity"),
    ([{"id": "r", "name": "record_id", "type": "string", "recordIdentity": None}], "explicit null"),
    ([{"id": "r", "name": "flag", "type": "boolean", "recordIdentity": True}], "verbatim-string"),
    ([{"id": "r", "name": "grp", "type": "object", "recordIdentity": True, "children": []}], "verbatim-string"),
    ([{"id": "r", "name": "arr", "type": "array", "itemType": "string", "recordIdentity": True}], "verbatim-string"),
    ([{"id": "r", "name": "doc_id", "type": "string", "valueSource": "document", "recordIdentity": True}], "valueSource"),
    ([{"id": "g", "name": "grp", "type": "object", "children": [
        {"id": "r", "name": "record_id", "type": "string", "recordIdentity": True}]}], "top-level"),
    ([{"id": "r1", "name": "id1", "type": "string", "recordIdentity": True},
      {"id": "r2", "name": "id2", "type": "string", "recordIdentity": True}], "at most one"),
])
def test_invalid_record_identity_declarations_are_refused(nodes, reason):
    with pytest.raises(ValidationError, match=reason):
        Schema.model_validate({"recordDescription": "x", "schemaNodes": nodes})


def test_zero_false_and_blank_string_fidelity_across_conform_typed_and_leaves():
    from kei_exp.kie.extract.schema import typed, typed_reading
    from kei_exp.kie.extract.stages import leaves

    schema = Schema.model_validate({
        "recordDescription": "Form values",
        "schemaNodes": [
            {"id": "count", "name": "count", "type": "integer"},
            {"id": "amount", "name": "amount", "type": "number"},
            {"id": "exempt", "name": "exempt", "type": "boolean"},
            {"id": "blank", "name": "blank", "type": "string"},
            {"id": "notes", "name": "notes", "type": "array", "itemType": "string"},
            {"id": "nums", "name": "nums", "type": "array", "itemType": "number"},
        ],
    })
    raw = {"count": 0, "amount": 0.0, "exempt": False, "blank": "   ", "notes": ["", "ok"], "nums": [0, 0.0]}
    conformed = conform(raw, schema.nodes)
    assert conformed == {"count": 0, "amount": 0.0, "exempt": False, "blank": None, "notes": ["ok"], "nums": [0, 0.0]}
    validated, invalid = typed_reading(raw, schema.nodes)
    assert not invalid and validated == conformed
    assert typed(0, schema.nodes[0]) and typed(0.0, schema.nodes[1]) and typed(False, schema.nodes[2])
    assert not typed(False, schema.nodes[0]) and not typed(0, schema.nodes[2])
    assert list(leaves(validated)) == [
        (("count",), 0), (("amount",), 0.0), (("notes", 0), "ok"), (("nums", 0), 0), (("nums", 1), 0.0)
    ]


def test_schema_constraints_notes_and_field_type_tokens_strict_json():
    from kei_exp.kie.extract.llm import _plain
    from kei_exp.kie.extract.schema import FIELD_TYPE_TOKENS

    assert {"string", "verbatim-string", "date", "number", "integer", "boolean", "object", "array"} <= FIELD_TYPE_TOKENS
    schema = Schema.model_validate({
        "recordDescription": "Dense form constraints",
        "schemaNodes": [
            {"id": "f1", "name": "filing_date", "type": "date", "description": "Format: date (YYYY-MM-DD)."},
            {"id": "f2", "name": "tax_amount", "type": "number", "description": "Range: >= 0 and <= 100000."},
            {"id": "f3", "name": "tier", "type": "integer", "description": "Allowed values: 0, 1, 2; null if unsupported."},
            {"id": "f4", "name": "valid_enum", "type": "string", "allowedValues": ["yes", "no"]},
        ],
    })
    assert [line for line in notes(schema.record_nodes)] == [
        "- filing_date: Format: date (YYYY-MM-DD).",
        "- tax_amount: Range: >= 0 and <= 100000.",
        "- tier: Allowed values: 0, 1, 2; null if unsupported.",
        "- valid_enum: Allowed labels: 'yes', 'no'; null if unsupported.",
    ]
    strict_schema = _plain(json_schema(schema.record_nodes))
    assert "x-free-type" not in str(strict_schema)
    assert strict_schema["additionalProperties"] is False

    from kei_exp.kie.extract.schema import describe
    arr_schema = Schema.model_validate({
        "recordDescription": "Items",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c", "name": "checked", "type": "boolean"},
            ]},
        ],
    })
    assert describe(arr_schema.record_nodes, ("items", 0, "checked")) == "items.checked"
    assert describe(arr_schema.record_nodes, ("items", 1, "checked"), include_indices=True) == "items[1].checked"
