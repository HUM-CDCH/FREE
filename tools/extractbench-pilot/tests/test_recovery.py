"""Synthetic tests for the separate Article recovery experiment."""

import json
from types import SimpleNamespace

import pytest
from jsonschema import Draft202012Validator

import recovery
from kei_exp.kie.extract.article import _array_window
from kei_exp.kie.extract.calls import GroundingDeadline
from kei_exp.kie.extract.grounding import RECORD_GROUNDING
from kei_exp.kie.extract.llm import ModelOutputError, Reply
from kei_exp.kie.extract.resolution import RESOLUTION
from kei_exp.kie.extract.scheduler import LocalCallScheduler
from recovery_wire import encode


def obj(properties, **extra):
    return {"type": "object", "properties": properties, "required": list(properties),
            "additionalProperties": False, **extra}


def reply(value, finish="stop"):
    return Reply(json.dumps(value), 9, 6, finish, 0.1)


def round_trip(system, schema, compact, expected):
    original = json.dumps(schema)
    wire = encode(system, schema)
    Draft202012Validator(wire.schema).validate(compact)
    decoded = wire.decode(reply(compact))
    Draft202012Validator(schema).validate(json.loads(decoded.text))
    assert json.loads(decoded.text) == expected
    assert decoded.input_tokens == 9 and decoded.output_tokens == 6
    assert json.dumps(schema) == original
    return wire


def table():
    row = obj({"title": {"type": ["string", "null"]}, "amount": {"type": "integer"},
               "ok": {"type": "boolean"}})
    return obj({"rows": {"type": ["array", "null"], "items": row}})


def test_rows_and_limits():
    wire = round_trip("Read", table(), {"rows": [[None, 0, False]]},
                      {"rows": [{"title": None, "amount": 0, "ok": False}]})
    assert "title" in wire.system
    for empty in ([], None):
        round_trip("Read", table(), {"rows": empty}, {"rows": empty})
    for wrong in ([None, 1], [None, 2, False, True], "abc"):
        with pytest.raises(ModelOutputError):
            wire.decode(reply({"rows": [wrong]}))
    cut = reply({}, "length")
    assert wire.decode(cut) is cut
    nested = obj({"rows": {"type": ["array", "null"], "items": table()}})
    assert encode("Read", nested).schema == nested


def test_grounding_retains_choices_and_keys():
    claim = {"type": "string", "enum": ["E1", "NONE"]}
    group = {"type": "array", "items": {"enum": ["E1"]}, "maxItems": 2}
    schema = obj({"C1": claim, "G1": group, "C2": claim, "C3": claim, "G2": group, "C4": claim},
                 **{"x-free-hidden": True})
    compact = {"C1": "NONE", "G1": [["E1"], "NONE", "E1"], "G2": [[], "E1"]}
    wire = round_trip(RECORD_GROUNDING, schema, compact,
                      {"C1": "NONE", "G1": ["E1"], "C2": "NONE", "C3": "E1", "G2": [], "C4": "E1"})
    assert "Output order" in wire.system
    assert not Draft202012Validator(wire.schema).is_valid({**compact, "G2": [[], "E2"]})


def test_resolution_preserves_each_attribution():
    item = obj({"of": {"type": "string"}, "label": {"enum": ["OWN", "OTHER"]}})
    schema = obj({"L1": obj({"A": item}), "S1": {"type": "string"}}, **{"x-free-hidden": True})
    wire = round_trip(RESOLUTION.format(description="", notes=""), schema,
                      {"L1": {"A": ["line", "OTHER"]}, "S1": "NONE"},
                      {"L1": {"A": {"of": "line", "label": "OTHER"}}, "S1": "NONE"})
    assert "as [of, label]" in wire.system


def test_local_window_target_and_unchanged_control():
    assert _array_window(None, 12288, 4000, 32768) == 12288
    scheduler = LocalCallScheduler(array_window_tokens=8192)
    assert _array_window(scheduler, 12288, 1000, 32768) == 8192
    assert _array_window(scheduler, 12288, 3000, 32768) == 12000
    assert _array_window(scheduler, 12288, 5000, 16384) == 16384
    with pytest.raises(ValueError):
        _array_window(LocalCallScheduler(array_window_tokens=512), 12288, 1000, 32768)


def test_checkpoint_before_next_call_and_no_replay_writes(tmp_path):
    saved = recovery.Journal(tmp_path)
    scheduler = LocalCallScheduler(on_result=saved)
    counter = SimpleNamespace(context_tokens=128, request_tokens=lambda *args: 9)
    seen = []

    def answer(**kwargs):
        seen.append(kwargs["user"])
        if kwargs["user"] == "second":
            assert saved.saved == 1
            raise GroundingDeadline("deadline_partial")
        return reply({"a": 0})

    def read(user):
        return scheduler.complete(SimpleNamespace(model="test", complete=answer), stage="record", record=0,
                                  system="read", user=user, schema=obj({"a": {"type": "integer"}}),
                                  max_tokens=20, counter=counter)

    def plan():
        value, _ = read("first")
        read("second")
        return value

    assert scheduler.run(plan) == {"a": 0}
    assert seen == ["first", "second"] and saved.saved == 1
    artifact, = tmp_path.iterdir()
    assert artifact.suffix == ".json" and json.loads(artifact.read_text())["answer"] == {"a": 0}


@pytest.mark.parametrize("finish,count", [("length", 9), ("stop", 8)])
def test_bad_calls_never_saved(tmp_path, finish, count):
    saved = recovery.Journal(tmp_path)
    scheduler = LocalCallScheduler(on_result=saved)
    scheduler.run(lambda: scheduler.complete(
        SimpleNamespace(model="test", complete=lambda **kw: reply({"a": 0}, finish)),
        stage="record", record=0, system="read", user="test", schema=obj({"a": {"type": "integer"}}),
        max_tokens=20, counter=SimpleNamespace(context_tokens=128, request_tokens=lambda *args: count)))
    assert saved.saved == 0 and not list(tmp_path.iterdir())


def test_preparation_charged_and_output_never_reused(tmp_path):
    with pytest.raises(ValueError):
        recovery.recover(tmp_path, tmp_path / "out", None, model="test", url="", limit=60, prep=40)
    with pytest.raises(FileExistsError):
        recovery.recover(tmp_path, tmp_path, None, model="test", url="", limit=60, prep=30)


@pytest.mark.parametrize("prep_status,expected", [("incomplete", "partial"), ("success", "complete")])
def test_clock_includes_validation_and_late_results_are_excluded(tmp_path, monkeypatch, prep_status, expected):
    clock = [0]
    monkeypatch.setattr(recovery, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    counter = SimpleNamespace(context_tokens=32768, request_tokens=lambda *args: 9)
    monkeypatch.setattr(recovery.tokens, "counter_for", lambda *args, **kwargs: counter)
    monkeypatch.setattr(recovery.RecoveryChat, "complete", lambda *args, **kwargs: reply({"a": 0}))

    def load():
        clock[0] += 5
        request = SimpleNamespace(record_scope="document", options=SimpleNamespace(strategy="article", start_page=None),
                                  schema_=SimpleNamespace(record_nodes=[]))
        manifest = SimpleNamespace(recipe={"source_sha256": "abc"}, generation="g", digest="d", status=prep_status)
        return request, None, SimpleNamespace(manifest=manifest)

    def dispatch(source, evidence, request, chat, *, counter, chunks, should_stop):
        assert not should_stop()
        assert chat.fields.stop - clock[0] == 60 - 10 - 23 - 5
        answer, _ = chat.scheduler.run(lambda: chat.scheduler.complete(
            chat.fields, stage="record", record=0, system="read", user="test", schema=obj({"a": {"type": "integer"}}),
            max_tokens=20, counter=counter["fields"]))
        clock[0] += duration
        return dict(generation="g", digest="d", strategy="article", records=[answer], issues=[], calls=[])

    monkeypatch.setattr(recovery.run, "dispatch", dispatch)
    for duration, status in [(1, expected), (45, "timeout")]:
        directory = tmp_path / status
        info = recovery.recover(tmp_path, directory, load, model="test", url="", limit=60, prep=10)
        assert info["status"] == status and info["saved"] == 1
        assert (directory / "native.json").exists() == (status != "timeout")
        assert (directory / "run.json").is_file()
