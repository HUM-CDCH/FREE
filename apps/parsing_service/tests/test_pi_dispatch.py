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
    return {"id": "selection", "ordinal": 1, "schemaTree": {"recordScope": "document"},
            "resolved": {"options": {"strategy": "article", "models": models}},
            "method": {"models": models, "pi": {"version": 2, "sdk": "1.7.0", "contextTokens": 32768}}}



@pytest.mark.parametrize("bad_pin", [
    None, {"version": 3}, {"sdk": "1.8.0"}, {"contextTokens": True},
    {"contextTokens": 0}, {"contextTokens": 1_000_000_000}, {"unknown": True},
])
def test_invalid_pi_pin_refused(selection, bad_pin):
    if bad_pin is None:
        selection["method"]["pi"] = None
    else:
        selection["method"]["pi"].update(bad_pin)
    with pytest.raises(ValueError, match="method pin"):
        validate_selection(selection, 1)


def test_persisted_version_one_pin_remains_readable(selection):
    selection["method"]["pi"].update(version=1, resources={"retired": "historical metadata"}, tokenizer="old")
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
    source = {"runId": "run", "generation": "unchanged", "contentDigest": "a" * 64}
    lease = SimpleNamespace(state={"selection": selection, "intent": intent, "generation": 1, "source": source},
                            call=lambda *_: {"snapshot": historical})
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "effective", lambda *_: None)
    monkeypatch.setattr(worker.runs, "directory_of", lambda *_: "run")
    monkeypatch.setattr(worker, "load", lambda *_: SimpleNamespace(passages=passages, generation="unchanged", digest="a" * 64))
    outcome = unwrap(worker.run_pi_attempt)("extraction", "attempt")
    assert outcome == {"complete": False, "failure": None if intent == "PAUSE" else {"code": "ValueError"}}


@pytest.mark.parametrize("pinned", [None, "b" * 64])
def test_same_generation_without_original_content_is_refused(monkeypatch, selection, pinned):
    source = {"runId": "run", "generation": "unchanged", "contentDigest": pinned}
    lease = SimpleNamespace(state={"selection": selection, "intent": "RUN", "generation": 1, "source": source})
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "effective", lambda *_: None)
    monkeypatch.setattr(worker.runs, "directory_of", lambda *_: "run")
    monkeypatch.setattr(worker, "load", lambda *_: SimpleNamespace(passages=["one"], generation="unchanged", digest="a" * 64))
    assert unwrap(worker.run_pi_attempt)("extraction", "attempt") == {"complete": False, "failure": {"code": "ValueError"}}


def test_new_pi_history_runs_one_native_step_before_acknowledgement(monkeypatch):
    events = []
    monkeypatch.setattr(worker.DBOS, "patch", lambda name: name == "pi-native-session-v2")
    monkeypatch.setattr(worker, "run_pi_attempt", lambda *args: events.append("session") or {"complete": True, "failure": None})
    monkeypatch.setattr(worker, "acknowledge", lambda *args: events.append("acknowledge") or "COMPLETED")
    monkeypatch.setattr(worker, "plan_next", lambda *args: pytest.fail("Pi should not plan captured child workflows"))
    assert unwrap(worker.extract_workflow)({"protocol": 1, "extraction_id": "extraction", "attempt_id": "attempt"}) == {"status": "COMPLETED"}
    assert events == ["session", "acknowledge"]


@pytest.mark.parametrize("intent,terminal", [("PAUSE", "PAUSED"), ("STOP", "STOPPED")])
def test_control_acknowledgement_waits_for_durable_proposals(monkeypatch, selection, intent, terminal):
    from kei_exp.kie.extract import pi_runtime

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
    monkeypatch.setattr(pi_runtime, "flush_pi_proposals", flush)
    acknowledge = unwrap(worker.acknowledge)
    with pytest.raises(OSError, match="publication failure"):
        acknowledge("extraction", "attempt", False, None)
    assert events == ["resolve_selection", "publish"]
    assert acknowledge("extraction", "attempt", False, None) == terminal
    assert events == ["resolve_selection", "publish", "resolve_selection", "publish", "acknowledge"]
