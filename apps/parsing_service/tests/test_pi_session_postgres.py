"""Retired pi_session SQL is gone; native Pi v2 pins, valid_disagreement, and fenced read_guidance work."""
from inspect import unwrap
from uuid import uuid4

import psycopg
import pytest

from kei_exp.workflows import coordination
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


def test_retired_pi_session_routine_is_removed_and_read_guidance_is_fenced(admitted, coordination_database):
    db, pool, lease, _ = admitted
    assert "pi_session" not in coordination.ROUTINES
    with pytest.raises(ValueError, match="unknown coordination routine"):
        pool.call("pi_session", lease.extraction, lease.attempt, lease.epoch, "proposals", {})
    assert db.execute("SELECT to_regprocedure('extraction_runtime.pi_session(uuid,uuid,integer,text,jsonb)')").fetchone()[0] is None
    with psycopg.connect(coordination_database) as worker:
        row = worker.execute("""
            SELECT pg_get_userbyid(p.proowner), p.prosecdef, p.proconfig,
                   has_function_privilege(current_user, p.oid, 'EXECUTE'),
                   EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                           WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
            FROM pg_proc p WHERE p.oid='extraction_runtime.read_guidance(uuid,uuid,integer)'::regprocedure
        """).fetchone()
        assert row == ("free_extraction_runtime", True, ["search_path=pg_catalog"], True, False)


def test_valid_disagreement_validates_indexed_list_and_object_paths_in_postgres(database, coordination_database):
    with psycopg.connect(database, autocommit=True) as db:
        ok = db.execute("""
            SELECT extraction_runtime.valid_disagreement(
              '{"type":"array","children":[{"id":"label","name":"label","type":"string"}]}',
              '[{"label":null}]',
              '[{"path":["0","label"],"alternatives":[{"value":"A","segments":["s"]},{"value":"B","segments":["t"]}]}]'
            )
        """).fetchone()[0]
        bad = db.execute("""
            SELECT extraction_runtime.valid_disagreement(
              '{"type":"array","itemType":"string"}',
              '[]',
              '[{"path":["0"],"alternatives":[{"value":"A","segments":["s"]},{"value":"B","segments":["t"]}]}]'
            )
        """).fetchone()[0]
        assert ok is True and bad is False


@pytest.mark.parametrize("admitted", [{**PIN, "version": 1}], indirect=True)
def test_retired_version_one_pin_is_refused_without_touching_snapshots(admitted, monkeypatch):
    from kei_exp.workflows import durable_extract as worker

    db, pool, lease, _ = admitted
    monkeypatch.setattr(worker, "coordinator", lambda: pool)
    outcome = unwrap(worker.run_pi_attempt)(lease.extraction, lease.attempt)
    assert outcome == {"complete": False, "failure": {"code": "ValueError"}}
    assert db.execute("SELECT count(*) FROM extraction_runtime.snapshot").fetchone() == (0,)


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
