"""The Pi pilot can enter only through an explicitly pinned initial Article selection."""
from contextlib import nullcontext
from inspect import unwrap
from types import SimpleNamespace

import pytest

from kei_exp.kie.extract.pi_method import validate_selection
from kei_exp.workflows import durable_extract as worker


@pytest.fixture
def selection():
    models = {"fields": "instruct", "reasoning": "instruct"}
    resources = {"modelDigest": "a" * 64, "runnerDigest": "b" * 64, "serverVersion": "0.13.4",
                 "nodeVersion": "v24.17.0"}
    return {"ordinal": 1, "schemaTree": {"recordScope": "document"},
            "resolved": {"options": {"strategy": "article", "models": models}},
            "method": {"models": models, "pi": {"version": 1, "sdk": "1.7.0", "tokenizer": "ollama:qwen2.5:utf8-v1",
                                                 "contextTokens": 32768, "maxAttempts": 24, "maxTokens": 100000,
                                                 "resources": resources}}}


@pytest.mark.parametrize("bad_pin", [
    None, {"version": 2}, {"sdk": "1.8.0"}, {"maxAttempts": True}, {"tokenizer": "unknown"},
    {"contextTokens": 0}, {"maxTokens": -1}, {"unknown": True},
])
def test_invalid_pi_pin_refused(selection, bad_pin):
    if bad_pin is None:
        selection["method"]["pi"] = None
    else:
        selection["method"]["pi"].update(bad_pin)
    with pytest.raises(ValueError, match="method pin"):
        validate_selection(selection, 1)


@pytest.mark.parametrize("changed", [
    {"modelDigest": "tag"}, {"runnerDigest": "A" * 64}, {"serverVersion": 13},
    {"serverVersion": "1.2"}, {"serverVersion": "01.2.3"}, {"serverVersion": "1.2.3-01"},
    {"nodeVersion": "24.17.0"}, {"unexpected": True},
])
def test_refuse_unversioned_resources(selection, changed):
    selection["method"]["pi"]["resources"].update(changed)
    with pytest.raises(ValueError, match="resource identity"):
        validate_selection(selection, 1)


def test_require_all_resource_pins(selection):
    resources = selection["method"]["pi"]["resources"]
    resources["serverVersion"] = "0.13.4-rc.2+build.1"
    validate_selection(selection, 1)
    del resources["nodeVersion"]
    with pytest.raises(ValueError, match="resource identity"):
        validate_selection(selection, 1)
    del selection["method"]["pi"]["resources"]
    with pytest.raises(ValueError, match="method pin"):
        validate_selection(selection, 1)


def test_refuse_catalog_reselection_and_model_drift(selection):
    with pytest.raises(ValueError, match="initial document selection"):
        validate_selection(selection, 2)
    selection["resolved"]["options"]["models"] = {"fields": "nuextract", "reasoning": "instruct"}
    with pytest.raises(ValueError, match="instruction model"):
        validate_selection(selection, 1)
    selection["resolved"]["options"]["strategy"] = "catalog"
    with pytest.raises(ValueError, match="initial document selection"):
        validate_selection(selection, 1)


@pytest.mark.parametrize("intent,passages,historical", [
    ("RUN", [], None), ("RUN", ["one"], {"id": "previous"}), ("PAUSE", ["one"], None),
])
def test_pi_cannot_complete_empty_historical_or_paused_work(monkeypatch, selection, intent, passages, historical):
    lease = SimpleNamespace(state={"selection": selection, "intent": intent, "generation": 1},
                            call=lambda routine, *_: {"tools": []} if routine == "pi_session" else {"configuration": {}})
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "effective", lambda *_: (None, None))
    monkeypatch.setattr(worker, "CapturePlanner", lambda _: SimpleNamespace(historical={"snapshot": historical}))
    monkeypatch.setattr(worker, "planned_source", lambda *_: (None, SimpleNamespace(passages=passages)))
    plan = unwrap(worker.plan_next)
    if intent == "PAUSE":
        assert plan("extraction", "attempt") == {"boundary": True}
    else:
        with pytest.raises(ValueError, match="nonempty source without historical coverage"):
            plan("extraction", "attempt")


@pytest.mark.parametrize("pinned", [None, "b" * 64])
def test_same_generation_without_original_content_is_refused(monkeypatch, selection, pinned):
    source = {"generation": "unchanged"}
    if pinned is not None:
        source["contentDigest"] = pinned
    lease = SimpleNamespace(state={"selection": selection, "intent": "RUN", "generation": 1, "source": source})
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "effective", lambda *_: (None, None))
    monkeypatch.setattr(worker, "CapturePlanner", lambda _: SimpleNamespace(historical={"snapshot": None}))
    evidence = SimpleNamespace(passages=["one"], generation="unchanged", digest="a" * 64)
    monkeypatch.setattr(worker, "planned_source", lambda *_: (None, evidence))
    with pytest.raises(ValueError, match="content differs"):
        unwrap(worker.plan_next)("extraction", "attempt")


@pytest.mark.parametrize("intent,terminal", [("PAUSE", "PAUSED"), ("STOP", "STOPPED")])
def test_control_acknowledgement_waits_for_durable_proposals(monkeypatch, selection, intent, terminal):
    from kei_exp.kie.extract import pi_bridge

    events = []

    def call(operation, *_):
        events.append(operation)
        return {} if operation == "resolve_selection" else terminal

    def flush(lease):
        events.append("publish")
        if events.count("publish") == 1:
            raise OSError("transient publication failure")

    lease = SimpleNamespace(state={"selection": selection, "intent": intent}, call=call)
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: SimpleNamespace(call=lambda *_: None))
    monkeypatch.setattr(pi_bridge, "flush_pi_proposals", flush)
    acknowledge = unwrap(worker.acknowledge)
    with pytest.raises(OSError, match="publication failure"):
        acknowledge("extraction", "attempt", False, None)
    assert events == ["resolve_selection", "publish"]
    assert acknowledge("extraction", "attempt", False, None) == terminal
    assert events == ["resolve_selection", "publish", "resolve_selection", "publish", "acknowledge"]
