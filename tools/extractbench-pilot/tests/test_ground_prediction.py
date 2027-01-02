"""Synthetic, offline regression checks for the development citation replay."""

from __future__ import annotations

import gzip
import io
import json
import subprocess
import sys
import time
from types import SimpleNamespace

import pypdfium2
import pytest
from PIL import Image
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject, NumberObject, RectangleObject

import ground_prediction as ground
import grounding_words
from grounding_match import locate, number
from grounding_words import Word
from kei_exp.kie import local_ocr


def make_pdf(*pages):
    buffer = io.BytesIO()
    writer = PdfWriter()
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
                             NameObject("/BaseFont"): NameObject("/Helvetica")})
    for lines in pages:
        page = writer.add_blank_page(width=400, height=400)
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})
        })
        stream = DecodedStreamObject()
        content = [f"BT /F1 12 Tf {x} {y} Td ({text}) Tj ET" for x, y, text in lines]
        content.append("BT /F1 12 Tf 3 Tr 30 55 Td (Hidden) Tj ET")
        stream.set_data("\n".join(content).encode("ascii"))
        page[NameObject("/Contents")] = writer._add_object(stream)
    writer.write(buffer)
    return buffer.getvalue()


def sample(tmp_path, *, visual=False):
    pdf = make_pdf([(40, 350, "Example"), (40, 310, "Only here")],
                   [(40, 330, "ItemA"), (180, 330, "12"), (40, 230, "ItemB"), (180, 230, "12")])
    schema = b'{ "type": "object" }\n'
    document, parent = tmp_path / "blind", tmp_path / "parent"
    document.mkdir()
    parent.mkdir()
    (document / "input.pdf").write_bytes(pdf)
    (document / "schema.json").write_bytes(schema)
    pred = {
        "extracted_data": {"name": "Example", "wrong_page": "Only here", "other": 12,
                           "rows": [{"code": "ItemB", "amount": 12}], "flag": True, "missing": None},
        "field_citations": [
            {"field_path": "rows[0].code", "page": 2, "bbox": [.1, .40, .1, .03]},
            {"field_path": "rows[0].amount", "page": 2, "bbox": None},
            {"field_path": "other", "page": 2, "bbox": None},
            {"field_path": "wrong_page", "page": 2, "bbox": None},
            {"field_path": "name", "page": 1, "bbox": None},
            {"field_path": "flag", "page": 1, "bbox": None},
            {"field_path": "missing", "page": 1, "bbox": None},
        ],
    }
    if visual:
        key = ground.digest(ground.encode(pred))
        info = dict(id=14, status="partial", duration=3.25, key=key, x=ground.digest(pdf),
                    schema=ground.digest(schema), calls=[])
        (parent / "sealed.json").write_bytes(ground.encode(info))
        (parent / f"{key}.json.gz").write_bytes(gzip.compress(ground.encode(pred)))
    else:
        raw = json.dumps(pred, indent=2).encode()
        key = ground.digest(raw)
        info = dict(case="sample", status="complete", total_seconds=3.25, limit_seconds=300,
                    pdf_sha256=ground.digest(pdf), schema_file_sha256=ground.digest(schema),
                    schema_sha256=ground.digest(ground.encode(json.loads(schema))), freeze_verified=False)
        (parent / "run.json").write_bytes(ground.encode(info))
        (parent / "prediction.json").write_bytes(raw)
    return document, parent, tmp_path / "out", key, pred


@pytest.mark.parametrize("visual", [False, True])
def test_cli_separate_immutable_inputs_and_outputs(tmp_path, visual):
    doc, parent, out, key, original = sample(tmp_path, visual=visual)
    before = {p: p.read_bytes() for root in (doc, parent) for p in root.iterdir()}
    args = [sys.executable, "-B", ground.__file__, "--input", parent, "--document", doc, "--output", out]
    if not visual:
        args += ["--prediction-sha256", key]
    process = subprocess.run(args, capture_output=True, check=True, timeout=30)
    assert json.loads(process.stdout) == {"existing": 1, "pdf": 2, "unresolved": 4}
    meta = ground.decode((out / ("sealed.json" if visual else "grounding.json")).read_bytes())
    if visual:
        assert meta["id"] == 14 and meta["status"] == "partial"
        payload = gzip.decompress((out / f"{meta['key']}.json.gz").read_bytes())
    else:
        assert not (out / "run.json").exists()
        payload = (out / "prediction.json").read_bytes()
    assert meta["prior"] == key and meta["key"] == ground.digest(payload)
    assert meta["methods"] == []
    assert meta["ground_seconds"] > 0 and meta["duration"] == 3.25 + meta["ground_seconds"]
    methods = json.loads(gzip.decompress((out / "evidence.json.gz").read_bytes()))
    assert methods == ["existing", "pdf", "unresolved", "unresolved", "pdf", "unresolved", "unresolved"]
    result = json.loads(payload)
    ground.verify(original, result, 2)
    assert result["extracted_data"] == original["extracted_data"]
    boxes = [ref["bbox"] for ref in result["field_citations"]]
    assert boxes[0] == [.1, .40, .1, .03]
    assert .39 < boxes[1][1] < .43
    assert boxes[2:4] == [None, None]
    assert .09 < boxes[4][0] < .12
    assert boxes[5:] == [None, None]
    assert before == {p: p.read_bytes() for root in (doc, parent) for p in root.iterdir()}
    with pytest.raises(FileExistsError):
        ground.replay(doc, parent, out, expected=key)
    with pytest.raises(ValueError):
        ground.replay(doc, parent, doc / "extra", expected=key)


@pytest.mark.parametrize("visual", [True, False])
@pytest.mark.parametrize("target", ["input.pdf", "schema.json", "prediction"])
def test_mismatched_sources_and_prediction(tmp_path, visual, target):
    doc, parent, out, key, _ = sample(tmp_path, visual=visual)
    if target == "prediction":
        if visual:
            (parent / f"{key}.json.gz").write_bytes(gzip.compress(b"{}"))
        else:
            (parent / "prediction.json").write_bytes(b"{}")
    else:
        (doc / target).write_bytes(b"{}")
    with pytest.raises(ValueError):
        ground.replay(doc, parent, out, expected=key)
    assert not out.exists()


@pytest.mark.parametrize("change", [
    {"total_seconds": -1}, {"total_seconds": True}, {"freeze_verified": True},
    {"case": "sample_hold_1"}, {"case": "Holdout/a"}, {"status": "timeout"}, {"status": "error"},
])
def test_reject_ineligible_parent(tmp_path, change):
    doc, parent, out, key, _ = sample(tmp_path)
    run = parent / "run.json"
    run.write_bytes(ground.encode(ground.decode(run.read_bytes()) | change))
    with pytest.raises(ValueError):
        ground.replay(doc, parent, out, expected=key)
    assert not out.exists()


def test_source_and_elapsed_time_guards(tmp_path):
    doc, parent, out, key, _ = sample(tmp_path)
    with pytest.raises(ValueError, match="prediction-sha256"):
        ground.replay(doc, parent, out)
    run = parent / "run.json"
    run.write_bytes(ground.encode(ground.decode(run.read_bytes()) | {"total_seconds": 300.0}))
    with pytest.raises(TimeoutError):
        ground.replay(doc, parent, out, expected=key)
    assert not out.exists()
    with pytest.raises(ValueError, match="Duplicate"):
        ground.decode(b'{"cost": 1, "cost": 2}')
    with pytest.raises(ValueError):
        ground.decode(b'{"elapsed": 1e500}')


def test_sealed_prediction_key_and_replay_chain(tmp_path):
    doc, parent, out, _, _ = sample(tmp_path, visual=True)
    seal = parent / "sealed.json"
    info = ground.decode(seal.read_bytes())
    for change in ({"key": "../other"}, {"prior": info["key"]}, {"id": True}):
        seal.write_bytes(ground.encode(info | change))
        with pytest.raises(ValueError):
            ground.replay(doc, parent, out)
    seal.write_bytes(ground.encode(info | {"duration": 1800}))
    with pytest.raises(TimeoutError):
        ground.replay(doc, parent, out)


def test_only_new_boxes_can_change():
    cite = {"field_path": "cost", "page": 1, "bbox": [.1, .2, .2, .2]}
    pred = {"extracted_data": {"cost": 1}, "field_citations": [cite]}
    ground.verify(pred, pred, 2)
    with pytest.raises(ValueError):
        ground.verify(pred, pred | {"extracted_data": {"cost": True}}, 2)
    with pytest.raises(ValueError):
        ground.verify(pred, pred | {"field_citations": []}, 2)
    for change in ({"page": 2}, {"bbox": None}, {"field_path": "amount"}, {"other": 1}):
        with pytest.raises(ValueError):
            ground.verify(pred, pred | {"field_citations": [cite | change]}, 2)
    blank = pred | {"field_citations": [cite | {"bbox": None}]}
    for change in ({"page": True}, {"page": 0}, {"page": 3}, {"bbox": [.8, .2, .3, .1]},
                   {"bbox": [True, 0, .1, .1]}, {"bbox": [.1, .1, 0, .1]}):
        with pytest.raises(ValueError):
            ground.verify(blank, pred | {"field_citations": [cite | change]}, 2)


def test_same_value_requires_one_printing_on_the_matching_row():
    words = [Word("A123", .1, .2, .2, .22), Word("12", .3, .2, .4, .22),
             Word("A234", .1, .3, .2, .32), Word("12", .3, .3, .4, .32)]
    values = {"tax": 12, "rows[1].ref": "A234", "rows[1].value": 12}
    found, absent = locate(values, words, {})
    assert "tax" not in found and "tax" not in absent
    assert found["rows[1].value"].top == .3
    words.append(Word("12", .6, .3, .7, .32))
    assert "rows[1].value" not in locate(values, words, {})[0]


@pytest.mark.parametrize("signs", [["(", "1,234.50", ")"], ["-", "$", "1234.5"], ["1234.50", "-"]])
def test_signs_belong_to_the_amount(signs):
    words = [Word(value, .1 + i * .04, .2, .136 + i * .04, .22) for i, value in enumerate(signs)]
    found, _ = locate({"debit": -1234.5, "credit": 1234.5}, words, {})
    assert set(found) == {"debit"}
    assert found["debit"].left == .1 and found["debit"].right == words[-1].right


def test_identifiers_page_numbers_and_whole_words():
    words = [Word("Page", .2, .9, .25, .93), Word("1", .26, .9, .28, .93), Word("14", .5, .4, .53, .43),
             Word("Some", .1, .1, .2, .12), Word("Paper", .209, .1, .3, .12)]
    found, _ = locate({"count": 1, "id": "0014", "title": "Some Paper", "part": "aper"}, words, {})
    assert list(found) == ["title"]
    assert number("3,050.000") == 3050
    assert number("-$0.00") == 0
    assert number("1,2") is None
    assert number("4,50") is None


def test_ocr_for_missing_text_preserves_native_ambiguity_and_page_scope(monkeypatch, tmp_path):
    doc, _, _, _, prediction = sample(tmp_path)
    seen = []

    def fake_ocr(page, deadline):
        seen.append(page)
        return [Word("12", .1, .2, .2, .22), Word("Only", .1, .5, .2, .52), Word("here", .21, .5, .3, .52)]

    monkeypatch.setattr(ground, "ocr", fake_ocr)
    with pypdfium2.PdfDocument((doc / "input.pdf").read_bytes()) as pdf:
        result, methods = ground.annotate(pdf, prediction, time.monotonic() + 10, use_ocr=True)
    assert len(seen) == 1
    assert methods[2:4] == ["unresolved", "rapidocr"]
    assert result["field_citations"][2]["bbox"] is None
    assert prediction["field_citations"][3]["bbox"] is None


def test_rapidocr_normalizes_only_valid_pixel_boxes(monkeypatch):
    def read(image, *, seconds):
        assert image.mode == "L" and image.size == (100, 200)
        assert 0 < seconds <= 10
        return [
            local_ocr.Word("Name", (2, 4, 12, 12), (1,)),
            local_ocr.Word("Outside", (152, 50, 162, 58), (2,)),
            local_ocr.Word("Negative", (-1, 50, 15, 58), (2,)),
            local_ocr.Word("Empty", (0, 10, 0, 20), (2,)),
        ]

    monkeypatch.setattr(local_ocr, "read_words", read)
    page = Image.new("RGB", (100, 200))
    assert grounding_words.image_words(page, time.monotonic() + 10) == [Word("Name", .02, .02, .12, .06)]


def test_large_render_uses_actual_ocr_dimensions_and_preserves_input(monkeypatch):
    def read(image, *, seconds):
        assert image.mode == "L" and image.size == (2550, 1275)
        assert seconds == 45
        return [local_ocr.Word("Title", (255, 255, 1275, 510), (1,))]

    monkeypatch.setattr(local_ocr, "read_words", read)
    page = Image.new("L", (3000, 1500))
    assert grounding_words.image_words(page, time.monotonic() + 90) == [Word("Title", .1, .2, .5, .4)]
    assert page.size == (3000, 1500)


@pytest.mark.parametrize(("remaining", "budget"), [(2.5, 2.5), (90, 45)])
def test_ocr_honors_both_deadlines_and_rejects_late_results(monkeypatch, remaining, budget):
    clock = SimpleNamespace(now=100.0)
    monkeypatch.setattr(grounding_words, "time", SimpleNamespace(monotonic=lambda: clock.now))

    def read(image, *, seconds):
        assert seconds == budget
        clock.now += seconds
        return [local_ocr.Word("Late", (1, 2, 5, 6), (0,))]

    monkeypatch.setattr(local_ocr, "read_words", read)
    page = Image.new("L", (10, 10))
    with pytest.raises(TimeoutError, match="OCR deadline"):
        grounding_words.image_words(page, clock.now)
    with pytest.raises(TimeoutError, match="OCR deadline"):
        grounding_words.image_words(page, clock.now + remaining)


@pytest.mark.parametrize("visual", [False, True])
def test_replay_records_only_rapidocr_boxes_for_missing_text(monkeypatch, tmp_path, visual):
    doc, parent, out, key, original = sample(tmp_path, visual=visual)

    def read(image, *, seconds):
        assert image.mode == "L" and image.size == (2550, 2550)
        return [local_ocr.Word("Only", (255, 510, 510, 561), (1,)),
                local_ocr.Word("here", (525, 510, 765, 561), (1,))]

    monkeypatch.setattr(local_ocr, "read_words", read)
    audit = ground.replay(doc, parent, out, expected=key, use_ocr=True)
    assert audit["methods"] == ["rapidocr"]
    assert audit["sources"] == {"existing": 1, "pdf": 2, "rapidocr": 1, "unresolved": 3}
    methods = json.loads(gzip.decompress((out / "evidence.json.gz").read_bytes()))
    assert methods[2:4] == ["unresolved", "rapidocr"]
    payload = (gzip.decompress((out / f"{audit['key']}.json.gz").read_bytes()) if visual
               else (out / "prediction.json").read_bytes())
    result = json.loads(payload)
    ground.verify(original, result, 2)
    assert result["field_citations"][3]["bbox"] == pytest.approx([.1, .2, .2, .02])


def test_transient_ocr_failure_aborts_replay_but_no_words_leave_citations_unresolved(monkeypatch, tmp_path):
    doc, parent, out, key, _ = sample(tmp_path)
    monkeypatch.setattr(local_ocr, "read_words", lambda image, *, seconds: None)
    with pytest.raises(RuntimeError, match="RapidOCR failed"):
        ground.replay(doc, parent, out, expected=key, use_ocr=True)
    assert not out.exists()
    monkeypatch.setattr(local_ocr, "read_words", lambda image, *, seconds: [])
    audit = ground.replay(doc, parent, out, expected=key, use_ocr=True)
    assert audit["sources"] == {"existing": 1, "pdf": 2, "unresolved": 4}


def test_rotated_crop_coordinates():
    reader = PdfReader(io.BytesIO(make_pdf([(100, 250, "Example")])))
    page = reader.pages[0]
    page.cropbox.lower_left = (50, 100)
    page.cropbox.upper_right = (350, 300)
    page.rotate(90)
    writer = PdfWriter()
    writer.add_page(page)
    buffer = io.BytesIO()
    writer.write(buffer)
    with pypdfium2.PdfDocument(buffer.getvalue()) as pdf:
        page = pdf[0]
        try:
            word, = grounding_words.native(page)
            assert word.text == "Example"
            assert word.left == pytest.approx(.75, abs=.02)
            assert word.top == pytest.approx(1/6, abs=.02)
        finally:
            page.close()


def test_hidden_characters_are_not_evidence():
    with pypdfium2.PdfDocument(make_pdf([(40, 350, "Example")])) as pdf:
        page = pdf[0]
        try:
            assert [w.text for w in grounding_words.native(page)] == ["Example"]
        finally:
            page.close()


def row(*values):
    return [Word(v, .1 + i * .04, .2, .136 + i * .04, .22) for i, v in enumerate(values)]


def test_split_numeric_fragments_and_ties_cannot_trigger_ocr_for_a_wrong_sign():
    hits, absent = locate({"debit": -1234.5, "credit": 1234.5, "piece": 1},
                          row("(", "1,", "234.50", ")"), {})
    assert set(hits) == {"debit"}
    assert "credit" not in absent
    assert locate({"count": 12, "second": 30}, row("12", "-", "30"), {})[0] == {}
    assert number("$$12.00") is None


def test_multiple_regions_and_derived_values_keep_their_original_citations():
    prediction = {
        "extracted_data": {"name": "Example", "source_page": 2, "checks": [{"line_no": 2}]},
        "field_citations": [{"field_path": "name", "page": 1, "bbox": [.1, .1, .1, .1]},
                            {"field_path": "name", "page": 1, "bbox": None},
                            {"field_path": "source_page", "page": 1, "bbox": None},
                            {"field_path": "checks[0].line_no", "page": 1, "bbox": None}],
    }
    with pypdfium2.PdfDocument(make_pdf([(50, 180, "Example"), (150, 300, "2")])) as pdf:
        result, methods = ground.annotate(pdf, prediction, time.monotonic() + 10)
    assert result == prediction
    assert methods == ["existing", "unresolved", "unresolved", "unresolved"]


@pytest.mark.parametrize(("predicted", "printed"), [
    ("19.00", "-19.00"), ("19.00", "(19.00)"), ("-19.00", "19.00"),
    ("($19.00)", "19.00"), ("€19.00", "−€19.00"), ("¥19", "-¥19"), (19.0, "-19.00"),
    ("19,00", "-19,00"), ("-19,25", "19,25"), ("1.234,56", "(1.234,56)"),
    ("€1.234,56", "−€1.234,56"), (1234.56, "-1.234,56"), ("19,25", "-19.25"),
])
def test_ocr_cannot_reverse_a_sign_even_for_string_amounts(monkeypatch, predicted, printed):
    values = {"amount": predicted, "label": "Item"}
    prediction = {"extracted_data": values,
                  "field_citations": [{"field_path": key, "page": 1, "bbox": None} for key in values]}
    monkeypatch.setattr(ground, "native", lambda page: row(printed))
    monkeypatch.setattr(ground, "ocr", lambda page, deadline: row(str(predicted), "Item"))
    with pypdfium2.PdfDocument(make_pdf([])) as pdf:
        result, methods = ground.annotate(pdf, prediction, time.monotonic() + 10, use_ocr=True)
    assert methods == ["unresolved", "rapidocr"]
    assert result["field_citations"][0]["bbox"] is None


def test_decimal_comma_can_veto_ocr_without_establishing_a_numeric_match():
    values = {"text": "1.234,56", "decimal": 1234.56, "opposite": -1234.56, "absent": 999}
    hits, absent = locate(values, row("1.234,56"), {})
    assert set(hits) == {"text"}
    assert absent == {"absent"}


def test_split_currency_keeps_all_pieces_in_one_box():
    words = row("-", "$", "1", ",", "234", ".50")
    values = {"debit": -1234.5, "credit": "1234.50", "truncated": -1234, "tail": .5}
    hits, absent = locate(values, words, {})
    assert set(hits) == {"debit"}
    assert hits["debit"].left == words[0].left and hits["debit"].right == words[-1].right
    assert not absent


@pytest.mark.parametrize("pieces", [
    ("–", "12"), ("—", "$", "12"), ("12", "/", "30"), ("12", ":", "30"),
    ("12", "–", "30"), ("12", "001"), ("12", "–30"), ("12/", "30"),
])
def test_nearby_numeric_fragments_do_not_prove_a_standalone_value(pieces):
    values = {"first": 12, "second": "30", "suffix": 1, "joined": 12001}
    hits, absent = locate(values, row(*pieces), {})
    assert not hits
    assert "first" not in absent
    if pieces == ("12", "001"):
        assert "joined" not in absent


def test_separated_numeric_columns_are_independent():
    words = [Word("12", .1, .2, .14, .22), Word("001", .24, .2, .27, .22)]
    hits, _ = locate({"first": 12, "second": "001"}, words, {})
    assert hits == {"first": words[0], "second": words[1]}


def test_transparent_text_and_clipped_figure_are_not_evidence():
    writer = PdfWriter()
    page = writer.add_page(PdfReader(io.BytesIO(make_pdf([]))).pages[0])
    resources = page["/Resources"]
    resources[NameObject("/ExtGState")] = DictionaryObject({
        NameObject("/NoFill"): DictionaryObject({NameObject("/ca"): NumberObject(0)}),
        NameObject("/NoStroke"): DictionaryObject({NameObject("/CA"): NumberObject(0)}),
    })
    figure = DecodedStreamObject()
    figure.set_data(b"BT /F1 12 Tf 25 120 Td (Discarded) Tj ET\nBT /F1 12 Tf 25 25 Td (Printed) Tj ET")
    figure.update({NameObject("/Type"): NameObject("/XObject"), NameObject("/Subtype"): NameObject("/Form"),
                   NameObject("/BBox"): RectangleObject([0, 0, 180, 90]),
                   NameObject("/Resources"): DictionaryObject({NameObject("/Font"): resources["/Font"]})})
    resources[NameObject("/XObject")] = DictionaryObject({NameObject("/Figure"): writer._add_object(figure)})
    stream = DecodedStreamObject()
    stream.set_data(b"q /NoFill gs BT /F1 12 Tf 25 350 Td (Ghost) Tj ET Q\n"
                    b"q /NoStroke gs BT /F1 12 Tf 1 Tr 25 320 Td (Blank) Tj ET Q\n"
                    b"q /NoFill gs BT /F1 12 Tf 2 Tr 25 280 Td (Outline) Tj ET Q\n"
                    b"q 1 0 0 1 30 55 cm /Figure Do Q")
    page[NameObject("/Contents")] = writer._add_object(stream)
    buf = io.BytesIO()
    writer.write(buf)
    with pypdfium2.PdfDocument(buf.getvalue()) as pdf:
        page = pdf[0]
        try:
            assert {w.text for w in grounding_words.native(page)} == {"Printed", "Outline"}
        finally:
            page.close()


def test_native_split_currency_uses_the_line_of_the_digits():
    # The minus sits above the comma even though they are on the same baseline.
    with pypdfium2.PdfDocument(make_pdf([(30, 300, "- $ 1 , 234 . 50")])) as pdf:
        page = pdf[0]
        try:
            words = grounding_words.native(page)
        finally:
            page.close()
    values = {"debit": -1234.5, "piece": -1, "other": 234.5, "cents": 50}
    hits, absent = locate(values, words, {})
    assert set(hits) == {"debit"}
    assert "cents" not in absent
