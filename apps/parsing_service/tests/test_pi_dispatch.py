"""The Pi pilot can enter only through an explicitly pinned version-3 initial Article selection."""
from contextlib import nullcontext
from inspect import unwrap
from types import SimpleNamespace

import pytest

from kei_exp.workflows import durable_extract as worker


@pytest.fixture
def selection():
    models = {"fields": "instruct", "reasoning": "instruct"}
    return {"id": "selection", "ordinal": 1, "schemaTree": {"recordScope": "document"},
            "resolved": {"options": {"strategy": "article", "models": models}},
            "method": {"models": models, "pi": {"version": 3, "sdk": "1.7.0", "contextTokens": 32768}}}


def _run_with_selection(monkeypatch, selection, *, generation=1):
    source = {"runId": "run", "generation": "unchanged", "contentDigest": "a" * 64}
    lease = SimpleNamespace(state={"selection": selection, "intent": "RUN", "generation": generation, "source": source},
                            call=lambda *_: {"snapshot": None})
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "effective", lambda *_: None)
    monkeypatch.setattr(worker.runs, "directory_of", lambda *_: "run")
    monkeypatch.setattr(worker, "load", lambda *_: SimpleNamespace(passages=["one"], generation="unchanged", digest="a" * 64))
    return unwrap(worker.run_pi_attempt)("extraction", "attempt")


@pytest.mark.parametrize("bad_pin", [
    None, {"version": 1}, {"version": 2}, {"version": 4}, {"sdk": "1.8.0"}, {"contextTokens": True},
    {"contextTokens": 0}, {"contextTokens": 1_000_000_000}, {"unknown": True},
])
def test_invalid_or_retired_pi_pin_refused(monkeypatch, selection, bad_pin):
    if bad_pin is None:
        selection["method"]["pi"] = None
    else:
        selection["method"]["pi"].update(bad_pin)
    assert _run_with_selection(monkeypatch, selection) == {"complete": False, "failure": {"code": "ValueError"}}


def test_retired_version_one_pin_with_extra_metadata_is_refused(monkeypatch, selection):
    selection["method"]["pi"].update(version=1, resources={"retired": "historical metadata"}, tokenizer="old")
    assert _run_with_selection(monkeypatch, selection) == {"complete": False, "failure": {"code": "ValueError"}}


@pytest.mark.parametrize("mutation", [
    ("ordinal", 2),
    ("generation", 2),
    ("models", {"fields": "nuextract", "reasoning": "instruct"}),
    ("strategy", "catalog"),
    ("recordScope", "records"),
])
def test_refuse_catalog_reselection_and_model_drift(monkeypatch, selection, mutation):
    kind, value = mutation
    generation = 1
    if kind == "ordinal":
        selection["ordinal"] = value
    elif kind == "generation":
        generation = value
    elif kind == "models":
        selection["resolved"]["options"]["models"] = value
    elif kind == "strategy":
        selection["resolved"]["options"]["strategy"] = value
    elif kind == "recordScope":
        selection["schemaTree"]["recordScope"] = value
    assert _run_with_selection(monkeypatch, selection, generation=generation) == {
        "complete": False, "failure": {"code": "ValueError"},
    }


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
    monkeypatch.setattr(worker, "plan_next", lambda *args: events.append("plan") or {"pi": True})
    monkeypatch.setattr(worker.DBOS, "patch", lambda name: name == "pi-native-session-v2")
    monkeypatch.setattr(worker, "run_pi_attempt", lambda *args: events.append("session") or {"complete": True, "failure": None})
    monkeypatch.setattr(worker, "acknowledge", lambda *args: events.append("acknowledge") or "COMPLETED")
    monkeypatch.setattr(worker.DBOS, "start_workflow", lambda *args, **kwargs: pytest.fail("Pi should not start captured child workflows"))
    assert unwrap(worker.extract_workflow)({"protocol": 1, "extraction_id": "extraction", "attempt_id": "attempt"}) == {"status": "COMPLETED"}
    assert events == ["plan", "session", "acknowledge"]


def test_reference_plan_never_enters_pi_attempt_or_patch(monkeypatch):
    events = []
    monkeypatch.setattr(worker, "plan_next", lambda *args: events.append("plan") or {"result": {"records": []}, "scopes": {}})
    monkeypatch.setattr(worker.DBOS, "patch", lambda *args: pytest.fail("Reference selection must not check Pi patch"))
    monkeypatch.setattr(worker, "run_pi_attempt", lambda *args: pytest.fail("Reference selection must not enter run_pi_attempt"))
    monkeypatch.setattr(worker, "publish_result", lambda *args: events.append("publish"))
    monkeypatch.setattr(worker, "acknowledge", lambda *args: events.append("acknowledge") or "COMPLETED")
    assert unwrap(worker.extract_workflow)({"protocol": 1, "extraction_id": "extraction", "attempt_id": "attempt"}) == {"status": "COMPLETED"}
    assert events == ["plan", "publish", "acknowledge"]


def test_resolve_configuration_refuses_non_instruct_pi_provider(monkeypatch, selection):
    monkeypatch.setattr(worker, "check", lambda *_: None)
    monkeypatch.setattr(
        worker,
        "provider_for",
        lambda key: ({"key": key, "model": "nu", "adapter": "nuextract", "adapterVersion": 1,
                      "url": "http://127.0.0.1:1", "timeout": 1, "maxTokens": 256}, None),
    )
    with pytest.raises(ValueError, match="HTTP instruction provider"):
        worker.resolve_configuration(selection)


@pytest.mark.parametrize("transient", [OSError("worker pipe closed"), TimeoutError("provider timeout")])
def test_transient_pi_runtime_errors_propagate_for_dbos_retry(monkeypatch, selection, transient):
    import sys

    source = {"runId": "run", "generation": "unchanged", "contentDigest": "a" * 64}
    lease = SimpleNamespace(
        state={"selection": selection, "intent": "RUN", "generation": 1, "source": source},
        call=lambda *_: {"snapshot": None},
    )
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: None)
    monkeypatch.setattr(worker, "effective", lambda *_: None)
    monkeypatch.setattr(worker.runs, "directory_of", lambda *_: "run")
    monkeypatch.setattr(worker, "load", lambda *_: SimpleNamespace(passages=["one"], generation="unchanged", digest="a" * 64))
    monkeypatch.setitem(
        sys.modules,
        "kei_exp.kie.extract.pi_runtime",
        SimpleNamespace(run_article=lambda *args, **kwargs: (_ for _ in ()).throw(transient)),
    )
    with pytest.raises(type(transient)):
        unwrap(worker.run_pi_attempt)("extraction", "attempt")


@pytest.mark.parametrize("saved,terminal", [(None, "PAUSED"), ("STOPPED", "STOPPED")])
def test_acknowledgement_reads_existing_outcome_or_acknowledges_once(monkeypatch, selection, saved, terminal):
    events = []

    def pool_call(operation, *_):
        events.append(operation)
        return saved

    lease = SimpleNamespace(state={"selection": selection, "intent": "PAUSE"},
                            call=lambda op, *args: events.append((op, *args)) or terminal)
    monkeypatch.setattr(worker, "Lease", lambda *_: nullcontext(lease))
    monkeypatch.setattr(worker, "coordinator", lambda: SimpleNamespace(call=pool_call))
    assert unwrap(worker.acknowledge)("extraction", "attempt", False, None) == terminal
    expected = ["read_attempt_outcome"] if saved is not None else ["read_attempt_outcome", ("acknowledge", False, None)]
    assert events == expected
