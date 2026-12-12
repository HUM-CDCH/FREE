"""Failed Pi attempts keep saved values and resume the same input selection on Retry."""
import os
import subprocess
import sys

import psycopg
import pytest
from dbos import DBOSClient, WorkflowSerializationFormat

from tests.helpers.pi_app import app_fixture
from tests.helpers.kei_worker import WorkerProcess
from tests.test_durable_entry_reuse_postgres import seed, until, write_source
from tests.test_pi_process_recovery import MODEL, model_server

pytestmark = pytest.mark.postgres


@pytest.mark.parametrize("outcome", ["partial", "failed"])
def test_failed_attempt_keeps_snapshot_and_selection_on_app_retry(database, coordination_database, tmp_path, outcome):
    root, run_id = tmp_path / "runs", "attempt-finish"
    source = write_source(root, run_id, [["Observed field"]])
    tree = {"recordScope": "document", "recordDescription": "Trial", "schemaNodes": [
        {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
        {"id": "missing", "name": "missing", "type": "string"},
        {"id": "group", "name": "group", "type": "object", "children": [
            {"id": "child", "name": "child", "type": "string"}]},
        {"id": "label", "name": "label", "type": "string", "valueSource": "document"},
    ]}
    models = {"fields": "instruct", "reasoning": "instruct"}
    pin = {"version": 3, "sdk": "1.7.0", "contextTokens": 32768}
    fixture = app_fixture(database, "prepare", tree=tree, pin=pin, models=models,
                          preprocessId=f"kei-exp:{run_id}:{source.generation}")
    ids = seed(database, run_id, ids=fixture["ids"], schema=tree, content_digest=source.digest, strategy="ARTICLE",
               method={"pi": pin, "models": models}, options={"strategy": "article", "models": models})
    extraction = ids["extraction"]
    read = [("read", "read", {"path": "pages-001-001.txt"})]
    save_tags = [("save-tags", "save", {"items": [{"path": "tags[0]", "value": "@1|Observed"}]})]
    invalid = [("invalid", "save", {"items": [
        {"path": "missing", "value": {}},
        {"path": "group.child", "value": {}},
    ]})]
    if outcome == "partial":
        script = [read, save_tags, "error", "error", "error", []]
    else:
        repairs = [("repairs", "save", {"items": [
            {"path": "tags[0]", "value": "@1|Observed"},
            {"path": "missing", "value": "@1|Observed"},
            {"path": "group.child", "value": "@1|field"},
        ]})]
        script = [invalid, "error", "error", "error", read, repairs, []]

    with model_server(script=script) as (url, calls, wires), psycopg.connect(database, autocommit=True) as db:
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

            assert run(ids["attempt"], "FAILED") is not None
            if outcome == "partial":
                coverage, values = db.execute('SELECT coverage, "values" FROM extraction_runtime.snapshot '
                                               'WHERE "extractionId"=%s ORDER BY version DESC LIMIT 1', (extraction,)).fetchone()
                observed = {v["fieldId"]: v for v in values}
                assert observed["tags"]["modelValue"] == ["Observed"] and observed["tags"]["grounding"] == "provisional"
                assert page()["exported"]["records"][0]["tags"] == ["Observed"]
                assert not coverage.get("finalizedAttempt") and not coverage.get("completedDocumentFields")
            before = len(calls)
            app_fixture(database, "retry", extraction=extraction, owner=fixture["owner"])
            retry, selection = db.execute('SELECT "attemptId", "selectionId" FROM extraction_runtime.head WHERE id=%s',
                                          (extraction,)).fetchone()
            assert str(retry) != ids["attempt"] and str(selection) == ids["selection"]
            run(str(retry), "COMPLETED")
            assert len(calls) == len(script)
            if outcome == "partial":
                assert b"Already saved:" in wires[before]
            expected = {"tags": ["Observed"], "missing": None, "group": None} if outcome == "partial" else {
                "tags": ["Observed"], "missing": "Observed", "group": {"child": "field"}}
            assert page()["exported"]["records"] == [expected]
            if outcome == "partial":
                current_tags = next(v for v in page()["values"] if v["fieldId"] == "tags")
                assert current_tags["id"] == observed["tags"]["id"]
            journals = sorted((root / run_id / ".pi" / extraction / ids["selection"]).glob("*.jsonl"))
            assert len(journals) == 2
        finally:
            worker.shutdown()
            (tmp_path / "worker.log").write_text("".join(worker.log))
            if client:
                client.destroy()
