"""Partial and failed Pi attempts keep saved values and resume the same input selection on Retry."""
import json
import os
import subprocess
import sys

import psycopg
import pytest
from dbos import DBOSClient, WorkflowSerializationFormat

from experiments.pi_article.pilot import app_fixture
from tests.helpers.kei_worker import WorkerProcess
from tests.test_durable_entry_reuse_postgres import seed, until, write_source
from tests.test_pi_process_recovery import MODEL, model_server

pytestmark = pytest.mark.postgres


@pytest.mark.parametrize("outcome", ["partial", "failed"])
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
    pin = {"version": 2, "sdk": "1.7.0", "contextTokens": 32768}
    fixture = app_fixture(database, "prepare", tree=tree, pin=pin, models=models,
                          preprocessId=f"kei-exp:{run_id}:{source.generation}")
    ids = seed(database, run_id, ids=fixture["ids"], schema=tree, content_digest=source.digest, strategy="ARTICLE",
               method={"pi": pin, "models": models}, options={"strategy": "article", "models": models})
    extraction = ids["extraction"]
    read = [("read", "read", {"segment": segment})]
    proposal = [("proposal", "propose", {"items": [{"path": ["tags", 0], "anchor": {"first": segment, "text": "Observed"}}]})]
    # Pi rejects the value type before execute(); its event still records the addressed failed places in FREE.
    invalid = [(key, "propose", {"items": [{"path": path, "value": {},
                "anchor": {"first": segment, "text": "Observed"}}]})
               for key, path in [("invalid", ["missing"]), ("invalid-child", ["group", "child"])]]
    incomplete = [("attempt-end", "finish", {"outcome": outcome})]
    if outcome == "partial":
        script = [read, proposal, incomplete,
                  [("done", "finish", {"completeLists": [["tags"]], "absentFields": [["missing"], ["group"], ["label"]]})]]
    else:
        repairs = [("repairs", "propose", {"items": [
            {"path": ["missing"], "anchor": {"first": segment, "text": "Observed"}},
            {"path": ["group", "child"], "anchor": {"first": segment, "text": "field"}},
        ]})]
        script = [invalid, incomplete, read, proposal, repairs,
                  [("done", "finish", {"completeLists": [["tags"]], "absentFields": [["label"]]})]]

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

            assert run(ids["attempt"], "FAILED") == {"code": "incomplete_processing"}
            coverage, values = db.execute('SELECT coverage, "values" FROM extraction_runtime.snapshot '
                                           'WHERE "extractionId"=%s ORDER BY version DESC LIMIT 1', (extraction,)).fetchone()
            observed = {v["fieldId"]: v for v in values}
            if outcome == "partial":
                assert observed["tags"]["modelValue"] == ["Observed"] and observed["tags"]["grounding"] == "provisional"
                assert page()["exported"]["records"][0]["tags"] == ["Observed"]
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
            # Session history belongs to Pi; application values and progress belong to PostgreSQL.
            journal, = root.rglob(ids["selection"] + ".jsonl")
            entries = [json.loads(line) for line in journal.read_text().split("\n") if line]
            end = next(e["message"] for e in reversed(entries) if e.get("message", {}).get("toolCallId") == "attempt-end")
            assert end["role"] == "toolResult" and end["details"]["finished"]
            before = len(calls)
            app_fixture(database, "retry", extraction=extraction, owner=fixture["owner"])
            retry, selection = db.execute('SELECT "attemptId", "selectionId" FROM extraction_runtime.head WHERE id=%s',
                                          (extraction,)).fetchone()
            assert str(retry) != ids["attempt"] and str(selection) == ids["selection"]
            run(str(retry), "COMPLETED")
            assert "attempt-end" in calls[before] and len(calls) == len(script)
            resumed = json.loads(wires[before])["messages"]
            cue = next(m for m in resumed if m.get("tool_call_id") == "attempt-end")
            assert json.loads(cue["content"]) == {"attemptOutcome": outcome,
                "onRetry": "Resume extraction. Use status to find unread source and unresolved fields."}
            expected = {"tags": ["Observed"], "missing": None, "group": None} if outcome == "partial" else {
                "tags": ["Observed"], "missing": "Observed", "group": {"child": "field"}}
            assert page()["exported"]["records"] == [expected]
            if outcome == "partial":
                current_tags = next(v for v in page()["values"] if v["fieldId"] == "tags")
                assert current_tags["id"] == observed["tags"]["id"]
        finally:
            worker.shutdown()
            (tmp_path / "worker.log").write_text("".join(worker.log))
            if client:
                client.destroy()
