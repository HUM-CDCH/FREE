"""Unit tests for LocalCallScheduler, shared durable helpers, llm pooling, and pilot thread safety."""
from __future__ import annotations

import json
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests

from kei_exp.kie.extract import calls, durable, llm, run, tokens
from kei_exp.kie.extract.durable import (
    Boundary,
    CapturePlanner,
    NeedsCall,
    call_identity_key,
    call_priority,
    digest,
    planner_ahead,
    validate_call_budget,
)
from kei_exp.kie.extract.llm import OpenAIChat, Reply
from kei_exp.kie.extract.method import cooperative_stop, stop_requested
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.scheduler import LocalCallScheduler
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.source_batch import read_source_batch
from kei_exp.kie.passages import Evidence, Passage
from tests.helpers.extraction import CountingChat, WordCounter


def _passage(pid: str, text: str, *, page: int = 1, index: int = 0) -> Passage:
    return Passage(
        id=pid,
        page=page,
        index=index,
        text=text,
        label="Text",
        bbox_pt=(10.0, 10.0 + index * 20.0, 300.0, 28.0 + index * 20.0),
        extent="block",
    )


def _evidence(*passages_seq: Passage) -> Evidence:
    return Evidence(
        run_id="run-local-sched",
        generation="gen-1",
        digest="dig-1",
        source_name="doc.pdf",
        page_count=max((p.page for p in passages_seq), default=1),
        passages=tuple(passages_seq),
    )


def test_shared_durable_helpers_match_capture_planner_keys_priorities_budget_and_ahead():
    assert call_priority(None, 5) == 3
    assert call_priority(3, None) == 0
    assert call_priority(3, 3) == 0
    assert call_priority(3, 10) == 0
    assert call_priority(3, 11) == 1
    assert call_priority(1, 100) == 3

    ordinals_a: dict[str, int] = {}
    lock_a = threading.Lock()
    k0, scope0, ord0 = call_identity_key(
        ordinals_a, lock_a,
        stage="record", record=0, system="sys", user="usr", schema={"type": "object"},
        model="m", max_tokens=512, max_whitespace=None, unit=None, source_only=False,
    )
    k1, scope1, ord1 = call_identity_key(
        ordinals_a, lock_a,
        stage="record", record=0, system="sys", user="usr", schema={"type": "object"},
        model="m", max_tokens=512, max_whitespace=None, unit=None, source_only=False,
    )
    assert scope0 == scope1
    assert (ord0, ord1) == (0, 1)
    assert k0 != k1

    # Parity with CapturePlanner.complete
    captured_inputs = []

    class _Lease:
        attempt = "att-1"
        state = {
            "selection": {"id": "sel-1", "schemaTree": {"schemaNodes": []}},
            "source": {"generation": "g1"},
            "effective": {
                "options": {"start_page": 2},
                "models": {"fields": {"key": "instruct", "model": "m", "adapter": "instruct"}},
            },
        }

        def call(self, routine, *args):
            if routine == "historical_coverage":
                return {}
            if routine == "publish_plan":
                return {"digest": "pd"}
            if routine == "capture_unit":
                captured_inputs.append((args[1], args[2]))
                return {"id": "cap-1", "checkpoint": None, "input": None, "candidates": []}
            if routine == "finalize_input":
                return None
            raise AssertionError(routine)

    planner = CapturePlanner(_Lease())
    counter = WordCounter()
    chat = OpenAIChat(url="http://127.0.0.1:9999/v1/chat/completions", model="m")
    with pytest.raises(NeedsCall):
        planner.complete(
            chat, stage="record", record=0, system="sys", user="usr", schema={"type": "object"},
            max_tokens=512, counter=counter, page=10,
        )
    assert captured_inputs[0][0] == k0
    assert captured_inputs[0][1]["scope"] == scope0
    assert captured_inputs[0][1]["ordinal"] == ord0
    assert planner.pending["cap-1"] == k0
    assert planner.priorities["cap-1"] == call_priority(2, 10)

    # Budget validation parity
    with pytest.raises(ValueError, match="invalid required reply reserve"):
        validate_call_budget(counter, "sys", "usr", {"type": "object"}, 100, 200, chat)
    tiny_counter = WordCounter()
    tiny_counter.context_tokens = 10
    with pytest.raises(ValueError, match="exceed the served context"):
        validate_call_budget(tiny_counter, "sys", "usr", {"type": "object"}, 100, None, chat)

    # planner_ahead ordering parity
    pending = {"first": 1}
    with planner_ahead(pending):
        pending["urgent"] = 2
    assert list(pending) == ["urgent", "first"]


def test_local_call_scheduler_bounds_concurrency_per_role_propagates_context_and_wakes_on_first_completed():
    lock = threading.Lock()
    active = {"fields": 0, "reasoning": 0}
    peak = {"fields": 0, "reasoning": 0}
    seen_attempts: list[str | None] = []
    seen_stops: list[bool] = []
    completed_order: list[str] = []

    class SlowFastChat:
        model = "fake/model"

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            role = "fields" if user.startswith("F") else "reasoning"
            with lock:
                active[role] += 1
                peak[role] = max(peak[role], active[role])
                seen_attempts.append(tokens._attempt.get())
                seen_stops.append(stop_requested())
            try:
                # F0 is slow, F1 is fast; R0 is slow, R1 is fast
                time.sleep(0.12 if user.endswith("0") else 0.01)
                with lock:
                    completed_order.append(user)
                return Reply(text=json.dumps({"ok": user}), input_tokens=10, output_tokens=5, finish="stop", seconds=0.01)
            finally:
                with lock:
                    active[role] -= 1

    scheduler = LocalCallScheduler(chunks=2, start_page=1)
    router = Router(fields=SlowFastChat(), reasoning=SlowFastChat(), scheduler=scheduler)

    def workflow():
        results = {}
        waiting = False
        # Capture 3 fields calls + 3 reasoning calls in round 1; F3 depends on F1 finishing (FIRST_COMPLETED)
        for idx in range(3):
            try:
                res, _ = calls.complete(
                    router, stage="record", record=0, system="S", user=f"F{idx}",
                    schema={"type": "object"}, max_tokens=128, page=idx + 1,
                )
                results[f"F{idx}"] = res
            except NeedsCall:
                waiting = True
        for idx in range(3):
            try:
                res, _ = calls.complete(
                    router, stage="grounding", record=0, system="S", user=f"R{idx}",
                    schema={"type": "object"}, max_tokens=128, page=idx + 1,
                )
                results[f"R{idx}"] = res
            except NeedsCall:
                waiting = True
        if waiting:
            raise NeedsCall()
        # F1 unlocked follow-up must start as soon as F1 ends without waiting for slow F0 if possible
        followup, _ = calls.complete(
            router, stage="record", record=0, system="S", user="F_followup",
            schema={"type": "object"}, max_tokens=128,
        )
        results["followup"] = followup
        return results

    with tokens.counting("attempt-ctx"), cooperative_stop(lambda: False):
        out = scheduler.run(workflow)

    assert peak == {"fields": 2, "reasoning": 2}
    assert all(a == "attempt-ctx" for a in seen_attempts)
    assert all(s is False for s in seen_stops)
    assert out["followup"] == {"ok": "F_followup"}
    assert out["F0"] == {"ok": "F0"} and out["R2"] == {"ok": "R2"}


def test_captured_calls_fill_freed_slots_before_the_extraction_is_planned_again():
    rounds, lock, active, peak = [], threading.Lock(), [0], [0]

    class Chat:
        model = "fake/model"

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            with lock:
                active[0] += 1
                peak[0] = max(peak[0], active[0])
            time.sleep(0.01)
            with lock:
                active[0] -= 1
            return Reply(text=json.dumps({"ok": user}), input_tokens=10, output_tokens=5, finish="stop", seconds=0.01)

    scheduler = LocalCallScheduler(chunks=2)
    router = Router(fields=Chat(), reasoning=Chat(), scheduler=scheduler)

    def workflow():
        rounds.append(1)
        results = []
        for idx in range(12):
            try:
                results.append(calls.complete(router, stage="record", record=0, system="S", user=f"F{idx}",
                                              schema={"type": "object"}, max_tokens=128)[0])
            except NeedsCall:
                pass
        if len(results) < 12:
            raise NeedsCall()
        return results

    assert scheduler.run(workflow) == [{"ok": f"F{idx}"} for idx in range(12)]
    # The first plan, one once the queue is empty, one for the call then still running: never one per reply.
    assert peak == [2] and len(rounds) <= 3


def test_a_settled_stage_is_reused_with_its_calls_counted_and_a_refused_one_is_run_again():
    chat = CountingChat(lambda _system, user, _schema: {"ok": user})
    scheduler = LocalCallScheduler(chunks=1)
    router = Router(fields=chat, reasoning=chat, scheduler=scheduler)
    ran, replayed = [], []

    def ask(user):
        return calls.complete(router, stage="record", record=0, system="S", user=user, schema={"type": "object"},
                              max_tokens=128)[0]

    def workflow():
        def twice():
            ran.append(len(chat.calls))
            return [ask("same"), ask("same")]  # one request asked twice: two calls, told apart by their ordinal
        first = scheduler.settled("twice", twice)
        third = ask("same")
        replayed.append((scheduler._replayed_in_pass, sorted(scheduler._ordinals.values())))
        return first, third, ask("last")

    assert scheduler.run(workflow) == ([{"ok": "same"}] * 2, {"ok": "same"}, {"ok": "last"})
    assert len(chat.calls) == 4  # the third equal request is its own call, never one of the settled two
    assert ran == [0, 1, 2]  # run until both calls had replied, then taken back in each later round
    assert replayed == [(3, [3]), (3, [3])]

    scheduler._admission_disabled = True  # a cooperative stop: the stage's call is refused, not made
    assert scheduler.settled("refused", lambda: ask("never sent")) is None
    assert not scheduler._settled and not scheduler.has_cached_results


def test_a_scheduler_never_reuses_another_runs_grounding_or_proofs():
    doc = _evidence(_passage("p1_s0", "Site: Hill", page=1, index=0))
    req = run.ExtractRequest.model_validate({
        "schema": {"recordDescription": "Find record", "recordScope": "document",
                   "schemaNodes": [{"id": "site", "name": "site", "type": "string"}]},
        "options": {"strategy": "article", "article": {"grounding": "quoted"}},
    })
    counter = WordCounter()
    scheduler = LocalCallScheduler(chunks=2)
    for model, label in (("A", "E1"), ("B", "NONE")):
        chat = CountingChat(lambda system, *_: {"C1": {"label": label, "quote": "Hill", "attribution": True}}
                            if "Ground every claim" in system else {"site": "Hill"})
        chat.model = model
        result = run.dispatch(None, doc, req, Router(chat, chat, scheduler=scheduler),
                              counter={"fields": counter, "reasoning": counter}, chunks=2)
        assert len(chat.calls) == len(result["calls"]) == 2
        assert bool(result["evidence"]) == bool(result["quoted_support"]) == (model == "A")


def test_require_object_forwarded_only_to_scheduler_not_capture_planner():
    # Scheduler rejects non-object JSON when require_object=True
    scheduler = LocalCallScheduler(chunks=2)
    array_chat = CountingChat(lambda *_: [1, 2, 3])
    router = Router(fields=array_chat, reasoning=array_chat, scheduler=scheduler)

    parsed, attempt_calls = scheduler.run(
        lambda: calls.complete(
            router, stage="record", record=0, system="S", user="U",
            schema={"type": "object"}, max_tokens=128, require_object=True,
        )
    )
    assert parsed is None
    assert not attempt_calls[-1].ok
    assert "not a JSON object" in (attempt_calls[-1].error or "")

    # CapturePlanner.complete still does not receive require_object
    seen_kwargs = []

    class _StubRuntime:
        def complete(self, chat, **kwargs):
            seen_kwargs.append(kwargs)
            return {"a": 1}, []

    runtime_router = Router(fields=array_chat, reasoning=array_chat, runtime=_StubRuntime())
    calls.complete(
        runtime_router, stage="record", record=0, system="S", user="U",
        schema={"type": "object"}, max_tokens=128, require_object=True,
    )
    assert "require_object" not in seen_kwargs[0]


def test_local_call_scheduler_replays_cached_calls_under_should_stop_and_deadline_stop(monkeypatch):
    from kei_exp.kie.extract import retained, value_mark

    # Ensure retained DB calls are NEVER triggered when Router.runtime is None
    monkeypatch.setattr(retained, "saved_record", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("durable DB hit")))
    place_calls = []
    monkeypatch.setattr(value_mark, "place_links", lambda *a, **kw: place_calls.append(True) or {"spans": 0, "placed": 0, "scan": 0})

    # 1) Multi-grounding Article run where should_stop flips true after 1st grounding batch completes
    #    With 9 claims and quoted grounding (batch_size=4), there are 3 batches (4, 4, 1).
    #    At chunks=2, batches 1 & 2 run in parallel; batch 1 trips stop_flag -> batch 2 drains, batch 3 is NOT admitted.
    doc = _evidence(
        _passage(
            "p1_s0",
            "Site: Hill\nYear: 1827\nLeader: Ada\nCount: 4\nNote: Alpha\nCode: X1\nTag: Beta\nPort: Z9\nRank: 7",
            page=1,
            index=0,
        ),
    )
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
    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"grounding": "quoted", "grounding_overflow": "windows", "reading": "source_spans", "document_overflow": "batches", "batches_version": 2}},
    })
    stop_flag = False
    grounding_batches_done = 0
    batch3_called = False
    lock = threading.Lock()
    quotes = {
        "C1": "Hill", "C2": "1827", "C3": "Ada", "C4": "4",
        "C5": "Alpha", "C6": "X1", "C7": "Beta", "C8": "Z9", "C9": "7",
    }

    class _ScriptedChat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/extractor")

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal stop_flag, grounding_batches_done, batch3_called
            if "Ground every claim" in system:
                props = list((schema or {}).get("properties") or {})
                if len(props) == 1:
                    batch3_called = True
                time.sleep(0.05 if "C5" in props else 0.01)
                if "C1" in props:
                    with lock:
                        grounding_batches_done += 1
                        stop_flag = True
                ans = {k: {"label": "E1", "quote": quotes[k], "attribution": True} for k in props}
                return Reply(json.dumps(ans), len(system.split()) + len(user.split()) + 5, 10, "stop", 0.01)
            ans = {
                "site": "Hill", "year": 1827, "leader": "Ada", "count": 4,
                "note": "Alpha", "code": "X1", "tag": "Beta", "port": "Z9", "rank": 7,
            }
            return Reply(json.dumps(ans), len(system.split()) + len(user.split()) + 5, 10, "stop", 0.01)

    counter = WordCounter()
    res = run.dispatch(
        None, doc, req, _ScriptedChat(),
        counter={"fields": counter, "reasoning": counter},
        chunks=2,
        should_stop=lambda: stop_flag,
    )
    assert res["records"] == [{
        "site": "Hill", "year": 1827, "leader": "Ada", "count": 4,
        "note": "Alpha", "code": "X1", "tag": "Beta", "port": "Z9", "rank": 7,
    }]
    assert any(i["code"] == "deadline_partial" for i in res["issues"])
    assert not place_calls
    assert not batch3_called
    # Completed grounding batch links were preserved!
    assert len(res["evidence"]) >= 4

    # 2) source_batch.py:761, 886 replay vs admission under should_stop()
    sb_schema = Schema.model_validate({
        "recordDescription": "Doc",
        "recordScope": "document",
        "schemaNodes": [{"id": "site", "name": "site", "type": "string"}],
    })
    sb_doc = _evidence(_passage("p1_s0", "Site: Hill"))
    body_calls = 0

    class _SBChat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/extractor")

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal body_calls
            if "Resolve the relationships" in system:
                raise AssertionError("check_missing_text must not run after stop")
            body_calls += 1
            return Reply(json.dumps({"site": "@1|Hill"}), len(system.split()) + len(user.split()) + 5, 5, "stop", 0.01)

    sb_sched = LocalCallScheduler(chunks=2, should_stop=lambda: body_calls >= 1)
    sb_router = Router(fields=_SBChat(), reasoning=_SBChat(), scheduler=sb_sched)
    sb_root, _, _, sb_calls, sb_issues = sb_sched.run(
        lambda: read_source_batch(
            sb_doc,
            sb_schema,
            sb_router,
            {"fields": WordCounter(), "reasoning": WordCounter()},
            should_stop=sb_sched.wrap_should_stop(lambda: body_calls >= 1),
        )
    )
    assert sb_root == {"site": "Hill"}
    assert len(sb_calls) == 1
    assert any(i.code == "deadline_partial" for i in sb_issues)


@pytest.mark.parametrize("exc_factory", [
    lambda: TimeoutError("upstream timeout"),
    lambda: requests.HTTPError("502 Bad Gateway"),
])
def test_local_call_scheduler_drains_inflight_futures_and_reraises_provider_errors(exc_factory):
    # Multi-batch grounding executes 2 batches concurrently via NeedsCall in Round 2 (after root read).
    doc = _evidence(
        _passage("p1_s0", "Site: Hill\nYear: 1827\nLeader: Ada\nCount: 4\nNote: Alpha", page=1, index=0),
    )
    req = run.ExtractRequest.model_validate({
        "schema": {
            "recordDescription": "Find record",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "site", "name": "site", "type": "string"},
                {"id": "year", "name": "year", "type": "integer"},
                {"id": "leader", "name": "leader", "type": "string"},
                {"id": "count", "name": "count", "type": "integer"},
                {"id": "note", "name": "note", "type": "string"},
            ],
        },
        "options": {"strategy": "article", "article": {"grounding": "quoted", "grounding_overflow": "windows"}},
    })
    sibling_finished = threading.Event()
    grounding_call_num = 0
    lock = threading.Lock()

    class _ErrorAndSlowSibling(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/extractor")

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal grounding_call_num
            if "Ground every claim" in system:
                with lock:
                    grounding_call_num += 1
                    idx = grounding_call_num
                if idx == 1:
                    time.sleep(0.02)
                    raise exc_factory()
                time.sleep(0.10)
                sibling_finished.set()
                props = (schema or {}).get("properties") or {}
                return Reply(
                    json.dumps({k: {"label": "NONE", "quote": "", "attribution": False} for k in props}),
                    len(system.split()) + len(user.split()) + 5, 5, "stop", 0.1,
                )
            return Reply(
                json.dumps({"site": "Hill", "year": 1827, "leader": "Ada", "count": 4, "note": "Alpha"}),
                len(system.split()) + len(user.split()) + 5, 5, "stop", 0.01,
            )

    counter = WordCounter()
    with pytest.raises(type(exc_factory())):
        run.dispatch(
            None, doc, req, _ErrorAndSlowSibling(),
            counter={"fields": counter, "reasoning": counter},
            chunks=2,
        )
    assert sibling_finished.is_set(), "in-flight sibling must finish draining before re-raising"


def test_llm_thread_local_session_pooling_and_monkeypatch_preservation(monkeypatch):
    # 1) Unpatched requests.post uses thread-local requests.Session instances
    seen_sessions: dict[int, int] = {}
    lock = threading.Lock()

    def fake_session_post(self, url, **kwargs):
        with lock:
            seen_sessions[threading.get_ident()] = id(self)
        return SimpleNamespace(
            status_code=200,
            text="",
            raise_for_status=lambda: None,
            json=lambda: {"choices": [{"message": {"content": '{"a": 1}'}, "finish_reason": "stop"}], "usage": {}},
        )

    monkeypatch.setattr(requests.Session, "post", fake_session_post)
    # Reset thread local on test threads
    chat = OpenAIChat(url="http://server/v1/chat/completions", model="m")

    def worker(_):
        return chat.complete(system="S", user="U", schema={"type": "object"}).text

    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(worker, range(6)))
    assert results == ['{"a": 1}'] * 6
    assert len(set(seen_sessions.values())) >= 2

    # 2) Monkeypatched llm.requests.post is ALWAYS called instead of thread-local Session
    patched_calls = []
    monkeypatch.setattr(
        llm.requests,
        "post",
        lambda url, **kwargs: patched_calls.append(url) or SimpleNamespace(
            status_code=200,
            text="",
            raise_for_status=lambda: None,
            json=lambda: {"choices": [{"message": {"content": '{"a": 2}'}, "finish_reason": "stop"}], "usage": {}},
        ),
    )
    reply = chat.complete(system="S", user="U", schema={"type": "object"})
    assert reply.text == '{"a": 2}'
    assert patched_calls == ["http://server/v1/chat/completions"]


def test_article_chunks_1_vs_chunks_4_equivalence_with_out_of_order_latencies():
    doc = _evidence(
        _passage("p1_s0", "Site: Hill\nYear: 1827\nLeader: Ada\n" + ("filler " * 600), page=1, index=0),
        _passage("p2_s0", "Note: Copper\nCode: C9\nCount: 12\n" + ("filler " * 600), page=2, index=0),
    )
    req = run.ExtractRequest.model_validate({
        "schema": {
            "recordDescription": "Expedition",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "site", "name": "site", "type": "string"},
                {"id": "year", "name": "year", "type": "integer"},
                {"id": "leader", "name": "leader", "type": "string"},
                {"id": "note", "name": "note", "type": "string"},
                {"id": "count", "name": "count", "type": "integer"},
            ],
        },
        "options": {
            "strategy": "article",
            "article": {"context": "bounded", "context_tokens": 8192, "grounding": "quoted", "grounding_overflow": "windows"},
        },
    })

    class _OutOfOrderChat(OpenAIChat):
        def __init__(self, *, delayed: bool):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/extractor")
            self.delayed = delayed

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            if self.delayed:
                # Reverse latency so page 2 finishes before page 1
                time.sleep(0.06 if "Hill" in user else 0.01)
            if "Resolve the relationships" in system:
                ans = {}
            elif "Ground every claim" in system:
                props = (schema or {}).get("properties") or {}
                ans = {}
                for k in props:
                    if "Hill" in user:
                        q = {"C1": "Hill", "C2": "1827", "C3": "Ada"}.get(k)
                        ans[k] = {"label": "E1", "quote": q, "attribution": True} if q else {"label": "NONE", "quote": "", "attribution": False}
                    else:
                        q = {"C4": "Copper", "C5": "12"}.get(k)
                        ans[k] = {"label": "E1", "quote": q, "attribution": True} if q else {"label": "NONE", "quote": "", "attribution": False}
            else:
                if "Hill" in user:
                    ans = {"site": "Hill", "year": 1827, "leader": "Ada", "note": None, "count": None}
                else:
                    ans = {"site": None, "year": None, "leader": None, "note": "Copper", "count": 12}
            return Reply(json.dumps(ans), len(system.split()) + len(user.split()) + 5, 10, "stop", 0.01)

    c1 = WordCounter()
    c1.context_tokens = 8192
    res1 = run.dispatch(None, doc, req, _OutOfOrderChat(delayed=False), counter={"fields": c1, "reasoning": c1}, chunks=1)

    c4 = WordCounter()
    c4.context_tokens = 8192
    res4 = run.dispatch(None, doc, req, _OutOfOrderChat(delayed=True), counter={"fields": c4, "reasoning": c4}, chunks=4)

    assert res1["records"] == res4["records"]
    assert res1["evidence"] == res4["evidence"]
    assert res1["issues"] == res4["issues"]
    assert res1["fingerprint"] == res4["fingerprint"]
    assert [(c["stage"], c["ok"], c["input_tokens"]) for c in res1["calls"]] == [
        (c["stage"], c["ok"], c["input_tokens"]) for c in res4["calls"]
    ]


def test_infer_pilot_thread_safety_dedup_and_telemetry(tmp_path, monkeypatch):
    pilot_dir = Path(__file__).resolve().parents[3] / "tools" / "extractbench-pilot"
    if str(pilot_dir) not in sys.path:
        sys.path.insert(0, str(pilot_dir))
    import infer_pilot

    # 1) Local thread-safe tally + llm_seconds + thread-local Session
    thread_sessions: set[int] = set()
    sess_lock = threading.Lock()

    def fake_session_post(self, url, **kwargs):
        with sess_lock:
            thread_sessions.add(id(self))
        return SimpleNamespace(
            status_code=200,
            text="",
            raise_for_status=lambda: None,
            json=lambda: {
                "choices": [{"message": {"content": '{"k": "v"}'}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 4},
            },
        )

    monkeypatch.setattr(requests.Session, "post", fake_session_post)
    local_chat = infer_pilot.Local(url="http://127.0.0.1:9/v1/chat/completions", model="m")
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda _: local_chat.complete(system="S", user="U", schema=None), range(16)))
        assert len(local_chat.tally) == 16
        assert len(thread_sessions) >= 2
        assert local_chat.llm_seconds >= 0.0
    finally:
        local_chat.close()

    # 2) TimedTokenCounter thread-safety & replay deduplication
    class _InnerCounter:
        context_tokens = 32768
        _serving = b"srv"

        def request_tokens(self, s, u, schema=None):
            time.sleep(0.002)
            return len(s) + len(u)

        def identity(self):
            return {"source": "fake"}

    timed = infer_pilot.TimedTokenCounter(_InnerCounter())
    with ThreadPoolExecutor(max_workers=4) as pool:
        counts = list(pool.map(lambda i: timed.request_tokens("sys", f"user-{i % 3}", {"type": "object"}), range(18)))
    assert len(counts) == 18
    assert timed.tokenize_calls == 3
    assert timed.tokenize_cache_hits == 15

    # 3) run_case emits schema_canonical_sha256 & llm_call_seconds_sum
    doc_dir = tmp_path / "doc"
    doc_dir.mkdir()
    pdf_bytes = b"%PDF-1.4 test"
    (doc_dir / "input.pdf").write_bytes(pdf_bytes)
    raw_sch = {"type": "object", "properties": {"title": {"type": "string"}}}
    (doc_dir / "schema.json").write_text(json.dumps(raw_sch, indent=2), encoding="utf-8")
    parse_dir = tmp_path / "parse"
    parse_dir.mkdir()
    (parse_dir / "time.json").write_text(json.dumps({"seconds": 0.1, "incompletePages": [], "pages": 1}), encoding="utf-8")
    import hashlib
    fake_loaded = SimpleNamespace(
        manifest=SimpleNamespace(
            recipe={"source_sha256": hashlib.sha256(pdf_bytes).hexdigest(), "transcriber": "native", "model": None},
            page_count=1,
            tokens={},
        ),
        pages={1: SimpleNamespace(size_pt=(612.0, 792.0))},
    )
    monkeypatch.setattr(infer_pilot, "load_result", lambda *_a, **_k: fake_loaded)
    monkeypatch.setattr(infer_pilot, "project_evidence", lambda *_a, **_k: _evidence(_passage("p1_s0", "Title: Hello")))
    monkeypatch.setattr(
        infer_pilot.run,
        "dispatch",
        lambda *a, **kw: {
            "records": [{"title": "Hello"}],
            "evidence": [],
            "issues": [],
            "calls": [],
            "completion": {"processing": True},
            "complete": False,
        },
    )
    dest_dir = tmp_path / "out"
    info = infer_pilot.run_case(
        case_id="c1",
        doc_dir=doc_dir,
        parse_dir=parse_dir,
        dest_dir=dest_dir,
        adapter_name="constraints",
        strategy_override="article",
        chunks=2,
        chat_factory=lambda **kw: infer_pilot.Local(**kw),
        counter_factory=lambda _c: _InnerCounter(),
    )
    assert info["schema_canonical_sha256"] == info["schema_sha256"]
    assert "llm_call_seconds_sum" in info
    assert info["concurrency"] == 2


@pytest.mark.parametrize("last_supported", [True, False])
def test_a_verification_call_never_made_does_not_drop_the_replies_after_it(last_supported):
    """The largest requests run first, so at the deadline the first claims in reading order can be the ones not asked."""
    names = [f"field{i}" for i in range(9)]  # quoted grounding asks four claims a call: 0-3, 4-7 and 8
    values = {name: f"short{i}" if i < 4 else " ".join(f"long{i}w{n}" for n in range(40)) for i, name in enumerate(names)}
    doc = _evidence(_passage("p1_s0", "\n".join(f"{name}: {value}" for name, value in values.items()), page=1, index=0))
    req = run.ExtractRequest.model_validate({
        "schema": {"recordDescription": "Find record", "recordScope": "document",
                   "schemaNodes": [{"id": name, "name": name, "type": "string"} for name in names]},
        "options": {"strategy": "article", "article": {"grounding": "quoted"}},
    })
    asked, stopped = [], threading.Event()

    def reply(system, _user, spec):
        if "Ground every claim" not in system:
            return values
        claims = list(spec["properties"])
        asked.append(claims)
        stopped.set()
        if not last_supported and claims == ["C9"]:
            return {"C9": {"label": "NONE", "attribution": False, "quote": ""}}
        return {claim: {"label": "E1", "quote": values[names[int(claim[1:]) - 1]], "attribution": True} for claim in claims}

    counter = WordCounter()
    result = run.dispatch(None, doc, req, CountingChat(reply), counter={"fields": counter, "reasoning": counter}, chunks=2,
                          should_stop=stopped.is_set)

    assert sorted(asked) == [["C5", "C6", "C7", "C8"], ["C9"]]
    assert result["records"] == [values]
    expected = names[4:] if last_supported else names[4:8]
    assert sorted(link["path"][2] for link in result["evidence"]) == expected
    assert sorted(proof["path"][2] for proof in result["quoted_support"]) == expected
    assert [call["stage"] for call in result["calls"]] == ["record", "grounding", "grounding"]
    for side in ("input", "output"):
        assert result["tokens"][side] == sum(call[f"{side}_tokens"] for call in result["calls"])
    assert result["grounding"]["supported"] == len(expected)
    assert result["grounding"]["unsupported"] == int(not last_supported)
    assert result["grounding"]["not_completed"] == 4
    assert result["grounding"]["reasons"] == {"deadline_partial": 4}
    assert [issue["code"] for issue in result["issues"]] == ["deadline_partial"]
    assert result["completion"]["processing"] is False


def test_local_scheduler_admitted_grounding_workers_complete_despite_sibling_should_stop():
    """Admitted grounding batches in the same round must finish even if a sibling sets should_stop() before
    the other worker enters _DeadlineChat.complete() (ARM64 thread scheduling TOCTOU regression)."""
    from kei_exp.kie.extract import run
    from kei_exp.pagefile import PageTable, TableCell

    schema = {
        "recordDescription": "Table claims",
        "recordScope": "document",
        "schemaNodes": [{"id": f"field{i}", "name": f"field{i}", "type": "string"} for i in range(8)],
    }
    rows_txt = ["Field | Val"] + [f"F{i} | value{i}" for i in range(8)]
    raw_text = "\n".join(rows_txt)
    cells = []
    offset = 0
    for r, line in enumerate(rows_txt):
        c0_txt, c1_txt = line.split(" | ")
        role = "column_header" if r == 0 else None
        cells.append(TableCell(
            cell_id=f"r{r}_c0", row=r, column=0, rowspan=1, colspan=1, role=role,
            text=c0_txt, start=offset, end=offset + len(c0_txt), bbox_pt=(0.0, r * 20.0, 200.0, (r + 1) * 20.0),
        ))
        c1_start = offset + len(c0_txt) + 3
        cells.append(TableCell(
            cell_id=f"r{r}_c1", row=r, column=1, rowspan=1, colspan=1, role=role,
            text=c1_txt, start=c1_start, end=c1_start + len(c1_txt), bbox_pt=(200.0, r * 20.0, 500.0, (r + 1) * 20.0),
        ))
        offset += len(line) + 1
    tbl = Passage(
        id="p1_s0", page=1, index=0, label="Table", text=raw_text,
        bbox_pt=(0.0, 0.0, 500.0, 200.0), extent="block",
        table=PageTable(rows=9, columns=2, cells=cells, producer="docling"),
    )
    doc = _evidence(tbl)
    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"grounding": "quoted"}},
    })

    stop_flag = False
    b2_tripped_stop = threading.Event()
    round2_seen = False

    class _RaceChat(CountingChat, OpenAIChat):
        def __init__(self):
            def _script(system, user, spec):
                nonlocal stop_flag, round2_seen
                if "Ground every claim" in system:
                    props = spec.get("properties") or {}
                    if "C1" in props:
                        # Force B1 (C1..C4) to wait until B2 (C5..C8) has already set stop_flag=True
                        b2_tripped_stop.wait(timeout=2.0)
                        return {
                            k: {"label": props[k]["properties"]["label"]["enum"][0], "quote": "value", "attribution": True}
                            for k in props
                        }
                    if "Cell p1_s0/" not in user:
                        round2_seen = True
                    stop_flag = True
                    b2_tripped_stop.set()
                    time.sleep(0.03)
                    return {k: {"label": "NONE", "quote": "", "attribution": False} for k in props}
                return {f"field{i}": f"value{i}" for i in range(8)}

            CountingChat.__init__(self, _script)

    counter = WordCounter()
    counter.context_tokens = 16384
    res = run.dispatch(
        None, doc, req, _RaceChat(),
        counter={"fields": counter, "reasoning": counter},
        chunks=4,
        should_stop=lambda: stop_flag,
    )
    assert not round2_seen
    assert len(res["evidence"]) == 4
    assert any(i["code"] == "deadline_partial" for i in res["issues"])
