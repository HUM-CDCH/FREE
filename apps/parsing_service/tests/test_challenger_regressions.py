"""Gate 2 Challenger empirical probes and regression tests."""
from __future__ import annotations

import concurrent.futures
import importlib.util
import json
import random
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
import requests

from kei_exp.kie.extract import (
    article,
    assembly,
    calls,
    captured_provider,
    grounding,
    llm,
    retained,
    run,
    tokens,
)
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall, call_identity_key
from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat, Reply
from kei_exp.kie.extract.method import ArticleOptions, cooperative_stop
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.scheduler import (
    EndpointBackpressure,
    LocalCallScheduler,
    scheduling_hint,
)
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.source_batch import read_source_batch
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.kie.stages import ocr
from kei_exp.models import MODELS
from kei_exp.pagefile import PageTable, TableCell
from kei_exp.transcription.types import ArtworkNeedsContext, ConversionError, Execution, PageRecord, Transcription
from kei_exp.regions import Region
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


def _table_passage(pid: str, page: int, index: int, rows: list[list[str]]) -> Passage:
    cells: list[TableCell] = []
    lines: list[str] = []
    offset = 0
    for r, vals in enumerate(rows):
        role = "column_header" if r == 0 else "data"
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


def _evidence(*passages_seq: Passage) -> Evidence:
    return Evidence(
        run_id="run-challenger",
        generation="gen-c",
        digest="dig-c",
        source_name="challenger.pdf",
        page_count=max((p.page for p in passages_seq), default=1),
        passages=tuple(passages_seq),
    )


# ---------------------------------------------------------------------------
# 1. Concurrency & Race Probes (LocalCallScheduler, EndpointBackpressure, LPT)
# ---------------------------------------------------------------------------


def test_challenger_scheduler_chunks8_mixed_endpoints_tight_budget_32k_bypass_and_lpt():
    rng = random.Random(20261218)
    shared_url = "http://shared-vllm:8002/v1/chat/completions"
    bp = EndpointBackpressure()
    scheduler = LocalCallScheduler(
        chunks=8,
        start_page=1,
        max_inflight_tokens=4000,
        max_endpoint_inflight=8,
        backpressure=bp,
    )
    lock = threading.Lock()
    active_total = 0
    peak_total = 0
    saw_32k_solo = False
    saw_32k_overlap_violation = False

    class _MixedChat:
        model = "fake/qwen4"
        url = shared_url

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal active_total, peak_total, saw_32k_solo, saw_32k_overlap_violation
            is_32k = user.startswith("BIG32K:")
            with lock:
                active_total += 1
                peak_total = max(peak_total, active_total)
                if is_32k:
                    if active_total == 1:
                        saw_32k_solo = True
                    else:
                        saw_32k_overlap_violation = True
            try:
                delay = 0.04 if is_32k else rng.uniform(0.005, 0.03)
                time.sleep(delay)
                return Reply(
                    text=json.dumps({"tag": user[:16]}),
                    input_tokens=10,
                    output_tokens=4,
                    finish="stop",
                    seconds=delay,
                )
            finally:
                with lock:
                    active_total -= 1

    router = Router(fields=_MixedChat(), reasoning=_MixedChat(), scheduler=scheduler)

    specs = [
        ("record", f"F_{i}", 0, 500 + (i % 4) * 300) for i in range(10)
    ] + [
        ("grounding", f"R_{i}", 1, 600 + (i % 3) * 400) for i in range(10)
    ] + [
        ("record", "BIG32K:" + ("x" * 100), 0, 32768)
    ]

    def _wf():
        out = {}
        waiting = False
        for stage, tag, grp, est in specs:
            try:
                with scheduling_hint(group_idx=grp, est_tokens=est):
                    res, _ = calls.complete(
                        router,
                        stage=stage,
                        record=0,
                        system="S",
                        user=tag,
                        schema={"type": "object"},
                        max_tokens=128,
                    )
                    out[tag] = res
            except NeedsCall:
                waiting = True
        if waiting:
            raise NeedsCall()
        return out

    result = scheduler.run(_wf)
    assert len(result) == 21
    assert peak_total <= 8
    assert peak_total >= 2
    assert saw_32k_solo is True
    assert saw_32k_overlap_violation is False
    assert bp.snapshot(shared_url) == (0, 0)


def test_challenger_scheduler_simultaneous_should_stop_mid_batch_chunks8():
    bp = EndpointBackpressure()
    stop_flag = False
    stop_lock = threading.Lock()
    completed_count = 0

    class _StopChat:
        model = "fake/stop"
        url = "http://stop-vllm:8002/v1/chat/completions"

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal stop_flag, completed_count
            idx = int(user.split("_")[1])
            time.sleep(0.01 + (idx % 4) * 0.01)
            with stop_lock:
                completed_count += 1
                if completed_count >= 4:
                    stop_flag = True
            return Reply(json.dumps({"u": user}), 10, 4, "stop", 0.01)

    scheduler = LocalCallScheduler(
        chunks=8,
        should_stop=lambda: stop_flag,
        backpressure=bp,
    )
    router = Router(fields=_StopChat(), reasoning=_StopChat(), scheduler=scheduler)

    def _wf():
        done = {}
        stopped = []
        waiting = False
        for i in range(24):
            stage = "record" if i % 2 == 0 else "grounding"
            try:
                res, atts = calls.complete(
                    router,
                    stage=stage,
                    record=0,
                    system="S",
                    user=f"U_{i}",
                    schema={"type": "object"},
                    max_tokens=64,
                )
                if atts[-1].ok:
                    done[i] = res
                else:
                    stopped.append((i, atts[-1].error))
            except NeedsCall:
                waiting = True
        if waiting:
            raise NeedsCall()
        return done, stopped

    done, stopped = scheduler.run(_wf)
    assert len(done) >= 4
    assert len(done) + len(stopped) == 24
    assert len(stopped) >= 1
    assert all(err == "cooperative deadline reached" for _, err in stopped)
    assert bp.snapshot("http://stop-vllm:8002/v1/chat/completions") == (0, 0)


@pytest.mark.parametrize("exc_factory", [
    lambda: TimeoutError("upstream read timeout"),
    lambda: requests.HTTPError("503 Service Unavailable"),
])
def test_challenger_scheduler_provider_error_drains_all_inflight_chunks8(exc_factory):
    bp = EndpointBackpressure()
    started = 0
    finished_siblings = 0
    lock = threading.Lock()
    all_eight_entered = threading.Event()

    class _ErrChat:
        model = "fake/err"
        url = "http://err-vllm:8002/v1/chat/completions"

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal started, finished_siblings
            idx = int(user.split("_")[1])
            with lock:
                started += 1
                if started >= 8:
                    all_eight_entered.set()
            if idx == 0:
                all_eight_entered.wait(timeout=2.0)
                raise exc_factory()
            time.sleep(0.06)
            with lock:
                finished_siblings += 1
            return Reply(json.dumps({"ok": idx}), 10, 4, "stop", 0.06)

    scheduler = LocalCallScheduler(chunks=8, backpressure=bp)
    router = Router(fields=_ErrChat(), reasoning=_ErrChat(), scheduler=scheduler)

    def _wf():
        waiting = False
        for i in range(12):
            try:
                calls.complete(
                    router,
                    stage="record",
                    record=0,
                    system="S",
                    user=f"E_{i}",
                    schema={"type": "object"},
                    max_tokens=64,
                )
            except NeedsCall:
                waiting = True
        if waiting:
            raise NeedsCall()
        return True

    with pytest.raises(type(exc_factory())):
        scheduler.run(_wf)

    assert finished_siblings == 7
    assert bp.snapshot("http://err-vllm:8002/v1/chat/completions") == (0, 0)


def test_challenger_capture_planner_key_ordinal_invariance_under_lpt():
    started_order: list[tuple[str, int]] = []
    lock = threading.Lock()

    class _LptOrderChat:
        model = "fake/lpt-inv"
        url = "http://lpt-inv/v1/chat/completions"

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            with lock:
                started_order.append((user, len(started_order)))
            # Reverse sleep so smaller/later items finish faster
            time.sleep(0.03 if "big" in user else 0.005)
            return Reply(json.dumps({"u": user}), 10, 2, "stop", 0.01)

    # Identical prompt twice tests ordinal=0 vs ordinal=1 invariance under LPT reordering
    items = [
        ("g0_small_dup", 0, 100, 1),
        ("g0_big", 0, 5000, 1),
        ("g0_small_dup", 0, 9000, 1),  # same prompt, different LPT est_tokens!
        ("g1_big", 1, 7000, 1),
        ("g0_page99", 0, 9999, 99),
    ]

    # Reference CapturePlanner / call_identity_key order (strict traversal order)
    ref_ordinals: dict[str, int] = {}
    ref_lock = threading.Lock()
    expected_keys = [
        call_identity_key(
            ref_ordinals,
            ref_lock,
            stage="record",
            record=0,
            system="S",
            user=u,
            schema={"type": "object"},
            model="fake/lpt-inv",
            max_tokens=64,
        )[0]
        for u, _g, _e, _p in items
    ]
    assert expected_keys[0] != expected_keys[2]  # ordinal 0 vs ordinal 1

    captured_round_keys: list[list[str]] = []

    class _SpyScheduler(LocalCallScheduler):
        def run(self, fn):
            return super().run(fn)

        def complete(self, chat, **kwargs):
            try:
                return super().complete(chat, **kwargs)
            except NeedsCall:
                with self._lock:
                    captured_round_keys.append(list(self._pending.keys()))
                raise

    sched = _SpyScheduler(chunks=1, start_page=1, max_endpoint_inflight=1)
    router = Router(fields=_LptOrderChat(), reasoning=_LptOrderChat(), scheduler=sched)

    def _wf():
        waiting = False
        out = []
        for u, grp, est, pg in items:
            try:
                with scheduling_hint(group_idx=grp, est_tokens=est):
                    res, _ = calls.complete(
                        router,
                        stage="record",
                        record=0,
                        system="S",
                        user=u,
                        schema={"type": "object"},
                        max_tokens=64,
                        page=pg,
                    )
                    out.append(res)
            except NeedsCall:
                waiting = True
        if waiting:
            raise NeedsCall()
        return out

    out = sched.run(_wf)
    assert len(out) == 5
    # First round captured all 5 keys in canonical traversal order!
    assert captured_round_keys[4] == expected_keys
    # Execution order followed (priority, group_idx, -est_tokens):
    # priority 0 (page 1): group 0 (9000, 5000, 100), then group 1 (7000), then priority 3 (page 99)
    assert [u for u, _ in started_order] == [
        "g0_small_dup",  # est=9000
        "g0_big",        # est=5000
        "g0_small_dup",  # est=100
        "g1_big",        # group 1
        "g0_page99",     # page 99 -> priority 3
    ]


# ---------------------------------------------------------------------------
# 2. Boundary & Contiguous-Prefix / Split-Recovery Probes
# ---------------------------------------------------------------------------


def test_challenger_row_blocks_batch1_timeout_gap_while_batch0_and_batch2_succeed_contiguous_prefix():
    class _InstrChat(CountingChat, OpenAIChat):
        def __init__(self, script):
            CountingChat.__init__(self, script)

    schema = Schema.model_validate({
        "recordDescription": "Batch gap schedule",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "rid", "name": "row_id", "type": "string"},
                {"id": "amt", "name": "amount", "type": "integer"},
                {"id": "note", "name": "note", "type": "string"},
            ]},
        ],
    })
    hdr = _passage("p1_s0", "Title: Contig")
    counter = WordCounter()
    counter.context_tokens = 1200

    stop_after_0_and_2 = False
    seen_batches: list[list[int]] = []
    lock = threading.Lock()
    both_started = threading.Barrier(2, timeout=2.0)

    # Guarantee 3 separate batches [[0], [1], [2]] where batch 1 is smallest (480 words)
    # so LPT with chunks=2 runs batch 2 (680) and batch 0 (620) BEFORE batch 1 (480)!
    rows = [
        ["Row ID", "Amount", "Note"],
        ["R-0", "10", "alpha " * 620],
        ["R-1", "11", "beta " * 480],
        ["R-2", "12", "gamma " * 680],
    ]
    tbl = _table_passage("p1_s1", 1, 1, rows)
    doc = _evidence(hdr, tbl)

    def reply(system, user, spec):
        nonlocal stop_after_0_and_2
        if "Extract rows for array" in system:
            import re
            ridxs = [int(m) for m in re.findall(r"\[R(\d+)\]", user)]
            with lock:
                seen_batches.append(ridxs)
                if any(0 in b for b in seen_batches) and any(2 in b for b in seen_batches):
                    stop_after_0_and_2 = True
            if 0 in ridxs or 2 in ridxs:
                both_started.wait()
            return {
                "rows": [
                    {"__row_idx__": idx, "row_id": f"R-{idx}", "amount": 10 + idx, "note": rows[idx + 1][2]}
                    for idx in ridxs
                ]
            }
        return {"title": "@1|Contig", "items": "@rows"}

    chat = _InstrChat(reply)
    sched = LocalCallScheduler(chunks=2, should_stop=lambda: stop_after_0_and_2)
    router = Router(fields=chat, reasoning=chat, scheduler=sched)
    root, links, segments, rb_calls, rb_issues = sched.run(
        lambda: read_source_batch(
            doc,
            schema,
            router,
            {"fields": counter, "reasoning": counter},
            row_blocks=True,
            should_stop=sched.wrap_should_stop(lambda: stop_after_0_and_2),
        )
    )
    assert root is not None
    # Batch 2 succeeded, batch 1 stopped -> ONLY contiguous prefix starting at batch 0 ([R-0]) emitted!
    emitted_ids = [item["row_id"] for item in root["items"]]
    assert emitted_ids == ["R-0"]
    assert "R-2" not in emitted_ids
    assert any(i.code == "deadline_partial" for i in rb_issues)
    assert any(i.code == "table_unread" for i in rb_issues)
    # Contiguous link paths (0..len-1)
    item_link_indices = sorted({l.path[3] for l in links if len(l.path) > 3 and l.path[2] == "items"})
    assert item_link_indices == [0]


def test_challenger_row_blocks_concurrent_split_left_value_error_right_completes():
    class _InstrChat(CountingChat, OpenAIChat):
        def __init__(self, script):
            CountingChat.__init__(self, script)

    schema = Schema.model_validate({
        "recordDescription": "Split failure schedule",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "rid", "name": "row_id", "type": "string"},
                {"id": "amt", "name": "amount", "type": "integer"},
            ]},
        ],
    })
    hdr = _passage("p1_s0", "Title: SplitErr")
    tbl = _table_passage("p1_s1", 1, 1, [
        ["Row ID", "Amount"],
        ["R-0", "10"],
        ["R-1", "20"],
    ])
    doc = _evidence(hdr, tbl)
    right_done = threading.Event()
    mode = {"allow_fallback": True}

    def reply(system, user, spec):
        if "Extract rows for array" in system:
            if "[R0]" in user and "[R1]" in user:
                return {"rows": [{"__row_idx__": 0}]}  # triggers concurrent (left, right) split
            if "[R0]" in user:
                right_done.wait(timeout=2.0)  # force right to finish BEFORE left fails!
                return {"rows": []}  # left len==1 invalid -> ValueError!
            if "[R1]" in user:
                time.sleep(0.01)
                right_done.set()
                return {"rows": [{"__row_idx__": 1, "row_id": "R-1", "amount": 20}]}
        if "R-0" in user:
            return {
                "title": "@1|SplitErr",
                "items": [
                    {"row_id": "R-0", "amount": 10},
                    {"row_id": "R-1", "amount": 20},
                ],
            }
        return {"title": "@1|SplitErr", "items": "@rows"}

    counter = WordCounter()
    chat = _InstrChat(reply)
    sched = LocalCallScheduler(chunks=4)
    router = Router(fields=chat, reasoning=chat, scheduler=sched)
    root, links, segments, rb_calls, rb_issues = sched.run(
        lambda: read_source_batch(
            doc,
            schema,
            router,
            {"fields": counter, "reasoning": counter},
            row_blocks=True,
        )
    )
    # Fallback body pass recovered both rows cleanly!
    assert root["items"] == [{"row_id": "R-0", "amount": 10}, {"row_id": "R-1", "amount": 20}]
    # All row_blocks calls (parent + left + right) plus body + fallback body are recorded, and parent was NOT marked recovered
    rb_record_calls = [c for c in rb_calls if c.stage == "record"]
    assert len(rb_record_calls) >= 5  # body_no_tbl, parent, left, right, body_full
    assert any(not c.recovered for c in rb_record_calls)


def test_challenger_multitable_array_tables_table1_fallback_with_should_stop(monkeypatch):
    """Multi-table row_blocks where table 0 completes, table 1 triggers fallback_reason, and stop trips during grounding."""
    class _InstrChat(CountingChat, OpenAIChat):
        def __init__(self, script):
            CountingChat.__init__(self, script)

    monkeypatch.setattr(retained, "saved_record", lambda *a, **kw: None)

    schema = {
        "recordDescription": "Two tables",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "orders", "name": "orders", "type": "array", "children": [
                {"id": "oid", "name": "order_id", "type": "string"},
                {"id": "otot", "name": "order_total", "type": "integer"},
            ]},
            {"id": "payments", "name": "payments", "type": "array", "children": [
                {"id": "pid", "name": "payment_id", "type": "string"},
                {"id": "pamt", "name": "pay_amount", "type": "integer"},
            ]},
        ],
    }
    hdr = _passage("p1_s0", "Title: DualLedger", page=1, index=0)
    t_orders = _table_passage("p1_s1", 1, 1, [["Order ID", "Order Total"], ["ORD-1", "100"]])
    t_payments = _table_passage("p1_s2", 1, 2, [["Payment ID", "Pay Amount"], ["PAY-1", "100"]])
    doc = _evidence(hdr, t_orders, t_payments)

    stop_during_grounding = False

    def reply(system, user, spec):
        nonlocal stop_during_grounding
        if "Ground every claim" in system:
            props = list((spec or {}).get("properties") or {})
            if "C1" in props:
                stop_during_grounding = True
            return {k: {"label": "NONE", "quote": "", "attribution": False} for k in props}
        if "Resolve the relationships" in system:
            return {}
        if "Extract rows for array" in system:
            if "orders" in system:
                return {"rows": [{"__row_idx__": 0, "order_id": "ORD-1", "order_total": 100}]}
            # Table 1 ("payments") fails validation -> triggers fallback_reason!
            return {"rows": []}
        if "PAY-1" in user:
            return {
                "title": "@1|DualLedger",
                "orders": [{"order_id": "ORD-1", "order_total": 100}],
                "payments": [{"payment_id": "PAY-1", "pay_amount": 100}],
            }
        return {"title": "@1|DualLedger", "orders": "@rows", "payments": "@rows"}

    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {
            "strategy": "article",
            "article": {
                "reading": "source_spans",
                "row_blocks": "auto",
                "grounding": "quoted",
                "grounding_overflow": "windows",
            },
        },
    })
    counter = WordCounter()
    res = run.dispatch(
        None,
        doc,
        req,
        _InstrChat(reply),
        counter={"fields": counter, "reasoning": counter},
        chunks=4,
        should_stop=lambda: stop_during_grounding,
    )
    assert res["records"][0]["orders"] == [{"order_id": "ORD-1", "order_total": 100}]
    assert res["records"][0]["payments"] == [{"payment_id": "PAY-1", "pay_amount": 100}]
    assert any(i["code"] == "deadline_partial" for i in res["issues"])


def test_challenger_assembly_read_document_fields_out_of_order_and_ctx0_deadline_gap():
    """Probe assembly._read_document_fields when context 1 finishes before context 0."""
    schema = Schema.model_validate({
        "recordDescription": "Doc meta",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "doc_title", "name": "doc_title", "type": "string", "valueSource": "document"},
            {"id": "doc_note", "name": "doc_note", "type": "string", "valueSource": "document"},
        ],
    })
    p1 = _passage("p1_s0", "Title: Alpha", page=1, index=0)
    p2 = _passage("p2_s0", "Note: Beta", page=2, index=0)
    ev = _evidence(p1, p2)
    ctx0 = article.Context((p1,))
    ctx1 = article.Context((p2,))

    # (a) Out-of-order completion (ctx1 finishes first) -> canonical assembly & completed_fields barrier
    class _OoOChat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/m")

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            time.sleep(0.05 if "Alpha" in user else 0.005)
            ans = {"doc_title": "Alpha", "doc_note": None} if "Alpha" in user else {"doc_title": None, "doc_note": "Beta"}
            return Reply(json.dumps(ans), len(system.split()) + len(user.split()) + 5, 8, "stop", 0.01)

    completed_ids: set[str] = set()
    sched = LocalCallScheduler(chunks=4)
    router = Router(fields=_OoOChat(), reasoning=_OoOChat(), scheduler=sched)
    counter = WordCounter()
    doc_vals, conflicts, doc_calls, doc_issues = sched.run(
        lambda: assembly.document_values(
            ev,
            [ctx0, ctx1],
            schema,
            router,
            counter=counter,
            method=ArticleOptions(),
            completed_fields=completed_ids,
            chunks=4,
        )
    )
    assert doc_vals == {"doc_title": "Alpha", "doc_note": "Beta"}
    assert completed_ids == {"doc_title", "doc_note"}
    assert len(doc_calls) == 2

    # (b) BUG PROBE: ctx1 has larger user text so LPT runs ctx1 BEFORE ctx0 when chunks=1,
    #     then stop trips after ctx1 finishes -> ctx0 hits cooperative deadline at idx=0!
    p1_small = _passage("p1_s0", "Title: Alpha", page=1, index=0)
    p2_large = _passage("p2_s0", "Note: Beta " + ("word " * 200), page=2, index=0)
    ev2 = _evidence(p1_small, p2_large)
    c0 = article.Context((p1_small,))
    c1 = article.Context((p2_large,))
    stop_after_c1 = False

    class _StopAfterC1Chat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/m")

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal stop_after_c1
            if "Beta" in user:
                stop_after_c1 = True
                return Reply(json.dumps({"doc_title": None, "doc_note": "Beta"}), len(system.split()) + len(user.split()) + 5, 8, "stop", 0.01)
            return Reply(json.dumps({"doc_title": "Alpha", "doc_note": None}), len(system.split()) + len(user.split()) + 5, 8, "stop", 0.01)

    sched2 = LocalCallScheduler(chunks=1, should_stop=lambda: stop_after_c1)
    router2 = Router(fields=_StopAfterC1Chat(), reasoning=_StopAfterC1Chat(), scheduler=sched2)
    eff_stop = sched2.wrap_should_stop(lambda: stop_after_c1)
    completed_ids2: set[str] = set()
    doc_vals2, _conf2, _calls2, doc_issues2 = sched2.run(
        lambda: assembly.document_values(
            ev2,
            [c0, c1],
            schema,
            router2,
            counter=counter,
            method=ArticleOptions(),
            completed_fields=completed_ids2,
            chunks=2,
            should_stop=eff_stop,
        )
    )
    # BUG CHECK: Does assembly._read_document_fields preserve c1's completed result even when c0 hit deadline at idx=0?
    assert doc_vals2.get("doc_note") == "Beta", f"BUG REPRODUCED: c1 lost when c0 stopped first: {doc_vals2!r}"
    assert completed_ids2 == set()  # incomplete because c0 did not finish
    assert any(i.code == "deadline_partial" for i in doc_issues2)


def test_challenger_ground_boolean_claims_multi_unit_barrier_and_halving():
    round_log: list[tuple[str, list[str]]] = []

    class _BoolChat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/bool")
            self.lock = threading.Lock()

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            props = list((schema or {}).get("properties") or {})
            unit_tag = "U0" if "UNIT_ZERO_TOKEN" in user else "U1"
            with self.lock:
                round_log.append((unit_tag, props))
            time.sleep(0.02)
            # In U0: B1 is supported, B2 (if present) is NONE. In U1: all supported.
            if unit_tag == "U0":
                ans = {k: ("E1" if k == "B1" else "NONE") for k in props}
                return Reply(json.dumps(ans), len(system.split()) + len(user.split()) + 5, 5, "stop", 0.02)
            return Reply(json.dumps({k: "E1" for k in props}), len(system.split()) + len(user.split()) + 5, 5, "stop", 0.02)

    p0 = _passage("p1_s0", "UNIT_ZERO_TOKEN [X] AlphaRow", page=1, index=0)
    p1 = _passage("p2_s0", "UNIT_ONE_TOKEN [X] BetaRow", page=2, index=0)
    u0 = article.Context((p0,))
    u1 = article.Context((p1,))
    schema = Schema.model_validate({
        "recordDescription": "Booleans",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "lbl", "name": "label", "type": "string"},
                {"id": "chk", "name": "checked", "type": "boolean"},
            ]},
        ],
    })
    fields = {"items": [{"label": "AlphaRow", "checked": True}, {"label": "BetaRow", "checked": True}]}
    origins = [
        {"path": ("items", 0, "label"), "sources": [{"unit": 0}]},
        {"path": ("items", 1, "label"), "sources": [{"unit": 1}]},
    ]
    bool_claims = [
        (("records", 0, "items", 0, "checked"), True),
        (("records", 0, "items", 1, "checked"), True),
    ]
    chat = _BoolChat()
    sched = LocalCallScheduler(chunks=4)
    router = Router(fields=chat, reasoning=chat, scheduler=sched)
    counter = WordCounter()

    links, b_calls, b_issues = sched.run(
        lambda: assembly._ground_boolean_claims(
            [p0, p1],
            bool_claims,
            fields,
            schema,
            router,
            record=0,
            counter=counter,
            contexts=[u0, u1],
            value_contexts=[u0, u1],
            origins=origins,
            on_batch=None,
        )
    )
    assert not b_issues
    assert {l.path for l in links} == {
        ("records", 0, "items", 0, "checked"),
        ("records", 0, "items", 1, "checked"),
    }
    # Multi-unit barrier: item 0 checked on unit 0 and item 1 checked on unit 1 concurrently (2 calls total, never 4!)
    assert len(b_calls) == 2
    assert sorted(round_log) == [("U0", ["B1"]), ("U1", ["B1"])]

    # Now test fallthrough to unit 1 ONLY after unit 0 completes with NONE (barrier prevents premature unit 1 dispatch):
    round_log.clear()
    bool_claims_single = [(("records", 0, "items", 0, "checked"), True)]
    # Override U0 to return NONE for B1 so it falls through to U1 in Round 2
    class _FallthroughChat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/bool2")

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            props = list((schema or {}).get("properties") or {})
            unit_tag = "U0" if "UNIT_ZERO_TOKEN" in user else "U1"
            round_log.append((unit_tag, props))
            if unit_tag == "U0":
                return Reply(json.dumps({k: "NONE" for k in props}), len(system.split()) + len(user.split()) + 5, 5, "stop", 0.01)
            return Reply(json.dumps({k: "E1" for k in props}), len(system.split()) + len(user.split()) + 5, 5, "stop", 0.01)

    sched2 = LocalCallScheduler(chunks=4)
    router2 = Router(fields=_FallthroughChat(), reasoning=_FallthroughChat(), scheduler=sched2)
    links2, b_calls2, b_issues2 = sched2.run(
        lambda: assembly._ground_boolean_claims(
            [p0, p1],
            bool_claims_single,
            fields,
            schema,
            router2,
            record=0,
            counter=counter,
            contexts=[u0, u1],
            value_contexts=[u0, u1],
            origins=origins,
            on_batch=None,
        )
    )
    assert not b_issues2
    assert [l.segment for l in links2] == ["p2_s0"]
    assert round_log == [("U0", ["B1"]), ("U1", ["B1"])]
    assert len(b_calls2) == 2


# ---------------------------------------------------------------------------
# 3. ocr.py Prefetch & infer_pilot.py / harness.py / requests.post Probes
# ---------------------------------------------------------------------------


def test_challenger_ocr_prefetch_tight_batch_bytes_cancel_and_artwork_lock(monkeypatch):
    from PIL import Image

    pdf_path = Path("fake.pdf")
    execution = Execution(
        pdf=pdf_path,
        source_name="fake.pdf",
        transcriber="hybrid",
        model="surya",
        repo=MODELS["surya"].repo,
        url="http://127.0.0.1:8001",
        cut="none",
        layout_model=None,
        crop_dpi=144,
        max_image_size=None,
        max_output_tokens=None,
        stream=False,
        pages=(1, 3),
        debug_dir=None,
        result_dir=Path("out"),
        page_source="pdf",
        ingest_dir=None,
    )
    plans = [
        (1, Region(order=0, kind="figure", bbox=(0.0, 0.0, 10.0, 10.0), ink=0.5), (2, 2)),
        (2, Region(order=0, kind="figure", bbox=(0.0, 0.0, 10.0, 10.0), ink=0.5), (2, 2)),
        (3, Region(order=0, kind="figure", bbox=(0.0, 0.0, 10.0, 10.0), ink=0.5), (2, 2)),
    ]
    inputs = ocr.inventory([1, 2, 3], plans, None)

    created_imgs: list[_TrackedImg] = []
    pdfium_active = 0
    pdfium_overlap = False
    pdfium_lock = threading.Lock()

    class _TrackedImg:
        def __init__(self, size=(2, 2)):
            self.size = size
            self.closed = False
            created_imgs.append(self)

        def close(self):
            self.closed = True

    class _FakePages:
        def page(self, num):
            return SimpleNamespace(num=num)

    def _fake_render_region(page, region, dpi):
        nonlocal pdfium_active, pdfium_overlap
        with pdfium_lock:
            pdfium_active += 1
            if pdfium_active > 1:
                pdfium_overlap = True
        try:
            time.sleep(0.01)
            return _TrackedImg((2, 2))
        finally:
            with pdfium_lock:
                pdfium_active -= 1

    monkeypatch.setattr(ocr, "render_region", _fake_render_region)
    monkeypatch.setattr(ocr, "BATCH_BYTES", 100)

    # (a) Tight BATCH_BYTES: costs=[60, 60, 60] -> 60+60 > 100 -> prefetch never exceeds BATCH_BYTES,
    #     and ArtworkNeedsContext recovery synchronizes under render_lock without overlapping PDFium!
    retried = {"done": False}

    def _fake_surya_art(call, crops, sink):
        if call.batch == (1, 1) and not retried["done"]:
            retried["done"] = True
            raise ArtworkNeedsContext((1,))
        return Transcription({}, [
            PageRecord(
                page=call.batch[0] + idx,
                region=reg,
                image=img,
                seconds=0.01,
                input_tokens=5,
                output_tokens=5,
                stop="stop",
                capped=False,
                payload={"blocks": []},
                stats={},
                markdown=f"p{pno}",
                text=f"p{pno}",
                incomplete=None,
                source_page=pno,
            )
            for idx, (pno, reg, img) in enumerate(crops)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", _fake_surya_art)
    # Use costs=[40, 40, 40] -> 40 <= 50 (BATCH_BYTES//2), 40+40=80 <= 100 -> DOES prefetch batch 1 while batch 0 runs!
    outcome = ocr.transcribe(
        execution,
        "surya",
        inputs,
        list(plans),
        [40, 40, 40],
        _FakePages(),
        lambda _ev: None,
        None,
        recover=lambda ordinal: plans[ordinal - 1],
        prefetch=True,
    )
    assert len(outcome.pages) == 3
    assert pdfium_overlap is False
    assert all(img.closed for img in created_imgs)

    # (b) Cancellation mid-prefetch (ConversionError during batch 0 transcribe while batch 1 is prefetched):
    created_imgs.clear()
    prefetch_started = threading.Event()
    orig_render = _fake_render_region

    def _slow_render(page, region, dpi):
        if page.num == 2:
            prefetch_started.set()
            time.sleep(0.03)
        return orig_render(page, region, dpi)

    monkeypatch.setattr(ocr, "render_region", _slow_render)

    def _cancel_surya(call, crops, sink):
        prefetch_started.wait(timeout=1.0)
        raise ConversionError("OCR run cancelled or deadline exceeded")

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", _cancel_surya)
    with pytest.raises(ConversionError, match="cancelled"):
        ocr.transcribe(
            execution,
            "surya",
            inputs,
            list(plans),
            [40, 40, 40],
            _FakePages(),
            lambda _ev: None,
            None,
            prefetch=True,
        )
    assert len(created_imgs) >= 2
    assert all(img.closed for img in created_imgs)


def test_challenger_harness_pdf_page_count_corrupt_and_compare_arms_gates(tmp_path, monkeypatch):
    from types import ModuleType

    stub_names = (
        "extract_bench",
        "extract_bench.evaluation",
        "extract_bench.evaluation.evaluators",
        "extract_bench.evaluation.evaluators.extract",
        "extract_bench.evaluation.metrics",
        "extract_bench.evaluation.metrics.extract",
        "extract_bench.evaluation.metrics.extract.array_record_match_metric",
        "extract_bench.evaluation.runner",
        "extract_bench.evaluation.score_case",
        "extract_bench.schemas",
        "extract_bench.schemas.evaluation",
        "extract_bench.schemas.extract_output",
        "extract_bench.schemas.pipeline_io",
        "extract_bench.schemas.product",
    )
    for name in stub_names:
        if name not in sys.modules:
            monkeypatch.setitem(sys.modules, name, ModuleType(name))
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.evaluators.extract"], "ExtractEvaluator", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.metrics.extract.array_record_match_metric"], "ArrayRecordMatchMetric", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.metrics.extract.array_record_match_metric"], "_assign_rows", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.metrics.extract.array_record_match_metric"], "array_item_properties", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.metrics.extract.array_record_match_metric"], "as_rows", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.metrics.extract.array_record_match_metric"], "cell_match", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.runner"], "EvaluationRunner", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.evaluation.score_case"], "load_extract_test_case", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.schemas.evaluation"], "EvaluationResult", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.schemas.extract_output"], "ExtractOutput", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.schemas.pipeline_io"], "InferenceRequest", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.schemas.pipeline_io"], "InferenceResult", object, raising=False)
    monkeypatch.setattr(sys.modules["extract_bench.schemas.product"], "ProductType", object, raising=False)

    harness_path = Path(__file__).resolve().parents[3] / "artifacts" / "extractbench-pilot" / "harness.py"
    spec = importlib.util.spec_from_file_location("harness_challenger_test", harness_path)
    assert spec is not None and spec.loader is not None
    harness = importlib.util.module_from_spec(spec)
    sys.modules["harness_challenger_test"] = harness
    spec.loader.exec_module(harness)

    # 1) _pdf_page_count on corrupt / minimal bytes when pdfinfo fails
    monkeypatch.setattr(harness.shutil, "which", lambda _name: "/usr/bin/pdfinfo")
    monkeypatch.setattr(
        harness.subprocess,
        "check_output",
        lambda *a, **kw: (_ for _ in ()).throw(subprocess.CalledProcessError(1, "pdfinfo")),
    )
    corrupt = tmp_path / "corrupt.pdf"
    corrupt.write_bytes(b"NOT_A_PDF\x00\xff")
    assert harness._pdf_page_count(corrupt) == 0

    minimal = tmp_path / "minimal.pdf"
    minimal.write_bytes(b"%PDF-1.4\n1 0 obj << /Type /Pages /Count 3 >> endobj\n%%EOF\n")
    assert harness._pdf_page_count(minimal) == 3

    leaf_only = tmp_path / "leaf.pdf"
    leaf_only.write_bytes(b"%PDF-1.4\n<< /Type /Page >>\n<< /Type /Page >>\n%%EOF\n")
    assert harness._pdf_page_count(leaf_only) == 2

    # 2) compare_arms strict rejection vs --allow-unfrozen-candidate / --allow-concurrency-change
    def _arm(*, concurrency=1, freeze_sha="abc", vf1_30m=0.8, vf1_3h=0.9):
        return {
            "run_config": {"frozen": True},
            "cases": [
                {
                    "doc_id": "d1",
                    "family": "F1",
                    "status": "complete",
                    "pdf_sha256": "p1",
                    "schema_sha256": "s1",
                    "model": "m",
                    "cache_mode": "cold",
                    "limit_seconds": 1800.0,
                    "concurrency": concurrency,
                    "seed": 0,
                    "max_tokens": 8192,
                    "freeze_sha256": freeze_sha,
                    "metrics_30m": {"value_f1": vf1_30m, "page_f1": 0.9, "grounded_f1": 0.9},
                    "metrics_3h": {"value_f1": vf1_3h, "page_f1": 0.9, "grounded_f1": 0.9},
                }
            ],
        }

    with pytest.raises(AssertionError, match="concurrency mismatch"):
        harness.compare_arms(_arm(concurrency=1), _arm(concurrency=4))

    with pytest.raises(AssertionError, match="freeze_sha256 mismatch"):
        harness.compare_arms(
            _arm(concurrency=1, freeze_sha="aaa"),
            _arm(concurrency=4, freeze_sha="bbb"),
            allow_concurrency_change=True,
        )

    cmp_ok = harness.compare_arms(
        _arm(concurrency=1, freeze_sha="aaa"),
        _arm(concurrency=4, freeze_sha="bbb"),
        allow_concurrency_change=True,
        allow_unfrozen_candidate=True,
    )
    assert cmp_ok["concurrency_parity_mode"] == "allowed_change"
    assert cmp_ok["freeze_parity_mode"] == "allowed_unfrozen_candidate"

    # 3) CLI main refuses --allow-unfrozen-candidate on --split holdout or --frozen
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "harness.py",
            "--pilot-root", str(tmp_path),
            "--run-dir", str(tmp_path),
            "--split", "holdout",
            "--allow-unfrozen-candidate",
            "--out", str(tmp_path / "out.json"),
        ],
    )
    with pytest.raises(PermissionError, match="holdout or --frozen"):
        harness.main()


def test_challenger_requests_post_monkeypatch_after_prior_unpatched_calls(monkeypatch):
    # First: execute unpatched calls via Session.post to populate _THREAD_LOCAL.session
    session_calls = []

    class _FakeSession:
        def post(self, url, json=None, headers=None, timeout=None, stream=False, **kwargs):
            session_calls.append(url)
            payload = {
                "choices": [{"message": {"content": '{"v": "session"}'}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 2},
                "count": 11,
            }
            return SimpleNamespace(
                status_code=200,
                text="",
                headers={"content-type": "application/json"},
                raise_for_status=lambda: None,
                json=lambda: payload,
            )

    monkeypatch.setattr(requests, "Session", _FakeSession)
    monkeypatch.setattr(llm, "_THREAD_LOCAL", threading.local())
    monkeypatch.setattr(captured_provider, "_THREAD_LOCAL", threading.local())
    monkeypatch.setattr(tokens, "_THREAD_LOCAL", threading.local())

    oa = OpenAIChat(url="http://127.0.0.1:19999/v1/chat/completions", model="m")
    nu = NuExtractChat(url="http://127.0.0.1:19999/v1/chat/completions", model="nu")
    cap = captured_provider.CapturedChat(
        {"url": "http://127.0.0.1:19999/v1/chat/completions", "model": "m", "timeout": 10},
        {"model": "m", "messages": [{"role": "user", "content": "hi"}]},
    )
    tc = tokens.TokenCounter("vllm:/tokenize", "m", 4096, _chat=oa, _http=requests, _base="http://127.0.0.1:19999")

    assert oa.complete(system="S", user="U", schema={"type": "object"}).text == '{"v": "session"}'
    assert nu.complete(system="S", user="U", schema={"type": "object", "properties": {"a": {"type": "string"}}}).text == '{"v": "session"}'
    assert cap.complete(user="U").text == '{"v": "session"}'
    assert tc._post({"prompt": "U"})["count"] == 11
    assert len(session_calls) == 4

    # Second: AFTER prior unpatched calls populated _THREAD_LOCAL.session, monkeypatch requests.post!
    patched_calls = []

    def _patched_post(url, json=None, headers=None, timeout=None, **kwargs):
        patched_calls.append(url)
        payload = {
            "choices": [{"message": {"content": '{"v": "patched"}'}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2},
            "count": 77,
        }
        return SimpleNamespace(
            status_code=200,
            text="",
            headers={"content-type": "application/json"},
            raise_for_status=lambda: None,
            json=lambda: payload,
        )

    monkeypatch.setattr(requests, "post", _patched_post)

    assert oa.complete(system="S", user="U", schema={"type": "object"}).text == '{"v": "patched"}'
    assert nu.complete(system="S", user="U", schema={"type": "object", "properties": {"a": {"type": "string"}}}).text == '{"v": "patched"}'
    assert cap.complete(user="U").text == '{"v": "patched"}'
    assert tc._post({"prompt": "U"})["count"] == 77
    assert len(patched_calls) == 4
    assert len(session_calls) == 4  # Session.post was NOT called after requests.post was patched!


def test_challenger_wrap_should_stop_unreplayed_results_causes_call_failed_in_grounding(monkeypatch):
    """Probe LocalCallScheduler.wrap_should_stop when _results contains un-replayed keys during final pass."""
    monkeypatch.setattr(retained, "saved_record", lambda *a, **kw: None)

    schema = {
        "recordDescription": "Doc + Record",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "site", "name": "site", "type": "string"},
        ],
    }
    doc = _evidence(_passage("p1_s0", "Site: Hill", page=1, index=0))
    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"grounding": "quoted", "grounding_overflow": "windows"}},
    })

    stop_flag = False

    class _Chat(OpenAIChat):
        def __init__(self):
            super().__init__(url="http://127.0.0.1:9/v1", model="fake/m")

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None) -> Reply:
            nonlocal stop_flag
            if "Ground every claim" in system:
                return Reply(
                    json.dumps({"C1": {"label": "E1", "quote": "Hill", "attribution": True}}),
                    len(system.split()) + len(user.split()) + 5, 5, "stop", 0.01,
                )
            # Complete record extraction, and suppose an un-replayed cached key exists in scheduler._results
            # (for instance from an aborted earlier branch/fallback or skipped context), then stop trips!
            stop_flag = True
            return Reply(json.dumps({"site": "Hill"}), len(system.split()) + len(user.split()) + 5, 5, "stop", 0.01)

    sched = LocalCallScheduler(chunks=2, should_stop=lambda: stop_flag)
    # Seed one valid un-replayed key (simulating a prior completed call on a skipped/superseded branch)
    sched._results["superseded-unreplayed-key"] = ({"unused": True}, [])
    router = Router(fields=_Chat(), reasoning=_Chat(), scheduler=sched)
    counter = WordCounter()

    res = run.dispatch(
        None,
        doc,
        req,
        router,
        counter={"fields": counter, "reasoning": counter},
        chunks=2,
        should_stop=lambda: stop_flag,
    )
    # When should_stop() is True and scheduler admission is disabled, grounding MUST be skipped with
    # deadline_partial (NOT enter grounding and emit call_failed: "cooperative deadline reached"!)
    call_failed_issues = [i for i in res["issues"] if i["code"] == "call_failed"]
    assert not call_failed_issues, f"BUG REPRODUCED: grounding emitted call_failed under deadline: {res['issues']!r}"
    assert any(i["code"] == "deadline_partial" for i in res["issues"])
