"""Persisted pilot receipts remain readable; native Pi saves application results without a transcript ledger."""
from inspect import unwrap
from uuid import uuid4

import psycopg
import pytest
from psycopg.types.json import Jsonb

from kei_exp.kie.extract.pi_runtime import flush_pi_proposals
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.test_durable_entry_reuse_postgres import seed

pytestmark = pytest.mark.postgres
MODEL = "qwen2.5:7b"
MODELS = {"fields": "instruct", "reasoning": "instruct"}
PIN = {"version": 2, "sdk": "1.7.0", "contextTokens": 8192}
TREE = {"recordDescription": "An Article", "recordScope": "document", "schemaNodes": [{"name": "title", "id": "t", "type": "string"}]}


@pytest.fixture
def admitted(database, coordination_database, request):
    pin = getattr(request, "param", PIN)
    options = {"strategy": "article", "models": MODELS}
    ids = seed(database, "fixture", strategy="ARTICLE", method={"pi": pin, "models": MODELS}, options=options,
               schema=TREE, content_digest="d1")
    provider = {"key": "instruct", "adapter": "instruct", "adapterVersion": 1, "model": MODEL, "maxTokens": 64,
                "timeout": 1, "url": "http://127.0.0.1:1/v1/chat/completions"}
    pool = CoordinationPool(coordination_database)
    try:
        lease = Lease(pool, ids["extraction"], ids["attempt"])
        lease.call("resolve_selection", {"models": {"fields": provider, "reasoning": provider}, "planner": 1,
                   "options": options, "protocols": {"calls": 1, "source": "document"}})
        with psycopg.connect(database, autocommit=True) as db:
            yield db, pool, lease, ids
    finally:
        pool.close()


def historical_receipt(db, lease, *, selection=None, generation=1, source_digest="d1"):
    """Fixture of an already committed legacy plan, independent of the removed HTTP/capture writer."""
    source_generation = lease.state["source"]["generation"]
    captured = str(uuid4())
    receipt = {"generation": source_generation, "sourceDigest": source_digest, "offsetUnit": "unicode-code-point",
               "candidates": [{"id": str(uuid4()), "fieldId": "t", "schemaPath": ["t"], "occurrences": [],
                               "value": value, "anchor": None, "sourceRef": None, "evidence": None,
                               "readIn": ["p1_s0"], "generation": source_generation, "producingCapture": captured,
                               "ungroundedReason": "uncertain attribution"} for value in ("North", "South")]}
    manifest = {"plannerVersion": 1, "selectionId": selection or lease.state["selection"]["id"],
                "sourceGeneration": source_generation, "units": [], "coverage": {}, "seq": 0,
                "receipt": {"capture": captured, "callId": "historical-proposals", "name": "propose", "args": {},
                            "result": {"ok": True, "value": receipt}}}
    identity = str(uuid4())
    db.execute('''INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
        VALUES (%s,%s,%s,%s,extraction_runtime.content_hash(%s),%s)''',
        (identity, lease.extraction, generation, "pi-session:tool:" + identity, Jsonb(manifest), Jsonb(manifest)))
    return identity, manifest, receipt


@pytest.mark.parametrize("admitted", [{**PIN, "version": 1}], indirect=True)
def test_legacy_proposals_are_scoped_and_publish_once_after_stop(admitted):
    db, _, lease, ids = admitted
    identity, manifest, receipt = historical_receipt(db, lease)
    historical_receipt(db, lease, selection=str(uuid4()))
    historical_receipt(db, lease, generation=2)
    assert lease.call("pi_session", "proposals", {}) == [receipt]
    db.execute("UPDATE extraction_runtime.head SET intent='STOP' WHERE id=%s", (lease.extraction,))
    flush_pi_proposals(lease)
    snapshot = lease.call("read_latest_snapshot")
    value, = snapshot["values"]
    assert value["modelValue"] is None and not value["evidence"]
    assert value["disagreement"] == [{"path": [], "alternatives": [
        {"value": "North", "segments": ["p1_s0"]}, {"value": "South", "segments": ["p1_s0"]}]}]
    decision = {"action": "EDITED", "value": "Reviewed title", "snapshotVersion": snapshot["version"]}
    db.execute('''INSERT INTO extraction_runtime.correction
        (id,"projectId","extractionId","valueId",revision,"feedbackVersion","snapshotVersion","selectionId",decision,candidate,included)
        VALUES (gen_random_uuid(),%s,%s,%s,1,1,%s,%s,%s,'{}',false)''',
        (ids["project"], lease.extraction, value["id"], snapshot["version"], ids["selection"], Jsonb(decision)))
    flush_pi_proposals(lease)
    assert lease.call("read_latest_snapshot") == snapshot
    assert db.execute('SELECT decision,"valueId" FROM extraction_runtime.correction').fetchall() == [(decision, value["id"])]
    assert db.execute('SELECT manifest FROM extraction_runtime.plan WHERE id=%s', (identity,)).fetchone() == (manifest,)
    assert db.execute('SELECT count(*) FROM extraction_runtime.snapshot').fetchone() == (1,)
    assert lease.call("acknowledge", False, None) == "STOPPED"


def test_legacy_receipt_with_another_source_cannot_publish(admitted):
    db, _, lease, _ = admitted
    historical_receipt(db, lease, source_digest="another-source")
    with pytest.raises(ValueError, match="admitted source"):
        flush_pi_proposals(lease)
    assert lease.call("read_latest_snapshot") is None


def test_worker_reads_legacy_receipts_only_with_the_authorized_lease(admitted, coordination_database):
    _, pool, lease, _ = admitted
    with pytest.raises(psycopg.errors.SerializationFailure):
        pool.call("pi_session", lease.extraction, lease.attempt, lease.epoch + 1, "proposals", {})
    for action in ("planned_turn", "load", "checkpoint", "lookup", "tool"):
        with pytest.raises(psycopg.errors.InvalidParameterValue, match="only historical proposals can be read"):
            lease.call("pi_session", action, {})
    assert lease.call("pi_session", "proposals", {}) == []
    with psycopg.connect(coordination_database) as worker:
        row = worker.execute("""
            SELECT pg_get_userbyid(p.proowner), p.prosecdef, p.proconfig,
                   has_function_privilege(current_user, p.oid, 'EXECUTE'),
                   EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                           WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
            FROM pg_proc p WHERE p.oid='extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb)'::regprocedure
        """).fetchone()
        assert row == ("free_extraction_runtime", True, ["search_path=pg_catalog"], True, False)


def test_native_attempt_without_source_keeps_its_original_failure(admitted, monkeypatch):
    from kei_exp.workflows import durable_extract as worker

    db, pool, lease, _ = admitted
    monkeypatch.setattr(worker, "coordinator", lambda: pool)
    monkeypatch.setattr(worker.runs, "directory_of", lambda _: None)
    outcome = unwrap(worker.run_pi_attempt)(lease.extraction, lease.attempt)
    assert outcome == {"complete": False, "failure": {"code": "ValueError"}}
    acknowledge = unwrap(worker.acknowledge)
    assert acknowledge(lease.extraction, lease.attempt, **outcome) == "FAILED"
    assert acknowledge(lease.extraction, lease.attempt, False, None) == "FAILED"
    assert db.execute('SELECT failure FROM extraction_runtime.attempt WHERE id=%s', (lease.attempt,)).fetchone() == (
        {"code": "ValueError"},)
    assert db.execute('SELECT count(*) FROM extraction_runtime.snapshot').fetchone() == (0,)


def test_native_recovery_keeps_the_admitted_deployment_provider(database, admitted, monkeypatch):
    from kei_exp.kie.extract import models
    from kei_exp.workflows import durable_extract as worker

    _, pool, _, ids = admitted
    options = {"strategy": "article", "models": MODELS}
    model = models.ExtractModel("instruct", MODEL, "http://127.0.0.1:1/v1/chat/completions", "instruct", frozenset(MODELS))
    monkeypatch.setitem(models.EXTRACT_MODELS, "instruct", model)
    case = seed(database, "fixture", ids={key: str(uuid4()) for key in ids}, strategy="ARTICLE",
                method={"pi": PIN, "models": MODELS}, schema=TREE, options=options)
    with Lease(pool, case["extraction"], case["attempt"]) as lease:
        worker.effective(lease)
        saved = lease.call("resolve_selection", None)
        frozen = saved["configuration"]
        assert frozen["options"] == options
        assert frozen["protocols"] == {"calls": 1, "source": "document"}
        assert frozen["models"]["fields"] == frozen["models"]["reasoning"]
        assert frozen["models"]["fields"]["model"] == MODEL
    monkeypatch.delitem(models.EXTRACT_MODELS, "instruct")
    with Lease(pool, case["extraction"], case["attempt"]) as restarted:
        worker.effective(restarted)
        assert restarted.state["effective"] == frozen and restarted.call("resolve_selection", None) == saved
