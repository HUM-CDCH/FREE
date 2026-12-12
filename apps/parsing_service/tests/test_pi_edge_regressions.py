"""Adversarial boundary and regression tests for Pi Article v3 compiler and runtime."""
from __future__ import annotations

from contextlib import contextmanager
import json
from pathlib import Path
from uuid import uuid4

import pytest

from kei_exp.kie.extract import pi_runtime as runtime
from kei_exp.kie.extract.pi_values import compile_record, require_storable
from kei_exp.kie.extract.schema import Schema
from tests.test_extract_stages import evidence, passages
from tests.test_pi_runtime import Lease


def _schema(*nodes: dict) -> Schema:
    return Schema.model_validate({
        "recordDescription": "Doc",
        "recordScope": "document",
        "schemaNodes": list(nodes),
    })


def test_require_storable_and_grammar_boundary_edges():
    require_storable({"max": 2**53 - 1, "min": -(2**53 - 1), "sep": "\u2028\u2029", "flag": True})
    for bad in (2**53, -(2**53), float("nan"), float("inf"), float("-inf"), "\0", "bad\ud800", {"k\udfff": 1}):
        with pytest.raises(ValueError):
            require_storable(bad)

    p1, p2 = passages(["Alpha @1 1,350.5 1,000 25% (10) 3", "Beta Gamma Delta"])
    src = evidence([p1, p2])
    s = _schema(
        {"id": "s", "name": "s", "type": "string"},
        {"id": "v", "name": "v", "type": "verbatim-string"},
        {"id": "d", "name": "d", "type": "string", "evidencePolicy": "derived"},
        {"id": "diff", "name": "diff", "type": "number", "evidencePolicy": "derived", "calculation": "difference"},
    )
    out = compile_record({
        "s": "@@1",
        "v": "@1|Alpha",
        "d": {"value": "@1"},
    }, s, src)
    assert not out.leaf_errors
    assert out.fields["s"] == "@1"
    assert out.fields["v"] == "Alpha"
    assert out.fields["d"] == "@1"
    assert len(out.links) == 1 and out.links[0]["path"] == ["records", 0, "v"]

    for bad_verbatim in ("@@@foo", "Alpha", {"value": "Alpha"}, {"value": "Alpha!", "sources": ["@1"]}, {"value": "@1", "sources": ["@1"]}):
        err_v = compile_record({"v": bad_verbatim}, s, src)
        assert err_v.fields["v"] is None and len(err_v.leaf_errors) == 1

    ok_sub_v = compile_record({"v": {"value": "Alpha", "sources": ["@1"]}}, s, src)
    assert not ok_sub_v.leaf_errors
    assert ok_sub_v.fields["v"] == "Alpha"
    assert ok_sub_v.links[0]["verbatim"] is True
    assert ok_sub_v.links[0]["location"]["spans"] == [{"segment": p1.id, "start": 0, "end": 5}]

    for bad_wrapped in (
        {"value": None},
        {"value": None, "sources": ["@1"]},
        {"value": "Alpha", "sources": []},
        {"value": "Alpha", "sources": None},
        {"value": "Alpha", "sources": ["@@1"]},
    ):
        err = compile_record({"s": bad_wrapped}, s, src)
        assert err.fields["s"] is None and len(err.leaf_errors) == 1

    for bad_calc in (
        {"left": "@1|1,350.5", "right": "@1|1,350.5"},
        {"left": "@1|1,350.5", "right": {"source": 1, "quote": "Alpha @1 1,350.5", "number": "1,350.5"}},
        {"left": "@1|1,350.5", "right": "@1|1,000"},
        {"left": "@1|25", "right": "@1|3"},
        {"left": "@1|10", "right": "@1|3"},
        {"left": "@1|1,350.5", "right": 3},
        {"left": "@1|1,350.5"},
    ):
        err = compile_record({"diff": bad_calc}, s, src)
        assert err.fields["diff"] is None and len(err.leaf_errors) == 1


def test_nested_three_level_array_compaction_and_link_remapping():
    p, = passages(["Alpha Beta Gamma Delta"])
    s = _schema({
        "id": "groups",
        "name": "groups",
        "type": "array",
        "children": [
            {"id": "title", "name": "title", "type": "string"},
            {
                "id": "items",
                "name": "items",
                "type": "array",
                "children": [
                    {"id": "label", "name": "label", "type": "string"},
                    {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
                ],
            },
        ],
    })
    out = compile_record({
        "groups": [
            None,
            {"title": None, "items": [None, {"label": None, "tags": [None]}]},
            {
                "title": "@1|Alpha",
                "items": [
                    None,
                    {"label": None, "tags": [None]},
                    {"label": "@1|Beta", "tags": [None, "@1|Gamma", None, "@1|Delta"]},
                ],
            },
        ]
    }, s, evidence([p]))
    assert not out.leaf_errors
    assert out.fields == {"groups": [{"title": "Alpha", "items": [{"label": "Beta", "tags": ["Gamma", "Delta"]}]}]}
    assert [tuple(link["path"]) for link in out.links] == [
        ("records", 0, "groups", 0, "title"),
        ("records", 0, "groups", 0, "items", 0, "label"),
        ("records", 0, "groups", 0, "items", 0, "tags", 0),
        ("records", 0, "groups", 0, "items", 0, "tags", 1),
    ]
    assert ("records", 0, "groups", 0) in out.item_segments
    assert ("records", 0, "groups", 0, "items", 0) in out.item_segments


def test_clearing_previously_saved_field_mid_run_clears_snapshot_value_before_pause(monkeypatch, tmp_path):
    """Regression: clearing a previously saved field mid-run must clear snapshot.values before Pause/Stop."""
    lease = Lease(
        schema_nodes=[{"id": "t", "name": "title", "type": "string"}, {"id": "c", "name": "count", "type": "integer"}],
        passages_list=passages(["Hello 10"]),
    )

    @contextmanager
    def fake_worker(_work_dir, *, home_dir=None):
        yield object()

    step = {"i": 0}

    def fake_exchange(_proc, reply):
        i = step["i"]
        step["i"] += 1
        if i == 0:
            return {
                "type": "tool",
                "id": 1,
                "name": "save",
                "args": {"items": [{"path": "title", "value": "@1|Hello"}, {"path": "count", "value": 10}]},
            }
        if i == 1:
            return {"type": "tool", "id": 2, "name": "save", "args": {"items": [{"path": "title", "value": None}]}}
        if i == 2:
            lease.intent = "PAUSE"
            return {"type": "boundary", "id": 3, "openedFiles": ["pages-001-001.txt"], "turnIndex": 0}
        assert reply == {"type": "stop", "id": 3}
        return {"type": "done", "stopReason": "boundary", "openedFiles": ["pages-001-001.txt"]}

    monkeypatch.setattr(runtime, "worker", fake_worker)
    monkeypatch.setattr(runtime, "exchange", fake_exchange)
    assert runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path) is None
    by_field = {v["fieldId"]: v for v in lease.latest["values"]}
    assert by_field["t"]["modelValue"] is None
    assert by_field["t"]["processing"] != "saved"
