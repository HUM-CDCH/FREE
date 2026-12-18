"""Unit tests for Priority 4 dual-role (`fields` / `reasoning`), per-model budgets, and replayKeyVersion 3 in reader.py."""
from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys

import pytest

from kei_exp.canonical import canonical_json
from kei_exp.kie.extract.claude_code import ClaudeCodeCounter
from kei_exp.kie.extract.codex import CodexCounter
from kei_exp.kie.extract.durable import digest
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
    spec = importlib.util.spec_from_file_location("free_desktop_reader_p4_test", str(READER_PATH))
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _write_result(run_dir: Path, pages_texts: dict[int, list[str]], *, source_name: str) -> tuple[str, str, str]:
    gen = "20261218T090000.000000Z-p4dual01"
    source_sha = hashlib.sha256(f"reader-p4-{source_name}".encode("utf-8")).hexdigest()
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
        source_name=source_name,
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
    return gen, source_sha, res_dig


def _make_catalog_inputs(
    run_dir: Path,
    pages_texts: dict[int, list[str]],
    *,
    target: dict,
    reasoning_target: dict | None = None,
    replay_key_version: int | None = 3,
    entry_version: int = 13,
    unified_extra: dict | None = None,
    include_document_field: bool = False,
    include_top_budget: bool = True,
) -> dict:
    gen, source_sha, res_dig = _write_result(run_dir, pages_texts, source_name="catalog.pdf")
    schema_nodes: list[dict] = [{"id": "title", "name": "title", "type": "string"}]
    if include_document_field:
        schema_nodes.append({"id": "edition", "name": "edition", "type": "string", "valueSource": "document"})
    unified_opts: dict = {"defaults": 12, "entry_version": entry_version}
    if unified_extra:
        unified_opts.update(unified_extra)
    inputs: dict = {
        "projectId": "11111111-1111-4111-8111-111111111111",
        "sourceRevisionId": "22222222-2222-4222-8222-222222222222",
        "schemaRevisionId": "33333333-3333-4333-8333-333333333333",
        "selectionId": "44444444-4444-4444-8444-444444444444",
        "strategy": "CATALOG",
        "generation": gen,
        "sourceSha256": source_sha,
        "sourceDigest": res_dig,
        "sourceName": "catalog.pdf",
        "incompletePages": [],
        "model": target["model"],
        "catalogConcurrency": 1,
        "requestDigest": "req-digest-p4-1",
        "target": dict(target),
        "schema": {
            "recordScope": "records",
            "recordDescription": "Museum entries",
            "schemaNodes": schema_nodes,
        },
        "options": {
            "strategy": "catalog",
            "unified": unified_opts,
        },
    }
    if include_top_budget:
        inputs["maxTokens"] = target["maxTokens"]
        inputs["contextTokens"] = target["contextTokens"]
    if reasoning_target is not None:
        inputs["reasoningTarget"] = dict(reasoning_target)
    if replay_key_version is not None:
        inputs["replayKeyVersion"] = replay_key_version
    return inputs


def _make_article_inputs(
    run_dir: Path,
    texts: list[str],
    *,
    target: dict,
    reasoning_target: dict | None = None,
    replay_key_version: int | None = 3,
    batches_version: int | None = 2,
    include_top_budget: bool = True,
) -> dict:
    gen, source_sha, res_dig = _write_result(run_dir, {1: texts}, source_name="article.pdf")
    article_opts: dict = {
        "context": "full",
        "context_tokens": 12288,
        "overlap_passages": 0,
        "grounding": "semantic",
        "grounding_overflow": "windows",
        "reading": "source_spans",
        "document_overflow": "batches",
    }
    if batches_version is not None:
        article_opts["batches_version"] = batches_version
    inputs: dict = {
        "projectId": "11111111-1111-4111-8111-111111111111",
        "sourceRevisionId": "22222222-2222-4222-8222-222222222222",
        "schemaRevisionId": "33333333-3333-4333-8333-333333333333",
        "selectionId": "44444444-4444-4444-8444-444444444444",
        "strategy": "ARTICLE",
        "generation": gen,
        "sourceSha256": source_sha,
        "sourceDigest": res_dig,
        "sourceName": "article.pdf",
        "incompletePages": [],
        "model": target["model"],
        "requestDigest": "req-digest-article-1",
        "target": dict(target),
        "schema": {
            "recordScope": "document",
            "recordDescription": "Article",
            "schemaNodes": [{"id": "title", "name": "title", "type": "string"}],
        },
        "options": {
            "strategy": "article",
            "article": article_opts,
        },
    }
    if include_top_budget:
        inputs["maxTokens"] = target["maxTokens"]
        inputs["contextTokens"] = target["contextTokens"]
    if reasoning_target is not None:
        inputs["reasoningTarget"] = dict(reasoning_target)
    if replay_key_version is not None:
        inputs["replayKeyVersion"] = replay_key_version
    return inputs


def _reply_catalog(req: dict, values_by_marker: dict[str, str], *, edition: str = "Edition 1924") -> dict:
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
    if stage == "document":
        return {
            "text": json.dumps({"edition": {"value": edition, "quote": "Catalog Edition 1924"}}),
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
    # Generic fallback for children discovery / verification / arbitration stages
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


def _reply_article_with_grounding(req: dict, title_value: str = "Atlante") -> dict:
    """Answer Article `record` without spans so semantic `grounding` runs on the reasoning model."""
    stage = req["stage"]
    props = req["schema"].get("properties", {})
    if stage == "record":
        if "fields" in props:
            body = {"fields": {"title": title_value}, "spans": []}
        else:
            body = {"title": title_value}
        return {"text": json.dumps(body), "inputTokens": 80, "outputTokens": 30}
    if stage == "grounding":
        out = {}
        for key, spec in props.items():
            if spec.get("type") == "array":
                out[key] = []
            elif isinstance(spec.get("enum"), list):
                choices = spec["enum"]
                out[key] = next((c for c in choices if c != "NONE"), choices[0])
            elif spec.get("type") == "object" and isinstance(spec.get("properties"), dict):
                sub = spec["properties"]
                choices = sub.get("label", {}).get("enum", ["NONE"])
                label = next((c for c in choices if c != "NONE"), choices[0])
                item: dict = {"label": label, "attribution": label != "NONE"}
                if "quote" in sub:
                    item["quote"] = title_value
                out[key] = item
        return {"text": json.dumps(out), "inputTokens": 90, "outputTokens": 35}
    if stage == "arbitration":
        return {
            "text": json.dumps({k: (v["enum"][0] if "enum" in v else "C1") for k, v in props.items()}),
            "inputTokens": 70,
            "outputTokens": 25,
        }
    raise AssertionError(f"unexpected stage: {stage}")


def test_dual_target_catalog_emits_distinct_roles_and_respects_large_per_role_budgets(tmp_path: Path):
    """Dual-target Catalog uses fields target (200k/64k) for entry/document and reasoning target (1M/65k) for discovery."""
    reader = _load_reader()
    fields_target = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "name": "Anthropic Fields",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    reasoning_target = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Google Reasoning",
        "provider": "google",
        "model": "gemini-2.5-pro",
        "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
        "contextTokens": 1_048_576,
        "maxTokens": 65_536,
        "credential": "remembered",
    }
    inputs = _make_catalog_inputs(
        tmp_path,
        {1: ["Catalog Edition 1924", "Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
        target=fields_target,
        reasoning_target=reasoning_target,
        replay_key_version=3,
        entry_version=13,
        include_document_field=True,
    )
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}

    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    emitted: list[dict] = []
    state = None
    for _ in range(12):
        state = reader.step(inputs, tmp_path, answers, None, fresh)
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            emitted.append(req)
            answers[req["key"]] = _reply_catalog(req, markers)
            fresh.add(req["key"])

    assert state is not None and state["done"] is True
    assert state["snapshot"]["coverage"]["processingComplete"] is True
    by_stage = {req["stage"]: req for req in emitted}
    assert "discovery" in by_stage
    assert "entry" in by_stage
    assert "document" in by_stage

    # Discovery runs on reasoning target with 1M context budget.
    disc = by_stage["discovery"]
    assert disc["role"] == "reasoning"
    assert disc["budget"]["context"] == 1_048_576
    assert disc["max_tokens"] <= 65_536

    # Entry & document run on fields target with 200k context and 64k output limit (no 8192 ceiling!).
    entry = by_stage["entry"]
    assert entry["role"] == "fields"
    assert entry["budget"]["context"] == 200_000
    assert entry["max_tokens"] == 64_000
    assert entry["budget"]["reserve"] == 64_000

    doc = by_stage["document"]
    assert doc["role"] == "fields"
    assert doc["budget"]["context"] == 200_000

    by_field = [(v["fieldId"], v["modelValue"]) for v in state["snapshot"]["values"]]
    assert ("edition", "Edition 1924") in by_field
    assert ("title", "Alpha artifact") in by_field
    assert ("title", "Beta artifact") in by_field


def test_dual_target_article_emits_fields_and_reasoning_roles_with_separate_budgets(tmp_path: Path):
    """Dual-target Article emits `role='fields'` for `record` and `role='reasoning'` for `grounding`."""
    reader = _load_reader()
    fields_target = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "name": "OpenAI Fields",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    reasoning_target = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Anthropic Reasoning",
        "provider": "anthropic",
        "model": "claude-opus-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    inputs = _make_article_inputs(
        tmp_path,
        ["Title: Atlante", "Published in 1595."],
        target=fields_target,
        reasoning_target=reasoning_target,
        replay_key_version=3,
        batches_version=2,
    )

    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    emitted: list[dict] = []
    state = None
    for _ in range(10):
        state = reader.step(inputs, tmp_path, answers, None, fresh)
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            emitted.append(req)
            answers[req["key"]] = _reply_article_with_grounding(req, "Atlante")
            fresh.add(req["key"])

    assert state is not None and state["done"] is True
    assert state["snapshot"]["coverage"]["processingComplete"] is True
    record_calls = [r for r in emitted if r["stage"] == "record"]
    grounding_calls = [r for r in emitted if r["stage"] == "grounding"]
    assert len(record_calls) >= 1
    assert len(grounding_calls) >= 1

    # Record call uses fields target budget (128k / 16k).
    assert all(r["role"] == "fields" for r in record_calls)
    assert record_calls[0]["budget"]["context"] == 128_000
    assert record_calls[0]["max_tokens"] == 16_384

    # Grounding call uses reasoning target budget (200k / 64k).
    assert all(r["role"] == "reasoning" for r in grounding_calls)
    assert grounding_calls[0]["budget"]["context"] == 200_000
    assert grounding_calls[0]["max_tokens"] <= 64_000

    assert state["snapshot"]["records"] == [{"title": "Atlante"}]


def test_per_role_counters_codex_and_claude_code_and_large_catalog_overrides(tmp_path: Path):
    """Per-role counters pick CodexCounter / ClaudeCodeCounter / Budget independently and honor large unified overrides."""
    reader = _load_reader()
    fields_target = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "codex-cli",
        "model": "gpt-5.3-codex",
        "baseUrl": "codex://local",
        "contextTokens": 400_000,
        "maxTokens": 32_768,
        "credential": "none",
    }
    reasoning_target = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "provider": "claude-code",
        "model": "claude-sonnet-4-5",
        "baseUrl": "claude://local",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "none",
    }
    inputs = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha artifact"]},
        target=fields_target,
        reasoning_target=reasoning_target,
        replay_key_version=3,
        unified_extra={"input_tokens": 120_000, "output_tokens": 32_768},
        include_top_budget=False,
    )
    replay = reader.Replay(inputs, inputs["sourceDigest"], {})
    assert replay.dual_target is True
    assert isinstance(replay.budgets["fields"], CodexCounter)
    assert replay.budgets["fields"].context_tokens == 400_000
    assert isinstance(replay.budgets["reasoning"], ClaudeCodeCounter)
    assert replay.budgets["reasoning"].context_tokens == 200_000

    # Discovery calls use ClaudeCodeCounter (4096 framing) and 200k context.
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    st = reader.step(inputs, tmp_path, answers, None, fresh)
    assert st["done"] is False
    saw_discovery = False
    for _ in range(4):
        if all(p["stage"] != "discovery" for p in st["pending"]):
            break
        fresh = set()
        for disc in st["pending"]:
            assert disc["stage"] == "discovery"
            assert disc["role"] == "reasoning"
            assert disc["budget"]["context"] == 200_000
            assert disc["max_tokens"] == 32_768
            assert 4096 < disc["budget"]["counted"] < 12288
            # Answer discovery with usage larger than any legacy 32k/8k cap; validates against reasoning's 200k/64k!
            disc_reply = _reply_catalog(disc, {"Entry 1:": "Alpha artifact"})
            disc_reply["inputTokens"] = 50_000
            disc_reply["outputTokens"] = 20_000
            answers[disc["key"]] = disc_reply
            fresh.add(disc["key"])
            saw_discovery = True
        st = reader.step(inputs, tmp_path, answers, None, fresh)

    assert saw_discovery is True
    # Entry call uses CodexCounter (12288 framing) and 400k context with 32768 output override.
    assert st["done"] is False
    entry = st["pending"][0]
    assert entry["stage"] == "entry"
    assert entry["role"] == "fields"
    assert entry["budget"]["context"] == 400_000
    assert entry["max_tokens"] == 32_768
    assert entry["budget"]["counted"] > 12288


def test_asymmetric_per_role_reply_validation(tmp_path: Path):
    """Reply token validation enforces each role's own contextTokens and maxTokens independently."""
    reader = _load_reader()
    # Fields has a LARGE budget (200k / 64k), while reasoning has a SMALLER budget (32k / 2048).
    fields_target = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    reasoning_target = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "provider": "ollama",
        "model": "qwen2.5:14b",
        "baseUrl": "http://127.0.0.1:11434",
        "contextTokens": 32_768,
        "maxTokens": 2_048,
        "credential": "none",
    }
    inputs = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha artifact"]},
        target=fields_target,
        reasoning_target=reasoning_target,
        replay_key_version=3,
        include_top_budget=False,
    )
    st1 = reader.step(inputs, tmp_path, {}, None, ())
    disc = st1["pending"][0]
    assert disc["stage"] == "discovery"
    assert disc["role"] == "reasoning"
    assert disc["budget"]["context"] == 32_768
    assert disc["max_tokens"] == 2_048

    # Output tokens > reasoning's 2048 max_tokens MUST be rejected even though fields allows 64k!
    bad_disc_reply = _reply_catalog(disc, {"Entry 1:": "Alpha artifact"})
    bad_disc_reply["outputTokens"] = 2_049
    with pytest.raises(ValueError, match="invalid_answer"):
        reader.step(inputs, tmp_path, {disc["key"]: bad_disc_reply}, None, {disc["key"]})

    # Finish discovery within reasoning's budget, then verify fields accepts large outputTokens up to 64k.
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    st = st1
    for _ in range(4):
        if all(p["stage"] != "discovery" for p in st["pending"]):
            break
        fresh = set()
        for req in st["pending"]:
            answers[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            fresh.add(req["key"])
        st = reader.step(inputs, tmp_path, answers, None, fresh)

    entry = st["pending"][0]
    assert entry["stage"] == "entry"
    assert entry["role"] == "fields"
    assert entry["budget"]["context"] == 200_000
    assert entry["max_tokens"] == 64_000

    large_fields_reply = _reply_catalog(entry, {"Entry 1:": "Alpha artifact"})
    large_fields_reply["inputTokens"] = 60_000
    large_fields_reply["outputTokens"] = 30_000
    answers[entry["key"]] = large_fields_reply
    st_done = reader.step(inputs, tmp_path, answers, None, {entry["key"]})
    assert st_done["done"] is True
    assert st_done["snapshot"]["coverage"]["processingComplete"] is True


def test_replay_binding_v1_v2_v3_and_selective_role_invalidation(tmp_path: Path):
    """v1/v2 bindings stay verbatim; v3 isolates fields vs reasoning so switching one role preserves the other's answers."""
    reader = _load_reader()
    fields_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "name": "Fields One",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    fields_b = {
        **fields_a,
        "model": "gpt-4o",
        "maxTokens": 32_768,
    }
    reasoning_a = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Reasoning One",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    reasoning_b = {
        **reasoning_a,
        "model": "claude-opus-4-5",
    }

    # 1. Legacy v1 and single-target v2 remain verbatim.
    v1_inputs = _make_catalog_inputs(tmp_path, {1: ["Entry 1: Alpha"]}, target=fields_a, replay_key_version=None)
    src_digest = v1_inputs["sourceDigest"]
    assert reader._replay_binding(v1_inputs, src_digest) == digest([v1_inputs, src_digest])
    assert reader._replay_binding(v1_inputs, src_digest, role="fields") == digest([v1_inputs, src_digest])
    assert reader._replay_binding(v1_inputs, src_digest, role="reasoning") == digest([v1_inputs, src_digest])

    v2_inputs = _make_catalog_inputs(tmp_path, {1: ["Entry 1: Alpha"]}, target=fields_a, replay_key_version=2)
    expected_v2 = digest([
        {k: v for k, v in v2_inputs.items() if k not in reader._V2_EXCLUDED_BINDING_KEYS},
        src_digest,
    ])
    assert reader._replay_binding(v2_inputs, src_digest) == expected_v2
    assert reader._replay_binding(v2_inputs, src_digest, role="fields") == expected_v2
    assert reader._replay_binding(v2_inputs, src_digest, role="reasoning") == expected_v2

    # 2. v3 excludes volatile selection/layout fields AND cosmetic connection `name`.
    v3_base = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha"], 2: ["Entry 2: Beta"]},
        target=fields_a,
        reasoning_target=reasoning_a,
        replay_key_version=3,
    )
    v3_renamed = {
        **v3_base,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "catalogConcurrency": 4,
        "startPage": 2,
        "requestDigest": "req-digest-changed",
        "schemaRevisionId": "66666666-6666-4666-8666-666666666666",
        "schema": {**v3_base["schema"], "recordDescription": "Updated description"},
        "options": {**v3_base["options"], "start_page": 2},
        "target": {**fields_a, "name": "Renamed Fields"},
        "reasoningTarget": {**reasoning_a, "name": "Renamed Reasoning"},
    }
    for role in (None, "fields", "reasoning"):
        assert reader._replay_binding(v3_base, src_digest, role=role) == reader._replay_binding(
            v3_renamed, src_digest, role=role,
        )

    # Top-level maxTokens/contextTokens omitted (as in worker.ts stdin) matches when present.
    v3_no_top = {k: v for k, v in v3_base.items() if k not in ("maxTokens", "contextTokens")}
    for role in (None, "fields", "reasoning"):
        assert reader._replay_binding(v3_base, src_digest, role=role) == reader._replay_binding(
            v3_no_top, src_digest, role=role,
        )

    # 3. Switching ONLY reasoningTarget changes reasoning binding while leaving fields binding identical.
    v3_switch_reasoning = {**v3_base, "reasoningTarget": reasoning_b}
    assert reader._replay_binding(v3_base, src_digest, role="fields") == reader._replay_binding(
        v3_switch_reasoning, src_digest, role="fields",
    )
    assert reader._replay_binding(v3_base, src_digest, role="reasoning") != reader._replay_binding(
        v3_switch_reasoning, src_digest, role="reasoning",
    )
    assert reader._replay_binding(v3_base, src_digest) != reader._replay_binding(v3_switch_reasoning, src_digest)

    # 4. Switching ONLY target (fields) changes fields binding while leaving reasoning binding identical.
    v3_switch_fields = {
        **v3_base,
        "target": fields_b,
        "model": fields_b["model"],
        "maxTokens": fields_b["maxTokens"],
        "contextTokens": fields_b["contextTokens"],
    }
    assert reader._replay_binding(v3_base, src_digest, role="reasoning") == reader._replay_binding(
        v3_switch_fields, src_digest, role="reasoning",
    )
    assert reader._replay_binding(v3_base, src_digest, role="fields") != reader._replay_binding(
        v3_switch_fields, src_digest, role="fields",
    )
    assert reader._replay_binding(v3_base, src_digest) != reader._replay_binding(v3_switch_fields, src_digest)

    # 5. Unsupported replayKeyVersion values raise unsupported_reader.
    for bad_ver in (1, 4, "3", True):
        with pytest.raises(ValueError, match="unsupported_reader"):
            reader._replay_binding({**v3_base, "replayKeyVersion": bad_ver}, src_digest)


def test_catalog_model_switch_reuses_untouched_role_answers_via_prior_answers(tmp_path: Path):
    """End-to-end Catalog v3: switching reasoning preserves fields answers; switching fields preserves discovery answers."""
    reader = _load_reader()
    fields_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "name": "Fields A",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    fields_b = {**fields_a, "model": "gpt-4o", "maxTokens": 32_768}
    reasoning_a = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Reasoning A",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    reasoning_b = {**reasoning_a, "model": "claude-opus-4-5"}
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}

    inputs_run1 = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
        target=fields_a,
        reasoning_target=reasoning_a,
        replay_key_version=3,
    )
    answers_run1: dict[str, dict] = {}
    fresh: set[str] = set()
    for _ in range(10):
        st1 = reader.step(inputs_run1, tmp_path, answers_run1, None, fresh)
        if st1["done"]:
            break
        fresh = set()
        for req in st1["pending"]:
            answers_run1[req["key"]] = _reply_catalog(req, markers)
            fresh.add(req["key"])
    assert st1["done"] is True
    assert {v["modelValue"] for v in st1["snapshot"]["values"]} == {"Alpha artifact", "Beta artifact"}

    # A. Switch ONLY reasoning (A -> B): ONLY discovery re-runs; ALL fields (entry) answers stay preserved!
    inputs_switch_reasoning = {
        **inputs_run1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "reasoningTarget": reasoning_b,
    }
    answers_r2: dict[str, dict] = {}
    fresh = set()
    issued_r2: list[tuple[str, str]] = []
    for _ in range(10):
        st2 = reader.step(inputs_switch_reasoning, tmp_path, answers_r2, None, fresh, prior_answers=answers_run1)
        if st2["done"]:
            break
        fresh = set()
        for req in st2["pending"]:
            issued_r2.append((req["role"], req["stage"]))
            answers_r2[req["key"]] = _reply_catalog(req, markers)
            fresh.add(req["key"])
    assert st2["done"] is True
    assert issued_r2 and all(role == "reasoning" and stage == "discovery" for role, stage in issued_r2)
    assert {v["modelValue"] for v in st2["snapshot"]["values"]} == {"Alpha artifact", "Beta artifact"}

    # B. Switch ONLY fields (A -> B): ONLY entry calls re-run; discovery stays 100% preserved!
    inputs_switch_fields = {
        **inputs_run1,
        "selectionId": "66666666-6666-4666-8666-666666666666",
        "target": fields_b,
        "model": fields_b["model"],
        "maxTokens": fields_b["maxTokens"],
        "contextTokens": fields_b["contextTokens"],
    }
    answers_r3: dict[str, dict] = {}
    fresh = set()
    issued_r3: list[tuple[str, str]] = []
    for _ in range(10):
        st3 = reader.step(inputs_switch_fields, tmp_path, answers_r3, None, fresh, prior_answers=answers_run1)
        if st3["done"]:
            break
        fresh = set()
        for req in st3["pending"]:
            issued_r3.append((req["role"], req["stage"]))
            answers_r3[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha v2", "Entry 2:": "Beta v2"})
            fresh.add(req["key"])
    assert st3["done"] is True
    assert issued_r3 and all(role == "fields" and stage == "entry" for role, stage in issued_r3)
    assert {v["modelValue"] for v in st3["snapshot"]["values"]} == {"Alpha v2", "Beta v2"}

    # C. Cosmetic connection rename + selection/startPage/concurrency changes reuse ALL answers with 0 calls!
    inputs_cosmetic = {
        **inputs_run1,
        "selectionId": "77777777-7777-4777-8777-777777777777",
        "catalogConcurrency": 4,
        "startPage": 2,
        "options": {**inputs_run1["options"], "start_page": 2},
        "target": {**fields_a, "name": "Cosmetic Rename Fields"},
        "reasoningTarget": {**reasoning_a, "name": "Cosmetic Rename Reasoning"},
    }
    st_zero = reader.step(inputs_cosmetic, tmp_path, {}, None, (), prior_answers=answers_run1)
    assert st_zero["done"] is True
    assert st_zero["pending"] == []


def test_article_model_switch_reuses_untouched_role_answers_via_prior_answers(tmp_path: Path):
    """End-to-end Article v3: switching reasoning re-runs only grounding; switching fields re-runs only record."""
    reader = _load_reader()
    fields_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "name": "Fields A",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    fields_b = {**fields_a, "model": "gpt-4o"}
    reasoning_a = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Reasoning A",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    reasoning_b = {**reasoning_a, "model": "claude-opus-4-5"}

    inputs_run1 = _make_article_inputs(
        tmp_path,
        ["Title: Atlante", "Published in 1595."],
        target=fields_a,
        reasoning_target=reasoning_a,
        replay_key_version=3,
    )
    answers_run1: dict[str, dict] = {}
    fresh: set[str] = set()
    for _ in range(10):
        st1 = reader.step(inputs_run1, tmp_path, answers_run1, None, fresh)
        if st1["done"]:
            break
        fresh = set()
        for req in st1["pending"]:
            answers_run1[req["key"]] = _reply_article_with_grounding(req, "Atlante")
            fresh.add(req["key"])
    assert st1["done"] is True
    assert st1["snapshot"]["records"] == [{"title": "Atlante"}]

    # Switch ONLY reasoning (A -> B): record (fields) is preserved; ONLY grounding (reasoning) re-runs!
    inputs_switch_reasoning = {
        **inputs_run1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "reasoningTarget": reasoning_b,
    }
    answers_r2: dict[str, dict] = {}
    fresh = set()
    issued_r2: list[tuple[str, str]] = []
    for _ in range(10):
        st2 = reader.step(inputs_switch_reasoning, tmp_path, answers_r2, None, fresh, prior_answers=answers_run1)
        if st2["done"]:
            break
        fresh = set()
        for req in st2["pending"]:
            issued_r2.append((req["role"], req["stage"]))
            answers_r2[req["key"]] = _reply_article_with_grounding(req, "Atlante")
            fresh.add(req["key"])
    assert st2["done"] is True
    assert issued_r2 and all(role == "reasoning" and stage == "grounding" for role, stage in issued_r2)

    # Switch ONLY fields (A -> B): record (fields) re-runs; when it returns the same value, grounding stays preserved!
    inputs_switch_fields = {
        **inputs_run1,
        "selectionId": "66666666-6666-4666-8666-666666666666",
        "target": fields_b,
        "model": fields_b["model"],
    }
    answers_r3: dict[str, dict] = {}
    fresh = set()
    issued_r3: list[tuple[str, str]] = []
    for _ in range(10):
        st3 = reader.step(inputs_switch_fields, tmp_path, answers_r3, None, fresh, prior_answers=answers_run1)
        if st3["done"]:
            break
        fresh = set()
        for req in st3["pending"]:
            issued_r3.append((req["role"], req["stage"]))
            answers_r3[req["key"]] = _reply_article_with_grounding(req, "Atlante")
            fresh.add(req["key"])
    assert st3["done"] is True
    assert issued_r3 and all(role == "fields" and stage == "record" for role, stage in issued_r3)


def test_single_target_and_identical_reasoning_target_emit_fields_role_and_preserve_legacy_pins(tmp_path: Path):
    """Absent or identical reasoningTarget preserves single-target Router(chat, chat) with role='fields' on all calls."""
    reader = _load_reader()
    single_target = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "name": "Primary",
        "provider": "openai-compatible",
        "model": "qwen2.5-32b",
        "baseUrl": "http://127.0.0.1:8000/v1",
        "contextTokens": 32_768,
        "maxTokens": 4_096,
        "credential": "none",
    }

    # 1. Absent reasoningTarget (legacy v2 + entry_version 12).
    inputs_absent = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha artifact"]},
        target=single_target,
        reasoning_target=None,
        replay_key_version=2,
        entry_version=12,
    )
    replay_absent = reader.Replay(inputs_absent, inputs_absent["sourceDigest"], {})
    assert replay_absent.dual_target is False
    assert replay_absent.budgets["fields"] is replay_absent.budgets["reasoning"]

    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    roles_absent: list[tuple[str, str]] = []
    for _ in range(8):
        st = reader.step(inputs_absent, tmp_path, answers, None, fresh)
        if st["done"]:
            break
        fresh = set()
        for req in st["pending"]:
            roles_absent.append((req["stage"], req["role"]))
            answers[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            fresh.add(req["key"])
    assert st["done"] is True
    assert any(stage == "discovery" for stage, _ in roles_absent)
    assert any(stage == "entry" for stage, _ in roles_absent)
    assert all(role == "fields" for _, role in roles_absent)

    # 2. Identical reasoningTarget (differing only in cosmetic `name`) is treated as single-target.
    inputs_same = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha artifact"]},
        target=single_target,
        reasoning_target={**single_target, "name": "Alias Name"},
        replay_key_version=2,
        entry_version=13,
    )
    replay_same = reader.Replay(inputs_same, inputs_same["sourceDigest"], {})
    assert replay_same.dual_target is False
    assert replay_same.budgets["fields"] is replay_same.budgets["reasoning"]
    st_same = reader.step(inputs_same, tmp_path, {}, None, ())
    assert st_same["pending"][0]["stage"] == "discovery"
    assert st_same["pending"][0]["role"] == "fields"

    # 3. Article legacy batches_version=None remains accepted; unsupported entry_version/batches_version rejected.
    art_legacy = _make_article_inputs(
        tmp_path,
        ["Title: Atlante"],
        target=single_target,
        reasoning_target=None,
        replay_key_version=None,
        batches_version=None,
    )
    st_art = reader.step(art_legacy, tmp_path, {}, None, ())
    assert st_art["pending"][0]["role"] == "fields"

    bad_entry = {**inputs_absent, "options": {"strategy": "catalog", "unified": {"defaults": 12, "entry_version": 11}}}
    with pytest.raises(ValueError, match="unsupported_reader"):
        reader.step(bad_entry, tmp_path, {}, None, ())

    bad_batch = {
        **art_legacy,
        "options": {"strategy": "article", "article": {**art_legacy["options"]["article"], "batches_version": 1}},
    }
    with pytest.raises(ValueError, match="unsupported_reader"):
        reader.step(bad_batch, tmp_path, {}, None, ())


def test_invalid_budgets_on_target_or_reasoning_target_rejected(tmp_path: Path):
    reader = _load_reader()
    valid_target = {
        "provider": "openai",
        "model": "gpt-4o",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
    }
    base = _make_catalog_inputs(tmp_path, {1: ["Entry 1: Alpha"]}, target=valid_target, replay_key_version=3)

    bad_cases = [
        {**base, "reasoningTarget": "not-a-dict"},
        {**base, "reasoningTarget": {**valid_target, "maxTokens": 0}},
        {**base, "reasoningTarget": {**valid_target, "maxTokens": 128_000}},
        {**base, "reasoningTarget": {**valid_target, "contextTokens": True}},
        {**base, "reasoningTarget": {**valid_target, "model": ""}},
        {**base, "target": {**valid_target, "maxTokens": 128_000}, "maxTokens": 128_000},
    ]
    for bad in bad_cases:
        with pytest.raises(ValueError, match="invalid_budget"):
            reader.step(bad, tmp_path, {}, None, ())


def test_subprocess_main_dual_target_round_trip(tmp_path: Path):
    """Interactive stdin/stdout loop (matching worker.ts wire format without top-level budget fields) routes both roles."""
    fields_target = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "name": "Fields Model",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    reasoning_target = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Reasoning Model",
        "provider": "google",
        "model": "gemini-2.5-pro",
        "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
        "contextTokens": 1_048_576,
        "maxTokens": 65_536,
        "credential": "remembered",
    }
    inputs = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha artifact"]},
        target=fields_target,
        reasoning_target=reasoning_target,
        replay_key_version=3,
        include_top_budget=False,
    )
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

        state = exchange({"inputs": inputs, "directory": str(tmp_path), "pdf": None, "answers": {}})
        seen: list[tuple[str, str, int]] = []
        for _ in range(8):
            if state["done"]:
                break
            replies = {}
            for req in state["pending"]:
                seen.append((req["stage"], req["role"], req["budget"]["context"]))
                replies[req["key"]] = _reply_catalog(req, {"Entry 1:": "Alpha artifact"})
            state = exchange(replies)
        assert state["done"] is True
        assert state["snapshot"]["coverage"]["processingComplete"] is True
        assert ("discovery", "reasoning", 1_048_576) in seen
        assert ("entry", "fields", 200_000) in seen
    finally:
        proc.stdin.close()
        proc.wait(timeout=10)
    assert proc.returncode == 0
