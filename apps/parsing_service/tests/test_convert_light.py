"""Ordinary Studio PDFs, generated locally. No layout weights, provider, or DBOS database."""
import hashlib
import json
from dataclasses import replace
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, StreamObject

from kei_exp import pagefile, result, runs, runtime
from kei_exp.failures import KeiFailure
from kei_exp.kie.vision import WordSpan, page_index, projection
from kei_exp.workflows import cancel, convert
from kei_exp.workflows.contracts import ConvertInput, ConvertOk
from tests.helpers.pdfs import binary_pdf, text_pdf


@pytest.fixture
def inbox(tmp_path, monkeypatch):
    monkeypatch.setattr(runs, "RUNS", tmp_path / "runs")
    monkeypatch.setattr(runs, "INBOX", tmp_path / "inbox")
    runs.INBOX.mkdir()
    monkeypatch.setattr(convert, "DBOS", SimpleNamespace(patch=lambda name: name == "pdf-page-index-v1"))
    monkeypatch.setattr(runtime, "loaded_model", lambda *args: pytest.fail("unexpected server probe"))
    monkeypatch.setattr(runs, "execution_for", lambda *args: pytest.fail("unexpected layout or model resolution"))
    return runs.INBOX / "source.pdf"


def _prepare(path, wid="kei-convert:first"):
    request = ConvertInput(source=path.name, source_name=path.name,
                           source_sha256=hashlib.sha256(path.read_bytes()).hexdigest())
    return convert.prepare_run(wid, request.model_dump(), convert._conversion_models(request))


def _convert(params):
    output = ConvertOk.model_validate(convert.convert_run(params["workflow_id"], params))
    assert output.source_sha256 == params["source_sha256"]
    directory = runs.RUNS / output.run_id
    assert json.loads((directory / "params.json").read_text(encoding="utf-8")) == params
    loaded = pagefile.load_result(directory / "result", source_sha256=output.source_sha256,
                                  transcriber="page_index", page_source="pdf", require_complete=True,
                                  pages=range(1, output.page_count + 1))
    assert loaded.manifest.generation == output.generation
    assert loaded.manifest.fingerprint == result.fingerprint(loaded.manifest.recipe)
    return loaded


def _columns(path):
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=300)
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
                             NameObject("/BaseFont"): NameObject("/Helvetica")})
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})})
    stream = StreamObject()
    stream.set_data(b"BT /F1 12 Tf 25 245 Td (Left title) Tj 200 0 Td (Right title) Tj ET\n"
                    b"BT /F1 12 Tf 25 225 Td (Silver coin) Tj 200 0 Td (Bronze cup) Tj ET\n"
                    b"BT /F1 12 Tf 3 Tr 25 205 Td (Hidden note) Tj ET")
    page[NameObject("/Contents")] = writer._add_object(stream)
    writer.write(path)


def test_native_columns_keep_separate_boxes_and_never_ingest_rejected_words(inbox, monkeypatch):
    _columns(inbox)
    monkeypatch.setattr(page_index, "read_page_words", lambda *a, **k: pytest.fail("unexpected OCR"))
    params = _prepare(inbox)
    assert params["transcriber"] == "page_index" and params["model"] is params["layout_model"] is None
    assert "Hidden note" not in page_index.index_pdf(inbox).pages[0].reading_order_text
    first = _convert(params)
    assert first.manifest.effective["word_sources"] == ["pdf"]
    page = first.pages[1]
    assert page.size_pt == (400, 300) and not page.warnings
    assert [s.text for s in page.segments] == ["Left title", "Right title", "Silver coin", "Bronze cup"]
    assert page.markdown == "Left title\n\nRight title\n\nSilver coin\n\nBronze cup"
    assert page.segments[0].bbox_pt[2] < 200 < page.segments[1].bbox_pt[0]
    assert all(s.extent == "block" and s.unit == 0 and s.crop is None for s in page.segments)
    again = _convert(params)
    assert again.manifest.generation != first.manifest.generation
    assert again.pages[1].segments == page.segments
    assert first.manifest.fingerprint == again.manifest.fingerprint


def test_verified_native_reuse_changes_generation_and_obeys_recipe_and_source(inbox, monkeypatch):
    text_pdf(inbox, [["Synthetic catalogue"], ["Second printed page"]])
    first = _convert(_prepare(inbox))
    with monkeypatch.context() as context:
        context.setattr(page_index, "index_pdf", lambda *a, **k: pytest.fail("unexpected reindex"))
        second = _convert(_prepare(inbox, "kei-convert:second"))
    assert second.manifest.reused_from["generation"] == first.manifest.generation
    assert second.manifest.generation != first.manifest.generation
    assert second.pages[2].segments == first.pages[2].segments
    assert second.manifest.digest != first.manifest.digest
    monkeypatch.setattr(projection, "PAGE_INDEX_RULES", projection.PAGE_INDEX_RULES + 1)
    third = _convert(_prepare(inbox, "kei-convert:third"))
    assert third.manifest.reused_from is None and third.manifest.fingerprint != first.manifest.fingerprint
    params = _prepare(inbox, "kei-convert:fourth")
    (runs.RUNS / params["id"] / "input.pdf").write_bytes(b"changed")
    with pytest.raises(KeiFailure, match="source_mismatch"):
        _convert(params)


def test_scan_without_words_is_visible_and_a_later_import_retries_local_ocr(inbox, monkeypatch):
    ink = np.zeros((300, 400), dtype=bool)
    ink[60:90, 40:120] = ink[60:90, 240:320] = True
    binary_pdf(inbox, ink, dpi=72)
    monkeypatch.setattr(page_index, "read_page_words", lambda *a, **k: ())
    first = _convert(_prepare(inbox))
    assert first.pages[1].warnings and not first.pages[1].segments and not first.pages[1].markdown
    assert first.manifest.effective["word_sources"] == ["none"]

    monkeypatch.setattr(page_index, "read_page_words", lambda *a, **k: None)
    failed = _convert(_prepare(inbox, "kei-convert:timeout"))
    assert failed.manifest.reused_from is None and not failed.pages[1].segments
    assert "OCR failed" in failed.pages[1].warnings[0] and "import" in failed.pages[1].warnings[0]
    assert failed.pages[1].warnings != first.pages[1].warnings

    def recognize(gray):
        assert gray.ndim == 2 and max(gray.shape) == 2550
        left, right = (0.1, 0.2, 0.2, 0.1), (0.6, 0.2, 0.2, 0.1)
        return (WordSpan(1, "Silver", left, left, True, "ocr"), WordSpan(2, "Bronze", right, right, True, "ocr"))

    monkeypatch.setattr(page_index, "read_page_words", recognize)
    second = _convert(_prepare(inbox, "kei-convert:retry"))
    assert second.manifest.reused_from is None and second.manifest.effective["word_sources"] == ["ocr"]
    page = second.pages[1]
    assert [s.text for s in page.segments] == ["Silver", "Bronze"]
    assert [s.bbox_pt for s in page.segments] == [(40, 60, 120, 90), (240, 60, 320, 90)]


@pytest.mark.slow
def test_local_rapidocr_two_column_scan(inbox, monkeypatch):
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    image = Image.new("L", (1700, 2200), 255)
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=52)
    expected = []
    for row in range(10):
        for x, title in ((110, "Silver coin"), (960, "Bronze cup")):
            text = f"{title} {1300 + row}"
            draw.text((x, 135 + 150 * row), text, font=font, fill=0)
            expected.append(text)
    binary_pdf(inbox, np.asarray(image) < 140, dpi=200)
    loaded = _convert(_prepare(inbox))
    assert loaded.manifest.effective["word_sources"] == ["ocr"]
    page = loaded.pages[1]
    assert all(not (s.bbox_pt[0] < page.size_pt[0] / 2 < s.bbox_pt[2]) for s in page.segments)
    # Allow recognition differences between CPU builds, but require text in both columns.
    assert sum(text in page.markdown for text in expected) >= 18


def test_unreadable_page_is_not_published_as_a_blank(inbox, monkeypatch):
    text_pdf(inbox, [["First page"], ["Second page"]])
    index = page_index.index_pdf(inbox)
    index.pages[1] = replace(index.pages[1], load_error="page load failed")
    monkeypatch.setattr(page_index, "index_pdf", lambda *a, **k: index)
    params = _prepare(inbox)
    with pytest.raises(KeiFailure, match="source_unreadable"):
        _convert(params)
    assert not (runs.RUNS / params["id"] / "result").exists()


def test_cancel_after_first_scan_stops_before_reading_the_second(inbox, monkeypatch):
    ink = np.zeros((100, 100), dtype=bool)
    binary_pdf(inbox, ink, ink, dpi=72)
    params = _prepare(inbox)
    calls = []
    monkeypatch.setattr(page_index, "read_page_words", lambda *a, **k: calls.append(1) or ())
    monkeypatch.setattr(cancel, "MIN_INTERVAL", 0)
    monkeypatch.setattr(cancel, "DBOS", SimpleNamespace(
        workflow_id=params["workflow_id"],
        get_workflow_status=lambda wid: SimpleNamespace(status="CANCELLED" if calls else "PENDING")))
    with pytest.raises(KeiFailure, match="cancelled"):
        _convert(params)
    assert calls == [1] and not (runs.RUNS / params["id"] / "result").exists()


@pytest.mark.parametrize("advanced", [
    {"model": "surya"}, {"layout_model": "layout_heron_101"}, {"cut": "none"}, {"debug": True},
    {"page_source": "ingest"}, {"ingest": {"split": "single"}},
])
def test_advanced_settings_keep_model_resolution_even_for_explicit_defaults(inbox, monkeypatch, advanced):
    request = ConvertInput(source=inbox.name, source_name=inbox.name, source_sha256="a" * 64, **advanced)
    monkeypatch.setattr(convert, "DBOS", SimpleNamespace(patch=lambda name: pytest.fail("unexpected patch")))
    assert convert._conversion_models(request) == convert.resolve_models(request.model, request.layout_model)


def test_pre_patch_resolution_keeps_original_settings_on_recovery(inbox, monkeypatch):
    text_pdf(inbox, [["Synthetic text layer"]])
    monkeypatch.setattr(convert, "DBOS", SimpleNamespace(patch=lambda name: False))
    params = _prepare(inbox)
    assert params["model"] and params["layout_model"] and params["transcriber"] != "page_index"

    def advanced(directory, settings, check):
        assert settings == params
        raise KeiFailure("cancelled", "recovered advanced conversion")

    monkeypatch.setattr(convert, "_convert_advanced", advanced)
    with pytest.raises(KeiFailure, match="recovered advanced conversion"):
        convert.convert_run(params["workflow_id"], params)
