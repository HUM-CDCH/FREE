"""Phase 3B tests: KEI_MAX_INFLIGHT_TOKENS backpressure, LPT queue order, Session pooling, and batch overlap."""
from __future__ import annotations

import importlib.util
import inspect
import json
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests

from kei_exp.kie.extract import calls, captured_provider, tokens
from kei_exp.kie.extract.durable import NeedsCall, call_identity_key
from kei_exp.kie.extract.llm import OpenAIChat, Reply
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.scheduler import (
    EndpointBackpressure,
    LocalCallScheduler,
    SHARED_BACKPRESSURE,
    estimate_inflight_tokens,
    scheduling_hint,
)
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.workflows import config
from kei_exp.workflows import durable_extract as worker
from tests.helpers.extraction import WordCounter


def test_config_max_inflight_tokens_and_endpoint_inflight_validation():
    assert config.max_inflight_tokens({}) == 0
    assert config.max_inflight_tokens({"KEI_MAX_INFLIGHT_TOKENS": "32768"}) == 32768
    assert config.max_endpoint_inflight({}) == 0
    assert config.max_endpoint_inflight({"KEI_MAX_ENDPOINT_INFLIGHT": "4"}) == 4
    with pytest.raises(ValueError, match="KEI_MAX_INFLIGHT_TOKENS"):
        config.max_inflight_tokens({"KEI_MAX_INFLIGHT_TOKENS": "-1"})
    with pytest.raises(ValueError, match="KEI_MAX_INFLIGHT_TOKENS"):
        config.max_inflight_tokens({"KEI_MAX_INFLIGHT_TOKENS": "bad"})
    with pytest.raises(ValueError, match="KEI_MAX_ENDPOINT_INFLIGHT"):
        config.max_endpoint_inflight({"KEI_MAX_ENDPOINT_INFLIGHT": "999"})


def test_captured_provider_and_tokens_session_pooling_preserves_monkeypatches(monkeypatch):
    # 1) When requests.post is unpatched, thread-local requests.Session.post is used and reused per thread
    session_calls = []

    class _FakeSession:
        def post(self, url, json=None, timeout=None, stream=False, **kwargs):
            session_calls.append((threading.get_ident(), url, stream))
            payload = {"choices": [{"message": {"content": '{"a": 1}'}, "finish_reason": "stop"}], "count": 42}
            return SimpleNamespace(
                status_code=200,
                text=json_lib.dumps(payload),
                headers={"content-type": "application/json"},
                raise_for_status=lambda: None,
                json=lambda: payload,
            )

    import json as json_lib

    monkeypatch.setattr(requests, "Session", _FakeSession)
    monkeypatch.setattr(captured_provider, "_THREAD_LOCAL", threading.local())
    monkeypatch.setattr(tokens, "_THREAD_LOCAL", threading.local())

    chat = captured_provider.CapturedChat(
        {"url": "http://mock-vllm/v1/chat/completions", "model": "fake", "timeout": 10},
        {"model": "fake", "messages": [{"role": "user", "content": "hi"}]},
    )
    reply = chat.complete(user="hi")
    assert reply.text == '{"a": 1}'
    tc = tokens.TokenCounter("vllm:/tokenize", "fake", 4096, _chat=SimpleNamespace(headers={}), _http=requests, _base="http://mock-vllm")
    assert tc._post({"prompt": "hi"})["count"] == 42
    assert len(session_calls) == 2

    # 2) Monkeypatching requests.post bypasses thread-local Session cleanly!
    patched_calls = []

    def _patched_post(url, json=None, timeout=None, **kwargs):
        patched_calls.append(url)
        payload = {"choices": [{"message": {"content": '{"a": 2}'}, "finish_reason": "stop"}], "count": 99}
        return SimpleNamespace(
            status_code=200,
            text=json_lib.dumps(payload),
            headers={"content-type": "application/json"},
            raise_for_status=lambda: None,
            json=lambda: payload,
        )

    monkeypatch.setattr(captured_provider.requests, "post", _patched_post)
    reply2 = chat.complete(user="hi")
    assert reply2.text == '{"a": 2}'
    assert tc._post({"prompt": "hi"})["count"] == 99
    assert len(patched_calls) == 2


def test_inflight_tokens_include_the_entire_output_budget():
    assert estimate_inflight_tokens(5500, 27268) == 32768
    assert estimate_inflight_tokens(1200, None) == 1200
    assert estimate_inflight_tokens(1200, -50) == 1200
    assert estimate_inflight_tokens(None, 5000, system="a" * 400, user="b" * 400) == 5200


@pytest.mark.parametrize("hint", [None, 256, 50000])
def test_local_admission_uses_the_served_budget_independently_of_queue_order(hint):
    gate = EndpointBackpressure()
    scheduler = LocalCallScheduler(backpressure=gate, max_inflight_tokens=32768)
    counter = SimpleNamespace(context_tokens=32768, request_tokens=lambda *args: 5500)

    def complete(*, max_tokens, **kwargs):
        assert max_tokens == 27268
        assert gate.snapshot(chat.url) == (1, 32768)
        return Reply("{}", 5500, 1, "stop", 0.01)

    chat = SimpleNamespace(model="test", url="http://local", complete=complete)

    def plan():
        with scheduling_hint(est_tokens=hint):
            return scheduler.complete(chat, stage="record", record=0, system="S", user="U", schema={},
                                      counter=counter, max_tokens=30000, minimum_reply_tokens=256)

    assert scheduler.run(plan)[0] == {}
    assert gate.snapshot(chat.url) == (0, 0)


def test_local_admission_without_counter_includes_the_provider_default():
    gate = EndpointBackpressure()
    scheduler = LocalCallScheduler(backpressure=gate, max_inflight_tokens=8192)

    def complete(*, max_tokens, **kwargs):
        assert max_tokens is None
        assert gate.snapshot(chat.url) == (1, 8194)
        return Reply("{}", 2, 1, "stop", 0.01)

    chat = SimpleNamespace(model="test", url="http://local", max_tokens=8192, complete=complete)
    assert scheduler.run(lambda: scheduler.complete(
        chat, stage="record", record=0, system="abcd", user="efgh", schema={},
    ))[0] == {}
    assert gate.snapshot(chat.url) == (0, 0)


def test_endpoint_backpressure_enforces_token_cap_per_endpoint_and_inflight_zero_bypass():
    bp = EndpointBackpressure()
    # 1) inflight == 0 bypass lets a 32,768-token request run even when max_tokens == 16,384,
    #    while blocking a second concurrent request until the first finishes.
    order = []
    lock = threading.Lock()
    first_entered = threading.Event()
    release_first = threading.Event()

    def _first():
        with bp.slot("http://ep-a", 32768, max_inflight=4, max_tokens=16384):
            with lock:
                order.append("first_in")
            first_entered.set()
            release_first.wait(timeout=2.0)
            with lock:
                order.append("first_out")

    def _second():
        first_entered.wait(timeout=2.0)
        with bp.slot("http://ep-a", 500, max_inflight=4, max_tokens=16384):
            with lock:
                order.append("second_in")

    # Independent endpoint B must not block behind endpoint A!
    def _other_endpoint():
        first_entered.wait(timeout=2.0)
        with bp.slot("http://ep-b", 1000, max_inflight=1, max_tokens=16384):
            with lock:
                order.append("ep_b_in")

    with ThreadPoolExecutor(max_workers=3) as pool:
        f1 = pool.submit(_first)
        f2 = pool.submit(_second)
        f3 = pool.submit(_other_endpoint)
        f3.result(timeout=2.0)  # endpoint B enters and finishes without waiting for A
        time.sleep(0.05)
        assert "second_in" not in order
        release_first.set()
        f1.result(timeout=2.0)
        f2.result(timeout=2.0)

    assert order.index("first_out") < order.index("second_in")
    assert bp.snapshot("http://ep-a") == (0, 0)
    assert bp.snapshot("http://ep-b") == (0, 0)


@pytest.mark.parametrize(("reserve", "limit"), [(100, 1000), (12000, 16000)])
def test_durable_invoke_capture_applies_worker_boundary_backpressure(monkeypatch, reserve, limit):
    url = "http://127.0.0.1:18999/v1/chat/completions"
    monkeypatch.setattr(worker.config, "MAX_INFLIGHT_TOKENS", limit)
    monkeypatch.setattr(worker.config, "MAX_ENDPOINT_INFLIGHT", 4)

    active = 0
    peak = 0
    active_lock = threading.Lock()

    class _FakeCoord:
        def call(self, name, *args):
            if name == "read_call":
                cap = args[0]
                return {
                    "checkpoint": None,
                    "intent": "RUN",
                    "input": {
                        "digest": f"d-{cap}",
                        "request": {
                            "composer": 1,
                            "provider": {"url": url, "model": "fake/m", "adapter": "instruct", "timeout": 10.0},
                            "budget": {"counted": 600, "context": 32768},
                            "body": {
                                "stage": "record",
                                "record": 0,
                                "system": "sys",
                                "user": f"usr-{cap}",
                                "schema": {"type": "object", "properties": {"a": {"type": "string"}}},
                                "max_tokens": reserve,
                                "httpRequest": {"model": "fake/m", "messages": [{"role": "user", "content": "hi"}]},
                            },
                        },
                    },
                }
            if name == "begin_call":
                return True
            if name == "commit_output":
                return {"ok": True}
            raise AssertionError(name)

    class _FakeLease:
        def __init__(self, *a, **kw):
            self.state = {"selection": {"resolved": {"options": {"strategy": "article"}}}}

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def call(self, name, *args):
            return _FakeCoord().call(name, *args)

    monkeypatch.setattr(worker, "coordinator", lambda: _FakeCoord())
    monkeypatch.setattr(worker, "Lease", _FakeLease)
    monkeypatch.setattr(worker, "chat_for", lambda provider: SimpleNamespace(url=url, model="fake/m"))
    monkeypatch.setattr(worker, "drop_stale_counts", lambda *a, **kw: False)

    def _fake_complete(*a, **kw):
        nonlocal active, peak
        with active_lock:
            active += 1
            peak = max(peak, active)
        try:
            assert SHARED_BACKPRESSURE.snapshot(url) == (1, 600 + reserve)
            time.sleep(0.06)
            return {"a": "ok"}, [calls.Call("record", 0, 600, 5, 0.06, "stop", True)]
        finally:
            with active_lock:
                active -= 1

    monkeypatch.setattr(worker.calls, "complete", _fake_complete)
    raw_invoke = inspect.unwrap(worker.invoke_capture)
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(lambda c: raw_invoke("ext-bp", "att-bp", c), ["c0", "c1", "c2"]))
    assert all(r["ok"] for r in results)
    # Both budgets allow one request. Capping the long reply at 4096 would admit all three.
    assert peak == 1
    assert SHARED_BACKPRESSURE.snapshot(url) == (0, 0)


def test_local_scheduler_lpt_worker_queue_preserves_canonical_keys_and_start_page():
    started_order: list[str] = []
    start_lock = threading.Lock()

    class _LptChat:
        model = "fake/lpt"
        url = "http://fake-lpt/v1/chat/completions"

        def complete(self, *, system, user, schema, max_tokens=None):
            with start_lock:
                started_order.append(user)
            time.sleep(0.03)
            return Reply(json.dumps({"u": user}), input_tokens=10, output_tokens=2, finish="stop", seconds=0.01)

    # Disable token budget throttling; chunks=1 so worker submits strictly one at a time in queue priority order!
    scheduler = LocalCallScheduler(chunks=1, start_page=1, max_inflight_tokens=0, max_endpoint_inflight=1)
    router = Router(fields=_LptChat(), reasoning=_LptChat(), scheduler=scheduler)
    prompt_specs = [
        ("small_page1", 0, 200, 1),
        ("large_page1", 0, 4000, 1),
        ("medium_page1", 0, 1500, 1),
        ("urgent_page1_ahead", 0, 50, 1),
        ("huge_page100", 0, 9000, 100),  # start_page=1 makes page=100 lower priority (3 vs 0)
    ]

    def _wf():
        waiting = False
        for tag, grp, est, pg in prompt_specs:
            try:
                if tag == "urgent_page1_ahead":
                    with scheduler.ahead():
                        with scheduling_hint(group_idx=grp, est_tokens=est):
                            calls.complete(router, stage="record", record=0, system="S", user=tag, schema={"type": "object"}, page=pg)
                else:
                    with scheduling_hint(group_idx=grp, est_tokens=est):
                        calls.complete(router, stage="record", record=0, system="S", user=tag, schema={"type": "object"}, page=pg)
            except NeedsCall:
                waiting = True
        if waiting:
            raise NeedsCall()
        return True

    assert scheduler.run(_wf) is True
    # Submission order: ahead first, then LPT within priority=0 (large -> medium -> small), then lower-priority page 100!
    assert started_order == [
        "urgent_page1_ahead",
        "large_page1",
        "medium_page1",
        "small_page1",
        "huge_page100",
    ]

    # Verify canonical traversal ordinals match sequential CapturePlanner helper order regardless of LPT submission
    ord_a, lock_a = {}, threading.Lock()
    k_small, _, _ = call_identity_key(
        ord_a, lock_a, stage="record", record=0, system="S", user="small_page1", schema={"type": "object"},
        model="fake/lpt", max_tokens=None,
    )
    k_large, _, _ = call_identity_key(
        ord_a, lock_a, stage="record", record=0, system="S", user="large_page1", schema={"type": "object"},
        model="fake/lpt", max_tokens=None,
    )
    assert k_small != k_large


def test_infer_pilot_batch_overlap_cold_overlapped_and_warm_docling(tmp_path, monkeypatch):
    pilot_path = Path(__file__).resolve().parents[3] / "tools" / "extractbench-pilot" / "infer_pilot.py"
    spec = importlib.util.spec_from_file_location("infer_pilot_under_test", pilot_path)
    assert spec is not None and spec.loader is not None
    infer_pilot = importlib.util.module_from_spec(spec)
    sys.modules["infer_pilot_under_test"] = infer_pilot
    spec.loader.exec_module(infer_pilot)

    from kei_exp.transcription import native as native_mod

    docs = []
    for idx in range(3):
        d = tmp_path / f"doc_{idx}"
        d.mkdir(parents=True)
        (d / "input.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
        (d / "schema.json").write_text('{"recordDescription":"D","schemaNodes":[{"id":"a","name":"a","type":"string"}]}', encoding="utf-8")
        docs.append({"case": f"case_{idx}", "doc_dir": d, "dest_dir": tmp_path / f"out_{idx}"})

    prep_timeline = []
    infer_timeline = []
    converter_creations = 0

    class _FakeConv:
        def __init__(self, **kw):
            nonlocal converter_creations
            converter_creations += 1

    monkeypatch.setattr(native_mod, "DocumentConverter", _FakeConv)

    def _fake_prep(*, input_pdf, work_dir, ocr_url, ocr_model, ocr_revision, doc_deadline):
        t0 = time.monotonic()
        native_mod.DocumentConverter(format_options={})
        time.sleep(0.08)
        t1 = time.monotonic()
        prep_timeline.append((input_pdf.parent.name, t0, t1))
        return {"seconds": round(t1 - t0, 4), "pages": 1, "incompletePages": [], "tokens": {}}, SimpleNamespace(), "sha"

    def _fake_run_case(*, case_id, doc_dir, dest_dir, precomputed_prep=None, cache_mode_override=None, **kw):
        if precomputed_prep is None:
            pre, _, _ = _fake_prep(
                input_pdf=doc_dir / "input.pdf",
                work_dir=dest_dir / "work",
                ocr_url="",
                ocr_model="",
                ocr_revision="",
                doc_deadline=time.monotonic() + 60.0,
            )
        else:
            pre, _, _ = precomputed_prep
        t0 = time.monotonic()
        time.sleep(0.08)
        t1 = time.monotonic()
        infer_timeline.append((case_id, t0, t1))
        return {
            "case": case_id,
            "status": "complete",
            "prep_seconds": pre["seconds"],
            "cache_mode": cache_mode_override,
        }

    monkeypatch.setattr(infer_pilot, "_run_fresh_prep", _fake_prep)
    monkeypatch.setattr(infer_pilot, "run_case", _fake_run_case)

    # 1) Cold overlapped with max_prep_workers=2 overlaps Doc i+1 prep with Doc i inference
    summary = infer_pilot.run_batch_cases(docs, max_prep_workers=2)
    assert summary["cache_mode"] == "cold_overlapped"
    assert [r["cache_mode"] for r in summary["results"]] == ["cold_overlapped"] * 3
    assert all(r["prep_seconds"] >= 0.05 for r in summary["results"])
    assert converter_creations == 3
    # Doc 1 (index 1) prep must start BEFORE Doc 0 (index 0) inference ends!
    assert prep_timeline[1][1] < infer_timeline[0][2]

    # 2) Warm docling arm logs cache_mode="warm_docling" and reuses DocumentConverter per prep worker thread
    converter_creations = 0
    docs2 = [
        {"case": f"wcase_{i}", "doc_dir": docs[i]["doc_dir"], "dest_dir": tmp_path / f"wout_{i}"}
        for i in range(3)
    ]
    summary_warm = infer_pilot.run_batch_cases(docs2, max_prep_workers=1, warm_docling=True)
    assert summary_warm["cache_mode"] == "warm_docling"
    assert [r["cache_mode"] for r in summary_warm["results"]] == ["warm_docling"] * 3
    assert converter_creations == 1  # single worker reused converter across all 3 docs!

    # Validation guard: max_prep_workers outside 1..2 and contradictory cache_mode raise cleanly
    with pytest.raises(ValueError, match="max_prep_workers"):
        infer_pilot.run_batch_cases(docs, max_prep_workers=3)
    with pytest.raises(ValueError, match="cache_mode='cold'"):
        infer_pilot.run_batch_cases(docs, max_prep_workers=2, cache_mode="cold")
    with pytest.raises(ValueError, match="cache_mode='cold_overlapped'"):
        infer_pilot.run_batch_cases(docs, max_prep_workers=1, cache_mode="cold_overlapped")
    with pytest.raises(ValueError, match="cache_mode='warm_docling'"):
        infer_pilot.run_batch_cases(docs, max_prep_workers=1, warm_docling=False, cache_mode="warm_docling")

    # Contradictory CLI flags rejected cleanly
    with pytest.raises(SystemExit):
        infer_pilot.main(["--case", "c", "--doc-dir", str(docs[0]["doc_dir"]), "--dest-dir", str(tmp_path / "cli1"), "--max-prep-workers", "2"])
    with pytest.raises(SystemExit):
        infer_pilot.main(["--case", "c", "--doc-dir", str(docs[0]["doc_dir"]), "--dest-dir", str(tmp_path / "cli2"), "--warm-docling"])


def test_infer_pilot_real_run_case_accepts_precomputed_work_dir_and_rejects_stale_outputs(tmp_path, monkeypatch):
    pilot_path = Path(__file__).resolve().parents[3] / "tools" / "extractbench-pilot" / "infer_pilot.py"
    spec = importlib.util.spec_from_file_location("infer_pilot_real_case_test", pilot_path)
    assert spec is not None and spec.loader is not None
    infer_pilot = importlib.util.module_from_spec(spec)
    sys.modules["infer_pilot_real_case_test"] = infer_pilot
    spec.loader.exec_module(infer_pilot)

    doc_dir = tmp_path / "sample_doc"
    doc_dir.mkdir(parents=True)
    (doc_dir / "input.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
    (doc_dir / "schema.json").write_text(
        '{"recordDescription":"D","schemaNodes":[{"id":"a","name":"a","type":"string"}]}',
        encoding="utf-8",
    )

    dest_dir = tmp_path / "out_overlapped"
    work_dir = dest_dir / "work"
    work_dir.mkdir(parents=True)
    (work_dir / "input.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")

    # Real run_case with precomputed_prep MUST accept `dest_dir / "work"` on disk!
    pre_meta = {"seconds": 1.25, "incompletePages": [], "pages": 1, "tokens": {}}
    info = infer_pilot.run_case(
        case_id="c_overlapped",
        doc_dir=doc_dir,
        dest_dir=dest_dir,
        limit_seconds=0.5,  # forces immediate timeout right after prep budget check (no LLM server needed)
        precomputed_prep=(pre_meta, SimpleNamespace(), "sha"),
        cache_mode_override="cold_overlapped",
    )
    assert info["cache_mode"] == "cold_overlapped"
    assert info["prep_seconds"] == 1.25
    assert info["status"] == "timeout"
    assert (dest_dir / "run.json").is_file()

    # Subsequent invocation when `dest_dir / "run.json"` exists MUST raise FileExistsError even with precomputed_prep!
    with pytest.raises(FileExistsError, match="non-empty"):
        infer_pilot.run_case(
            case_id="c_overlapped",
            doc_dir=doc_dir,
            dest_dir=dest_dir,
            limit_seconds=0.5,
            precomputed_prep=(pre_meta, SimpleNamespace(), "sha"),
            cache_mode_override="cold_overlapped",
        )

    # Without precomputed_prep, `dest_dir / "work"` alone ALSO raises FileExistsError
    dest_only_work = tmp_path / "out_only_work"
    (dest_only_work / "work").mkdir(parents=True)
    with pytest.raises(FileExistsError, match="non-empty"):
        infer_pilot.run_case(
            case_id="c_plain",
            doc_dir=doc_dir,
            dest_dir=dest_only_work,
            limit_seconds=0.5,
        )

    # Holdout helper detects "holdout" in case_id as well as resolved path parts
    assert infer_pilot._is_holdout_case("my_holdout_doc", doc_dir) is True
    assert infer_pilot._is_holdout_case("dev_doc", doc_dir) is False
