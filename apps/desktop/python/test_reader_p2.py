"""Unit tests for Priority 2 parity features in apps/desktop/python/reader.py."""
from __future__ import annotations

from collections import Counter
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys

import pytest

from kei_exp.canonical import canonical_json
from kei_exp.kie.extract import value_mark
from kei_exp.kie.extract.durable import digest, field_meaning
from kei_exp.pagefile import (
    MANIFEST,
    RESULT_VERSION,
    PageEntry,
    PageResult,
    PageSegment,
    Result,
    Unit,
    page_path,
    result_digest,
)

READER_PATH = Path(__file__).resolve().parent / "reader.py"


def _load_reader():
    spec = importlib.util.spec_from_file_location("free_desktop_reader_p2_test", str(READER_PATH))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.mark.parametrize("reference", [False, True])
def test_article_does_not_split_on_repeated_whitespace_loops(reference):
    from kei_exp.kie.extract import article, calls
    from kei_exp.kie.extract.method import ArticleOptions, REFERENCE
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.passages import Passage

    reader = _load_reader()
    method = REFERENCE if reference else ArticleOptions(context="bounded", document_overflow="batches", object_batches="split")
    tree = {"recordScope": "document", "recordDescription": "An article",
            "schemaNodes": [{"id": "title", "name": "title", "type": "string"}]}
    inputs = dict(schema=tree, sourceRevisionId="s", schemaRevisionId="r", generation="g",
                  selectionId="x", replayKeyVersion=3, strategy="ARTICLE", incompletePages=[],
                  options={"strategy": "article", "article": method.model_dump()},
                  target=dict(model="test", provider="vllm", contextTokens=32768, maxTokens=8192))
    passages = [Passage(id=f"p1_s{i}", page=1, index=i, text=text, label="Text",
                        bbox_pt=(0, i * 10, 100, i * 10 + 9), extent="block")
                for i, text in enumerate(["first", "second"])]
    chat = reader.Offline(url="", model="test", max_tokens=8192)

    def plan(answers):
        runtime = reader.Replay(inputs, "d", answers)
        try:
            result = article.document_root(
                passages, Schema.model_validate(tree), reader.Router(chat, chat, runtime=runtime),
                counters=runtime.budgets, method=method, chunks=2,
            )
        except reader.NeedsCall:
            result = None
        return runtime.pending, result

    initial, _ = plan({})
    (key, base), = initial.items()
    budget = base["budget"]
    cut = dict(text="", finish="length", inputTokens=budget["counted"], outputTokens=22,
               promptDigest=base["promptDigest"], stage="record",
               request=dict(examples=[], omissions=[], budget=budget))
    assert len(plan({key: cut})[0]) == 2  # Ordinary truncation still permits subdivision.
    terminal = {**cut, "terminalWhitespace": True}
    pending, result = plan({key: terminal})
    assert not pending
    assert [c.error for c in result.calls] == [calls.WHITESPACE_LOOP]
    for mode in ("stream", "length"):
        loop = {**cut, "whitespaceLoop": mode}
        if mode == "stream":
            loop.update(inputTokens=None, outputTokens=None)
        pending, result = plan({key: cut, "whitespace:" + key: loop})
        if reference:
            assert len(pending) == 2  # Reference can subdivide an ordinary truncation even after recovery.
        else:
            assert not pending
            assert [c.error for c in result.calls] == [calls.WHITESPACE_LOOP, calls.TRUNCATED_REPLY]
        pending, result = plan({key: terminal, "whitespace:" + key: loop})
        assert not pending
        assert [c.error for c in result.calls] == [calls.WHITESPACE_LOOP, calls.WHITESPACE_LOOP]
        assert not any(c.recovered or c.ok for c in result.calls)


def _make_catalog_fixture(run_dir: Path, pages_texts: dict[int, list[str]], *,
                          replay_key_version: int | None = 2,
                          start_page: int | None = None,
                          selection_id: str = "44444444-4444-4444-8444-444444444444") -> dict:
    gen = "20261218T050000.000000Z-feedface"
    source_sha = hashlib.sha256(b"reader-p2-catalog-pdf").hexdigest()
    res_dir = run_dir / "result"
    (res_dir / "pages").mkdir(parents=True, exist_ok=True)
    hashes: dict[int, str] = {}
    entries: dict[int, PageEntry] = {}
    for page_num, texts in sorted(pages_texts.items()):
        segments = [
            PageSegment(
                text=text,
                html=None,
                markdown=None,
                label="text",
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
            page=page_num,
            size_pt=(595.0, 842.0),
            units=[Unit(index=0, kind="pdf_page", bbox_pt=(0.0, 0.0, 595.0, 842.0), crops=[])],
            segments=segments,
            markdown="\n\n".join(texts),
            complete=True,
            warnings=[],
        )
        pbytes = page.model_dump_json().encode("utf-8")
        page_path(res_dir, page_num).write_bytes(pbytes)
        phash = hashlib.sha256(pbytes).hexdigest()
        hashes[page_num] = phash
        entries[page_num] = PageEntry(sha256=phash, complete=True)
    res_dig = result_digest(hashes)
    recipe = {"source_sha256": source_sha, "selection": "all", "ingest_digest": "0" * 64}
    manifest = Result(
        result_version=RESULT_VERSION,
        generation=gen,
        digest=res_dig,
        fingerprint=hashlib.sha256(canonical_json(recipe)).hexdigest(),
        recipe=recipe,
        source_name="catalog.pdf",
        page_count=len(pages_texts),
        effective={},
        started=None,
        seconds=None,
        status="success",
        incomplete=None,
        pages=entries,
        tokens={},
    )
    (res_dir / MANIFEST).write_bytes(manifest.model_dump_json().encode("utf-8"))
    options: dict = {
        "strategy": "catalog",
        "unified": {
            "defaults": 12,
            "entry_version": 13,
        },
    }
    if start_page is not None:
        options["start_page"] = start_page
    inputs: dict = {
        "projectId": "11111111-1111-4111-8111-111111111111",
        "sourceRevisionId": "22222222-2222-4222-8222-222222222222",
        "schemaRevisionId": "33333333-3333-4333-8333-333333333333",
        "selectionId": selection_id,
        "strategy": "CATALOG",
        "generation": gen,
        "sourceSha256": source_sha,
        "sourceDigest": res_dig,
        "sourceName": "catalog.pdf",
        "incompletePages": [],
        "model": "test-model",
        "maxTokens": 1024,
        "contextTokens": 32768,
        "catalogConcurrency": 1,
        "requestDigest": "req-digest-1",
        "target": {
            "provider": "openai-compatible",
            "model": "test-model",
            "baseUrl": "http://127.0.0.1:1/v1",
            "contextTokens": 32768,
            "maxTokens": 1024,
        },
        "schema": {
            "recordScope": "records",
            "recordDescription": "Museum entries",
            "schemaNodes": [{"id": "title", "name": "title", "type": "string"}],
        },
        "options": options,
    }
    if replay_key_version is not None:
        inputs["replayKeyVersion"] = replay_key_version
    return inputs


def _reply_catalog(req: dict, values_by_marker: dict[str, str]) -> dict:
    stage = req["stage"]
    user = req["user"]
    props = req["schema"].get("properties", {})
    if stage == "discovery" and "places" in props:
        places = []
        for line in user.splitlines():
            if not line.startswith("[L"):
                continue
            label_end = line.index("]")
            line_id = line[1:label_end].split()[0]
            body = line[label_end + 1:].strip()
            for marker in values_by_marker:
                if marker in body:
                    places.append([line_id, "record", marker])
        return {
            "text": json.dumps({"places": places, "begins_inside_record": False, "ends_inside_record": False}),
            "inputTokens": 60,
            "outputTokens": 40,
        }
    if stage in ("entry", "record"):
        matched = None
        for marker, val in values_by_marker.items():
            if marker in user:
                matched = val
                break
        title_spec = props.get("title")
        if isinstance(title_spec, dict) and "properties" in title_spec and "value" in title_spec["properties"]:
            body = {"title": {"value": matched, "quote": matched} if matched is not None else None}
        elif "fields" in props:
            body = {"fields": {"title": matched}, "spans": []}
        else:
            body = {"title": matched}
        return {"text": json.dumps(body), "inputTokens": 60, "outputTokens": 40}
    # Generic fallback for children / verification / arbitration stages
    def fill(spec: dict):
        if "enum" in spec:
            return spec["enum"][0]
        t = spec.get("type")
        if t == "boolean":
            return True
        if t == "array" or (isinstance(t, list) and "array" in t):
            return []
        if t == "object":
            return {k: fill(v) for k, v in spec.get("properties", {}).items()}
        if isinstance(t, list) and "null" in t:
            return None
        if t == "string":
            return "ok"
        if t == "integer":
            return 1
        return None
    return {"text": json.dumps({k: fill(v) for k, v in props.items()}), "inputTokens": 50, "outputTokens": 30}


def test_replay_binding_preserves_legacy_and_excludes_v2_fields(tmp_path: Path):
    reader = _load_reader()
    legacy_inputs = _make_catalog_fixture(tmp_path, {1: ["Entry 1: Alpha"]}, replay_key_version=None)
    source_digest = legacy_inputs["sourceDigest"]
    assert reader._replay_binding(legacy_inputs, source_digest) == digest([legacy_inputs, source_digest])

    v2_a = _make_catalog_fixture(tmp_path, {1: ["Entry 1: Alpha"]}, replay_key_version=2, start_page=1)
    v2_b = {
        **v2_a,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "catalogConcurrency": 4,
        "startPage": 3,
        "requestDigest": "req-digest-2",
        "schemaRevisionId": "66666666-6666-4666-8666-666666666666",
        "schema": {
            **v2_a["schema"],
            "recordDescription": "Updated description",
        },
        "options": {**v2_a["options"], "start_page": 3},
    }
    assert reader._replay_binding(v2_a, source_digest) == reader._replay_binding(v2_b, source_digest)
    assert reader._replay_binding(v2_a, source_digest) != reader._replay_binding(legacy_inputs, source_digest)

    v2_other_model = {**v2_a, "model": "other-model"}
    assert reader._replay_binding(v2_a, source_digest) != reader._replay_binding(v2_other_model, source_digest)


def test_intermediate_place_links_caches_by_canonical_spans_and_keeps_keys_identical(tmp_path: Path, monkeypatch):
    reader = _load_reader()
    inputs = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
        2: ["Entry 2: Beta artifact"],
    })
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}
    dummy_pdf = tmp_path / "dummy.pdf"
    dummy_pdf.write_bytes(b"%PDF-1.4\n")

    place_calls: list[int] = []

    def fake_place_links(links, passages, pdf, *, desktop_deadline=None):
        if pdf is None:
            return Counter(spans=len(links), placed=0, scan=0)
        assert desktop_deadline is not None
        links = list(links)
        place_calls.append(len(links))
        for link in links:
            link["value_boxes_pt"] = [[10.0, 20.0, 100.0, 35.0]]
        return Counter(spans=len(links), placed=len(links), scan=0)

    monkeypatch.setattr(value_mark, "place_links", fake_place_links)

    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    place_cache: dict = {}
    saw_intermediate_boxes = False
    saw_discovery = False
    saw_reading = False
    keys_with_pdf: list[str] = []

    for _ in range(10):
        state = reader.step(inputs, tmp_path, answers, dummy_pdf, fresh, place_cache=place_cache)
        if state["discovery"] is not None:
            saw_discovery = True
        if state["reading"]:
            saw_reading = True
        if not state["done"]:
            for val in state["snapshot"]["values"]:
                for ev in val.get("evidence", ()):
                    if ev["producer"].get("value_boxes_pt") == [[10.0, 20.0, 100.0, 35.0]]:
                        saw_intermediate_boxes = True
        if state["done"]:
            break
        # Answer one pending call at a time to force intermediate snapshot publications!
        req = state["pending"][0]
        keys_with_pdf.append(req["key"])
        answers[req["key"]] = _reply_catalog(req, markers)
        fresh = {req["key"]}

    assert state["done"] is True
    assert saw_discovery is True
    assert saw_reading is True
    assert state["discovery"] is None
    assert state["reading"] == []
    assert state["recordsFinal"] is True
    assert saw_intermediate_boxes is True
    # Every placed link was cached in place_cache, so final snapshot didn't re-place already-cached links!
    assert len(place_cache) == 2
    assert sum(place_calls) == 2

    # Replay keys with pdf=None must be 100% identical to keys with pdf!
    answers_no_pdf: dict[str, dict] = {}
    fresh_no_pdf: set[str] = set()
    keys_no_pdf: list[str] = []
    for _ in range(10):
        st = reader.step(inputs, tmp_path, answers_no_pdf, None, fresh_no_pdf)
        if st["done"]:
            break
        req = st["pending"][0]
        keys_no_pdf.append(req["key"])
        answers_no_pdf[req["key"]] = _reply_catalog(req, markers)
        fresh_no_pdf = {req["key"]}
    assert keys_no_pdf == keys_with_pdf


def test_change_inputs_reuses_historical_coverage_and_prior_answers_without_rebilling(tmp_path: Path):
    reader = _load_reader()
    inputs_v1 = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
        2: ["Entry 2: Beta artifact"],
    }, replay_key_version=2)
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}

    answers_v1: dict[str, dict] = {}
    fresh: set[str] = set()
    for _ in range(10):
        state1 = reader.step(inputs_v1, tmp_path, answers_v1, None, fresh)
        if state1["done"]:
            break
        fresh = set()
        for req in state1["pending"]:
            answers_v1[req["key"]] = _reply_catalog(req, markers)
            fresh.add(req["key"])
    assert state1["done"] is True
    assert len(state1["snapshot"]["values"]) == 2
    adopted_snap = {"id": "snapshot:1", **state1["snapshot"]}

    # 1. Adopting snapshot with reprocess_value_ids=[] masks all completed records -> 0 LLM calls!
    inputs_v2 = {
        **inputs_v1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "catalogConcurrency": 4,
    }
    state_zero_calls = reader.step(
        inputs_v2, tmp_path, {}, None, (),
        adopted_snapshot=adopted_snap, reprocess_value_ids=[],
    )
    assert state_zero_calls["done"] is True
    assert state_zero_calls["pending"] == []
    assert {v["modelValue"] for v in state_zero_calls["snapshot"]["values"]} == {"Alpha artifact", "Beta artifact"}

    # 2. Adopting snapshot with only record 1's value in reprocess_value_ids re-reads ONLY record 1,
    # even when realistic production prior_answers from v1 are passed!
    beta_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Beta artifact")
    alpha_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Alpha artifact")
    answers_v2: dict[str, dict] = {}
    fresh = set()
    reprocess_calls: list[dict] = []
    for _ in range(10):
        state_reproc = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_snap, reprocess_value_ids=[beta_val["id"]],
            prior_answers=answers_v1,
        )
        if state_reproc["done"]:
            break
        fresh = set()
        for req in state_reproc["pending"]:
            reprocess_calls.append(req)
            answers_v2[req["key"]] = _reply_catalog(req, {"Entry 2:": "Beta updated"})
            fresh.add(req["key"])
    assert state_reproc["done"] is True
    assert any(req["stage"] in ("entry", "record") for req in reprocess_calls)
    # Entry 1 (Alpha) was masked out of every prompt!
    assert all("Alpha artifact" not in req["user"] for req in reprocess_calls)
    by_id = {v["id"]: v["modelValue"] for v in state_reproc["snapshot"]["values"]}
    assert by_id[alpha_val["id"]] == "Alpha artifact"
    assert by_id[beta_val["id"]] == "Beta updated"

    # 3. Changing selectionId/catalogConcurrency/startPage with prior_answers reuses ALL v1 answers with 0 new calls!
    inputs_reused = {
        **inputs_v1,
        "selectionId": "77777777-7777-4777-8777-777777777777",
        "catalogConcurrency": 3,
        "startPage": 2,
        "options": {**inputs_v1["options"], "start_page": 2},
    }
    state_reused = reader.step(inputs_reused, tmp_path, {}, None, (), prior_answers=answers_v1)
    assert state_reused["done"] is True
    assert state_reused["pending"] == []


def test_guidance_injected_on_uncached_non_discovery_and_never_invalidates_answered_calls(tmp_path: Path):
    reader = _load_reader()
    inputs = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
        2: ["Entry 2: Beta artifact"],
    })
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}
    title_node = inputs["schema"]["schemaNodes"][0]
    guidance_1 = [{
        "id": "corr-1",
        "included": True,
        "candidate": {
            "fieldId": "title",
            "meaning": field_meaning(title_node),
            "node": title_node,
            "value": "Corrected Alpha",
            "sourceContext": {"source": {"scope": "document", "text": "example"}},
        },
    }]
    guidance_excluded = [{
        "id": "corr-excluded",
        "included": False,
        "candidate": {
            "fieldId": "title",
            "meaning": field_meaning(title_node),
            "node": title_node,
            "value": "Should Not Appear",
        },
    }]

    # Round 1: discovery (windows + children) must NEVER receive guidance even when guidance_1 is active!
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    st_entries_plain = None
    for _ in range(4):
        st_disc = reader.step(inputs, tmp_path, answers, None, fresh, guidance=[*guidance_1, *guidance_excluded])
        assert st_disc["done"] is False
        if all(p["stage"] != "discovery" for p in st_disc["pending"]):
            break
        fresh = set()
        for disc_req in st_disc["pending"]:
            assert disc_req["stage"] == "discovery"
            assert "Researcher correction examples" not in disc_req["system"]
            answers[disc_req["key"]] = _reply_catalog(disc_req, markers)
            fresh.add(disc_req["key"])

    # Round 2: answer first entry WITHOUT guidance.
    st_entries_plain = reader.step(inputs, tmp_path, answers, None, fresh, guidance=[])
    assert len(st_entries_plain["pending"]) == 2
    first_entry = st_entries_plain["pending"][0]
    assert "Researcher correction examples" not in first_entry["system"]
    answers[first_entry["key"]] = _reply_catalog(first_entry, markers)

    # Round 3: now researcher adds guidance_1!
    # - First entry MUST stay cached (NOT re-asked!)
    # - Second uncached entry MUST receive guidance_1 (and NOT guidance_excluded)!
    unit_cache: dict = {}
    st_guided = reader.step(
        inputs, tmp_path, answers, None, {first_entry["key"]},
        guidance=[*guidance_1, *guidance_excluded], unit_cache=unit_cache,
    )
    assert st_guided["done"] is False
    pending_keys = [p["key"] for p in st_guided["pending"]]
    assert first_entry["key"] not in pending_keys
    assert len(st_guided["pending"]) == 1
    second_entry = st_guided["pending"][0]
    assert "Researcher correction examples" in second_entry["system"]
    assert "Corrected Alpha" in second_entry["system"]
    assert "Should Not Appear" not in second_entry["system"]

    # Round 4: answer second entry, then add a SECOND guidance candidate (guidance_2)!
    # Both entries must stay cached with 0 invalidation!
    answers[second_entry["key"]] = _reply_catalog(second_entry, markers)
    guidance_2 = [
        *guidance_1,
        {
            "id": "corr-2",
            "included": True,
            "candidate": {
                "fieldId": "title",
                "meaning": field_meaning(title_node),
                "node": title_node,
                "value": "Corrected Beta",
            },
        },
    ]
    # Simulate a fresh process restart (empty unit_cache) with updated guidance_2!
    st_done = reader.step(inputs, tmp_path, answers, None, {second_entry["key"]}, guidance=guidance_2, unit_cache={})
    assert st_done["done"] is True
    assert st_done["pending"] == []


def test_start_page_orders_nearest_entry_first(tmp_path: Path):
    reader = _load_reader()
    pages = {
        1: ["Entry 1: PageOne"],
        2: [],
        3: [],
        4: [],
        5: ["Entry 5: PageFive"],
    }
    markers = {"Entry 1:": "PageOne", "Entry 5:": "PageFive"}
    inputs_p5 = _make_catalog_fixture(tmp_path, pages, start_page=5)
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    st_entries = None
    for _ in range(6):
        st = reader.step(inputs_p5, tmp_path, answers, None, fresh)
        if st["done"]:
            break
        if any(p["stage"] in ("entry", "record") for p in st["pending"]):
            st_entries = st
            break
        fresh = set()
        for req in st["pending"]:
            answers[req["key"]] = _reply_catalog(req, markers)
            fresh.add(req["key"])

    assert st_entries is not None
    entry_reqs = [p for p in st_entries["pending"] if p["stage"] in ("entry", "record")]
    assert len(entry_reqs) == 2
    assert "PageFive" in entry_reqs[0]["user"]
    assert entry_reqs[0]["entryOrdinal"] == 1
    assert entry_reqs[1]["entryOrdinal"] == 0
    # catalogConcurrency is 1, so only the first dispatched entry (ordinal 1) is actively reading.
    assert st_entries["reading"] == [1]
    assert st_entries["recordsFinal"] is True
    assert len(st_entries["plannedUnits"]) == 2

    # Raising catalogConcurrency to 2 reports both entries as actively reading.
    st_entries_c2 = reader.step({**inputs_p5, "catalogConcurrency": 2}, tmp_path, answers, None, ())
    assert st_entries_c2["reading"] == [0, 1]


def test_explicit_reprocess_bypasses_prior_answers_for_one_record_catalog_and_reuses_discovery(tmp_path: Path):
    """Finding #4: Reprocessing a completed value in a 1-record Catalog with production prior_answers
    must reuse discovery without re-billing while forcing a fresh entry model call."""
    reader = _load_reader()
    inputs_v1 = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
    }, replay_key_version=2)

    answers_v1: dict[str, dict] = {}
    fresh: set[str] = set()
    v1_entry_keys: set[str] = set()
    for _ in range(8):
        state1 = reader.step(inputs_v1, tmp_path, answers_v1, None, fresh)
        if state1["done"]:
            break
        fresh = set()
        for req in state1["pending"]:
            if req["stage"] in ("entry", "record"):
                v1_entry_keys.add(req["key"])
            answers_v1[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            fresh.add(req["key"])
    assert state1["done"] is True
    assert len(v1_entry_keys) == 1
    alpha_val = state1["snapshot"]["values"][0]
    assert alpha_val["modelValue"] == "Alpha artifact"
    adopted_snap = {"id": "snapshot:1", **state1["snapshot"]}

    # Change concurrency (v2 binding preserves identical call keys!) and explicitly reprocess alpha_val.
    inputs_v2 = {
        **inputs_v1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "catalogConcurrency": 4,
    }
    answers_v2: dict[str, dict] = {}
    fresh = set()
    issued_stages: list[str] = []
    issued_keys: list[str] = []
    for _ in range(8):
        state2 = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_snap,
            reprocess_value_ids=[alpha_val["id"]],
            prior_answers=answers_v1,
        )
        if state2["done"]:
            break
        fresh = set()
        for req in state2["pending"]:
            issued_stages.append(req["stage"])
            issued_keys.append(req["key"])
            answers_v2[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha refreshed"})
            fresh.add(req["key"])

    assert state2["done"] is True
    # Discovery stayed cached from prior_answers (0 discovery calls), while the reprocessed entry issued a fresh call
    # despite its exact unit_key existing in prior_answers!
    assert "discovery" not in issued_stages
    assert issued_stages == ["entry"]
    assert set(issued_keys) == v1_entry_keys
    assert state2["snapshot"]["values"][0]["modelValue"] == "Alpha refreshed"

    # Once answered in the current selection (answers_v2), re-running step replays the fresh answer with 0 calls.
    state2_cached = reader.step(
        inputs_v2, tmp_path, answers_v2, None, (),
        adopted_snapshot=adopted_snap,
        reprocess_value_ids=[alpha_val["id"]],
        prior_answers=answers_v1,
    )
    assert state2_cached["done"] is True
    assert state2_cached["pending"] == []
    assert state2_cached["snapshot"]["values"][0]["modelValue"] == "Alpha refreshed"


def test_explicit_reprocess_document_field_bypasses_prior_answers(tmp_path: Path):
    """Finding #4: Reprocessing a completed document-level field must bypass prior_answers for stage='document'."""
    reader = _load_reader()
    inputs_v1 = _make_catalog_fixture(tmp_path, {
        1: ["Catalog Edition 1924", "Entry 1: Alpha artifact"],
    }, replay_key_version=2)
    inputs_v1["schema"]["schemaNodes"].append({
        "id": "edition",
        "name": "edition",
        "type": "string",
        "valueSource": "document",
    })

    def reply(req: dict, edition_val: str) -> dict:
        if req["stage"] == "document":
            return {
                "text": json.dumps({"edition": {"value": edition_val, "quote": "Catalog Edition 1924"}}),
                "inputTokens": 60,
                "outputTokens": 40,
            }
        return _reply_catalog(req, {"Entry 1:": "Alpha artifact"})

    answers_v1: dict[str, dict] = {}
    fresh: set[str] = set()
    v1_doc_keys: set[str] = set()
    for _ in range(10):
        st1 = reader.step(inputs_v1, tmp_path, answers_v1, None, fresh)
        if st1["done"]:
            break
        fresh = set()
        for req in st1["pending"]:
            if req["stage"] == "document":
                v1_doc_keys.add(req["key"])
            answers_v1[req["key"]] = reply(req, "Edition 1924")
            fresh.add(req["key"])
    assert st1["done"] is True
    assert len(v1_doc_keys) == 1
    edition_val = next(v for v in st1["snapshot"]["values"] if v["fieldId"] == "edition")
    assert edition_val["modelValue"] == "Edition 1924"
    adopted_snap = {"id": "snapshot:1", **st1["snapshot"]}

    inputs_v2 = {
        **inputs_v1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "catalogConcurrency": 2,
    }
    answers_v2: dict[str, dict] = {}
    fresh = set()
    stages_v2: list[str] = []
    v2_doc_keys: set[str] = set()
    for _ in range(10):
        st2 = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_snap,
            reprocess_value_ids=[edition_val["id"]],
            prior_answers=answers_v1,
        )
        if st2["done"]:
            break
        fresh = set()
        for req in st2["pending"]:
            stages_v2.append(req["stage"])
            if req["stage"] == "document":
                v2_doc_keys.add(req["key"])
            answers_v2[req["key"]] = reply(req, "Edition 1924 revised")
            fresh.add(req["key"])

    assert st2["done"] is True
    assert "document" in stages_v2
    assert "entry" not in stages_v2
    # The exact document call key existed in prior_answers and was bypassed for explicit reprocessing.
    assert v2_doc_keys == v1_doc_keys
    by_field = {v["fieldId"]: v["modelValue"] for v in st2["snapshot"]["values"]}
    assert by_field["edition"] == "Edition 1924 revised"
    assert by_field["title"] == "Alpha artifact"


def test_mid_attempt_guidance_refresh_and_exclusion_in_interactive_loop(tmp_path: Path):
    """Finding #7: Interactive stdin/stdout loop refreshes guidance on every round reply without invalidating
    already-answered calls, and immediately updates/excludes guidance on pre-planned pending entries."""
    inputs = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
        2: ["Entry 2: Beta artifact"],
        3: ["Entry 3: Gamma artifact"],
    }, replay_key_version=2)
    markers = {
        "Entry 1:": "Alpha artifact",
        "Entry 2:": "Beta artifact",
        "Entry 3:": "Gamma artifact",
    }
    title_node = inputs["schema"]["schemaNodes"][0]
    guidance_1 = [{
        "id": "corr-1",
        "included": True,
        "candidate": {
            "fieldId": "title",
            "meaning": field_meaning(title_node),
            "node": title_node,
            "value": "Guidance One",
        },
    }]
    guidance_2 = [{
        "id": "corr-2",
        "included": True,
        "candidate": {
            "fieldId": "title",
            "meaning": field_meaning(title_node),
            "node": title_node,
            "value": "Guidance Two",
        },
    }]

    proc = subprocess.Popen(
        [sys.executable, str(READER_PATH)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdin is not None and proc.stdout is not None
    try:
        def exchange(msg: dict) -> dict:
            proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
            proc.stdin.flush()
            line = proc.stdout.readline()
            assert line, proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else "empty stdout"
            return json.loads(line.decode("utf-8"))

        # Initial frame: discovery (never receives guidance).
        state = exchange({
            "inputs": inputs,
            "directory": str(tmp_path),
            "pdf": None,
            "answers": {},
            "guidance": guidance_1,
        })
        while not state["done"] and all(p["stage"] == "discovery" for p in state["pending"]):
            assert state["reading"] == []
            assert all("entryOrdinal" not in p for p in state["pending"])
            assert all("Researcher correction examples" not in p["system"] for p in state["pending"])
            disc_replies = {p["key"]: _reply_catalog(p, markers) for p in state["pending"]}
            state = exchange({"answered": disc_replies, "guidance": guidance_1})

        # Entry round 1: all 3 entries are planned in pending, concurrency=1 -> only entry 0 is reading.
        assert state["done"] is False
        assert len(state["pending"]) == 3
        assert state["reading"] == [0]
        assert [p["entryOrdinal"] for p in state["pending"]] == [0, 1, 2]
        req0 = state["pending"][0]
        assert "Guidance One" in req0["system"]
        assert "Guidance Two" not in req0["system"]

        # Answer entry 0 AND replace guidance_1 with guidance_2 mid-attempt!
        state = exchange({
            "answered": {req0["key"]: _reply_catalog(req0, markers)},
            "guidance": guidance_2,
        })

        # Entry round 2: entry 0 stays cached (not re-asked); entry 1 immediately picks up guidance_2!
        assert state["done"] is False
        assert len(state["pending"]) == 2
        assert req0["key"] not in {p["key"] for p in state["pending"]}
        assert state["reading"] == [1]
        req1 = state["pending"][0]
        assert req1["entryOrdinal"] == 1
        assert "Guidance Two" in req1["system"]
        assert "Guidance One" not in req1["system"]

        # Answer entry 1 AND exclude all guidance (empty list) mid-attempt!
        state = exchange({
            "answered": {req1["key"]: _reply_catalog(req1, markers)},
            "guidance": [],
        })

        # Entry round 3: entries 0 and 1 stay cached; entry 2 has NO guidance at all!
        assert state["done"] is False
        assert len(state["pending"]) == 1
        assert state["reading"] == [2]
        req2 = state["pending"][0]
        assert req2["entryOrdinal"] == 2
        assert "Researcher correction examples" not in req2["system"]

        # Answer entry 2 -> completes cleanly.
        state = exchange({
            "answered": {req2["key"]: _reply_catalog(req2, markers)},
            "guidance": [],
        })
        assert state["done"] is True
        assert state["pending"] == []
        assert state["reading"] == []
        assert {v["modelValue"] for v in state["snapshot"]["values"]} == {
            "Alpha artifact", "Beta artifact", "Gamma artifact",
        }
    finally:
        proc.stdin.close()
        proc.wait(timeout=10)
    assert proc.returncode == 0


def test_catalog_reading_caps_to_concurrency_and_emits_entry_ordinal(tmp_path: Path):
    """Finding #18: Pending calls carry entryOrdinal for catalog entries and `reading` reports only the
    active batch capped to catalogConcurrency instead of all queued entries."""
    reader = _load_reader()
    pages = {i: [f"Entry {i}: Item {i}"] for i in range(1, 6)}
    markers = {f"Entry {i}:": f"Item {i}" for i in range(1, 6)}
    inputs = _make_catalog_fixture(tmp_path, pages, replay_key_version=2)

    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    st = None
    for _ in range(6):
        st = reader.step(inputs, tmp_path, answers, None, fresh)
        if st["done"]:
            break
        if all(p["stage"] == "discovery" for p in st["pending"]):
            assert st["reading"] == []
            assert all("entryOrdinal" not in p for p in st["pending"])
            fresh = set()
            for req in st["pending"]:
                answers[req["key"]] = _reply_catalog(req, markers)
                fresh.add(req["key"])
            continue
        break

    assert st is not None and not st["done"]
    assert len(st["pending"]) == 5
    assert [p["entryOrdinal"] for p in st["pending"]] == [0, 1, 2, 3, 4]
    assert st["reading"] == [0]

    st_c2 = reader.step({**inputs, "catalogConcurrency": 2}, tmp_path, answers, None, ())
    assert st_c2["reading"] == [0, 1]

    st_c4 = reader.step({**inputs, "catalogConcurrency": 4}, tmp_path, answers, None, ())
    assert st_c4["reading"] == [0, 1, 2, 3]

    # Concurrency above Desktop's cap of 4 is still clamped to 4.
    st_c9 = reader.step({**inputs, "catalogConcurrency": 9}, tmp_path, answers, None, ())
    assert st_c9["reading"] == [0, 1, 2, 3]


def test_source_only_calls_never_receive_guidance(tmp_path: Path):
    reader = _load_reader()
    inputs = _make_catalog_fixture(tmp_path, {1: ["Entry 1: Alpha"]})
    title_node = inputs["schema"]["schemaNodes"][0]
    guidance = [{
        "id": "corr-1",
        "included": True,
        "candidate": {
            "fieldId": "title",
            "meaning": field_meaning(title_node),
            "node": title_node,
            "value": "Corrected Alpha",
        },
    }]
    replay = reader.Replay(inputs, inputs["sourceDigest"], {}, guidance=guidance)
    chat = reader.Offline(url="", model="test-model", max_tokens=1024)
    schema = {"type": "object", "properties": {"ok": {"type": "boolean"}}, "required": ["ok"]}

    with pytest.raises(reader.NeedsCall):
        replay.complete(chat, stage="grounding", record=0, system="Verify source only.", user="Source text",
                        schema=schema, source_only=True)
    source_only_req = next(iter(replay.pending.values()))
    assert "Researcher correction examples" not in source_only_req["system"]

    replay.pending.clear()
    with pytest.raises(reader.NeedsCall):
        replay.complete(chat, stage="entry", record=0, system="Extract fields.", user="Source text",
                        schema=schema, source_only=False)
    guided_req = next(iter(replay.pending.values()))
    assert "Researcher correction examples" in guided_req["system"]
    assert "Corrected Alpha" in guided_req["system"]


def test_catalog_replanning_drops_obsolete_empty_discovery_scopes(tmp_path: Path):
    """Finding #2(a): Pausing after discovery finds 2 entries (0 saved values) and changing models
    must NOT preserve the obsolete empty 2nd scope when new discovery finds only 1 entry."""
    reader = _load_reader()
    inputs_v1 = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
        2: ["Entry 2: Beta artifact"],
    }, replay_key_version=2)

    # Selection 1: run discovery (finds 2 entries), then pause BEFORE either entry has any saved values.
    answers_v1: dict[str, dict] = {}
    fresh: set[str] = set()
    paused_state = None
    for _ in range(6):
        st = reader.step(inputs_v1, tmp_path, answers_v1, None, fresh)
        if st["done"]:
            break
        if all(p["stage"] != "discovery" for p in st["pending"]):
            paused_state = st
            break
        fresh = set()
        for req in st["pending"]:
            answers_v1[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"})
            fresh.add(req["key"])

    assert paused_state is not None
    assert paused_state["snapshot"]["values"] == []
    assert sorted(paused_state["snapshot"]["recordScopes"].keys()) == ["0", "1"]
    assert len(paused_state["snapshot"]["records"]) == 2
    adopted_empty_snap = {"id": "snapshot:1", **paused_state["snapshot"]}

    # Selection 2: change model, adopt the 0-value snapshot; new discovery finds ONLY 1 entry.
    inputs_v2 = {
        **inputs_v1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "model": "new-model",
        "target": {**inputs_v1["target"], "model": "new-model"},
    }
    answers_v2: dict[str, dict] = {}
    fresh = set()
    state2 = None
    for _ in range(8):
        state2 = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_empty_snap,
            reprocess_value_ids=[],
        )
        if state2["done"]:
            break
        fresh = set()
        for req in state2["pending"]:
            # New model only discovers Entry 1.
            answers_v2[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            fresh.add(req["key"])

    assert state2 is not None and state2["done"] is True
    assert state2["snapshot"]["coverage"]["processingComplete"] is True
    assert list(state2["snapshot"]["recordScopes"].keys()) == ["0"]
    assert state2["snapshot"]["records"] == [{"title": "Alpha artifact"}]
    assert len(state2["snapshot"]["values"]) == 1
    assert len(state2["plannedUnits"]) == 1

    # Also verify: 1 retained record (ordinal 0) + 1 empty discovery-only planned scope (ordinal 1)
    # -> change model -> new discovery on remaining page 2 finds 0 entries -> 1 valid completed record.
    entry0_req = paused_state["pending"][0]
    answers_v1_one = {**answers_v1, entry0_req["key"]: _reply_catalog(entry0_req, {"Entry 1:": "Alpha artifact"})}
    paused_one = reader.step(inputs_v1, tmp_path, answers_v1_one, None, {entry0_req["key"]})
    assert len(paused_one["snapshot"]["values"]) == 1
    assert sorted(paused_one["snapshot"]["recordScopes"].keys()) == ["0", "1"]
    # Simulate a completed retained record 0 alongside an obsolete discovery-only scope 1.
    retained_val = {**paused_one["snapshot"]["values"][0], "grounding": "grounded"}
    adopted_partial_snap = {
        "id": "snapshot:2",
        **paused_one["snapshot"],
        "values": [retained_val],
    }
    answers_v3: dict[str, dict] = {}
    fresh = set()
    state3 = None
    for _ in range(8):
        state3 = reader.step(
            {**inputs_v2, "selectionId": "66666666-6666-4666-8666-666666666666"},
            tmp_path, answers_v3, None, fresh,
            adopted_snapshot=adopted_partial_snap,
            reprocess_value_ids=[],
        )
        if state3["done"]:
            break
        fresh = set()
        for req in state3["pending"]:
            # New model finds 0 entries in the remaining unmasked text.
            answers_v3[req["key"]] = _reply_catalog(req, {})
            fresh.add(req["key"])

    assert state3 is not None and state3["done"] is True
    assert state3["snapshot"]["coverage"]["processingComplete"] is True
    assert list(state3["snapshot"]["recordScopes"].keys()) == ["0"]
    assert state3["snapshot"]["records"] == [{"title": "Alpha artifact"}]
    assert len(state3["snapshot"]["values"]) == 1


def test_selective_reprocessing_preserves_retained_scope_and_record_id_across_intermediate_discovery_prefixes(
    tmp_path: Path,
):
    """Finding #2(b): Intermediate discovery prefixes (`unified-prefix:*`) during selective reprocessing
    must reconcile against retained records without overwriting a retained record's scope or recordId."""
    from kei_exp.kie.extract import retained

    reader = _load_reader()
    # Pad each page so discovery splits into multiple windows and emits `unified-prefix:*` before completion.
    pad = " archive detail text" * 160
    inputs_v1 = _make_catalog_fixture(tmp_path, {
        1: [f"Entry 1: Alpha artifact.{pad}"],
        2: [f"Entry 2: Beta artifact.{pad}", f"Entry 3: Gamma artifact.{pad}"],
        3: [f"Entry 4: Delta artifact.{pad}"],
    }, replay_key_version=2)
    inputs_v1["options"]["unified"]["input_tokens"] = 9000
    markers_v1 = {
        "Entry 1:": "Alpha artifact",
        "Entry 2:": "Beta artifact",
        "Entry 3:": "Gamma artifact",
        "Entry 4:": "Delta artifact",
    }

    answers_v1: dict[str, dict] = {}
    fresh: set[str] = set()
    state1 = None
    for _ in range(30):
        state1 = reader.step(inputs_v1, tmp_path, answers_v1, None, fresh)
        if state1["done"]:
            break
        fresh = set()
        for req in state1["pending"]:
            answers_v1[req["key"]] = _reply_catalog(req, markers_v1)
            fresh.add(req["key"])

    assert state1 is not None and state1["done"] is True
    assert state1["snapshot"]["coverage"]["processingComplete"] is True
    assert len(state1["snapshot"]["values"]) == 4
    adopted_snap = {"id": "snapshot:1", **state1["snapshot"]}
    source_rev = inputs_v1["sourceRevisionId"]

    alpha_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Alpha artifact")
    beta_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Beta artifact")
    gamma_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Gamma artifact")
    delta_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Delta artifact")
    orig_scope_0 = state1["snapshot"]["recordScopes"]["0"]
    orig_scope_1 = state1["snapshot"]["recordScopes"]["1"]
    orig_scope_2 = state1["snapshot"]["recordScopes"]["2"]
    orig_scope_3 = state1["snapshot"]["recordScopes"]["3"]
    assert alpha_val["path"][1] == 0
    assert beta_val["path"][1] == 1
    assert gamma_val["path"][1] == 2
    assert delta_val["path"][1] == 3
    assert alpha_val["recordId"] == retained.record_identity(source_rev, orig_scope_0)

    # Selection 2: change model and selectively reprocess Entries 2..4 (Entry 1 stays retained at ordinal 0!).
    inputs_v2 = {
        **inputs_v1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "model": "new-model",
        "target": {**inputs_v1["target"], "model": "new-model"},
    }
    reprocess_ids = [beta_val["id"], gamma_val["id"], delta_val["id"]]
    markers_v2 = {
        "Entry 2:": "Beta updated",
        "Entry 3:": "Gamma updated",
        "Entry 4:": "Delta updated",
    }

    # Advance one discovery call at a time until `unified-prefix:*` publishes `plannedUnits` before `recordsFinal`.
    answers_v2: dict[str, dict] = {}
    fresh = set()
    st_prefix = None
    for _ in range(12):
        st = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_snap,
            reprocess_value_ids=reprocess_ids,
        )
        if not st["done"] and not st["recordsFinal"] and st.get("plannedUnits"):
            st_prefix = st
            break
        assert not st["done"] and not st["recordsFinal"], "must observe intermediate `unified-prefix:*` before completion"
        # Answer only the first pending discovery call so discovery stays partial!
        disc_req = next(p for p in st["pending"] if p["stage"] == "discovery")
        answers_v2[disc_req["key"]] = _reply_catalog(disc_req, markers_v2)
        fresh = {disc_req["key"]}

    assert st_prefix is not None
    assert st_prefix["done"] is False
    assert st_prefix["recordsFinal"] is False
    assert any(p["stage"] == "discovery" for p in st_prefix["pending"])
    assert any(p["stage"] == "entry" for p in st_prefix["pending"])
    # Retained record 0 MUST keep its exact original scope and recordId (NOT overwritten by Entry 2's raw ordinal 0)!
    assert st_prefix["snapshot"]["recordScopes"]["0"] == orig_scope_0
    assert st_prefix["snapshot"]["recordScopes"]["1"] == orig_scope_1
    assert st_prefix["snapshot"]["recordScopes"]["2"] == orig_scope_2
    assert st_prefix["snapshot"]["recordScopes"]["3"] == orig_scope_3
    assert retained.record_identity(source_rev, st_prefix["snapshot"]["recordScopes"]["0"]) == alpha_val["recordId"]
    # Every value in the intermediate snapshot must match its recordScope's recordId.
    for val in st_prefix["snapshot"]["values"]:
        row_idx = val["path"][1]
        row_scope = st_prefix["snapshot"]["recordScopes"][str(row_idx)]
        assert retained.record_identity(source_rev, row_scope) == val["recordId"]
    # plannedUnits reconciles Entry 2 (raw entryOrdinal 0) to display ordinal 1 while keeping ordinal 0 intact.
    planned_by_ord = {u["ordinal"]: u for u in st_prefix["plannedUnits"]}
    assert planned_by_ord[0]["scope"] == orig_scope_0
    assert "entryOrdinal" not in planned_by_ord[0]
    assert planned_by_ord[1]["scope"] == orig_scope_1
    assert planned_by_ord[1]["entryOrdinal"] == 0

    # Also verify a brand-new boundary discovered during intermediate `unified-prefix` never overwrites
    # any retained record (ordinals 0..3 stay intact and the new scope allocates ordinal 4).
    alt_answers: dict[str, dict] = {}
    alt_fresh: set[str] = set()
    st_prefix_new_scope = None
    for _ in range(12):
        st = reader.step(
            inputs_v2, tmp_path, alt_answers, None, alt_fresh,
            adopted_snapshot=adopted_snap,
            reprocess_value_ids=reprocess_ids,
        )
        if not st["done"] and not st["recordsFinal"] and st.get("plannedUnits"):
            st_prefix_new_scope = st
            break
        disc_req = next(p for p in st["pending"] if p["stage"] == "discovery")
        props = disc_req["schema"].get("properties", {})
        if "places" in props and "Entry 2:" in disc_req["user"]:
            places = []
            for line in disc_req["user"].splitlines():
                if not line.startswith("[L"):
                    continue
                lid = line[1:line.index("]")].split()[0]
                if "Entry 2:" in line:
                    # Start mid-line at "Beta artifact" so the discovered scope has a brand-new recordId.
                    places.append([lid, "record", "Sub-Beta", "Beta artifact"])
                elif "Entry 3:" in line:
                    places.append([lid, "record", "Entry 3:"])
            alt_answers[disc_req["key"]] = {
                "text": json.dumps({"places": places, "begins_inside_record": False, "ends_inside_record": False}),
                "inputTokens": 60,
                "outputTokens": 40,
            }
        else:
            alt_answers[disc_req["key"]] = _reply_catalog(disc_req, markers_v2)
        alt_fresh = {disc_req["key"]}

    assert st_prefix_new_scope is not None
    assert st_prefix_new_scope["snapshot"]["recordScopes"]["0"] == orig_scope_0
    assert st_prefix_new_scope["snapshot"]["recordScopes"]["1"] == orig_scope_1
    assert st_prefix_new_scope["snapshot"]["recordScopes"]["2"] == orig_scope_2
    assert st_prefix_new_scope["snapshot"]["recordScopes"]["3"] == orig_scope_3
    assert "4" in st_prefix_new_scope["snapshot"]["recordScopes"]
    for val in st_prefix_new_scope["snapshot"]["values"]:
        row_idx = val["path"][1]
        row_scope = st_prefix_new_scope["snapshot"]["recordScopes"][str(row_idx)]
        assert retained.record_identity(source_rev, row_scope) == val["recordId"]
    alt_planned = {u["ordinal"]: u for u in st_prefix_new_scope["plannedUnits"]}
    assert alt_planned[0]["scope"] == orig_scope_0
    assert alt_planned[4]["entryOrdinal"] == 0

    # Complete the remaining calls for the standard selective reprocessing run and verify final snapshot.
    fresh = set()
    state2 = st_prefix
    for _ in range(30):
        if state2["done"]:
            break
        fresh = set()
        for req in state2["pending"]:
            answers_v2[req["key"]] = _reply_catalog(req, markers_v2)
            fresh.add(req["key"])
        state2 = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_snap,
            reprocess_value_ids=reprocess_ids,
        )

    assert state2["done"] is True
    assert state2["snapshot"]["coverage"]["processingComplete"] is True
    assert state2["snapshot"]["recordScopes"]["0"] == orig_scope_0
    by_id = {v["id"]: v["modelValue"] for v in state2["snapshot"]["values"]}
    assert by_id[alpha_val["id"]] == "Alpha artifact"
    assert by_id[beta_val["id"]] == "Beta updated"
    assert by_id[gamma_val["id"]] == "Gamma updated"
    assert by_id[delta_val["id"]] == "Delta updated"


def test_truncated_prior_discovery_reply_is_never_reused_across_selections(tmp_path: Path):
    """Finding #5: A truncated (`finish: 'length'`) discovery reply in `prior_answers` must NEVER
    be reused by a subsequent selection, so Retry/concurrency changes always issue a fresh call."""
    reader = _load_reader()
    # Single-line catalog so the discovery window has 1 unit and is indivisible.
    inputs_v1 = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
    }, replay_key_version=2)

    st_v1_init = reader.step(inputs_v1, tmp_path, {}, None, ())
    assert st_v1_init["done"] is False
    assert len(st_v1_init["pending"]) == 1
    disc_req = st_v1_init["pending"][0]
    assert disc_req["stage"] == "discovery"
    disc_key = disc_req["key"]

    # Selection 1 receives an unrecovered truncated reply (`finish: "length"`) for the indivisible discovery call.
    truncated_reply = {
        "text": "",
        "inputTokens": 60,
        "outputTokens": min(disc_req["max_tokens"], 128),
        "finish": "length",
    }
    answers_v1 = {disc_key: truncated_reply}
    st_v1_trunc = reader.step(inputs_v1, tmp_path, answers_v1, None, {disc_key})
    assert st_v1_trunc["done"] is True
    assert st_v1_trunc["snapshot"]["coverage"]["processingComplete"] is False
    assert st_v1_trunc["truncated"] == [disc_key]
    adopted_snap = {"id": "snapshot:1", **st_v1_trunc["snapshot"]}

    # Selection 2 applies a concurrency-only change (v2 binding preserves the exact same `disc_key`)
    # and passes `prior_answers=answers_v1` containing the truncated reply.
    inputs_v2 = {
        **inputs_v1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "catalogConcurrency": 2,
    }
    st_v2 = reader.step(
        inputs_v2, tmp_path, {}, None, (),
        adopted_snapshot=adopted_snap,
        reprocess_value_ids=[],
        prior_answers=answers_v1,
    )
    # Must NOT reuse the truncated reply from prior_answers; must issue a fresh replacement discovery call!
    assert st_v2["done"] is False
    assert st_v2["truncated"] == []
    assert len(st_v2["pending"]) == 1
    assert st_v2["pending"][0]["stage"] == "discovery"
    assert st_v2["pending"][0]["key"] == disc_key

    # Answering the replacement call and subsequent entry completes cleanly.
    answers_v2: dict[str, dict] = {}
    fresh: set[str] = set()
    state_final = st_v2
    for _ in range(8):
        if state_final["done"]:
            break
        fresh = set()
        for req in state_final["pending"]:
            answers_v2[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            fresh.add(req["key"])
        state_final = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_snap,
            reprocess_value_ids=[],
            prior_answers=answers_v1,
        )

    assert state_final["done"] is True
    assert state_final["snapshot"]["coverage"]["processingComplete"] is True
    assert state_final["truncated"] == []
    assert state_final["snapshot"]["values"][0]["modelValue"] == "Alpha artifact"


def test_pending_call_descriptors_emit_prompt_digest_reflecting_guidance(tmp_path: Path):
    """Finding #11: Every emitted call descriptor includes a `promptDigest` incorporating finalized
    system (with injected guidance), user, schema, and max_tokens so distinct prompted requests
    with different guidance produce distinct digests even when sharing a unit key."""
    reader = _load_reader()
    inputs = _make_catalog_fixture(tmp_path, {
        1: ["Entry 1: Alpha artifact"],
    }, replay_key_version=2)
    title_node = inputs["schema"]["schemaNodes"][0]
    guidance_1 = [{
        "id": "corr-1",
        "included": True,
        "candidate": {
            "fieldId": "title",
            "meaning": field_meaning(title_node),
            "node": title_node,
            "value": "Guidance One",
        },
    }]
    guidance_2 = [{
        "id": "corr-2",
        "included": True,
        "candidate": {
            "fieldId": "title",
            "meaning": field_meaning(title_node),
            "node": title_node,
            "value": "Guidance Two",
        },
    }]

    def expected_prompt_digest(req: dict) -> str:
        return digest({
            "system": req["system"],
            "user": req["user"],
            "schema": req["schema"],
            "max_tokens": req["max_tokens"],
        })

    # Discovery calls emit promptDigest (unaffected by guidance) and mark guidance as stage-omitted.
    st_disc_plain = reader.step(inputs, tmp_path, {}, None, (), guidance=[])
    st_disc_guided = reader.step(inputs, tmp_path, {}, None, (), guidance=guidance_1)
    disc_plain = st_disc_plain["pending"][0]
    disc_guided = st_disc_guided["pending"][0]
    assert len(disc_plain["promptDigest"]) == 64
    assert disc_plain["promptDigest"] == expected_prompt_digest(disc_plain)
    assert disc_guided["promptDigest"] == disc_plain["promptDigest"]
    assert disc_guided["guidanceExamples"] == []
    assert disc_guided["guidanceOmissions"] == [{"id": "corr-1", "reason": "stage"}]
    assert disc_guided["budget"]["context"] == inputs["contextTokens"]
    assert disc_guided["budget"]["reserve"] == disc_guided["max_tokens"]

    # Complete discovery so we reach the entry call.
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    for _ in range(4):
        st = reader.step(inputs, tmp_path, answers, None, fresh, guidance=[])
        if all(p["stage"] != "discovery" for p in st["pending"]):
            break
        fresh = set()
        for req in st["pending"]:
            answers[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            fresh.add(req["key"])

    unit_cache: dict = {}
    entry_plain = reader.step(inputs, tmp_path, answers, None, (), guidance=[], unit_cache=unit_cache)["pending"][0]
    entry_g1 = reader.step(inputs, tmp_path, answers, None, (), guidance=guidance_1, unit_cache=unit_cache)["pending"][0]
    entry_g1_cached = reader.step(inputs, tmp_path, answers, None, (), guidance=guidance_1, unit_cache=unit_cache)["pending"][0]
    entry_g2 = reader.step(inputs, tmp_path, answers, None, (), guidance=guidance_2, unit_cache=unit_cache)["pending"][0]
    entry_plain_again = reader.step(inputs, tmp_path, answers, None, (), guidance=[], unit_cache=unit_cache)["pending"][0]

    # Unit key remains stable across guidance changes, while promptDigest accurately distinguishes them.
    assert entry_plain["key"] == entry_g1["key"] == entry_g2["key"] == entry_plain_again["key"]
    assert entry_plain["promptDigest"] == expected_prompt_digest(entry_plain)
    assert entry_g1["promptDigest"] == expected_prompt_digest(entry_g1)
    assert entry_g2["promptDigest"] == expected_prompt_digest(entry_g2)
    assert entry_plain["promptDigest"] != entry_g1["promptDigest"]
    assert entry_g1["promptDigest"] != entry_g2["promptDigest"]
    assert entry_plain["promptDigest"] != entry_g2["promptDigest"]
    assert entry_g1_cached["promptDigest"] == entry_g1["promptDigest"]
    assert entry_plain_again["promptDigest"] == entry_plain["promptDigest"]
    assert len(entry_g1["guidanceExamples"]) == 1
    assert entry_g1["guidanceExamples"][0]["value"] == "Guidance One"
    assert entry_g1["guidanceOmissions"] == []
    assert entry_plain["guidanceExamples"] == []


def test_guided_reply_replays_after_guidance_is_removed(tmp_path):
    """A committed guided reply whose inputTokens exceeded context - base_max_tokens still replays when guidance is later removed."""
    reader = _load_reader()
    inputs = _make_catalog_fixture(tmp_path, {1: ["Entry 1: Alpha artifact"]}, replay_key_version=3)
    # Complete discovery first so we reach the guided entry call.
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    for _ in range(4):
        st = reader.step(inputs, tmp_path, answers, None, fresh, guidance=[])
        if all(p["stage"] != "discovery" for p in st["pending"]):
            break
        fresh = set()
        for req in st["pending"]:
            answers[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            fresh.add(req["key"])
    entry_req = reader.step(inputs, tmp_path, answers, None, (), guidance=[])["pending"][0]
    # Simulate a previously committed guided reply whose inputTokens exceeded context - base_max_tokens
    # because guidance examples expanded the prompt and shrank max_tokens, and guidance was later removed.
    guided_input_tokens = inputs["contextTokens"] - entry_req["max_tokens"] + 50
    base_reply = _reply_catalog(entry_req, {"Entry 1:": "Alpha artifact"})
    answers[entry_req["key"]] = {
        **base_reply,
        "inputTokens": guided_input_tokens,
        "outputTokens": 20,
        "request": {
            "examples": [{"id": "corr-1", "fieldId": "title"}],
            "omissions": [],
            "budget": None,
        },
    }
    resumed = reader.step(inputs, tmp_path, answers, None, (), guidance=[], unit_cache={})
    assert resumed["done"] is True
    assert resumed["snapshot"]["values"][0]["modelValue"] == "Alpha artifact"


def test_catalog_intermediate_checkpoint_retains_earlier_entries_under_counting(tmp_path):
    """H1: Across multiple Desktop rounds inside tokens.counting(), completed entry A must stay in round 2's checkpoint when B completes and C is still pending."""
    from kei_exp.kie.extract import tokens

    reader = _load_reader()
    inputs = _make_catalog_fixture(
        tmp_path,
        {1: ["Entry 1: Alpha artifact", "Entry 2: Beta artifact", "Entry 3: Gamma artifact"]},
        replay_key_version=3,
    )
    # Use a served counter with a stable _serving fingerprint (like Codex/vLLM) so tokens.compiled() is active.
    inputs["target"]["provider"] = "codex-cli"
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    with tokens.counting("desktop", reuse_compiled=False):
        for _ in range(4):
            st = reader.step(inputs, tmp_path, answers, None, fresh, guidance=[])
            if all(p["stage"] != "discovery" for p in st["pending"]):
                break
            fresh = set()
            for req in st["pending"]:
                answers[req["key"]] = _reply_catalog(
                    req,
                    {
                        "Entry 1:": "Alpha artifact",
                        "Entry 2:": "Beta artifact",
                        "Entry 3:": "Gamma artifact",
                    },
                )
                fresh.add(req["key"])
        # Round 1: answer only Entry 1 -> intermediate checkpoint must contain Alpha.
        pending = st["pending"]
        assert len(pending) >= 1
        req1 = pending[0]
        answers[req1["key"]] = _reply_catalog(req1, {"Entry 1:": "Alpha artifact"})
        st1 = reader.step(inputs, tmp_path, answers, None, {req1["key"]}, guidance=[])
        assert st1["done"] is False
        vals1 = [v["modelValue"] for v in st1["snapshot"]["values"]]
        assert "Alpha artifact" in vals1

        # Round 2: answer Entry 2 while Entry 3 remains pending -> checkpoint MUST retain BOTH Alpha and Beta!
        req2 = st1["pending"][0]
        answers[req2["key"]] = _reply_catalog(req2, {"Entry 2:": "Beta artifact"})
        st2 = reader.step(inputs, tmp_path, answers, None, {req2["key"]}, guidance=[])
        assert st2["done"] is False
        vals2 = [v["modelValue"] for v in st2["snapshot"]["values"]]
        assert "Alpha artifact" in vals2 and "Beta artifact" in vals2
