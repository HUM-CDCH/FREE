"""The offline harness follows the worker's boundary and per-role dispatch decisions."""
from inspect import unwrap

import pytest

from experiments.durable_replay import replay
from experiments.durable_replay.dispatch import dispatch
from kei_exp.workflows import durable_extract as worker


@pytest.mark.postgres
def test_replay_stops_before_invoking_a_boundary_plan(monkeypatch):
    plan = unwrap(worker.plan_next)

    def boundary(*ids):
        return {**plan(*ids), "boundary": True}

    monkeypatch.setattr(worker, "plan_next", boundary)
    monkeypatch.setattr(worker, "invoke_capture", lambda *args: pytest.fail("invoked a capture at a boundary"))
    with pytest.raises(ValueError, match="worker stopped before completion"):
        replay.replay(replay.FIXTURES / "native-report")


@pytest.mark.postgres
@pytest.mark.parametrize("case,multiple,reason", [
    ("native-report", False, "dispatch role changed"),
    ("scan", True, r"durable step \d+ changed \(invoke\)"),
])
def test_replay_rejects_a_changed_dispatch_role(monkeypatch, case, multiple, reason):
    plan = unwrap(worker.plan_next)

    def change_role(*ids):
        work = plan(*ids)
        pending = work.get("pending", [])
        if pending and work["roles"][pending[-1]] == "fields" and (not multiple or len(pending) > 1):
            capture = pending[-1]
            work["roles"][capture] = "reasoning"
        return work

    monkeypatch.setattr(worker, "plan_next", change_role)
    with pytest.raises(ValueError, match=reason):
        replay.replay(replay.FIXTURES / case)


def test_dispatch_starts_one_child_per_role_before_waiting(monkeypatch):
    roles = {"f1": "fields", "f2": "fields", "r1": "reasoning"}
    completed = []
    starts_and_waits = []

    def plan(*ids):
        pending = [key for key in roles if key not in completed]
        if pending:
            return {"pending": pending, "roles": roles, "priorities": {}}
        return {"result": {"completeness": {"processing": True}}, "scopes": {}}

    def invoke(extraction, attempt, capture, priority):
        starts_and_waits.append(("wait", capture))
        completed.append(capture)
        return {"ok": True}

    def event(op, **data):
        if op == "invoke":
            starts_and_waits.append(("start", data["capture"]))

    monkeypatch.setattr(worker.config, "CATALOG_CHUNKS", 1)
    monkeypatch.setattr(worker, "invoke_capture", invoke)
    monkeypatch.setattr(worker, "publish_result", lambda *_: None)
    monkeypatch.setattr(worker, "acknowledge", lambda *_: "COMPLETED")
    dispatch(worker, ("extraction", "attempt"), plan, event, roles)
    assert starts_and_waits == [("start", "f1"), ("start", "r1"), ("wait", "f1"),
                                ("start", "f2"), ("wait", "r1"), ("wait", "f2")]
