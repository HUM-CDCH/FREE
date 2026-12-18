"""Unit tests for Priority 2 parity features in apps/desktop/python/reader.py."""
from __future__ import annotations

from collections import Counter
import hashlib
import importlib.util
import json
from pathlib import Path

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

    def fake_place_links(links, passages, pdf):
        if pdf is None:
            return Counter(spans=len(links), placed=0, scan=0)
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

    # 2. Adopting snapshot with only record 1's value in reprocess_value_ids re-reads ONLY record 1!
    beta_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Beta artifact")
    alpha_val = next(v for v in state1["snapshot"]["values"] if v["modelValue"] == "Alpha artifact")
    answers_v2: dict[str, dict] = {}
    fresh = set()
    reprocess_calls: list[dict] = []
    for _ in range(10):
        state_reproc = reader.step(
            inputs_v2, tmp_path, answers_v2, None, fresh,
            adopted_snapshot=adopted_snap, reprocess_value_ids=[beta_val["id"]],
        )
        if state_reproc["done"]:
            break
        fresh = set()
        for req in state_reproc["pending"]:
            reprocess_calls.append(req)
            answers_v2[req["key"]] = _reply_catalog(req, {"Entry 2:": "Beta updated"})
            fresh.add(req["key"])
    assert state_reproc["done"] is True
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
    assert st_entries["reading"] == [0, 1]
    assert st_entries["recordsFinal"] is True
    assert len(st_entries["plannedUnits"]) == 2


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
