"""Only locate text already captured by Desktop OCR, never reinterpret a reading."""
from collections import OrderedDict
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from PIL import Image, ImageDraw, ImageFont

from kei_exp.kie import local_ocr
from kei_exp.kie.extract import scan_mark
from kei_exp.kie.extract.value_mark import SCALE
from test_reader import _load_reader, _make_fixture, _reply_ok


def scanned_page(tmp_path):
    """Image-only PDF at the original page size and RapidOCR words in padded crop pixels."""
    text = "Title Atlante printed in Rome"
    image = Image.new("L", (595 * SCALE, 842 * SCALE), 255)
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=24)
    x, y = 80 * SCALE, 66 * SCALE
    offset = scan_mark.MARGIN_PX + scan_mark.PAD_PX
    words = []
    for word in text.split():
        draw.text((x, y), word, fill=0, font=font)
        left, top, right, bottom = draw.textbbox((x, y), word, font=font)
        box = (left - 72 * SCALE + offset, top - 64 * SCALE + offset,
               right - 72 * SCALE + offset, bottom - 64 * SCALE + offset)
        words.append(local_ocr.Word(word, box, (0,)))
        x = right + 12
    pdf = tmp_path / "source.pdf"
    image.save(pdf, "PDF", resolution=72.0 * SCALE)
    inputs = _make_fixture(tmp_path, [text], pdf_bytes=pdf.read_bytes())
    return pdf, inputs, words


def read_scan(reader, inputs, tmp_path, pdf):
    answers, cache = {}, {}
    for _ in range(5):
        state = reader.step(inputs, tmp_path, answers, pdf, place_cache=cache)
        if state["done"]:
            break
        for request in state["pending"]:
            answers[request["key"]] = _reply_ok(request)
    assert state["done"] and state["snapshot"]["coverage"]["processingComplete"]
    return state, answers, cache


def test_desktop_places_an_ocr_reading_on_a_scan_without_changing_evidence_or_replay(tmp_path, monkeypatch):
    reader = _load_reader()
    pdf, inputs, words = scanned_page(tmp_path)
    read_words = Mock(return_value=words)
    monkeypatch.setattr(local_ocr, "available", lambda *, desktop: desktop)
    monkeypatch.setattr(local_ocr, "read_words", read_words)
    monkeypatch.setattr(scan_mark, "_READINGS", OrderedDict())
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    state, answers, cache = read_scan(reader, inputs, tmp_path, pdf)
    value, = state["snapshot"]["values"]
    assert value["modelValue"] == "Atlante" and value["grounding"] == "grounded"
    mark = value["evidence"][0]["producer"]
    box, = mark["value_boxes_pt"]
    left, top, right, bottom = mark["bbox_pt"]
    assert left < box[0] < box[2] < right and top <= box[1] < box[3] <= bottom
    border = 2 * (scan_mark.MARGIN_PX + scan_mark.PAD_PX)
    read_words.assert_called_once()
    assert read_words.call_args.kwargs == {"desktop": True, "seconds": scan_mark.SECONDS}
    image, = read_words.call_args.args
    assert image.shape == ((bottom - top) * SCALE + border, (right - left) * SCALE + border)
    scan_mark._READINGS.clear()
    replay = reader.step(inputs, tmp_path, answers, pdf, place_cache=cache)
    assert not replay["pending"] and replay["snapshot"] == state["snapshot"]
    read_words.assert_called_once()

    # A conflicting second reading loses only the display geometry. The
    # canonical passage, original value, evidence IDs and paid calls survive.
    expected = deepcopy(state["snapshot"])
    del expected["values"][0]["evidence"][0]["producer"]["value_boxes_pt"]
    conflict = [word._replace(text="Archive") if word.text == "Atlante" else word for word in words]
    for result in (conflict, [], None):
        scan_mark._READINGS.clear()
        read_words.return_value = result
        fallback = reader.step(inputs, tmp_path, answers, pdf)
        assert not fallback["pending"] and fallback["snapshot"] == expected
    assert read_words.call_count == 4


def test_desktop_keeps_the_block_when_scan_marks_are_not_authorized(tmp_path, monkeypatch):
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_RAPIDOCR_DIR", str(tmp_path / "missing"))
    monkeypatch.setattr(local_ocr, "read_words", lambda *args, **kwargs: pytest.fail("unexpected OCR"))
    pdf, inputs, _ = scanned_page(tmp_path)
    reader = _load_reader()
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    state, answers, _ = read_scan(reader, inputs, tmp_path, pdf)
    value, = state["snapshot"]["values"]
    assert value["modelValue"] == "Atlante" and value["grounding"] == "grounded"
    mark = value["evidence"][0]["producer"]
    assert mark["bbox_pt"] == [72, 64, 500, 80] and "value_boxes_pt" not in mark
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    replay = reader.step(inputs, tmp_path, answers, pdf)
    assert not replay["pending"] and replay["snapshot"] == state["snapshot"]


def test_desktop_reads_a_real_scan_with_verified_rapidocr(tmp_path, monkeypatch):
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    if not scan_mark.available(desktop=True):
        pytest.skip("No verified Desktop RapidOCR model package")
    monkeypatch.setattr(scan_mark, "_READINGS", OrderedDict())
    pdf, inputs, _ = scanned_page(tmp_path)
    reader = _load_reader()
    state, answers, _ = read_scan(reader, inputs, tmp_path, pdf)
    value, = state["snapshot"]["values"]
    assert value["modelValue"] == "Atlante" and value["grounding"] == "grounded"
    mark = value["evidence"][0]["producer"]
    assert mark["bbox_pt"] == [72, 64, 500, 80]
    box, = mark["value_boxes_pt"]
    # The word occupies x=100..126 pt on a line whose glyphs span y=68.33..74 pt.
    # RapidOCR can include leading above and below the ink within the block.
    assert box[::2] == pytest.approx([100, 126], abs=2)
    assert 64 <= box[1] <= 68.33 and 74 <= box[3] <= 80
    # A subsequent session with scan positioning disabled cannot reuse a cached crop reading.
    monkeypatch.delenv("FREE_SCAN_MARKS")
    assert scan_mark._READINGS
    fallback = reader.step(inputs, tmp_path, answers, pdf)
    expected = deepcopy(state["snapshot"])
    del expected["values"][0]["evidence"][0]["producer"]["value_boxes_pt"]
    assert not fallback["pending"] and fallback["snapshot"] == expected


def test_publication_does_not_negatively_cache_scan_out_of_time(tmp_path, monkeypatch):
    from collections import Counter
    from kei_exp.kie.extract import value_mark
    from kei_exp.kie.passages import project
    from kei_exp.pagefile import load_result

    reader = _load_reader()
    pdf, inputs, _ = scanned_page(tmp_path)
    ev = project(tmp_path, load_result(tmp_path / "result"))
    pub = reader.Publication(inputs, pdf=pdf, passages=ev.passages, place_cache={})
    starts = iter([10.0, 100.0])
    monkeypatch.setattr(reader, "time", SimpleNamespace(monotonic=lambda: next(starts)))
    deadlines = []

    def fake_place_links(links, passages, pdf_path, *, desktop_deadline=None):
        deadlines.append(desktop_deadline)
        if len(deadlines) == 1:
            return Counter({"scan: out of time": 1})
        for link in links:
            link["value_boxes_pt"] = [[100.0, 68.0, 126.0, 74.0]]
        return Counter({"placed": len(links), "scan": len(links)})

    monkeypatch.setattr(value_mark, "place_links", fake_place_links)
    first_val = {"evidence": [{"producer": {"kind": "spans", "page": 1, "passageId": "p1", "spans": [[0, 7]], "bbox_pt": [72, 64, 500, 80]}}]}
    pub._place_unplaced([first_val])
    assert "value_boxes_pt" not in first_val["evidence"][0]["producer"]
    assert pub.place_cache == {}

    # Subsequent round gets a fresh attempt and populates place_cache once placed.
    pub.scan_deadline = None
    second_val = {"evidence": [{"producer": {"kind": "spans", "page": 1, "passageId": "p1", "spans": [[0, 7]], "bbox_pt": [72, 64, 500, 80]}}]}
    pub._place_unplaced([second_val])
    assert deadlines == [55.0, 145.0]
    assert second_val["evidence"][0]["producer"]["value_boxes_pt"] == [[100.0, 68.0, 126.0, 74.0]]
    assert len(pub.place_cache) == 1


def test_publication_does_not_cache_partial_alternative_timeout(tmp_path, monkeypatch):
    """L1: When primary placement succeeds but an alternative hits scan: out of time, place_cache stays empty so the next round retries."""
    from collections import Counter
    from kei_exp.kie.extract import value_mark
    from kei_exp.kie.passages import project
    from kei_exp.pagefile import load_result

    reader = _load_reader()
    pdf, inputs, _ = scanned_page(tmp_path)
    ev = project(tmp_path, load_result(tmp_path / "result"))
    pub = reader.Publication(inputs, pdf=pdf, passages=ev.passages, place_cache={})
    calls = 0

    def fake_place_links(links, passages, pdf_path, *, desktop_deadline=None):
        nonlocal calls
        calls += 1
        for link in links:
            link["value_boxes_pt"] = [[100.0, 68.0, 126.0, 74.0]]
            if calls == 2:
                link["alternative_boxes_pt"] = [
                    {"segment": "p1", "occurrence": 1, "spans": [[10, 17]], "boxes_pt": [[200.0, 68.0, 226.0, 74.0]]},
                ]
        if calls == 1:
            return Counter({"placed": len(links), "scan": len(links), "scan: out of time": 1})
        return Counter({"placed": len(links), "scan": len(links)})

    monkeypatch.setattr(value_mark, "place_links", fake_place_links)
    mk_val = lambda: {
        "evidence": [{
            "producer": {
                "kind": "spans",
                "page": 1,
                "passageId": "p1",
                "spans": [[0, 7]],
                "bbox_pt": [72, 64, 500, 80],
                "location": {"alternatives": [{"segment": "p1", "spans": [[10, 17]]}]},
            },
        }],
    }
    first = mk_val()
    pub._place_unplaced([first])
    assert first["evidence"][0]["producer"]["value_boxes_pt"] == [[100.0, 68.0, 126.0, 74.0]]
    assert "alternative_boxes_pt" not in first["evidence"][0]["producer"]
    assert pub.place_cache == {}

    pub.scan_deadline = None
    second = mk_val()
    pub._place_unplaced([second])
    assert calls == 2
    assert len(second["evidence"][0]["producer"]["alternative_boxes_pt"]) == 1
    assert len(pub.place_cache) == 1
