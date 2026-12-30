"""Tests for native reader.py truncation recovery classification."""
from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path

import pytest

from kei_exp.canonical import canonical_json
from kei_exp.pagefile import (
    MANIFEST,
    RESULT_VERSION,
    PageEntry,
    PageResult,
    PageSegment,
    PageTable,
    TableCell,
    Result,
    Unit,
    page_path,
    result_digest,
)

READER_PATH = Path(__file__).resolve().parents[1] / "python" / "reader.py"


def _load_reader():
    spec = importlib.util.spec_from_file_location("free_desktop_reader_test", str(READER_PATH))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_fixture(run_dir: Path, texts: list[str], *, context_tokens: int = 32768,
                  article_context: str = "full", article_context_tokens: int = 12288,
                  table: PageTable | None = None, pdf_bytes: bytes = b"reader-test-pdf") -> dict:
    gen = "20261216T120000.000000Z-deadbeef"
    source_sha = hashlib.sha256(pdf_bytes).hexdigest()
    res_dir = run_dir / "result"
    (res_dir / "pages").mkdir(parents=True, exist_ok=True)
    segments = [
        PageSegment(
            text=text,
            html=None,
            markdown=None,
            label="Table" if table else "text",
            table=table,
            confidence=None,
            status="ok",
            unit=0,
            crop=None,
            bbox_px=(72.0, 64.0 + i * 32.0, 500.0, 80.0 + i * 32.0),
            bbox_pt=(72.0, 64.0 + i * 32.0, 500.0, 80.0 + i * 32.0),
            extent="block",
        )
        for i, text in enumerate(texts)
    ]
    page = PageResult(
        generation=gen,
        page=1,
        size_pt=(595.0, 842.0),
        units=[Unit(index=0, kind="pdf_page", bbox_pt=(0.0, 0.0, 595.0, 842.0), crops=[])],
        segments=segments,
        markdown="\n\n".join(texts),
        complete=True,
        warnings=[],
    )
    pbytes = page.model_dump_json().encode("utf-8")
    page_path(res_dir, 1).write_bytes(pbytes)
    phash = hashlib.sha256(pbytes).hexdigest()
    digest = result_digest({1: phash})
    recipe = {"source_sha256": source_sha, "selection": "all", "ingest_digest": "0" * 64}
    manifest = Result(
        result_version=RESULT_VERSION,
        generation=gen,
        digest=digest,
        fingerprint=hashlib.sha256(canonical_json(recipe)).hexdigest(),
        recipe=recipe,
        source_name="article.pdf",
        page_count=1,
        effective={},
        started=None,
        seconds=None,
        status="success",
        incomplete=None,
        pages={1: PageEntry(sha256=phash, complete=True)},
        tokens={},
    )
    (res_dir / MANIFEST).write_bytes(manifest.model_dump_json().encode("utf-8"))
    return {
        "projectId": "11111111-1111-4111-8111-111111111111",
        "sourceRevisionId": "22222222-2222-4222-8222-222222222222",
        "schemaRevisionId": "33333333-3333-4333-8333-333333333333",
        "selectionId": "44444444-4444-4444-8444-444444444444",
        "strategy": "ARTICLE",
        "generation": gen,
        "sourceSha256": source_sha,
        "sourceDigest": digest,
        "sourceName": "article.pdf",
        "incompletePages": [],
        "model": "test-model",
        "maxTokens": 1024,
        "contextTokens": context_tokens,
        "target": {
            "provider": "openai-compatible",
            "model": "test-model",
            "baseUrl": "http://127.0.0.1:1/v1",
            "contextTokens": context_tokens,
            "maxTokens": 1024,
        },
        "schema": {
            "recordScope": "document",
            "recordDescription": "Article",
            "schemaNodes": [{"id": "title", "name": "title", "type": "string"}],
        },
        "options": {
            "strategy": "article",
            "article": {
                "context": article_context,
                "context_tokens": article_context_tokens,
                "overlap_passages": 0,
                "grounding": "semantic",
                "grounding_overflow": "windows",
                "reading": "source_spans",
                "document_overflow": "batches",
                "batches_version": 2,
            },
        },
    }


def test_catalog_preview_shows_only_template_fields_and_unwraps_the_open_value():
    from kei_exp.kie.extract.schema import Schema

    reader = _load_reader()
    schema = Schema.model_validate({
        "recordScope": "records", "recordDescription": "Books",
        "schemaNodes": [{"id": "t", "name": "title", "type": "string"}],
    })
    item = reader._FieldPreview(schema, None, {"stage": "entry"})
    assert item.feed('{"title":{"value":"Atla') == {"values": {"title": "Atla"}, "open": [["title"]]}
    assert item.feed('nte","quote":"copied text"},"metadata":"hidden"}') == {
        "values": {"title": "Atlante"}, "open": [],
    }


def test_article_preview_expands_only_closed_selections_from_the_pinned_pdf(tmp_path):
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.extract.source_batch import BODY_PROMPT, BODY_PROMPT_V2

    reader = _load_reader()
    inputs = _make_fixture(tmp_path, ["Atlante"])
    loaded = reader.load_result(tmp_path / "result", source_sha256=inputs["sourceSha256"])
    evidence = reader.project(tmp_path, loaded)
    for prompt in (BODY_PROMPT, BODY_PROMPT_V2):
        item = reader._FieldPreview(Schema.model_validate(inputs["schema"]), evidence,
                                    {"stage": "record", "system": prompt + "\nInstructions"})
        assert item.feed('{"title":"@1')["values"] == {"title": None}
        assert item.feed('"}') == {"values": {"title": "Atlante"}, "open": []}


def test_served_count_cache_is_per_role_and_attempt_and_replay_stays_pinned(tmp_path: Path):
    import pytest
    reader = _load_reader()
    inputs = _make_fixture(tmp_path, ["Title: Atlante"], context_tokens=16384)
    inputs["target"]["provider"] = "vllm"
    inputs["reasoningTarget"] = {**inputs["target"], "model": "other", "contextTokens": 32768}
    inputs["replayKeyVersion"] = 3
    requests = []

    def send(body):
        requests.append(body)
        fields = body["role"] == "fields"
        return {"count": 90 if fields else 180, "context": 24576, "fingerprint": ("a" if fields else "b") * 64}

    counters, pins = reader._served_counters(inputs, (), send)
    assert len(pins) == 2
    assert len(requests) == 2 and all(r["probe"] for r in requests)
    assert counters["fields"].context_tokens == 16384
    assert counters["reasoning"].context_tokens == 24576
    assert not getattr(counters["fields"], "upper_bound", False)
    try:
        for attempt in ("first", "second"):
            with reader.tokens.counting(attempt):
                for _ in range(2):
                    assert counters["fields"].request_tokens("s", "u") == 90
                    assert counters["reasoning"].request_tokens("s", "u") == 180
        assert [r["role"] for r in requests[2:]] == ["fields", "reasoning"] * 2
    finally:
        reader.tokens.forget("first")
        reader.tokens.forget("second")
    reply = {"request": {"budget": {"tokenizers": pins}}}
    history = ({"answer": reply},)
    assert reader._served_counters(inputs, history, send)[1] == pins
    with pytest.raises(ValueError, match="invalid_budget"):
        reader._served_counters(inputs, history, lambda _: None)
    with pytest.raises(ValueError, match="invalid_budget"):
        reader._served_counters(inputs, history, lambda body: {**send(body), "fingerprint": "c" * 64})
    with pytest.raises(ValueError, match="invalid_budget"):
        reader._served_counters(inputs, (), lambda body: {**send(body), "context": 1000})
    assert reader._served_counters(inputs, (), lambda _: None) == ({}, {})
    requests.clear()
    assert reader._served_counters(inputs, ({"legacy": {"text": "{}"}},), send) == ({}, {})
    assert reader._served_counters({**inputs, "replayKeyVersion": 2}, (), send) == ({}, {})
    assert requests == []


def test_served_count_unlocks_long_article_recall_before_context_overflow(tmp_path: Path):
    reader = _load_reader()
    # Four short-looking pages in the byte budget. The served tokenizer reports
    # more than 6,144 source tokens, still fitting in the model's full context.
    inputs = _make_fixture(tmp_path, ["Marker 1 " + "x " * 1700])
    inputs["target"]["provider"] = "vllm"
    inputs["replayKeyVersion"] = 3
    inputs["options"]["article"]["row_blocks"] = "auto"
    directory = tmp_path / "result"
    manifest = json.loads((directory / MANIFEST).read_bytes())
    original = json.loads(page_path(directory, 1).read_bytes())
    for i in range(2, 5):
        page = {**original, "page": i}
        raw = json.dumps(page).replace("Marker 1", f"Marker {i}").encode()
        page_path(directory, i).write_bytes(raw)
        manifest["pages"][str(i)] = {"sha256": hashlib.sha256(raw).hexdigest(), "complete": True}
    manifest["page_count"] = 4
    inputs["sourceDigest"] = manifest["digest"] = result_digest(
        {int(i): item["sha256"] for i, item in manifest["pages"].items()})
    (directory / MANIFEST).write_text(json.dumps(manifest), encoding="utf-8")

    def send(body):
        return {"count": 200 + len(body["user"].split()), "context": 32768, "fingerprint": "a" * 64}

    conservative = reader.step(inputs, tmp_path, {}, article_concurrency=2)
    assert len(conservative["pending"]) == 1
    assert all(f"Marker {i}" in conservative["pending"][0]["user"] for i in range(1, 5))
    served, pins = reader._served_counters(inputs, (), send)
    planned = reader.step(inputs, tmp_path, {}, article_concurrency=2, served=served, tokenizer_pins=pins)
    assert len(planned["pending"]) == 2
    for request in planned["pending"]:
        assert request["budget"]["source"] == "vllm:/tokenize"
        assert request["budget"]["counted"] == send(request)["count"]
        assert any(f"Marker {i}" not in request["user"] for i in range(1, 5))


def test_preflight_interruption_keeps_only_valid_paid_peers():
    reader = _load_reader()
    schema = {"type": "object", "required": ["title"]}
    snapshot = {"coverage": {"processingComplete": False}}
    pending = [{"key": key, "schema": schema} for key in ("ok", "bad", "later")]
    result = reader._drain_counting({"snapshot": snapshot, "pending": pending},
                                    {"ok": {"text": '{"title":"x"}'}, "bad": {"text": '{}'}})
    assert result == {"snapshot": snapshot, "pending": [pending[1]], "rejected": ["bad"], "done": False}


def test_article_row_blocks_replay_preserves_cell_evidence(tmp_path: Path):
    reader = _load_reader()
    text = "Code\tQty\nA1\t4\nB2\t7"
    cells = []
    offset = 0
    for row, line in enumerate(text.splitlines()):
        for col, value in enumerate(line.split("\t")):
            cells.append(TableCell(
                cell_id=f"r{row}_c{col}", row=row, column=col, rowspan=1, colspan=1,
                role="data" if row else "column_header", text=value, start=offset, end=offset + len(value),
                bbox_pt=(72 + col * 100, 64 + row * 5, 170 + col * 100, 69 + row * 5),
            ))
            offset += len(value) + 1
    inputs = _make_fixture(tmp_path, [text], table=PageTable(rows=3, columns=2, cells=cells, producer="docling"))
    inputs["replayKeyVersion"] = 3
    inputs["schema"]["schemaNodes"] = [{
        "id": "items", "name": "items", "type": "array", "children": [
            {"id": "code", "name": "code", "type": "string"},
            {"id": "qty", "name": "qty", "type": "integer"},
        ],
    }]
    inputs["options"]["article"]["row_blocks"] = "auto"
    items = [{"code": "A1", "qty": 4}, {"code": "B2", "qty": 7}]
    answers = {}
    for body in ({"items": "@rows"}, {"rows": [{"__row_idx__": i, **item} for i, item in enumerate(items)]}):
        request, = reader.step(inputs, tmp_path, answers)["pending"]
        assert request["stage"] == "record"
        assert body.keys() == request["schema"]["properties"].keys()
        answers[request["key"]] = {"text": json.dumps(body), "inputTokens": 40, "outputTokens": 40}

    result = reader.step(inputs, tmp_path, answers)
    assert result["done"] and result["snapshot"]["coverage"]["processingComplete"]
    value, = result["snapshot"]["values"]
    assert value["modelValue"] == items
    assert {e["producer"]["cell"] for e in value["evidence"]} == {"r1_c0", "r1_c1", "r2_c0", "r2_c1"}
    replay = reader.step(inputs, tmp_path, {}, prior_answers=answers)
    assert not replay["pending"] and replay["snapshot"] == result["snapshot"]


def _reply_ok(req: dict) -> dict:
    user = req["user"]
    props = req["schema"].get("properties", {})
    if req["stage"] == "record":
        has_title = "Atlante" in user
        if "fields" in props:
            body = {
                "fields": {"title": "Atlante" if has_title else None},
                "spans": [{"path": ["title"], "passage": 2, "quote": "Atlante"}] if has_title else [],
            }
        else:
            body = {"title": "Atlante" if has_title else None}
        return {"text": json.dumps(body), "inputTokens": 40, "outputTokens": 40}
    if req["stage"] == "arbitration":
        return {
            "text": json.dumps({k: (v["enum"][0] if "enum" in v else "C1") for k, v in props.items()}),
            "inputTokens": 40,
            "outputTokens": 40,
        }
    if req["stage"] in ("ground", "grounding"):
        def fill(spec: dict):
            if "enum" in spec:
                return spec["enum"][0]
            t = spec.get("type")
            if t == "array" or (isinstance(t, list) and "array" in t):
                return []
            if t == "object":
                return {ck: fill(cv) for ck, cv in spec.get("properties", {}).items()}
            if isinstance(t, list) and "null" in t:
                return None
            if t == "string":
                return "Atlante"
            if t == "integer":
                return 1
            return None

        return {
            "text": json.dumps({k: fill(v) for k, v in props.items()}),
            "inputTokens": 40,
            "outputTokens": 40,
        }
    raise AssertionError(f"unexpected stage: {req['stage']}")


def _reply_length(req: dict) -> dict:
    return {"text": "", "inputTokens": 40, "outputTokens": min(req["max_tokens"], 128), "finish": "length"}


@pytest.mark.parametrize("pins", [{"batches_version": 2, "row_blocks": "auto"}, {"batches_version": 2}, {}])
def test_parallel_article_windows_match_serial_replay_and_preserve_paid_peers(tmp_path: Path, pins):
    reader = _load_reader()
    # Each passage fits but no pair fits in this budget. The first turn therefore
    # has three independent windows and must send only two of them to the worker.
    inputs = _make_fixture(tmp_path, [
        "Title: Atlante. " + "detail " * 625,
        "Second observation. " + "place " * 715,
        "Third section. " + "ground " * 605,
    ], context_tokens=12000)
    inputs["replayKeyVersion"] = 3
    inputs["options"]["article"].pop("batches_version")
    inputs["options"]["article"].update(pins)
    original_options = canonical_json(inputs["options"])
    inputs["reasoningTarget"] = {**inputs["target"], "model": "reasoning"}

    def finish(width):
        answers, rounds = {}, []
        for _ in range(10):
            state = reader.step(inputs, tmp_path, answers, article_concurrency=width)
            if state["done"]:
                return rounds, answers, state["snapshot"]
            batch = state["pending"][:width]
            rounds.append([req["stage"] for req in batch])
            # Deliberately return the second result first.
            for req in reversed(batch):
                assert req["role"] == ("fields" if req["stage"] == "record" else "reasoning")
                answers[req["key"]] = _reply_ok(req)
        raise AssertionError("Article did not finish")

    serial, original, snapshot = finish(1)
    parallel, answers, final = finish(2)
    assert len(parallel) < len(serial)
    assert canonical_json(inputs["options"]) == original_options
    assert answers == original and final == snapshot
    assert final["records"] == [{"title": "Atlante"}] and final["coverage"]["processingComplete"]
    replay = reader.step(inputs, tmp_path, original, article_concurrency=2)
    assert replay["done"] and not replay["pending"] and replay["snapshot"] == snapshot

    first, second = reader.step(inputs, tmp_path, {}, article_concurrency=2)["pending"]
    assert first["stage"] == second["stage"] == "record"
    assert reader.step(inputs, tmp_path, {})["pending"] == [first]
    fresh = {first["key"]: answers[first["key"]], second["key"]: {**answers[second["key"]], "text": '{"wrong":1}'}}
    state = reader.step(inputs, tmp_path, fresh, fresh=fresh, article_concurrency=2)
    assert state["rejected"] == [second["key"]]
    assert state["snapshot"]["records"] == [{"title": "Atlante"}]
    assert first["key"] not in {req["key"] for req in state["pending"]}


def test_unrecovered_leaf_emitted_while_recovered_subdivided_sibling_stays_cached(tmp_path: Path):
    """An independent shorter sibling sharing (stage, record) must not hide an unrecovered truncated leaf,
    while a genuinely recovered subdivided parent stays excluded from `truncated`."""
    reader = _load_reader()
    # Passage 0 is a single long indivisible context group; passages 1+2 form a second shorter 2-passage group
    # once total document length overflows `context_tokens` under `document_overflow="batches"`.
    long_leaf = "Long indivisible prologue. " + ("detail " * 600)
    short_a = "Title: Atlante. " + ("note " * 260)
    short_b = "Author: Mercator. " + ("note " * 260)
    inputs = _make_fixture(
        tmp_path,
        [long_leaf, short_a, short_b],
        context_tokens=12000,
    )
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    leaf_key: str | None = None
    sibling_parent_key: str | None = None
    leaf_len = 0
    sibling_len = 0

    for _ in range(12):
        state = reader.step(inputs, tmp_path, answers, None, fresh)
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            key = req["key"]
            if req["stage"] == "record" and "Long indivisible prologue" in req["user"]:
                # Group 0 (indivisible 1-passage leaf): truncates and cannot halve.
                leaf_key = key
                leaf_len = len(req["user"])
                answers[key] = _reply_length(req)
            elif req["stage"] == "record" and "Atlante" in req["user"] and "Mercator" in req["user"]:
                # Group 1 (independent shorter 2-passage sibling): truncates, halves, and recovers!
                sibling_parent_key = key
                sibling_len = len(req["user"])
                answers[key] = _reply_length(req)
            else:
                answers[key] = _reply_ok(req)
            fresh.add(key)

    assert state["done"] is True
    assert state["snapshot"]["coverage"]["processingComplete"] is False
    assert leaf_key is not None and sibling_parent_key is not None
    assert sibling_len < leaf_len, "fixture must exercise an independent shorter sibling"
    assert state["truncated"] == [leaf_key]
    assert sibling_parent_key not in state["truncated"]


def test_complete_halved_recovery_emits_empty_truncated(tmp_path: Path):
    reader = _load_reader()
    inputs = _make_fixture(tmp_path, ["Title: Atlante", "Author: Mercator"])
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    truncated_once = False

    for _ in range(8):
        state = reader.step(inputs, tmp_path, answers, None, fresh)
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            if not truncated_once and req["stage"] == "record":
                truncated_once = True
                answers[req["key"]] = _reply_length(req)
            else:
                answers[req["key"]] = _reply_ok(req)
            fresh.add(req["key"])

    assert truncated_once is True
    assert state["done"] is True
    assert state["snapshot"]["coverage"]["processingComplete"] is True
    assert state["truncated"] == []


def test_unrecovered_leaf_after_halving_is_emitted_for_retry(tmp_path: Path):
    reader = _load_reader()
    inputs = _make_fixture(tmp_path, ["Title: Atlante", "Author: Mercator"])
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    ok_child_key: str | None = None
    bad_leaf_key: str | None = None

    for _ in range(8):
        state = reader.step(inputs, tmp_path, answers, None, fresh)
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            if req["stage"] == "record" and "Atlante" in req["user"] and "Mercator" in req["user"]:
                answers[req["key"]] = _reply_length(req)
            elif req["stage"] == "record" and "Mercator" in req["user"]:
                bad_leaf_key = req["key"]
                answers[req["key"]] = _reply_length(req)
            else:
                ok_child_key = req["key"]
                answers[req["key"]] = _reply_ok(req)
            fresh.add(req["key"])

    assert state["done"] is True
    assert state["snapshot"]["coverage"]["processingComplete"] is False
    assert bad_leaf_key is not None and ok_child_key is not None
    assert bad_leaf_key in state["truncated"]
    assert ok_child_key not in state["truncated"]


def test_bounded_article_overlaps_one_passage_and_resumes_only_the_unpaid_window(tmp_path):
    reader = _load_reader()
    inputs = _make_fixture(tmp_path, [
        f"part-{n} " + ("Title: Atlante. " if n == 0 else "") + "." * 900 for n in range(5)
    ])
    inputs.update(replayKeyVersion=3, reasoningTarget={**inputs["target"], "model": "reviewer"})
    inputs["options"]["article"] = {
        "context": "bounded", "context_tokens": 8192, "overlap_passages": 1, "grouping": "structural",
        "grounding": "off", "document_overflow": "batches", "object_batches": "split",
    }
    first, second = reader.step(inputs, tmp_path, {}, article_concurrency=2)["pending"]
    for request in (first, second):
        assert request["stage"] == "record" and request["budget"]["context"] == 8192
    assert "part-0" in first["user"] and "part-0" not in second["user"]
    assert "part-2" in first["user"] and "part-2" in second["user"]
    assert "part-4" not in first["user"] and "part-4" in second["user"]

    paid = {first["key"]: _reply_ok(first)}
    partial = _load_reader().step(inputs, tmp_path, paid)
    assert not partial["done"] and partial["pending"] == [second]
    assert not partial["snapshot"]["coverage"]["processingComplete"]
    paid[second["key"]] = _reply_ok(second)
    state = reader.step(inputs, tmp_path, paid)
    check, = state["pending"]
    assert check["stage"] == "arbitration" and check["role"] == "reasoning"
    paid[check["key"]] = _reply_ok(check)
    complete = _load_reader().step(inputs, tmp_path, {}, prior_answers=paid, article_concurrency=2)
    assert complete["done"] and not complete["pending"]
    assert complete["snapshot"]["coverage"]["processingComplete"]
    assert complete["snapshot"]["records"] == [{"title": "Atlante"}]


@pytest.mark.parametrize("method", [
    {"context": "bounded", "context_tokens": 8192, "overlap_passages": 1,
     "grouping": "structural", "grounding": "quoted", "evidence_policy": "schema"},
    {"grounding": "quoted", "grounding_overflow": "windows"},
    {"grounding": "spans", "evidence_policy": "schema", "grounding_overflow": "windows"},
    {"grounding": "semantic", "rendering": "structured"},
    {"grounding": "off"},
])
def test_article_standard_methods_keep_evidence_and_resume_without_rebilling(tmp_path, method):
    reader = _load_reader()
    inputs = _make_fixture(tmp_path, ["Title: Atlante.", "Edition 1924."])
    inputs.update(replayKeyVersion=3, reasoningTarget={**inputs["target"], "model": "reviewer"})
    inputs["options"]["article"] = {"document_overflow": "batches", "object_batches": "split", **method}
    original = canonical_json(inputs["options"])
    first, = reader.step(inputs, tmp_path, {})["pending"]
    assert (first["stage"], first["role"]) == ("record", "fields")
    assert set(first["schema"]["properties"]) == {"title"}
    assert ('<block id="p1_s0"' in first["user"]) == (method.get("rendering") == "structured")
    answers = {first["key"]: _reply_ok(first)}
    state = reader.step(inputs, tmp_path, answers)
    if method["grounding"] == "off":
        assert state["done"] and not state["pending"]
    else:
        verify, = state["pending"]
        assert (verify["stage"], verify["role"]) == ("grounding", "reasoning")
        # A fresh process reconstructs exactly the outstanding verification from
        # the committed field response, even if the worker width changes.
        assert _load_reader().step(inputs, tmp_path, {}, prior_answers=answers,
                                   article_concurrency=2)["pending"] == [verify]
        if method["grounding"] == "semantic":
            answers[verify["key"]] = _reply_ok(verify)
        else:
            body = {"label": "E1", "attribution": True}
            if method["grounding"] == "quoted":
                body["quote"] = "Atlante"
            answers[verify["key"]] = {"text": json.dumps({"C1": body}), "inputTokens": 80, "outputTokens": 30}
        state = reader.step(inputs, tmp_path, answers)
    assert state["done"] and not state["pending"]
    snapshot = state["snapshot"]
    assert snapshot["coverage"]["processingComplete"] and snapshot["records"] == [{"title": "Atlante"}]
    value, = snapshot["values"]
    assert value["modelValue"] == "Atlante"
    if method["grounding"] == "off":
        assert value["grounding"] == "ungrounded" and value["evidence"] == []
    else:
        link, = value["evidence"]
        assert value["grounding"] == "grounded" and link["anchorId"] == "a_p1_s0"
        assert link["producer"]["page"] == 1
        assert link["producer"]["location"] == {
            "raw": "Atlante", "spans": [{"segment": "p1_s0", "start": 7, "end": 14}],
        }
    replay = _load_reader().step(inputs, tmp_path, {}, prior_answers=answers)
    assert replay["done"] and replay["snapshot"] == snapshot and not replay["pending"]
    assert canonical_json(inputs["options"]) == original
    # Method changes invalidate even a byte-identical value prompt.
    updated = {**inputs["options"]["article"], "grounding": "off" if method["grounding"] != "off" else "quoted"}
    updated.pop("evidence_policy", None)
    updated.pop("grounding_overflow", None)
    inputs["options"]["article"] = updated
    next_call, = reader.step(inputs, tmp_path, {}, prior_answers=answers)["pending"]
    assert next_call["stage"] == "record" and next_call["key"] not in answers


@pytest.mark.parametrize("invalid", [
    {"reading": "source_batch"}, {"reading": "source_spans", "rendering": "structured"},
    {"reading": "source_spans", "context": "bounded"}, {"batches_version": 2},
    {"row_blocks": "auto"}, {"form_layout": "spatial"}, {"reply_budget": "context"},
    {"field_localization": "sections"}, {"field_localization": "sections", "allow_partial_localization": True},
])
def test_article_standard_methods_reject_mixed_reader_pins_and_experimental_flags(tmp_path, invalid):
    inputs = _make_fixture(tmp_path, ["Title: Atlante."])
    inputs["options"]["article"] = {"document_overflow": "batches", **invalid}
    with pytest.raises(ValueError, match="unsupported_reader"):
        _load_reader().step(inputs, tmp_path, {})
