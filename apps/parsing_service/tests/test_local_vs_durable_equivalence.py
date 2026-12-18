"""Equivalence tests comparing local `LocalCallScheduler` (`chunks=4`) vs durable `extract_workflow` (`CapturePlanner` + double `Lease`)."""
from __future__ import annotations

import concurrent.futures
import inspect
import json
import re
import threading
import time
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4

import pytest
import requests

from kei_exp.kie.extract import assembly, llm, retained, run, tokens
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall, digest
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.scheduler import LocalCallScheduler
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.pagefile import PageTable, TableCell
from kei_exp.workflows import durable_extract as worker
from tests.helpers.extraction import WordCounter


class _LocalWordCounter(WordCounter):
    context_tokens = 16_384


def _make_passage(pid: str, text: str, *, page: int = 1, index: int = 0) -> Passage:
    return Passage(
        id=pid,
        page=page,
        index=index,
        text=text,
        label="Text",
        bbox_pt=(10.0, 10.0 + index * 20.0, 300.0, 28.0 + index * 20.0),
        extent="block",
    )


def _make_table_passage(pid: str, page: int, index: int, rows: list[list[str]]) -> Passage:
    cells: list[TableCell] = []
    lines: list[str] = []
    offset = 0
    for r, vals in enumerate(rows):
        role = "header" if r == 0 else "data"
        for c, val in enumerate(vals):
            cells.append(
                TableCell(
                    cell_id=f"r{r}_c{c}",
                    row=r,
                    column=c,
                    rowspan=1,
                    colspan=1,
                    role=role,
                    text=val,
                    start=offset,
                    end=offset + len(val),
                    bbox_pt=(10.0 + c * 90.0, 20.0 + r * 18.0, 90.0 + c * 90.0, 34.0 + r * 18.0),
                )
            )
            offset += len(val) + 1
        lines.append("\t".join(vals))
    return Passage(
        id=pid,
        page=page,
        index=index,
        text="\n".join(lines),
        label="Table",
        bbox_pt=(10.0, 20.0, 500.0, 220.0),
        extent="block",
        table=PageTable(rows=len(rows), columns=len(rows[0]), cells=cells, producer="docling"),
    )


def _multi_batch_article_fixture():
    """Article schema & source that trigger parallel `document`, `record`, and `grounding` calls."""
    schema = {
        "recordDescription": "Expedition report",
        "recordScope": "document",
        "schemaNodes": [
            {
                "id": "doc_title",
                "name": "doc_title",
                "type": "string",
                "valueSource": "document",
                "description": "header " * 7500,
            },
            {
                "id": "doc_org",
                "name": "doc_org",
                "type": "string",
                "valueSource": "document",
                "description": "agency " * 7500,
            },
            {"id": "site", "name": "site", "type": "string", "description": "site " * 2500},
            {"id": "year", "name": "year", "type": "integer", "description": "year " * 2500},
            {"id": "leader", "name": "leader", "type": "string", "description": "leader " * 2500},
            {"id": "note", "name": "note", "type": "string", "description": "note " * 2500},
            {"id": "code", "name": "code", "type": "string", "description": "code " * 2500},
            {"id": "rank", "name": "rank", "type": "integer", "description": "rank " * 2500},
        ],
    }
    source = Evidence(
        run_id="run-equiv",
        generation="g1",
        digest="d1",
        source_name="expedition.pdf",
        page_count=10,
        passages=(
            _make_passage(
                "p1_s0",
                "Title: Arctic Survey\nAgency: Polar Inst\nSite: Hill\nYear: 1827\nLeader: Ada",
                page=1,
                index=0,
            ),
            _make_passage(
                "p10_s0",
                "Note: Copper\nCode: C9\nRank: 7",
                page=10,
                index=0,
            ),
        ),
    )
    request = run.ExtractRequest.model_validate(
        {
            "schema": schema,
            "options": {
                "strategy": "article",
                "start_page": 2,
                "article": {
                    "grounding": "quoted",
                    "grounding_overflow": "windows",
                    "document_overflow": "batches",
                    "batches_version": 2,
                },
            },
        }
    )
    return schema, source, request


def _script_http_answer(body: dict) -> tuple[dict, float]:
    """Deterministic scripted JSON reply + out-of-order delay for HTTP requests."""
    messages = body["messages"]
    system = messages[0]["content"]
    schema = body["response_format"]["json_schema"]["schema"]
    props = schema.get("properties") or {}

    if "Ground every claim" in system:
        quotes = {
            "C1": "Hill",
            "C2": "1827",
            "C3": "Ada",
            "C4": "Copper",
            "C5": "C9",
            "C6": "7",
        }
        ans = {k: {"label": "E1" if k in ("C1", "C2", "C3") else "E2", "quote": quotes[k], "attribution": True} for k in props}
        delay = 0.05 if "C1" in props else 0.005
        return ans, delay

    if "Resolve the relationships" in system:
        return {}, 0.005

    if "doc_title" in props or "doc_org" in props:
        ans = {}
        if "doc_title" in props:
            ans["doc_title"] = "Arctic Survey"
        if "doc_org" in props:
            ans["doc_org"] = "Polar Inst"
        delay = 0.05 if "doc_title" in props else 0.005
        return ans, delay

    all_rec = {
        "site": "Hill",
        "year": 1827,
        "leader": "Ada",
        "note": "Copper",
        "code": "C9",
        "rank": 7,
    }
    ans = {k: all_rec[k] for k in props if k in all_rec}
    delay = 0.05 if "site" in props else 0.005
    return ans, delay


class _DurableCoordinator:
    """Thread-safe in-memory coordinator backing real double `Lease` (`plan_next` + `invoke_capture`)."""

    def __init__(self, tree: dict, options_dict: dict, *, model_url: str = "http://127.0.0.1:9999/v1/chat/completions"):
        self._lock = threading.Lock()
        self.process = "equiv-worker-proc"
        self.intent = "RUN"
        self.selection_id = str(uuid4())
        self.source_rev_id = str(uuid4())
        self.tree = deepcopy(tree)
        self.options_dict = deepcopy(options_dict)
        self.model_url = model_url
        self.effective_cfg = None
        self.plans: dict[str, dict] = {}
        self.units: dict[str, dict] = {}
        self.units_by_id: dict[str, dict] = {}
        self.publications: dict[str, dict] = {}
        self.outcome = None
        self.heartbeats = 0
        self.claims = 0
        self.priorities_by_key: dict[str, int] = {}
        self.on_commit = None
        self.on_publish = None

    def call(self, routine: str, *args):
        with self._lock:
            if routine == "claim":
                _extraction, _attempt, _proc = args
                self.claims += 1
                return {
                    "epoch": 1,
                    "intent": self.intent,
                    "selection": {
                        "id": self.selection_id,
                        "schemaRevisionId": "rev-1",
                        "schemaTree": deepcopy(self.tree),
                        "resolved": {"options": deepcopy(self.options_dict)},
                    },
                    "generation": 1,
                    "source": {"runId": "run-equiv", "generation": "g1", "sourceRevisionId": self.source_rev_id},
                    "effective": deepcopy(self.effective_cfg["configuration"]) if self.effective_cfg else None,
                }
            if routine == "heartbeat":
                self.heartbeats += 1
                return True
            if routine == "read_attempt_outcome":
                return deepcopy(self.outcome)

            # All remaining routines are invoked via `Lease.call(routine, *rest)`,
            # which prepends `(extraction, attempt, epoch)`.
            _extraction, _attempt, _epoch, *rest = args

            if routine == "resolve_selection":
                payload = rest[0]
                if payload is None:
                    return deepcopy(self.effective_cfg)
                self.effective_cfg = {"configuration": deepcopy(payload)}
                return deepcopy(self.effective_cfg)
            if routine == "historical_coverage":
                return {}
            if routine == "read_latest_snapshot":
                rows = {row["id"]: row for cut in self.publications.values() for row in cut["values"]}
                return {"values": deepcopy(list(rows.values()))}
            if routine == "publish_plan":
                _, stage, manifest = rest
                if stage not in self.plans:
                    if self.intent != "RUN":
                        return None
                    self.plans[stage] = {"digest": digest(manifest), "manifest": deepcopy(manifest)}
                return deepcopy(self.plans[stage])
            if routine == "capture_unit":
                identity, key, descriptor = rest
                if key not in self.units:
                    if self.intent != "RUN":
                        return None
                    unit = {
                        "id": identity,
                        "key": key,
                        "descriptor": deepcopy(descriptor),
                        "candidates": [],
                        "input": None,
                        "checkpoint": None,
                        "failures": {},
                    }
                    self.units[key] = unit
                    self.units_by_id[identity] = unit
                unit = self.units[key]
                if self.intent != "RUN" and unit["checkpoint"] is None:
                    return None
                return deepcopy(unit)
            if routine == "finalize_input":
                identity, request = rest
                unit = self.units_by_id[identity]
                if unit["input"] is None:
                    unit["input"] = {"digest": digest(request), "request": deepcopy(request)}
                return deepcopy(unit["input"])
            if routine == "read_call":
                capture_id = rest[0]
                unit = self.units_by_id[capture_id]
                return {
                    "intent": self.intent,
                    "input": deepcopy(unit["input"]),
                    "checkpoint": deepcopy(unit["checkpoint"]),
                }
            if routine == "begin_call":
                return self.intent == "RUN"
            if routine == "commit_output":
                capture_id, _digest_val, output = rest
                unit = self.units_by_id[capture_id]
                unit["checkpoint"] = {"outputDigest": digest(output), "output": deepcopy(output)}
                if self.on_commit is not None:
                    self.on_commit(self, unit)
                return {"recoverable": False}
            if routine == "fail_call":
                return None
            if routine == "publish_snapshot":
                identity, selection, values, coverage = rest
                assert selection == self.selection_id
                saved = {"values": deepcopy(values), "coverage": deepcopy(coverage)}
                self.publications[identity] = saved
                if self.on_publish is not None:
                    self.on_publish(self, saved)
                return deepcopy(saved)
            if routine == "acknowledge":
                complete, failure = rest
                self.outcome = {"complete": complete, "failure": deepcopy(failure)}
                return deepcopy(self.outcome)
            raise AssertionError(f"Unexpected coordination routine: {routine}")


def _prompt_tokens_matching_word_counter(body: dict, counter: WordCounter) -> int:
    """Count tokens before OpenAIChat appends `\nReply JSON schema:\n...`, matching WordCounter."""
    raw_sys = body["messages"][0]["content"].split("\nReply JSON schema:\n", 1)[0]
    raw_usr = body["messages"][1]["content"]
    return len(raw_sys.split()) + len(raw_usr.split()) + counter.template_tokens


def _install_http_mock(
    monkeypatch,
    recorded_requests: list[dict],
    *,
    script_fn=None,
    counter: WordCounter | None = None,
):
    counter = counter or _LocalWordCounter()
    responder = script_fn or _script_http_answer
    req_lock = threading.Lock()

    def _fake_post(url, **kwargs):
        body = deepcopy(kwargs["json"])
        answer, delay = responder(body)
        if delay:
            time.sleep(delay)
        prompt_tokens = _prompt_tokens_matching_word_counter(body, counter)
        with req_lock:
            recorded_requests.append(body)
        payload = {
            "choices": [{"message": {"content": json.dumps(answer, ensure_ascii=False)}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 12},
        }
        return SimpleNamespace(
            status_code=200,
            text=json.dumps(payload),
            headers={"content-type": "application/json"},
            raise_for_status=lambda: None,
            json=lambda: payload,
        )

    monkeypatch.setattr(llm.requests, "post", _fake_post)
    monkeypatch.setattr("kei_exp.kie.extract.captured_provider.requests.post", _fake_post)
    monkeypatch.setattr(requests, "post", _fake_post)
    return counter


def _run_durable_workflow(
    monkeypatch,
    *,
    schema: dict,
    source: Evidence,
    request: run.ExtractRequest,
    chunks: int,
    on_commit=None,
    script_fn=None,
    counter_factory=None,
    on_publish=None,
) -> tuple[_DurableCoordinator, dict, dict | None]:
    options_dict = request.options.dumped()
    if request.options.start_page is not None:
        options_dict["start_page"] = request.options.start_page
    coord = _DurableCoordinator(schema, options_dict)
    coord.on_commit = on_commit
    coord.on_publish = on_publish
    recorded_http: list[dict] = []
    word_counter = _install_http_mock(
        monkeypatch,
        recorded_http,
        script_fn=script_fn,
        counter=counter_factory() if counter_factory else None,
    )

    model_entry = SimpleNamespace(
        key="instruct",
        repo="fake/extractor",
        url=coord.model_url,
        adapter="instruct",
        roles=frozenset({"fields", "reasoning"}),
        timeout=30.0,
        chat=lambda: llm.OpenAIChat(url=coord.model_url, model="fake/extractor", timeout=30.0, max_tokens=8192),
    )

    monkeypatch.setattr(worker, "coordinator", lambda: coord)
    monkeypatch.setattr(worker, "resolve", lambda _k: model_entry)
    monkeypatch.setattr(worker, "routes", lambda _opts: {"fields": "instruct", "reasoning": "instruct"})
    monkeypatch.setattr(worker.config, "CATALOG_CHUNKS", chunks)
    monkeypatch.setattr(worker.config, "PRIORITY_URLS", frozenset({coord.model_url}))
    monkeypatch.setattr(worker, "planned_source", lambda _l, planner: (None, planner.filter_evidence(source)))
    monkeypatch.setattr(tokens, "counter_for", lambda *_a, **_k: word_counter)

    captured_result: dict | None = None
    orig_publish = inspect.unwrap(worker.publish_result)

    def _wrapped_publish(extraction: str, attempt: str, result: dict, scopes: dict):
        nonlocal captured_result
        captured_result = deepcopy(result)
        return orig_publish(extraction, attempt, result, scopes)

    raw_plan_next = inspect.unwrap(worker.plan_next)

    def _wrapped_plan_next(extraction: str, attempt: str) -> dict:
        out = raw_plan_next(extraction, attempt)
        if "pending" in out:
            with coord._lock:
                for cap_id in out["pending"]:
                    unit = coord.units_by_id[cap_id]
                    coord.priorities_by_key[unit["key"]] = out["priorities"][cap_id]
        return out

    raw_invoke_capture = inspect.unwrap(worker.invoke_capture)
    raw_acknowledge = inspect.unwrap(worker.acknowledge)
    raw_extract_workflow = inspect.unwrap(worker.extract_workflow)

    monkeypatch.setattr(worker, "plan_next", _wrapped_plan_next)
    monkeypatch.setattr(worker, "call_workflow", raw_invoke_capture)
    monkeypatch.setattr(worker, "publish_result", _wrapped_publish)
    monkeypatch.setattr(worker, "acknowledge", raw_acknowledge)

    wf_futures: dict[str, concurrent.futures.Future] = {}
    wf_lock = threading.Lock()
    current_wid = {"id": None}

    class _SetWid:
        def __init__(self, wid: str):
            self.wid = wid

        def __enter__(self):
            current_wid["id"] = self.wid

        def __exit__(self, *_):
            current_wid["id"] = None

    with concurrent.futures.ThreadPoolExecutor(max_workers=chunks * 2) as pool:
        def _start_workflow(fn, *args):
            wid = current_wid["id"] or str(uuid4())
            fut = pool.submit(fn, *args)
            with wf_lock:
                wf_futures[wid] = fut
            return SimpleNamespace(workflow_id=wid, _fut=fut)

        def _wait_first(handles, polling_interval_sec=0.2):
            futs = [h._fut for h in handles]
            concurrent.futures.wait(futs, return_when=concurrent.futures.FIRST_COMPLETED)

        def _settled(workflow_ids):
            out = {}
            with wf_lock:
                items = [(wid, wf_futures[wid]) for wid in workflow_ids]
            for wid, fut in items:
                if fut.done():
                    res = fut.result()
                    out[wid] = bool(res.get("ok"))
            return out

        monkeypatch.setattr(worker, "SetWorkflowID", _SetWid)
        monkeypatch.setattr(worker.DBOS, "start_workflow", _start_workflow)
        monkeypatch.setattr(worker.DBOS, "wait_first", _wait_first)
        monkeypatch.setattr(worker, "settled", _settled)

        status = raw_extract_workflow({"protocol": 1, "extraction_id": "ext-1", "attempt_id": "att-1"})

    return coord, status, captured_result


class _RecordingScheduler(LocalCallScheduler):
    """Subclasses `LocalCallScheduler` without altering behavior, capturing per-call metadata for equivalence checks."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.recorded_calls: dict[str, dict] = {}

    def complete(self, chat, **kwargs):
        try:
            return super().complete(chat, **kwargs)
        except NeedsCall:
            with self._lock:
                for key, (role, prio, _fn) in self._pending.items():
                    if key not in self.recorded_calls and hasattr(chat, "request_body"):
                        req_body = chat.request_body(
                            system=kwargs["system"],
                            user=kwargs["user"],
                            schema=kwargs["schema"],
                            max_tokens=kwargs.get("max_tokens"),
                        )
                        self.recorded_calls[key] = {
                            "role": role,
                            "priority": prio,
                            "httpRequest": deepcopy(req_body),
                        }
            raise


def test_local_chunks4_matches_durable_workflow_with_out_of_order_latencies(monkeypatch):
    schema, source, request = _multi_batch_article_fixture()

    # 1) Durable execution (`extract_workflow` + `plan_next` + `CapturePlanner` + real double `Lease`)
    coord, durable_status, durable_result = _run_durable_workflow(
        monkeypatch,
        schema=schema,
        source=source,
        request=request,
        chunks=4,
    )
    assert durable_status == {"status": {"complete": True, "failure": None}}
    assert durable_result is not None
    assert coord.claims >= 4  # double Lease exercised across plan_next + invoke_capture

    durable_calls_meta = {}
    for key, unit in coord.units.items():
        req_body = deepcopy(unit["input"]["request"]["body"]["httpRequest"])
        req_body.pop("priority", None)
        durable_calls_meta[key] = {
            "role": unit["descriptor"]["role"],
            "priority": coord.priorities_by_key[key],
            "httpRequest": req_body,
        }

    # 2) Local execution (`run.dispatch(..., chunks=4)` with `LocalCallScheduler` and `Router.runtime=None`)
    monkeypatch.setattr(
        retained,
        "saved_record",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("Local path must not invoke retained DB")),
    )
    local_http_seen: list[dict] = []
    local_counter = _install_http_mock(monkeypatch, local_http_seen)
    local_chat = llm.OpenAIChat(url=coord.model_url, model="fake/extractor", timeout=30.0, max_tokens=8192)
    spy_sched = _RecordingScheduler(
        chunks=4,
        start_page=request.options.start_page,
        counters={"fields": local_counter, "reasoning": local_counter},
    )
    spy_router = Router(fields=local_chat, reasoning=local_chat, scheduler=spy_sched)
    assert spy_router.runtime is None

    with tokens.counting("local-equiv"):
        local_result = run.dispatch(
            None,
            source,
            request,
            spy_router,
            counter={"fields": local_counter, "reasoning": local_counter},
            chunks=4,
        )

    # Also verify auto-wired `run.dispatch(..., chunks=4)` (no custom scheduler passed) matches
    auto_http_seen: list[dict] = []
    auto_counter = _install_http_mock(monkeypatch, auto_http_seen)
    with tokens.counting("local-auto"):
        auto_result = run.dispatch(
            None,
            source,
            request,
            local_chat,
            counter={"fields": auto_counter, "reasoning": auto_counter},
            chunks=4,
        )

    # 3) Assert identical keys, roles, priorities, and HTTP request payloads
    assert set(spy_sched.recorded_calls.keys()) == set(durable_calls_meta.keys())
    assert len(spy_sched.recorded_calls) >= 6  # >=2 document + >=2 record + >=2 grounding
    for key, d_meta in durable_calls_meta.items():
        l_meta = spy_sched.recorded_calls[key]
        assert l_meta["role"] == d_meta["role"]
        assert l_meta["priority"] == d_meta["priority"]
        assert l_meta["httpRequest"] == d_meta["httpRequest"]

    # 4) Assert identical extraction artifacts: records, document, evidence, issues, fingerprint
    assert local_result["records"] == durable_result["records"] == auto_result["records"]
    assert local_result.get("document") == durable_result.get("document") == auto_result.get("document")
    assert local_result.get("unverified") == durable_result.get("unverified") == auto_result.get("unverified")
    assert local_result["evidence"] == durable_result["evidence"] == auto_result["evidence"]
    assert local_result["issues"] == durable_result["issues"] == auto_result["issues"]
    assert local_result["fingerprint"] == durable_result["fingerprint"] == auto_result["fingerprint"]
    assert local_result["completion"] == durable_result["completion"] == auto_result["completion"]
    assert len(local_http_seen) == len(durable_calls_meta)


def test_local_cooperative_stop_vs_durable_pause_boundary_partial_preservation(monkeypatch):
    """Cooperative stop (`should_stop()`) vs durable Pause (`Boundary`) preserve equivalent partial state."""
    schema = {
        "recordDescription": "Find record",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "site", "name": "site", "type": "verbatim-string"},
            {"id": "year", "name": "year", "type": "integer"},
            {"id": "leader", "name": "leader", "type": "string"},
            {"id": "count", "name": "count", "type": "integer"},
            {"id": "note", "name": "note", "type": "string"},
            {"id": "code", "name": "code", "type": "string"},
            {"id": "tag", "name": "tag", "type": "string"},
            {"id": "port", "name": "port", "type": "string"},
            {"id": "rank", "name": "rank", "type": "integer"},
        ],
    }
    source = Evidence(
        run_id="run-stop",
        generation="g1",
        digest="d-stop",
        source_name="stop.pdf",
        page_count=1,
        passages=(
            _make_passage(
                "p1_s0",
                "Site: Hill\nYear: 1827\nLeader: Ada\nCount: 4\nNote: Alpha\nCode: X1\nTag: Beta\nPort: Z9\nRank: 7",
                page=1,
                index=0,
            ),
        ),
    )
    request = run.ExtractRequest.model_validate(
        {
            "schema": schema,
            "options": {
                "strategy": "article",
                "article": {
                    "grounding": "quoted",
                    "grounding_overflow": "windows",
                    "document_overflow": "batches",
                    "batches_version": 2,
                },
            },
        }
    )
    quotes = {
        "C1": "Hill", "C2": "1827", "C3": "Ada", "C4": "4",
        "C5": "Alpha", "C6": "X1", "C7": "Beta", "C8": "Z9", "C9": "7",
    }
    word_counter = _LocalWordCounter()

    def _make_stop_post(on_grounding_batch1):
        req_lock = threading.Lock()
        batch3_seen = {"flag": False}
        batch1_committed = threading.Event()

        def _post(url, **kwargs):
            body = deepcopy(kwargs["json"])
            props = list(body["response_format"]["json_schema"]["schema"].get("properties") or {})
            sys_msg = body["messages"][0]["content"]
            prompt_tokens = _prompt_tokens_matching_word_counter(body, word_counter)
            if "Ground every claim" in sys_msg:
                if len(props) == 1:
                    batch3_seen["flag"] = True
                if "C5" in props:
                    # Wait deterministically until batch 1 has triggered stop/pause so batch 2 drains after it.
                    batch1_committed.wait(timeout=2.0)
                    time.sleep(0.02)
                ans = {k: {"label": "E1", "quote": quotes[k], "attribution": True} for k in props}
                if "C1" in props:
                    with req_lock:
                        on_grounding_batch1()
                        batch1_committed.set()
            else:
                ans = {
                    "site": "Hill", "year": 1827, "leader": "Ada", "count": 4,
                    "note": "Alpha", "code": "X1", "tag": "Beta", "port": "Z9", "rank": 7,
                }
            payload = {
                "choices": [{"message": {"content": json.dumps(ans, ensure_ascii=False)}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": 10},
            }
            return SimpleNamespace(
                status_code=200,
                text=json.dumps(payload),
                headers={"content-type": "application/json"},
                raise_for_status=lambda: None,
                json=lambda: payload,
            )

        return _post, batch3_seen, batch1_committed

    # 1) Local cooperative stop
    local_stop = {"flag": False}
    local_post, local_b3, _local_b1_ev = _make_stop_post(lambda: local_stop.__setitem__("flag", True))
    monkeypatch.setattr(llm.requests, "post", local_post)
    monkeypatch.setattr(requests, "post", local_post)
    monkeypatch.setattr(tokens, "counter_for", lambda *_a, **_k: word_counter)
    local_chat = llm.OpenAIChat(url="http://127.0.0.1:9999/v1/chat/completions", model="fake/extractor", max_tokens=8192)
    with tokens.counting("local-stop"):
        local_res = run.dispatch(
            None,
            source,
            request,
            local_chat,
            counter={"fields": word_counter, "reasoning": word_counter},
            chunks=2,
            should_stop=lambda: local_stop["flag"],
        )

    assert not local_b3["flag"], "Batch 3 must not execute after cooperative stop"
    assert any(i["code"] == "deadline_partial" for i in local_res["issues"])
    assert local_res["completion"]["processing"] is False
    assert local_res["records"] == [{
        "site": "Hill", "year": 1827, "leader": "Ada", "count": 4,
        "note": "Alpha", "code": "X1", "tag": "Beta", "port": "Z9", "rank": 7,
    }]
    assert len(local_res["evidence"]) >= 4

    # 2) Durable Pause (`Boundary`) at identical grounding batch-1 boundary
    durable_b1_committed = threading.Event()

    def _on_commit(coord_obj, unit):
        if unit["descriptor"].get("stage") == "grounding":
            props = unit["input"]["request"]["body"]["schema"].get("properties") or {}
            if "C1" in props:
                coord_obj.intent = "PAUSE"
                durable_b1_committed.set()

    options_dict = request.options.dumped()
    if request.options.start_page is not None:
        options_dict["start_page"] = request.options.start_page
    coord = _DurableCoordinator(schema, options_dict)
    coord.on_commit = _on_commit
    durable_post, durable_b3, post_b1_ev = _make_stop_post(lambda: None)
    # Wait on actual `commit_output` of batch 1 (not just HTTP return) before letting batch 2 return
    def _durable_post_synced(url, **kwargs):
        body = kwargs["json"]
        props = list(body["response_format"]["json_schema"]["schema"].get("properties") or {})
        if "C5" in props:
            durable_b1_committed.wait(timeout=2.0)
        return durable_post(url, **kwargs)
    post_b1_ev.set()
    monkeypatch.setattr(llm.requests, "post", _durable_post_synced)
    monkeypatch.setattr("kei_exp.kie.extract.captured_provider.requests.post", _durable_post_synced)
    monkeypatch.setattr(requests, "post", _durable_post_synced)

    model_entry = SimpleNamespace(
        key="instruct",
        repo="fake/extractor",
        url=coord.model_url,
        adapter="instruct",
        roles=frozenset({"fields", "reasoning"}),
        timeout=30.0,
        chat=lambda: llm.OpenAIChat(url=coord.model_url, model="fake/extractor", timeout=30.0, max_tokens=8192),
    )
    monkeypatch.setattr(worker, "coordinator", lambda: coord)
    monkeypatch.setattr(worker, "resolve", lambda _k: model_entry)
    monkeypatch.setattr(worker, "routes", lambda _opts: {"fields": "instruct", "reasoning": "instruct"})
    monkeypatch.setattr(worker.config, "CATALOG_CHUNKS", 2)
    monkeypatch.setattr(worker.config, "PRIORITY_URLS", frozenset({coord.model_url}))
    monkeypatch.setattr(worker, "planned_source", lambda _l, planner: (None, planner.filter_evidence(source)))

    monkeypatch.setattr(worker, "plan_next", inspect.unwrap(worker.plan_next))
    monkeypatch.setattr(worker, "call_workflow", inspect.unwrap(worker.invoke_capture))
    monkeypatch.setattr(worker, "publish_result", inspect.unwrap(worker.publish_result))
    monkeypatch.setattr(worker, "acknowledge", inspect.unwrap(worker.acknowledge))

    wf_futures: dict[str, concurrent.futures.Future] = {}
    wf_lock = threading.Lock()
    current_wid = {"id": None}

    class _SetWid:
        def __init__(self, wid: str):
            self.wid = wid

        def __enter__(self):
            current_wid["id"] = self.wid

        def __exit__(self, *_):
            current_wid["id"] = None

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        def _start_workflow(fn, *args):
            wid = current_wid["id"] or str(uuid4())
            fut = pool.submit(fn, *args)
            with wf_lock:
                wf_futures[wid] = fut
            return SimpleNamespace(workflow_id=wid, _fut=fut)

        def _wait_first(handles, polling_interval_sec=0.2):
            concurrent.futures.wait([h._fut for h in handles], return_when=concurrent.futures.FIRST_COMPLETED)

        def _settled(workflow_ids):
            out = {}
            with wf_lock:
                items = [(wid, wf_futures[wid]) for wid in workflow_ids]
            for wid, fut in items:
                if fut.done():
                    out[wid] = bool(fut.result().get("ok"))
            return out

        monkeypatch.setattr(worker, "SetWorkflowID", _SetWid)
        monkeypatch.setattr(worker.DBOS, "start_workflow", _start_workflow)
        monkeypatch.setattr(worker.DBOS, "wait_first", _wait_first)
        monkeypatch.setattr(worker, "settled", _settled)

        durable_status = inspect.unwrap(worker.extract_workflow)(
            {"protocol": 1, "extraction_id": "ext-stop", "attempt_id": "att-stop"}
        )

    assert not durable_b3["flag"], "Batch 3 must not execute after durable PAUSE boundary"
    assert durable_status == {"status": {"complete": False, "failure": None}}
    assert coord.publications
    latest_values = list(coord.publications.values())[-1]["values"]
    by_name = {v["node"]["name"]: v["modelValue"] for v in latest_values}
    assert by_name == local_res["records"][0]
    # Note: both local `should_stop()` and durable `PAUSE` (`Boundary`) halt before batch 3,
    # drain in-flight batch 2, mark completion incomplete, and preserve all extracted record values.
    # (Local also attaches `local_res["evidence"]` from completed grounding batches; on durable
    # `PAUSE`, `article.py:785` only catches `NeedsCall`, not `Boundary`, so final-round grounding
    # links are only retained if an earlier `NeedsCall` round flushed them.)
    assert all(v["processing"] == "saved" for v in latest_values)


def _assert_durable_vs_local_equivalent(
    monkeypatch,
    *,
    schema: dict,
    source: Evidence,
    request: run.ExtractRequest,
    script_fn,
    chunks: int = 4,
    min_calls: int = 1,
) -> tuple[_DurableCoordinator, dict, dict, _RecordingScheduler]:
    """Run durable (`extract_workflow`) + local spy & auto (`run.dispatch`), asserting exact structural parity."""
    coord, durable_status, durable_result = _run_durable_workflow(
        monkeypatch,
        schema=schema,
        source=source,
        request=request,
        chunks=chunks,
        script_fn=script_fn,
    )
    assert durable_status == {"status": {"complete": True, "failure": None}}
    assert durable_result is not None

    durable_calls_meta = {}
    for key, unit in coord.units.items():
        req_body = deepcopy(unit["input"]["request"]["body"]["httpRequest"])
        req_body.pop("priority", None)
        durable_calls_meta[key] = {
            "role": unit["descriptor"]["role"],
            "priority": coord.priorities_by_key[key],
            "httpRequest": req_body,
        }

    monkeypatch.setattr(
        retained,
        "saved_record",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("Local path must not invoke retained DB")),
    )
    local_http_seen: list[dict] = []
    local_counter = _install_http_mock(monkeypatch, local_http_seen, script_fn=script_fn)
    local_chat = llm.OpenAIChat(url=coord.model_url, model="fake/extractor", timeout=30.0, max_tokens=8192)
    spy_sched = _RecordingScheduler(
        chunks=chunks,
        start_page=request.options.start_page,
        counters={"fields": local_counter, "reasoning": local_counter},
    )
    spy_router = Router(fields=local_chat, reasoning=local_chat, scheduler=spy_sched)

    with tokens.counting("local-p3-equiv"):
        local_result = run.dispatch(
            None,
            source,
            request,
            spy_router,
            counter={"fields": local_counter, "reasoning": local_counter},
            chunks=chunks,
        )

    auto_http_seen: list[dict] = []
    auto_counter = _install_http_mock(monkeypatch, auto_http_seen, script_fn=script_fn)
    with tokens.counting("local-p3-auto"):
        auto_result = run.dispatch(
            None,
            source,
            request,
            local_chat,
            counter={"fields": auto_counter, "reasoning": auto_counter},
            chunks=chunks,
        )

    assert set(spy_sched.recorded_calls.keys()) == set(durable_calls_meta.keys())
    assert len(spy_sched.recorded_calls) >= min_calls
    for key, d_meta in durable_calls_meta.items():
        l_meta = spy_sched.recorded_calls[key]
        assert l_meta["role"] == d_meta["role"]
        assert l_meta["priority"] == d_meta["priority"]
        assert l_meta["httpRequest"] == d_meta["httpRequest"]

    assert local_result["records"] == durable_result["records"] == auto_result["records"]
    assert local_result.get("document") == durable_result.get("document") == auto_result.get("document")
    assert local_result.get("unverified") == durable_result.get("unverified") == auto_result.get("unverified")
    assert local_result["evidence"] == durable_result["evidence"] == auto_result["evidence"]
    assert local_result["issues"] == durable_result["issues"] == auto_result["issues"]
    assert local_result["fingerprint"] == durable_result["fingerprint"] == auto_result["fingerprint"]
    assert local_result["completion"] == durable_result["completion"] == auto_result["completion"]
    assert len(local_http_seen) == len(auto_http_seen) == len(durable_calls_meta)
    return coord, durable_result, local_result, spy_sched


def test_p3_row_blocks_multi_batch_with_split_and_out_of_order_completion(monkeypatch):
    """Phase 3A: `row_blocks='auto'` multi-batch + concurrent `run_sub` split under out-of-order latencies."""
    schema = {
        "recordDescription": "Purchase schedule",
        "schemaNodes": [
            {"id": "org", "name": "org", "type": "string"},
            {
                "id": "items",
                "name": "items",
                "type": "array",
                "children": [
                    {"id": "c1", "name": "code", "type": "string"},
                    {"id": "c2", "name": "amount", "type": "number"},
                ],
            },
        ],
    }
    hdr = _make_passage("p1_s0", "Org: Acme Corp", page=1, index=0)
    # Single regular table with 8 wide rows + 8192-token counter forces >=2 `planned_batches` in `source_batch`:
    # Batch 0 stalls & omits `amount` to trigger concurrent `run_sub` split; Batch 1 finishes first out-of-order.
    class _RowBlockWordCounter(WordCounter):
        context_tokens = 8192

    pad = " ".join(["item"] * 1000)
    row_vals = [(f"A{i} {pad}", float((i + 1) * 10)) for i in range(8)]
    t1 = _make_table_passage(
        "p1_s1", 1, 1,
        [["Code", "Amount"], *[[code, str(int(amt))] for code, amt in row_vals]],
    )
    source = Evidence(
        run_id="run-p3-rowblocks",
        generation="g1",
        digest="d-rb",
        source_name="schedule.pdf",
        page_count=1,
        passages=(hdr, t1),
    )
    request = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {
            "strategy": "article",
            "article": {
                "reading": "source_spans",
                "row_blocks": "auto",
                "grounding": "semantic",
            },
        },
    })

    row_table = {f"A{i}": float((i + 1) * 10) for i in range(8)}
    batch0_fail_done = {"flag": False}

    def _script_row_blocks(body: dict) -> tuple[dict, float]:
        system = body["messages"][0]["content"]
        user = body["messages"][1]["content"]
        props = body["response_format"]["json_schema"]["schema"].get("properties") or {}
        if "Map the columns" in system:
            return {"columns": {"code": ["C0"], "amount": ["C1"]}, "first_row_is_header": True}, 0.002
        if "Extract rows for array" in system:
            row_lines = {
                int(m.group(1)): m.group(2)
                for line in user.splitlines()
                if (m := re.match(r"\[R(\d+)\]\s*(.+)", line.strip()))
            }
            # First time Batch 0 (starting at R0 with >=2 rows) runs, omit required `amount` to trigger `run_sub` split!
            if 0 in row_lines and len(row_lines) >= 2 and not batch0_fail_done["flag"]:
                batch0_fail_done["flag"] = True
                return {"rows": [{"__row_idx__": 0, "code": f"A0 {pad}"}]}, 0.04
            rows_out = []
            for r_id, text in row_lines.items():
                key = next((f"A{i}" for i in range(8) if f"A{i} " in text), f"A{r_id}")
                rows_out.append({"__row_idx__": r_id, "code": f"{key} {pad}", "amount": row_table[key]})
            delay = 0.002 if 0 not in row_lines else 0.015
            return {"rows": rows_out}, delay
        if "Ground every claim" in system:
            return {k: {"label": "E1", "attribution": True} for k in props}, 0.002
        return {"org": "@1|Acme Corp", "items": "@rows"}, 0.002

    coord, durable_status, durable_res = _run_durable_workflow(
        monkeypatch,
        schema=schema,
        source=source,
        request=request,
        chunks=4,
        script_fn=_script_row_blocks,
        counter_factory=_RowBlockWordCounter,
    )
    assert durable_status == {"status": {"complete": True, "failure": None}}
    assert durable_res is not None
    durable_calls_meta = {}
    for key, unit in coord.units.items():
        req_body = deepcopy(unit["input"]["request"]["body"]["httpRequest"])
        req_body.pop("priority", None)
        durable_calls_meta[key] = {
            "role": unit["descriptor"]["role"],
            "priority": coord.priorities_by_key[key],
            "httpRequest": req_body,
        }

    batch0_fail_done["flag"] = False
    monkeypatch.setattr(
        retained,
        "saved_record",
        lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("Local path must not invoke retained DB")),
    )
    local_http_seen: list[dict] = []
    local_counter = _install_http_mock(
        monkeypatch, local_http_seen, script_fn=_script_row_blocks, counter=_RowBlockWordCounter()
    )
    local_chat = llm.OpenAIChat(url=coord.model_url, model="fake/extractor", timeout=30.0, max_tokens=8192)
    spy_sched = _RecordingScheduler(
        chunks=4,
        start_page=request.options.start_page,
        counters={"fields": local_counter, "reasoning": local_counter},
    )
    with tokens.counting("local-p3-rb"):
        local_res = run.dispatch(
            None,
            source,
            request,
            Router(fields=local_chat, reasoning=local_chat, scheduler=spy_sched),
            counter={"fields": local_counter, "reasoning": local_counter},
            chunks=4,
        )

    assert set(spy_sched.recorded_calls.keys()) == set(durable_calls_meta.keys())
    for key, d_meta in durable_calls_meta.items():
        l_meta = spy_sched.recorded_calls[key]
        assert l_meta["role"] == d_meta["role"]
        assert l_meta["priority"] == d_meta["priority"]
        assert l_meta["httpRequest"] == d_meta["httpRequest"]
    assert local_res["records"] == durable_res["records"] == [{
        "org": "Acme Corp",
        "items": [{"code": code, "amount": amt} for code, amt in row_vals],
    }]
    assert local_res["evidence"] == durable_res["evidence"]
    assert local_res["issues"] == durable_res["issues"]
    assert local_res["fingerprint"] == durable_res["fingerprint"]
    row_units = [
        u for u in coord.units.values()
        if "Extract rows for array" in u["input"]["request"]["body"]["httpRequest"]["messages"][0]["content"]
    ]
    assert len(row_units) >= 4  # >=2 planned batches + split halves on batch 0


def test_p3_multi_context_document_root_and_doc_fields_out_of_order(monkeypatch):
    """Phase 3A: bounded multi-context `document_root` + `_read_document_fields` out-of-order equivalence."""
    schema = {
        "recordDescription": "Multi-section report",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "doc_note", "name": "doc_note", "type": "string", "valueSource": "document"},
            {"id": "site", "name": "site", "type": "string"},
            {"id": "year", "name": "year", "type": "integer"},
        ],
    }
    pad_a = "alpha " * 2500
    pad_b = "beta " * 2500
    source = Evidence(
        run_id="run-p3-multictx",
        generation="g1",
        digest="d-ctx",
        source_name="multi.pdf",
        page_count=2,
        passages=(
            _make_passage("p1_s0", f"Notice: Polar Directive\nSite: North Ridge\n{pad_a}", page=1, index=0),
            _make_passage("p2_s0", f"Year: 1998\n{pad_b}", page=2, index=0),
        ),
    )
    request = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {
            "strategy": "article",
            "article": {
                "context": "bounded",
                "context_tokens": 8192,
                "grounding": "quoted",
                "document_overflow": "batches",
                "batches_version": 2,
            },
        },
    })

    def _script_multictx(body: dict) -> tuple[dict, float]:
        system = body["messages"][0]["content"]
        user = body["messages"][1]["content"]
        props = body["response_format"]["json_schema"]["schema"].get("properties") or {}
        if "Ground every claim" in system:
            ans = {}
            for k in props:
                ans[k] = {
                    "label": "E1",
                    "quote": "North Ridge" if ("North Ridge" in user and k == "C1") else "1998",
                    "attribution": True,
                }
            return ans, 0.002
        if "Resolve the relationships" in system:
            return {}, 0.002
        # Context 1 (p2_s0) finishes rapidly; Context 0 (p1_s0) stalls longer -> out-of-order completion!
        delay = 0.002 if "Year: 1998" in user else 0.04
        if "doc_note" in props:
            return {"doc_note": "Polar Directive" if "Polar Directive" in user else None}, delay
        return {
            "site": "North Ridge" if "North Ridge" in user else None,
            "year": 1998 if "Year: 1998" in user else None,
        }, delay

    # 1) Full durable vs local equivalence across multi-context document fields + document_root
    _coord, durable_res, _local_res, _spy = _assert_durable_vs_local_equivalent(
        monkeypatch,
        schema=schema,
        source=source,
        request=request,
        script_fn=_script_multictx,
        chunks=4,
        min_calls=4,  # >=2 contexts for document fields + >=2 contexts for document_root
    )
    assert durable_res["records"] == [{"doc_note": "Polar Directive", "site": "North Ridge", "year": 1998}]
    assert durable_res.get("document") == _local_res.get("document")

    # 2) Verify `_read_document_fields` / `document_values` does NOT mark `completed_fields` complete prematurely
    # when Context 1 commits out-of-order ahead of still-pending Context 0.
    from dataclasses import asdict
    from kei_exp.kie.extract import article as article_method
    from kei_exp.kie.extract.method import LimitedCounter
    from kei_exp.kie.extract.calls import Call
    from kei_exp.kie.extract.schema import Schema
    from tests.test_durable_extraction import Counter as DurableCounter, MemoryLease

    parsed_schema = Schema.model_validate(schema)
    counter = _LocalWordCounter()
    ctx_list = article_method.source_contexts(
        source.passages,
        parsed_schema,
        request.options.article,
        LimitedCounter(counter, 8192),
    )
    assert len(ctx_list) == 2

    lease = MemoryLease(schema)

    def _run_doc_values_round(planner: CapturePlanner, completed: set[str]):
        chat = llm.OpenAIChat(url="http://127.0.0.1:9999/v1/chat/completions", model="fake/extractor")
        router = Router(fields=chat, reasoning=chat, runtime=planner)
        return assembly.document_values(
            source,
            ctx_list,
            parsed_schema,
            router,
            counter=counter,
            method=request.options.article,
            completed_fields=completed,
            chunks=4,
        )

    completed_mid: set[str] = set()
    p1 = CapturePlanner(lease, {"fields": DurableCounter(), "reasoning": DurableCounter()})
    with pytest.raises(NeedsCall):
        _run_doc_values_round(p1, completed_mid)
    assert len(p1.pending) == 2  # both document-field contexts captured concurrently
    assert completed_mid == set()

    # Commit ONLY Context 1 (the second capture) out-of-order; Context 0 stays uncommitted!
    cap_ids = list(p1.pending)
    second_cap = cap_ids[1]
    u2 = next(u for u in lease.units.values() if u["id"] == second_cap)
    ans2, _ = _script_multictx(u2["input"]["request"]["body"]["httpRequest"])
    u2["checkpoint"] = {
        "output": {
            "parsed": ans2,
            "calls": [asdict(Call(stage="document", record=0, input_tokens=10, output_tokens=5,
                                  seconds=0.01, finish="stop", ok=True))],
        }
    }

    completed_after_one: set[str] = set()
    p2 = CapturePlanner(lease, {"fields": DurableCounter(), "reasoning": DurableCounter()})
    with pytest.raises(NeedsCall):
        _run_doc_values_round(p2, completed_after_one)
    assert completed_after_one == set(), "completed_fields must NOT update before Context 0 completes"

    first_cap = cap_ids[0]
    u1 = next(u for u in lease.units.values() if u["id"] == first_cap)
    ans1, _ = _script_multictx(u1["input"]["request"]["body"]["httpRequest"])
    u1["checkpoint"] = {
        "output": {
            "parsed": ans1,
            "calls": [asdict(Call(stage="document", record=0, input_tokens=10, output_tokens=5,
                                  seconds=0.01, finish="stop", ok=True))],
        }
    }

    completed_final: set[str] = set()
    p3 = CapturePlanner(lease, {"fields": DurableCounter(), "reasoning": DurableCounter()})
    vals, _conflicts, _calls, _issues = _run_doc_values_round(p3, completed_final)
    assert vals == {"doc_note": "Polar Directive"}
    assert completed_final == {"doc_note"}


def test_p3_ground_boolean_claims_unit_barrier_equivalence(monkeypatch):
    """Phase 3A: `_ground_boolean_claims` unit barrier + multi-unit fallback equivalence."""
    schema = {
        "recordDescription": "Checklist",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "flag_a", "name": "flag_a", "type": "boolean"},
            {"id": "flag_b", "name": "flag_b", "type": "boolean"},
        ],
    }
    p1 = _make_table_passage("p1_s0", 1, 0, [["Item", "Checked"], ["Title: Unit One", "Flag A: [x]"]])
    p2 = _make_table_passage("p2_s1", 2, 1, [["Item", "Checked"], ["Appendix", "Flag B: [ ]"]])
    pad_a = "unit_alpha " * 3500
    pad_b = "unit_beta " * 3500
    p1_txt = _make_passage("p1_s1", f"Header Note: Flag A checked true\n{pad_a}", page=1, index=1)
    p2_txt = _make_passage("p2_s0", f"Confirm Flag B false\n{pad_b}", page=2, index=0)
    source = Evidence(
        run_id="run-p3-bool",
        generation="g1",
        digest="d-bool",
        source_name="checkbox.pdf",
        page_count=2,
        passages=(p1, p1_txt, p2_txt, p2),
    )
    request = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {
            "strategy": "article",
            "article": {
                "context": "bounded",
                "context_tokens": 8192,
                "form_layout": "spatial",
                "grounding": "quoted",
            },
        },
    })

    def _script_bool(body: dict) -> tuple[dict, float]:
        system = body["messages"][0]["content"]
        user = body["messages"][1]["content"]
        props = body["response_format"]["json_schema"]["schema"].get("properties") or {}
        if "Ground every boolean/checkbox claim" in system:
            # Round 1 (Unit 0 = p1): only Flag A is supported; Flag B returns "NONE" so it retries in Unit 1 (p2).
            ans = {}
            for k, spec in props.items():
                allowed = [lbl for lbl in (spec.get("enum") or ()) if lbl != "NONE"]
                claim_line = next((ln for ln in user.splitlines() if ln.startswith(f"{k} (")), "")
                if "flag_a" in claim_line and "Flag A" in user and allowed:
                    ans[k] = allowed[0]
                elif "flag_b" in claim_line and "Flag B" in user and allowed:
                    ans[k] = allowed[0]
                else:
                    ans[k] = "NONE"
            return ans, 0.005
        if "Ground every claim" in system:
            return {
                k: {"label": "E1", "quote": "Unit One", "attribution": True}
                for k in props
            }, 0.002
        if "Resolve the relationships" in system:
            return {}, 0.002
        return {
            "title": "Unit One" if "Unit One" in user else None,
            "flag_a": True if "Flag A" in user else None,
            "flag_b": False if "Flag B" in user else None,
        }, 0.002

    coord, durable_res, _local_res, _spy = _assert_durable_vs_local_equivalent(
        monkeypatch,
        schema=schema,
        source=source,
        request=request,
        script_fn=_script_bool,
        chunks=4,
        min_calls=4,
    )
    assert durable_res["records"] == [{"title": "Unit One", "flag_a": True, "flag_b": False}]
    bool_units = [
        u for u in coord.units.values()
        if "Ground every boolean/checkbox claim" in u["input"]["request"]["body"]["httpRequest"]["messages"][0]["content"]
    ]
    assert len(bool_units) == 2  # Round 1 unit barrier kept Unit 1 out until Unit 0 returned NONE for flag_b


def test_p3_durable_pause_boundary_during_grounding_preserves_last_snapshot(monkeypatch):
    """Phase 3A: durable `PAUSE` (`Boundary`) during `ground_records` preserves Round 1 snapshot per `article.py:785`."""
    schema = {
        "recordDescription": "Table claims",
        "recordScope": "document",
        "schemaNodes": [
            {"id": f"field{i}", "name": f"field{i}", "type": "string"}
            for i in range(8)
        ],
    }
    tbl = _make_table_passage(
        "p1_s0", 1, 0,
        [["Field", "Val"], *[[f"F{i}", f"value{i}"] for i in range(8)]],
    )
    source = Evidence(
        run_id="run-p3-gboundary",
        generation="g1",
        digest="d-gb",
        source_name="grounding_pause.pdf",
        page_count=1,
        passages=(tbl,),
    )
    request = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"grounding": "quoted"}},
    })
    record_ans = {f"field{i}": f"value{i}" for i in range(8)}
    word_counter = _LocalWordCounter()

    # Round 1 quoted grounding produces 2 cell batches (C1..C4 and C5..C8):
    # - C1..C4 succeeds on cell labels (4 links retained on Round 1 NeedsCall before Round 2)
    # - C5..C8 returns "NONE" to force Round 2 (fallback table passage)
    round2_seen = {"flag": False}

    def _script_ground_pause(body: dict) -> tuple[dict, float]:
        system = body["messages"][0]["content"]
        user = body["messages"][1]["content"]
        props = body["response_format"]["json_schema"]["schema"].get("properties") or {}
        if "Ground every claim" in system:
            if "C1" in props:
                return {
                    k: {
                        "label": props[k]["properties"]["label"]["enum"][0],
                        "quote": "value",
                        "attribution": True,
                    }
                    for k in props
                }, 0.002
            # Detect Round 2 fallback (whole table passage offered only in Round 2 fallback, no Cell candidates)
            if "Cell p1_s0/" not in user:
                round2_seen["flag"] = True
            return {k: {"label": "NONE", "quote": "", "attribution": False} for k in props}, 0.02
        return record_ans, 0.002
        return record_ans, 0.002

    # 1) Durable execution: when Round 1 `retain` publishes the 4 Round-1 links (`article.py:788`),
    # switch `coord.intent = "PAUSE"` so Round 2 hits `Boundary` cleanly (`article.py:785` does NOT catch Boundary).
    def _on_publish_pause(coord_obj, saved):
        evidenced = [v for v in saved["values"] if v["evidence"]]
        if len(evidenced) == 4:
            coord_obj.intent = "PAUSE"

    coord, durable_status, _durable_res = _run_durable_workflow(
        monkeypatch,
        schema=schema,
        source=source,
        request=request,
        chunks=4,
        script_fn=_script_ground_pause,
        on_publish=_on_publish_pause,
    )
    assert not round2_seen["flag"], "Round 2 fallback grounding call must not execute after durable PAUSE"
    assert durable_status == {"status": {"complete": False, "failure": None}}
    assert coord.publications
    latest_values = list(coord.publications.values())[-1]["values"]
    assert {v["node"]["name"]: v["modelValue"] for v in latest_values} == record_ans
    assert sum(1 for v in latest_values if v["evidence"]) == 4

    # 2) Local execution: stop before Round 2 executes -> preserves identical record + 4 Round-1 links
    local_stop = {"flag": False}

    def _script_local_stop(body: dict) -> tuple[dict, float]:
        ans, delay = _script_ground_pause(body)
        system = body["messages"][0]["content"]
        props = body["response_format"]["json_schema"]["schema"].get("properties") or {}
        if "Ground every claim" in system and "C5" in props and not round2_seen["flag"]:
            local_stop["flag"] = True
        return ans, delay

    local_http_seen: list[dict] = []
    _install_http_mock(monkeypatch, local_http_seen, script_fn=_script_local_stop)
    monkeypatch.setattr(tokens, "counter_for", lambda *_a, **_k: word_counter)
    local_chat = llm.OpenAIChat(url=coord.model_url, model="fake/extractor", max_tokens=8192)
    with tokens.counting("local-p3-gpause"):
        local_res = run.dispatch(
            None,
            source,
            request,
            local_chat,
            counter={"fields": word_counter, "reasoning": word_counter},
            chunks=4,
            should_stop=lambda: local_stop["flag"],
        )

    assert not round2_seen["flag"], "Round 2 fallback grounding call must not execute after local stop"
    assert local_res["records"] == [record_ans]
    assert len(local_res["evidence"]) == 4
    assert local_res["completion"]["processing"] is False
