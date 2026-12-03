"""Entry reuse against the real coordination routines and real DBOS 3.1.0 processes.

A unified Catalog attempt is seeded straight into `extraction_runtime` and read from a stub OpenAI server
(scripted replies, `/tokenize` with token ids, so counts are kept and reuse is active). In process, the undecorated
worker steps drive it with and without reuse: the database ends the same, only repeated lookups and publications go.
Worker processes recover after a SIGKILL during entry reuse or publication, including after the final snapshot
commits. An attempt begun by the unmodified worker (BASELINE_SRC) is finished by this one.
"""
import base64
import inspect
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from collections import Counter
from contextlib import closing, contextmanager
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from random import Random

import psycopg
import pytest
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from kei_exp.kie.extract import tokens
from kei_exp.kie.extract.retained import publish_final, publish_values
from kei_exp.kie.passages import load
from kei_exp.workflows.coordination import CoordinationPool, Lease
from tests.helpers import catalogue
from tests.helpers import postgres as postgres_helper
from tests.test_unified_catalog import Model, SCHEMA

pytestmark = pytest.mark.postgres
SRC = Path(__file__).resolve().parents[1] / "src"
BASELINE_SRC = os.environ.get("BASELINE_SRC")  # an earlier worker's `src`, e.g. a checkout of the release before reuse
IDS = {name: f"00000000-0000-4000-8000-{n:012d}" for n, name in enumerate(
    ("extraction", "project", "selection", "attempt", "revision", "source"), 1)}
OPTIONS = {"strategy": "catalog", "unified": {"defaults": 12}}


def texts(pages, per_page):
    return [[f"{n}. Site{n}. Material: m{n}. Find: f{n} ({n % 9 + 1})."
             for n in range(page * per_page + 1, (page + 1) * per_page + 1)] for page in range(pages)]


def write_source(runs, run_id, pages):
    catalogue.write({"transcriber": "native", "pages": [{"page": n, "units": [{"index": 0, "segments": segments}]}
                                                        for n, segments in enumerate(pages, 1)]},
                    runs / run_id, generation=catalogue.GENERATION)
    (runs / run_id / "params.json").write_text("{}")
    return load(runs / run_id)


def seed(owner, run_id, ids=IDS, case="", *, schema=SCHEMA, strategy="CATALOG", method=None, options=OPTIONS, content_digest=None):
    """One admitted attempt, as Studio's admission leaves it (durable-repository.ts initializeDurableExtraction)."""
    ids = {name: value[:-len(case)] + case if case else value for name, value in ids.items()}
    pin = {"runId": run_id, "generation": catalogue.GENERATION, "sourceRevisionId": ids["source"]}
    if content_digest is not None:
        pin["contentDigest"] = content_digest
    with psycopg.connect(owner, autocommit=True) as connection:
        connection.execute('''INSERT INTO extraction_runtime.head
          (id,"projectId","sourceRevisionId","sourcePin",strategy,"selectionId",intent,"attemptId",fence,
           acknowledgement,"controlVersion","pendingResume","leaseEpoch",generation,"snapshotVersion",deleted)
          VALUES (%s,%s,%s,%s,%s,%s,'RUN',%s,1,'QUEUED',0,false,0,1,0,false)''',
                           (ids["extraction"], ids["project"], ids["source"], Jsonb(pin), strategy, ids["selection"],
                            ids["attempt"]))
        connection.execute('''INSERT INTO extraction_runtime.selection
          (id,"extractionId",ordinal,"schemaRevisionId","schemaHash","schemaTree",method,resolved,digest)
          VALUES (%s,%s,1,%s,%s,%s,%s,%s,%s)''', (ids["selection"], ids["extraction"], ids["revision"], "a" * 64,
                                                    Jsonb(schema), Jsonb(method or {}), Jsonb({"options": options}), "a" * 64))
        connection.execute('''INSERT INTO extraction_runtime.attempt (id,"extractionId","selectionId",fence,"workflowId")
          VALUES (%s,%s,%s,1,%s)''', (ids["attempt"], ids["extraction"], ids["selection"], "kei-extract:" + ids["attempt"]))
        connection.execute('INSERT INTO extraction_runtime."feedbackHead" (id,version) VALUES (%s,0) ON CONFLICT DO NOTHING',
                           (ids["project"],))
        manifest = {"plannerVersion": 1, "selectionId": ids["selection"], "sourceGeneration": catalogue.GENERATION,
                    "units": [], "coverage": {"snapshotId": None, "reprocessValueIds": []}}
        connection.execute('''INSERT INTO extraction_runtime.plan (id,"extractionId",generation,stage,digest,manifest)
          VALUES (gen_random_uuid(),%s,1,'historical-coverage',extraction_runtime.content_hash(%s),%s)''',
                           (ids["extraction"], Jsonb(manifest), Jsonb(manifest)))
    return ids


@contextmanager
def stub(evidence):
    """The scripted model behind an OpenAI chat endpoint, with a /tokenize that counts words and returns token ids."""
    requests, script = [], Model(evidence)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            counted = sum(len(message["content"].split()) for message in body["messages"]) + 5
            if self.path == "/tokenize":
                output = {"count": counted, "max_model_len": 32768, "tokens": list(range(counted))}
            else:
                requests.append(body)
                schema = body["response_format"]["json_schema"]["schema"]
                parsed = script(body["messages"][0]["content"], body["messages"][-1]["content"], schema)
                output = {"choices": [{"message": {"content": json.dumps(parsed)}, "finish_reason": "stop"}],
                          "usage": {"prompt_tokens": counted, "completion_tokens": 10}}
            raw = json.dumps(output).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1/chat/completions", requests
    finally:
        server.shutdown()
        server.server_close()


@contextmanager
def migrated(postgres):
    """A fresh guarded database migrated with the worker's restricted role: (owner conninfo, worker URL)."""
    fresh = postgres_helper.fresh(postgres)
    owner = next(fresh)
    coordinated = postgres_helper.coordinated(owner)
    try:
        yield owner, next(coordinated)
    finally:
        for each in (coordinated, fresh):
            next(each, None)


def state(owner, extraction=IDS["extraction"]):
    """Compare the stored results across independent runs, including diagnostics apart from the run clock."""
    def comparable_snapshot(version, identity, values, coverage):
        if "diagnostics" in coverage:
            # The final identity and SQL digest both include the run clock.
            coverage["diagnostics"] = {k: v for k, v in coverage["diagnostics"].items() if k not in ("seconds", "started")}
            del coverage["publicationDigest"]
            identity = None
        return version, identity, values, coverage

    with psycopg.connect(owner, autocommit=True) as connection:
        plans = connection.execute('SELECT stage,digest FROM extraction_runtime.plan WHERE "extractionId"=%s ORDER BY stage',
                                   (extraction,)).fetchall()
        captures = connection.execute('''SELECT c."unitKey",c.descriptor,c.candidates,c."feedbackVersion",
              c."reservationAttemptId",c."reservationEpoch",c."inFlight",c.invoked,i.digest,o.output
            FROM extraction_runtime.capture c LEFT JOIN extraction_runtime.input i ON i.id=c.id
            LEFT JOIN extraction_runtime.checkpoint o ON o.id=c.id WHERE c."extractionId"=%s ORDER BY c."unitKey"''',
                                      (extraction,)).fetchall()
        snapshots = connection.execute('''SELECT version,id::text,values,coverage FROM extraction_runtime.snapshot
            WHERE "extractionId"=%s ORDER BY version''', (extraction,)).fetchall()
        head = connection.execute('SELECT acknowledgement,"snapshotVersion" FROM extraction_runtime.head WHERE id=%s',
                                  (extraction,)).fetchone()
    return {"plans": plans, "head": head, "captures": captures,
            "snapshots": [comparable_snapshot(*row) for row in snapshots]}


def records(owner, extraction=IDS["extraction"]):
    """The latest snapshot's saved values: (record, field, value)."""
    with psycopg.connect(owner, autocommit=True) as connection:
        values = connection.execute('''SELECT s.values FROM extraction_runtime.snapshot s JOIN extraction_runtime.head h
            ON h.id=s."extractionId" AND h."snapshotVersion"=s.version WHERE h.id=%s''', (extraction,)).fetchone()[0]
    return sorted((value["path"][1], value["path"][2], json.dumps(value["modelValue"], sort_keys=True))
                  for value in values if value["processing"] == "saved")


def expected_materials(pages):
    return [f"m{n}" for n in range(1, sum(len(page) for page in pages) + 1)]


def materials(owner, extraction=IDS["extraction"]):
    return [json.loads(value) for _, field, value in records(owner, extraction) if field == "material"]


def drive(monkeypatch, worker_url, url, runs, *, reuse, expire=None):
    """The worker loop (`extract_workflow`) in process, without DBOS: the undecorated steps, two calls per role at once,
    the earliest started answered first through the real begin_call/commit_output."""
    from kei_exp.kie.extract.models import DEFAULTS, EXTRACT_MODELS
    from kei_exp.workflows import config, durable_extract as worker
    from kei_exp import runs as run_store
    key = next(key for key, model in EXTRACT_MODELS.items() if model.adapter == "instruct")
    monkeypatch.setitem(EXTRACT_MODELS, key, replace(EXTRACT_MODELS[key], url=url))
    monkeypatch.setitem(DEFAULTS, "fields", key)
    monkeypatch.setitem(DEFAULTS, "reasoning", key)
    monkeypatch.setattr(run_store, "RUNS", runs)
    monkeypatch.setattr(config, "CATALOG_CHUNKS", 2)
    routines, hits = Counter(), Counter()
    original = worker.CoordinationPool.call
    monkeypatch.setattr(worker.CoordinationPool, "call",
                        lambda pool, routine, *args: routines.update([routine]) or original(pool, routine, *args))
    compiled = tokens.compiled if reuse else (lambda *_: (None, None))
    monkeypatch.setattr(tokens, "compiled", lambda *args: (lambda kept: hits.update(
        ["hit" if kept[1] is not None else "miss"]) or kept)(compiled(*args)))
    plan, invoke, publish, acknowledge = (inspect.unwrap(step) for step in (
        worker.plan_next, worker.invoke_capture, worker.publish_result, worker.acknowledge))
    extraction, attempt = IDS["extraction"], IDS["attempt"]
    worker.configure(worker_url)
    try:
        running, rounds = {}, 0
        while True:
            rounds += 1
            if expire:  # calls outlasting the 30 s lease: each round's claim starts another epoch
                expire()
            work = plan(extraction, attempt)
            if "result" in work:
                publish(extraction, attempt, work["result"], work["scopes"])
                assert acknowledge(extraction, attempt, True, None) == "COMPLETED"
                return routines, hits, rounds
            for capture in work["pending"]:
                role = work["roles"][capture]
                if capture not in running and sum(each == role for each in running.values()) < 2:
                    running[capture] = role
            capture = next(iter(running))
            del running[capture]
            assert invoke(extraction, attempt, capture)["ok"]
    finally:
        worker.close_coordination()
        tokens.forget(f"{extraction}/{attempt}")


def publication_stats(owner, extraction=IDS["extraction"]):
    with psycopg.connect(owner, row_factory=dict_row) as connection:
        return connection.execute('''
            SELECT h."snapshotVersion" AS head, count(s.id) AS snapshots,
                coalesce(array_agg(s.version ORDER BY s.version)
                    FILTER (WHERE s.coverage ? 'finalizedAttempt'), '{}') AS finalized,
                coalesce(array_agg(s.version ORDER BY s.version)
                    FILTER (WHERE s.coverage->'finalizedAttempt'->'complete' = 'true'::jsonb), '{}') AS completed,
                count(*) FILTER (WHERE s.coverage ? 'diagnostics') AS diagnostics, count(j."snapshotId") AS jobs,
                sum(pg_column_size(s.values) + pg_column_size(s.coverage)) AS total_bytes,
                sum(pg_column_size(s.values) + pg_column_size(s.coverage))
                    FILTER (WHERE NOT s.coverage ?| array['diagnostics', 'finalizedAttempt']) AS live_bytes
            FROM extraction_runtime.head h
            LEFT JOIN extraction_runtime.snapshot s ON s."extractionId" = h.id
            LEFT JOIN extraction_runtime."reviewJob" j ON j."snapshotId" = s.id
            WHERE h.id = %s GROUP BY h.id
        ''', (extraction,)).fetchone()


def test_scripted_catalog_final_storage(postgres, tmp_path, monkeypatch):
    pages = texts(4, 6)
    runs = tmp_path / "runs"
    source = write_source(runs, "catalog-24", pages)
    with migrated(postgres) as (owner, worker_url), stub(source) as (url, _):
        seed(owner, "catalog-24")
        drive(monkeypatch, worker_url, url, runs, reuse=True)
        stats = publication_stats(owner)
        print("24-entry worker:", stats)
        assert stats["snapshots"] == 26  # one per live entry, one live document field, one final
        assert stats["finalized"] == stats["completed"] == [stats["head"]]
        assert stats["diagnostics"] == stats["jobs"] == 1
        expected = []
        for n in range(1, 25):
            fields = {"label": str(n), "site": f"Site{n}", "material": f"m{n}",
                      "finds": [{"name": f"f{n}", "count": n % 9 + 1}]}
            expected.extend((n - 1, field, json.dumps(value, sort_keys=True)) for field, value in fields.items())
        assert records(owner) == sorted(expected)


def test_catalog_publisher_final_storage_and_replay(postgres):
    # Match the U5 publisher workload, including the weakly compressible model output and run diagnostics.
    schema = {"recordDescription": "One catalogue entry.", "schemaNodes": [{"id": "name-node", "name": "name",
                                                                          "type": "string"}]}
    random = Random(428)

    def text(length):
        return base64.b64encode(random.randbytes(length)).decode().rstrip("=")

    entries = [{"name": text(580)} for _ in range(128)]
    evidence = [{"path": ["records", i, "name"], "segment": f"p{i + 1}_s1"} for i in range(128)]
    proposed = [{"path": ["records", i, "name"], "value": text(95), "segment": f"p{i + 1}_s{j + 2}"}
                for i in range(128) for j in range(5)]
    result = {"strategy": "catalog", "records": entries, "evidence": evidence, "proposed": proposed,
              "issues": [], "calls": [], "completeness": {"processing": True}, "started": "synthetic-start", "seconds": 2.5}
    with migrated(postgres) as (owner, worker_url), closing(CoordinationPool(worker_url)) as pool:
        ids = seed(owner, "publisher-128", schema=schema)
        with Lease(pool, ids["extraction"], ids["attempt"]) as lease:
            scopes = {str(i): f"p{i + 1}" for i in range(128)}
            lease.state["recordScopes"] = scopes
            for i, entry in enumerate(entries):
                publish_values(lease, entry, scopes[str(i)], record=i, links=evidence)
            publish_final(lease, result)
            stats = publication_stats(owner)
            print("128-record publisher:", stats)
            assert stats["snapshots"] == 129
            assert stats["finalized"] == stats["completed"] == [stats["head"]]
            assert stats["diagnostics"] == stats["jobs"] == 1
            assert stats["total_bytes"] < 10 * 1024 * 1024
            assert records(owner) == [(i, "name", json.dumps(entry["name"])) for i, entry in enumerate(entries)]
            publish_final(lease, result)
            assert publication_stats(owner) == stats


def expired(owner):
    def expire():
        with psycopg.connect(owner, autocommit=True) as connection:
            connection.execute('''UPDATE extraction_runtime.head SET "leaseUntil"=clock_timestamp()-interval '1 second'
                                  WHERE id=%s''', (IDS["extraction"],))
    return expire


@pytest.mark.parametrize("epochs", [False, True])
def test_reuse_leaves_the_coordination_database_as_it_was(postgres, tmp_path, monkeypatch, epochs):
    """With `epochs` the lease expires before every round. A finished capture then keeps the reservation epoch of its
    last lookup, the round before it was reused, not the latest; only an unfinished capture's call (finalize, begin,
    commit, fail) checks it, so that column is the one permitted difference."""
    # Discovery hashes the model's elapsed milliseconds. Give the two independent scripted runs identical timings.
    from kei_exp.workflows.durable_extract import CapturedChat
    complete = CapturedChat.complete

    def scripted_reply(chat, **kwargs):
        return replace(complete(chat, **kwargs), seconds=0.125)

    monkeypatch.setattr(CapturedChat, "complete", scripted_reply)
    pages = texts(3, 3)
    evidence = write_source(tmp_path / "runs", "run-reuse", pages)
    ends, counts = {}, {}
    with stub(evidence) as (url, requests):
        for reuse in (False, True):
            with migrated(postgres) as (owner, worker_url), monkeypatch.context() as patched:
                seed(owner, "run-reuse")
                made = len(requests)
                routines, hits, rounds = drive(patched, worker_url, url, tmp_path / "runs", reuse=reuse,
                                               expire=expired(owner) if epochs else None)
                ends[reuse], counts[reuse] = state(owner), (routines, hits, rounds, len(requests) - made)
                assert materials(owner) == expected_materials(pages)
    (plain, plain_hits, plain_rounds, plain_calls), (reused, reused_hits, reused_rounds, reused_calls) = counts[False], counts[True]
    assert reused_hits["hit"] > 0 and plain_hits["hit"] == 0  # reuse is active on the real path, and only there
    assert plain_rounds == reused_rounds and plain_calls == reused_calls
    # the same rows; a checkpointed capture's repeated lookup only rewrote its reservation to the same attempt
    if epochs:
        older = [(reused_row[5], plain_row[5]) for reused_row, plain_row in zip(ends[True]["captures"],
                                                                               ends[False]["captures"], strict=True)
                 if reused_row[5] != plain_row[5]]
        assert older and all(reused_epoch < plain_epoch for reused_epoch, plain_epoch in older)
        for end in ends.values():
            end["captures"] = [(*row[:5], None, *row[6:]) for row in end["captures"]]
    assert ends[True] == ends[False]
    fewer = {"publish_plan", "capture_unit", "publish_snapshot"}
    for routine in set(plain) | set(reused):
        if routine in fewer:
            assert reused[routine] <= plain[routine], routine
        elif routine != "heartbeat":  # every 5 s of wall clock
            assert reused[routine] == plain[routine], routine
    print("\nroutine baseline candidate")
    for routine in sorted(set(plain) | set(reused)):
        print(routine, plain[routine], reused[routine])
    print("compiled", dict(plain_hits), dict(reused_hits), "rounds", plain_rounds, "model calls", plain_calls)


CHILD = r'''
import json,os,signal,time
from dataclasses import replace
from pathlib import Path
from dbos import DBOS
from kei_exp.kie.extract import tokens
from kei_exp.kie.extract.models import EXTRACT_MODELS,DEFAULTS
from kei_exp.workflows import boot,config,durable_extract
from kei_exp.workflows.coordination import CoordinationPool
key=next(key for key,model in EXTRACT_MODELS.items() if model.adapter=='instruct')
EXTRACT_MODELS[key]=replace(EXTRACT_MODELS[key],url=os.environ['MODEL_URL'])
DEFAULTS.update(fields=key,reasoning=key)
config.CATALOG_CHUNKS=2
url,fault=os.environ['WORKER_URL'],os.environ.get('FAULT','')
seen={'entries':0,'final_records':0,'reused':False}
if hasattr(tokens,'compiled'):  # the unmodified worker has no reuse to observe
    compiled=tokens.compiled
    def observed(*args):
        kept=compiled(*args)
        if kept[1] is not None:seen['reused']=True
        return kept
    tokens.compiled=observed
def die():
    Path(os.environ['CRASHED']).write_text(fault);os.kill(os.getpid(),signal.SIGKILL)
original=CoordinationPool.call
def faulted(pool,routine,*args):
    coverage=args[-1] if routine=='publish_snapshot' else {}
    entry=isinstance(coverage.get('primaryScope'),list)
    if entry:seen['entries']+=1
    if fault=='before_entry_publication' and entry and seen['entries']==2:die()
    result=original(pool,routine,*args)
    if fault in('after_entry_publication','baseline_then_candidate') and entry and seen['entries']==2:die()
    if fault=='after_final_publication' and 'finalizedAttempt' in coverage:die()
    if fault=='baseline_mid_final' and entry and 'diagnostics' in coverage and 'finalizedAttempt' not in coverage:
        seen['final_records']+=1
        if seen['final_records']==2:die()
    if fault=='after_reused_lookup' and routine=='capture_unit' and seen['reused']:die()
    return result
CoordinationPool.call=faulted
durable_extract.configure(url)
DBOS(config=config.dbos_config(url,'entry-reuse',log_level='WARNING'))
boot.set_timestamp(boot.database_clock_ms(url))
DBOS.launch();config.register_queues(polling_interval_sec=.1)
Path(os.environ['SERVING']).touch()
while True:time.sleep(.1)
'''


def until(predicate, timeout=90):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if result := predicate():
            return result
        time.sleep(.05)
    raise AssertionError("condition timed out")


CASES = ["", "after_entry_publication", "before_entry_publication", "after_reused_lookup", "after_final_publication"]


def recover_workers(postgres, tmp_path, cases):
    """Each case is its own extraction in one database; the first, uninterrupted, is the reference."""
    from dbos import DBOSClient, WorkflowSerializationFormat
    pages = texts(3, 3)
    evidence = write_source(tmp_path / "runs", "run-crash", pages)
    workers, logs = [], []
    with stub(evidence) as (url, requests), migrated(postgres) as (owner, worker_url):
        def start(fault, src):
            serving = tmp_path / f"serving-{len(workers)}"
            log = open(tmp_path / f"worker-{len(workers)}.log", "w+")
            logs.append(log)
            env = {**os.environ, "PYTHONPATH": str(src), "KEI_RUNS": str(tmp_path / "runs"), "MODEL_URL": url,
                   "WORKER_URL": worker_url, "FAULT": fault, "CRASHED": str(tmp_path / "crashed"),
                   "SERVING": str(serving)}
            process = subprocess.Popen([sys.executable, "-c", CHILD], env=env, stdout=log, stderr=log)
            workers.append(process)
            until(lambda: serving.exists() or process.poll() is not None)
            if process.poll() is not None:
                log.seek(0)
                raise AssertionError(log.read())
            return process

        def stop(process):
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=20)
        client = None
        try:
            reference = None
            for index, fault in enumerate(cases):
                print(f"recovery case started: {fault or 'uninterrupted'}", flush=True)
                ids = seed(owner, "run-crash", case=f"{index + 1:02d}")
                (tmp_path / "crashed").unlink(missing_ok=True)
                made = len(requests)
                first = start(fault, BASELINE_SRC if fault.startswith("baseline_") else SRC)
                if client is None:
                    client = DBOSClient(system_database_url=worker_url, dbos_system_schema="kei_dbos",
                                        application_name="kei")
                workflow = "kei-extract:" + ids["attempt"]
                client.enqueue({"workflow_name": "extractDurableV1", "queue_name": "kei-extract",
                                "application_name": "kei", "workflow_id": workflow,
                                "serialization_type": WorkflowSerializationFormat.PORTABLE},
                               {"protocol": 1, "extraction_id": ids["extraction"], "attempt_id": ids["attempt"]})

                def ended():
                    status = client.retrieve_workflow(workflow).get_status()
                    return status.status in {"SUCCESS", "ERROR"} and status
                if fault:
                    until(lambda: first.poll() is not None or (ended() and pytest.fail(f"{fault}: ended before its fault")))
                    assert first.returncode == -signal.SIGKILL and (tmp_path / "crashed").read_text() == fault
                    at_crash = publication_stats(owner, ids["extraction"])
                    checkpointed = [s["function_name"] for s in client.list_workflow_steps(workflow, load_output=False)]
                    assert "publishExtractionResultV1" not in checkpointed, fault
                    if fault == "after_final_publication":
                        assert at_crash["finalized"] == at_crash["completed"] == [at_crash["head"]]
                        assert at_crash["jobs"] == at_crash["diagnostics"] == 1
                    elif fault == "baseline_mid_final":
                        assert at_crash["finalized"] == [] and at_crash["jobs"] == 0
                        assert at_crash["diagnostics"] >= 2  # the old worker also finalizes document fields
                    with psycopg.connect(owner, autocommit=True) as connection:  # the dead owner's lease, expired
                        connection.execute('''UPDATE extraction_runtime.head SET "leaseUntil"=clock_timestamp()-interval '1 second'
                                              WHERE id=%s''', (ids["extraction"],))
                    second = start("", SRC)  # a fresh process: nothing kept
                else:
                    second = first
                status = until(ended)
                assert status.status == "SUCCESS", status.error
                checkpointed = [s["function_name"] for s in client.list_workflow_steps(workflow, load_output=False)]
                assert checkpointed[-2:] == ["publishExtractionResultV1", "acknowledgeExtractionV1"]
                stop(second)
                end = state(owner, ids["extraction"])
                captures = [row for row in end["captures"]]
                assert end["head"][0] == "COMPLETED"
                assert len(captures) == sum(row[9] is not None for row in captures) == len(requests) - made, fault
                assert materials(owner, ids["extraction"]) == expected_materials(pages), fault
                saved = [(record, field, value) for record, field, value in records(owner, ids["extraction"])]
                if reference is None:
                    reference = saved
                assert saved == reference, fault
                published = publication_stats(owner, ids["extraction"])
                assert published["finalized"] == published["completed"] == [published["head"]], fault
                assert published["jobs"] == 1, fault
                if fault == "baseline_mid_final":
                    # The old worker's diagnostic rows remain readable. Recovery appends just the new final cut.
                    assert published["snapshots"] == at_crash["snapshots"] + 1
                    assert published["diagnostics"] == at_crash["diagnostics"] + 1
                else:
                    assert published["diagnostics"] == 1, fault
                if fault == "after_final_publication":
                    assert published == at_crash
                print(f"recovery case passed: {fault or 'uninterrupted'} {published}", flush=True)
        finally:
            for process in workers:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
            for log in logs:
                log.seek(0)
                print(f"--- {log.name}\n" + "".join(re.findall(r".*(?:Error|Traceback|error).*\n", log.read()))[:4000])
                log.close()
            if client:
                client.destroy()


@pytest.mark.slow
def test_a_killed_worker_is_recovered_by_a_fresh_process_to_the_uninterrupted_result(postgres, tmp_path):
    recover_workers(postgres, tmp_path, CASES)


@pytest.mark.slow
@pytest.mark.skipif(not BASELINE_SRC, reason="BASELINE_SRC must explicitly name the pinned baseline's src")
def test_baseline_then_candidate_recovery(postgres, tmp_path):
    """Cross-version recovery is a separately reported check, never silently omitted from the crash matrix."""
    assert (Path(BASELINE_SRC) / "kei_exp/workflows/durable_extract.py").is_file(), "invalid BASELINE_SRC"
    recover_workers(postgres, tmp_path, ["", "baseline_then_candidate", "baseline_mid_final"])
