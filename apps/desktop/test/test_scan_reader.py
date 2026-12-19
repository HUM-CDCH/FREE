"""Only locate text already captured by Desktop OCR, never reinterpret a reading."""
from collections import OrderedDict
from copy import deepcopy
import hashlib
from io import BytesIO
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

import pytest
from PIL import Image, ImageDraw, ImageFont

from kei_exp.kie.extract import desktop_tesseract, scan_mark
from kei_exp.kie.extract.value_mark import SCALE
from test_reader import _load_reader, _make_fixture, _reply_ok


def scanned_page(tmp_path):
    """Image-only PDF at the original page size and a word-position TSV in crop pixels."""
    text = "Title Atlante printed in Rome"
    image = Image.new("L", (595 * SCALE, 842 * SCALE), 255)
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=24)
    x, y = 80 * SCALE, 66 * SCALE
    offset = scan_mark.MARGIN_PX + scan_mark.PAD_PX
    words = ["header"]
    for index, word in enumerate(text.split()):
        draw.text((x, y), word, fill=0, font=font)
        left, top, right, bottom = draw.textbbox((x, y), word, font=font)
        words.append("\t".join(map(str, (5, 1, 1, 1, 1, index, left - 72 * SCALE + offset,
                                           top - 64 * SCALE + offset, right - left, bottom - top, 90, word))))
        x = right + 12
    pdf = tmp_path / "source.pdf"
    image.save(pdf, "PDF", resolution=72.0 * SCALE)
    inputs = _make_fixture(tmp_path, [text], pdf_bytes=pdf.read_bytes())
    return pdf, inputs, "\n".join(words).encode()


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
    pdf, inputs, tsv = scanned_page(tmp_path)
    calls = []

    class LocalReader:
        data = tmp_path / "tessdata"
        result = tsv

        def run(self, args, seconds, image):
            assert args[:2] == ["stdin", "stdout"]
            assert args[args.index("-l") + 1] == scan_mark.LANGUAGES
            assert args[args.index("--tessdata-dir") + 1] == str(self.data)
            assert seconds == scan_mark.SECONDS
            with Image.open(BytesIO(image)) as crop:
                calls.append(crop.size)
            return self.result

    local = LocalReader()
    monkeypatch.setattr(desktop_tesseract, "installed", lambda _: local)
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
    assert calls == [((right - left) * SCALE + border, (bottom - top) * SCALE + border)]
    assert reader.step(inputs, tmp_path, answers, pdf, place_cache=cache)["snapshot"] == state["snapshot"]
    assert len(calls) == 1

    # A conflicting second reading loses only the display geometry. The
    # canonical passage, original value, evidence IDs and paid calls survive.
    scan_mark._READINGS.clear()
    local.result = tsv.replace(b"Atlante", b"Archive")
    fallback = reader.step(inputs, tmp_path, answers, pdf)
    expected = deepcopy(state["snapshot"])
    del expected["values"][0]["evidence"][0]["producer"]["value_boxes_pt"]
    assert not fallback["pending"] and fallback["snapshot"] == expected
    monkeypatch.setattr(desktop_tesseract, "installed", lambda _: None)
    scan_mark._READINGS.clear()
    assert reader.step(inputs, tmp_path, answers, pdf)["snapshot"] == expected


@pytest.mark.skipif(sys.version_info[:2] != (3, 13), reason="Desktop ships Python 3.13")
def test_wizard_tesseract_only_uses_verified_files_in_an_isolated_child(tmp_path, monkeypatch):
    folder = tmp_path / "download"
    folder.mkdir()
    (tmp_path / "temp").mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path / "temp"))
    monkeypatch.setattr(desktop_tesseract, "_COPY", None)
    monkeypatch.setattr(desktop_tesseract, "_HELD", {})
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    monkeypatch.setenv("FREE_TESSERACT_DIR", str(folder))
    monkeypatch.setattr(desktop_tesseract, "_installations", lambda: [])
    archive = BytesIO()
    with zipfile.ZipFile(archive, "w") as data:
        data.writestr("tesserocr/__init__.py", b"# test")
    wheel = archive.getvalue()
    monkeypatch.setitem(desktop_tesseract._MANIFEST["wheels"], sys.platform, {
        "name": "test.whl", "size": len(wheel), "sha256": hashlib.sha256(wheel).hexdigest(),
    })
    for name in desktop_tesseract.TRAINED_DATA:
        weight = name.encode()
        (folder / f"{name}.traineddata").write_bytes(weight)
        monkeypatch.setitem(desktop_tesseract.TRAINED_DATA, name, (len(weight), hashlib.sha256(weight).hexdigest()))
    assert not scan_mark.available(desktop=True)
    (folder / "test.whl").write_bytes(wheel)
    assert scan_mark.available(desktop=True)
    calls = []

    def run(command, **kwargs):
        private = Path(kwargs["cwd"])
        calls.append(private)
        assert private != folder and (private / "tesserocr/__init__.py").read_bytes() == b"# test"
        assert (private / "dan.traineddata").read_bytes() == b"dan"
        assert command[:4] == [sys.executable, "-I", "-B", "-c"]
        assert command[-2:] == [scan_mark.LANGUAGES, str(72 * SCALE)]
        assert "PATH" not in kwargs["env"] and not kwargs["shell"]
        assert kwargs["input"] == b"crop" and kwargs["timeout"] == scan_mark.SECONDS
        return subprocess.CompletedProcess(command, 0, stdout=b"level\n")

    monkeypatch.setattr(subprocess, "run", run)
    try:
        reader = desktop_tesseract.installed(scan_mark.LANGUAGES)
        assert reader.run(["--dpi", str(72 * SCALE)], scan_mark.SECONDS, b"crop") == b"level\n"
        # The private copy is the process's: it outlives the child and goes at exit.
        assert len(calls) == 1 and calls[0].is_relative_to(tmp_path / "temp") and calls[0].exists()
        for name in ("test.whl", "eng.traineddata"):
            path = folder / name
            original = path.read_bytes()
            stamp = path.stat().st_mtime_ns + 10**9  # a later write, also on a coarse clock
            path.write_bytes(b"X" + original[1:])
            os.utime(path, ns=(stamp, stamp))
            assert not scan_mark.available(desktop=True)
            path.write_bytes(original)
        (folder / "extra.py").touch()
        assert not scan_mark.available(desktop=True)
        assert len(calls) == 1
    finally:
        desktop_tesseract._remove_copies()
    assert not calls[0].exists()


def test_desktop_reads_a_real_scan_with_installed_tesseract(tmp_path, monkeypatch):
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    if not scan_mark.available(desktop=True):
        pytest.skip("No verified Desktop or system Tesseract 5 with the four language models")
    monkeypatch.setattr(scan_mark, "_READINGS", OrderedDict())
    pdf, inputs, _ = scanned_page(tmp_path)
    reader = _load_reader()
    state, answers, _ = read_scan(reader, inputs, tmp_path, pdf)
    value, = state["snapshot"]["values"]
    assert value["modelValue"] == "Atlante" and value["grounding"] == "grounded"
    mark = value["evidence"][0]["producer"]
    assert mark["bbox_pt"] == [72, 64, 500, 80]
    box, = mark["value_boxes_pt"]
    assert box == pytest.approx([100, 68, 126, 74], abs=2)
    # A subsequent session with scan positioning disabled cannot reuse a cached crop reading.
    monkeypatch.delenv("FREE_SCAN_MARKS")
    assert scan_mark._READINGS
    fallback = reader.step(inputs, tmp_path, answers, pdf)
    assert "value_boxes_pt" not in fallback["snapshot"]["values"][0]["evidence"][0]["producer"]


def test_publication_does_not_negatively_cache_scan_out_of_time(tmp_path, monkeypatch):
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
        if calls == 1:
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
    assert calls == 2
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
