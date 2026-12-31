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


def test_nuextract_uses_literal_fields_and_requires_instruction_reasoning(tmp_path: Path):
    reader = _load_reader()
    fields = {
        "provider": "vllm", "model": "numind/NuExtract3-FP8",
        "contextTokens": 128_000, "maxTokens": 8192,
    }
    reasoning = {**fields, "model": "instruction-model"}
    inputs = _make_article_inputs(tmp_path, ["Title: Atlante"], target=fields, reasoning_target=reasoning)
    old, = reader.step(inputs, tmp_path, {})["pending"]
    # Fixed identities from a pre-native v3 selection. Its paid Fields answer survives upgrade.
    assert old["key"] == "de0d46d514d80de5d6c4bfa71530a05768130c7b38a836d7f35adcbfa3c2a6e0"
    answers = {old["key"]: _reply_article_with_grounding(old)}
    assert [p["role"] for p in reader.step(inputs, tmp_path, answers)["pending"]] == ["reasoning"]
    inputs["nuExtractVersion"] = 1
    state = reader.step(inputs, tmp_path, answers)
    request, = state["pending"]
    assert request["key"] != old["key"]
    assert request["role"] == "fields"
    assert reader.llm.nuextract_template(request["schema"]) == {"title": "string"}
    # A native reader cannot supply the labelled ranges requested by the instruction reader.
    assert "spans" not in request["schema"]["properties"]
    assert inputs["options"]["article"]["reading"] == "source_spans"
    answers = {request["key"]: _reply_article_with_grounding(request)}
    state = reader.step(inputs, tmp_path, answers)
    assert state["pending"] and all(item["role"] == "reasoning" for item in state["pending"])
    for invalid in (None, fields):
        with pytest.raises(ValueError, match="reasoning_model_required"):
            reader.step({**inputs, "reasoningTarget": invalid}, tmp_path, {})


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

    # Replaying the same source with a different reader pin must not reuse its old answers.
    def first_call(**pins):
        options = {"strategy": "article", "article": {**art_legacy["options"]["article"], **pins}}
        return reader.step({**art_legacy, "options": options}, tmp_path, {})["pending"][0]

    with pytest.raises(ValueError, match="unsupported_reader"):
        first_call(row_blocks="auto")
    with pytest.raises(ValueError, match="unsupported_reader"):
        first_call(batches_version=2, row_blocks=None)
    previous = first_call(batches_version=2)
    current = first_call(batches_version=2, row_blocks="auto")
    assert len({st_art["pending"][0]["key"], previous["key"], current["key"]}) == 3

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


def _run_catalog_to_completion(
    reader,
    inputs: dict,
    run_dir: Path,
    markers: dict[str, str],
    *,
    edition: str = "Edition 1924",
    prior_answers: dict[str, dict] | None = None,
    adopted_snapshot: dict | None = None,
    reprocess_value_ids: tuple[str, ...] = (),
) -> tuple[dict, dict[str, dict], list[dict]]:
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    emitted: list[dict] = []
    state = None
    for _ in range(16):
        state = reader.step(
            inputs,
            run_dir,
            answers,
            None,
            fresh,
            adopted_snapshot=adopted_snapshot,
            reprocess_value_ids=reprocess_value_ids,
            prior_answers=prior_answers,
        )
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            emitted.append(req)
            answers[req["key"]] = _reply_catalog(req, markers, edition=edition)
            fresh.add(req["key"])
    assert state is not None and state["done"] is True
    return state, answers, emitted


def _run_article_to_completion(
    reader,
    inputs: dict,
    run_dir: Path,
    *,
    title_value: str = "Atlante",
    prior_answers: dict[str, dict] | None = None,
) -> tuple[dict, dict[str, dict], list[dict]]:
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    emitted: list[dict] = []
    state = None
    for _ in range(12):
        state = reader.step(
            inputs,
            run_dir,
            answers,
            None,
            fresh,
            prior_answers=prior_answers,
        )
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            emitted.append(req)
            answers[req["key"]] = _reply_article_with_grounding(req, title_value)
            fresh.add(req["key"])
    assert state is not None and state["done"] is True
    return state, answers, emitted


def test_v3_shared_and_dual_target_transitions_reuse_unchanged_role_catalog_and_article(tmp_path: Path):
    """P4-16: v3 shared-target A/A computes role-scoped bindings so A/A <-> B/A <-> A/B <-> A/A never re-bills untouched roles."""
    reader = _load_reader()
    target_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    target_b = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}

    # 1. Shared-target v3 A/A (reasoningTarget absent vs explicit copy with cosmetic name) yields identical role bindings.
    cat_dir = tmp_path / "catalog"
    v3_shared_aa = _make_catalog_inputs(
        cat_dir,
        {1: ["Catalog Edition 1924", "Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
        target=target_a,
        reasoning_target=None,
        replay_key_version=3,
        include_document_field=True,
    )
    v3_explicit_aa = {
        **v3_shared_aa,
        "reasoningTarget": {**target_a, "name": "Same Target Renamed"},
    }
    replay_aa = reader.Replay(v3_shared_aa, v3_shared_aa["sourceDigest"], {})
    replay_explicit_aa = reader.Replay(v3_explicit_aa, v3_explicit_aa["sourceDigest"], {})
    assert replay_aa.dual_target is False
    assert replay_explicit_aa.dual_target is False
    assert replay_aa.bindings["fields"] != replay_aa.bindings["reasoning"]
    assert replay_aa.bindings == replay_explicit_aa.bindings

    st_aa, ans_aa, emitted_aa = _run_catalog_to_completion(reader, v3_shared_aa, cat_dir, markers)
    assert st_aa["snapshot"]["coverage"]["processingComplete"] is True
    assert any(r["stage"] == "discovery" for r in emitted_aa)
    assert any(r["stage"] == "entry" for r in emitted_aa)
    assert any(r["stage"] == "document" for r in emitted_aa)
    assert all(r["role"] == "fields" for r in emitted_aa)

    # 2. v3 shared-target A/A -> switch fields A->B (dual-target B/A): 0 reasoning calls re-billed, only fields re-run!
    v3_ba = {
        **v3_shared_aa,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "target": dict(target_b),
        "reasoningTarget": dict(target_a),
        "model": target_b["model"],
        "maxTokens": target_b["maxTokens"],
        "contextTokens": target_b["contextTokens"],
    }
    st_ba, ans_ba, emitted_ba = _run_catalog_to_completion(
        reader,
        v3_ba,
        cat_dir,
        {"Entry 1:": "Alpha B", "Entry 2:": "Beta B"},
        edition="Edition B",
        prior_answers=ans_aa,
    )
    assert st_ba["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_ba
    assert all(r["role"] == "fields" and r["stage"] in ("entry", "document") for r in emitted_ba)
    assert not any(r["stage"] == "discovery" for r in emitted_ba)
    assert {v["modelValue"] for v in st_ba["snapshot"]["values"] if v["fieldId"] == "title"} == {"Alpha B", "Beta B"}

    # 3. v3 shared-target A/A -> switch reasoning A->B (dual-target A/B): 0 fields calls re-billed, only reasoning re-runs!
    v3_ab = {
        **v3_shared_aa,
        "selectionId": "66666666-6666-4666-8666-666666666666",
        "target": dict(target_a),
        "reasoningTarget": dict(target_b),
        "model": target_a["model"],
        "maxTokens": target_a["maxTokens"],
        "contextTokens": target_a["contextTokens"],
    }
    st_ab, ans_ab, emitted_ab = _run_catalog_to_completion(
        reader,
        v3_ab,
        cat_dir,
        markers,
        prior_answers=ans_aa,
    )
    assert st_ab["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_ab
    assert all(r["role"] == "reasoning" and r["stage"] == "discovery" for r in emitted_ab)
    assert not any(r["stage"] in ("entry", "document") for r in emitted_ab)

    # 4. v3 dual-target A/B -> switch back to shared-target A/A (reasoningTarget omitted): 0 fields calls re-billed!
    merged_ab_answers = {**ans_aa, **ans_ab}
    # Pass ONLY ans_ab's reasoning + fields from a pure dual-target A/B run to ensure reuse comes directly from A/B!
    st_ab_fresh, ans_ab_fresh, _ = _run_catalog_to_completion(reader, v3_ab, cat_dir, markers)
    assert st_ab_fresh["snapshot"]["coverage"]["processingComplete"] is True
    v3_back_to_aa = {
        **v3_shared_aa,
        "selectionId": "77777777-7777-4777-8777-777777777777",
    }
    st_back_aa, _, emitted_back_aa = _run_catalog_to_completion(
        reader,
        v3_back_to_aa,
        cat_dir,
        markers,
        prior_answers=ans_ab_fresh,
    )
    assert st_back_aa["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_back_aa
    assert all(r["stage"] == "discovery" and r["role"] == "fields" for r in emitted_back_aa)
    assert not any(r["stage"] in ("entry", "document") for r in emitted_back_aa)
    assert merged_ab_answers  # sanity

    # 5. v3 dual-target B/A -> switch back to shared-target A/A (v3): 0 reasoning calls re-billed!
    st_ba_fresh, ans_ba_fresh, _ = _run_catalog_to_completion(reader, v3_ba, cat_dir, markers)
    assert st_ba_fresh["snapshot"]["coverage"]["processingComplete"] is True
    st_ba_to_aa, _, emitted_ba_to_aa = _run_catalog_to_completion(
        reader,
        v3_back_to_aa,
        cat_dir,
        markers,
        prior_answers=ans_ba_fresh,
    )
    assert st_ba_to_aa["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_ba_to_aa
    assert all(r["stage"] in ("entry", "document") and r["role"] == "fields" for r in emitted_ba_to_aa)
    assert not any(r["stage"] == "discovery" for r in emitted_ba_to_aa)

    # 6. Article v3 shared-target A/A -> A/B (0 record calls re-billed) and A/B -> A/A (0 record calls re-billed).
    art_dir = tmp_path / "article"
    art_aa = _make_article_inputs(
        art_dir,
        ["Title: Atlante", "Published in 1595."],
        target=target_a,
        reasoning_target=None,
        replay_key_version=3,
    )
    st_art_aa, ans_art_aa, emitted_art_aa = _run_article_to_completion(reader, art_aa, art_dir)
    assert st_art_aa["snapshot"]["records"] == [{"title": "Atlante"}]
    assert any(r["stage"] == "record" for r in emitted_art_aa)
    assert any(r["stage"] == "grounding" for r in emitted_art_aa)

    art_ab = {
        **art_aa,
        "selectionId": "88888888-8888-4888-8888-888888888888",
        "reasoningTarget": dict(target_b),
    }
    st_art_ab, _, emitted_art_ab = _run_article_to_completion(reader, art_ab, art_dir, prior_answers=ans_art_aa)
    assert st_art_ab["snapshot"]["records"] == [{"title": "Atlante"}]
    assert emitted_art_ab and all(r["role"] == "reasoning" and r["stage"] == "grounding" for r in emitted_art_ab)

    _, ans_art_ab_fresh, _ = _run_article_to_completion(reader, art_ab, art_dir)
    art_back_aa = {**art_aa, "selectionId": "99999999-9999-4999-8999-999999999999"}
    st_art_back, _, emitted_art_back = _run_article_to_completion(
        reader,
        art_back_aa,
        art_dir,
        prior_answers=ans_art_ab_fresh,
    )
    assert st_art_back["snapshot"]["records"] == [{"title": "Atlante"}]
    assert emitted_art_back and all(r["stage"] == "grounding" and r["role"] == "fields" for r in emitted_art_back)


def test_legacy_v2_to_v3_upgrade_reuses_unchanged_role_via_verified_alias(tmp_path: Path):
    """P4-16: Upgrading legacy v2 shared-target A/A to v3 (B/A, A/B, or A/A) reuses unchanged role answers via verified v2 alias and emits only v3 keys."""
    reader = _load_reader()
    target_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    target_b = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}

    # Run legacy v2 shared-target A/A (Catalog with document field + entries).
    cat_dir = tmp_path / "catalog"
    v2_aa = {
        **_make_catalog_inputs(
            cat_dir,
            {1: ["Catalog Edition 1924", "Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
            target=target_a,
            reasoning_target=None,
            replay_key_version=2,
            include_document_field=True,
        ),
        "mode": "single",
    }
    src_digest = v2_aa["sourceDigest"]
    expected_v2_binding_a = reader._replay_binding(v2_aa, src_digest)
    replay_v2 = reader.Replay(v2_aa, src_digest, {})
    assert replay_v2.legacy_v2_bindings == {}
    assert replay_v2.binding == expected_v2_binding_a

    st_v2, ans_v2, emitted_v2 = _run_catalog_to_completion(reader, v2_aa, cat_dir, markers)
    assert st_v2["snapshot"]["coverage"]["processingComplete"] is True
    v2_keys = set(ans_v2.keys())
    assert len(v2_keys) >= 4  # discovery + document + 2 entries

    # 1. Legacy v2 A/A -> upgrade to v3 dual-target B/A: ALL v2 reasoning answers reused (0 discovery pending),
    #    ONLY fields re-run, and ALL emitted keys are primary v3 keys (never legacy v2 keys)!
    v3_ba = {
        **v2_aa,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "target": dict(target_b),
        "reasoningTarget": dict(target_a),
        "model": target_b["model"],
        "maxTokens": target_b["maxTokens"],
        "contextTokens": target_b["contextTokens"],
        "replayKeyVersion": 3,
    }
    replay_v3_ba = reader.Replay(v3_ba, src_digest, {})
    assert replay_v3_ba.legacy_v2_bindings["reasoning"] == expected_v2_binding_a
    assert replay_v3_ba.legacy_v2_bindings["fields"] != expected_v2_binding_a

    st_v3_ba, ans_v3_ba, emitted_v3_ba = _run_catalog_to_completion(
        reader,
        v3_ba,
        cat_dir,
        {"Entry 1:": "Alpha v3", "Entry 2:": "Beta v3"},
        edition="Edition v3",
        prior_answers=ans_v2,
    )
    assert st_v3_ba["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3_ba
    assert all(r["role"] == "fields" and r["stage"] in ("entry", "document") for r in emitted_v3_ba)
    assert not any(r["stage"] == "discovery" for r in emitted_v3_ba)
    # Emitted keys must strictly be v3 keys (never v2 keys, and matching a fresh v3 B/A run's fields keys).
    assert set(ans_v3_ba.keys()).isdisjoint(v2_keys)
    _, ans_v3_ba_fresh, emitted_v3_ba_fresh = _run_catalog_to_completion(reader, v3_ba, cat_dir, markers)
    fresh_fields_keys = {r["key"] for r in emitted_v3_ba_fresh if r["role"] == "fields"}
    assert set(ans_v3_ba.keys()) == fresh_fields_keys
    assert {v["modelValue"] for v in st_v3_ba["snapshot"]["values"] if v["fieldId"] == "title"} == {"Alpha v3", "Beta v3"}

    # 2. Legacy v2 A/A -> upgrade to v3 dual-target A/B: ALL v2 fields answers reused (0 entry/document pending),
    #    ONLY reasoning (discovery) re-runs under primary v3 keys!
    v3_ab = {
        **v2_aa,
        "selectionId": "66666666-6666-4666-8666-666666666666",
        "target": dict(target_a),
        "reasoningTarget": dict(target_b),
        "model": target_a["model"],
        "maxTokens": target_a["maxTokens"],
        "contextTokens": target_a["contextTokens"],
        "replayKeyVersion": 3,
    }
    replay_v3_ab = reader.Replay(v3_ab, src_digest, {})
    assert replay_v3_ab.legacy_v2_bindings["fields"] == expected_v2_binding_a
    assert replay_v3_ab.legacy_v2_bindings["reasoning"] != expected_v2_binding_a

    st_v3_ab, ans_v3_ab, emitted_v3_ab = _run_catalog_to_completion(
        reader,
        v3_ab,
        cat_dir,
        markers,
        prior_answers=ans_v2,
    )
    assert st_v3_ab["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3_ab
    assert all(r["role"] == "reasoning" and r["stage"] == "discovery" for r in emitted_v3_ab)
    assert not any(r["stage"] in ("entry", "document") for r in emitted_v3_ab)
    assert set(ans_v3_ab.keys()).isdisjoint(v2_keys)
    _, _, emitted_v3_ab_fresh = _run_catalog_to_completion(reader, v3_ab, cat_dir, markers)
    fresh_reasoning_keys = {r["key"] for r in emitted_v3_ab_fresh if r["role"] == "reasoning"}
    assert set(ans_v3_ab.keys()) == fresh_reasoning_keys

    # 3. Legacy v2 A/A -> upgrade to v3 shared-target A/A (even with volatile selectionId/startPage/concurrency changes):
    #    0 calls re-billed!
    v3_aa_volatile = {
        **v2_aa,
        "selectionId": "77777777-7777-4777-8777-777777777777",
        "catalogConcurrency": 4,
        "startPage": 2,
        "requestDigest": "req-digest-upgraded",
        "schemaRevisionId": "88888888-8888-4888-8888-888888888888",
        "options": {**v2_aa["options"], "start_page": 2},
        "replayKeyVersion": 3,
    }
    st_v3_aa, _, emitted_v3_aa = _run_catalog_to_completion(
        reader,
        v3_aa_volatile,
        cat_dir,
        markers,
        prior_answers=ans_v2,
    )
    assert st_v3_aa["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3_aa == []

    # 4. Primary v3 key takes precedence over legacy v2 alias when both exist in prior_answers.
    st_v3_aa_override, ans_v3_aa_override, _ = _run_catalog_to_completion(
        reader,
        v3_aa_volatile,
        cat_dir,
        {"Entry 1:": "Alpha From V3", "Entry 2:": "Beta From V3"},
        edition="Edition From V3",
    )
    assert st_v3_aa_override["snapshot"]["coverage"]["processingComplete"] is True
    combined_prior = {**ans_v2, **ans_v3_aa_override}
    st_pref, _, emitted_pref = _run_catalog_to_completion(
        reader,
        v3_aa_volatile,
        cat_dir,
        markers,
        prior_answers=combined_prior,
    )
    assert emitted_pref == []
    assert {v["modelValue"] for v in st_pref["snapshot"]["values"] if v["fieldId"] == "title"} == {
        "Alpha From V3",
        "Beta From V3",
    }

    # 5. Explicit reprocess_value_ids bypasses legacy v2 alias for targeted records while reusing v2 discovery & untouched document field!
    alpha_val = next(v for v in st_v2["snapshot"]["values"] if v["modelValue"] == "Alpha artifact")
    beta_val = next(v for v in st_v2["snapshot"]["values"] if v["modelValue"] == "Beta artifact")
    adopted_snap = {"id": "snap:v2", "version": 1, **st_v2["snapshot"]}
    st_reproc, _, emitted_reproc = _run_catalog_to_completion(
        reader,
        v3_aa_volatile,
        cat_dir,
        {"Entry 1:": "Alpha Reprocessed", "Entry 2:": "Beta Reprocessed"},
        edition="Edition Ignored",
        prior_answers=ans_v2,
        adopted_snapshot=adopted_snap,
        reprocess_value_ids=(alpha_val["id"], beta_val["id"]),
    )
    assert st_reproc["snapshot"]["coverage"]["processingComplete"] is True
    assert len(emitted_reproc) == 2
    assert all(r["stage"] == "entry" and r["key"] not in v2_keys for r in emitted_reproc)
    assert {v["modelValue"] for v in st_reproc["snapshot"]["values"] if v["fieldId"] == "title"} == {
        "Alpha Reprocessed",
        "Beta Reprocessed",
    }
    assert next(v["modelValue"] for v in st_reproc["snapshot"]["values"] if v["fieldId"] == "edition") == "Edition 1924"

    # Reprocessing ONLY Alpha keeps Beta and edition retained while Alpha bypasses the legacy v2 alias under a v3 key.
    st_reproc_one, _, emitted_reproc_one = _run_catalog_to_completion(
        reader,
        v3_aa_volatile,
        cat_dir,
        {"Entry 1:": "Alpha Only Reprocessed", "Entry 2:": "Beta Ignored"},
        edition="Edition Ignored",
        prior_answers=ans_v2,
        adopted_snapshot=adopted_snap,
        reprocess_value_ids=(alpha_val["id"],),
    )
    assert st_reproc_one["snapshot"]["coverage"]["processingComplete"] is True
    fields_reproc_one = [r for r in emitted_reproc_one if r["stage"] in ("entry", "document")]
    assert len(fields_reproc_one) == 1
    assert fields_reproc_one[0]["stage"] == "entry"
    assert fields_reproc_one[0]["key"] not in v2_keys
    assert {v["modelValue"] for v in st_reproc_one["snapshot"]["values"] if v["fieldId"] == "title"} == {
        "Alpha Only Reprocessed",
        "Beta artifact",
    }

    # 6. Truncated (finish="length") v2 reply in prior_answers is NEVER reused via legacy v2 alias.
    disc_v2_key = next(r["key"] for r in emitted_v2 if r["stage"] == "discovery")
    prior_with_trunc_disc = {
        **ans_v2,
        disc_v2_key: {"text": "", "inputTokens": 60, "outputTokens": 128, "finish": "length"},
    }
    st_trunc, _, emitted_trunc = _run_catalog_to_completion(
        reader,
        v3_ba,
        cat_dir,
        markers,
        prior_answers=prior_with_trunc_disc,
    )
    assert st_trunc["snapshot"]["coverage"]["processingComplete"] is True
    assert any(r["stage"] == "discovery" and r["role"] == "reasoning" and r["key"] not in v2_keys for r in emitted_trunc)

    # 7. Article legacy v2 A/A -> upgrade to v3 dual-target A/B: 0 fields (`record`) calls pending, ONLY `grounding` re-runs!
    art_dir = tmp_path / "article"
    art_v2_aa = {
        **_make_article_inputs(
            art_dir,
            ["Title: Atlante", "Published in 1595."],
            target=target_a,
            reasoning_target=None,
            replay_key_version=2,
        ),
        "mode": "single",
    }
    st_art_v2, ans_art_v2, _ = _run_article_to_completion(reader, art_v2_aa, art_dir)
    assert st_art_v2["snapshot"]["records"] == [{"title": "Atlante"}]
    art_v3_ab = {
        **art_v2_aa,
        "selectionId": "99999999-9999-4999-8999-999999999999",
        "reasoningTarget": dict(target_b),
        "replayKeyVersion": 3,
    }
    st_art_v3_ab, ans_art_v3_ab, emitted_art_v3_ab = _run_article_to_completion(
        reader,
        art_v3_ab,
        art_dir,
        prior_answers=ans_art_v2,
    )
    assert st_art_v3_ab["snapshot"]["records"] == [{"title": "Atlante"}]
    assert emitted_art_v3_ab
    assert all(r["role"] == "reasoning" and r["stage"] == "grounding" for r in emitted_art_v3_ab)
    assert set(ans_art_v3_ab.keys()).isdisjoint(ans_art_v2.keys())


def test_legacy_v2_alias_invalidated_on_any_sensitive_change(tmp_path: Path):
    """P4-16 safety: changing target identity/limits, source_digest, mode, options, stage, prompt, schema, or max_tokens never falsely hits the legacy v2 alias."""
    reader = _load_reader()
    target_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    markers = {"Entry 1:": "Alpha artifact"}

    dir_v2 = tmp_path / "source_v2"
    v2_aa = {
        **_make_catalog_inputs(
            dir_v2,
            {1: ["Entry 1: Alpha artifact"]},
            target=target_a,
            reasoning_target=None,
            replay_key_version=2,
        ),
        "mode": "single",
    }
    src_digest = v2_aa["sourceDigest"]
    v2_binding = reader._replay_binding(v2_aa, src_digest)
    st_v2, ans_v2, emitted_v2 = _run_catalog_to_completion(reader, v2_aa, dir_v2, markers)
    assert st_v2["snapshot"]["coverage"]["processingComplete"] is True
    assert len(emitted_v2) >= 2

    base_v3_aa = {**v2_aa, "selectionId": "55555555-5555-4555-8555-555555555555", "replayKeyVersion": 3}
    assert v2_binding in reader._legacy_v2_replay_bindings(base_v3_aa, src_digest, "fields")
    assert v2_binding in reader._legacy_v2_replay_bindings(base_v3_aa, src_digest, "reasoning")

    # 1. Mutating ANY target identity/limit field, mode, options, or source_digest MUST invalidate legacy v2 alias bindings.
    mutated_cases = [
        ("provider", {**base_v3_aa, "target": {**target_a, "provider": "openai-compatible"}}),
        ("model", {**base_v3_aa, "target": {**target_a, "model": "gpt-4o"}, "model": "gpt-4o"}),
        ("baseUrl", {**base_v3_aa, "target": {**target_a, "baseUrl": "https://proxy.example.com/v1"}}),
        ("maxTokens", {**base_v3_aa, "target": {**target_a, "maxTokens": 8_192}, "maxTokens": 8_192}),
        ("contextTokens", {**base_v3_aa, "target": {**target_a, "contextTokens": 64_000}, "contextTokens": 64_000}),
        ("credential", {**base_v3_aa, "target": {**target_a, "credential": "session"}}),
        ("id", {**base_v3_aa, "target": {**target_a, "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc"}}),
        ("mode", {**base_v3_aa, "mode": "batch"}),
        (
            "options_input_tokens",
            {
                **base_v3_aa,
                "options": {
                    "strategy": "catalog",
                    "unified": {**base_v3_aa["options"]["unified"], "input_tokens": 32_000},
                },
            },
        ),
        (
            "options_entry_version",
            {
                **base_v3_aa,
                "options": {
                    "strategy": "catalog",
                    "unified": {**base_v3_aa["options"]["unified"], "entry_version": 12},
                },
            },
        ),
    ]
    for label, mutated in mutated_cases:
        for role in ("fields", "reasoning"):
            aliases = reader._legacy_v2_replay_bindings(mutated, src_digest, role)
            assert v2_binding not in aliases, f"changing {label} must invalidate legacy v2 alias for role={role}"

    for role in ("fields", "reasoning"):
        aliases_other_src = reader._legacy_v2_replay_bindings(base_v3_aa, "f" * 64, role)
        assert v2_binding not in aliases_other_src, f"changing source_digest must invalidate legacy v2 alias for role={role}"

    # 2. End-to-end: changing `options` during v2 -> v3 transition causes ZERO false cache hits (all calls re-run).
    v3_changed_options = {
        **base_v3_aa,
        "options": {
            "strategy": "catalog",
            "unified": {**base_v3_aa["options"]["unified"], "output_tokens": 4_096},
        },
    }
    st_opt, _, emitted_opt = _run_catalog_to_completion(
        reader,
        v3_changed_options,
        dir_v2,
        markers,
        prior_answers=ans_v2,
    )
    assert st_opt["snapshot"]["coverage"]["processingComplete"] is True
    assert {r["stage"] for r in emitted_opt} >= {"discovery", "entry"}

    # 3. End-to-end: changing `source_digest` during v2 -> v3 transition causes ZERO false cache hits (all calls re-run).
    dir_v3_new_src = tmp_path / "source_v3_changed"
    v3_changed_src = {
        **_make_catalog_inputs(
            dir_v3_new_src,
            {1: ["Entry 1: Alpha artifact (revised OCR)"]},
            target=target_a,
            reasoning_target=None,
            replay_key_version=3,
        ),
        "mode": "single",
    }
    assert v3_changed_src["sourceDigest"] != v2_aa["sourceDigest"]
    st_src, _, emitted_src = _run_catalog_to_completion(
        reader,
        v3_changed_src,
        dir_v3_new_src,
        {"Entry 1:": "Alpha revised"},
        prior_answers=ans_v2,
    )
    assert st_src["snapshot"]["coverage"]["processingComplete"] is True
    assert {r["stage"] for r in emitted_src} >= {"discovery", "entry"}

    # 4. Direct call-level check: changing stage, system, user, schema, or max_tokens never hits legacy v2 alias.
    base_req = {
        "stage": "entry",
        "system": "sys-prompt",
        "user": "user-prompt",
        "schema": {"type": "object", "properties": {"title": {"type": "string"}}},
        "max_tokens": 4_096,
    }
    v2_call_key = digest([v2_binding, 0, False, base_req])
    replay_check = reader.Replay(
        base_v3_aa,
        src_digest,
        {},
        prior_answers={v2_call_key: {"text": '{"title":"ok"}', "inputTokens": 20, "outputTokens": 10}},
    )
    v3_call_key = digest([replay_check.bindings["fields"], 0, False, base_req])
    assert replay_check._lookup_prior_answer("fields", v3_call_key, 0, False, base_req) is not None
    for field, alt_val in (
        ("stage", "document"),
        ("system", "sys-prompt-edited"),
        ("user", "user-prompt-edited"),
        ("schema", {"type": "object", "properties": {"title": {"type": "integer"}}}),
        ("max_tokens", 2_048),
    ):
        alt_req = {**base_req, field: alt_val}
        alt_v3_key = digest([replay_check.bindings["fields"], 0, False, alt_req])
        assert replay_check._lookup_prior_answer("fields", alt_v3_key, 0, False, alt_req) is None, (
            f"changing base_request[{field!r}] must invalidate legacy v2 alias"
        )


def test_subprocess_main_legacy_v2_to_v3_dual_target_upgrade(tmp_path: Path):
    """Real subprocess __main__ wire format: legacy v2 A/A -> v3 dual-target B/A reuses all v2 discovery answers across __main__'s top-level budget injection."""
    target_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    target_b = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}

    v2_inputs = {
        **_make_catalog_inputs(
            tmp_path,
            {1: ["Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
            target=target_a,
            reasoning_target=None,
            replay_key_version=2,
            include_top_budget=False,
        ),
        "mode": "single",
    }

    def run_subprocess(job_payload: dict, reply_markers: dict[str, str]) -> tuple[dict, dict[str, dict], list[dict]]:
        proc = subprocess.Popen(
            [sys.executable, str(READER_PATH)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert proc.stdin is not None and proc.stdout is not None
        answers_out: dict[str, dict] = {}
        emitted_out: list[dict] = []
        try:
            def exchange(msg: dict) -> dict:
                proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
                proc.stdin.flush()
                line = proc.stdout.readline()
                assert line, proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else "empty stdout"
                return json.loads(line.decode("utf-8"))

            state = exchange(job_payload)
            for _ in range(12):
                if state["done"]:
                    break
                replies = {}
                for req in state["pending"]:
                    emitted_out.append(req)
                    reply = _reply_catalog(req, reply_markers)
                    replies[req["key"]] = reply
                    answers_out[req["key"]] = reply
                state = exchange(replies)
        finally:
            proc.stdin.close()
            proc.wait(timeout=10)
        assert proc.returncode == 0
        return state, answers_out, emitted_out

    # Step 1: Run legacy v2 A/A via real __main__ subprocess.
    st_v2, ans_v2, emitted_v2 = run_subprocess(
        {"inputs": v2_inputs, "directory": str(tmp_path), "pdf": None, "answers": {}},
        markers,
    )
    assert st_v2["done"] is True
    assert st_v2["snapshot"]["coverage"]["processingComplete"] is True
    assert any(r["stage"] == "discovery" for r in emitted_v2)
    assert any(r["stage"] == "entry" for r in emitted_v2)

    # Step 2: Upgrade to v3 dual-target B/A via real __main__ subprocess passing v2 answers in priorAnswers.
    v3_ba_inputs = {
        **v2_inputs,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "target": dict(target_b),
        "reasoningTarget": dict(target_a),
        "model": target_b["model"],
        "replayKeyVersion": 3,
    }
    st_v3, ans_v3, emitted_v3 = run_subprocess(
        {
            "inputs": v3_ba_inputs,
            "directory": str(tmp_path),
            "pdf": None,
            "answers": {},
            "priorAnswers": ans_v2,
        },
        {"Entry 1:": "Alpha v3", "Entry 2:": "Beta v3"},
    )
    assert st_v3["done"] is True
    assert st_v3["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3
    assert all(r["role"] == "fields" and r["stage"] == "entry" for r in emitted_v3)
    assert not any(r["stage"] == "discovery" for r in emitted_v3)
    assert set(ans_v3.keys()).isdisjoint(ans_v2.keys())
    assert {v["modelValue"] for v in st_v3["snapshot"]["values"]} == {"Alpha v3", "Beta v3"}


def test_legacy_v2_codex_provider_normalization_reuses_answers_on_v3_upgrade(tmp_path: Path):
    """P4R2-16: Legacy v2 `provider: 'codex'` runs reuse answers after v3 normalization to `provider: 'codex-cli'`."""
    reader = _load_reader()
    # Exact v6 Codex target shape (matching apps/desktop/test/upgrades.test.mts).
    legacy_codex = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "codex",
        "model": "gpt-5-codex",
        "baseUrl": "codex://local",
        "contextTokens": 400_000,
        "maxTokens": 32_768,
        "credential": "none",
    }
    normalized_codex = {
        **legacy_codex,
        "provider": "codex-cli",
    }
    other_target = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    markers = {"Entry 1:": "Alpha artifact", "Entry 2:": "Beta artifact"}

    # 1. Shared-target v2 `provider: "codex"` -> v3 normalized `provider: "codex-cli"`: 0 re-billed calls!
    cat_dir = tmp_path / "catalog_codex"
    v2_codex_inputs = {
        **_make_catalog_inputs(
            cat_dir,
            {1: ["Catalog Edition 1924", "Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
            target=legacy_codex,
            reasoning_target=None,
            replay_key_version=2,
            include_document_field=True,
        ),
        "mode": "single",
    }
    src_digest = v2_codex_inputs["sourceDigest"]
    v2_codex_binding = reader._replay_binding(v2_codex_inputs, src_digest)
    st_v2, ans_v2, emitted_v2 = _run_catalog_to_completion(reader, v2_codex_inputs, cat_dir, markers)
    assert st_v2["snapshot"]["coverage"]["processingComplete"] is True
    assert len(emitted_v2) >= 4
    v2_keys = set(ans_v2.keys())

    v3_shared_codex = {
        **v2_codex_inputs,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "catalogConcurrency": 4,
        "startPage": 2,
        "requestDigest": "req-digest-codex-v3",
        "schemaRevisionId": "66666666-6666-4666-8666-666666666666",
        "options": {**v2_codex_inputs["options"], "start_page": 2},
        "target": {**normalized_codex, "name": "Codex CLI"},
        "replayKeyVersion": 3,
    }
    assert v2_codex_binding in reader._legacy_v2_replay_bindings(v3_shared_codex, src_digest, "fields")
    assert v2_codex_binding in reader._legacy_v2_replay_bindings(v3_shared_codex, src_digest, "reasoning")

    st_v3_shared, _, emitted_v3_shared = _run_catalog_to_completion(
        reader,
        v3_shared_codex,
        cat_dir,
        markers,
        prior_answers=ans_v2,
    )
    assert st_v3_shared["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3_shared == []
    assert {v["modelValue"] for v in st_v3_shared["snapshot"]["values"] if v["fieldId"] == "title"} == {
        "Alpha artifact",
        "Beta artifact",
    }
    assert next(v["modelValue"] for v in st_v3_shared["snapshot"]["values"] if v["fieldId"] == "edition") == "Edition 1924"

    # 2. Legacy v6 `provider: "codex"` with omitted, empty, or null baseUrl normalized to `codex://local`: 0 re-billed calls!
    for label, legacy_variant in (
        ("omitted_baseUrl", {k: v for k, v in legacy_codex.items() if k != "baseUrl"}),
        ("empty_baseUrl", {**legacy_codex, "baseUrl": ""}),
        ("null_baseUrl", {**legacy_codex, "baseUrl": None}),
    ):
        v2_alt = {**v2_codex_inputs, "target": legacy_variant}
        v2_alt_binding = reader._replay_binding(v2_alt, src_digest)
        assert v2_alt_binding in reader._legacy_v2_replay_bindings(v3_shared_codex, src_digest, "fields"), label
        assert v2_alt_binding in reader._legacy_v2_replay_bindings(v3_shared_codex, src_digest, "reasoning"), label
        _, ans_v2_alt, _ = _run_catalog_to_completion(reader, v2_alt, cat_dir, markers)
        st_alt_v3, _, emitted_alt_v3 = _run_catalog_to_completion(
            reader,
            v3_shared_codex,
            cat_dir,
            markers,
            prior_answers=ans_v2_alt,
        )
        assert st_alt_v3["snapshot"]["coverage"]["processingComplete"] is True
        assert emitted_alt_v3 == [], f"expected 0 re-billed calls for legacy codex shape {label}"

    # 3. Dual-target upgrade from v2 `provider: "codex"` -> v3 `fields = other, reasoning = codex-cli`:
    #    ALL reasoning (discovery) answers reused, ONLY fields re-run under primary v3 keys!
    v3_dual_other_codex = {
        **v2_codex_inputs,
        "selectionId": "77777777-7777-4777-8777-777777777777",
        "target": dict(other_target),
        "reasoningTarget": dict(normalized_codex),
        "model": other_target["model"],
        "maxTokens": other_target["maxTokens"],
        "contextTokens": other_target["contextTokens"],
        "replayKeyVersion": 3,
    }
    assert v2_codex_binding in reader._legacy_v2_replay_bindings(v3_dual_other_codex, src_digest, "reasoning")
    assert v2_codex_binding not in reader._legacy_v2_replay_bindings(v3_dual_other_codex, src_digest, "fields")

    st_v3_dual, ans_v3_dual, emitted_v3_dual = _run_catalog_to_completion(
        reader,
        v3_dual_other_codex,
        cat_dir,
        {"Entry 1:": "Alpha Other", "Entry 2:": "Beta Other"},
        edition="Edition Other",
        prior_answers=ans_v2,
    )
    assert st_v3_dual["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3_dual
    assert all(r["role"] == "fields" and r["stage"] in ("entry", "document") for r in emitted_v3_dual)
    assert not any(r["stage"] == "discovery" for r in emitted_v3_dual)
    assert set(ans_v3_dual.keys()).isdisjoint(v2_keys)
    assert {v["modelValue"] for v in st_v3_dual["snapshot"]["values"] if v["fieldId"] == "title"} == {
        "Alpha Other",
        "Beta Other",
    }

    # 4. Dual-target upgrade from v2 `provider: "codex"` -> v3 `fields = codex-cli, reasoning = other`:
    #    ALL fields (entry + document) answers reused, ONLY reasoning (discovery) re-runs!
    v3_dual_codex_other = {
        **v2_codex_inputs,
        "selectionId": "88888888-8888-4888-8888-888888888888",
        "target": dict(normalized_codex),
        "reasoningTarget": dict(other_target),
        "model": normalized_codex["model"],
        "maxTokens": normalized_codex["maxTokens"],
        "contextTokens": normalized_codex["contextTokens"],
        "replayKeyVersion": 3,
    }
    st_v3_co, ans_v3_co, emitted_v3_co = _run_catalog_to_completion(
        reader,
        v3_dual_codex_other,
        cat_dir,
        markers,
        prior_answers=ans_v2,
    )
    assert st_v3_co["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3_co
    assert all(r["role"] == "reasoning" and r["stage"] == "discovery" for r in emitted_v3_co)
    assert not any(r["stage"] in ("entry", "document") for r in emitted_v3_co)
    assert set(ans_v3_co.keys()).isdisjoint(v2_keys)

    # 5. Article upgrade: v2 `provider: "codex"` -> v3 shared `codex-cli` (0 calls) and
    #    v3 dual `fields = other, reasoning = codex-cli` (0 reasoning/grounding calls)!
    art_dir = tmp_path / "article_codex"
    art_v2 = {
        **_make_article_inputs(
            art_dir,
            ["Title: Atlante", "Published in 1595."],
            target=legacy_codex,
            reasoning_target=None,
            replay_key_version=2,
        ),
        "mode": "single",
    }
    st_art_v2, ans_art_v2, emitted_art_v2 = _run_article_to_completion(reader, art_v2, art_dir)
    assert st_art_v2["snapshot"]["records"] == [{"title": "Atlante"}]
    assert any(r["stage"] == "record" for r in emitted_art_v2)
    assert any(r["stage"] == "grounding" for r in emitted_art_v2)

    art_v3_shared = {
        **art_v2,
        "selectionId": "99999999-9999-4999-8999-999999999991",
        "target": dict(normalized_codex),
        "replayKeyVersion": 3,
    }
    st_art_shared, _, emitted_art_shared = _run_article_to_completion(
        reader,
        art_v3_shared,
        art_dir,
        prior_answers=ans_art_v2,
    )
    assert st_art_shared["snapshot"]["records"] == [{"title": "Atlante"}]
    assert emitted_art_shared == []

    art_v3_dual = {
        **art_v2,
        "selectionId": "99999999-9999-4999-8999-999999999992",
        "target": dict(other_target),
        "reasoningTarget": dict(normalized_codex),
        "model": other_target["model"],
        "maxTokens": other_target["maxTokens"],
        "contextTokens": other_target["contextTokens"],
        "replayKeyVersion": 3,
    }
    st_art_dual, ans_art_dual, emitted_art_dual = _run_article_to_completion(
        reader,
        art_v3_dual,
        art_dir,
        prior_answers=ans_art_v2,
    )
    assert st_art_dual["snapshot"]["records"] == [{"title": "Atlante"}]
    assert emitted_art_dual
    assert all(r["role"] == "fields" and r["stage"] == "record" for r in emitted_art_dual)
    assert not any(r["stage"] == "grounding" for r in emitted_art_dual)
    assert set(ans_art_dual.keys()).isdisjoint(ans_art_v2.keys())

    # 6. Truncated v2 codex reply is NEVER reused via legacy codex alias, and explicit reprocess bypasses it.
    disc_v2_key = next(r["key"] for r in emitted_v2 if r["stage"] == "discovery")
    prior_trunc = {
        **ans_v2,
        disc_v2_key: {"text": "", "inputTokens": 60, "outputTokens": 128, "finish": "length"},
    }
    st_trunc, _, emitted_trunc = _run_catalog_to_completion(
        reader,
        v3_dual_other_codex,
        cat_dir,
        markers,
        prior_answers=prior_trunc,
    )
    assert st_trunc["snapshot"]["coverage"]["processingComplete"] is True
    assert any(r["stage"] == "discovery" and r["role"] == "reasoning" and r["key"] not in v2_keys for r in emitted_trunc)

    # 7. Real subprocess __main__ wire format (top-level budget omitted on stdin, injected by __main__):
    #    v2 `provider: "codex"` -> v3 `fields = other, reasoning = codex-cli` reuses all discovery answers!
    sub_dir = tmp_path / "sub_codex"
    v2_wire_inputs = {
        **_make_catalog_inputs(
            sub_dir,
            {1: ["Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
            target=legacy_codex,
            reasoning_target=None,
            replay_key_version=2,
            include_top_budget=False,
        ),
        "mode": "single",
    }

    def run_subprocess(job_payload: dict, reply_markers: dict[str, str]) -> tuple[dict, dict[str, dict], list[dict]]:
        proc = subprocess.Popen(
            [sys.executable, str(READER_PATH)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert proc.stdin is not None and proc.stdout is not None
        answers_out: dict[str, dict] = {}
        emitted_out: list[dict] = []
        try:
            def exchange(msg: dict) -> dict:
                proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
                proc.stdin.flush()
                line = proc.stdout.readline()
                assert line, proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else "empty stdout"
                return json.loads(line.decode("utf-8"))

            state = exchange(job_payload)
            for _ in range(12):
                if state["done"]:
                    break
                replies = {}
                for req in state["pending"]:
                    emitted_out.append(req)
                    reply = _reply_catalog(req, reply_markers)
                    replies[req["key"]] = reply
                    answers_out[req["key"]] = reply
                state = exchange(replies)
        finally:
            proc.stdin.close()
            proc.wait(timeout=10)
        assert proc.returncode == 0
        return state, answers_out, emitted_out

    st_sub_v2, ans_sub_v2, _ = run_subprocess(
        {"inputs": v2_wire_inputs, "directory": str(sub_dir), "pdf": None, "answers": {}},
        markers,
    )
    assert st_sub_v2["done"] is True

    v3_wire_shared = {
        **v2_wire_inputs,
        "selectionId": "99999999-9999-4999-8999-999999999993",
        "target": dict(normalized_codex),
        "replayKeyVersion": 3,
    }
    st_sub_shared, _, emitted_sub_shared = run_subprocess(
        {
            "inputs": v3_wire_shared,
            "directory": str(sub_dir),
            "pdf": None,
            "answers": {},
            "priorAnswers": ans_sub_v2,
        },
        markers,
    )
    assert st_sub_shared["done"] is True
    assert emitted_sub_shared == []

    v3_wire_dual = {
        **v2_wire_inputs,
        "selectionId": "99999999-9999-4999-8999-999999999994",
        "target": dict(other_target),
        "reasoningTarget": dict(normalized_codex),
        "model": other_target["model"],
        "replayKeyVersion": 3,
    }
    st_sub_dual, ans_sub_dual, emitted_sub_dual = run_subprocess(
        {
            "inputs": v3_wire_dual,
            "directory": str(sub_dir),
            "pdf": None,
            "answers": {},
            "priorAnswers": ans_sub_v2,
        },
        {"Entry 1:": "Alpha Wire", "Entry 2:": "Beta Wire"},
    )
    assert st_sub_dual["done"] is True
    assert emitted_sub_dual
    assert all(r["role"] == "fields" and r["stage"] == "entry" for r in emitted_sub_dual)
    assert not any(r["stage"] == "discovery" for r in emitted_sub_dual)
    assert set(ans_sub_dual.keys()).isdisjoint(ans_sub_v2.keys())


def test_legacy_v2_codex_alias_invalidated_on_sensitive_changes(tmp_path: Path):
    """P4R2-16 safety: mutating model, id, credential, limits, non-local baseUrl, non-Codex provider, mode, options, source_digest, or request fields never falsely hits the legacy Codex alias."""
    reader = _load_reader()
    legacy_codex = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "codex",
        "model": "gpt-5-codex",
        "baseUrl": "codex://local",
        "contextTokens": 400_000,
        "maxTokens": 32_768,
        "credential": "none",
    }
    normalized_codex = {**legacy_codex, "provider": "codex-cli"}
    markers = {"Entry 1:": "Alpha artifact"}

    dir_v2 = tmp_path / "codex_v2"
    v2_codex = {
        **_make_catalog_inputs(
            dir_v2,
            {1: ["Entry 1: Alpha artifact"]},
            target=legacy_codex,
            reasoning_target=None,
            replay_key_version=2,
        ),
        "mode": "single",
    }
    src_digest = v2_codex["sourceDigest"]
    v2_binding = reader._replay_binding(v2_codex, src_digest)
    st_v2, ans_v2, emitted_v2 = _run_catalog_to_completion(reader, v2_codex, dir_v2, markers)
    assert st_v2["snapshot"]["coverage"]["processingComplete"] is True
    assert len(emitted_v2) >= 2

    base_v3 = {
        **v2_codex,
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "target": dict(normalized_codex),
        "replayKeyVersion": 3,
    }
    assert v2_binding in reader._legacy_v2_replay_bindings(base_v3, src_digest, "fields")
    assert v2_binding in reader._legacy_v2_replay_bindings(base_v3, src_digest, "reasoning")

    # 1. Mutating ANY identity field, limits, non-local baseUrl, non-Codex provider, mode, or options MUST miss!
    mutated_cases = [
        ("model", {**base_v3, "target": {**normalized_codex, "model": "gpt-5.3-codex"}, "model": "gpt-5.3-codex"}),
        ("id", {**base_v3, "target": {**normalized_codex, "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc"}}),
        ("credential_session", {**base_v3, "target": {**normalized_codex, "credential": "session"}}),
        ("credential_remembered", {**base_v3, "target": {**normalized_codex, "credential": "remembered"}}),
        ("maxTokens", {**base_v3, "target": {**normalized_codex, "maxTokens": 16_384}, "maxTokens": 16_384}),
        ("contextTokens", {**base_v3, "target": {**normalized_codex, "contextTokens": 200_000}, "contextTokens": 200_000}),
        ("non_local_baseUrl", {**base_v3, "target": {**normalized_codex, "baseUrl": "https://proxy.example.com/v1"}}),
        ("provider_openai", {**base_v3, "target": {**normalized_codex, "provider": "openai", "baseUrl": "https://api.openai.com/v1"}}),
        ("provider_openai_local_url", {**base_v3, "target": {**normalized_codex, "provider": "openai", "baseUrl": "codex://local"}}),
        ("provider_claude_code", {**base_v3, "target": {**normalized_codex, "provider": "claude-code", "baseUrl": "claude://local"}}),
        ("provider_claude_code_codex_url", {**base_v3, "target": {**normalized_codex, "provider": "claude-code", "baseUrl": "codex://local"}}),
        ("provider_anthropic", {**base_v3, "target": {**normalized_codex, "provider": "anthropic", "baseUrl": "https://api.anthropic.com/v1"}}),
        ("provider_openai_compatible", {**base_v3, "target": {**normalized_codex, "provider": "openai-compatible", "baseUrl": "http://127.0.0.1:8000/v1"}}),
        ("provider_ollama", {**base_v3, "target": {**normalized_codex, "provider": "ollama", "baseUrl": "http://127.0.0.1:11434"}}),
        ("provider_google", {**base_v3, "target": {**normalized_codex, "provider": "google", "baseUrl": "https://generativelanguage.googleapis.com/v1beta"}}),
        ("provider_vllm", {**base_v3, "target": {**normalized_codex, "provider": "vllm", "baseUrl": "http://127.0.0.1:8000/v1"}}),
        ("mode", {**base_v3, "mode": "batch"}),
        (
            "options_input_tokens",
            {
                **base_v3,
                "options": {
                    "strategy": "catalog",
                    "unified": {**base_v3["options"]["unified"], "input_tokens": 32_000},
                },
            },
        ),
        (
            "options_entry_version",
            {
                **base_v3,
                "options": {
                    "strategy": "catalog",
                    "unified": {**base_v3["options"]["unified"], "entry_version": 12},
                },
            },
        ),
    ]
    for label, mutated in mutated_cases:
        for role in ("fields", "reasoning"):
            aliases = reader._legacy_v2_replay_bindings(mutated, src_digest, role)
            assert v2_binding not in aliases, f"changing {label} must invalidate legacy codex v2 alias for role={role}"

    for role in ("fields", "reasoning"):
        aliases_other_src = reader._legacy_v2_replay_bindings(base_v3, "f" * 64, role)
        assert v2_binding not in aliases_other_src, f"changing source_digest must invalidate legacy codex v2 alias for role={role}"

    # Non-local legacy v2 `provider: "codex"` with an HTTP baseUrl MUST NOT match a local `codex-cli` v3 target.
    v2_non_local_codex = {**v2_codex, "target": {**legacy_codex, "baseUrl": "https://proxy.example.com/v1"}}
    v2_non_local_binding = reader._replay_binding(v2_non_local_codex, src_digest)
    for role in ("fields", "reasoning"):
        assert v2_non_local_binding not in reader._legacy_v2_replay_bindings(base_v3, src_digest, role)

    # 2. End-to-end: changing model, id, provider to non-Codex, options, or source_digest re-runs ALL calls!
    for label, changed_inputs in (
        ("model", {**base_v3, "target": {**normalized_codex, "model": "gpt-5.3-codex"}, "model": "gpt-5.3-codex"}),
        ("id", {**base_v3, "target": {**normalized_codex, "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc"}}),
        ("provider", {**base_v3, "target": {**normalized_codex, "provider": "openai", "baseUrl": "https://api.openai.com/v1"}}),
        (
            "options",
            {
                **base_v3,
                "options": {
                    "strategy": "catalog",
                    "unified": {**base_v3["options"]["unified"], "output_tokens": 4_096},
                },
            },
        ),
    ):
        st_chg, _, emitted_chg = _run_catalog_to_completion(
            reader,
            changed_inputs,
            dir_v2,
            markers,
            prior_answers=ans_v2,
        )
        assert st_chg["snapshot"]["coverage"]["processingComplete"] is True
        assert {r["stage"] for r in emitted_chg} >= {"discovery", "entry"}, f"{label} change must miss legacy codex alias"

    dir_v3_src = tmp_path / "codex_v3_changed_src"
    v3_changed_src = {
        **_make_catalog_inputs(
            dir_v3_src,
            {1: ["Entry 1: Alpha artifact (revised OCR)"]},
            target=normalized_codex,
            reasoning_target=None,
            replay_key_version=3,
        ),
        "mode": "single",
    }
    assert v3_changed_src["sourceDigest"] != v2_codex["sourceDigest"]
    st_src, _, emitted_src = _run_catalog_to_completion(
        reader,
        v3_changed_src,
        dir_v3_src,
        {"Entry 1:": "Alpha revised"},
        prior_answers=ans_v2,
    )
    assert st_src["snapshot"]["coverage"]["processingComplete"] is True
    assert {r["stage"] for r in emitted_src} >= {"discovery", "entry"}

    # 3. Direct call-level check: changing stage, system, user, schema, or max_tokens never hits legacy codex alias.
    base_req = {
        "stage": "entry",
        "system": "sys-prompt",
        "user": "user-prompt",
        "schema": {"type": "object", "properties": {"title": {"type": "string"}}},
        "max_tokens": 4_096,
    }
    v2_call_key = digest([v2_binding, 0, False, base_req])
    replay_check = reader.Replay(
        base_v3,
        src_digest,
        {},
        prior_answers={v2_call_key: {"text": '{"title":"ok"}', "inputTokens": 20, "outputTokens": 10}},
    )
    v3_call_key = digest([replay_check.bindings["fields"], 0, False, base_req])
    assert replay_check._lookup_prior_answer("fields", v3_call_key, 0, False, base_req) is not None
    for field, alt_val in (
        ("stage", "document"),
        ("system", "sys-prompt-edited"),
        ("user", "user-prompt-edited"),
        ("schema", {"type": "object", "properties": {"title": {"type": "integer"}}}),
        ("max_tokens", 2_048),
    ):
        alt_req = {**base_req, field: alt_val}
        alt_v3_key = digest([replay_check.bindings["fields"], 0, False, alt_req])
        assert replay_check._lookup_prior_answer("fields", alt_v3_key, 0, False, alt_req) is None, (
            f"changing base_request[{field!r}] must invalidate legacy codex v2 alias"
        )


def _reply_article_with_optional_doc(
    req: dict,
    *,
    title_value: str = "Atlante",
    edition_value: str = "Edition 1595",
) -> dict:
    if req["stage"] == "document":
        props = req["schema"].get("properties", {})
        ed_spec = props.get("edition")
        if isinstance(ed_spec, dict) and "properties" in ed_spec and "value" in ed_spec["properties"]:
            body = {"edition": {"value": edition_value, "quote": edition_value}}
        else:
            body = {"edition": edition_value}
        return {"text": json.dumps(body), "inputTokens": 60, "outputTokens": 25}
    return _reply_article_with_grounding(req, title_value)


def _run_article_with_adoption(
    reader,
    inputs: dict,
    run_dir: Path,
    *,
    title_value: str = "Atlante",
    edition_value: str = "Edition 1595",
    adopted_snapshot: dict | None = None,
    reprocess_value_ids: tuple[str, ...] | list[str] = (),
    prior_answers: dict[str, dict] | None = None,
    post_adoption_answers: dict[str, dict] | None = None,
) -> tuple[dict, dict[str, dict], list[dict]]:
    answers: dict[str, dict] = {}
    fresh: set[str] = set()
    emitted: list[dict] = []
    state = None
    for _ in range(16):
        state = reader.step(
            inputs,
            run_dir,
            answers,
            None,
            fresh,
            adopted_snapshot=adopted_snapshot,
            reprocess_value_ids=reprocess_value_ids,
            prior_answers=prior_answers,
            post_adoption_answers=post_adoption_answers,
        )
        if state["done"]:
            break
        fresh = set()
        for req in state["pending"]:
            emitted.append(req)
            answers[req["key"]] = _reply_article_with_optional_doc(
                req,
                title_value=title_value,
                edition_value=edition_value,
            )
            fresh.add(req["key"])
    assert state is not None and state["done"] is True
    return state, answers, emitted


def test_post_adoption_answers_preserve_regenerated_fields_across_reasoning_switch(tmp_path: Path):
    """P4R3-12: Fresh post-adoption Fields answer (v2) survives a Reasoning-only switch (v3) while switching Fields itself (A -> C) still re-runs cleanly."""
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
    fields_c = {
        "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "name": "Fields C",
        "provider": "openai",
        "model": "gpt-4o",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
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
    reasoning_b = {
        **reasoning_a,
        "id": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "name": "Reasoning B",
        "model": "claude-opus-4-5",
    }

    # 1. Run v1 (Fields A, Reasoning A): completes with title="Atlante v1".
    inputs_v1 = _make_article_inputs(
        tmp_path,
        ["Title: Atlante", "Published in 1595."],
        target=fields_a,
        reasoning_target=reasoning_a,
        replay_key_version=3,
    )
    st_v1, ans_v1, emitted_v1 = _run_article_with_adoption(reader, inputs_v1, tmp_path, title_value="Atlante v1")
    assert st_v1["snapshot"]["coverage"]["processingComplete"] is True
    assert st_v1["snapshot"]["records"] == [{"title": "Atlante v1"}]
    assert any(r["stage"] == "record" and r["role"] == "fields" for r in emitted_v1)
    assert any(r["stage"] == "grounding" and r["role"] == "reasoning" for r in emitted_v1)
    title_val_v1 = next(v for v in st_v1["snapshot"]["values"] if v["fieldId"] == "title")
    snap_v1 = {"id": "job:v1", "version": 1, **st_v1["snapshot"]}

    # 2. Adopt snapshot v1 with selective title reprocessing; pause right after committing fresh Fields answer at v2.
    inputs_v2 = {
        **inputs_v1,
        "selectionId": "55555555-5555-4555-8555-555555555555",
    }
    st_v2_pending = reader.step(
        inputs_v2,
        tmp_path,
        {},
        None,
        (),
        adopted_snapshot=snap_v1,
        reprocess_value_ids=[title_val_v1["id"]],
        prior_answers=ans_v1,
    )
    assert st_v2_pending["done"] is False
    assert len(st_v2_pending["pending"]) == 1
    v2_record_req = st_v2_pending["pending"][0]
    assert v2_record_req["stage"] == "record"
    assert v2_record_req["role"] == "fields"
    assert v2_record_req["key"] in ans_v1  # Same Fields A key was bypassed from pre-adoption v1!

    post_adoption_v2 = {
        v2_record_req["key"]: _reply_article_with_optional_doc(v2_record_req, title_value="Atlante v2"),
    }
    st_v2_after_fields = reader.step(
        inputs_v2,
        tmp_path,
        dict(post_adoption_v2),
        None,
        {v2_record_req["key"]},
        adopted_snapshot=snap_v1,
        reprocess_value_ids=[title_val_v1["id"]],
        prior_answers=ans_v1,
    )
    assert st_v2_after_fields["done"] is False
    assert all(p["stage"] == "grounding" and p["role"] == "reasoning" for p in st_v2_after_fields["pending"])

    # 3. Resume at v3 switching ONLY Reasoning (A -> B), inheriting historicalSnapshot=v1 & reprocess_value_ids=[title].
    #    post_adoption_answers carries v2's fresh Fields answer while prior_answers carries pre-adoption v1 answers.
    inputs_v3_switch_reasoning = {
        **inputs_v1,
        "selectionId": "66666666-6666-4666-8666-666666666666",
        "reasoningTarget": reasoning_b,
    }
    # Passing post_adoption_answers has zero impact on replay binding digests.
    replay_without_post = reader.Replay(
        inputs_v3_switch_reasoning,
        inputs_v3_switch_reasoning["sourceDigest"],
        {},
        adopted_snapshot=snap_v1,
        reprocess_value_ids=[title_val_v1["id"]],
        prior_answers=ans_v1,
    )
    replay_with_post = reader.Replay(
        inputs_v3_switch_reasoning,
        inputs_v3_switch_reasoning["sourceDigest"],
        {},
        adopted_snapshot=snap_v1,
        reprocess_value_ids=[title_val_v1["id"]],
        prior_answers=ans_v1,
        post_adoption_answers=post_adoption_v2,
    )
    assert replay_without_post.binding == replay_with_post.binding
    assert replay_without_post.bindings == replay_with_post.bindings
    assert replay_without_post.post_adoption_answers == {}

    st_v3, ans_v3, emitted_v3 = _run_article_with_adoption(
        reader,
        inputs_v3_switch_reasoning,
        tmp_path,
        title_value="SHOULD NOT RE-RUN FIELDS",
        adopted_snapshot=snap_v1,
        reprocess_value_ids=[title_val_v1["id"]],
        prior_answers=ans_v1,
        post_adoption_answers=post_adoption_v2,
    )
    assert st_v3["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_v3
    assert not any(r["role"] == "fields" or r["stage"] == "record" for r in emitted_v3)
    assert all(r["role"] == "reasoning" and r["stage"] == "grounding" for r in emitted_v3)
    assert st_v3["snapshot"]["records"] == [{"title": "Atlante v2"}]
    assert v2_record_req["key"] not in ans_v3

    # 4. Backwards compatibility: omitting post_adoption_answers (None) still bypasses pre-adoption v1 and re-runs Fields.
    st_compat, _, emitted_compat = _run_article_with_adoption(
        reader,
        inputs_v3_switch_reasoning,
        tmp_path,
        title_value="Atlante Fallback",
        adopted_snapshot=snap_v1,
        reprocess_value_ids=[title_val_v1["id"]],
        prior_answers=ans_v1,
        post_adoption_answers=None,
    )
    assert st_compat["snapshot"]["coverage"]["processingComplete"] is True
    assert any(r["role"] == "fields" and r["stage"] == "record" for r in emitted_compat)
    assert st_compat["snapshot"]["records"] == [{"title": "Atlante Fallback"}]

    # 5. Switching Fields itself (A -> C) does NOT hit v2's Fields A answer in post_adoption_answers and re-runs Fields on C!
    inputs_v3_switch_fields = {
        **inputs_v1,
        "selectionId": "77777777-7777-4777-8777-777777777777",
        "target": fields_c,
        "model": fields_c["model"],
        "maxTokens": fields_c["maxTokens"],
        "contextTokens": fields_c["contextTokens"],
        "reasoningTarget": reasoning_b,
    }
    st_v3_c, _, emitted_v3_c = _run_article_with_adoption(
        reader,
        inputs_v3_switch_fields,
        tmp_path,
        title_value="Atlante From Fields C",
        adopted_snapshot=snap_v1,
        reprocess_value_ids=[title_val_v1["id"]],
        prior_answers=ans_v1,
        post_adoption_answers=post_adoption_v2,
    )
    assert st_v3_c["snapshot"]["coverage"]["processingComplete"] is True
    record_calls_c = [r for r in emitted_v3_c if r["stage"] == "record"]
    grounding_calls_c = [r for r in emitted_v3_c if r["stage"] == "grounding"]
    assert len(record_calls_c) == 1
    assert record_calls_c[0]["role"] == "fields"
    assert record_calls_c[0]["key"] != v2_record_req["key"]
    assert len(grounding_calls_c) >= 1
    assert all(r["role"] == "reasoning" for r in grounding_calls_c)
    assert st_v3_c["snapshot"]["records"] == [{"title": "Atlante From Fields C"}]


def test_post_adoption_answers_still_bypass_uncommitted_reprocessed_fields_and_exclude_truncated(tmp_path: Path):
    """P4R3-12: Uncommitted reprocessed fields stay bypassed from prior_answers; truncated post-adoption replies are excluded; verified legacy v2 aliases work on post_adoption_answers."""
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
    reasoning_b = {
        **reasoning_a,
        "id": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "name": "Reasoning B",
        "model": "claude-opus-4-5",
    }

    # A. Article with TWO selectively reprocessed fields (`title` record field + `edition` document field):
    #    v2 commits ONLY `title` (`stage="record"`), leaving `edition` (`stage="document"`) uncommitted post-adoption.
    art_dir = tmp_path / "article_two_fields"
    inputs_v1 = _make_article_inputs(
        art_dir,
        ["Title: Atlante", "Edition 1595"],
        target=fields_a,
        reasoning_target=reasoning_a,
        replay_key_version=3,
    )
    inputs_v1["schema"]["schemaNodes"].append({
        "id": "edition",
        "name": "edition",
        "type": "string",
        "valueSource": "document",
    })
    st_v1, ans_v1, emitted_v1 = _run_article_with_adoption(
        reader,
        inputs_v1,
        art_dir,
        title_value="Atlante v1",
        edition_value="Edition v1",
    )
    assert st_v1["snapshot"]["coverage"]["processingComplete"] is True
    assert any(r["stage"] == "record" for r in emitted_v1)
    assert any(r["stage"] == "document" for r in emitted_v1)
    assert any(r["stage"] == "grounding" for r in emitted_v1)
    title_val = next(v for v in st_v1["snapshot"]["values"] if v["fieldId"] == "title")
    edition_val = next(v for v in st_v1["snapshot"]["values"] if v["fieldId"] == "edition")
    snap_v1 = {"id": "job:v1", "version": 1, **st_v1["snapshot"]}
    reprocess_both = [title_val["id"], edition_val["id"]]

    # v2 runs first step: commits fresh `title` (`record`), pauses BEFORE `edition` (`document`) runs!
    inputs_v2 = {**inputs_v1, "selectionId": "55555555-5555-4555-8555-555555555555"}
    st_v2_step1 = reader.step(
        inputs_v2,
        art_dir,
        {},
        None,
        (),
        adopted_snapshot=snap_v1,
        reprocess_value_ids=reprocess_both,
        prior_answers=ans_v1,
    )
    assert st_v2_step1["done"] is False
    assert [p["stage"] for p in st_v2_step1["pending"]] == ["record"]
    v2_record_req = st_v2_step1["pending"][0]
    post_adoption_v2 = {
        v2_record_req["key"]: _reply_article_with_optional_doc(v2_record_req, title_value="Atlante v2"),
    }

    # v3 switches ONLY Reasoning (A -> B):
    # - `title` (`record`) MUST reuse v2's post-adoption answer (0 `record` calls re-billed!)
    # - `edition` (`document`) was NOT committed post-adoption (only exists in pre-adoption `ans_v1`),
    #   so it MUST still be bypassed by `_bypasses_prior_answers()` and re-run!
    # - `grounding` MUST run on Reasoning B!
    inputs_v3 = {
        **inputs_v1,
        "selectionId": "66666666-6666-4666-8666-666666666666",
        "reasoningTarget": reasoning_b,
    }
    st_v3, _, emitted_v3 = _run_article_with_adoption(
        reader,
        inputs_v3,
        art_dir,
        title_value="MUST NOT RE-RUN TITLE",
        edition_value="Edition v2",
        adopted_snapshot=snap_v1,
        reprocess_value_ids=reprocess_both,
        prior_answers=ans_v1,
        post_adoption_answers=post_adoption_v2,
    )
    assert st_v3["snapshot"]["coverage"]["processingComplete"] is True
    assert not any(r["stage"] == "record" for r in emitted_v3)
    doc_calls = [r for r in emitted_v3 if r["stage"] == "document"]
    grounding_calls = [r for r in emitted_v3 if r["stage"] == "grounding"]
    assert len(doc_calls) == 1
    assert doc_calls[0]["role"] == "fields"
    assert doc_calls[0]["key"] in ans_v1  # Pre-adoption document answer existed and was properly bypassed!
    assert len(grounding_calls) >= 1
    assert all(r["role"] == "reasoning" for r in grounding_calls)
    by_field = {v["fieldId"]: v["modelValue"] for v in st_v3["snapshot"]["values"]}
    assert by_field["title"] == "Atlante v2"
    assert by_field["edition"] == "Edition v2"

    # B. Truncated (`finish == "length"`) post-adoption reply MUST still be excluded (never reused and never falls back to bypassed pre-adoption v1).
    truncated_post = {
        v2_record_req["key"]: {
            "text": "",
            "inputTokens": 80,
            "outputTokens": 128,
            "finish": "length",
        },
    }
    st_trunc_first = reader.step(
        inputs_v3,
        art_dir,
        {},
        None,
        (),
        adopted_snapshot=snap_v1,
        reprocess_value_ids=reprocess_both,
        prior_answers=ans_v1,
        post_adoption_answers=truncated_post,
    )
    assert st_trunc_first["done"] is False
    assert [p["stage"] for p in st_trunc_first["pending"]] == ["record"]
    assert st_trunc_first["pending"][0]["key"] == v2_record_req["key"]

    # Defense-in-depth: even if a truncated entry is present directly in `replay.post_adoption_answers`, `_lookup_prior_answer` excludes it.
    replay_direct = reader.Replay(
        inputs_v3,
        inputs_v3["sourceDigest"],
        {},
        adopted_snapshot=snap_v1,
        reprocess_value_ids=reprocess_both,
        prior_answers=ans_v1,
        post_adoption_answers=truncated_post,
    )
    assert replay_direct.post_adoption_answers == {}
    replay_direct.post_adoption_answers[v2_record_req["key"]] = truncated_post[v2_record_req["key"]]
    base_req_stub = {
        "stage": v2_record_req["stage"],
        "system": v2_record_req["system"],
        "user": v2_record_req["user"],
        "schema": v2_record_req["schema"],
        "max_tokens": v2_record_req["max_tokens"],
    }
    assert (
        replay_direct._lookup_prior_answer(
            "fields",
            v2_record_req["key"],
            0,
            False,
            base_req_stub,
            bypass_pre_adoption=True,
        )
        is None
    )

    # C. Catalog with TWO selectively reprocessed entries (`Entry 1` and `Entry 2`):
    #    v2 commits ONLY `Entry 1` post-adoption while `Entry 2` remains only in pre-adoption `prior_answers`.
    cat_dir = tmp_path / "catalog_two_entries"
    cat_v1 = _make_catalog_inputs(
        cat_dir,
        {1: ["Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
        target=fields_a,
        reasoning_target=reasoning_a,
        replay_key_version=3,
    )
    st_cat_v1, ans_cat_v1, _ = _run_catalog_to_completion(
        reader,
        cat_v1,
        cat_dir,
        {"Entry 1:": "Alpha v1", "Entry 2:": "Beta v1"},
    )
    alpha_val = next(v for v in st_cat_v1["snapshot"]["values"] if v["modelValue"] == "Alpha v1")
    beta_val = next(v for v in st_cat_v1["snapshot"]["values"] if v["modelValue"] == "Beta v1")
    cat_snap_v1 = {"id": "cat:v1", "version": 1, **st_cat_v1["snapshot"]}
    cat_reproc_both = (alpha_val["id"], beta_val["id"])

    cat_v2 = {**cat_v1, "selectionId": "55555555-5555-4555-8555-555555555556"}
    st_cat_v2 = reader.step(
        cat_v2,
        cat_dir,
        {},
        None,
        (),
        adopted_snapshot=cat_snap_v1,
        reprocess_value_ids=cat_reproc_both,
        prior_answers=ans_cat_v1,
    )
    assert st_cat_v2["done"] is False
    entry1_req = next(p for p in st_cat_v2["pending"] if p["stage"] == "entry" and "Entry 1:" in p["user"])
    entry2_req = next(p for p in st_cat_v2["pending"] if p["stage"] == "entry" and "Entry 2:" in p["user"])
    assert entry1_req["key"] in ans_cat_v1
    assert entry2_req["key"] in ans_cat_v1
    cat_post_v2 = {
        entry1_req["key"]: _reply_catalog(entry1_req, {"Entry 1:": "Alpha v2"}),
    }

    cat_v3 = {
        **cat_v1,
        "selectionId": "66666666-6666-4666-8666-666666666667",
        "reasoningTarget": reasoning_b,
    }
    answers_cat_v3: dict[str, dict] = {}
    fresh_cat: set[str] = set()
    emitted_cat_v3: list[dict] = []
    st_cat_v3 = None
    for _ in range(12):
        st_cat_v3 = reader.step(
            cat_v3,
            cat_dir,
            answers_cat_v3,
            None,
            fresh_cat,
            adopted_snapshot=cat_snap_v1,
            reprocess_value_ids=cat_reproc_both,
            prior_answers=ans_cat_v1,
            post_adoption_answers=cat_post_v2,
        )
        if st_cat_v3["done"]:
            break
        fresh_cat = set()
        for req in st_cat_v3["pending"]:
            emitted_cat_v3.append(req)
            answers_cat_v3[req["key"]] = _reply_catalog(req, {"Entry 1:": "SHOULD NOT RUN", "Entry 2:": "Beta v2"})
            fresh_cat.add(req["key"])
    assert st_cat_v3 is not None and st_cat_v3["done"] is True
    assert st_cat_v3["snapshot"]["coverage"]["processingComplete"] is True
    cat_entry_calls = [r for r in emitted_cat_v3 if r["stage"] == "entry"]
    cat_disc_calls = [r for r in emitted_cat_v3 if r["stage"] == "discovery"]
    assert len(cat_disc_calls) >= 1
    assert all(r["role"] == "reasoning" for r in cat_disc_calls)
    assert len(cat_entry_calls) == 1
    assert cat_entry_calls[0]["role"] == "fields"
    assert cat_entry_calls[0]["key"] == entry2_req["key"]
    assert "Entry 2:" in cat_entry_calls[0]["user"]
    assert {v["modelValue"] for v in st_cat_v3["snapshot"]["values"]} == {"Alpha v2", "Beta v2"}

    # D. Legacy v2 post-adoption answer is reused via verified legacy v2 alias when upgrading to v3 switching only Reasoning.
    leg_dir = tmp_path / "article_legacy_post_adoption"
    leg_v1 = {
        **_make_article_inputs(
            leg_dir,
            ["Title: Atlante", "Published in 1595."],
            target=fields_a,
            reasoning_target=None,
            replay_key_version=2,
        ),
        "mode": "single",
    }
    st_leg_v1, ans_leg_v1, _ = _run_article_with_adoption(reader, leg_v1, leg_dir, title_value="Atlante Leg v1")
    leg_title_val = next(v for v in st_leg_v1["snapshot"]["values"] if v["fieldId"] == "title")
    leg_snap_v1 = {"id": "leg:v1", "version": 1, **st_leg_v1["snapshot"]}

    leg_v2 = {**leg_v1, "selectionId": "55555555-5555-4555-8555-555555555557"}
    st_leg_v2 = reader.step(
        leg_v2,
        leg_dir,
        {},
        None,
        (),
        adopted_snapshot=leg_snap_v1,
        reprocess_value_ids=[leg_title_val["id"]],
        prior_answers=ans_leg_v1,
    )
    leg_v2_rec = st_leg_v2["pending"][0]
    assert leg_v2_rec["stage"] == "record"
    leg_post_v2 = {
        leg_v2_rec["key"]: _reply_article_with_optional_doc(leg_v2_rec, title_value="Atlante Leg v2"),
    }

    leg_v3_ab = {
        **leg_v1,
        "selectionId": "66666666-6666-4666-8666-666666666668",
        "reasoningTarget": dict(reasoning_b),
        "replayKeyVersion": 3,
    }
    st_leg_v3, _, emitted_leg_v3 = _run_article_with_adoption(
        reader,
        leg_v3_ab,
        leg_dir,
        title_value="MUST NOT RE-RUN",
        adopted_snapshot=leg_snap_v1,
        reprocess_value_ids=[leg_title_val["id"]],
        prior_answers=ans_leg_v1,
        post_adoption_answers=leg_post_v2,
    )
    assert st_leg_v3["snapshot"]["coverage"]["processingComplete"] is True
    assert not any(r["role"] == "fields" or r["stage"] == "record" for r in emitted_leg_v3)
    assert emitted_leg_v3 and all(r["role"] == "reasoning" and r["stage"] == "grounding" for r in emitted_leg_v3)
    assert st_leg_v3["snapshot"]["records"] == [{"title": "Atlante Leg v2"}]


def test_subprocess_main_post_adoption_answers_round_trip(tmp_path: Path):
    """P4R3-12: Real subprocess __main__ stdin wire format accepts top-level `post_adoption_answers` (and camelCase alias) without affecting replay digests."""
    fields_a = {
        "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    reasoning_a = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    reasoning_b = {
        **reasoning_a,
        "id": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "model": "claude-opus-4-5",
    }

    inputs_v1 = _make_article_inputs(
        tmp_path,
        ["Title: Atlante", "Edition 1595"],
        target=fields_a,
        reasoning_target=reasoning_a,
        replay_key_version=3,
        include_top_budget=False,
    )
    inputs_v1["schema"]["schemaNodes"].append({
        "id": "edition",
        "name": "edition",
        "type": "string",
        "valueSource": "document",
    })

    def run_subprocess(
        job_payload: dict,
        *,
        title_value: str,
        edition_value: str,
        max_rounds: int = 12,
    ) -> tuple[dict, dict[str, dict], list[dict]]:
        proc = subprocess.Popen(
            [sys.executable, str(READER_PATH)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert proc.stdin is not None and proc.stdout is not None
        answers_out: dict[str, dict] = {}
        emitted_out: list[dict] = []
        try:
            def exchange(msg: dict) -> dict:
                proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
                proc.stdin.flush()
                line = proc.stdout.readline()
                assert line, proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else "empty stdout"
                return json.loads(line.decode("utf-8"))

            state = exchange(job_payload)
            for _ in range(max_rounds):
                if state["done"]:
                    break
                replies = {}
                for req in state["pending"]:
                    emitted_out.append(req)
                    reply = _reply_article_with_optional_doc(
                        req,
                        title_value=title_value,
                        edition_value=edition_value,
                    )
                    replies[req["key"]] = reply
                    answers_out[req["key"]] = reply
                state = exchange(replies)
        finally:
            proc.stdin.close()
            proc.wait(timeout=10)
        assert proc.returncode == 0
        return state, answers_out, emitted_out

    # 1. Run v1 to completion via subprocess.
    st_v1, ans_v1, _ = run_subprocess(
        {"inputs": inputs_v1, "directory": str(tmp_path), "pdf": None, "answers": {}},
        title_value="Atlante v1",
        edition_value="Edition v1",
    )
    assert st_v1["done"] is True
    title_val = next(v for v in st_v1["snapshot"]["values"] if v["fieldId"] == "title")
    edition_val = next(v for v in st_v1["snapshot"]["values"] if v["fieldId"] == "edition")
    snap_v1 = {"id": "job:v1", "version": 1, **st_v1["snapshot"]}
    reprocess_both = [title_val["id"], edition_val["id"]]

    # 2. Run v2 via subprocess for ONLY 1 round so ONLY `record` (`title`) commits post-adoption before pause!
    inputs_v2 = {**inputs_v1, "selectionId": "55555555-5555-4555-8555-555555555555"}
    st_v2_paused, ans_v2_post, emitted_v2 = run_subprocess(
        {
            "inputs": inputs_v2,
            "directory": str(tmp_path),
            "pdf": None,
            "answers": {},
            "adopted_snapshot": snap_v1,
            "reprocess_value_ids": reprocess_both,
            "prior_answers": ans_v1,
        },
        title_value="Atlante v2",
        edition_value="SHOULD NOT RUN YET",
        max_rounds=1,
    )
    assert st_v2_paused["done"] is False
    assert [r["stage"] for r in emitted_v2] == ["record"]
    assert len(ans_v2_post) == 1

    # 3. Resume v3 via subprocess switching ONLY Reasoning (A -> B) with top-level `post_adoption_answers` and `prior_answers`.
    inputs_v3 = {
        **inputs_v1,
        "selectionId": "66666666-6666-4666-8666-666666666666",
        "reasoningTarget": reasoning_b,
    }
    assert "post_adoption_answers" not in inputs_v3
    st_v3, _, emitted_v3 = run_subprocess(
        {
            "inputs": inputs_v3,
            "directory": str(tmp_path),
            "pdf": None,
            "answers": {},
            "adopted_snapshot": snap_v1,
            "reprocess_value_ids": reprocess_both,
            "prior_answers": ans_v1,
            "post_adoption_answers": ans_v2_post,
        },
        title_value="MUST NOT RE-RUN TITLE",
        edition_value="Edition v2",
    )
    assert st_v3["done"] is True
    assert st_v3["snapshot"]["coverage"]["processingComplete"] is True
    assert not any(r["stage"] == "record" for r in emitted_v3)
    assert any(r["stage"] == "document" and r["role"] == "fields" for r in emitted_v3)
    assert any(r["stage"] == "grounding" and r["role"] == "reasoning" for r in emitted_v3)
    by_field = {v["fieldId"]: v["modelValue"] for v in st_v3["snapshot"]["values"]}
    assert by_field["title"] == "Atlante v2"
    assert by_field["edition"] == "Edition v2"

    # 4. Also verify camelCase wire payload (`priorAnswers` + `postAdoptionAnswers`) with single reprocessed `title`:
    #    0 Fields calls emitted at all, only `grounding` on Reasoning B!
    st_camel, _, emitted_camel = run_subprocess(
        {
            "inputs": inputs_v3,
            "directory": str(tmp_path),
            "pdf": None,
            "answers": {},
            "adoptedSnapshot": snap_v1,
            "reprocessValueIds": [title_val["id"]],
            "priorAnswers": ans_v1,
            "postAdoptionAnswers": ans_v2_post,
        },
        title_value="MUST NOT RE-RUN TITLE",
        edition_value="MUST NOT RE-RUN EDITION",
    )
    assert st_camel["done"] is True
    assert st_camel["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_camel
    assert not any(r["role"] == "fields" for r in emitted_camel)
    assert all(r["role"] == "reasoning" and r["stage"] == "grounding" for r in emitted_camel)
    by_field_camel = {v["fieldId"]: v["modelValue"] for v in st_camel["snapshot"]["values"]}
    assert by_field_camel["title"] == "Atlante v2"
    assert by_field_camel["edition"] == "Edition v1"


def test_clean_restart_excluded_from_v2_v3_and_legacy_alias_replay_bindings_preserving_v1(tmp_path: Path):
    """P4R5-10: `cleanRestart` and `cleanRestartAfterVersion` are excluded from v2/v3/legacy-v2-alias bindings while v1 stays verbatim."""
    reader = _load_reader()
    target_b = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Model B",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    target_c = {
        "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "name": "Model C",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }

    # 1. v3 `_replay_binding` and `_legacy_v2_replay_bindings` exclude `cleanRestart` and `cleanRestartAfterVersion`.
    v3_plain = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha"]},
        target=target_b,
        reasoning_target=target_c,
        replay_key_version=3,
    )
    src_digest = v3_plain["sourceDigest"]
    v3_clean_restart = {
        **v3_plain,
        "cleanRestart": True,
        "cleanRestartAfterVersion": 2,
    }
    v3_after_restart = {
        **v3_plain,
        "cleanRestartAfterVersion": 2,
    }
    for role in (None, "fields", "reasoning"):
        expected = reader._replay_binding(v3_plain, src_digest, role=role)
        assert reader._replay_binding(v3_clean_restart, src_digest, role=role) == expected
        assert reader._replay_binding(v3_after_restart, src_digest, role=role) == expected
    for role in ("fields", "reasoning"):
        expected_aliases = reader._legacy_v2_replay_bindings(v3_plain, src_digest, role)
        assert reader._legacy_v2_replay_bindings(v3_clean_restart, src_digest, role) == expected_aliases
        assert reader._legacy_v2_replay_bindings(v3_after_restart, src_digest, role) == expected_aliases

    # 2. v2 `_replay_binding` also excludes `cleanRestart` and `cleanRestartAfterVersion`.
    v2_plain = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha"]},
        target=target_b,
        replay_key_version=2,
    )
    v2_clean_restart = {
        **v2_plain,
        "cleanRestart": True,
        "cleanRestartAfterVersion": 2,
    }
    for role in (None, "fields", "reasoning"):
        assert reader._replay_binding(v2_clean_restart, src_digest, role=role) == reader._replay_binding(
            v2_plain, src_digest, role=role,
        )

    # 3. v1 (`replayKeyVersion is None`) remains completely unchanged (`digest([inputs, source_digest])`).
    v1_plain = _make_catalog_inputs(
        tmp_path,
        {1: ["Entry 1: Alpha"]},
        target=target_b,
        replay_key_version=None,
    )
    v1_with_flag = {**v1_plain, "cleanRestart": True, "cleanRestartAfterVersion": 2}
    assert reader._replay_binding(v1_plain, src_digest) == digest([v1_plain, src_digest])
    assert reader._replay_binding(v1_with_flag, src_digest) == digest([v1_with_flag, src_digest])
    assert reader._replay_binding(v1_with_flag, src_digest) != reader._replay_binding(v1_plain, src_digest)


def test_clean_restart_catalog_reuses_discovery_after_fields_only_switch(tmp_path: Path):
    """P4R5-10: Catalog discovery committed under `cleanRestart: true` on B/B is reused with 0 discovery re-billing when switching only Fields B -> C without `cleanRestart`."""
    reader = _load_reader()
    target_b = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Connection B",
        "provider": "anthropic",
        "model": "claude-sonnet-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }
    target_c = {
        "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "name": "Connection C",
        "provider": "openai",
        "model": "gpt-4o",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    markers_b = {"Entry 1:": "Alpha B", "Entry 2:": "Beta B"}
    markers_c = {"Entry 1:": "Alpha C", "Entry 2:": "Beta C"}

    # 1. Clean restart on connection B (shared B/B: `reasoningTarget` omitted, `cleanRestart: true`).
    inputs_clean_bb = {
        **_make_catalog_inputs(
            tmp_path,
            {1: ["Entry 1: Alpha artifact"], 2: ["Entry 2: Beta artifact"]},
            target=target_b,
            reasoning_target=None,
            replay_key_version=3,
        ),
        "cleanRestart": True,
        "cleanRestartAfterVersion": 1,
    }
    answers_discovery: dict[str, dict] = {}
    fresh: set[str] = set()
    discovery_count = 0
    st_after_disc = None
    for _ in range(8):
        st_after_disc = reader.step(inputs_clean_bb, tmp_path, answers_discovery, None, fresh)
        assert st_after_disc["done"] is False
        if not any(req["stage"] == "discovery" for req in st_after_disc["pending"]):
            break
        fresh = set()
        for req in st_after_disc["pending"]:
            if req["stage"] == "discovery":
                discovery_count += 1
                answers_discovery[req["key"]] = _reply_catalog(req, markers_b)
                fresh.add(req["key"])
    assert discovery_count >= 1
    assert st_after_disc is not None and st_after_disc["pending"]
    assert all(req["stage"] == "entry" for req in st_after_disc["pending"])

    # 2. Pause and switch ONLY Fields B -> C (keeping Reasoning B) without `cleanRestart` (retaining `cleanRestartAfterVersion: 1`).
    inputs_switch_fields_cb = {
        **{k: v for k, v in inputs_clean_bb.items() if k != "cleanRestart"},
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "target": dict(target_c),
        "model": target_c["model"],
        "maxTokens": target_c["maxTokens"],
        "contextTokens": target_c["contextTokens"],
        "reasoningTarget": dict(target_b),
    }
    assert "cleanRestart" not in inputs_switch_fields_cb
    assert inputs_switch_fields_cb["cleanRestartAfterVersion"] == 1

    answers_cb: dict[str, dict] = {}
    fresh = set()
    emitted_cb: list[dict] = []
    st_cb = None
    for _ in range(10):
        st_cb = reader.step(
            inputs_switch_fields_cb,
            tmp_path,
            answers_cb,
            None,
            fresh,
            prior_answers=answers_discovery,
        )
        if st_cb["done"]:
            break
        fresh = set()
        for req in st_cb["pending"]:
            emitted_cb.append(req)
            answers_cb[req["key"]] = _reply_catalog(req, markers_c)
            fresh.add(req["key"])
    assert st_cb is not None and st_cb["done"] is True
    assert st_cb["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_cb
    assert not any(r["stage"] == "discovery" or r["role"] == "reasoning" for r in emitted_cb)
    assert all(r["stage"] == "entry" and r["role"] == "fields" for r in emitted_cb)
    assert {v["modelValue"] for v in st_cb["snapshot"]["values"]} == {"Alpha C", "Beta C"}

    # 3. Also verify dropping `cleanRestartAfterVersion` as well still yields 0 discovery re-billing.
    inputs_switch_fields_no_floor = {
        k: v for k, v in inputs_switch_fields_cb.items() if k != "cleanRestartAfterVersion"
    }
    st_no_floor_first = reader.step(
        inputs_switch_fields_no_floor,
        tmp_path,
        {},
        None,
        (),
        prior_answers=answers_discovery,
    )
    assert st_no_floor_first["done"] is False
    assert st_no_floor_first["pending"]
    assert all(r["stage"] == "entry" and r["role"] == "fields" for r in st_no_floor_first["pending"])


def test_clean_restart_article_reuses_fields_after_reasoning_only_switch(tmp_path: Path):
    """P4R5-10: Article Fields (`record`) committed under `cleanRestart: true` on B/B is reused with 0 Fields re-billing when switching only Reasoning B -> C without `cleanRestart`."""
    reader = _load_reader()
    target_b = {
        "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "name": "Connection B",
        "provider": "openai",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "contextTokens": 128_000,
        "maxTokens": 16_384,
        "credential": "remembered",
    }
    target_c = {
        "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "name": "Connection C",
        "provider": "anthropic",
        "model": "claude-opus-4-5",
        "baseUrl": "https://api.anthropic.com/v1",
        "contextTokens": 200_000,
        "maxTokens": 64_000,
        "credential": "remembered",
    }

    # 1. Clean restart on connection B (shared B/B: `cleanRestart: true`, `cleanRestartAfterVersion: 1`).
    inputs_clean_bb = {
        **_make_article_inputs(
            tmp_path,
            ["Title: Atlante", "Published in 1595."],
            target=target_b,
            reasoning_target=None,
            replay_key_version=3,
        ),
        "cleanRestart": True,
        "cleanRestartAfterVersion": 1,
    }
    st_rec = reader.step(inputs_clean_bb, tmp_path, {}, None, ())
    assert st_rec["done"] is False
    assert [r["stage"] for r in st_rec["pending"]] == ["record"]
    rec_req = st_rec["pending"][0]
    answers_after_fields = {
        rec_req["key"]: _reply_article_with_grounding(rec_req, "Atlante B"),
    }
    st_ground_pending = reader.step(
        inputs_clean_bb,
        tmp_path,
        dict(answers_after_fields),
        None,
        {rec_req["key"]},
    )
    assert st_ground_pending["done"] is False
    assert st_ground_pending["pending"]
    assert all(r["stage"] == "grounding" for r in st_ground_pending["pending"])

    # 2. Pause and switch ONLY Reasoning B -> C (keeping Fields B) without `cleanRestart`.
    inputs_switch_reasoning_bc = {
        **{k: v for k, v in inputs_clean_bb.items() if k != "cleanRestart"},
        "selectionId": "55555555-5555-4555-8555-555555555555",
        "reasoningTarget": dict(target_c),
    }
    assert "cleanRestart" not in inputs_switch_reasoning_bc
    assert inputs_switch_reasoning_bc["cleanRestartAfterVersion"] == 1

    answers_bc: dict[str, dict] = {}
    fresh: set[str] = set()
    emitted_bc: list[dict] = []
    st_bc = None
    for _ in range(10):
        st_bc = reader.step(
            inputs_switch_reasoning_bc,
            tmp_path,
            answers_bc,
            None,
            fresh,
            prior_answers=answers_after_fields,
        )
        if st_bc["done"]:
            break
        fresh = set()
        for req in st_bc["pending"]:
            emitted_bc.append(req)
            answers_bc[req["key"]] = _reply_article_with_grounding(req, "SHOULD NOT RE-RUN FIELDS")
            fresh.add(req["key"])
    assert st_bc is not None and st_bc["done"] is True
    assert st_bc["snapshot"]["coverage"]["processingComplete"] is True
    assert emitted_bc
    assert not any(r["role"] == "fields" or r["stage"] == "record" for r in emitted_bc)
    assert all(r["role"] == "reasoning" and r["stage"] == "grounding" for r in emitted_bc)
    assert st_bc["snapshot"]["records"] == [{"title": "Atlante B"}]

    # 3. Also verify dropping `cleanRestartAfterVersion` as well still yields 0 Fields re-billing.
    inputs_switch_reasoning_no_floor = {
        k: v for k, v in inputs_switch_reasoning_bc.items() if k != "cleanRestartAfterVersion"
    }
    st_no_floor_first = reader.step(
        inputs_switch_reasoning_no_floor,
        tmp_path,
        {},
        None,
        (),
        prior_answers=answers_after_fields,
    )
    assert st_no_floor_first["done"] is False
    assert st_no_floor_first["pending"]
    assert all(r["role"] == "reasoning" and r["stage"] == "grounding" for r in st_no_floor_first["pending"])
