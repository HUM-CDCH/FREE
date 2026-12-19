"""Black-box acceptance & regression tests for R1: conservative auto_bounded chunking,
row-block table compatibility parity, and wave-bounded deterministic adaptive pre-shrinking."""
from __future__ import annotations

import json
from dataclasses import asdict, replace
from uuid import uuid4

import pytest

from kei_exp.kie.extract import article, calls, run
from kei_exp.kie.extract.article import (
    ADAPTIVE_SHRINK_STREAK,
    ADAPTIVE_WAVE_SIZE,
    AUTO_BOUNDED_ARRAY_WINDOW_TOKENS,
    DOCUMENT_LABEL,
    document_root,
)
from kei_exp.kie.extract.contexts import Context
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat, Reply
from kei_exp.kie.extract.method import ArticleOptions
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.source_batch import read_source_batch, select_regular_array_tables
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.pagefile import PageTable, TableCell
from tests.helpers.extraction import CountingChat, WordCounter, keeps_every_reading, resolving


class _InstructChat(CountingChat, OpenAIChat):
    """CountingChat subclass that advertises OpenAIChat capability for v2 source_spans."""

    def __init__(self, script):
        CountingChat.__init__(self, script)
        self.model = "fake/instruct"
        self.url = "http://127.0.0.1:9/v1/chat/completions"


class _WordCounter32k(WordCounter):
    context_tokens = 32_768


def _make_passages(texts: list[str], *, page_size: int = 1) -> list[Passage]:
    return [
        Passage(
            id=f"p{1 + i // page_size}_s{i % page_size}",
            page=1 + i // page_size,
            index=i % page_size,
            text=text,
            label="Text",
            bbox_pt=(10.0, 20.0 + (i % page_size) * 20.0, 500.0, 36.0 + (i % page_size) * 20.0),
            extent="block",
        )
        for i, text in enumerate(texts)
    ]


def _make_evidence(passages_list: list[Passage]) -> Evidence:
    return Evidence(
        run_id="run-r1-test",
        generation="g1",
        digest="d1",
        source_name="synthetic.pdf",
        page_count=max((p.page for p in passages_list), default=1),
        passages=tuple(passages_list),
    )


def _table_passage(pid: str, page: int, index: int, rows: list[list[str]], *, header_rows: int = 1) -> Passage:
    lines, cells, offset = [], [], 0
    for r, vals in enumerate(rows):
        role = "column_header" if r < header_rows else "data"
        for c, val in enumerate(vals):
            cells.append(TableCell(
                cell_id=f"r{r}_c{c}", row=r, column=c, rowspan=1, colspan=1, role=role,
                text=val, start=offset, end=offset + len(val),
                bbox_pt=(10.0 + c * 90.0, 20.0 + r * 18.0, 90.0 + c * 90.0, 34.0 + r * 18.0),
            ))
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


def _array_schema(*, nested: bool = False) -> dict:
    if nested:
        return {
            "recordDescription": "Financial schedule with nested line items.",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "title", "name": "title", "type": "string"},
                {
                    "id": "section",
                    "name": "section",
                    "type": "object",
                    "children": [
                        {
                            "id": "items",
                            "name": "items",
                            "type": "array",
                            "children": [
                                {"id": "code", "name": "code", "type": "string"},
                                {"id": "amt", "name": "amount", "type": "number"},
                            ],
                        }
                    ],
                },
            ],
        }
    return {
        "recordDescription": "Claimant ledger.",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {
                "id": "entries",
                "name": "entries",
                "type": "array",
                "children": [
                    {"id": "name", "name": "name", "type": "string"},
                    {"id": "val", "name": "amount", "type": "number"},
                ],
            },
        ],
    }


def _scalar_schema() -> dict:
    return {
        "recordDescription": "Scalar summary.",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "total", "name": "total", "type": "number"},
        ],
    }


@pytest.mark.parametrize("nested", [False, True], ids=["top-level-array", "nested-array"])
def test_auto_bounded_v2_array_caps_partition_at_12288_while_keeping_32768_reply_reserve(nested):
    assert AUTO_BOUNDED_ARRAY_WINDOW_TOKENS == 12_288
    # 30 passages of ~1,200 words each -> >36k tokens total (exceeds 32,768 -> triggers auto_bounded).
    # Use multi-page layout (10 passages per page = 3 pages) so recall_bounded (>3 pages) does not pre-empt auto_bounded.
    source_passages = _make_passages(
        [f"Row {i}: " + " ".join(["item"] * 1200) for i in range(30)],
        page_size=10,
    )
    doc = _make_evidence(source_passages)
    schema = _array_schema(nested=nested)

    def script(system, user, spec):
        if resolving(user):
            return keeps_every_reading(spec)
        if nested:
            return {"title": "Schedule", "section": {"items": [{"code": "A1", "amount": 10.0}]}}
        return {"title": "Ledger", "entries": [{"name": "A1", "amount": 10.0}]}

    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {
            "strategy": "article",
            "article": {
                "context": "full",
                "reading": "source_spans",
                "batches_version": 2,
                "grounding": "off",
            },
        },
    })
    counter = _WordCounter32k()
    chat = _InstructChat(script)
    result = run.dispatch(
        None, doc, req, Router(chat, chat),
        counter={"fields": counter, "reasoning": counter},
    )

    fallback_issues = [i for i in result["issues"] if i["code"] == "context_fallback"]
    assert len(fallback_issues) == 1
    assert "32768" in fallback_issues[0]["detail"]
    assert "12288" in fallback_issues[0]["detail"]

    record_calls = [c for c in result["calls"] if c["stage"] == "record"]
    assert len(record_calls) >= 6  # <= 6,144 input tokens per ~36k-token doc -> at least 6 chunks
    for call in record_calls:
        assert call["context_tokens"] == 32_768
        assert call["counted_input_tokens"] <= 6_144
        assert call["max_output_tokens"] == 32_768 - call["counted_input_tokens"]
        assert call["max_output_tokens"] >= 26_624


def test_auto_bounded_empty_tokens_guard_falls_back_to_method_context_tokens():
    # Build an array schema whose field descriptions alone cost ~3,500 words (2 * empty_tokens > 6,144),
    # while still fitting comfortably under 32,768 tokens with multiple 2,000-word passages.
    desc_chunk = " ".join(["clause"] * 120)  # < 1000 chars per field description
    schema = {
        "recordDescription": "Large schema description.",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            *[
                {"id": f"f{i}", "name": f"field_{i}", "type": "string", "description": desc_chunk}
                for i in range(30)
            ],
            {
                "id": "entries",
                "name": "entries",
                "type": "array",
                "children": [{"id": "n", "name": "name", "type": "string"}],
            },
        ],
    }
    # 16 passages of ~2,000 words each -> ~32,000 source tokens + ~3,500 schema tokens > 32,768.
    source_passages = _make_passages([f"Part {i} " + " ".join(["data"] * 2000) for i in range(16)], page_size=8)
    doc = _make_evidence(source_passages)

    def script(system, user, spec):
        if resolving(user):
            return keeps_every_reading(spec)
        return {"title": "Report", "entries": [{"name": "item"}]}

    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {
            "strategy": "article",
            "article": {
                "context": "full",
                "reading": "source_spans",
                "batches_version": 2,
                "grounding": "off",
            },
        },
    })
    counter = _WordCounter32k()
    chat = _InstructChat(script)
    result = run.dispatch(
        None, doc, req, Router(chat, chat),
        counter={"fields": counter, "reasoning": counter},
    )

    fallback_issues = [i for i in result["issues"] if i["code"] == "context_fallback"]
    assert len(fallback_issues) == 1
    assert "32768" in fallback_issues[0]["detail"]
    # Must NOT fragment into 16 single-passage contexts when 2 * empty_tokens > 6,144;
    # at 32,768 partition ceiling, ~6 passages of 2,000 words + ~3,500 empty fit per context -> <= 4 contexts.
    assert len(result["contexts"]) <= 4
    record_calls = [c for c in result["calls"] if c["stage"] == "record"]
    assert all(c["counted_input_tokens"] > 6_144 for c in record_calls)


@pytest.mark.parametrize("case", ["v1-batches", "scalar-only", "nuextract"])
def test_auto_bounded_leaves_v1_non_array_and_nuextract_at_full_context_ceiling(case):
    # 10 passages of ~3,600 words each -> ~36,000 tokens total (> 32,768).
    # Under full 32,768 partition ceiling, 4 passages (~14.4k tokens) fit per chunk (<= 16,384),
    # whereas 12,288 ceiling would only fit 1 passage per chunk (~3,600 tokens).
    source_passages = _make_passages([f"Section {i} " + " ".join(["word"] * 3600) for i in range(10)], page_size=5)
    doc = _make_evidence(source_passages)
    schema = _scalar_schema() if case == "scalar-only" else _array_schema(nested=False)

    def script(system, user, spec):
        if resolving(user):
            return keeps_every_reading(spec)
        if case == "scalar-only":
            return {"title": "S", "total": 1.0}
        return {"title": "S", "entries": [{"name": "x", "amount": 1.0}]}

    counter = _WordCounter32k()
    if case == "nuextract":
        class _NuChat(CountingChat, NuExtractChat):
            def __init__(self, fn):
                CountingChat.__init__(self, fn)
                self.model = "numind/NuExtract"
                self.url = "http://127.0.0.1:9/v1/completions"

        chat = _NuChat(script)
        article_opts = {"context": "full", "grounding": "off"}
    else:
        chat = _InstructChat(script)
        article_opts = {
            "context": "full",
            "reading": "source_spans",
            "batches_version": 2 if case == "scalar-only" else 1,
            "grounding": "off",
        }

    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": article_opts},
    })
    result = run.dispatch(
        None, doc, req, Router(chat, chat),
        counter={"fields": counter, "reasoning": counter},
    )
    assert len(result["contexts"]) <= 4
    record_calls = [c for c in result["calls"] if c["stage"] == "record"]
    assert any(c["counted_input_tokens"] > 6_144 for c in record_calls)


def test_has_compatible_row_block_tables_parity_with_read_source_batch():
    single_array_schema = Schema.model_validate({
        "recordDescription": "Financial schedule.",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {
                "id": "items",
                "name": "items",
                "type": "array",
                "children": [
                    {"id": "item", "name": "item", "type": "string"},
                    {"id": "amount", "name": "amount", "type": "number"},
                ],
            },
        ],
    })

    # Case A: Interrupted regular tables (compatible schema tables separated by non-heading text).
    t1 = _table_passage("p1_s0", 1, 0, [["Item", "Amount"], ["Alpha", "10"]])
    mid_text = Passage(
        id="p2_s0", page=2, index=0, text="Intervening narrative paragraph.", label="Text",
        bbox_pt=(10.0, 20.0, 400.0, 40.0), extent="block",
    )
    t2 = _table_passage("p3_s0", 3, 0, [["Item", "Amount"], ["Beta", "20"]])
    interrupted_doc = _make_evidence([t1, mid_text, t2])
    assert select_regular_array_tables(interrupted_doc, single_array_schema.record_nodes)[0] == {}

    # Case B: Trailing summary row only with has_scalar_root=True -> trimmed to None -> discarded.
    summary_only_tbl = _table_passage("p1_s0", 1, 0, [["Item", "Amount"], ["Grand Total", "300"]])
    summary_only_doc = _make_evidence([summary_only_tbl])
    assert select_regular_array_tables(summary_only_doc, single_array_schema.record_nodes)[0] == {}

    # Case C: Multi-array schema tie-breaking (identical match score across both arrays -> discarded).
    tied_schema = Schema.model_validate({
        "recordDescription": "Tied arrays.",
        "recordScope": "document",
        "schemaNodes": [
            {
                "id": "first",
                "name": "first",
                "type": "array",
                "children": [
                    {"id": "f_item", "name": "item", "type": "string"},
                    {"id": "f_amt", "name": "amount", "type": "number"},
                ],
            },
            {
                "id": "second",
                "name": "second",
                "type": "array",
                "children": [
                    {"id": "s_item", "name": "item", "type": "string"},
                    {"id": "s_amt", "name": "amount", "type": "number"},
                ],
            },
        ],
    })
    tied_tbl = _table_passage("p1_s0", 1, 0, [["Item", "Amount"], ["Alpha", "10"]])
    tied_doc = _make_evidence([tied_tbl])
    assert select_regular_array_tables(tied_doc, tied_schema.record_nodes)[0] == {}

    # Case D: Valid compatible regular table with trailing Grand Total row IS selected.
    valid_tbl = _table_passage("p1_s0", 1, 0, [["Item", "Amount"], ["Alpha", "10"], ["Grand Total", "10"]])
    valid_doc = _make_evidence([valid_tbl])
    selected, _, _ = select_regular_array_tables(valid_doc, single_array_schema.record_nodes)
    assert list(selected) == ["items"]

    # End-to-end Article parity check: on a multipage (>3 pages, >8k tokens) document with interrupted tables,
    # article.extract must NOT skip recall_bounded -> must NOT suffer source_batch_fallback full-doc call!
    filler_pages = [
        Passage(
            id=f"p{pg}_s0", page=pg, index=0,
            text=f"Page {pg} narrative: " + " ".join(["detail"] * 1800),
            label="Text", bbox_pt=(10.0, 20.0, 500.0, 40.0), extent="block",
        )
        for pg in range(4, 9)
    ]
    long_interrupted_doc = _make_evidence([t1, mid_text, t2, *filler_pages])
    seen_input_tokens = []

    def script(system, user, spec):
        if "Ground every claim" in system:
            return {k: "NONE" for k in spec["properties"]}
        if resolving(user):
            return keeps_every_reading(spec)
        return {"title": "T", "items": [{"item": "Alpha", "amount": 10.0}]}

    counter = _WordCounter32k()
    chat = _InstructChat(script)
    req = run.ExtractRequest.model_validate({
        "schema": {
            "recordDescription": "Financial schedule.",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "title", "name": "title", "type": "string"},
                {
                    "id": "items",
                    "name": "items",
                    "type": "array",
                    "children": [
                        {"id": "item", "name": "item", "type": "string"},
                        {"id": "amount", "name": "amount", "type": "number"},
                    ],
                },
            ],
        },
        "options": {
            "strategy": "article",
            "article": {
                "context": "full",
                "reading": "source_spans",
                "batches_version": 2,
                "row_blocks": "auto",
                "grounding": "semantic",
            },
        },
    })
    res = run.dispatch(None, long_interrupted_doc, req, Router(chat, chat),
                       counter={"fields": counter, "reasoning": counter})
    assert not any(i["code"] == "source_batch_fallback" for i in res["issues"])
    assert any(i["code"] == "context_fallback" for i in res["issues"])
    for c in res["calls"]:
        if c["stage"] == "record":
            seen_input_tokens.append(c["counted_input_tokens"])
    assert seen_input_tokens and all(tok <= 6_144 for tok in seen_input_tokens)


class _MemoryLease:
    """Minimal in-memory coordination lease driving NeedsCall rounds deterministically."""

    def __init__(self, tree: dict):
        self.attempt = str(uuid4())
        self.state = {
            "selection": {"id": str(uuid4()), "schemaRevisionId": str(uuid4()), "schemaTree": tree},
            "generation": 1,
            "source": {"generation": "g1", "sourceRevisionId": str(uuid4())},
            "effective": {
                "models": {role: {"model": "fake/instruct"} for role in ("fields", "reasoning")},
                "options": {},
            },
        }
        self.units: dict[str, dict] = {}
        self.plans: dict[str, dict] = {}

    def call(self, name: str, *args):
        if name == "historical_coverage":
            return {}
        if name == "publish_plan":
            _, stage, manifest = args
            if stage not in self.plans:
                self.plans[stage] = {"digest": f"dig-{stage}", "manifest": manifest}
            return self.plans[stage]
        if name == "capture_unit":
            _, key, descriptor = args
            if key not in self.units:
                self.units[key] = {
                    "id": str(uuid4()),
                    "descriptor": descriptor,
                    "candidates": [],
                    "input": None,
                    "checkpoint": None,
                    "failures": {},
                }
            unit = self.units[key]
            saved = unit["checkpoint"] or unit["failures"].get(self.attempt)
            return {**unit, "checkpoint": saved}
        if name == "finalize_input":
            identity, request = args
            unit = next(u for u in self.units.values() if u["id"] == identity)
            if unit["input"] is None:
                unit["input"] = {"digest": f"in-{identity}", "request": request}
            return unit["input"]
        raise AssertionError(name)


def _splittable_contexts(count: int, *, words_per_passage: int = 40) -> tuple[list[Passage], list[Context]]:
    all_passages: list[Passage] = []
    groups: list[Context] = []
    for ctx_idx in range(count):
        pair = [
            Passage(
                id=f"p{ctx_idx + 1}_s0",
                page=ctx_idx + 1,
                index=0,
                text=f"CTX_{ctx_idx:02d}_LEFT " + " ".join(["token"] * words_per_passage),
                label="Text",
                bbox_pt=(10.0, 20.0, 300.0, 40.0),
                extent="block",
            ),
            Passage(
                id=f"p{ctx_idx + 1}_s1",
                page=ctx_idx + 1,
                index=1,
                text=f"CTX_{ctx_idx:02d}_RIGHT " + " ".join(["token"] * words_per_passage),
                label="Text",
                bbox_pt=(10.0, 50.0, 300.0, 70.0),
                extent="block",
            ),
        ]
        all_passages.extend(pair)
        groups.append(Context(tuple(pair)))
    return all_passages, groups


def test_wave_bounded_adaptive_preshrink_never_bypasses_wave1_replay_and_presplits_wave2():
    assert ADAPTIVE_WAVE_SIZE == 8
    assert ADAPTIVE_SHRINK_STREAK == 2

    tree = _array_schema(nested=False)
    schema = Schema.model_validate(tree)
    all_passages, groups = _splittable_contexts(10)
    counter = _WordCounter32k()
    method = ArticleOptions(
        context="bounded",
        reading="source_spans",
        batches_version=2,
        grounding="off",
        context_tokens=32_768,
    )

    seen_users: list[str] = []

    def script(system, user, spec):
        seen_users.append(user)
        if resolving(user):
            return keeps_every_reading(spec)
        # Whole contexts (both LEFT and RIGHT present):
        # Contexts 0, 1, 6, 7 hit finish="length" when whole; Context 2..5 succeed with stop;
        # Context 8 and 9 MUST be pre-split in wave 2 without ever receiving a whole-context call!
        for idx in (0, 1, 6, 7):
            if f"CTX_{idx:02d}_LEFT" in user and f"CTX_{idx:02d}_RIGHT" in user:
                return Reply('{"entries": [', 10, 50, "length", 0.01)
        if "CTX_08_LEFT" in user and "CTX_08_RIGHT" in user:
            raise AssertionError("wave-2 context (8,) must be pre-split before calling extract_record")
        if "CTX_09_LEFT" in user and "CTX_09_RIGHT" in user:
            raise AssertionError("wave-2 context (9,) must be pre-split before calling extract_record")
        return {"title": "T", "entries": [{"name": "ok", "amount": 1.0}]}

    chat = _InstructChat(script)
    lease = _MemoryLease(tree)

    # Round 1: Wave 1 admits (0,)..(7,). Nothing from Wave 2 (8,)/(9,) may be captured yet!
    planner_r1 = CapturePlanner(lease, {"fields": counter, "reasoning": counter})
    router_r1 = Router(chat, chat, planner_r1)
    with pytest.raises(NeedsCall):
        document_root(
            all_passages, schema, router_r1,
            counters={"fields": counter, "reasoning": counter},
            method=method, contexts=groups, chunks=8,
        )
    assert len(lease.units) == 8
    captured_users_r1 = [u["input"]["request"]["body"]["user"] for u in lease.units.values()]
    for idx in range(8):
        assert any(f"CTX_{idx:02d}_LEFT" in u and f"CTX_{idx:02d}_RIGHT" in u for u in captured_users_r1)
    assert not any("CTX_08_" in u or "CTX_09_" in u for u in captured_users_r1)

    # Fulfill Round-1 pending calls EXCEPT leave (2,) unfulfilled or fulfill (0,),(1,) as length and (2,) as stop:
    # Even more strictly: first fulfill ONLY (0,) and (1,) as length while leaving (2,) pending!
    # On Round 2, (0,) and (1,) replay as length (streak=2 observed on settled prefix!),
    # yet (2,) was ALREADY started/captured in Round 1 wave 1 and MUST still be visited/replayed, NEVER bypassed!
    for unit in lease.units.values():
        body = dict(unit["input"]["request"]["body"])
        if "CTX_00_" in body["user"] or "CTX_01_" in body["user"]:
            body.pop("max_whitespace", None)
            body.pop("httpRequest", None)
            parsed, attempts = calls.complete(chat, **body, counter=counter)
            unit["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(c) for c in attempts]}}

    planner_r2 = CapturePlanner(lease, {"fields": counter, "reasoning": counter})
    router_r2 = Router(chat, chat, planner_r2)
    with pytest.raises(NeedsCall):
        document_root(
            all_passages, schema, router_r2,
            counters={"fields": counter, "reasoning": counter},
            method=method, contexts=groups, chunks=8,
        )
    # (2,) must still be pending in planner_r2 (it was NOT bypassed despite (0,) and (1,) both truncating!)
    unit_2 = next(u for u in lease.units.values() if "CTX_02_LEFT" in u["input"]["request"]["body"]["user"])
    assert unit_2["id"] in planner_r2.pending

    # Now drive all remaining rounds to completion: (0,),(1,),(6,),(7,) truncate; (2,)..(5,) stop.
    # Because wave 1 ends with two consecutive truncations (6,) and (7,), wave 2 (8,) and (9,) MUST pre-split!
    for _ in range(12):
        planner = CapturePlanner(lease, {"fields": counter, "reasoning": counter})
        router = Router(chat, chat, planner)
        try:
            records = document_root(
                all_passages, schema, router,
                counters={"fields": counter, "reasoning": counter},
                method=method, contexts=groups, chunks=8,
            )
            break
        except NeedsCall:
            for unit in lease.units.values():
                if unit["id"] not in planner.pending:
                    continue
                body = dict(unit["input"]["request"]["body"])
                body.pop("max_whitespace", None)
                body.pop("httpRequest", None)
                parsed, attempts = calls.complete(chat, **body, counter=counter)
                unit["checkpoint"] = {"output": {"parsed": parsed, "calls": [asdict(c) for c in attempts]}}
    else:
        raise AssertionError("document_root did not finish within 12 rounds")

    assert records.slices[0][1]["title"] == "T"
    # Verify wave 2 halves were read directly without whole-context calls on (8,) or (9,)
    assert any("CTX_08_LEFT" in u and "CTX_08_RIGHT" not in u for u in seen_users)
    assert any("CTX_08_RIGHT" in u and "CTX_08_LEFT" not in u for u in seen_users)
    assert not any("CTX_08_LEFT" in u and "CTX_08_RIGHT" in u for u in seen_users)
    assert not any("CTX_09_LEFT" in u and "CTX_09_RIGHT" in u for u in seen_users)


def test_wave_bounded_adaptive_preshrink_clean_stop_resets_streak_and_gates_non_v2_or_scalar():
    all_passages, groups = _splittable_contexts(10)
    counter = _WordCounter32k()

    # 1) Clean stop resets streak: (0,) and (1,) truncate, (2,)..(7,) return clean stop -> (8,) is NOT pre-split.
    seen_users_reset: list[str] = []

    def reset_script(system, user, spec):
        seen_users_reset.append(user)
        if resolving(user):
            return keeps_every_reading(spec)
        if ("CTX_00_LEFT" in user and "CTX_00_RIGHT" in user) or ("CTX_01_LEFT" in user and "CTX_01_RIGHT" in user):
            return Reply('{"entries": [', 10, 50, "length", 0.01)
        return {"title": "T", "entries": [{"name": "ok", "amount": 1.0}]}

    v2_method = ArticleOptions(
        context="bounded",
        reading="source_spans",
        batches_version=2,
        grounding="off",
        context_tokens=32_768,
    )
    array_schema = Schema.model_validate(_array_schema(nested=False))
    document_root(
        all_passages, array_schema, _InstructChat(reset_script),
        counters={"fields": counter, "reasoning": counter},
        method=v2_method, contexts=groups, chunks=8,
    )
    assert any("CTX_08_LEFT" in u and "CTX_08_RIGHT" in u for u in seen_users_reset)

    # 2) Gating: batches_version=1 (non-v2) AND scalar-only schema do NOT pre-split even after 8 consecutive truncations.
    for label, method, schema in [
        ("v1", ArticleOptions(context="bounded", grounding="off", context_tokens=32_768), array_schema),
        ("scalar", v2_method, Schema.model_validate(_scalar_schema())),
    ]:
        seen_whole_8 = []

        def gated_script(system, user, spec, _seen=seen_whole_8, _is_scalar=(label == "scalar")):
            if resolving(user):
                return keeps_every_reading(spec)
            if "CTX_08_LEFT" in user and "CTX_08_RIGHT" in user:
                _seen.append(user)
            for idx in range(8):
                if f"CTX_{idx:02d}_LEFT" in user and f"CTX_{idx:02d}_RIGHT" in user:
                    return Reply('{"x": [', 10, 50, "length", 0.01)
            return {"title": "T", "total": 1.0} if _is_scalar else {"title": "T", "entries": [{"name": "ok", "amount": 1.0}]}

        document_root(
            all_passages, schema, _InstructChat(gated_script),
            counters={"fields": counter, "reasoning": counter},
            method=method, contexts=groups, chunks=8,
        )
        assert len(seen_whole_8) == 1, f"{label} unexpectedly pre-split wave 2"
