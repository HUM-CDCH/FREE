"""Recover native Pi/DBOS after publishing one proposal, keeping researcher edits and evidence."""
import json
import os
import signal
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import psycopg
import pytest
from dbos import DBOSClient, WorkflowSerializationFormat

from experiments.pi_article.pilot import app_fixture
from tests.helpers.kei_worker import WorkerProcess
from tests.test_durable_entry_reuse_postgres import seed, write_source
from tests.test_durable_workflow_recovery import until

pytestmark = [pytest.mark.postgres, pytest.mark.slow]
MODEL = "qwen2.5:fixture"


def fault_worker():
    from kei_exp.workflows import cli
    from kei_exp.workflows.coordination import CoordinationPool

    publish = CoordinationPool.call
    marker = Path(os.environ["PI_PAUSE_AFTER_PUBLICATION"])

    def pause_after_publication(pool, routine, *args):
        result = publish(pool, routine, *args)
        if routine == "publish_snapshot" and args[-1].get("primaryScope") == "document" and not marker.exists():
            marker.touch()
            # The parent edits the saved value, requests Pause and kills this process.
            # Pi has not received its first propose result or executed the rest of the batch.
            time.sleep(120)
        return result

    CoordinationPool.call = pause_after_publication
    cli.main(["worker", "--slot", "pi-process-test"])


@contextmanager
def model_server(segment, other_segment, *, script=None):
    """Script the native OpenAI-compatible SSE endpoint, without a FREE inference adapter."""
    requests, wires = [], []

    def tool(key, name, args):
        return {"id": key, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            wires.append(self.rfile.read(int(self.headers["Content-Length"])))
            body = json.loads(wires[-1])
            results = {}
            for message in body["messages"]:
                if message["role"] == "tool":
                    try:
                        results[message["tool_call_id"]] = json.loads(message["content"])
                    except ValueError:
                        results[message["tool_call_id"]] = message["content"]
            requests.append(list(results))
            if script is not None:
                calls = [tool(*step) for step in script[len(requests) - 1]]
            elif "read-first" not in results:
                calls = [tool("read-first", "read", {"segment": segment})]
            elif "read-second" not in results:
                calls = [tool("read-second", "read", {"segment": other_segment})]
            elif not any(isinstance(results.get(key), dict) and results[key].get("saved")
                         for key in ("first-proposal", "resumed-first-proposal")):
                prefix = "resumed-" if "first-proposal" in results else ""
                calls = [
                    tool(prefix + key, "propose", {"items": [{"path": [field],
                         "anchor": {"first": source, "text": text}}]})
                    for key, field, source, text in [
                        ("first-proposal", "title", segment, "Étoile"),
                        ("second-proposal", "year", segment, "1872"),
                        ("place-one", "place", segment, "North"),
                        ("place-two", "place", other_segment, "South"),
                    ]
                ]
            else:
                calls = [tool("finish", "finish", {})]
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for index, call in enumerate(calls):
                call["index"] = index
            chunks = [
                {"choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": calls}, "finish_reason": None}]},
                {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
                {"choices": [], "usage": {"prompt_tokens": 25, "completion_tokens": 8, "total_tokens": 33}},
            ]
            for chunk in chunks:
                self.wfile.write(("data: " + json.dumps({"id": "reply", "model": MODEL, "created": 123, **chunk}) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1/chat/completions", requests, wires
        finally:
            server.shutdown()
            thread.join(10)


def test_kill_after_first_proposal_then_pause_and_resume(database, coordination_database, tmp_path):
    root, run_id = tmp_path / "runs", "pi-process-recovery"
    source = write_source(root, run_id, [["🏺 Étoile 1872 North"], ["South"]])
    fields = [{"id": "title", "name": "title", "type": "string"}, {"id": "year", "name": "year", "type": "integer"},
              {"id": "place", "name": "place", "type": "string"}]
    tree = {"recordScope": "document", "recordDescription": "Museum entry 🏺 e\u0301", "schemaNodes": fields}
    models = {"fields": "instruct", "reasoning": "instruct"}
    pin = {"version": 2, "sdk": "1.7.0", "contextTokens": 32768}
    owner = None

    def app(action, **args):
        return app_fixture(database, action, owner=owner, **args)

    fixture = app("prepare", tree=tree, pin=pin, models=models, preprocessId=f"kei-exp:{run_id}:{source.generation}")
    owner = fixture["owner"]
    ids = seed(database, run_id, ids=fixture["ids"], schema=tree, content_digest=source.digest, strategy="ARTICLE",
               method={"models": models, "pi": pin}, options={"strategy": "article", "models": models})
    extraction = ids["extraction"]
    marker = tmp_path / "published"
    workers = []

    def start(url):
        env = {**os.environ, "KEI_SYSTEM_DATABASE_URL": coordination_database, "KEI_RUNS": str(root),
               "KEI_EXTRACT_PROVIDER": "vllm", "KEI_EXTRACT_URL": url, "KEI_EXTRACT_MODEL": MODEL,
               "PI_PAUSE_AFTER_PUBLICATION": str(marker), "PYTHONUNBUFFERED": "1"}
        proc = subprocess.Popen([sys.executable, "-m", "tests.test_pi_process_recovery"], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        workers.append(WorkerProcess(proc))
        workers[-1].wait_serving()
        return proc

    def enqueue(attempt, workflow):
        client.enqueue({"workflow_name": "extractDurableV1", "queue_name": "kei-extract",
                        "workflow_id": workflow, "application_name": "kei",
                        "serialization_type": WorkflowSerializationFormat.PORTABLE},
                       {"protocol": 1, "extraction_id": extraction, "attempt_id": attempt})

    with model_server(*(p.id for p in source.passages)) as (url, requests, wires), psycopg.connect(database, autocommit=True) as db:
        client = None

        def head():
            return db.execute('SELECT acknowledgement FROM extraction_runtime.head WHERE id=%s', (extraction,)).fetchone()[0]

        def snapshot():
            return db.execute('SELECT version,"values" FROM extraction_runtime.snapshot WHERE "extractionId"=%s ORDER BY version DESC LIMIT 1',
                              (extraction,)).fetchone()

        def reached(predicate):
            if predicate():
                return True
            status = head()
            if status in ("FAILED", "STOPPED"):
                failure = db.execute('SELECT failure FROM extraction_runtime.attempt WHERE "extractionId"=%s AND outcome=%s',
                                     (extraction, status)).fetchone()
                pytest.fail(f"unexpected worker state {status}, failure={failure}")
            return False

        try:
            first = start(url)
            client = DBOSClient(system_database_url=coordination_database, dbos_system_schema="kei_dbos", application_name="kei")
            enqueue(ids["attempt"], "kei-extract:" + ids["attempt"])
            until(lambda: reached(marker.is_file), timeout=80)
            saved, values = snapshot()
            value, = values
            assert value["fieldId"] == "title" and value["modelValue"] == "Étoile"
            decision = {"action": "EDITED", "value": "Researcher's title", "snapshotVersion": saved,
                        "expectedRevision": 0, "evidence": []}
            edit = app("edit", extraction=extraction, valueId=value["id"], decision=decision)
            assert edit["revision"] == 1 and edit["included"] is True
            app("pause", extraction=extraction)
            os.kill(first.pid, signal.SIGKILL)
            assert first.wait(timeout=10) == -signal.SIGKILL
            before_resume = len(requests)
            start(url)
            until(lambda: reached(lambda: head() == "PAUSED"), timeout=80)
            assert snapshot()[1] == values
            assert len(requests) == before_resume  # No inference during recovery into Pause.
            resumed = app("resume", extraction=extraction)["attempt"]
            assert resumed["id"] != ids["attempt"]
            enqueue(resumed["id"], resumed["workflowId"])
            until(lambda: reached(lambda: head() == "COMPLETED"), timeout=80)
            _, values = snapshot()
            assert len(values) == 3
            by_field = {v["fieldId"]: v for v in values}
            assert {key: v["modelValue"] for key, v in by_field.items()} == {"title": "Étoile", "year": 1872, "place": None}
            assert by_field["title"]["id"] == value["id"]
            assert by_field["title"]["evidence"][0]["producer"]["location"]["spans"][0]["start"] == 2  # non-BMP character
            page = app("page", extraction=extraction)
            assert page["settings"] == {"pi": pin} and page["models"] == models
            selection_method, = page["selections"]
            assert selection_method["pi"] == pin and selection_method["models"] == models
            assert page["exported"]["records"] == [{"title": decision["value"], "year": 1872, "place": None}]
            disputed, = [v for v in page["values"] if v["fieldId"] == "place"]
            assert disputed["disagreement"] == [{"path": [], "alternatives": [
                {"value": "North", "segments": [source.passages[0].id]},
                {"value": "South", "segments": [source.passages[1].id]}]}]
            assert [(e["producer"]["location"]["raw"], e["producer"]["location"]["spans"][0]["segment"])
                    for e in disputed["evidence"]] == [("North", source.passages[0].id), ("South", source.passages[1].id)]
            disagreement, = page["exported"]["disagreements"]
            assert disagreement["field"] == "place"
            alternatives = disagreement["alternatives"]
            assert [(alt["value"], alt["readIn"]) for alt in alternatives] == [("North", "p. 1"), ("South", "p. 2")]
            for alt, passage in zip(alternatives, source.passages, strict=True):
                citation, = alt["evidence"]
                at = passage.text.index(alt["value"])
                assert citation["kind"] == "location" and citation["raw"] == alt["value"]
                assert citation["spans"] == [{"segment": passage.id, "start": at, "end": at + len(alt["value"])}]
            reviewed, = [v for v in page["values"] if v["id"] == value["id"]]
            assert reviewed["correction"]["decision"]["value"] == decision["value"]
            assert reviewed["correction"]["revision"] == edit["revision"] and page["feedbackVersion"] == edit["feedbackVersion"]
            assert reviewed["correction"]["decision"]["included"] is True
            # A new inference can repeat the first proposal with a new tool ID. Its saved value is not duplicated.
            assert len(requests) == before_resume + 2
            resume_messages = json.loads(wires[before_resume])["messages"]
            assert any(m.get("tool_call_id") == "first-proposal" for m in resume_messages)
            journal, = root.rglob(ids["selection"] + ".jsonl")
            entries = [json.loads(line) for line in journal.read_text().split("\n") if line]
            interrupted = [entry["message"] for entry in entries
                           if entry.get("message", {}).get("toolCallId") == "first-proposal"]
            # Host death can leave a missing result or a native error, never a successful acknowledgement.
            assert all(message["isError"] for message in interrupted)
            assert decision["value"] in json.dumps(resume_messages)
            assert all(decision["value"].encode() not in wire for wire in wires[:before_resume])
            progress = db.execute('SELECT coverage FROM extraction_runtime.snapshot WHERE "extractionId"=%s ORDER BY version DESC LIMIT 1',
                                  (extraction,)).fetchone()[0]["diagnostics"]["piProgress"]
            assert len(progress["state"]["candidates"]) == 4
        finally:
            for index, worker in enumerate(workers):
                worker.shutdown()
                (tmp_path / f"worker-{index}.log").write_text("".join(worker.log))
            if client:
                client.destroy()


if __name__ == "__main__":
    fault_worker()
