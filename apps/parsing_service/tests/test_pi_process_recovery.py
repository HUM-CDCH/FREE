"""Recover a real Pi/DBOS worker after publishing just the first proposal of a multi-tool turn."""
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

from kei_exp.kie.extract.pi_capture import POLICY
from kei_exp.kie.extract.pi_resources import local_resources
from experiments.pi_article.pilot import app_fixture, grounded_values, read_wire, review_export_counts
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
            # The parent saves the researcher's edit, requests Pause and kills this process.
            # Pi has not received the result of its first propose and cannot execute the second.
            time.sleep(120)
        return result

    CoordinationPool.call = pause_after_publication
    cli.main(["worker", "--slot", "pi-process-test"])


@contextmanager
def model_server(segment, other_segment, *, script=None):
    requests, wires = [], []

    def tool(key, name, args):
        return {"id": key, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def write_json(self, reply):
            payload = json.dumps(reply).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            if self.path == "/api/version":
                self.write_json({"version": "0.12.0"})
            elif self.path in ("/api/tags", "/api/ps"):
                self.write_json({"models": [{"name": MODEL, "model": MODEL, "digest": "a" * 64, "context_length": 32768}]})
            else:
                self.send_error(404)

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            wires.append(self.rfile.read(int(self.headers["Content-Length"])))
            body = json.loads(wires[-1])
            results = {m["tool_call_id"]: json.loads(m["content"]) for m in body["messages"] if m["role"] == "tool"}
            requests.append(list(results))
            if script is not None:
                calls = [tool(*step) for step in script[len(requests) - 1]]
            elif "read" not in results:
                calls = [tool("read", "read", {"segment": segment})]
            elif "first-anchor" not in results:
                calls = [tool(key, "select_span", {"first": segment, "text": text})
                         for key, text in [("first-anchor", "Étoile"), ("second-anchor", "1872")]]
            elif "first-proposal" not in results:
                calls = [tool("first-proposal", "propose", {"field": "title", "value": "Étoile",
                                                           "anchor": results["first-anchor"]["anchor"]}),
                         tool("second-proposal", "propose", {"field": "year", "value": 1872,
                                                            "anchor": results["second-anchor"]["anchor"]}),
                         tool("place-one", "propose", {"field": "place", "value": "North", "segment": segment}),
                         tool("place-two", "propose", {"field": "place", "value": "South", "segment": other_segment})]
            else:
                calls = [tool("finish", "finish", {})]
            reply = {"model": MODEL, "created": 123, "choices": [{"finish_reason": "tool_calls",
                     "message": {"role": "assistant", "content": "", "tool_calls": calls}}],
                     "usage": {"prompt_tokens": 25, "completion_tokens": 8, "total_tokens": 33}}
            self.write_json(reply)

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
    resources = {**local_resources(), "modelDigest": "a"*64, "serverVersion": "0.12.0"}
    pin = {"resources": resources, "version": 1, "sdk": "1.7.0", "tokenizer": POLICY, "contextTokens": 32768,
           "maxAttempts": 4, "maxTokens": 131072}
    owner = None

    def app(action, **args):
        return app_fixture(database, action, owner=owner, **args)

    fixture = app("prepare", tree=tree, pin=pin, models=models, preprocessId=f"kei-exp:{run_id}:{source.generation}")
    owner = fixture["owner"]
    ids = seed(database, run_id, ids=fixture["ids"], schema=tree, content_digest=source.digest, strategy="ARTICLE", method={"models": models, "pi": pin},
               options={"strategy": "article", "models": models})
    extraction, selection = ids["extraction"], ids["selection"]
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
        def receipts():
            return db.execute("""SELECT manifest->'receipt' FROM extraction_runtime.plan
                WHERE "extractionId"=%s AND stage LIKE 'pi-session:tool:%%' ORDER BY (manifest->>'seq')::integer""",
                              (extraction,)).fetchall()
        def reached(predicate):
            if predicate():
                return True
            status = head()
            if status in ("FAILED", "STOPPED"):
                failure = db.execute('SELECT failure FROM extraction_runtime.attempt WHERE "extractionId"=%s AND outcome=%s',
                                     (extraction, status)).fetchone()
                same_runtime = local_resources() == {k: resources[k] for k in ("runnerDigest", "nodeVersion")}
                pytest.fail(f"unexpected worker state {status}, failure={failure}, same_runtime={same_runtime}")
            return False
        try:
            first = start(url)
            client = DBOSClient(system_database_url=coordination_database, dbos_system_schema="kei_dbos", application_name="kei")
            enqueue(ids["attempt"], "kei-extract:" + ids["attempt"])
            until(lambda: reached(marker.is_file), timeout=80)
            saved, values = snapshot()
            value, = values
            assert value["fieldId"] == "title" and value["modelValue"] == "Étoile"
            assert [r["callId"] for (r,) in receipts()] == ["read", "first-anchor", "second-anchor", "first-proposal"]
            decision = {"action": "EDITED", "value": "Researcher's title", "snapshotVersion": saved,
                        "expectedRevision": 0, "evidence": []}
            edit = app("edit", extraction=extraction, valueId=value["id"], decision=decision)
            assert edit["revision"] == 1 and edit["included"] is True
            app("pause", extraction=extraction)
            os.kill(first.pid, signal.SIGKILL)
            assert first.wait(timeout=10) == -signal.SIGKILL
            start(url)
            until(lambda: reached(lambda: head() == "PAUSED"), timeout=80)
            assert snapshot() == (saved, values)
            assert len(requests) == 3 and len(receipts()) == 4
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
            end = [r for (r,) in receipts()]
            assert [r["callId"] for r in end] == ["read", "first-anchor", "second-anchor", "first-proposal", "second-proposal", "place-one", "place-two", "finish"]
            candidates = [r["result"]["value"]["candidate"] for r in end if r["name"] == "propose"]
            assert len({c["id"] for c in candidates}) == 4 and len({c["producingCapture"] for c in candidates}) == 1
            wire_rows = read_wire(db, extraction)
            grounded = grounded_values(db, extraction, source, [r for r in wire_rows if r[2] and r[2]['calls'][0]['ok']])
            assert review_export_counts(database, {**ids, 'account': owner}, grounded, pin, '1872', 'year') == {
                'appReviewExpectedGroundedValues': 1, 'appExportExpectedGroundedValues': 1}
            assert reviewed["correction"]["decision"]["included"] is True
            captured = db.execute("""SELECT i.request->>'wire', i.request->'examples' FROM extraction_runtime.input i
                JOIN extraction_runtime.capture c USING (id) WHERE c."extractionId"=%s
                ORDER BY (c.descriptor->>'ordinal')::integer""", (extraction,)).fetchall()
            assert [wire.encode() for wire, _ in captured] == wires
            assert all(examples == [] for _, examples in captured[:-1])
            guidance, = captured[-1][1]
            assert (guidance["id"], guidance["fieldId"], guidance["value"]) == (edit["id"], "title", decision["value"])
            assert decision["value"] in json.loads(wires[-1])["messages"][0]["content"]
            assert all(decision["value"].encode() not in wire for wire in wires[:-1])
            assert "🏺 e\u0301".encode() in wires[-1]
            assert requests == [[], ["read"], ["read", "first-anchor", "second-anchor"],
                                ["read", "first-anchor", "second-anchor", "first-proposal", "second-proposal", "place-one", "place-two"]]
        finally:
            for index, worker in enumerate(workers):
                worker.shutdown()
                (tmp_path / f"worker-{index}.log").write_text("".join(worker.log))
            if client:
                client.destroy()


if __name__ == "__main__":
    fault_worker()
