"""Partial Pi batches, published values and split-turn compaction under a real worker lease."""
import json
from inspect import unwrap
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from kei_exp.kie.extract.durable import Boundary
from kei_exp.kie.extract.pi_capture import POLICY, prepare_turn
from kei_exp.kie.extract.pi_session import PiSession
from kei_exp.kie.extract.pi_tools import ArticlePiTools
from kei_exp.kie.extract.pi_bridge import publish_pi_proposals
from kei_exp.kie.extract.schema import Schema
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.test_durable_entry_reuse_postgres import seed
from tests.test_extract_stages import evidence, passages

MODEL = "qwen2.5:7b"
RESOURCES = {"modelDigest": "a" * 64, "serverVersion": "0.1.0", "runnerDigest": "b" * 64, "nodeVersion": "v24.17.0"}
PIN = {"resources": RESOURCES, "version": 1, "sdk": "1.7.0", "tokenizer": POLICY, "contextTokens": 8192, "maxAttempts": 8, "maxTokens": 32768}
TREE = {"recordDescription": "An Article", "recordScope": "document", "schemaNodes": [{"name": "title", "id": "t", "type": "string"}]}
BODY = {"model": MODEL, "stream": False, "max_tokens": 32, "temperature": 0, "messages": [{"role": "user", "content": "Extract the title."}]}
ENTRIES = [{"type": "session", "id": "977b5b69-298a-40b6-ae60-db40915ae152"},
           {"type": "message", "id": "before-model", "args": {"longProperty": 3, "a": 4}}]


@pytest.fixture
def admitted(database, coordination_database):
    ids = seed(database, "fixture", strategy="ARTICLE", method={"pi": PIN}, options={"strategy": "article"}, schema=TREE,
               content_digest="d1")
    provider = {"key": "instruct", "adapter": "instruct", "adapterVersion": 1, "model": MODEL, "maxTokens": 64,
                "timeout": 1, "url": "http://127.0.0.1:1/v1/chat/completions"}
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids["extraction"], ids["attempt"])
        lease.call("resolve_selection", {"models": {"fields": provider, "reasoning": provider}, "planner": 1,
                   "options": {"strategy": "article"}, "protocols": {"calls": 1, "source": "document"}})
        with psycopg.connect(database, autocommit=True) as db:
            yield db, pool, lease, ids
    finally:
        pool.close()


def commit(lease, capture, message):
    """Supply synthetic wire data through the FREE routines that the DBOS child uses."""
    saved = lease.call("read_call", capture)
    assert lease.call("begin_call", capture)
    finish = "tool_calls" if "tool_calls" in message else "stop"
    response = {"model": MODEL, "choices": [{"finish_reason": finish, "message": {"role": "assistant", **message}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 4, "total_tokens": 14}}
    call = {"stage": "pi-turn", "ok": True, "recovered": False, "input_tokens": 10, "output_tokens": 4}
    lease.call("commit_output", capture, saved["input"]["digest"], {"response": response, "calls": [call],
               "piAttempt": [lease.attempt, lease.epoch]})


def test_partial_batch_keeps_receipt_and_reviewed_snapshot(admitted):
    db, pool, lease, ids = admitted
    tools = [{"type": "function", "function": {"name": name, "parameters": {"type": "object"}}} for name in ("propose", "read")]
    propose = {"field": "t", "value": "A title", "ungroundedReason": "source location not available"}
    source = evidence(passages(["Printed title"]))
    domain = ArticlePiTools(source, Schema.model_validate(TREE))
    domain.execute("read", {"segment": source.passages[0].id})
    session = PiSession(lease)
    assert session.load() == {"turn": 0, "entries": [], "tools": []}
    session.checkpoint(ENTRIES, 0)
    capture = prepare_turn(lease, 0, {**BODY, "tools": tools})["capture"]
    with pytest.raises(psycopg.errors.InvalidParameterValue):
        session.apply_tool(capture, "propose", "first", propose, lambda: pytest.fail("uncommitted capture"))
    batch = [{"id": call_id, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
             for call_id, name, args in [("first", "propose", propose), ("second", "read", {"offset": 3})]]
    commit(lease, capture, {"tool_calls": batch})
    first = session.apply_tool(capture, "propose", "first", propose, lambda: {
        "ok": True, "value": domain.execute("propose", propose, capture_id=capture)})
    publish_pi_proposals(lease, domain.schema, domain.candidates.values(), source_name=source.source_name)
    snapshot = lease.call("read_latest_snapshot")
    value, = snapshot["values"]
    assert value["modelValue"] == "A title"
    decision = {"action": "EDITED", "value": "Reviewed title", "snapshotVersion": snapshot["version"]}
    # Fixture of a persisted researcher edit to the provisional value. The worker has no rights to write it.
    db.execute('''INSERT INTO extraction_runtime.correction
        (id,"projectId","extractionId","valueId",revision,"feedbackVersion","snapshotVersion","selectionId",decision,candidate,included)
        VALUES (gen_random_uuid(),%s,%s,%s,1,1,%s,%s,%s,'{}',false)''',
        (ids["project"], lease.extraction, value["id"], snapshot["version"], ids["selection"], Jsonb(decision)))
    db.execute("UPDATE extraction_runtime.head SET intent='PAUSE' WHERE id=%s", (lease.extraction,))
    second = {"ok": False, "error": "out of range"}
    with pytest.raises(Boundary):
        session.apply_tool(capture, "read", "second", {"offset": 3}, lambda: second)
    db.execute('''UPDATE extraction_runtime.head SET "leaseUntil"=clock_timestamp(),intent='RUN' WHERE id=%s''', (lease.extraction,))
    replacement = Lease(pool, lease.extraction, lease.attempt)
    with pytest.raises(psycopg.errors.SerializationFailure):
        session.load()
    resumed = PiSession(replacement)
    state = resumed.load()
    assert state["entries"] == ENTRIES and list(state["entries"][1]["args"]) == ["longProperty", "a"]
    reordered = [ENTRIES[0], {**ENTRIES[1], "args": {"a": 4, "longProperty": 3}}]
    with pytest.raises(ValueError, match="different session transcript"):
        resumed.checkpoint(reordered, 0)
    receipt, = state["tools"]
    restored = ArticlePiTools(source, Schema.model_validate(TREE))
    restored.restore(receipt["name"], receipt["args"], receipt["result"]["value"])
    resumed.checkpoint(ENTRIES, 0)
    assert resumed.apply_tool(capture, "propose", "first", propose, lambda: pytest.fail("duplicate propose")) == first
    publish_pi_proposals(replacement, restored.schema, restored.candidates.values(), source_name=source.source_name)
    assert replacement.call("read_latest_snapshot") == snapshot
    assert db.execute('SELECT decision, "valueId", "snapshotVersion" FROM extraction_runtime.correction').fetchall() == [
        (decision, value["id"], snapshot["version"])]
    with pytest.raises(psycopg.errors.UniqueViolation):
        resumed.apply_tool(capture, "read", "first", propose, lambda: pytest.fail("receipt identity mismatch"))
    with pytest.raises(psycopg.errors.InvalidParameterValue):
        resumed.apply_tool(capture, "read", "second", {"offset": 1}, lambda: pytest.fail("wrong arguments"))
    assert resumed.apply_tool(capture, "read", "second", {"offset": 3}, lambda: second) == second
    final = ENTRIES + [{"type": "message", "id": "after-batch"}]
    resumed.checkpoint(final, 1)
    with pytest.raises(ValueError, match="different session transcript"):
        resumed.checkpoint(ENTRIES, 1)
    with pytest.raises(psycopg.errors.InvalidParameterValue):
        replacement.call("publish_plan", str(uuid4()), "pi-session:turn:3", {
            "plannerVersion": 1, "selectionId": ids["selection"], "sourceGeneration": replacement.state["source"]["generation"],
            "units": [], "coverage": {},
        })
    after = PiSession(replacement).load()
    assert after["entries"] == final and after["turn"] == 1
    assert [r["result"] for r in after["tools"]] == [first, second]


def test_checkpoint_after_split_compaction_requires_every_committed_summary(admitted):
    _, _, lease, _ = admitted
    session = PiSession(lease)
    session.checkpoint(ENTRIES, 0)
    compacted = ENTRIES + [{"type": "compaction", "summary": "History and turn prefix"}]
    body = {**BODY, "messages": [{"role": "user", "content": "Summarize history"}]}
    first = prepare_turn(lease, 0, body, purpose="compaction")
    commit(lease, first["capture"], {"content": "History summary"})
    second = prepare_turn(lease, 1, {**BODY, "messages": [{"role": "user", "content": "Summarize turn prefix"}]}, purpose="compaction")
    with pytest.raises(psycopg.errors.SerializationFailure):
        session.checkpoint(compacted, 2)
    assert PiSession(lease).load()["turn"] == 0
    assert prepare_turn(lease, 0, body, purpose="compaction")["response"]["choices"][0]["message"]["content"] == "History summary"
    commit(lease, second["capture"], {"content": "Turn summary"})
    with pytest.raises(psycopg.errors.SerializationFailure):
        session.checkpoint(ENTRIES + [{"type": "message"}], 2)
    session.checkpoint(compacted, 2)
    assert PiSession(lease).load() == {"entries": compacted, "turn": 2, "tools": []}


def test_worker_enters_pi_session_only_through_the_restricted_runtime_owner(coordination_database):
    with psycopg.connect(coordination_database) as worker:
        row = worker.execute("""
            SELECT pg_get_userbyid(p.proowner), p.prosecdef, p.proconfig,
                   has_function_privilege(current_user, p.oid, 'EXECUTE'),
                   EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                           WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
            FROM pg_proc p WHERE p.oid='extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb)'::regprocedure
        """).fetchone()
        assert row == ("free_extraction_runtime", True, ["search_path=pg_catalog"], True, False)


def test_resumed_turn_reuses_its_frozen_researcher_guidance(admitted):
    from kei_exp.kie.extract.durable import field_meaning

    db, pool, lease, ids = admitted
    node, = TREE["schemaNodes"]

    def correction(value_id, revision, version, value, meaning=None):
        correction_id = str(uuid4())
        record = {"id": correction_id, "fieldId": node["id"], "meaning": meaning or field_meaning(node),
                  "node": node, "value": value, "sourceContext": {"sourceRevisionId": ids["source"]}}
        db.execute('''INSERT INTO extraction_runtime.correction
            (id,"projectId","extractionId","valueId",revision,"feedbackVersion","snapshotVersion","selectionId",decision,candidate,included)
            VALUES (%s,%s,%s,%s,%s,%s,1,%s,%s,%s,true)''', (correction_id, ids["project"], lease.extraction, value_id,
                   revision, version, ids["selection"], Jsonb({"action": "EDITED", "value": value}), Jsonb(record)))
        db.execute('UPDATE extraction_runtime."feedbackHead" SET version=%s WHERE id=%s', (version, ids["project"]))
        return record

    accepted = correction("v1", 1, 1, "First correction")
    changed = correction("v2", 1, 2, "Old meaning", "different-field-meaning")
    too_large = correction("v3", 1, 3, "Large omitted example " * 800)
    capture = prepare_turn(lease, 0, BODY)["capture"]
    before = lease.call("read_call", capture)["input"]
    frozen = before["request"]
    assert frozen["examples"] == [accepted]
    assert frozen["omissions"] == [{"id": too_large["id"], "reason": "budget"},
                                   {"id": changed["id"], "reason": "incompatible"}]
    wire = json.loads(frozen["wire"])
    assert "First correction" in wire["messages"][0]["content"] and wire["messages"][1:] == BODY["messages"]
    assert frozen["budget"]["counted"] + frozen["budget"]["reserve"] <= PIN["contextTokens"]
    commit(lease, capture, {"content": "First answer"})
    db.execute("UPDATE extraction_runtime.head SET intent='PAUSE' WHERE id=%s", (lease.extraction,))
    assert lease.call("acknowledge", False, None) == "PAUSED"

    replacement = correction("v1", 2, 4, "Later correction")
    resume = str(uuid4())
    db.execute('''INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId")
                  VALUES (%s,%s,%s,2,%s)''', (resume, lease.extraction, ids["selection"], "kei-extract:" + resume))
    db.execute('''UPDATE extraction_runtime.head SET intent='RUN',"attemptId"=%s,fence=2 WHERE id=%s''',
               (resume, lease.extraction))
    with Lease(pool, lease.extraction, resume) as next_lease:
        replay = prepare_turn(next_lease, 0, BODY)
        assert replay["capture"] == capture and replay["response"]["choices"][0]["message"]["content"] == "First answer"
        assert next_lease.call("read_call", capture)["input"] == before
        next_id = prepare_turn(next_lease, 1, BODY, purpose="repair")["capture"]
        fresh = next_lease.call("read_call", next_id)["input"]["request"]
        assert fresh["examples"] == [replacement]
        assert "Later correction" in fresh["wire"] and "First correction" not in fresh["wire"]
        compact = prepare_turn(next_lease, 2, BODY, purpose="compaction")["capture"]
        summary = next_lease.call("read_call", compact)["input"]["request"]
        assert summary["examples"] == [] and json.loads(summary["wire"]) == BODY
        assert {o["id"] for o in summary["omissions"]} == {replacement["id"], changed["id"], too_large["id"]}
        assert all(o["reason"] == "stage" for o in summary["omissions"])

@pytest.mark.parametrize("boundary,terminal", [("stop", "STOPPED"), ("publication_error", "FAILED"), ("budget", "FAILED")])
def test_drained_attempt_publishes_committed_proposals(admitted, monkeypatch, boundary, terminal):
    from kei_exp.kie.extract import pi_bridge
    from kei_exp.workflows import durable_extract as worker

    db, pool, lease, _ = admitted
    source = replace(evidence(passages(["Conflicting readings."])), generation=lease.state["source"]["generation"])
    domain = ArticlePiTools(source, Schema.model_validate(TREE))
    session = PiSession(lease)
    session.checkpoint(ENTRIES, 0)
    tools = [{"type": "function", "function": {"name": name, "parameters": {"type": "object"}}}
             for name in ("read", "propose")]
    capture = prepare_turn(lease, 0, {**BODY, "tools": tools})["capture"]
    invocations = [("read", {"segment": source.passages[0].id})] + [
        ("propose", {"field": "t", "value": v, "ungroundedReason": "uncertain attribution"}) for v in ("North", "South")]
    calls = [{"id": f"p{i}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
             for i, (name, args) in enumerate(invocations)]
    commit(lease, capture, {"tool_calls": calls})
    for i, (name, args) in enumerate(invocations):
        session.apply_tool(capture, name, f"p{i}", args, lambda: {
            "ok": True, "value": domain.execute(name, args, capture_id=capture)})
    assert lease.call("read_latest_snapshot") is None
    if boundary == "stop":
        db.execute("UPDATE extraction_runtime.head SET intent='STOP' WHERE id=%s", (lease.extraction,))
    monkeypatch.setattr(worker, "coordinator", lambda: pool)
    acknowledge = unwrap(worker.acknowledge)
    monkeypatch.setattr(worker, "acknowledge", acknowledge)
    if boundary == "publication_error":
        attempts = 0
        publish = pi_bridge.publish_values

        def fail_first_publication(*args, **kwargs):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise TimeoutError("publication after the tool receipt failed")
            return publish(*args, **kwargs)

        monkeypatch.setattr(pi_bridge, "publish_values", fail_first_publication)
        monkeypatch.setattr(worker, "plan_next", lambda *_: pi_bridge.flush_pi_proposals(lease))
        result = unwrap(worker.extract_workflow)({"protocol": 1, "extraction_id": lease.extraction, "attempt_id": lease.attempt})
        assert result == {"status": terminal} and attempts == 2
        assert db.execute('SELECT failure FROM extraction_runtime.attempt WHERE id=%s', (lease.attempt,)).fetchone() == (
            {"code": "TimeoutError"},)
    else:
        failure = {"code": "pi_budget_exhausted"} if boundary == "budget" else None
        assert acknowledge(lease.extraction, lease.attempt, False, failure) == terminal
    assert acknowledge(lease.extraction, lease.attempt, False, None) == terminal
    rows = db.execute('SELECT "values" FROM extraction_runtime.snapshot WHERE "extractionId"=%s', (lease.extraction,)).fetchall()
    assert len(rows) == 1
    value, = rows[0][0]
    assert value["modelValue"] is None and not value["evidence"]
    assert value["disagreement"] == [{"path": [], "alternatives": [
        {"value": "North", "segments": ["p1_s0"]}, {"value": "South", "segments": ["p1_s0"]}]}]
    assert db.execute('SELECT count(*) FROM extraction_runtime.capture WHERE "extractionId"=%s', (lease.extraction,)).fetchone() == (1,)



@pytest.mark.parametrize("refused", [False, True])
def test_failed_pi_without_publishable_proposals_keeps_its_original_failure(admitted, monkeypatch, refused):
    from kei_exp.workflows import durable_extract as worker

    db, pool, lease, _ = admitted
    if refused:
        PiSession(lease).checkpoint(ENTRIES, 0)
        body = {**BODY, "tools": [{"type": "function", "function": {"name": "propose", "parameters": {"type": "object"}}}]}
        capture = prepare_turn(lease, 0, body)["capture"]
        commit(lease, capture, {"tool_calls": [{"id": "invalid", "type": "function", "function": {"name": "propose", "arguments": "{}"}}]})
        PiSession(lease).apply_tool(capture, "propose", "invalid", {}, lambda: {"ok": False, "error": "unknown field"})
    assert lease.call("pi_session", "proposals", {}) == []
    monkeypatch.setattr(worker, "coordinator", lambda: pool)
    monkeypatch.setattr(worker, "acknowledge", unwrap(worker.acknowledge))

    def fail_before_tools(*_):
        raise ValueError("invalid source")

    monkeypatch.setattr(worker, "plan_next", fail_before_tools)
    assert unwrap(worker.extract_workflow)({"protocol": 1, "extraction_id": lease.extraction,
                                           "attempt_id": lease.attempt}) == {"status": "FAILED"}
    assert db.execute('SELECT failure FROM extraction_runtime.attempt WHERE id=%s', (lease.attempt,)).fetchone() == (
        {"code": "ValueError"},)
    assert db.execute('SELECT count(*) FROM extraction_runtime.snapshot WHERE "extractionId"=%s', (lease.extraction,)).fetchone() == (0,)


def test_pi_frozen_configuration_only_records_the_method_that_executes(database, admitted, monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.kie.extract.token_lineage import MODEL as token_capable_model
    from kei_exp.workflows import durable_extract as worker

    _, pool, _, ids = admitted
    keys = {"fields": "instruct", "reasoning": "instruct"}
    options = {"strategy": "article", "models": keys}
    model = models.ExtractModel("instruct", token_capable_model, "http://127.0.0.1:1/v1/chat/completions", "instruct", frozenset(keys))
    monkeypatch.setitem(models.EXTRACT_MODELS, "instruct", model)
    case = seed(database, "fixture", ids={key: str(uuid4()) for key in ids}, strategy="ARTICLE",
                method={"pi": PIN, "models": keys}, schema=TREE, options=options)
    with Lease(pool, case["extraction"], case["attempt"]) as lease:
        worker.effective(lease)
        saved = lease.call("resolve_selection", None)
        frozen = saved["configuration"]
        assert frozen["options"] == options
        assert frozen["protocols"] == {"calls": 1, "composer": 2, "source": "document"}
        assert frozen["models"]["fields"] == frozen["models"]["reasoning"]
        assert frozen["models"]["fields"]["model"] == token_capable_model
    monkeypatch.delitem(models.EXTRACT_MODELS, "instruct")
    with Lease(pool, case["extraction"], case["attempt"]) as restarted:
        worker.effective(restarted)
        assert restarted.state["effective"] == frozen and restarted.call("resolve_selection", None) == saved


def test_pi_selection_and_capture_accept_the_same_resource_versions(database, admitted, monkeypatch):
    from kei_exp.kie.extract import pi_capture
    from kei_exp.kie.extract.pi_method import validate_selection

    _, pool, original, ids = admitted
    models = {"fields": "instruct", "reasoning": "instruct"}
    options = {"strategy": "article", "models": models}
    effective = {**original.call("resolve_selection", None)["configuration"], "options": options}
    monkeypatch.setattr(pi_capture, "verify_model", lambda provider, resources: None)
    monkeypatch.setattr(pi_capture, "count_vllm", lambda provider, body, context: 16)
    cases = json.loads((Path(__file__).parent / "fixtures/contracts/pi-resource-versions.json").read_text())
    for overrides, accepted in cases:
        resources = {**RESOURCES, **overrides}
        pin = {**PIN, "resources": resources}
        if "modelRevision" in overrides:
            pin["tokenizer"] = pi_capture.VLLM_POLICY
            resources.update(serverImage="sha256:" + "d" * 64, templateDigest="e" * 64)
        case = seed(database, "fixture", ids={key: str(uuid4()) for key in ids}, strategy="ARTICLE",
                    method={"pi": pin, "models": models}, schema=TREE, options=options)
        with Lease(pool, case["extraction"], case["attempt"]) as lease:
            lease.call("resolve_selection", effective)
            if accepted:
                validate_selection(lease.state["selection"], 1)
                assert prepare_turn(lease, 0, BODY)["capture"]
            else:
                with pytest.raises(ValueError, match="invalid pinned Pi resource"):
                    validate_selection(lease.state["selection"], 1)
                with pytest.raises(psycopg.errors.InvalidParameterValue):
                    prepare_turn(lease, 0, BODY)
