"""Unit tests for Phase 2B vision multimodal transport, composer=2 captures, hydration, and retained box anchors."""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, StreamObject

from kei_exp.kie.extract import captured_provider, llm, retained, run
from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.passages import Evidence
from kei_exp.kie.vision import index_pdf


def _make_simple_pdf() -> bytes:
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=300)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})})
    content = StreamObject()
    content._data = b"BT /F1 12 Tf 40 250 Td (Invoice INV-99) Tj ET\n"
    page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_openai_chat_images_and_429_no_retry() -> None:
    chat = llm.OpenAIChat(url="http://127.0.0.1:9999/v1/chat/completions", model="dummy")
    # Text-only request stays string content.
    text_body = chat.request_body(system="sys", user="usr", schema=None)
    assert text_body["messages"][1]["content"] == "usr"

    # Multimodal request encodes data URI blocks only on the wire.
    raw_img = b"\x89PNG\r\n\x1a\nfake"
    mm_body = chat.request_body(system="sys", user="usr", schema=None, images=[("image/png", raw_img)])
    parts = mm_body["messages"][1]["content"]
    assert isinstance(parts, list) and parts[0] == {"type": "text", "text": "usr"}
    assert parts[1]["type"] == "image_url"
    expected_url = f"data:image/png;base64,{base64.b64encode(raw_img).decode('ascii')}"
    assert parts[1]["image_url"]["url"] == expected_url

    calls = 0

    def fake_post(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        return SimpleNamespace(status_code=429, text="rate limited", json=lambda: {})

    with patch.object(llm, "_http_post", side_effect=fake_post):
        with pytest.raises(llm.RateLimitError):
            chat.complete(system="sys", user="usr", schema=None, images=[("image/png", raw_img)])
    assert calls == 1


def test_durable_index_reuses_planning_renders_and_checks_pdf_content(tmp_path: Path) -> None:
    from kei_exp.kie.vision.page_index import durable_index

    path = tmp_path / "input.pdf"
    data = _make_simple_pdf()
    path.write_bytes(data)
    cold = durable_index(path, ocr_words=False)
    planned = durable_index(path, ocr_words=True)
    assert planned is not cold and planned.ocr_words
    planned.render_page(1, dpi=72, image_format="JPEG")
    assert durable_index(path, ocr_words=True) is planned
    assert durable_index(path, ocr_words=False) is planned
    path.write_bytes(data.replace(b"INV-99", b"INV-88"))
    assert durable_index(path, ocr_words=True).source_sha256 != planned.source_sha256


def test_replanning_uses_bounded_page_descriptors_after_render_eviction(monkeypatch):
    from dataclasses import replace
    from kei_exp.kie.vision import VisionOptions, engine
    from kei_exp.kie.vision.page_index import DocumentIndex

    doc = DocumentIndex(_make_simple_pdf(), ocr_words=False, render_cache_bytes=1)
    original = doc.render_page
    calls = []

    def render(*args, **kwargs):
        calls.append(kwargs)
        return original(*args, **kwargs)

    monkeypatch.setattr(doc, "render_page", render)
    options = VisionOptions()
    ref, = engine._render_refs(doc, (1,), options)
    assert not doc._render_cache
    assert engine._render_refs(doc, (1,), options) == (ref,)
    assert len(calls) == 1
    assert doc.verified_images([ref]) and len(calls) == 2
    with pytest.raises(ValueError, match="digest mismatch"):
        doc.verified_images([replace(ref, sha256="0" * 64)])
    for changed in (replace(options, dpi=72, detail_dpi=72), replace(options, image_format="PNG"), options):
        other, = engine._render_refs(doc, (1,), changed)
        assert other.format == changed.image_format.lower() and other.dpi == changed.dpi
    assert len(calls) == 6
    doc.jpeg_quality = 75
    changed, = engine._render_refs(doc, (1,), options)
    assert len(calls) == 7 and changed.sha256 != ref.sha256
    with pytest.raises(ValueError, match="digest mismatch"):
        doc.verified_images([ref])


@pytest.mark.parametrize("intent", ["PAUSE", "STOP"])
def test_control_during_index_stops_between_pages_without_pinning(tmp_path, monkeypatch, intent):
    from collections import OrderedDict
    from kei_exp.kie.extract.durable import Boundary
    from kei_exp.kie.vision import page_index
    from kei_exp.workflows.coordination import Lease

    def call(routine, *_):
        if routine == "claim":
            return {"epoch": 1, "intent": "RUN", "selection": {}}
        return intent if routine == "heartbeat" else {}

    path = tmp_path / "input.pdf"
    pdf = PdfWriter()
    for _ in range(2):
        pdf.add_blank_page(width=300, height=200)
    pdf.write(path)
    lease = Lease(SimpleNamespace(process="test", call=call), "job", "attempt")
    planner = CapturePlanner(lease)
    monkeypatch.setattr(page_index, "_DURABLE_INDEXES", OrderedDict())
    ticks = iter([False, True])
    monkeypatch.setattr(lease._stop, "wait", lambda _: next(ticks))
    reads = []

    def read(_):
        reads.append(True)
        lease._renew()
        return ()

    monkeypatch.setattr(page_index, "read_page_words", read)
    with pytest.raises(Boundary):
        page_index.durable_index(path, ocr_words=True, check=planner.check_index)
    assert len(reads) == 1 and not page_index._DURABLE_INDEXES


def test_index_digest_includes_word_positions_even_when_the_prompt_is_identical() -> None:
    from dataclasses import replace

    data = _make_simple_pdf()
    first, rebuilt = (index_pdf(data, ocr_words=False) for _ in range(2))
    assert first.index_digest == rebuilt.index_digest
    moved = index_pdf(data, ocr_words=False)
    page = moved.pages[0]
    line = page.lines[0]
    word = replace(line.words[0], ink_bbox=(0.1, 0.1, 0.2, 0.1))
    changed = replace(line, words=(word, *line.words[1:]))
    moved.pages[0] = replace(page, lines=(changed, *page.lines[1:]))
    assert moved.pages[0].line_index_text() == first.pages[0].line_index_text()
    assert moved.index_digest != first.index_digest


def test_hydrate_vision_http_request_verifies_sha256(tmp_path: Path) -> None:
    pdf_path = tmp_path / "input.pdf"
    pdf_bytes = _make_simple_pdf()
    pdf_path.write_bytes(pdf_bytes)
    doc = index_pdf(pdf_bytes, ocr_words=False)
    _, width_px, height_px, sha = doc.render_page(1, dpi=72, image_format="JPEG")

    body = {
        "imageRefs": [
            {
                "page": 1,
                "dpi": 72,
                "format": "jpeg",
                "crop_norm": None,
                "width_px": width_px,
                "height_px": height_px,
                "sha256": sha,
            }
        ],
        "httpRequest": {
            "model": "dummy",
            "max_tokens": 256,
            "messages": [{"role": "system", "content": "sys"}, {"role": "user", "content": "usr"}],
        },
    }
    for adapter in ("codex-cli", "claude-code"):
        cli = {"httpRequest": {"user": "usr"}, "imageRefs": body["imageRefs"]}
        request = captured_provider.hydrate_vision_http_request(cli, pdf_path, adapter=adapter)
        assert request["images"][0][0] == "image/jpeg"
        assert request["image_reserve"] == llm.image_token_reserve(request["images"])
        assert cli["httpRequest"] == {"user": "usr"}
    with pytest.raises(ValueError, match="image count"):
        captured_provider.hydrate_vision_http_request({**body, "imageRefs": []}, pdf_path)
    hydrated = captured_provider.hydrate_vision_http_request(body, pdf_path)
    assert isinstance(hydrated["messages"][1]["content"], list)
    assert hydrated["messages"][1]["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    # Original template stays text-only (never mutated in place).
    assert body["httpRequest"]["messages"][1]["content"] == "usr"

    # Tampered sha256 must fail loudly.
    bad_body = {
        **body,
        "imageRefs": [{**body["imageRefs"][0], "sha256": "0" * 64}],
    }
    with pytest.raises(ValueError, match="digest mismatch"):
        captured_provider.hydrate_vision_http_request(bad_body, pdf_path)


def test_retained_anchor_id_supports_box_and_segment_links() -> None:
    box_link = {"kind": "box", "page": 2, "boxes_pt": [[10.0, 20.5, 50.25, 32.75]], "path": ["records", 0, "inv"]}
    page_only = {"kind": "box", "page": 3, "path": ["records", 0, "inv"]}
    seg_link = {"segment": "p1_s4", "cell": "c2", "path": ["records", 0, "inv"]}
    assert retained._anchor_id(box_link) == "b_p2_1000_2050_5025_3275"
    wrapped = {**box_link, "boxes_pt": [*box_link["boxes_pt"], [10.125, 40, 72.125, 50]]}
    assert retained._anchor_id(wrapped) == "b_p2_1000_2050_5025_3275_1013_4000_7213_5000"
    assert retained._anchor_id(page_only) == "p3"
    assert retained._anchor_id(seg_link) == "a_p1_s4_c2"


def test_capture_planner_complete_vision_stores_no_base64(tmp_path: Path) -> None:
    pdf_bytes = _make_simple_pdf()
    doc = index_pdf(pdf_bytes, ocr_words=False)
    _, w, h, sha = doc.render_page(1, dpi=72, image_format="JPEG")

    from kei_exp.kie.vision import ImageRef

    finalized_payloads: list[dict] = []

    class FakeLease:
        def __init__(self) -> None:
            self.attempt = "att-1"
            self.state = {
                "selection": {"id": "sel-1", "schemaTree": {"schemaNodes": []}},
                "source": {"generation": "g1", "sourceRevisionId": "rev-1"},
                "effective": {
                    "options": {},
                    "models": {"fields": {"key": "k", "model": "m", "adapter": "instruct", "adapterVersion": 1, "url": "http://127.0.0.1:1", "timeout": 10, "maxTokens": 512}},
                },
            }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {}
            if routine == "publish_plan":
                return {"digest": "d" * 64}
            if routine == "capture_unit":
                return {"id": "cap-1", "checkpoint": None, "input": None, "candidates": []}
            if routine == "finalize_input":
                finalized_payloads.append(args[1])
                return {}
            return {}

    class FakeCounter:
        context_tokens = 32768

        def request_tokens(self, *_args):
            return 100

        def identity(self):
            return {"source": "fake"}

    planner = CapturePlanner(FakeLease(), counters={"fields": FakeCounter()})
    chat = llm.OpenAIChat(url="http://127.0.0.1:1/v1/chat/completions", model="m")
    ref = ImageRef(page=1, dpi=72, format="jpeg", crop_norm=None, width_px=w, height_px=h, sha256=sha)
    with pytest.raises(NeedsCall):
        planner.complete_vision(
            chat,
            stage="extract",
            window_id="w1-p1-1",
            pages=(1,),
            image_refs=(ref,),
            system="sys",
            user="usr",
            schema={"type": "object", "properties": {}, "additionalProperties": False},
            max_tokens=256,
        )
    assert len(finalized_payloads) == 1
    req = finalized_payloads[0]
    assert req["composer"] == 2
    assert "data:image/" not in json.dumps(req)
    assert req["body"]["imageRefs"][0]["sha256"] == sha


def test_run_dispatch_vision_default(tmp_path: Path) -> None:
    pdf_path = tmp_path / "input.pdf"
    pdf_path.write_bytes(_make_simple_pdf())
    req = run.ExtractRequest.model_validate(
        {
            "schema": {
                "recordDescription": "Invoice",
                "recordScope": "document",
                "schemaNodes": [{"id": "f_inv", "name": "invoice", "type": "string"}],
            },
            "options": {"strategy": "article", "reader": "vision-v1"},
        }
    )
    assert req.options.dumped() == run.Options(strategy="article").dumped()
    assert req.options.dumped()["reader"] == "vision-v1"

    class FakeVisionChat:
        model = "fake-vision"

        def __init__(self) -> None:
            self.saw_images = False

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None, images=None):
            self.saw_images = bool(images)
            return llm.Reply(
                text='{"data": {"invoice": "INV-99"}, "refs": [["invoice", 1, 1, 1]]}',
                input_tokens=50,
                output_tokens=20,
                finish="stop",
                seconds=0.1,
            )

    fake_chat = FakeVisionChat()
    ev = Evidence(run_id="r1", generation="g1", digest="d" * 64, source_name="test.pdf", page_count=1, passages=())
    result = run.dispatch(tmp_path, ev, req, Router(fake_chat, fake_chat))
    assert fake_chat.saw_images is True
    assert result["records"] == [{"invoice": "INV-99"}]
    assert result["strategy"] == "article"
    assert result["record_scopes"] == {0: "document"}
    assert result["evidence"][0]["kind"] == "box"
    assert result["evidence"][0]["boxes_pt"]


def test_rate_limit_is_http_error_and_nuextract_refused(tmp_path: Path) -> None:
    import requests
    assert issubclass(llm.RateLimitError, requests.HTTPError)
    pdf_path = tmp_path / "input.pdf"
    pdf_path.write_bytes(_make_simple_pdf())
    req = run.ExtractRequest.model_validate(
        {
            "schema": {
                "recordDescription": "Invoice",
                "recordScope": "document",
                "schemaNodes": [{"id": "f_inv", "name": "invoice", "type": "string"}],
            },
            "options": {"strategy": "article", "reader": "vision-v1"},
        }
    )
    nu = llm.NuExtractChat(url="http://127.0.0.1:1/v1/chat/completions", model="nu")
    ev = Evidence(run_id="r1", generation="g1", digest="d" * 64, source_name="test.pdf", page_count=1, passages=())
    with pytest.raises(ValueError, match="NuExtractChat"):
        run.dispatch(tmp_path, ev, req, Router(nu, nu))


def test_vision_end_to_end_publish_final_catalog_disagreements_and_occurrence_ids(tmp_path: Path) -> None:
    pdf_bytes = _make_simple_pdf()
    (tmp_path / "input.pdf").write_bytes(pdf_bytes)
    schema_tree = {
        "recordDescription": "Catalog items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_inv", "name": "invoice", "type": "string", "recordIdentity": True},
            {"id": "f_color", "name": "color", "type": "string"},
            {"id": "f_file", "name": "filename", "type": "string", "valueSource": "source-filename"},
        ],
    }
    req = run.ExtractRequest.model_validate({"schema": schema_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}})

    class FakeVisionChat:
        model = "fake-vision"

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None, images=None):
            return llm.Reply(
                text=json.dumps(
                    {
                        "data": {
                            "records": [
                                {"invoice": "INV-99", "color": "Red"},
                                {"invoice": "INV-99", "color": "Blue"},
                                {"invoice": "INV-100", "color": "Green"},
                            ]
                        },
                        "refs": [["records[0].invoice", 1, 1, 1]],
                    }
                ),
                input_tokens=50,
                output_tokens=20,
                finish="stop",
                seconds=0.1,
            )

    ev = Evidence(run_id="r1", generation="g1", digest="d" * 64, source_name="cat.pdf", page_count=1, passages=())
    result = run.dispatch(tmp_path, ev, req, Router(FakeVisionChat(), FakeVisionChat()))
    assert result["strategy"] == "catalog"

    published: list[dict] = []

    class FakeLease:
        def __init__(self) -> None:
            self.attempt = "att-1"
            self.state = {
                "generation": 1,
                "selection": {"id": "sel-1", "schemaRevisionId": "rev-s1", "schemaTree": schema_tree},
                "source": {"sourceRevisionId": "src-1", "generation": "g1"},
                "effective": {"options": {"strategy": "catalog"}},
                "recordScopes": result["record_scopes"],
            }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {}
            if routine == "publish_snapshot":
                published.append({"identity": args[0], "selectionId": args[1], "values": args[2], "coverage": args[3]})
                return {"id": "snap-1"}
            return {}

    retained.publish_final(FakeLease(), result)
    assert len(published) == 1
    values = published[0]["values"]
    # Record 0 ("INV-99") has color disagreement; Record 1 ("INV-100") MUST stay "Green" without disagreement.
    color_vals = [v for v in values if v["fieldId"] == "f_color"]
    assert len(color_vals) == 2
    by_val = {v["modelValue"]: v for v in color_vals}
    assert None in by_val and "disagreement" in by_val[None]
    assert "Green" in by_val and "disagreement" not in by_val["Green"]
    assert by_val[None]["grounding"] == "ungrounded"
    # Grounded box link on INV-99 carries deterministic non-empty occurrenceIds.
    inv_val = next(v for v in values if v["fieldId"] == "f_inv" and v["modelValue"] == "INV-99")
    assert inv_val["grounding"] == "grounded"
    assert inv_val["evidence"][0]["occurrenceIds"] == [f"{inv_val['evidence'][0]['anchorId']}_0"]
    # Invented ungrounded value "Green" has no boxes_pt -> ungrounded.
    assert by_val["Green"]["grounding"] == "ungrounded"


def test_catalog_document_field_disagreement_publishes_with_incomplete_marker(tmp_path: Path) -> None:
    writer = PdfWriter()
    for text_line in ("Batch: B-1", "Batch: B-2"):
        page = writer.add_blank_page(width=400, height=200)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        font_ref = writer._add_object(font)
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
        )
        content = StreamObject()
        content._data = b"BT /F1 12 Tf 40 150 Td (%s) Tj ET\n" % text_line.encode("latin-1")
        page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    (tmp_path / "input.pdf").write_bytes(buf.getvalue())

    schema_tree = {
        "recordDescription": "Catalog items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_item", "name": "item", "type": "string"},
            {"id": "f_batch", "name": "batch", "type": "string", "valueSource": "document"},
        ],
    }
    req = run.ExtractRequest.model_validate({"schema": schema_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}})
    replies = iter(
        [
            llm.Reply(
                text=json.dumps(
                    {
                        "data": {"records": [], "document": {"batch": "B-1"}},
                        "refs": [["document.batch", 1, 1, 1]],
                    }
                ),
                input_tokens=40,
                output_tokens=20,
                finish="stop",
                seconds=0.1,
            ),
            llm.Reply(
                text=json.dumps(
                    {
                        "data": {"records": [], "document": {"batch": "B-2"}},
                        "refs": [["document.batch", 2, 1, 1]],
                    }
                ),
                input_tokens=40,
                output_tokens=20,
                finish="stop",
                seconds=0.1,
            ),
        ]
    )

    class FakeVisionChat:
        model = "fake-vision"

        def complete(self, *, system: str, user: str, schema: dict | None, max_tokens: int | None = None, images=None):
            return next(replies)

    ev = Evidence(run_id="r1", generation="g1", digest="d" * 64, source_name="cat.pdf", page_count=2, passages=())
    from kei_exp.kie.vision import VisionOptions
    with patch("kei_exp.kie.vision.VisionOptions", return_value=VisionOptions(max_pages_per_window=1)):
        result = run.dispatch(tmp_path, ev, req, Router(FakeVisionChat(), FakeVisionChat()))
    assert len(result["document_disagreements"]) == 1

    published: list[dict] = []

    class FakeLease:
        def __init__(self) -> None:
            self.attempt = "att-1"
            self.state = {
                "generation": 1,
                "selection": {"id": "sel-1", "schemaRevisionId": "rev-s1", "schemaTree": schema_tree},
                "source": {"sourceRevisionId": "src-1", "generation": "g1"},
                "effective": {"options": {"strategy": "catalog"}},
                "recordScopes": result["record_scopes"],
            }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {}
            if routine == "publish_snapshot":
                published.append({"identity": args[0], "selectionId": args[1], "values": args[2], "coverage": args[3]})
                return {"id": "snap-1"}
            return {}

    retained.publish_final(FakeLease(), result)
    assert len(published) == 1
    batch_val = next(v for v in published[0]["values"] if v["fieldId"] == "f_batch")
    assert batch_val["modelValue"] is None
    assert batch_val["processing"] == "saved"
    assert batch_val["grounding"] == "ungrounded"
    assert len(batch_val["disagreement"]) == 1
    assert batch_val["disagreement"][0]["path"] == []
    assert published[0]["coverage"]["completedDocumentFields"][batch_val["id"]] is False


def test_round2_durable_regressions(tmp_path: Path) -> None:
    from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
    from kei_exp.kie.vision import VisionOptions
    from kei_exp.review_signals.support import assess_support
    from kei_exp.workflows import durable_extract

    writer = PdfWriter()
    for text_line in ("Invoice: 123", "Invoice: 456"):
        page = writer.add_blank_page(width=400, height=200)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        font_ref = writer._add_object(font)
        page[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})}
        )
        content = StreamObject()
        content._data = b"BT /F1 12 Tf 40 150 Td (%s) Tj ET\n" % text_line.encode("latin-1")
        page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    (tmp_path / "input.pdf").write_bytes(buf.getvalue())

    # 1. Article valueSource="document" preserves box Evidence (uncontested) and disagreement (conflicting).
    art_tree = {
        "recordDescription": "Article with document field",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "f_title", "name": "title", "type": "string"},
            {"id": "f_inv", "name": "invoice", "type": "string", "valueSource": "document"},
        ],
    }
    art_req = run.ExtractRequest.model_validate({"schema": art_tree, "options": {"strategy": "article", "reader": "vision-v1"}})
    art_replies = iter(
        [
            llm.Reply(text='{"data": {"title": "Doc", "invoice": "123"}, "refs": [["invoice", 1, 1, 1]]}', input_tokens=20, output_tokens=10, finish="stop", seconds=0.1),
            llm.Reply(text='{"data": {"title": "Doc", "invoice": "456"}, "refs": [["invoice", 2, 1, 1]]}', input_tokens=20, output_tokens=10, finish="stop", seconds=0.1),
        ]
    )

    class _Chat:
        model = "fake-vision"

        def complete(self, *, system, user, schema, max_tokens=None, images=None):
            return next(art_replies)

    ev = Evidence(run_id="r1", generation="g1", digest="d" * 64, source_name="art.pdf", page_count=2, passages=())
    with patch("kei_exp.kie.vision.VisionOptions", return_value=VisionOptions(max_pages_per_window=1)):
        art_res = run.dispatch(tmp_path, ev, art_req, Router(_Chat(), _Chat()))
    assert len(art_res["document_disagreements"]) == 1

    # Single uncontested reading keeps box Evidence under document_values.
    art_single_req = run.ExtractRequest.model_validate({"schema": art_tree, "options": {"strategy": "article", "reader": "vision-v1"}})
    class _SingleChat:
        model = "fake-vision"

        def complete(self, *, system, user, schema, max_tokens=None, images=None):
            return llm.Reply(text='{"data": {"title": "Doc", "invoice": "123"}, "refs": [["invoice", 1, 1, 1]]}', input_tokens=20, output_tokens=10, finish="stop", seconds=0.1)

    with patch("kei_exp.kie.vision.VisionOptions", return_value=VisionOptions(max_pages_per_window=2)):
        art_single = run.dispatch(tmp_path, ev, art_single_req, Router(_SingleChat(), _SingleChat()))
    assert any(lk["path"] == ["document_values", "invoice"] and lk.get("boxes_pt") for lk in art_single["evidence"])

    # 2. Historical nested document conflict restores old reading (99) and preserves unresolved disagreement when old is None.
    nested_tree = {
        "recordDescription": "Nested doc",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_item", "name": "item", "type": "string"},
            {
                "id": "f_meta",
                "name": "meta",
                "type": "object",
                "valueSource": "document",
                "children": [{"id": "f_invoice", "name": "invoice", "type": "integer"}],
            },
        ],
    }
    doc_rid = retained.record_identity("src-1", "document-fields")
    old_meta = {
        "id": retained.digest([doc_rid, "f_meta"]),
        "recordId": doc_rid,
        "fieldId": "f_meta",
        "path": ["records", 0, "meta"],
        "selectionId": "sel-old",
        "schemaRevisionId": "rev-old",
        "node": nested_tree["schemaNodes"][1],
        "modelValue": {"invoice": 99},
        "evidence": [],
        "grounding": "ungrounded",
        "processing": "saved",
        "lineage": [],
    }
    nested_state = {
        "generation": 1,
        "selection": {"id": "sel-new", "schemaRevisionId": "rev-new", "schemaTree": nested_tree},
        "source": {"sourceRevisionId": "src-1", "generation": "g1"},
        "effective": {"options": {"strategy": "catalog"}},
    }
    fresh_conflict = [{"path": ["f_meta", "f_invoice"], "alternatives": [{"value": 123, "segments": ["p1"]}, {"value": 456, "segments": ["p2"]}]}]
    vals_restored, _, _ = retained._compile_values(
        nested_state,
        {"meta": {"invoice": None}},
        "document-fields",
        historical={"snapshot": {"id": "snap-old", "values": [old_meta], "coverage": {}}},
        complete=True,
        field_ids={"f_meta"},
        disagreements=fresh_conflict,
        document_conflicts=fresh_conflict,
    )
    assert vals_restored[0]["modelValue"] == {"invoice": 99}
    assert "disagreement" not in vals_restored[0]

    old_meta_none = {**old_meta, "modelValue": {"invoice": None}, "processing": "absent"}
    vals_kept, _, _ = retained._compile_values(
        nested_state,
        {"meta": {"invoice": None}},
        "document-fields",
        historical={"snapshot": {"id": "snap-old", "values": [old_meta_none], "coverage": {}}},
        complete=True,
        field_ids={"f_meta"},
        disagreements=fresh_conflict,
        document_conflicts=fresh_conflict,
    )
    assert vals_kept[0]["modelValue"] == {"invoice": None}
    assert vals_kept[0]["processing"] == "saved"
    assert len(vals_kept[0]["disagreement"]) == 1

    # 3. Catalog ordinal remapping preserves disagreement on destination ordinal 1.
    cat_tree = {
        "recordDescription": "Cat",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string", "recordIdentity": True},
            {"id": "f_color", "name": "color", "type": "string"},
            {"id": "f_batch", "name": "batch", "type": "string", "valueSource": "document"},
        ],
    }
    old_scope = {"page": 9, "line": 1, "row": 0}
    old_rid = retained.record_identity("src-1", old_scope)
    old_snap = {
        "id": "snap-old",
        "values": [
            {
                "id": retained.digest([old_rid, "f_sku"]),
                "recordId": old_rid,
                "fieldId": "f_sku",
                "path": ["records", 0, "sku"],
                "selectionId": "sel-old",
                "schemaRevisionId": "rev-old",
                "node": cat_tree["schemaNodes"][0],
                "modelValue": "OLD",
                "evidence": [],
                "grounding": "ungrounded",
                "processing": "saved",
                "lineage": [],
            }
        ],
        "coverage": {"completedDocumentFields": {}},
    }
    cat_published: list[dict] = []

    class _CatLease:
        attempt = "att-1"
        state = {
            "generation": 1,
            "selection": {"id": "sel-new", "schemaRevisionId": "rev-new", "schemaTree": cat_tree},
            "source": {"sourceRevisionId": "src-1", "generation": "g1"},
            "effective": {"options": {"strategy": "catalog"}},
            "recordScopes": {0: {"page": 1, "line": 1, "row": 0}},
        }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {"snapshot": old_snap}
            if routine == "read_latest_snapshot":
                return old_snap
            if routine == "publish_snapshot":
                cat_published.append({"values": args[2], "coverage": args[3]})
                return {"id": "snap-new"}
            return {}

    cat_result = {
        "strategy": "catalog",
        "records": [{"sku": "A1", "color": None}],
        "record_scopes": {0: {"page": 1, "line": 1, "row": 0}},
        "document_values": {"batch": "B-1"},
        "evidence": [],
        "disagreements": [{"record": 0, "path": ["f_color"], "alternatives": [{"value": "Red", "segments": ["p1"]}, {"value": "Blue", "segments": ["p2"]}]}],
        "document_disagreements": [],
        "incomplete_pages": [2],
        "completeness": {"processing": False},
        "calls": [],
    }
    retained.publish_final(_CatLease(), cat_result)
    assert cat_published
    color_row = next(v for v in cat_published[0]["values"] if v["fieldId"] == "f_color")
    assert color_row["path"] == ["records", 1, "color"]
    assert len(color_row["disagreement"]) == 1
    batch_row = next(v for v in cat_published[0]["values"] if v["fieldId"] == "f_batch")
    # 4. Incomplete vision run keeps completedDocumentFields[id] not True (omitted or False).
    assert not cat_published[0]["coverage"]["completedDocumentFields"].get(batch_row["id"], False)

    # 5. A prior PDF selection can be read again without legacy text masking.
    class _HistRuntime:
        historical = {"snapshot": {"id": "snap-old", "values": []}}

    reread = run.dispatch(tmp_path, ev, art_single_req, Router(_SingleChat(), _SingleChat(), _HistRuntime()))
    assert reread["method"]["reader"] == "vision-v1"

    # 6. Composer=2 formatRefused triggers _fallback_vision without response_format.
    class _MemLease:
        def __init__(self) -> None:
            self.state = {
                "selection": {"id": "sel-1", "schemaTree": art_tree},
                "source": {"generation": "g1"},
                "effective": {"options": {}, "models": {"fields": {"adapter": "instruct", "model": "m"}}},
            }
            self.captures: dict[str, dict] = {}
            self.finalized: dict[str, dict] = {}
            self.seq = 0

        def call(self, routine: str, *args):
            if routine == "publish_plan":
                return {"digest": "pd"}
            if routine == "capture_unit":
                key = args[1]
                desc = args[2]
                if key not in self.captures:
                    self.seq += 1
                    self.captures[key] = {"id": f"cap-{self.seq}", "descriptor": desc, "checkpoint": None, "input": None}
                return self.captures[key]
            if routine == "finalize_input":
                cap_id, req_body = args
                self.finalized[cap_id] = req_body
                for c in self.captures.values():
                    if c["id"] == cap_id:
                        c["input"] = {"request": req_body}
                return {}
            return {}

    mem = _MemLease()
    planner = CapturePlanner(mem, counters={"fields": type("C", (), {"context_tokens": 32768, "request_tokens": lambda *_: 100, "identity": lambda *_: {"source": "s", "model": "m", "input_counting": "exact"}})()})
    class _ReqChat:
        model = "m"
        def request_body(self, **kw):
            return {"model": "m", "max_tokens": kw["max_tokens"], "messages": [{"role": "system", "content": kw["system"]}, {"role": "user", "content": kw["user"]}], "response_format": {"type": "json_object"}}
    from kei_exp.kie.vision.protocol import ImageRef
    iref = ImageRef(page=1, dpi=72, format="jpeg", crop_norm=None, width_px=200, height_px=200, sha256="a" * 64)
    with pytest.raises(NeedsCall):
        planner.complete_vision(_ReqChat(), stage="extract", window_id="w1", pages=(1,), image_refs=(iref,), system="s", user="u", schema={"type": "object"}, max_tokens=256)
    first_cap = mem.captures[next(iter(mem.captures))]
    first_cap["checkpoint"] = {"outputDigest": "od1", "output": {"formatRefused": True, "calls": []}}
    planner_replay = CapturePlanner(mem, counters={"fields": type("C", (), {"context_tokens": 32768, "request_tokens": lambda *_: 100, "identity": lambda *_: {"source": "s", "model": "m", "input_counting": "exact"}})()})
    with pytest.raises(NeedsCall):
        planner_replay.complete_vision(_ReqChat(), stage="extract", window_id="w1", pages=(1,), image_refs=(iref,), system="s", user="u", schema={"type": "object"}, max_tokens=256)
    assert len(mem.finalized) == 2
    assert "response_format" not in mem.finalized["cap-2"]["body"]["httpRequest"]
    assert mem.finalized["cap-2"]["composer"] == 2
    assert mem.finalized["cap-2"]["body"]["imageRefs"]

    # 7. Composer=2 returned-usage validation & composer=1 Article arbitration 429 retention.
    class _FakeInvokeLease:
        def __init__(self, req_obj: dict, strategy: str = "article") -> None:
            self.req_obj = req_obj
            self.failed: list[str] = []
            self.committed: dict | None = None
            self.state = {
                "source": {"runId": "r1"},
                "selection": {"resolved": {"options": {"strategy": strategy}}, "schemaTree": {
                    "recordDescription": "Item", "recordScope": "document",
                    "schemaNodes": [{"id": "f_x", "name": "x", "type": "number"}],
                }},
            }

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def call(self, routine: str, *args):
            if routine == "read_call":
                return {"checkpoint": None, "intent": "RUN", "input": {"digest": "d1", "request": self.req_obj}}
            if routine == "begin_call":
                return True
            if routine == "fail_call":
                self.failed.append(args[0])
                return {}
            if routine == "commit_output":
                self.committed = args[2]
                return {"recoverable": False}
            return {}

    pdf_path = tmp_path / "input.pdf"
    pdf_path.write_bytes(_make_simple_pdf())
    doc = index_pdf(pdf_path, ocr_words=False)
    _, width, height, sha = doc.render_page(1, dpi=72, image_format="JPEG")
    ref = {"page": 1, "dpi": 72, "width_px": width, "height_px": height,
           "format": "jpeg", "crop_norm": None, "sha256": sha}
    from kei_exp.kie.vision.prompt import envelope_response_schema
    response_schema = envelope_response_schema(Schema.model_validate(_FakeInvokeLease({}).state["selection"]["schemaTree"]))
    c2_req = {
        "composer": 2,
        "provider": {"adapter": "instruct", "model": "m", "url": "http://127.0.0.1:1"},
        "budget": {"counted": 2000, "context": 32768, "reserve": 256},
        "body": {"stage": "extract", "record": None, "system": "s", "user": "u", "schema": response_schema, "max_tokens": 256, "httpRequest": {"messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]}, "imageRefs": [ref]},
    }
    for bad_reply in (
        llm.Reply(text="{}", input_tokens=None, output_tokens=10, finish="stop", seconds=0.1),
        llm.Reply(text="{}", input_tokens=2001, output_tokens=10, finish="length", seconds=0.1),
        llm.Reply(text="{}", input_tokens=100, output_tokens=300, finish="length", seconds=0.1),
        llm.Reply(text="not JSON", input_tokens=100, output_tokens=20, finish="stop", seconds=0.1),
        llm.Reply(text='{"data":{"other":1}}', input_tokens=100, output_tokens=20, finish="stop", seconds=0.1),
        llm.Reply(text='{"data":{"x":"1"}}', input_tokens=100, output_tokens=20, finish="stop", seconds=0.1),
        llm.Reply(text='{"data":{"x":', input_tokens=100, output_tokens=20, finish="length", seconds=0.1),
        llm.Reply(text=r'{"data":{"x":1},"cursor":"data:image\u002fpng;base64,abc"}',
                  input_tokens=100, output_tokens=20, finish="stop", seconds=0.1),
    ):
        fl = _FakeInvokeLease(c2_req)
        with patch.object(durable_extract, "Lease", return_value=fl), patch.object(
            durable_extract, "coordinator", return_value=None
        ), patch.object(durable_extract, "chat_for", return_value=object()), patch.object(
            durable_extract.runs, "directory_of", return_value=tmp_path
        ), patch.object(
            durable_extract, "CapturedChat"
        ) as cc:
            cc.return_value.complete.return_value = bad_reply
            res_bad = durable_extract.invoke_capture("e1", "a1", "c1")
        assert res_bad["ok"] is False
        assert fl.committed is not None and fl.committed["calls"][0]["ok"] is False
        assert fl.committed["rawText"] == ""

    for text, finish in (('{"data":{"x":1}}', "stop"), ('{"data":{"x":1},"refs":[', "length")):
        fl = _FakeInvokeLease(c2_req)
        with patch.object(durable_extract, "Lease", return_value=fl), patch.object(
            durable_extract, "coordinator", return_value=None
        ), patch.object(durable_extract, "chat_for", return_value=object()), patch.object(
            durable_extract.runs, "directory_of", return_value=tmp_path
        ), patch.object(durable_extract, "CapturedChat") as cc:
            cc.return_value.complete.return_value = llm.Reply(
                text=text, input_tokens=100, output_tokens=20, finish=finish, seconds=0.1
            )
            assert durable_extract.invoke_capture("e1", "a1", "c1")["ok"]
        assert fl.committed["rawText"] == text
        assert fl.committed["calls"][0]["error"] is None

    c1_arb_req = {
        "composer": 1,
        "provider": {"adapter": "instruct", "model": "m", "url": "http://127.0.0.1:1"},
        "budget": {"counted": 500, "context": 32768, "reserve": 256},
        "body": {"stage": "arbitration", "record": 0, "system": "s", "user": "u", "schema": {}, "max_tokens": 256, "httpRequest": {}},
    }
    fl_arb = _FakeInvokeLease(c1_arb_req, strategy="article")
    with patch.object(durable_extract, "Lease", return_value=fl_arb), patch.object(
        durable_extract, "coordinator", return_value=None
    ), patch.object(durable_extract, "chat_for", return_value=object()), patch.object(
        durable_extract, "CapturedChat"
    ), patch.object(durable_extract.calls, "complete", side_effect=llm.RateLimitError("429")):
        durable_extract.invoke_capture("e1", "a1", "c2")
    assert fl_arb.failed == []
    assert fl_arb.committed is not None and "RateLimitError" in fl_arb.committed["calls"][0]["error"]

    # 8. Pre-capture budget split on 16,384-token window.
    from kei_exp.kie.vision import engine as v_engine
    vdoc = index_pdf(buf.getvalue(), ocr_words=False)
    vschema = v_engine.Schema.model_validate(art_tree)
    options = VisionOptions(max_pages_per_window=2, context_tokens=16384, max_tokens=4096)
    calls_n = 0
    def _bcheck(spec):
        nonlocal calls_n
        calls_n += 1
        return len(spec.pages) == 1
    sent = []
    def stop_after_first(spec):
        sent.append(spec.pages)
        return v_engine.ModelReply("", stopped=True)
    v_engine.run_vision(vdoc, vschema, stop_after_first, options, budget_check=_bcheck)
    assert sent == [(1,)] and calls_n == 2

    # 9. review_signals/support.py abstains cleanly on box Evidence without KeyError.
    box_val = {
        "id": "v1",
        "path": ["records", 0, "title"],
        "processing": "saved",
        "node": {"id": "f_title", "name": "title", "type": "string"},
        "modelValue": "Doc",
        "evidence": [{"producer": {"kind": "box", "path": ["records", 0, "title"], "page": 1, "boxes_pt": [[1, 1, 10, 10]], "text": "Doc", "source": "pdf", "support": "literal"}}],
    }
    checks = assess_support([box_val], Evidence(run_id="r1", generation="g1", digest="d" * 64, source_name="a.pdf", page_count=1, passages=()))
    assert checks["v1"]["judgments"][0]["status"] == "unavailable"

    # 10. Historical nested document restoration drops inaccessible disagreements beneath null ancestors.
    deep_tree = {
        "recordDescription": "Deep doc",
        "recordScope": "records",
        "schemaNodes": [
            {
                "id": "f_meta",
                "name": "meta",
                "type": "object",
                "valueSource": "document",
                "children": [
                    {
                        "id": "f_sub",
                        "name": "sub",
                        "type": "object",
                        "children": [{"id": "f_i", "name": "i", "type": "integer"}],
                    },
                    {"id": "f_other", "name": "other", "type": "integer"},
                ],
            }
        ],
    }
    deep_old = {
        "id": retained.digest([doc_rid, "f_meta"]),
        "recordId": doc_rid,
        "fieldId": "f_meta",
        "path": ["records", 0, "meta"],
        "selectionId": "sel-old",
        "schemaRevisionId": "rev-old",
        "node": deep_tree["schemaNodes"][0],
        "modelValue": {"sub": None, "other": 42},
        "evidence": [],
        "grounding": "ungrounded",
        "processing": "saved",
        "lineage": [],
    }
    deep_state = {
        "generation": 1,
        "selection": {"id": "sel-new", "schemaRevisionId": "rev-new", "schemaTree": deep_tree},
        "source": {"sourceRevisionId": "src-1", "generation": "g1"},
        "effective": {"options": {"strategy": "catalog"}},
    }
    deep_conflict = [{"path": ["f_meta", "f_sub", "f_i"], "alternatives": [{"value": 1, "segments": ["p1"]}, {"value": 2, "segments": ["p2"]}]}]
    deep_vals, _, _ = retained._compile_values(
        deep_state,
        {"meta": {"sub": None, "other": 42}},
        "document-fields",
        historical={"snapshot": {"id": "snap-old", "values": [deep_old], "coverage": {}}},
        complete=True,
        field_ids={"f_meta"},
        disagreements=deep_conflict,
        document_conflicts=deep_conflict,
    )
    assert deep_vals[0]["modelValue"] == {"sub": None, "other": 42}
    assert "disagreement" not in deep_vals[0]


def test_round4_durable_truncated_catalog_doc_lossy_decimal_and_single_page_budget(tmp_path: Path) -> None:
    from kei_exp.kie.extract import retained, run as extract_run
    from kei_exp.kie.passages import Evidence

    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=300)
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})})
    content = StreamObject()
    content._data = b"BT /F1 12 Tf 40 250 Td (Header B-99) Tj 0 -20 Td (Total 1.00000000000000001) Tj ET\n"
    page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    pdf_path = tmp_path / "input.pdf"
    pdf_path.write_bytes(buf.getvalue())

    class _PubLease:
        attempt = "att-r4"

        def __init__(self, tree: dict, strategy: str, record_scopes: dict) -> None:
            self.published: list[dict] = []
            self.state = {
                "generation": 1,
                "selection": {"id": "sel-r4", "schemaRevisionId": "rev-r4", "schemaTree": tree},
                "source": {"sourceRevisionId": "src-1", "generation": "g4"},
                "effective": {"options": {"strategy": strategy}},
                "recordScopes": record_scopes,
            }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {"snapshot": None}
            if routine == "read_latest_snapshot":
                return None
            if routine == "publish_snapshot":
                self.published.append({"values": args[2], "coverage": args[3]})
                return {"id": "snap-r4"}
            return {}

    class _MockRuntime:
        historical = None

        def __init__(self, responses, *, fits: bool = True) -> None:
            self.responses = list(responses)
            self.fits = fits
            self.calls = 0

        def vision_fits_budget(self, *_args, **_kwargs) -> bool:
            return self.fits

        def complete_vision(self, *_args, **_kwargs) -> dict:
            text, finish = self.responses[self.calls]
            self.calls += 1
            return {
                "rawText": text,
                "calls": [{"finish": finish, "input_tokens": 100, "output_tokens": 20, "seconds": 0.1}],
                "httpStatus": 200,
            }

    class _MockChat:
        model = "mock-vlm"
        context_tokens = 16384

        def complete(self, *, system: str, user: str, schema=None, max_tokens: int = 1024, images=None):
            raise AssertionError("durable path must use complete_vision")

    class _MockRouter:
        def __init__(self, runtime) -> None:
            self.runtime = runtime

        def for_stage(self, _stage: str):
            return _MockChat()

    ev = Evidence(run_id="r4", generation="g4", digest="a" * 64, source_name="r4.pdf", page_count=1, passages=())

    # 1. Truncated Catalog with unread document.batch does NOT mark completedDocumentFields[id] = true.
    cat_tree = {
        "recordDescription": "Items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string"},
            {"id": "f_batch", "name": "batch", "type": "string", "valueSource": "document"},
        ],
    }
    cat_req = extract_run.ExtractRequest.model_validate(
        {"schema": cat_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}}
    )
    rt_cat = _MockRuntime(
        [
            ('{"data": {"records": [{"sku": "A1"}], "document": {"batch": "B-', "length"),
            ('{"data": {"records": []}, "more": false}', "stop"),
        ]
    )
    res_cat = extract_run._dispatch_vision(tmp_path, ev, cat_req, _MockRouter(rt_cat))
    assert retained.document_complete(res_cat) is False
    lease_cat = _PubLease(cat_tree, "catalog", {str(k): v for k, v in res_cat["record_scopes"].items()})
    retained.publish_final(lease_cat, res_cat)
    doc_rid = retained.record_identity("src-1", "document-fields")
    batch_id = retained.digest([doc_rid, "f_batch"])
    assert lease_cat.published[0]["coverage"].get("completedDocumentFields", {}).get(batch_id) is not True

    # 2. An unrepresentable Decimal leaves the window incomplete and the cell provisional.
    num_tree = {
        "recordDescription": "Num",
        "recordScope": "document",
        "schemaNodes": [{"id": "f_x", "name": "x", "type": "number"}],
    }
    num_req = extract_run.ExtractRequest.model_validate(
        {"schema": num_tree, "options": {"strategy": "article", "reader": "vision-v1"}}
    )
    rt_num = _MockRuntime(
        [('{"data": {"x": 1.00000000000000001}, "refs": [["x", 1, 2, 2]]}', "stop")]
    )
    res_num = extract_run._dispatch_vision(tmp_path, ev, num_req, _MockRouter(rt_num))
    lease_num = _PubLease(num_tree, "article", {"0": "document"})
    retained.publish_final(lease_num, res_num)
    x_val = next(v for v in lease_num.published[0]["values"] if v["fieldId"] == "f_x")
    assert x_val["modelValue"] is None
    assert res_num["completeness"]["processing"] is False
    assert x_val["processing"] == "unprocessed"
    assert x_val["grounding"] == "provisional"
    assert x_val["evidence"] == []

    # 3. Single-page extract failing vision_fits_budget never invokes complete_vision or raises ValueError.
    rt_over = _MockRuntime([], fits=False)
    res_over = extract_run._dispatch_vision(tmp_path, ev, num_req, _MockRouter(rt_over))
    assert rt_over.calls == 0
    assert res_over["incomplete_pages"] == [1]
    assert res_over["completeness"]["processing"] is False
    lease_over = _PubLease(num_tree, "article", {"0": "document"})
    retained.publish_final(lease_over, res_over)
    assert lease_over.published[0]["values"][0]["processing"] == "unprocessed"

    # 4. Truncated Catalog document.codes array with 2 closed items + empty continuation
    #    must NOT mark completedDocumentFields[id] = true.
    cat_codes_tree = {
        "recordDescription": "Items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string"},
            {"id": "f_codes", "name": "codes", "type": "array", "itemType": "string", "valueSource": "document"},
        ],
    }
    cat_codes_req = extract_run.ExtractRequest.model_validate(
        {"schema": cat_codes_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}}
    )
    rt_codes = _MockRuntime(
        [
            ('{"data": {"records": [{"sku": "A1"}], "document": {"codes": ["C1", "C2", "C3-cu', "length"),
            ('{"data": {"records": []}, "more": false}', "stop"),
        ]
    )
    res_codes = extract_run._dispatch_vision(tmp_path, ev, cat_codes_req, _MockRouter(rt_codes))
    assert retained.document_complete(res_codes) is False
    lease_codes = _PubLease(cat_codes_tree, "catalog", {str(k): v for k, v in res_codes["record_scopes"].items()})
    retained.publish_final(lease_codes, res_codes)
    codes_id = retained.digest([doc_rid, "f_codes"])
    assert lease_codes.published[0]["coverage"].get("completedDocumentFields", {}).get(codes_id) is not True

    # 5. Extreme exponent 1e9999999999999999999999 in saved durable reply never escapes _dispatch_vision on replay.
    for _ in range(2):
        rt_exp = _MockRuntime([('{"data": {"x": 1e9999999999999999999999}}', "stop")])
        res_exp = extract_run._dispatch_vision(tmp_path, ev, num_req, _MockRouter(rt_exp))
        assert res_exp["incomplete_pages"] == [1]
        assert res_exp["completeness"]["processing"] is False

    # 6. Unpaired UTF-16 surrogates in saved value string or cursor never raise UnicodeEncodeError on publish.
    str_tree = {
        "recordDescription": "Items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_invoice", "name": "invoice", "type": "string"},
            {"id": "f_color", "name": "color", "type": "string"},
        ],
    }
    str_req = extract_run.ExtractRequest.model_validate(
        {"schema": str_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}}
    )
    for raw_payload in (
        r'{"data": {"records": [{"invoice": "INV-99", "color": "\ud800"}]}, "refs": []}',
        r'{"data": {"records": [{"invoice": "INV-99", "color": "Red"}]}, "more": true, "cursor": "\ud800"}',
    ):
        rt_surr = _MockRuntime([(raw_payload, "stop")])
        res_surr = extract_run._dispatch_vision(tmp_path, ev, str_req, _MockRouter(rt_surr))
        assert res_surr["incomplete_pages"] == [1]
        assert res_surr["completeness"]["processing"] is False
        lease_surr = _PubLease(str_tree, "catalog", {str(k): v for k, v in res_surr["record_scopes"].items()})
        retained.publish_final(lease_surr, res_surr)
        assert lease_surr.published

    # 7. Catalog document.a truncated -> continuation more=true -> empty records reply never marks completed.
    cat_a_tree = {
        "recordDescription": "Items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string"},
            {"id": "f_a", "name": "a", "type": "array", "itemType": "string", "valueSource": "document"},
        ],
    }
    cat_a_req = extract_run.ExtractRequest.model_validate(
        {"schema": cat_a_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}}
    )
    rt_cat_a = _MockRuntime(
        [
            ('{"data": {"records": [{"sku": "1"}], "document": {"a": ["A1", "cu', "length"),
            ('{"data": {"records": [], "document": {"a": ["A2"]}}, "more": true}', "stop"),
            ('{"data": {"records": []}, "more": false}', "stop"),
        ]
    )
    res_cat_a = extract_run._dispatch_vision(tmp_path, ev, cat_a_req, _MockRouter(rt_cat_a))
    assert retained.document_complete(res_cat_a) is False
    lease_cat_a = _PubLease(cat_a_tree, "catalog", {str(k): v for k, v in res_cat_a["record_scopes"].items()})
    retained.publish_final(lease_cat_a, res_cat_a)
    a_id = retained.digest([doc_rid, "f_a"])
    assert lease_cat_a.published[0]["coverage"].get("completedDocumentFields", {}).get(a_id) is not True


def test_round7_durable_non_bmp_pdf_and_catalog_doc_switch(tmp_path: Path) -> None:
    from kei_exp.kie.extract import durable, llm, retained, run as extract_run
    from kei_exp.kie.extract.durable import CapturePlanner, NeedsCall
    from kei_exp.kie.extract.models import Router
    from kei_exp.kie.passages import Evidence

    # 1. PDF with valid supplementary Unicode (<5A> -> 😀) and lone surrogate (<5B> -> <D800>)
    #    reaches NeedsCall cleanly via run.dispatch + CapturePlanner on both instruct and openai-compatible.
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=200)
    cmap = StreamObject()
    cmap._data = (
        b"/CIDInit /ProcSet findresource begin\n"
        b"12 dict begin\n"
        b"begincmap\n"
        b"/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
        b"/CMapName /TestCMap def\n"
        b"/CMapType 2 def\n"
        b"1 begincodespacerange <00> <FF> endcodespacerange\n"
        b"2 beginbfchar\n"
        b"<5A> <D83DDE00>\n"
        b"<5B> <D800>\n"
        b"endbfchar\n"
        b"endcmap\n"
        b"CMapName currentdict /CMap defineresource pop\n"
        b"end\nend\n"
    )
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
            NameObject("/ToUnicode"): writer._add_object(cmap),
        }
    )
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})}
    )
    content = StreamObject()
    content._data = b"BT /F1 12 Tf 40 150 Td (Hello ) Tj <5A> Tj ( ) Tj <5B> Tj ( world) Tj ET\n"
    page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    (tmp_path / "input.pdf").write_bytes(buf.getvalue())

    art_tree = {
        "recordDescription": "Sym",
        "recordScope": "document",
        "schemaNodes": [{"id": "f_s", "name": "s", "type": "string"}],
    }
    art_req = extract_run.ExtractRequest.model_validate(
        {"schema": art_tree, "options": {"strategy": "article", "reader": "vision-v1"}}
    )
    ev = Evidence(run_id="r7", generation="g7", digest="b" * 64, source_name="r7.pdf", page_count=1, passages=())

    class _StubLease:
        def __init__(self, adapter: str) -> None:
            self.state = {
                "selection": {"id": "sel-r7", "schemaTree": art_tree},
                "source": {"generation": "g7"},
                "effective": {"options": {}, "models": {"fields": {"adapter": adapter, "model": "m"}}},
            }
            self.captures: dict[str, dict] = {}
            self.seq = 0

        def call(self, routine: str, *args):
            if routine == "publish_plan":
                return {"digest": "pd"}
            if routine == "capture_unit":
                key, desc = args[1], args[2]
                if key not in self.captures:
                    self.seq += 1
                    self.captures[key] = {"id": f"cap-{self.seq}", "descriptor": desc, "checkpoint": None, "input": None}
                return self.captures[key]
            if routine == "finalize_input":
                cap_id, req_body = args
                for c in self.captures.values():
                    if c["id"] == cap_id:
                        c["input"] = {"request": req_body}
                return {}
            return {}

    class _StubCounter:
        context_tokens = 32768

        def request_tokens(self, *_args, **_kwargs) -> int:
            return 100

        def identity(self) -> dict:
            return {"source": "s", "model": "m", "input_counting": "exact"}

    for adapter_name, chat_obj in (
        ("instruct", llm.OpenAIChat(url="http://127.0.0.1:9999/v1/chat/completions", model="m")),
        ("openai-compatible", llm.CompatibleChat(url="http://127.0.0.1:9999/v1/chat/completions", model="m", context_tokens=32768)),
    ):
        lease = _StubLease(adapter_name)
        planner = CapturePlanner(lease, counters={"fields": _StubCounter()})
        with pytest.raises(NeedsCall):
            extract_run.dispatch(tmp_path, ev, art_req, Router(chat_obj, chat_obj, planner))

    # 2. Catalog 3-reply doc-array switch omitting document.b never marks completedDocumentFields[b] = true.
    cat_ab_tree = {
        "recordDescription": "Items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string"},
            {"id": "f_a", "name": "a", "type": "array", "itemType": "string", "valueSource": "document"},
            {"id": "f_b", "name": "b", "type": "array", "itemType": "string", "valueSource": "document"},
        ],
    }
    cat_req = extract_run.ExtractRequest.model_validate(
        {"schema": cat_ab_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}}
    )
    replies = iter(
        [
            ('{"data": {"records": [], "document": {"a": ["A1", "cu', "length"),
            ('{"data": {"records": [], "document": {"a": [], "b": ["B1"]}}, "more": true, "cursor": "B1"}', "stop"),
            ('{"data": {"records": [], "document": {"a": []}}, "more": false}', "stop"),
        ]
    )

    class _MockRuntime:
        historical = None

        def vision_fits_budget(self, *_args, **_kwargs) -> bool:
            return True

        def complete_vision(self, *_args, **_kwargs) -> dict:
            text, finish = next(replies)
            return {"rawText": text, "calls": [{"finish": finish, "input_tokens": 50, "output_tokens": 10, "seconds": 0.1}], "httpStatus": 200}

    class _MockChat:
        model = "m"
        context_tokens = 16384

        def complete(self, *, system: str, user: str, schema=None, max_tokens: int = 1024, images=None):
            raise AssertionError("durable path must use complete_vision")

    class _MockRouter:
        runtime = _MockRuntime()

        def for_stage(self, _stage: str):
            return _MockChat()

    res = extract_run._dispatch_vision(tmp_path, ev, cat_req, _MockRouter())
    assert retained.document_complete(res) is False
    published: list[dict] = []

    class _PubLease:
        attempt = "att-r7"
        state = {
            "generation": 1,
            "selection": {"id": "sel-r7c", "schemaRevisionId": "rev-r7c", "schemaTree": cat_ab_tree},
            "source": {"sourceRevisionId": "src-1", "generation": "g7"},
            "effective": {"options": {"strategy": "catalog"}},
            "recordScopes": {str(k): v for k, v in res["record_scopes"].items()},
        }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {"snapshot": None}
            if routine == "read_latest_snapshot":
                return None
            if routine == "publish_snapshot":
                published.append({"values": args[2], "coverage": args[3]})
                return {"id": "snap-r7c"}
            return {}

    retained.publish_final(_PubLease(), res)
    doc_rid = retained.record_identity("src-1", "document-fields")
    b_id = retained.digest([doc_rid, "f_b"])
    assert published[0]["coverage"].get("completedDocumentFields", {}).get(b_id) is not True

    # 3. Round-8 durable checks: whitespace `"  "` closing truncated document.a and omitted required `document`
    #    must NEVER set completedDocumentFields[a] = true.
    a_id = retained.digest([doc_rid, "f_a"])
    for seq in (
        [
            ('{"data": {"records": [], "document": {"a": ["A1", "cu', "length"),
            ('{"data": {"records": [], "document": {"a": "  ", "b": []}}, "more": false}', "stop"),
            ('{"data": {"records": []}, "more": false}', "stop"),
        ],
        [
            ('{"data": {"records": []}, "refs": [], "cursor": null, "more": false}', "stop"),
        ],
    ):
        it = iter(seq)

        class _R8Runtime:
            historical = None

            def vision_fits_budget(self, *_args, **_kwargs) -> bool:
                return True

            def complete_vision(self, *_args, **_kwargs) -> dict:
                text, finish = next(it)
                return {"rawText": text, "calls": [{"finish": finish, "input_tokens": 20, "output_tokens": 10, "seconds": 0.1}], "httpStatus": 200}

        class _R8Router:
            runtime = _R8Runtime()

            def for_stage(self, _stage: str):
                return _MockChat()

        res_r8 = extract_run._dispatch_vision(tmp_path, ev, cat_req, _R8Router())
        assert retained.document_complete(res_r8) is False
        pub_r8: list[dict] = []

        class _R8PubLease:
            attempt = "att-r8"
            state = {
                "generation": 1,
                "selection": {"id": "sel-r8", "schemaRevisionId": "rev-r8", "schemaTree": cat_ab_tree},
                "source": {"sourceRevisionId": "src-1", "generation": "g7"},
                "effective": {"options": {"strategy": "catalog"}},
                "recordScopes": {str(k): v for k, v in res_r8["record_scopes"].items()},
            }

            def call(self, routine: str, *args):
                if routine == "historical_coverage":
                    return {"snapshot": None}
                if routine == "read_latest_snapshot":
                    return None
                if routine == "publish_snapshot":
                    pub_r8.append({"values": args[2], "coverage": args[3]})
                    return {"id": "snap-r8"}
                return {}

        retained.publish_final(_R8PubLease(), res_r8)
        assert pub_r8[0]["coverage"].get("completedDocumentFields", {}).get(a_id) is not True

    # 4. Round-10 durable checks: Catalog document object-array missing required child `b`
    #    and Article omitting valueSource="document" field `name` NEVER set completedDocumentFields[id] = true.
    cat_doc_arr_tree = {
        "recordDescription": "Items",
        "recordScope": "records",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string"},
            {
                "id": "f_d",
                "name": "d",
                "type": "array",
                "valueSource": "document",
                "children": [
                    {"id": "f_a", "name": "a", "type": "string"},
                    {"id": "f_b", "name": "b", "type": "string"},
                ],
            },
        ],
    }
    cat_doc_arr_req = extract_run.ExtractRequest.model_validate(
        {"schema": cat_doc_arr_tree, "options": {"strategy": "catalog", "reader": "vision-v1"}}
    )

    class _R10CatRuntime:
        historical = None

        def vision_fits_budget(self, *_args, **_kwargs) -> bool:
            return True

        def complete_vision(self, *_args, **_kwargs) -> dict:
            return {
                "rawText": '{"data":{"records":[],"document":{"d":[{"a":"A"}]}},"more":false}',
                "calls": [{"finish": "stop", "input_tokens": 20, "output_tokens": 10, "seconds": 0.1}],
                "httpStatus": 200,
            }

    class _R10CatRouter:
        runtime = _R10CatRuntime()

        def for_stage(self, _stage: str):
            return _MockChat()

    res_r10_cat = extract_run._dispatch_vision(tmp_path, ev, cat_doc_arr_req, _R10CatRouter())
    assert retained.document_complete(res_r10_cat) is False
    pub_r10_cat: list[dict] = []

    class _R10CatPubLease:
        attempt = "att-r10c"
        state = {
            "generation": 1,
            "selection": {"id": "sel-r10c", "schemaRevisionId": "rev-r10c", "schemaTree": cat_doc_arr_tree},
            "source": {"sourceRevisionId": "src-1", "generation": "g10"},
            "effective": {"options": {"strategy": "catalog"}},
            "recordScopes": {str(k): v for k, v in res_r10_cat["record_scopes"].items()},
        }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {"snapshot": None}
            if routine == "read_latest_snapshot":
                return None
            if routine == "publish_snapshot":
                pub_r10_cat.append({"values": args[2], "coverage": args[3]})
                return {"id": "snap-r10c"}
            return {}

    retained.publish_final(_R10CatPubLease(), res_r10_cat)
    d_id = retained.digest([doc_rid, "f_d"])
    assert pub_r10_cat[0]["coverage"].get("completedDocumentFields", {}).get(d_id) is not True

    art_doc_tree = {
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "f_sku", "name": "sku", "type": "string"},
            {"id": "f_name", "name": "name", "type": "string", "valueSource": "document"},
        ],
    }
    art_doc_req = extract_run.ExtractRequest.model_validate(
        {"schema": art_doc_tree, "options": {"strategy": "article", "reader": "vision-v1"}}
    )

    class _R10ArtRuntime:
        historical = None

        def vision_fits_budget(self, *_args, **_kwargs) -> bool:
            return True

        def complete_vision(self, *_args, **_kwargs) -> dict:
            return {
                "rawText": '{"data":{"sku":"S1"},"more":false}',
                "calls": [{"finish": "stop", "input_tokens": 20, "output_tokens": 10, "seconds": 0.1}],
                "httpStatus": 200,
            }

    class _R10ArtRouter:
        runtime = _R10ArtRuntime()

        def for_stage(self, _stage: str):
            return _MockChat()

    res_r10_art = extract_run._dispatch_vision(tmp_path, ev, art_doc_req, _R10ArtRouter())
    assert retained.document_complete(res_r10_art) is False
    pub_r10_art: list[dict] = []

    class _R10ArtPubLease:
        attempt = "att-r10a"
        state = {
            "generation": 1,
            "selection": {"id": "sel-r10a", "schemaRevisionId": "rev-r10a", "schemaTree": art_doc_tree},
            "source": {"sourceRevisionId": "src-1", "generation": "g10"},
            "effective": {"options": {"strategy": "article"}},
            "recordScopes": {str(k): v for k, v in res_r10_art["record_scopes"].items()},
        }

        def call(self, routine: str, *args):
            if routine == "historical_coverage":
                return {"snapshot": None}
            if routine == "read_latest_snapshot":
                return None
            if routine == "publish_snapshot":
                pub_r10_art.append({"values": args[2], "coverage": args[3]})
                return {"id": "snap-r10a"}
            return {}

    retained.publish_final(_R10ArtPubLease(), res_r10_art)
    name_id = retained.digest([doc_rid, "f_name"])
    assert pub_r10_art[0]["coverage"].get("completedDocumentFields", {}).get(name_id) is not True

    # 5. Round-11 durable checks: bare Catalog replies missing required 'data' envelope
    #    must fail validation and NEVER publish a complete attempt or completedDocumentFields.
    for bare_payload in (
        '{"records":[{"sku":"A1"}],"more":true,"cursor":"next"}',
        '{"records":[{"sku":"A1"}],"more":"false","refs":"bad","cursor":123}',
    ):
        class _R11Runtime:
            historical = None

            def vision_fits_budget(self, *_args, **_kwargs) -> bool:
                return True

            def complete_vision(self, *_args, **_kwargs) -> dict:
                return {
                    "rawText": bare_payload,
                    "calls": [{"finish": "stop", "input_tokens": 20, "output_tokens": 10, "seconds": 0.1}],
                    "httpStatus": 200,
                }

        class _R11Router:
            runtime = _R11Runtime()

            def for_stage(self, _stage: str):
                return _MockChat()

        res_r11 = extract_run._dispatch_vision(tmp_path, ev, cat_req, _R11Router())
        assert retained.document_complete(res_r11) is False, bare_payload
        pub_r11: list[dict] = []

        class _R11PubLease:
            attempt = "att-r11"
            state = {
                "generation": 1,
                "selection": {"id": "sel-r11", "schemaRevisionId": "rev-r11", "schemaTree": cat_ab_tree},
                "source": {"sourceRevisionId": "src-1", "generation": "g11"},
                "effective": {"options": {"strategy": "catalog"}},
                "recordScopes": {str(k): v for k, v in res_r11["record_scopes"].items()},
            }

            def call(self, routine: str, *args):
                if routine == "historical_coverage":
                    return {"snapshot": None}
                if routine == "read_latest_snapshot":
                    return None
                if routine == "publish_snapshot":
                    pub_r11.append({"values": args[2], "coverage": args[3]})
                    return {"id": "snap-r11"}
                return {}

        retained.publish_final(_R11PubLease(), res_r11)
        assert pub_r11[0]["coverage"].get("completedDocumentFields", {}).get(a_id) is not True, bare_payload
        assert pub_r11[0]["coverage"].get("completedDocumentFields", {}).get(b_id) is not True, bare_payload

    # 6. Round-12 durable checks: truncated nested "data" and invalid metadata before "data"
    #    must fail salvage and NEVER publish completedDocumentFields = true even after a clean follow-up.
    for first_raw in (
        '{"records":[{"data":{"records":[{"sku":"A1"}],"document":{"a":["A1"],"b":["B1"]}}}',
        '{"more":"false","refs":"bad","cursor":123,"data":{"records":[{"sku":"A1"}],"document":{"a":["A1"],"b":["B1"]}}',
    ):
        seq_r12 = iter([(first_raw, "length"), ('{"data":{"records":[]},"more":false}', "stop")])

        class _R12Runtime:
            historical = None

            def vision_fits_budget(self, *_args, **_kwargs) -> bool:
                return True

            def complete_vision(self, *_args, **_kwargs) -> dict:
                text, finish = next(seq_r12)
                return {
                    "rawText": text,
                    "calls": [{"finish": finish, "input_tokens": 20, "output_tokens": 10, "seconds": 0.1}],
                    "httpStatus": 200,
                }

        class _R12Router:
            runtime = _R12Runtime()

            def for_stage(self, _stage: str):
                return _MockChat()

        res_r12 = extract_run._dispatch_vision(tmp_path, ev, cat_req, _R12Router())
        assert retained.document_complete(res_r12) is False, first_raw
        pub_r12: list[dict] = []

        class _R12PubLease:
            attempt = "att-r12"
            state = {
                "generation": 1,
                "selection": {"id": "sel-r12", "schemaRevisionId": "rev-r12", "schemaTree": cat_ab_tree},
                "source": {"sourceRevisionId": "src-1", "generation": "g12"},
                "effective": {"options": {"strategy": "catalog"}},
                "recordScopes": {str(k): v for k, v in res_r12["record_scopes"].items()},
            }

            def call(self, routine: str, *args):
                if routine == "historical_coverage":
                    return {"snapshot": None}
                if routine == "read_latest_snapshot":
                    return None
                if routine == "publish_snapshot":
                    pub_r12.append({"values": args[2], "coverage": args[3]})
                    return {"id": "snap-r12"}
                return {}

        retained.publish_final(_R12PubLease(), res_r12)
        assert pub_r12[0]["coverage"].get("completedDocumentFields", {}).get(a_id) is not True, first_raw
        assert pub_r12[0]["coverage"].get("completedDocumentFields", {}).get(b_id) is not True, first_raw

    # 7. Round-13 durable checks: EOF invalid metadata without delimiter, duplicate data, and trailing junk
    #    must fail salvage and NEVER publish completedDocumentFields = true even after a clean follow-up.
    for first_raw in (
        '{"data":{"records":[{"sku":"A1"}],"document":{"a":["A1"],"b":["B1"]}},"more":"false"',
        '{"data":{"records":[{"sku":"A1"}],"document":{"a":["A1"],"b":["B1"]}},"cursor":123',
        '{"data":{"records":[{"sku":"A1"}],"document":{"a":["A1"],"b":["B1"]}},"refs":"bad"',
        '{"data":{"records":[{"sku":"A1"}],"document":{"a":["A1"],"b":["B1"]}}} junk',
    ):
        seq_r13 = iter([(first_raw, "length"), ('{"data":{"records":[]},"more":false}', "stop")])

        class _R13Runtime:
            historical = None

            def vision_fits_budget(self, *_args, **_kwargs) -> bool:
                return True

            def complete_vision(self, *_args, **_kwargs) -> dict:
                text, finish = next(seq_r13)
                return {
                    "rawText": text,
                    "calls": [{"finish": finish, "input_tokens": 20, "output_tokens": 10, "seconds": 0.1}],
                    "httpStatus": 200,
                }

        class _R13Router:
            runtime = _R13Runtime()

            def for_stage(self, _stage: str):
                return _MockChat()

        res_r13 = extract_run._dispatch_vision(tmp_path, ev, cat_req, _R13Router())
        assert retained.document_complete(res_r13) is False, first_raw
        pub_r13: list[dict] = []

        class _R13PubLease:
            attempt = "att-r13"
            state = {
                "generation": 1,
                "selection": {"id": "sel-r13", "schemaRevisionId": "rev-r13", "schemaTree": cat_ab_tree},
                "source": {"sourceRevisionId": "src-1", "generation": "g13"},
                "effective": {"options": {"strategy": "catalog"}},
                "recordScopes": {str(k): v for k, v in res_r13["record_scopes"].items()},
            }

            def call(self, routine: str, *args):
                if routine == "historical_coverage":
                    return {"snapshot": None}
                if routine == "read_latest_snapshot":
                    return None
                if routine == "publish_snapshot":
                    pub_r13.append({"values": args[2], "coverage": args[3]})
                    return {"id": "snap-r13"}
                return {}

        retained.publish_final(_R13PubLease(), res_r13)
        assert pub_r13[0]["coverage"].get("completedDocumentFields", {}).get(a_id) is not True, first_raw
        assert pub_r13[0]["coverage"].get("completedDocumentFields", {}).get(b_id) is not True, first_raw


def test_round14_refused_retry_history_durable_and_direct_429(tmp_path: Path) -> None:
    from kei_exp.kie.vision.protocol import ImageRef

    pdf_bytes = _make_simple_pdf()
    (tmp_path / "input.pdf").write_bytes(pdf_bytes)
    ev = Evidence(run_id="r14", generation="g14", digest="d" * 64, source_name="v.pdf", page_count=1, passages=())
    art_tree = {
        "recordDescription": "V",
        "recordScope": "document",
        "schemaNodes": [{"id": "f_vendor", "name": "vendor", "type": "string"}],
    }
    req = run.ExtractRequest.model_validate(
        {"schema": art_tree, "options": {"strategy": "article", "reader": "vision-v1"}}
    )

    # 1. Durable formatRefused parent + successful fallback replay keeps BOTH calls in result["calls"].
    class _ReplayLease:
        def __init__(self) -> None:
            self.captures: dict[str, dict] = {}
            self.state = {
                "selection": {"id": "sel-r14", "schemaTree": art_tree},
                "source": {"generation": "g14"},
                "effective": {
                    "options": {"strategy": "article", "reader": "vision-v1"},
                    "models": {"fields": {"adapter": "instruct", "model": "m", "url": "http://127.0.0.1:1"}},
                },
            }

        def call(self, routine: str, *args):
            if routine == "publish_plan":
                return {"digest": "pd-" + args[1]}
            if routine == "capture_unit":
                _, key, desc = args
                if key not in self.captures:
                    cid = f"cap-{len(self.captures) + 1}"
                    if len(self.captures) == 0:
                        ckpt = {
                            "outputDigest": "od-parent",
                            "output": {
                                "formatRefused": True,
                                "parsed": None,
                                "calls": [
                                    {
                                        "stage": "extract",
                                        "record": None,
                                        "input_tokens": None,
                                        "output_tokens": None,
                                        "seconds": 0.0,
                                        "finish": None,
                                        "ok": False,
                                        "error": "structured output format refused",
                                        "recovered": True,
                                    }
                                ],
                            },
                        }
                    else:
                        ckpt = {
                            "outputDigest": "od-fb",
                            "output": {
                                "rawText": '{"data":{"vendor":"Acme"},"refs":[["vendor",1,1,1]],"more":false}',
                                "parsed": None,
                                "httpStatus": 200,
                                "calls": [
                                    {
                                        "stage": "extract",
                                        "record": None,
                                        "input_tokens": 20,
                                        "output_tokens": 10,
                                        "seconds": 0.1,
                                        "finish": "stop",
                                        "ok": True,
                                        "error": None,
                                    }
                                ],
                            },
                        }
                    self.captures[key] = {"id": cid, "descriptor": desc, "input": {"request": {}}, "checkpoint": ckpt}
                return self.captures[key]
            return {}

    counter = type(
        "C",
        (),
        {
            "context_tokens": 32768,
            "request_tokens": lambda *_: 100,
            "identity": lambda *_: {"source": "s", "model": "m", "input_counting": "exact"},
        },
    )()

    class _DummyChat:
        model = "m"

        def request_body(self, **kw):
            return {"model": "m", "max_tokens": kw["max_tokens"], "messages": []}

        def complete(self, *, system=None, user=None, schema=None, max_tokens=None, images=None):
            raise AssertionError("durable replay must not call direct complete()")

    planner = CapturePlanner(_ReplayLease(), counters={"fields": counter})
    iref = ImageRef(page=1, dpi=72, format="jpeg", crop_norm=None, width_px=200, height_px=200, sha256="a" * 64)
    merged = planner.complete_vision(
        _DummyChat(),
        stage="extract",
        window_id="w1",
        pages=(1,),
        image_refs=(iref,),
        system="s",
        user="u",
        schema={"type": "object"},
        max_tokens=256,
    )
    assert len(merged["calls"]) == 2
    assert "refused" in merged["calls"][0]["error"]
    assert merged["calls"][1]["ok"] is True

    planner_dur = CapturePlanner(_ReplayLease(), counters={"fields": counter})

    class _DurableRouter:
        runtime = planner_dur

        def for_stage(self, _stage: str):
            return _DummyChat()

    res_dur = run._dispatch_vision(tmp_path, ev, req, _DurableRouter())
    assert len(res_dur["calls"]) == 2
    assert res_dur["calls"][0]["ok"] is False and "refused" in res_dur["calls"][0]["error"]
    assert res_dur["calls"][1]["ok"] is True

    # 2. Direct OpenAIChat HTTP 400 refusal followed by HTTP 429 records BOTH calls and marks incomplete.
    class _FakeResp:
        def __init__(self, status_code: int, text: str = "") -> None:
            self.status_code = status_code
            self.text = text

        def raise_for_status(self) -> None:
            raise AssertionError("raise_for_status should not be reached on 429")

    responses = iter(
        [
            _FakeResp(400, "response_format is not supported by this model"),
            _FakeResp(429, "rate limited"),
        ]
    )
    chat_429 = llm.OpenAIChat(url="http://127.0.0.1:9/v1/chat/completions", model="fake-vision")
    with patch.object(llm.requests, "post", side_effect=lambda *_a, **_kw: next(responses)):
        res_429 = run._dispatch_vision(tmp_path, ev, req, Router(chat_429, chat_429), counter=counter)
    assert len(res_429["calls"]) == 2
    assert res_429["calls"][0]["ok"] is False and "not supported" in res_429["calls"][0]["error"]
    assert res_429["calls"][1]["ok"] is False and "429" in res_429["calls"][1]["error"]
    assert res_429["completeness"]["processing"] is False


def _counter(context=32768):
    from types import SimpleNamespace
    return SimpleNamespace(context_tokens=context, request_tokens=lambda *_: 100)


def test_round15_direct_400_then_malformed_200_preserves_attempts(tmp_path: Path) -> None:
    pdf_bytes = _make_simple_pdf()
    (tmp_path / "input.pdf").write_bytes(pdf_bytes)
    ev = Evidence(run_id="r15", generation="g15", digest="d" * 64, source_name="v.pdf", page_count=1, passages=())
    art_tree = {
        "recordDescription": "V",
        "recordScope": "document",
        "schemaNodes": [{"id": "f_vendor", "name": "vendor", "type": "string"}],
    }
    req = run.ExtractRequest.model_validate(
        {"schema": art_tree, "options": {"strategy": "article", "reader": "vision-v1"}}
    )

    class _Resp:
        def __init__(self, status_code: int, text: str = "", json_body: object | None = None, json_err: Exception | None = None) -> None:
            self.status_code = status_code
            self.text = text
            self._json_body = json_body
            self._json_err = json_err

        def raise_for_status(self) -> None:
            return None

        def json(self):
            if self._json_err is not None:
                raise self._json_err
            return self._json_body

    for bad_200 in (
        _Resp(200, text="not JSON", json_err=ValueError("Expecting value")),
        _Resp(200, text='{"choices":[]}', json_body={"choices": []}),
    ):
        seq = iter([_Resp(400, "response_format unsupported"), bad_200])
        chat = llm.OpenAIChat(url="http://127.0.0.1:9/v1/chat/completions", model="fake-vision")
        with patch.object(llm.requests, "post", side_effect=lambda *_a, **_kw: next(seq)):
            res = run._dispatch_vision(tmp_path, ev, req, Router(chat, chat), counter=_counter())
        assert len(res["calls"]) == 2
        assert res["calls"][0]["ok"] is False and "unsupported" in res["calls"][0]["error"]
        assert res["calls"][1]["ok"] is False
        assert res["completeness"]["processing"] is False


def test_round16_direct_400_then_list_content_200_preserves_attempts(tmp_path: Path) -> None:
    pdf_bytes = _make_simple_pdf()
    (tmp_path / "input.pdf").write_bytes(pdf_bytes)
    ev = Evidence(run_id="r16", generation="g16", digest="d" * 64, source_name="v.pdf", page_count=1, passages=())
    art_tree = {
        "recordDescription": "V",
        "recordScope": "document",
        "schemaNodes": [{"id": "f_vendor", "name": "vendor", "type": "string"}],
    }
    req = run.ExtractRequest.model_validate(
        {"schema": art_tree, "options": {"strategy": "article", "reader": "vision-v1"}}
    )

    class _Resp:
        def __init__(self, status_code: int, text: str = "", json_body: object | None = None) -> None:
            self.status_code = status_code
            self.text = text
            self._json_body = json_body

        def raise_for_status(self) -> None:
            return None

        def json(self):
            return self._json_body

    seq = iter(
        [
            _Resp(400, "response_format unsupported"),
            _Resp(200, json_body={"choices": [{"message": {"content": [{"type": "text", "text": "x"}]}}]}),
        ]
    )
    chat = llm.OpenAIChat(url="http://127.0.0.1:9/v1/chat/completions", model="fake-vision")
    with patch.object(llm.requests, "post", side_effect=lambda *_a, **_kw: next(seq)):
        res = run._dispatch_vision(tmp_path, ev, req, Router(chat, chat), counter=_counter())
    assert len(res["calls"]) == 2
    assert res["calls"][0]["ok"] is False and "unsupported" in res["calls"][0]["error"]
    assert res["calls"][1]["ok"] is False
    assert res["completeness"]["processing"] is False


@pytest.mark.parametrize("stage,room,reason", [
    ("extract", 5000, None), ("continue", 1800, "budget"), ("verification", 5000, "stage"),
])
def test_corrections_are_pinned_after_reserving_images_and_never_taught_to_the_verifier(stage, room, reason):
    from kei_exp.kie.extract.durable import field_meaning
    from kei_exp.kie.vision import ImageRef
    from tests.test_durable_extraction import MemoryLease

    node = {"id": "field", "name": "title", "type": "string"}
    lease = MemoryLease({"recordDescription": "Book", "recordScope": "document", "schemaNodes": [node]})
    candidate = {"fieldId": "field", "node": node, "meaning": field_meaning(node), "value": "Synthetic correction"}
    lease.candidates = [{"id": "revision", "candidate": candidate}]
    counter = SimpleNamespace(context_tokens=room, identity=lambda: {"source": "fixture"},
                              request_tokens=lambda system, *_: 250 if "Synthetic correction" in system else 32)
    chat = llm.OpenAIChat(url="http://127.0.0.1:1/v1/chat/completions", model="fake/extractor")
    ref = ImageRef(page=1, dpi=72, format="jpeg", crop_norm=None, width_px=100, height_px=100, sha256="d" * 64)

    def plan():
        planner = CapturePlanner(lease, counters={"fields": counter, "reasoning": counter})
        return planner.complete_vision(chat, stage=stage, window_id="w", pages=(1,), image_refs=(ref,),
                                       system="Check", user="Page", schema=None, max_tokens=256)

    with pytest.raises(NeedsCall):
        plan()
    unit, = lease.units.values()
    request = unit["input"]["request"]
    assert request["examples"] == ([candidate] if reason is None else [])
    assert request["omissions"] == ([{"id": "revision", "reason": reason}] if reason else [])
    assert ("Synthetic correction" in request["body"]["system"]) == (reason is None)
    assert request["budget"]["counted"] == 1500 + (32 if reason else 250)
    lease.candidates.clear()
    unit["checkpoint"] = {"output": {"rawText": "{}"}}
    assert plan() == unit["checkpoint"]["output"]
    assert len(lease.units) == 1


def test_out_of_order_planning_does_not_change_records_or_recapture_a_finished_peer():
    from kei_exp.kie.vision import ModelReply, VisionOptions, run_vision
    from tests.test_vision_engine import _make_multipage_pdf

    doc = index_pdf(_make_multipage_pdf([["One"], ["Two"], ["Three"]]), ocr_words=False)
    tree = Schema(recordDescription="Names", recordScope="records", schemaNodes=[
        {"id": "name", "name": "name", "type": "string"},
    ])
    sent, saved = [], {}

    def send(spec):
        key = (spec.window_id, spec.stage, spec.user)
        if key in saved:
            return saved[key]
        sent.append((key, spec.pages))
        raise NeedsCall()

    def plan(start=3):
        return run_vision(doc, tree, send, VisionOptions(max_pages_per_window=1), chunks=2, start_page=start)

    def commit(position, name, more=False):
        key, pages = sent[position]
        saved[key] = ModelReply(json.dumps({
            "data": {"records": [{"name": name}]}, "refs": [["records[0]", pages[0], 1, 1]],
            "cursor": "next" if more else None, "more": more,
        }), finish="stop")

    with pytest.raises(NeedsCall):
        plan()
    assert [pages for _, pages in sent] == [(3,), (2,)]
    commit(0, "Three")
    commit(1, "Two", more=True)
    with pytest.raises(NeedsCall):
        plan()
    assert [pages for _, pages in sent[2:]] == [(2,), (1,)]
    commit(2, "Additional")
    commit(3, "One")
    forward, reverse = plan(1), plan(3)
    assert len(sent) == 4  # all four calls use their existing checkpoints
    assert forward.records == reverse.records == [{"name": x} for x in ("One", "Two", "Additional", "Three")]
    assert forward.record_scopes == reverse.record_scopes
    assert forward.links == reverse.links
    assert forward.completeness == reverse.completeness


@pytest.mark.parametrize("adapter", [llm.OpenAIChat, llm.CompatibleChat])
def test_direct_pdf_requests_reserve_and_enforce_text_image_and_reply_budgets(tmp_path, adapter):
    from kei_exp.kie.extract import durable
    import base64

    pdf = tmp_path / "source.pdf"
    pdf.write_bytes(_make_simple_pdf())
    request = run.ExtractRequest.model_validate({
        "schema": {"recordDescription": "Book", "recordScope": "document",
                   "schemaNodes": [{"id": "name", "name": "name", "type": "string"}]},
        "options": {"strategy": "article"},
    })
    client = adapter(model="test", **({"context_tokens": 32768} if adapter is llm.CompatibleChat else {}))
    text = '{"data":{"name":"Book"}}'
    with patch.object(client, "complete", side_effect=AssertionError("request must not be sent")) as send:
        result = run.extract(pdf, request, client, counter=_counter(4200))
        assert not send.called and result["incomplete_pages"] == [1]

    def echoed(**kwargs):
        data = base64.b64encode(kwargs["images"][0][1]).decode("ascii")[:64]
        return llm.Reply(text.replace("Book", data), input_tokens=100, output_tokens=20, finish="stop", seconds=0.1)

    with patch.object(durable, "counter_for", return_value=_counter()) as count:
        for bad in (llm.Reply(text, input_tokens=999999, output_tokens=20, finish="stop", seconds=0.1),
                    llm.Reply(text, input_tokens=100, output_tokens=999999, finish="stop", seconds=0.1)):
            with patch.object(client, "complete", return_value=bad):
                result = run.extract(pdf, request, client)
                assert result["incomplete_pages"] == [1] and "usage" in result["calls"][0]["error"]
        with patch.object(client, "complete", side_effect=echoed):
            result = run.extract(pdf, request, client)
            assert result["records"] == [{"name": None}] and result["incomplete_pages"] == [1]
            assert result["calls"][0]["error"] == "invalid vision reply"
        assert count.call_count == 3


def test_checkpoint_validation_matches_window_and_continuation_scope():
    from kei_exp.kie.vision.prompt import envelope_response_schema
    from kei_exp.kie.vision.reply import checkpoint_text, echoes_image
    from tests.test_vision_adoption import CATALOG

    schema = envelope_response_schema(Schema.model_validate(CATALOG))
    ok = '{"data":{"records":[{"code":"ABC","label":null}]}}'
    incomplete = '{"data":{"records":[{"code":"ABC"}]}}'
    for bad in (incomplete, ok.replace('"ABC"', "null"), ok.replace('"ABC"', '"  "')):
        assert checkpoint_text(bad, "stop", "extract", schema, 1) is None
    assert checkpoint_text(ok, "stop", "extract", schema, 1) == ok
    progress = ok[:-1] + ',"more":true}'
    assert checkpoint_text(progress, "stop", "continue", schema, 1, {"prior": []}) == progress
    assert checkpoint_text(ok, "length", "verification", schema, 2) is None
    assert checkpoint_text(ok, "length", "extract", schema, 2, {"synthesis": True}) is None
    assert checkpoint_text("partial", "length", "extract", schema, 2) == ""
    assert checkpoint_text("partial", "length", "extract", schema, 1) is None
    assert echoes_image(r'{"data":{"name":"data:image\/jpeg;base64,abc')
    for separator in ("", " ", "\r\n", r"\r\n", r"\u000a"):
        wrapped = separator.join(["QUFB" * 8] * 2)
        assert echoes_image(wrapped, [("image/png", b"A" * 99)])
        assert echoes_image(wrapped, parts=[{"type": "image_url", "image_url": {"url": "data:image/png;base64," + "QUFB" * 20}}])
    assert not echoes_image("normal reading", [("image/png", b"A" * 99)])
    article = Schema.model_validate({"recordDescription": "Book", "recordScope": "document",
                                     "schemaNodes": CATALOG["schemaNodes"][1:]})
    schema = envelope_response_schema(article)
    empty = '{"data":{}}'
    assert checkpoint_text(empty, "stop", "continue", schema, 1, {"missing": []}) == empty
    assert checkpoint_text(empty, "stop", "continue", schema, 1, {"missing": [["label"]]}) is None
    assert checkpoint_text('{"data":{"label":123}}', "stop", "extract", schema, 1) is None


def test_final_paid_catalog_continuation_keeps_complete_rows_without_claiming_completion():
    from kei_exp.kie.vision import ModelReply, VisionOptions, index_pdf, run_vision
    from kei_exp.kie.vision.reply import checkpoint_text
    from tests.test_vision_adoption import CATALOG

    doc = index_pdf(_make_simple_pdf(), ocr_words=False)
    options = VisionOptions(max_continuations=3)
    calls = []

    def send(spec):
        payload = {"data": {"records": [{"code": f"A{len(calls)}", "label": None}]}, "more": True}
        text = json.dumps(payload)
        checked = checkpoint_text(text, "stop", spec.stage, spec.response_schema, 1, spec.reply_policy)
        assert checked == text
        if calls:
            unbounded = {k: v for k, v in spec.reply_policy.items() if k != "lineLimits"}
            assert checkpoint_text(text, "stop", spec.stage, spec.response_schema, 1, unbounded) is None
            assert checkpoint_text(calls[0], "stop", spec.stage, spec.response_schema, 1, spec.reply_policy) is None
        calls.append(text)
        return ModelReply(checked, finish="stop")

    result = run_vision(doc, Schema.model_validate(CATALOG), send, options, on_prefix=lambda _: None)
    assert len(calls) == 4 and [row["code"] for row in result.records] == ["A0", "A1", "A2", "A3"]
    assert result.incomplete_pages == [1] and not result.completeness["processing"]
    assert {"code": "continuation_limit", "pages": [1]} in result.issues


def test_article_empty_cursor_hop_is_rejected_before_it_can_pin_a_retry():
    from kei_exp.kie.vision import ModelReply, index_pdf, run_vision
    from kei_exp.kie.vision.reply import checkpoint_text

    doc = index_pdf(_make_simple_pdf(), ocr_words=False)
    tree = Schema(recordScope="document", recordDescription="Pair", schemaNodes=[
        {"id": name, "name": name, "type": "string"} for name in ("x", "y")
    ])
    first = '{"data":{"x":null},"more":true,"cursor":"p1"}'
    stuck = first.replace("p1", "p2")
    recovered = '{"data":{"y":"visible"}}'
    attempts = iter([first, stuck, recovered])
    answers = {}

    def send(spec):
        if spec.window_id not in answers:
            text = next(attempts)
            saved = checkpoint_text(text, "stop", spec.stage, spec.response_schema, 1, spec.reply_policy)
            if saved is None:
                return ModelReply("", error="bad continuation")
            answers[spec.window_id] = saved
        return ModelReply(answers[spec.window_id], finish="stop")

    assert not run_vision(doc, tree, send).completeness["processing"]
    assert list(answers.values()) == [first]
    retried = run_vision(doc, tree, send)
    assert retried.completeness["processing"] and retried.records == [{"x": None, "y": "visible"}]
    assert list(answers.values()) == [first, recovered]
    # Explicit null settles a requested field, even when other fields are still outstanding.
    from kei_exp.kie.vision.prompt import envelope_response_schema
    schema = envelope_response_schema(tree)
    assert checkpoint_text(stuck, "stop", "continue", schema, 1, {"missing": [["x"]]}) == stuck
    assert checkpoint_text(stuck, "stop", "continue", schema, 1, {"missing": [["y"]]}) is None


def test_continuations_must_read_a_field_or_return_a_list_occurrence():
    from kei_exp.kie.vision.prompt import envelope_response_schema
    from kei_exp.kie.vision.reply import checkpoint_text
    from tests.test_vision_adoption import CATALOG

    schema = envelope_response_schema(Schema(recordDescription="Series", recordScope="document", schemaNodes=[
        {"id": "p", "name": "pair", "type": "object", "children": [
            {"id": "x", "name": "x", "type": "string"}, {"id": "y", "name": "y", "type": "string"},
        ]},
        {"id": "t", "name": "tags", "type": "array", "itemType": "string"},
        {"id": "d", "name": "trend", "type": "string", "evidencePolicy": "derived"},
    ]))
    empty = '{"data":{"pair":{}},"more":true}'
    assert checkpoint_text(empty, "stop", "extract", schema, 1) is None
    unread = {"missing": [["pair", "y"]]}
    for data, accepted in (
        ({"pair": {"x": "old"}}, False),
        ({"pair": {"y": None}}, True),
        ({"pair": None}, True),
        ({"tags": ["first"]}, True),
        ({"tags": []}, False),
        ({"trend": {"value": "same", "sources": [1]}}, False),
    ):
        text = json.dumps({"data": data, "more": True, "cursor": "next"})
        assert checkpoint_text(text, "stop", "continue", schema, 1, unread) == (text if accepted else None)

    metadata = {"id": "f", "name": "edition", "type": "string", "valueSource": "document"}
    catalog = Schema.model_validate({**CATALOG, "schemaNodes": [*CATALOG["schemaNodes"], metadata]})
    schema = envelope_response_schema(catalog)
    stuck = '{"data":{"records":[],"document":{"edition":"one"}},"more":true,"cursor":"changed"}'
    assert checkpoint_text(stuck, "stop", "continue", schema, 1, {"missing": []}) is None
    unread = {"missing": [["document", "edition"]]}
    assert checkpoint_text(stuck, "stop", "continue", schema, 1, unread) == stuck
