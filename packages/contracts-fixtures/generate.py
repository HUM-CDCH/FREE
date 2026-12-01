"""Regenerate from apps/parsing_service with uv run python ../../packages/contracts-fixtures/generate.py."""

import json
from hashlib import sha256
from pathlib import Path

from kei_exp.canonical import canonical_json
from kei_exp.kie.extract.durable import field_meaning


def canonical_case(value):
    encoded = canonical_json(value)
    return {"input": value, "canonical": encoded.decode("utf-8"), "sha256": sha256(encoded).hexdigest()}


def meaning_case(*nodes):
    expected = field_meaning(nodes[0])
    assert all(field_meaning(node) == expected for node in nodes)
    return {"nodes": nodes, "sha256": expected}


project = "11111111-1111-4111-8111-111111111111"
document = "22222222-2222-4222-8222-222222222222"
revision = "44444444-4444-4444-8444-444444444444"


def batch(strategy, settings):
    return [1, project, revision, strategy, [document], {"models": None, "settings": settings}]


leaf = {"id": "leaf", "name": "label", "type": "string"}
astral = {**leaf, "id": "\U00010000", "description": "é\u2028notes", "allowedValues": ["été", "雪"]}
bmp = {"id": "\ue000", "name": "count", "type": "integer"}
branch = {"id": "branch", "name": "rows", "type": "array", "children": [astral, bmp]}
root = {"id": "root", "name": "record", "type": "object", "children": [branch]}

values = {
    "null": None,
    "nested": {"z": [None, {}, [True, False, []]], "a": {"z": {}, "a": []}},
    "index-like keys": {"2": "two", "10": "ten"},
    "unicode text": "café e\u0301 雪 😀 /",
    "line and paragraph separators": "a\u2028b\u2029c",
    "controls": '"\\\b\t\n\f\r\x01\x1f',
    "nul": "\x00",
    "astral and BMP keys": {"\U00010000": 1, "\ue000": 2},
    "case-sensitive keys": {"a": 1, "Z": 2},
    "canonically equivalent keys": {"é": 1, "e\u0301": 2},
    "integer": 1,
    "fraction": 1.25,
    "integral float": 1.0,
    "negative zero": -0.0,
    "positive exponent": 1e21,
    "fixed or exponential (large)": 1e20,
    "fixed or exponential (small)": 1e-6,
    "exponent padding": 1e-7,
    "safe integer boundary": 2**53 - 1,
    "rounded integer": 2**53 + 1,
    "integer at exponential threshold": 10**21,
    "integer beyond binary64 range": 10**309,
    "timestamp": {"observed": "2000-01-02T03:04:05Z"},
    "model digest": [revision, {**leaf, "type": "array", "itemType": "string"}, ["été", "雪"]],
    "reprocess pages": [document, revision, "pages"],
    "reprocess spreads": [document, revision, "spreads"],
    "batch default": batch("CATALOG", {"unified": {"defaults": 13}}),
    "batch override": batch("CATALOG", {"unified": {"defaults": 13, "candidates": 1}}),
    "batch article": batch("ARTICLE", {"article": {
        "context": "full", "context_tokens": 12288, "overlap_passages": 0,
        "grounding": "semantic", "grounding_overflow": "windows",
    }}),
}

fixtures = {
    "canonical": {name: canonical_case(value) for name, value in values.items()},
    # Both JSON parsers accept these escapes. Strict UTF-8 has no bytes or digest for either input.
    "rejectsUtf8": {"high surrogate value": "\ud800", "low surrogate key": {"\udfff": 1}},
    "fieldMeaning": {
        "omitted options, rename and suggested note": meaning_case(
            leaf, {**leaf, "id": "other", "name": "renamed"},
            {**leaf, "description": "Proposal", "descriptionSource": "suggested"},
        ),
        "authored note": meaning_case({**leaf, "description": "Proposal"}),
        "constraints and policy": meaning_case({**astral, "evidencePolicy": "quoted", "valueSource": "document"}),
        "empty children": meaning_case({**root, "children": []}),
        "scalar array": meaning_case({"id": "series", "name": "readings", "type": "array", "itemType": "number"}),
        "renamed and reordered descendants": meaning_case(
            root, {**root, "name": "renamed", "children": [
                {**branch, "name": "entries", "children": [{**bmp, "name": "total"}, {**astral, "name": "title"}]},
            ]},
        ),
        "duplicate sibling ids": meaning_case({**root, "children": [
            {**bmp, "id": "x"}, {**leaf, "id": "x"},
        ]}),
    },
}

if __name__ == "__main__":
    # Keep numeric types and input member order. ASCII escapes also carry the rejected surrogate cases.
    text = json.dumps(fixtures, ensure_ascii=True, allow_nan=False, indent=2)
    Path(__file__).with_name("canonical.json").write_bytes((text + "\n").encode("ascii"))
