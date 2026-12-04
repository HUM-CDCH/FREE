"""A failed Pi Attempt keeps its saved readings, its exact SDK boundary and its budget on App Retry."""
import json
import os
import subprocess
import sys

import psycopg
import pytest
from dbos import DBOSClient, WorkflowSerializationFormat

from experiments.pi_article.pilot import app_fixture
from kei_exp.kie.extract.pi_capture import POLICY
from kei_exp.kie.extract.pi_resources import local_resources
from tests.helpers.kei_worker import WorkerProcess
from tests.test_durable_entry_reuse_postgres import seed, until, write_source
from tests.test_pi_process_recovery import MODEL, model_server

pytestmark = pytest.mark.postgres


@pytest.mark.parametrize("outcome", ["budget", "partial", "failed"])
def test_failed_attempt_keeps_snapshot_and_selection_on_app_retry(database, coordination_database, tmp_path, outcome):
    root, run_id = tmp_path / "runs", "attempt-finish"
    source = write_source(root, run_id, [["Observed field"]])
    segment = source.passages[0].id
    tree = {"recordScope": "document", "recordDescription": "Trial", "schemaNodes": [
        {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
        {"id": "missing", "name": "missing", "type": "string"},
        {"id": "group", "name": "group", "type": "object", "children": [
            {"id": "child", "name": "child", "type": "string"}]},
        {"id": "label", "name": "label", "type": "string", "valueSource": "document"},
    ]}
    models = {"fields": "instruct", "reasoning": "instruct"}
    pin = {"version": 1, "sdk": "1.7.0", "tokenizer": POLICY, "contextTokens": 32768,
           "maxAttempts": 2 if outcome == "budget" else 6, "maxTokens": 196608,
           "resources": {**local_resources(), "modelDigest": "a" * 64, "serverVersion": "0.12.0"}}
    fixture = app_fixture(database, "prepare", tree=tree, pin=pin, models=models,
                          preprocessId=f"kei-exp:{run_id}:{source.generation}")
    ids = seed(database, run_id, ids=fixture["ids"], schema=tree, content_digest=source.digest, strategy="ARTICLE",
               method={"pi": pin, "models": models}, options={"strategy": "article", "models": models})
    extraction = ids["extraction"]
    read = [("read", "read", {"segment": segment})]
    proposal = [("proposal", "propose", {"field": "tags", "occurrence": "first", "segment": segment, "value": "Observed"})]
    invalid = [("invalid", "propose", {"field": "missing", "anchor": "unknown"}),
               ("invalid-child", "propose", {"field": "child", "anchor": "unknown"})]
    incomplete = [("attempt-end", "finish", {"outcome": outcome})]
    complete = [("done", "finish", {"completeLists": [["tags"]], "absentFields": ["missing", "group", "label"]})]
    script = [read, proposal]
    if outcome == "partial":
        script += [incomplete, complete]
    elif outcome == "failed":
        script = [invalid, incomplete, read, proposal, complete]

    with model_server(segment, segment, script=script) as (url, calls, wires), psycopg.connect(database, autocommit=True) as db:
        env = {**os.environ, "KEI_SYSTEM_DATABASE_URL": coordination_database, "KEI_RUNS": str(root),
               "KEI_EXTRACT_PROVIDER": "vllm", "KEI_EXTRACT_URL": url, "KEI_EXTRACT_MODEL": MODEL, "PYTHONUNBUFFERED": "1"}
        proc = subprocess.Popen([sys.executable, "-m", "kei_exp.workflows.cli", "worker", "--slot", "pi-attempt-test"],
                                env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        worker = WorkerProcess(proc)
        client = None
        try:
            worker.wait_serving()
            client = DBOSClient(system_database_url=coordination_database, dbos_system_schema="kei_dbos", application_name="kei")

            def run(attempt, expected):
                handle = client.enqueue({"workflow_name": "extractDurableV1", "workflow_id": "kei-extract:" + attempt,
                                         "queue_name": "kei-extract", "application_name": "kei",
                                         "serialization_type": WorkflowSerializationFormat.PORTABLE},
                                        {"protocol": 1, "extraction_id": extraction, "attempt_id": attempt})
                until(lambda: handle.get_status().status in ("SUCCESS", "ERROR"), timeout=90)
                assert handle.get_status().status == "SUCCESS" and handle.get_result() == {"status": expected}
                return db.execute("SELECT failure FROM extraction_runtime.attempt WHERE id=%s", (attempt,)).fetchone()[0]

            def page():
                return app_fixture(database, "page", extraction=extraction, owner=fixture["owner"])

            reason = "pi_budget_exhausted" if outcome == "budget" else "incomplete_processing"
            assert run(ids["attempt"], "FAILED") == {"code": reason}
            coverage, values = db.execute('SELECT coverage, "values" FROM extraction_runtime.snapshot '
                                           'WHERE "extractionId"=%s ORDER BY version DESC LIMIT 1', (extraction,)).fetchone()
            observed = {v["fieldId"]: v for v in values}
            if outcome != "failed":
                assert observed["tags"]["modelValue"] == ["Observed"] and observed["tags"]["grounding"] == "provisional"
                assert page()["exported"]["records"][0]["tags"] == ["Observed"]
            if outcome != "budget":
                assert observed["missing"]["processing"] == ("failed" if outcome == "failed" else "unprocessed")
                assert observed["group"]["processing"] == observed["missing"]["processing"]
                assert observed["label"]["processing"] == "unprocessed"
                assert not coverage["finalizedAttempt"]["complete"] and not coverage.get("completedDocumentFields")
                diagnostic = coverage["diagnostics"]["completeness"]
                assert diagnostic["outcome"] == outcome and not diagnostic["processing"]
                if outcome == "failed":
                    assert diagnostic["nextUnread"]["segment"] == segment
                    for key in ("failedProposals", "failedPlaces"):
                        assert {tuple(path) for path in diagnostic[key]} == {("missing",), ("group", "child")}
                    assert observed["tags"]["processing"] == "unprocessed"
                chunks = db.execute("""SELECT manifest->>'entriesJson' FROM extraction_runtime.plan
                    WHERE "extractionId"=%s AND starts_with(stage,'pi-session:turn:')
                    ORDER BY (manifest->>'turn')::integer""", (extraction,)).fetchall()
                entries = [e for chunk, in chunks for e in json.loads(chunk)]
                leaf = entries[-1]["message"]
                assert leaf["role"] == "toolResult" and leaf["toolCallId"] == "attempt-end"
                assert leaf["details"] == {"finished": False, "attemptId": ids["attempt"]}
            before = len(calls)
            app_fixture(database, "retry", extraction=extraction, owner=fixture["owner"])
            retry, selection = db.execute('SELECT "attemptId", "selectionId" FROM extraction_runtime.head WHERE id=%s',
                                          (extraction,)).fetchone()
            assert str(retry) != ids["attempt"] and str(selection) == ids["selection"]
            if outcome == "budget":
                assert run(str(retry), "FAILED") == {"code": reason}
                assert len(calls) == before == 2 and page()["exported"]["records"][0]["tags"] == ["Observed"]
            else:
                run(str(retry), "COMPLETED")
                assert "attempt-end" in calls[before] and len(calls) == len(script)
                resumed = json.loads(wires[before])["messages"]
                cue = next(m for m in resumed if m.get("tool_call_id") == "attempt-end")
                assert json.loads(cue["content"]) == {"attemptOutcome": outcome,
                    "onRetry": "Resume extraction. Use status to find unread source and unresolved fields."}
                assert page()["exported"]["records"] == [{"tags": ["Observed"], "missing": None, "group": None}]
            assert db.execute("""SELECT count(*) FROM extraction_runtime.plan WHERE "extractionId"=%s
                                 AND starts_with(stage,'pi-admission:')""", (extraction,)).fetchone() == (len(calls),)
        finally:
            worker.shutdown()
            if client:
                client.destroy()
