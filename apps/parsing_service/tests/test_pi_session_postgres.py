"""Partial Pi batches, published values and split-turn compaction under a real worker lease."""
import json
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from kei_exp.kie.extract.durable import Boundary
from kei_exp.kie.extract.pi_capture import POLICY, prepare_turn
from kei_exp.kie.extract.pi_session import PiSession
from kei_exp.kie.extract.pi_tools import ArticlePiTools
from kei_exp.kie.extract.retained import publish_values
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
    ids = seed(database, "fixture", strategy="ARTICLE", method={"pi": PIN}, options={"strategy": "article"}, schema=TREE)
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
    publish_values(lease, **domain.provisional_values())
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
    publish_values(replacement, **restored.provisional_values())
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
