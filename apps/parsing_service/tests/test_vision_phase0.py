"""Unit tests for Phase 0 vision-first PDF indexing and deterministic box grounding."""

from __future__ import annotations

import ast
import io
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import pytest
from PIL import Image, ImageDraw
from pypdf import PdfWriter
from pypdf.generic import (
    ArrayObject,
    DictionaryObject,
    FloatObject,
    NameObject,
    NumberObject,
    RectangleObject,
    StreamObject,
)

from kei_exp.kie.vision import (
    DocumentIndex,
    PageIndex,
    VisualLine,
    WordSpan,
    ground_document,
    index_pdf,
    parse_refs,
)
from kei_exp.kie.vision import page_index as page_index_mod


def _pdf_escape(text: str) -> bytes:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)").encode("latin-1")


def _add_font(writer: PdfWriter, page: DictionaryObject) -> None:
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font)
    resources = page.get("/Resources")
    if not isinstance(resources, DictionaryObject):
        resources = DictionaryObject()
        page[NameObject("/Resources")] = resources
    fonts = resources.get("/Font")
    if not isinstance(fonts, DictionaryObject):
        fonts = DictionaryObject()
        resources[NameObject("/Font")] = fonts
    fonts[NameObject("/F1")] = font_ref


def _add_rgb_image(writer: PdfWriter, page: DictionaryObject, img: Image.Image, *, w: float, h: float) -> bytes:
    rgb = img.convert("RGB")
    img_stream = StreamObject()
    img_stream[NameObject("/Type")] = NameObject("/XObject")
    img_stream[NameObject("/Subtype")] = NameObject("/Image")
    img_stream[NameObject("/Width")] = NumberObject(rgb.width)
    img_stream[NameObject("/Height")] = NumberObject(rgb.height)
    img_stream[NameObject("/ColorSpace")] = NameObject("/DeviceRGB")
    img_stream[NameObject("/BitsPerComponent")] = NumberObject(8)
    img_stream._data = rgb.tobytes()
    img_ref = writer._add_object(img_stream)
    resources = page.get("/Resources")
    if not isinstance(resources, DictionaryObject):
        resources = DictionaryObject()
        page[NameObject("/Resources")] = resources
    xobjects = resources.get("/XObject")
    if not isinstance(xobjects, DictionaryObject):
        xobjects = DictionaryObject()
        resources[NameObject("/XObject")] = xobjects
    xobjects[NameObject("/Im1")] = img_ref
    return f"q {w:g} 0 0 {h:g} 0 0 cm /Im1 Do Q\n".encode("ascii")


def _text_cmd(x: float, y: float, text: str, *, size: float = 12, mode: int = 0) -> bytes:
    return b"BT %d Tr /F1 %g Tf %g %g Td (%s) Tj ET\n" % (mode, size, x, y, _pdf_escape(text))


def _pdf_with_ops(width: float, height: float, ops: str) -> bytes:
    w = PdfWriter()
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    pg = w.add_blank_page(width=width, height=height)
    pg[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})}
    )
    stream = StreamObject()
    stream._data = ops.encode("ascii")
    pg[NameObject("/Contents")] = w._add_object(stream)
    b = io.BytesIO()
    w.write(b)
    return b.getvalue()


def _pdf_line(text: str, width: float = 400, height: float = 200) -> bytes:
    esc = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    return _pdf_with_ops(width, height, f"BT /F1 12 Tf 20 100 Td ({esc}) Tj ET\n")


def test_pdf_repair_keeps_page_metadata_without_logging_document_keys(caplog):
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=200)
    page[NameObject("/UserUnit")] = NumberObject(2)
    page[NameObject("/SyntheticA")] = NumberObject(1)
    page[NameObject("/SyntheticB")] = NumberObject(2)
    buf = io.BytesIO()
    writer.write(buf)
    # Duplicate a key without shifting the cross-reference table.
    pdf = buf.getvalue().replace(b"/SyntheticB", b"/SyntheticA")
    assert pdf.count(b"/SyntheticA") == 2
    doc = index_pdf(pdf, ocr_words=False)
    assert doc.get_page(1).user_unit == 2
    assert "SyntheticA" not in caplog.text


def _make_native_pdf(*, rotation: int = 0, user_unit: float = 1.0, crop_box: tuple[int, int, int, int] | None = None) -> bytes:
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=300)
    _add_font(writer, page)
    cmds = b"".join(
        [
            _text_cmd(40, 250, "Invoice No: INV-2026-01"),
            _text_cmd(40, 220, "Date: 08 marzo 2026"),
            _text_cmd(40, 190, "Item"),
            _text_cmd(240, 190, "Amount"),
            _text_cmd(40, 160, "Widget Alpha"),
            _text_cmd(240, 160, "1.234,50"),
            _text_cmd(40, 130, "Widget Beta"),
            _text_cmd(240, 130, "99.95"),
        ]
    )
    content = StreamObject()
    content._data = cmds
    page[NameObject("/Contents")] = writer._add_object(content)
    if rotation:
        page.rotate(rotation)
    if user_unit != 1.0:
        page[NameObject("/UserUnit")] = FloatObject(user_unit)
    if crop_box is not None:
        page.cropbox = RectangleObject(crop_box)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _make_form_xobject_raster_pdf() -> bytes:
    writer = PdfWriter()
    page = writer.add_blank_page(width=200, height=200)

    # 1x1 black raster image XObject
    img_stream = StreamObject()
    img_stream[NameObject("/Type")] = NameObject("/XObject")
    img_stream[NameObject("/Subtype")] = NameObject("/Image")
    img_stream[NameObject("/Width")] = NumberObject(1)
    img_stream[NameObject("/Height")] = NumberObject(1)
    img_stream[NameObject("/ColorSpace")] = NameObject("/DeviceGray")
    img_stream[NameObject("/BitsPerComponent")] = NumberObject(8)
    img_stream._data = b"\xff"
    img_ref = writer._add_object(img_stream)

    # Form XObject placing the image scaled to 100x100 inside local coords [0, 0, 100, 100]
    form_stream = StreamObject()
    form_stream[NameObject("/Type")] = NameObject("/XObject")
    form_stream[NameObject("/Subtype")] = NameObject("/Form")
    form_stream[NameObject("/BBox")] = ArrayObject([NumberObject(0), NumberObject(0), NumberObject(100), NumberObject(100)])
    form_stream[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): img_ref})}
    )
    form_stream._data = b"q 100 0 0 100 0 0 cm /Im1 Do Q"
    form_ref = writer._add_object(form_stream)

    content = StreamObject()
    content._data = b"q 1.5 0 0 1.5 10 20 cm /Fm1 Do Q"
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/XObject"): DictionaryObject({NameObject("/Fm1"): form_ref})}
    )
    page[NameObject("/Contents")] = writer._add_object(content)

    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _make_invisible_ocr_pdf(*, shift_y: float = 0.0, raster: bool = True) -> bytes:
    """Create a PDF with optional full-page raster background and Tr=3 invisible OCR text."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=300, height=200)
    _add_font(writer, page)
    parts: list[bytes] = []
    if raster:
        img = Image.new("RGB", (300, 200), "white")
        draw = ImageDraw.Draw(img)
        for y in (150, 120, 90, 60):
            draw.rectangle((30, 200 - y - 10, 260, 200 - y), fill="black")
        parts.append(_add_rgb_image(writer, page, img, w=300, h=200))
    parts.extend(
        [
            _text_cmd(30, 150 + shift_y, "Invoice number AlphaBeta GammaDelta", size=10, mode=3),
            _text_cmd(30, 120 + shift_y, "Subtotal value EpsilonZeta EtaTheta", size=10, mode=3),
            _text_cmd(30, 90 + shift_y, "Merchant name IotaKappa LambdaMu", size=10, mode=3),
            _text_cmd(30, 60 + shift_y, "Total payable NuXiOmicron PiRhoSigma", size=10, mode=3),
        ]
    )
    content = StreamObject()
    content._data = b"".join(parts)
    page[NameObject("/Contents")] = writer._add_object(content)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _make_scan_pdf(text: str = "Total 42.50") -> bytes:
    img = Image.new("RGB", (600, 200), "white")
    draw = ImageDraw.Draw(img)
    draw.text((40, 80), text, fill="black")
    writer = PdfWriter()
    page = writer.add_blank_page(width=300, height=100)
    content = StreamObject()
    content._data = _add_rgb_image(writer, page, img, w=300, h=100)
    page[NameObject("/Contents")] = writer._add_object(content)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def test_zero_relative_imports_in_vision_package() -> None:
    vision_dir = Path(__file__).resolve().parents[1] / "src" / "kei_exp" / "kie" / "vision"
    files = sorted(vision_dir.glob("*.py"))
    assert files
    for path in files:
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                assert node.level == 0, f"Relative import forbidden in {path.name}: {ast.dump(node)}"


def test_native_clean_index_lines_and_render_cache() -> None:
    pdf = _make_native_pdf()
    doc = index_pdf(pdf, ocr_words=False)
    assert doc.error is None
    assert doc.num_pages == 1
    page = doc.get_page(1)
    assert page.mode == "native_clean"
    assert page.word_source == "pdf"
    assert page.width_pt == pytest.approx(400.0)
    assert page.height_pt == pytest.approx(300.0)
    assert any(ln.column_gaps >= 1 for ln in page.lines)
    assert "INV-2026-01" in page.line_index_text()
    assert "INV-2026-01" in page.reading_order_text

    img1, w1, h1, sha1 = doc.render_page(1, dpi=72)
    img2, w2, h2, sha2 = doc.render_page(1, dpi=72)
    assert img1 == img2 and w1 == w2 == 400 and h1 == h2 == 300 and sha1 == sha2
    assert doc.render_count == 1
    crop_bytes, cw, ch, csha = doc.render_page(1, dpi=72, crop_norm=(0.0, 0.0, 0.5, 0.5))
    assert cw == 200 and ch == 150 and csha != sha1 and len(crop_bytes) > 0


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_rotation_and_cropbox_projection(rotation: int) -> None:
    pdf = _make_native_pdf(rotation=rotation, crop_box=(20, 10, 380, 290))
    doc = index_pdf(pdf, ocr_words=False)
    assert doc.error is None
    page = doc.get_page(1)
    assert page.rotation % 360 == rotation
    if rotation in (90, 270):
        assert page.width_pt == pytest.approx(280.0, abs=1.0)
        assert page.height_pt == pytest.approx(360.0, abs=1.0)
    else:
        assert page.width_pt == pytest.approx(360.0, abs=1.0)
        assert page.height_pt == pytest.approx(280.0, abs=1.0)
    assert any(w.text == "INV-2026-01" for w in page.words)
    for w in page.words:
        assert 0.0 <= w.bbox[0] < w.bbox[0] + w.bbox[2] <= 1.0 + 1e-5
        assert 0.0 <= w.bbox[1] < w.bbox[1] + w.bbox[3] <= 1.0 + 1e-5


def test_user_unit_scaling() -> None:
    pdf = _make_native_pdf(user_unit=2.0)
    doc = index_pdf(pdf, ocr_words=False)
    page = doc.get_page(1)
    assert page.user_unit == pytest.approx(2.0)
    # Canonical page coordinates stay in PDFium canvas points (matching FREE's saved size_pt);
    # /UserUnit scales rendering only.
    assert page.width_pt == pytest.approx(400.0)
    assert page.height_pt == pytest.approx(300.0)
    links = ground_document(doc, {"invoice": "INV-2026-01"}, [["invoice", 1]])
    assert len(links) == 1 and links[0].boxes_pt is not None
    x0, y0, x1, y1 = links[0].boxes_pt[0]
    assert 0.0 <= x0 < x1 <= 400.0 and 0.0 <= y0 < y1 <= 300.0


def test_review_regressions_invisible_text_signed_numbers_dates_booleans_and_clamp() -> None:
    # 1. Invisible Tr=3 text on a native page must be dropped (not literal Evidence).
    hidden_pdf = _make_invisible_ocr_pdf(shift_y=0.0, raster=False)
    hidden_doc = index_pdf(hidden_pdf, ocr_words=False)
    assert hidden_doc.get_page(1).mode == "native_clean"
    assert hidden_doc.get_page(1).words == ()

    # 2. Signed "-10" must never match positive 10; "Invoice No. 123" must never match False;
    #    ambiguous "03/08/2026" must abstain; page refs outside window_pages must be ignored.
    writer = PdfWriter()
    page = writer.add_blank_page(width=595.276, height=841.89)
    _add_font(writer, page)
    cmds = b"".join(
        [
            _text_cmd(40, 760, "Invoice No. 123"),
            _text_cmd(40, 730, "Balance: -10"),
            _text_cmd(40, 700, "Issued: 03/08/2026"),
            _text_cmd(560, 670, "Edge"),
        ]
    )
    content = StreamObject()
    content._data = cmds
    page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    doc = index_pdf(buf.getvalue(), ocr_words=False)

    neg_links = ground_document(doc, {"balance": Decimal("10")}, [["balance", 1, 2, 2]])
    assert neg_links[0].boxes_pt is None and neg_links[0].support == "supporting"

    bool_links = ground_document(doc, {"approved": False}, [["approved", 1, 1, 1]])
    assert bool_links[0].boxes_pt is None and bool_links[0].support == "supporting"

    date_links = ground_document(doc, {"issued": "2026-03-08"}, [["issued", 1, 3, 3]])
    assert date_links[0].boxes_pt is None and date_links[0].support == "supporting"

    outside_links = ground_document(doc, {"balance": Decimal("-10")}, [["balance", 1, 2, 2]], window_pages=[])
    assert outside_links == []

    # 3. norm_to_pt rounds inward and never exceeds fractional PDF page width (595.276 pt).
    box = doc.get_page(1).norm_to_pt((0.9, 0.0, 0.1, 1.0))
    assert box[2] <= 595.276 and box[3] <= 841.89 and box[0] < box[2] and box[1] < box[3]

    # 4. Derived field policy forces support="supporting" even on an exact match.
    derived_links = ground_document(
        doc,
        {"balance": Decimal("-10")},
        [["balance", 1, 2, 2]],
        field_policies={("balance",): "derived"},
    )
    assert derived_links[0].boxes_pt is not None and derived_links[0].support == "supporting"


def test_form_xobject_raster_coverage() -> None:
    pdf = _make_form_xobject_raster_pdf()
    doc = index_pdf(pdf, ocr_words=False)
    page = doc.get_page(1)
    # 100x100 scaled by 1.5 = 150x150 on a 200x200 page => 22500 / 40000 = 0.5625
    assert page.raster_coverage == pytest.approx(0.5625, abs=0.01)


def test_invisible_ocr_layer_must_register_even_when_local_ocr_is_off() -> None:
    pdf = _make_invisible_ocr_pdf(shift_y=0.0, raster=True)
    doc_no_ocr = index_pdf(pdf, ocr_words=False)
    p = doc_no_ocr.get_page(1)
    assert p.mode == "ocr_layered"
    assert p.word_source == "none"
    assert not p.words and not p.reading_order_text

    fake_ocr = (
        WordSpan(1, "AlphaBeta", (0.1, 0.2, 0.2, 0.05), (0.1, 0.2, 0.2, 0.05), True, "ocr"),
    )
    with patch.object(page_index_mod, "_words_registered_on_ink", return_value=False), patch.object(
        page_index_mod, "read_page_words", return_value=fake_ocr
    ) as mock_reader:
        doc_shifted = index_pdf(pdf, ocr_words=True)
    assert mock_reader.called
    ps = doc_shifted.get_page(1)
    assert ps.mode == "ocr_layered"
    assert ps.word_source == "ocr"
    assert ps.words[0].text == "AlphaBeta"


def test_hidden_text_on_a_partial_scan_does_not_disable_local_word_recovery() -> None:
    pdf = _make_invisible_ocr_pdf()
    fake = (WordSpan(1, "Visible", (0.1, 0.2, 0.2, 0.05), (0.1, 0.2, 0.2, 0.05), True, "ocr"),)
    with patch.object(page_index_mod, "_compute_raster_coverage", return_value=0.4), patch.object(
        page_index_mod, "read_page_words", return_value=fake
    ):
        page = index_pdf(pdf).get_page(1)
    assert page.mode == "hybrid_raster" and page.words == fake
    assert page.word_source == "ocr" and page.reading_order_text == "Visible"


def test_scanned_page_mocked_rapidocr_and_grounding() -> None:
    pdf = _make_scan_pdf()
    fake_ocr = (
        WordSpan(1, "Total", (0.1, 0.4, 0.15, 0.1), (0.1, 0.4, 0.15, 0.1), True, "ocr"),
        WordSpan(2, "42.50", (0.3, 0.4, 0.15, 0.1), (0.3, 0.4, 0.15, 0.1), True, "ocr"),
    )
    with patch.object(page_index_mod, "read_page_words", return_value=fake_ocr):
        doc = index_pdf(pdf, ocr_words=True)
    page = doc.get_page(1)
    assert page.mode == "scanned_or_broken"
    assert page.word_source == "ocr"

    links = ground_document(doc, {"total": Decimal("42.50")}, [["total", 1, 1, 1]])
    assert len(links) == 1
    assert links[0].boxes_pt is not None
    assert links[0].source == "ocr"
    prod = links[0].to_producer()
    assert prod["kind"] == "box" and prod["source"] == "ocr" and prod["support"] == "literal"
    assert prod["boxes_pt"]

    # VLM 0..1000 boxes must be stripped to page-only refs; absent words stay ungrounded.
    refs = parse_refs([["missing", 1, 100, 100, 500, 500]], 1)
    assert refs["missing"].line_span is None
    abstained = ground_document(doc, {"missing": "999.00"}, refs)
    assert len(abstained) == 1
    assert abstained[0].boxes_pt is None
    assert abstained[0].to_producer()["text"] == ""
    assert "boxes_pt" not in abstained[0].to_producer()


def test_scanned_page_live_rapidocr(monkeypatch) -> None:
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    pdf = _make_scan_pdf("TOTAL 4250")
    doc = index_pdf(pdf, ocr_words=True)
    page = doc.get_page(1)
    assert page.mode == "scanned_or_broken"
    assert page.word_source == "ocr"
    assert any("4250" in w.text for w in page.words)


def test_grounder_decimal_dates_disambiguation_and_ambiguity() -> None:
    pdf = _make_native_pdf()
    doc = index_pdf(pdf, ocr_words=False)
    data = {
        "invoice_no": "INV-2026-01",
        "date": "2026-03-08",
        "items": [
            {"item": "Widget Alpha", "amount": Decimal("1234.50")},
            {"item": "Widget Beta", "amount": Decimal("99.95")},
        ],
    }
    links = ground_document(
        doc,
        data,
        [
            ["invoice_no", 1, 1, 1],
            ["date", 1, 2, 2],
            ["items[0]", 1, 4, 4],
            ["items[1]", 1, 5, 5],
        ],
    )
    by_path = {link.path: link for link in links}
    assert by_path[("invoice_no",)].boxes_pt is not None
    assert by_path[("date",)].boxes_pt is not None
    assert by_path[("items", 0, "amount")].boxes_pt is not None
    assert by_path[("items", 1, "amount")].boxes_pt is not None

    # Exact duplicate with no line anchor or sibling disambiguator must abstain honestly.
    dup_w1 = WordSpan(1, "10.00", (0.1, 0.2, 0.1, 0.04), (0.1, 0.2, 0.1, 0.04), True, "pdf")
    dup_w2 = WordSpan(2, "10.00", (0.1, 0.5, 0.1, 0.04), (0.1, 0.5, 0.1, 0.04), True, "pdf")
    dup_page = PageIndex(
        page=1,
        width_pt=400.0,
        height_pt=300.0,
        rotation=0,
        user_unit=1.0,
        mode="native_clean",
        word_source="pdf",
        words=(dup_w1, dup_w2),
        lines=(
            VisualLine(1, "10.00", dup_w1.bbox, (dup_w1,), 0),
            VisualLine(2, "10.00", dup_w2.bbox, (dup_w2,), 0),
        ),
        raster_coverage=0.0,
        tabular_line_ids=(),
        reading_order_text="10.00\n10.00",
    )
    fake_doc = object.__new__(DocumentIndex)
    fake_doc.pages = [dup_page]
    ambiguous = ground_document(fake_doc, {"amount": Decimal("10.00")}, [["amount", 1]])
    assert len(ambiguous) == 1
    assert ambiguous[0].boxes_pt is None
    assert ambiguous[0].abstention_reason == "ambiguous_duplicate"


def test_generated_pdfium_spaces_do_not_split_abutting_glyphs_and_bbox_is_font_metric() -> None:
    """Check glyph spacing and bounding boxes in the PDF text layer.
    individually positioned glyphs with 0 pt advance gap stay one word (ignoring PDFium IsGenerated spaces),
    a real 2.5 pt space splits words, and a single digit keeps font-metric bbox height >= tight ink_bbox height.
    """
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=200)
    _add_font(writer, page)
    # Approximate Helvetica 10 pt advance widths for individually placed glyphs.
    cmds: list[bytes] = [b"BT /F1 10 Tf\n"]
    x = 40.0
    for ch, adv in [
        ("1", 5.56), (",", 2.78), ("1", 5.56), ("6", 5.56), ("8", 5.56),
        (",", 2.78), ("6", 5.56), ("4", 5.56), ("9", 5.56),
    ]:
        cmds.append(b"1 0 0 1 %g 150 Tm (%s) Tj\n" % (x, _pdf_escape(ch)))
        x += adv
    x = 40.0
    for ch, adv in [
        ("M", 8.33), ("a", 5.56), ("g", 5.56), ("n", 5.56),
        ("o", 5.56), ("l", 2.22), ("i", 2.22), ("a", 5.56),
    ]:
        cmds.append(b"1 0 0 1 %g 120 Tm (%s) Tj\n" % (x, _pdf_escape(ch)))
        x += adv
    x += 3.0  # Real word space (> 0.16 * ~11 pt font height)
    for ch, adv in [("O", 7.78), ("i", 2.22), ("l", 2.22)]:
        cmds.append(b"1 0 0 1 %g 120 Tm (%s) Tj\n" % (x, _pdf_escape(ch)))
        x += adv
    cmds.append(b"1 0 0 1 40 90 Tm (0) Tj\n")
    cmds.append(b"ET\n")
    content = StreamObject()
    content._data = b"".join(cmds)
    page[NameObject("/Contents")] = writer._add_object(content)
    out = io.BytesIO()
    writer.write(out)

    doc = index_pdf(out.getvalue(), ocr_words=False)
    assert doc.error is None
    texts = [w.text for w in doc.get_page(1).words]
    assert "1,168,649" in texts, texts
    assert "Magnolia" in texts, texts
    assert "Oil" in texts, texts
    zero = next(w for w in doc.get_page(1).words if w.text == "0")
    assert zero.bbox[3] >= zero.ink_bbox[3]
    assert zero.bbox[2] >= zero.ink_bbox[2]


def test_multipage_cross_page_recovery_and_ambiguity_guard() -> None:
    writer = PdfWriter()
    pages_text = [
        ["HeaderPageOne", "SharedToken"],
        ["UniquePageTwo", "DupLater"],
        ["UniquePageThree", "DupLater"],
    ]
    for lines in pages_text:
        page = writer.add_blank_page(width=400, height=200)
        _add_font(writer, page)
        y = 160
        cmds = []
        for ln in lines:
            cmds.append(b"BT /F1 12 Tf 40 %d Td (%s) Tj ET\n" % (y, _pdf_escape(ln)))
            y -= 24
        content = StreamObject()
        content._data = b"".join(cmds)
        page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    doc = index_pdf(buf.getvalue(), ocr_words=False)

    # (a) Wrong page ref (page=1) uniquely recovers onto page 2 with exact boxes_pt.
    # (b) Ambiguous value present identically on pages 2 and 3 abstains conservatively.
    # (c) Value present on cited page 1 stays on page 1.
    links = ground_document(
        doc,
        {
            "from_p2": "UniquePageTwo",
            "dup": "DupLater",
            "on_p1": "SharedToken",
        },
        [
            ["from_p2", 1, 1, 1],
            ["dup", 1, 1, 1],
            ["on_p1", 1, 2, 2],
        ],
        window_pages=[1, 2, 3],
    )
    by_field = {lk.path[0]: lk for lk in links}
    assert by_field["from_p2"].page == 2
    assert by_field["from_p2"].boxes_pt is not None and by_field["from_p2"].support == "literal"
    assert by_field["dup"].page == 1
    assert by_field["dup"].boxes_pt is None and by_field["dup"].support == "supporting"
    assert by_field["on_p1"].page == 1
    assert by_field["on_p1"].boxes_pt is not None and by_field["on_p1"].support == "literal"


def test_round2_phase0_regressions_mixed_paint_cross_page_boolean_and_numeric_string() -> None:
    # 1. Mixed painted + invisible glyphs `(Invoice 123) Tj 3 Tr (456) Tj` must split and drop `456`.
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=200)
    _add_font(writer, page)
    content = StreamObject()
    content._data = b"BT /F1 12 Tf 40 150 Td (Invoice 123) Tj 3 Tr (456) Tj 0 Tr ET\n"
    page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    mixed_doc = index_pdf(buf.getvalue(), ocr_words=False)
    words_text = [w.text for w in mixed_doc.get_page(1).words]
    assert "123" in words_text
    assert not any("456" in t for t in words_text)
    assert not any("123456" in t for t in words_text)

    # 2. Blank page 1 + labeled unique `Invoice 123` on page 2 recovers across pages.
    #    Unrelated footer `Page 7` on page 2 for `rooms = 7` cited on page 1 must abstain.
    writer2 = PdfWriter()
    p1 = writer2.add_blank_page(width=400, height=200)
    _add_font(writer2, p1)
    p2 = writer2.add_blank_page(width=400, height=200)
    _add_font(writer2, p2)
    c2 = StreamObject()
    c2._data = b"".join(
        [
            _text_cmd(40, 160, "Invoice: INV-555"),
            _text_cmd(40, 40, "Page 7"),
            _text_cmd(40, 120, "Code: 7"),
        ]
    )
    p2[NameObject("/Contents")] = writer2._add_object(c2)
    buf2 = io.BytesIO()
    writer2.write(buf2)
    cp_doc = index_pdf(buf2.getvalue(), ocr_words=False)
    cp_links = ground_document(
        cp_doc,
        {"invoice": "INV-555", "rooms": 7, "code": "007"},
        [["invoice", 1], ["rooms", 1], ["code", 2]],
        window_pages=[1, 2],
        field_types={("invoice",): "string", ("rooms",): "integer", ("code",): "string"},
    )
    by_f = {lk.path[0]: lk for lk in cp_links}
    assert by_f["invoice"].page == 2 and by_f["invoice"].boxes_pt is not None
    assert by_f["rooms"].boxes_pt is None and by_f["rooms"].support == "supporting"
    # 3. Numeric-looking string code "007" with field_type="string" must NOT match printed "7".
    assert by_f["code"].boxes_pt is None and by_f["code"].support == "supporting"

    # 4. Boolean guard blocks unanchored page-wide fallback even when exact_range is supplied.
    writer3 = PdfWriter()
    p3 = writer3.add_blank_page(width=400, height=300)
    _add_font(writer3, p3)
    c3 = StreamObject()
    c3._data = b"".join(
        [
            _text_cmd(40, 260, "Header line"),
            _text_cmd(40, 230, "Line two"),
            _text_cmd(40, 200, "Line three"),
            _text_cmd(40, 170, "Line four"),
            _text_cmd(40, 140, "Line five"),
            _text_cmd(40, 110, "Line six"),
            _text_cmd(40, 80, "Answer was No for the garage"),
        ]
    )
    p3[NameObject("/Contents")] = writer3._add_object(c3)
    buf3 = io.BytesIO()
    writer3.write(buf3)
    bdoc = index_pdf(buf3.getvalue(), ocr_words=False)
    blinks = ground_document(bdoc, {"approved": False}, [["approved", 1, 1, 1]], window_pages=[1])
    assert blinks[0].boxes_pt is None and blinks[0].support == "supporting"


def test_round4_phase0_exact_copy_negate_and_render_scale_bounds() -> None:
    from kei_exp.kie.vision.ground import _parse_decimal

    # 1. Exact sign negation must not round under active Decimal context.
    tiny_neg = "-1.00000000000000000000000000001"
    parsed = _parse_decimal(tiny_neg)
    assert parsed is not None
    assert parsed != Decimal("-1")
    assert str(parsed) == tiny_neg

    # Printed -1.00000000000000000000000000001 must NOT ground target -1.
    writer = PdfWriter()
    page = writer.add_blank_page(width=500, height=200)
    _add_font(writer, page)
    content = StreamObject()
    content._data = _text_cmd(40, 140, f"Delta: {tiny_neg}")
    page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    doc = index_pdf(buf.getvalue(), ocr_words=False)
    links = ground_document(
        doc,
        {"delta": Decimal("-1")},
        [["delta", 1, 1, 1]],
        field_types={("delta",): "number"},
    )
    assert links[0].boxes_pt is None and links[0].support == "supporting"

    # 2. Render scale clamp honors both 16,384px max edge and 40M pixel cap without min-scale override.
    scale_big = page_index_mod._cap_render_scale(500_000.0, 500_000.0, 1.0)
    est_w = int(round(500_000.0 * scale_big))
    est_h = int(round(500_000.0 * scale_big))
    assert 1 <= est_w <= 16_384 and 1 <= est_h <= 16_384
    assert est_w * est_h <= 40_000_000

    # Extreme aspect ratio that cannot keep >= 1px short edge within 16,384px max edge fails cleanly.
    with pytest.raises(ValueError):
        page_index_mod._cap_render_scale(100_000.0, 1.0, 1.0)


def test_oversized_pdf_user_unit_is_capped_before_multiplication():
    scale = page_index_mod._cap_render_scale(600, 800, 1e307)
    assert 0 < scale <= (40_000_000 / (600 * 800)) ** 0.5


def test_type3_resource_walk_isolates_bad_siblings_and_handles_cycles():
    class Broken:
        def get_object(self):
            raise ValueError("unreadable font")

    fonts = {"bad": Broken(), "ok": {"/Subtype": "/Type3", "/BaseFont": "/Printed"}}
    root = {"/Font": fonts, "/XObject": {}}
    root["/XObject"]["cycle"] = {"/Subtype": "/Form", "/Resources": root}
    assert page_index_mod._collect_type3_fonts(root) == (True, frozenset({"Printed"}))
    assert page_index_mod._collect_type3_fonts({"/Font": {"bad": Broken()}}) == (True, frozenset())
    assert page_index_mod._collect_type3_fonts({}) == (False, frozenset())


def test_round5_render_cap_ceil_exact_boundary() -> None:
    import math

    # PDFium uses ceil() for bitmap pixel dimensions; 3035.7 pt @ 150 DPI must stay <= 6324x6324 = 39,992,976 px.
    scale = page_index_mod._cap_render_scale(3035.7, 3035.7, 150.0 / 72.0)
    ceil_w = math.ceil(3035.7 * scale)
    ceil_h = math.ceil(3035.7 * scale)
    assert 1 <= ceil_w <= 16_384 and 1 <= ceil_h <= 16_384
    assert ceil_w * ceil_h <= 40_000_000
    assert ceil_w <= 6324 and ceil_h <= 6324


def test_round6_phase0_long_index_snan_and_offset_cropbox_render() -> None:
    from kei_exp.kie.vision.reply import parse_field_path

    # 1. Overlong array index returns None instead of raising ValueError in int().
    assert parse_field_path("a[" + "9" * 4500 + "]") is None

    # 2. PDF text containing signaling NaN (`sNaN123`) abstains cleanly without InvalidOperation.
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=200)
    _add_font(writer, page)
    content = StreamObject()
    content._data = _text_cmd(40, 140, "Value: sNaN123")
    page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    snan_doc = index_pdf(buf.getvalue(), ocr_words=False)
    links = ground_document(snan_doc, {"value": Decimal("123")}, [["value", 1, 1, 1]], field_types={("value",): "number"})
    assert links[0].boxes_pt is None and links[0].support == "supporting"

    # 3. Real PDF with offset crop box renders cleanly using PDFium's float32 page.get_size().
    writer2 = PdfWriter()
    crop_page = writer2.add_blank_page(width=4000.0, height=6000.0)
    from pypdf.generic import ArrayObject, FloatObject
    crop_page[NameObject("/CropBox")] = ArrayObject(
        [
            FloatObject(534.0702),
            FloatObject(210.2099),
            FloatObject(534.0702 + 3358.3745),
            FloatObject(210.2099 + 5615.2222),
        ]
    )
    buf2 = io.BytesIO()
    writer2.write(buf2)
    crop_doc = index_pdf(buf2.getvalue(), ocr_words=False)
    _, width_px, height_px, _ = crop_doc.render_page(1, dpi=150, image_format="JPEG")
    assert 1 <= width_px <= 16_384 and 1 <= height_px <= 16_384
    assert width_px * height_px <= 40_000_000


def test_round7_phase0_pdfium_utf16_surrogates_and_rapidocr_ink_check() -> None:
    import numpy as np

    # 1. Valid supplementary Unicode (/ToUnicode <5A> <D83DDE00>) and lone surrogate (<5B> <D800>).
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
    uni_doc = index_pdf(buf.getvalue(), ocr_words=False)
    p = uni_doc.get_page(1)
    assert p.words
    assert all(w.text.encode("utf-8") for w in p.words)
    assert p.line_index_text().encode("utf-8")
    assert p.reading_order_text.encode("utf-8")
    assert any("😀" in w.text for w in p.words)
    assert "\ufffd" in p.reading_order_text
    emoji_links = ground_document(uni_doc, {"sym": "😀"}, [["sym", 1, 1, 1]], field_types={("sym",): "string"})
    assert emoji_links[0].boxes_pt is not None and emoji_links[0].support == "literal"

    # 2. RapidOCR words require finite positive confidence and local word-box contrast >= 40.
    response = (b'[["ZeroConf",20,60,80,80,1,0],["MissingConf",20,60,80,80,1,null],'
                b'["WordBox",20,60,80,80,2,0.95]]')
    fake_proc = type("Proc", (), {"stdout": response})()
    for bg in (255, 140):
        blank = np.full((120, 120), bg, dtype=np.uint8)
        with patch.object(page_index_mod.local_ocr.subprocess, "run", return_value=fake_proc):
            assert page_index_mod.read_page_words(blank) == ()

    # Dark-header white text, underlined text, grey-160 on white, and black on grey-140 paper ALL pass;
    # ZeroConf (conf=0) and MissingConf (empty conf) remain dropped.
    for bg, fg, underline in ((20, 230, False), (255, 20, True), (255, 160, False), (140, 20, False)):
        img = np.full((120, 120), bg, dtype=np.uint8)
        img[64:76, 22:78] = fg
        if underline:
            img[78:80, 20:80] = 0
            img[82:95, 20:80] = 40  # dark band nearby
        with patch.object(page_index_mod.local_ocr.subprocess, "run", return_value=fake_proc):
            got = page_index_mod.read_page_words(img)
        assert [w.text for w in got] == ["WordBox"]


def test_round8_scan_fixture_live_rapidocr_preserves_words_and_grounding(monkeypatch) -> None:
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    fixture = Path(__file__).parent / "fixtures" / "durable-replay" / "scan" / "source.pdf"
    doc = index_pdf(fixture, ocr_words=True)
    assert doc.error is None
    assert doc.num_pages == 3
    assert len(doc.get_page(1).words) >= 50
    assert len(doc.get_page(2).words) >= 65
    assert len(doc.get_page(3).words) >= 65
    links = ground_document(
        doc,
        {
            "reg": "River register 1",
            "arch": "Archive 1",
            "title": "Collection title: Riverton",
        },
        [["reg", 1], ["arch", 1], ["title", 1]],
        window_pages=[1, 2, 3],
        field_types={("reg",): "string", ("arch",): "string", ("title",): "string"},
    )
    by_field = {lk.path[0]: lk for lk in links}
    for name in ("reg", "arch", "title"):
        assert by_field[name].boxes_pt is not None, name
        assert by_field[name].support == "literal", name


def test_round10_separated_negative_signs_page_load_isolation_and_ocr_noise_contrast() -> None:
    import re
    import numpy as np
    from kei_exp.kie.vision.protocol import PageIndex, VisualLine, WordSpan

    def _pdf_with_pages(lines: list[str]) -> bytes:
        w = PdfWriter()
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        for label in lines:
            pg = w.add_blank_page(width=400, height=200)
            pg[NameObject("/Resources")] = DictionaryObject(
                {NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})}
            )
            esc = label.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            stream = StreamObject()
            stream._data = f"BT /F1 12 Tf 20 100 Td ({esc}) Tj ET\n".encode("ascii")
            pg[NameObject("/Contents")] = w._add_object(stream)
        b = io.BytesIO()
        w.write(b)
        return b.getvalue()

    # 1. Separated minus / Unicode minus / currency / accounting parens reject positive 100 and ground -100
    #    (with support="literal" only when matching reply.printed_matches / Desktop citations.ts:printed()).
    for text, expected_text, expected_support in (
        ("Balance - 100", "- 100", "literal"),
        ("Balance - $ 100", "- $ 100", "supporting"),
        ("Balance ( 100 )", "( 100 )", "supporting"),
        ("Balance ( $ 100 )", "( $ 100 )", "supporting"),
    ):
        doc = index_pdf(_pdf_with_pages([text]), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is None, text
        assert pos_links[0].support == "supporting", text
        neg_links = ground_document(doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert neg_links[0].boxes_pt is not None, text
        assert neg_links[0].text == expected_text, text
        assert neg_links[0].support == expected_support, text

    # Unicode minus U+2212 verified directly via synthetic WordSpans (Standard14 Helvetica omits U+2212 glyph).
    w_bal = WordSpan(0, "Balance", (0.1, 0.1, 0.15, 0.03), (0.1, 0.1, 0.15, 0.03), True, "pdf")
    w_min = WordSpan(1, "\u2212", (0.26, 0.1, 0.02, 0.03), (0.26, 0.1, 0.02, 0.03), True, "pdf")
    w_num = WordSpan(2, "100", (0.29, 0.1, 0.06, 0.03), (0.29, 0.1, 0.06, 0.03), True, "pdf")
    syn_page = PageIndex(
        page=1,
        width_pt=600.0,
        height_pt=800.0,
        rotation=0,
        user_unit=1.0,
        mode="native_clean",
        word_source="pdf",
        words=(w_bal, w_min, w_num),
        lines=(VisualLine(1, "Balance \u2212 100", (0.1, 0.1, 0.25, 0.03), (w_bal, w_min, w_num), 0),),
        raster_coverage=0.0,
        tabular_line_ids=(),
        reading_order_text="Balance \u2212 100",
    )

    class _SynDoc:
        num_pages = 1

        def get_page(self, _n: int) -> PageIndex:
            return syn_page

    pos_u = ground_document(_SynDoc(), {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
    neg_u = ground_document(_SynDoc(), {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
    assert pos_u[0].boxes_pt is None and pos_u[0].support == "supporting"
    assert neg_u[0].boxes_pt is not None and neg_u[0].support == "literal"

    # Cross-column table dash placeholder (gap 0.09, ratio 7.5x line height) must NOT block positive 100
    # or fuse with column-2 "100" for negative -100.
    w_dash_col1 = WordSpan(0, "-", (0.10, 0.20, 0.01, 0.012), (0.10, 0.20, 0.01, 0.012), True, "pdf")
    w_num_col2 = WordSpan(1, "100", (0.20, 0.20, 0.04, 0.012), (0.20, 0.20, 0.04, 0.012), True, "pdf")
    tbl_page = PageIndex(
        page=1,
        width_pt=600.0,
        height_pt=800.0,
        rotation=0,
        user_unit=1.0,
        mode="native_clean",
        word_source="pdf",
        words=(w_dash_col1, w_num_col2),
        lines=(VisualLine(1, "-   100", (0.10, 0.20, 0.14, 0.012), (w_dash_col1, w_num_col2), 1),),
        raster_coverage=0.0,
        tabular_line_ids=(1,),
        reading_order_text="- 100",
    )

    class _TblDoc:
        num_pages = 1

        def get_page(self, _n: int) -> PageIndex:
            return tbl_page

    tbl_pos = ground_document(_TblDoc(), {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
    tbl_neg = ground_document(_TblDoc(), {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
    assert tbl_pos[0].boxes_pt is not None and tbl_pos[0].support == "literal" and tbl_pos[0].text == "100"
    assert tbl_neg[0].boxes_pt is None and tbl_neg[0].support == "supporting"

    # 2. Real 3-page PDF with middle /Kids reference replaced by `0 0 R` preserves physical numbering & fails page 2 render.
    writer = PdfWriter()
    for label in ("One", "Two", "Three"):
        pg = writer.add_blank_page(width=200, height=200)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        pg[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
        stream = StreamObject()
        stream._data = f"BT /F1 12 Tf 20 100 Td (Page {label}) Tj ET\n".encode("ascii")
        pg[NameObject("/Contents")] = writer._add_object(stream)
    buf = io.BytesIO()
    writer.write(buf)
    raw_pdf = buf.getvalue()
    m_kids = re.search(rb"/Kids\s*\[\s*(\d+\s+0\s+R)\s+(\d+\s+0\s+R)\s+(\d+\s+0\s+R)\s*\]", raw_pdf)
    assert m_kids is not None
    null_mid = b"0 0 R".ljust(len(m_kids.group(2)), b" ")
    broken_pdf = raw_pdf[: m_kids.start(2)] + null_mid + raw_pdf[m_kids.end(2) :]
    doc_broken = index_pdf(broken_pdf, ocr_words=False)
    assert doc_broken.num_pages == 3
    assert doc_broken.error is None
    assert doc_broken.pages[0].page == 1 and doc_broken.pages[0].load_error is None
    assert doc_broken.pages[1].page == 2 and doc_broken.pages[1].load_error is not None
    assert doc_broken.pages[2].page == 3 and doc_broken.pages[2].load_error is None
    with pytest.raises(ValueError, match="page load failed"):
        doc_broken.render_page(2)

    # 3. OCR contrast threshold boundary: low-amplitude noise (sigma=5 clamped within <40 span) and faint grey-222
    #    are rejected; grey-170, white-on-dark, and underlined text pass.
    fake_proc = type("Proc", (), {"stdout": b'[["WordBox",20,60,80,80,1,0.95]]'})()
    rng = np.random.default_rng(42)
    low_noise = np.clip(245.0 + rng.normal(0.0, 5.0, (120, 120)), 230, 255).astype(np.uint8)
    faint_grey = np.full((120, 120), 255, dtype=np.uint8)
    faint_grey[64:76, 22:78] = 222  # contrast 33 < 40
    with patch.object(page_index_mod.local_ocr.subprocess, "run", return_value=fake_proc):
        assert page_index_mod.read_page_words(low_noise) == ()
        assert page_index_mod.read_page_words(faint_grey) == ()

    for bg, fg, underline in ((255, 170, False), (20, 230, False), (255, 20, True)):
        img = np.full((120, 120), bg, dtype=np.uint8)
        img[64:76, 22:78] = fg
        if underline:
            img[78:80, 20:80] = 0
        with patch.object(page_index_mod.local_ocr.subprocess, "run", return_value=fake_proc):
            got = page_index_mod.read_page_words(img)
        assert [w.text for w in got] == ["WordBox"]


def test_round11_trailing_currency_parens_landscape_table_and_wrapper_subsumption() -> None:
    # 1. Trailing currency / % inside accounting parentheses reject positive 100 and ground -100.
    for text in (
        "Balance ( 100 USD )",
        "Balance ( 100 $ )",
        "Balance ( 100 % )",
        "Balance ( 100 USD)",
    ):
        doc = index_pdf(_pdf_line(text), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is None, text
        assert pos_links[0].support == "supporting", text
        neg_links = ground_document(doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert neg_links[0].boxes_pt is not None, text
        assert neg_links[0].support == "supporting", text

    # 2. Minimal-span numeric subsumption avoids ambiguous_duplicate on $ - 100, - 100 USD, - 100 %.
    for text in ("Balance $ - 100", "Balance - 100 USD", "Balance - 100 %"):
        doc = index_pdf(_pdf_line(text), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is None, text
        neg_links = ground_document(doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert neg_links[0].boxes_pt is not None, text
        assert neg_links[0].text == "- 100", text
        assert neg_links[0].support == "literal", text

    # 3. Aspect-ratio-independent physical PDF-point adjacency across portrait, landscape, and wide pages.
    ops = (
        "BT /F1 12 Tf "
        "100 140 Td (Tax) Tj 42 0 Td (Balance) Tj "
        "-42 -20 Td (-) Tj 42 0 Td (100) Tj "
        "-42 -20 Td (22) Tj 42 0 Td (300) Tj "
        "ET\n"
    )
    for w_pt, h_pt in ((595, 842), (842, 595), (400, 200)):
        doc = index_pdf(_pdf_with_ops(w_pt, h_pt, ops), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 2, 2]], field_types={("bal",): "number"})
        neg_links = ground_document(doc, {"bal": -100}, [["bal", 1, 2, 2]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is not None and pos_links[0].text == "100" and pos_links[0].support == "literal", (w_pt, h_pt)
        assert neg_links[0].boxes_pt is None and neg_links[0].support == "supporting", (w_pt, h_pt)


def test_round12_rotated_upright_pages_double_neg_space_grouped_and_ascii_parity() -> None:
    from pypdf import PdfReader
    from kei_exp.kie.vision.reply import printed_matches

    def _rotate_upright(pdf_bytes: bytes, rot: int) -> bytes:
        if rot == 0:
            return pdf_bytes
        r = PdfReader(io.BytesIO(pdf_bytes))
        w = PdfWriter()
        for pg in r.pages:
            pg.rotate(rot)
            pg.transfer_rotation_to_content()
            pg.rotate((-rot) % 360)
            w.add_page(pg)
        b = io.BytesIO()
        w.write(b)
        return b.getvalue()

    def _rotate_display(pdf_bytes: bytes, rot: int) -> bytes:
        r = PdfReader(io.BytesIO(pdf_bytes))
        w = PdfWriter()
        for pg in r.pages:
            pg.rotate(rot)
            w.add_page(pg)
        b = io.BytesIO()
        w.write(b)
        return b.getvalue()

    # 1. Tracked article-small fixture rotated 90/180/270 (upright display) preserves word count & RIVERTON.
    fixture = Path(__file__).parent / "fixtures" / "durable-replay" / "article-small" / "source.pdf"
    base_bytes = fixture.read_bytes()
    base_doc = index_pdf(base_bytes, ocr_words=False)
    base_count = len(base_doc.get_page(1).words)
    assert any(w.text == "RIVERTON" for w in base_doc.get_page(1).words)
    for rot in (90, 180, 270):
        rot_doc = index_pdf(_rotate_upright(base_bytes, rot), ocr_words=False)
        rot_words = rot_doc.get_page(1).words
        assert abs(len(rot_words) - base_count) <= max(2, int(0.05 * base_count)), (rot, len(rot_words), base_count)
        assert any(w.text == "RIVERTON" for w in rot_words), rot
        assert all(w.upright for w in rot_words), rot

    # 2. Upright rotated PDF grounds Acme and 4100.25 as literal and abstains on unsupported items=1.
    bal_pdf = _pdf_with_ops(
        400, 200, "BT /F1 12 Tf 20 140 Td (Vendor: Acme) Tj 0 -20 Td (Balance 4100.25) Tj ET\n"
    )
    for rot in (0, 90, 180, 270):
        doc = index_pdf(_rotate_upright(bal_pdf, rot), ocr_words=False)
        links = ground_document(
            doc,
            {"vendor": "Acme", "balance": 4100.25, "items": 1},
            [["vendor", 1, 1, 1], ["balance", 1, 2, 2], ["items", 1, 2, 2]],
            field_types={("vendor",): "string", ("balance",): "number", ("items",): "integer"},
        )
        by_f = {lk.path[0]: lk for lk in links}
        assert by_f["vendor"].boxes_pt is not None and by_f["vendor"].support == "literal", rot
        assert by_f["balance"].boxes_pt is not None and by_f["balance"].support == "literal", rot
        assert by_f["items"].boxes_pt is None and by_f["items"].support == "supporting", rot

    # 3. Sideways/upside-down displayed text abstains on numeric grounding.
    side_pdf = _pdf_line("Balance ( 100 USD )")
    for rot in (90, 180, 270):
        doc = index_pdf(_rotate_display(side_pdf, rot), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is None, rot

    # 4. Double negative (-100) stays negative, never inverting to +100.
    for text in ("Balance (-100)", "Balance (-100 USD)", "Balance ( -100 USD )"):
        doc = index_pdf(_pdf_line(text), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        neg_links = ground_document(doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is None, text
        assert neg_links[0].boxes_pt is not None, text

    # 5. Nordic kr, % USD, and trailing accounting minus; date range 2020 - 2024 keeps 2020.
    for text in ("Balance ( 100 kr )", "Balance ( 100 % USD )", "Balance 100 -"):
        doc = index_pdf(_pdf_line(text), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is None, text

    range_doc = index_pdf(_pdf_line("Balance 2020 - 2024"), ocr_words=False)
    range_links = ground_document(range_doc, {"yr": 2020}, [["yr", 1, 1, 1]], field_types={("yr",): "integer"})
    assert range_links[0].boxes_pt is not None and range_links[0].text == "2020" and range_links[0].support == "literal"

    # 6. Space-grouped negative amounts reject partial +100 and +1100 and ground -1100; table row 22 | 300 stays distinct.
    for text in ("Balance ( 1 100 USD )", "Balance - 1 100 USD"):
        doc = index_pdf(_pdf_line(text), ocr_words=False)
        p100 = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        p1100 = ground_document(doc, {"bal": 1100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        n1100 = ground_document(doc, {"bal": -1100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert p100[0].boxes_pt is None, text
        assert p1100[0].boxes_pt is None, text
        assert n1100[0].boxes_pt is not None, text

    tbl_ops = (
        "BT /F1 12 Tf "
        "100 140 Td (Tax) Tj 42 0 Td (Balance) Tj "
        "-42 -20 Td (22) Tj 42 0 Td (300) Tj "
        "ET\n"
    )
    tbl_doc = index_pdf(_pdf_with_ops(595, 842, tbl_ops), ocr_words=False)
    tbl_links = ground_document(
        tbl_doc,
        {"tax": 22, "bal": 300},
        [["tax", 1, 2, 2], ["bal", 1, 2, 2]],
        field_types={("tax",): "number", ("bal",): "number"},
    )
    assert all(lk.boxes_pt is not None and lk.support == "literal" for lk in tbl_links)

    # 7. ASCII-only numeric regex parity with Desktop citations.ts:44.
    assert printed_matches(100, "\u0661\u0660\u0660") is False
    assert printed_matches(100, "100") is True


def test_round13_invisible_ocr_layered_split_parens_ranges_slanted_margin_and_stacked() -> None:
    from PIL import Image
    from pypdf.generic import ArrayObject, NumberObject
    from kei_exp.kie.vision.protocol import PageIndex, VisualLine, WordSpan

    # 1. White raster ocr_layered page with 22 visible rows + invisible `3 Tr` "Balance 999" over pure white drops 999.
    raster = Image.new("L", (400, 600), 255)
    img_stream = StreamObject()
    img_stream._data = raster.tobytes()
    img_stream[NameObject("/Type")] = NameObject("/XObject")
    img_stream[NameObject("/Subtype")] = NameObject("/Image")
    img_stream[NameObject("/Width")] = NumberObject(400)
    img_stream[NameObject("/Height")] = NumberObject(600)
    img_stream[NameObject("/ColorSpace")] = NameObject("/DeviceGray")
    img_stream[NameObject("/BitsPerComponent")] = NumberObject(8)

    w_ocr = PdfWriter()
    pg_ocr = w_ocr.add_blank_page(width=400, height=600)
    font_obj = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    pg_ocr[NameObject("/Resources")] = DictionaryObject(
        {
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_obj}),
            NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): w_ocr._add_object(img_stream)}),
        }
    )
    ops_lines = ["q 400 0 0 600 0 0 cm /Im1 Do Q", "BT /F1 12 Tf 0 Tr 0 0 0 rg"]
    for i in range(22):
        y = 560 - i * 20
        ops_lines.append(f"1 0 0 1 40 {y} Tm (VisibleRow{i}) Tj")
    ops_lines.append("3 Tr 1 0 0 1 40 80 Tm (Balance 999) Tj ET")
    cs = StreamObject()
    cs._data = "\n".join(ops_lines).encode("ascii")
    pg_ocr[NameObject("/Contents")] = w_ocr._add_object(cs)
    b_ocr = io.BytesIO()
    w_ocr.write(b_ocr)
    doc_ocr = index_pdf(b_ocr.getvalue(), ocr_words=True)
    p_ocr = doc_ocr.get_page(1)
    assert p_ocr.mode == "ocr_layered"
    assert p_ocr.word_source == "pdf"
    assert all(w.text != "999" for w in p_ocr.words)
    inv_links = ground_document(doc_ocr, {"bal": 999}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
    assert inv_links[0].boxes_pt is None

    # 2. Split accounting signs (-, (+, +1 100, and trailing punctuation 100 -.;
    for text in ("Balance (- 100 USD )", "Balance (+ 100 )", "Balance +1 100", "Balance 100 -."):
        doc = index_pdf(_pdf_line(text), ocr_words=False)
        pos_links = ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})
        assert pos_links[0].boxes_pt is None, text
    neg_split = ground_document(
        index_pdf(_pdf_line("Balance (- 100 USD )"), ocr_words=False),
        {"bal": -100},
        [["bal", 1, 1, 1]],
        field_types={("bal",): "number"},
    )
    assert neg_split[0].boxes_pt is not None
    neg_plus = ground_document(
        index_pdf(_pdf_line("Balance (+ 100 )"), ocr_words=False),
        {"bal": -100},
        [["bal", 1, 1, 1]],
        field_types={("bal",): "number"},
    )
    assert neg_plus[0].boxes_pt is None
    neg_trail = ground_document(
        index_pdf(_pdf_line("Balance 100 -"), ocr_words=False),
        {"bal": -100},
        [["bal", 1, 1, 1]],
        field_types={("bal",): "number"},
    )
    assert neg_trail[0].boxes_pt is None

    # 3. Range separator dash: both 2020 and 2024 ground literally; -2024 abstains.
    range_doc = index_pdf(_pdf_line("Balance 2020 - 2024"), ocr_words=False)
    r_2020 = ground_document(range_doc, {"yr": 2020}, [["yr", 1, 1, 1]], field_types={("yr",): "integer"})
    r_2024 = ground_document(range_doc, {"yr": 2024}, [["yr", 1, 1, 1]], field_types={("yr",): "integer"})
    r_neg = ground_document(range_doc, {"yr": -2024}, [["yr", 1, 1, 1]], field_types={("yr",): "integer"})
    assert r_2020[0].boxes_pt is not None and r_2020[0].text == "2020" and r_2020[0].support == "literal"
    assert r_2024[0].boxes_pt is not None and r_2024[0].text == "2024" and r_2024[0].support == "literal"
    assert r_neg[0].boxes_pt is None and r_neg[0].support == "supporting"

    # 4. Slanted italic shear (1 0 0.21 1, ~11.9 deg) snaps to 0 deg and keeps TJ word gaps.
    slant_ops = (
        "BT /F1 12 Tf 1 0 0.21 1 40 140 Tm [(Total)-500(Units)] TJ "
        "1 0 0.21 1 40 120 Tm [(12)-500(34)] TJ ET\n"
    )
    slant_doc = index_pdf(_pdf_with_ops(400, 200, slant_ops), ocr_words=False)
    slant_texts = {w.text for w in slant_doc.get_page(1).words}
    assert {"Total", "Units", "12", "34"} <= slant_texts
    assert ground_document(slant_doc, {"x": 1234}, [["x", 1, 2, 2]], field_types={("x",): "integer"})[0].boxes_pt is None

    # 5. Tall sideways margin stamp never merges horizontal body lines; vertically stacked numbers never fuse.
    body_ops = ["BT /F1 10 Tf"]
    for i in range(48):
        y = 740 - i * 13
        body_ops.append(f"1 0 0 1 80 {y} Tm (Row{i} {100 + i}) Tj")
    body_ops.append("/F1 20 Tf 0 1 -1 0 40 100 Tm (arXiv:2401.12345v1 [cs.CL] 22 Jan 2024) Tj ET")
    stamp_doc = index_pdf(_pdf_with_ops(612, 792, "\n".join(body_ops)), ocr_words=False)
    upright_lines = [ln for ln in stamp_doc.get_page(1).lines if all(w.upright for w in ln.words)]
    assert len(upright_lines) == 48

    w_a = WordSpan(0, "303", (0.20, 0.10, 0.04, 0.015), (0.20, 0.10, 0.04, 0.015), True, "pdf")
    w_b = WordSpan(1, "310", (0.20, 0.125, 0.04, 0.015), (0.20, 0.125, 0.04, 0.015), True, "pdf")
    w_c = WordSpan(2, "317", (0.20, 0.15, 0.04, 0.015), (0.20, 0.15, 0.04, 0.015), True, "pdf")
    stack_page = PageIndex(
        page=1,
        width_pt=600.0,
        height_pt=800.0,
        rotation=0,
        user_unit=1.0,
        mode="native_clean",
        word_source="pdf",
        words=(w_a, w_b, w_c),
        lines=(VisualLine(1, "303 310 317", (0.20, 0.10, 0.04, 0.065), (w_a, w_b, w_c), 0),),
        raster_coverage=0.0,
        tabular_line_ids=(),
        reading_order_text="303 310 317",
    )

    class _StackDoc:
        num_pages = 1

        def get_page(self, _n: int) -> PageIndex:
            return stack_page

    assert ground_document(_StackDoc(), {"v": 303310317}, [["v", 1, 1, 1]], field_types={("v",): "integer"})[0].boxes_pt is None


def test_round14_contrast_drift_shear_and_ranges() -> None:
    import pypdfium2 as pdfium
    from PIL import Image
    from pypdf import PdfWriter
    from pypdf.generic import DictionaryObject, NameObject, NumberObject, StreamObject

    # 1. Drifted ocr_layered `Balance - 100` preserves `-` (w.bbox contrast); ghost 3 Tr and occluded 0 Tr drop.
    for font_pt, drift_pt in ((9, 1.0), (12, -1.5)):
        vis_ops = ["BT /F1 %d Tf 0 Tr 0 0 0 rg" % font_pt]
        for i in range(22):
            vis_ops.append(f"1 0 0 1 40 {560 - i * 20} Tm (VisibleRow{i} Alpha Beta) Tj")
        vis_ops.append("1 0 0 1 40 90 Tm (Balance - 100) Tj ET")
        vis_pdf = _pdf_with_ops(400, 600, "\n".join(vis_ops))
        rdoc = pdfium.PdfDocument(vis_pdf)
        try:
            bitmap = rdoc[0].render(scale=300.0 / 72.0)
            pil_gray = bitmap.to_pil().convert("L")
            bitmap.close()
        finally:
            rdoc.close()

        img_stream = StreamObject()
        img_stream._data = pil_gray.tobytes()
        img_stream[NameObject("/Type")] = NameObject("/XObject")
        img_stream[NameObject("/Subtype")] = NameObject("/Image")
        img_stream[NameObject("/Width")] = NumberObject(pil_gray.width)
        img_stream[NameObject("/Height")] = NumberObject(pil_gray.height)
        img_stream[NameObject("/ColorSpace")] = NameObject("/DeviceGray")
        img_stream[NameObject("/BitsPerComponent")] = NumberObject(8)

        w_ocr = PdfWriter()
        pg_ocr = w_ocr.add_blank_page(width=400, height=600)
        font_obj = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        pg_ocr[NameObject("/Resources")] = DictionaryObject(
            {
                NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_obj}),
                NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): w_ocr._add_object(img_stream)}),
            }
        )
        # Painted `Secret 888` BEFORE the opaque full-page raster must be dropped; shifted 3 Tr `-` must stay;
        # unpainted `Ghost 999` over white raster must be dropped.
        ops_lines = [
            "BT /F1 12 Tf 0 Tr 0 0 0 rg 1 0 0 1 40 30 Tm (Secret 888) Tj ET",
            "q 400 0 0 600 0 0 cm /Im1 Do Q",
            f"BT /F1 {font_pt} Tf 3 Tr",
        ]
        for i in range(22):
            ops_lines.append(f"1 0 0 1 40 {560 - i * 20} Tm (VisibleRow{i} Alpha Beta) Tj")
        ops_lines.append(f"1 0 0 1 40 {90 + drift_pt:.2f} Tm (Balance - 100) Tj")
        ops_lines.append("1 0 0 1 40 55 Tm (Ghost 999) Tj ET")
        cs = StreamObject()
        cs._data = "\n".join(ops_lines).encode("ascii")
        pg_ocr[NameObject("/Contents")] = w_ocr._add_object(cs)
        b_ocr = io.BytesIO()
        w_ocr.write(b_ocr)
        doc_ocr = index_pdf(b_ocr.getvalue(), ocr_words=True)
        p_ocr = doc_ocr.get_page(1)
        assert p_ocr.mode == "ocr_layered" and p_ocr.word_source == "pdf"
        texts = {w.text for w in p_ocr.words}
        assert "-" in texts, (font_pt, drift_pt, texts)
        assert "999" not in texts and "888" not in texts, (font_pt, drift_pt, texts)
        bal_ln = next(ln.line_id for ln in p_ocr.lines if "Balance" in ln.text)
        assert ground_document(doc_ocr, {"b": 100}, [["b", 1, bal_ln, bal_ln]], field_types={("b",): "number"})[0].boxes_pt is None
        neg_lk = ground_document(doc_ocr, {"b": -100}, [["b", 1, bal_ln, bal_ln]], field_types={("b",): "number"})[0]
        assert neg_lk.boxes_pt is not None and neg_lk.support == "literal"

    # 2. Italic shear (1 0 0.21 1) TJ gaps: -250/-350/-500 split; -100 stays joined.
    for tj in (-250, -350, -500):
        s_doc = index_pdf(
            _pdf_with_ops(400, 200, f"BT /F1 12 Tf 1 0 0.21 1 40 140 Tm (Total) Tj 1 0 0.21 1 40 120 Tm [(12){tj}(34)] TJ ET\n"),
            ocr_words=False,
        )
        assert [w.text for w in s_doc.get_page(1).words] == ["Total", "12", "34"], tj
    j_doc = index_pdf(
        _pdf_with_ops(400, 200, "BT /F1 12 Tf 1 0 0.21 1 40 140 Tm (Total) Tj 1 0 0.21 1 40 120 Tm [(12)-100(34)] TJ ET\n"),
        ocr_words=False,
    )
    assert {w.text for w in j_doc.get_page(1).words} == {"Total", "1234"}

    # 3. Signed numbers, units, punctuation, and ranges (Codex & Claude R13 blockers).
    for txt in ("Balance ( + 100 )", "Balance 100 - .", "Balance 100 - USD"):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None, txt
        assert ground_document(doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None, txt

    usd_dot_doc = index_pdf(_pdf_line("Balance ( 100 USD. )"), ocr_words=False)
    assert ground_document(usd_dot_doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None
    usd_dot_neg = ground_document(usd_dot_doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0]
    assert usd_dot_neg.boxes_pt is not None and usd_dot_neg.support == "supporting"

    for txt, first_v, second_v in (
        ("Range 100 USD - 200 USD", 100, 200),
        ("Range 100 % - 200 %", 100, 200),
        ("Rate 10 % - 20 %", 10, 20),
    ):
        rdoc = index_pdf(_pdf_line(txt), ocr_words=False)
        f_lk = ground_document(rdoc, {"v": first_v}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0]
        s_lk = ground_document(rdoc, {"v": second_v}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0]
        n_lk = ground_document(rdoc, {"v": -second_v}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0]
        assert f_lk.boxes_pt is not None and f_lk.support == "literal", txt
        assert s_lk.boxes_pt is not None and s_lk.support == "literal", txt
        assert n_lk.boxes_pt is None, txt

    fy_doc = index_pdf(_pdf_line("FY2020 - 2024"), ocr_words=False)
    fy_pos = ground_document(fy_doc, {"y": 2024}, [["y", 1, 1, 1]], field_types={("y",): "integer"})[0]
    fy_neg = ground_document(fy_doc, {"y": -2024}, [["y", 1, 1, 1]], field_types={("y",): "integer"})[0]
    assert fy_pos.boxes_pt is not None and fy_pos.support == "literal"
    assert fy_neg.boxes_pt is None

    cur_neg_doc = index_pdf(_pdf_line("Balance USD - 100"), ocr_words=False)
    assert ground_document(cur_neg_doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None
    cur_neg = ground_document(cur_neg_doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0]
    assert cur_neg.boxes_pt is not None and cur_neg.support == "literal"


def test_round15_separated_unit_punct_and_strong_shear() -> None:
    from pypdf import PdfWriter
    from pypdf.generic import DictionaryObject, NameObject, StreamObject

    # 1. Separated period after unit token inside accounting parens and ranges.
    for txt in ("Balance ( 100 USD . )", "Balance ( 100 kr . )"):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None, txt
        neg = ground_document(doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0]
        assert neg.boxes_pt is not None and neg.support == "supporting", txt

    rate_doc = index_pdf(_pdf_line("Rate 100 kr . - 200 kr ."), ocr_words=False)
    assert ground_document(rate_doc, {"v": 100}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0].support == "literal"
    assert ground_document(rate_doc, {"v": 200}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0].support == "literal"
    assert ground_document(rate_doc, {"v": -200}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0].boxes_pt is None

    # 2. Sentence-ending period directly after a number must NOT turn `- 200` into a range.
    sent_doc = index_pdf(_pdf_line("Total 100 . - 200"), ocr_words=False)
    assert ground_document(sent_doc, {"v": 200}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0].boxes_pt is None
    sent_neg = ground_document(sent_doc, {"v": -200}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0]
    assert sent_neg.boxes_pt is not None and sent_neg.support == "literal"

    # 3. Stronger italic shear (+0.35 and -0.35) preserves exact baseline reading axis and splits TJ word gaps.
    for shear in ("0.35", "-0.35"):
        for tj in ("-500", "-250"):
            sh_doc = index_pdf(
                _pdf_with_ops(400, 200, f"BT /F1 12 Tf 1 0 {shear} 1 30 100 Tm (Total ) Tj [(12){tj}(34)] TJ ET\n"),
                ocr_words=False,
            )
            assert [w.text for w in sh_doc.get_page(1).words] == ["Total", "12", "34"], (shear, tj)
            assert ground_document(sh_doc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "integer"})[0].boxes_pt is None, (shear, tj)


def test_round16_punct_parens_decimal_spaces_rotations_and_neg_font() -> None:
    import math
    from pypdf import PdfWriter
    from pypdf.generic import DictionaryObject, NameObject, StreamObject

    # 1. Accounting parens with attached unit + separated punctuation or standalone punctuation.
    for txt in (
        "Balance ( 100kr . )",
        "Balance ( 100 . )",
        "Balance ( 100 , )",
        "Balance ( 100 USD , )",
        "Balance ( 100 USD ; )",
    ):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None, txt
        neg = ground_document(doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0]
        assert neg.boxes_pt is not None and neg.support == "supporting", txt

    trail_doc = index_pdf(_pdf_line("Balance 100 . -"), ocr_words=False)
    assert ground_document(trail_doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None
    assert ground_document(trail_doc, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None

    # 2. Attached unit before separated period in range dash (`100kr . - 200kr .`).
    kr_range_doc = index_pdf(_pdf_line("Rate 100kr . - 200kr ."), ocr_words=False)
    assert ground_document(kr_range_doc, {"v": 100}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0].boxes_pt is not None
    assert ground_document(kr_range_doc, {"v": 200}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0].boxes_pt is not None
    assert ground_document(kr_range_doc, {"v": -200}, [["v", 1, 1, 1]], field_types={("v",): "number"})[0].boxes_pt is None

    # 3. Spaced decimal separator after currency period (`kr . 100` must never match `0.1` or `-0.1`).
    kr_doc = index_pdf(_pdf_line("Balance kr . 100"), ocr_words=False)
    assert ground_document(kr_doc, {"bal": 0.1}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None
    assert ground_document(kr_doc, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].support == "literal"
    kr_par = index_pdf(_pdf_line("Balance ( kr . 100 )"), ocr_words=False)
    assert ground_document(kr_par, {"bal": -0.1}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None
    assert ground_document(kr_par, {"bal": 100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0].boxes_pt is None
    kr_par_neg = ground_document(kr_par, {"bal": -100}, [["bal", 1, 1, 1]], field_types={("bal",): "number"})[0]
    assert kr_par_neg.boxes_pt is not None and kr_par_neg.support == "supporting"

    # 4. Pure rotations (3/5/8 deg), rotated + sheared (-0.35), and high shear (1.5) split TJ word gaps.
    for deg, tj in ((3, -278), (5, -350), (8, -500)):
        c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
        rdoc = index_pdf(
            _pdf_with_ops(400, 400, f"BT /F1 12 Tf {c:.5f} {s:.5f} {-s:.5f} {c:.5f} 50 60 Tm (Total ) Tj [(12){tj}(34)] TJ ET\n"),
            ocr_words=False,
        )
        assert [w.text for w in rdoc.get_page(1).words] == ["Total", "12", "34"], (deg, tj)
        assert ground_document(rdoc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, (deg, tj)

    for tm, tj in (
        ("1 0.2 -0.55 0.93 150 150", -500),
        ("1 0.2 -0.55 0.93 150 150", -250),
        ("1 0 1.5 1 50 60", -250),
    ):
        mdoc = index_pdf(
            _pdf_with_ops(400, 400, f"BT /F1 12 Tf {tm} Tm (Total ) Tj [(12){tj}(34)] TJ ET\n"),
            ocr_words=False,
        )
        assert [w.text for w in mdoc.get_page(1).words] == ["Total", "12", "34"], (tm, tj)
        assert ground_document(mdoc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, (tm, tj)

    # 5. Negative font size with 180-deg flip keeps words unsplit and grounds literal.
    neg_fs_doc = index_pdf(
        _pdf_with_ops(400, 400, "BT /F1 -12 Tf -1 0 0 -1 150 150 Tm (Total 1234) Tj ET\n"),
        ocr_words=False,
    )
    assert [w.text for w in neg_fs_doc.get_page(1).words] == ["Total", "1234"]
    assert ground_document(neg_fs_doc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].support == "literal"


def test_round17_currency_decimal_and_affine_scaling() -> None:
    from pypdf import PdfWriter
    from pypdf.generic import DictionaryObject, NameObject, StreamObject

    # 1. Currency symbol / code before decimal point preserves decimal (`$.50 -> 0.5`, not `50`).
    for txt in ("Balance $.50", "Balance USD.50"):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"x": 50}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
        half = ground_document(doc, {"x": 0.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
        assert half.boxes_pt is not None and half.support == "supporting", txt

    par_doc = index_pdf(_pdf_line("Balance ( $.50 )"), ocr_words=False)
    for bad_v in (-50, 50, 0.5):
        assert ground_document(par_doc, {"x": bad_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, bad_v
    par_neg = ground_document(par_doc, {"x": -0.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert par_neg.boxes_pt is not None and par_neg.support == "supporting"

    # 2. Horizontal scaling (60 Tz / 200 Tz), general invertible matrix (1 0.5 -2 1), and 45 deg rotation.
    for ops, expected in (
        ("BT /F1 12 Tf 60 Tz 1 0 0 1 150 150 Tm (Total ) Tj [(12)-278(34)] TJ ET\n", ["Total", "12", "34"]),
        ("BT /F1 12 Tf 60 Tz 1 0 0 1 150 150 Tm (Total ) Tj [(12)-100(34)] TJ ET\n", ["Total", "1234"]),
        ("BT /F1 12 Tf 200 Tz 1 0 0 1 150 150 Tm (Total ) Tj [(12)-100(34)] TJ ET\n", ["Total", "1234"]),
        ("BT /F1 12 Tf 200 Tz 1 0 0 1 150 150 Tm (Total ) Tj [(12)-278(34)] TJ ET\n", ["Total", "12", "34"]),
        ("BT /F1 12 Tf 1 0.5 -2 1 150 150 Tm (Total ) Tj [(12)-500(34)] TJ ET\n", ["Total", "12", "34"]),
        ("BT /F1 12 Tf 1 0.5 -2 1 150 150 Tm (Total ) Tj [(12)-250(34)] TJ ET\n", ["Total", "12", "34"]),
        ("BT /F1 12 Tf 0.7071 0.7071 -0.7071 0.7071 150 150 Tm (Total ) Tj [(12)-278(34)] TJ ET\n", ["Total", "12", "34"]),
    ):
        adoc = index_pdf(_pdf_with_ops(400, 400, ops), ocr_words=False)
        assert [w.text for w in adoc.get_page(1).words] == expected, ops
        if expected == ["Total", "12", "34"]:
            assert ground_document(adoc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, ops


def test_round18_scale_invariant_affine_type3_kr_and_parens() -> None:
    import math
    from pypdf import PdfWriter
    from pypdf.generic import ArrayObject, DictionaryObject, FloatObject, NameObject, NumberObject, StreamObject

    def _pdf_type3(font_matrix: list[float], font_size: float, gap_pt: float) -> bytes:
        w = PdfWriter()
        glyph_names = ["/g1", "/g2", "/g3", "/g4"]
        char_procs = DictionaryObject()
        for gname in glyph_names:
            gs = StreamObject()
            gs._data = b"600 0 0 0 600 800 d1\n50 0 500 700 re f\n"
            char_procs[NameObject(gname)] = w._add_object(gs)
        tounicode = StreamObject()
        tounicode._data = (
            b"/CIDInit /ProcSet findresource begin\n"
            b"12 dict begin begincmap\n"
            b"/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
            b"/CMapName /TestUCS def /CMapType 2 def\n"
            b"1 begincodespacerange <31> <34> endcodespacerange\n"
            b"4 beginbfchar <31> <0031> <32> <0032> <33> <0033> <34> <0034> endbfchar\n"
            b"endcmap CMapName currentdict /CMap defineresource pop end end\n"
        )
        encoding = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Encoding"),
                NameObject("/Differences"): ArrayObject([NumberObject(49), *(NameObject(g) for g in glyph_names)]),
            }
        )
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type3"),
                NameObject("/FontBBox"): ArrayObject([NumberObject(0), NumberObject(0), NumberObject(600), NumberObject(800)]),
                NameObject("/FontMatrix"): ArrayObject([FloatObject(v) for v in font_matrix]),
                NameObject("/CharProcs"): char_procs,
                NameObject("/Encoding"): encoding,
                NameObject("/FirstChar"): NumberObject(49),
                NameObject("/LastChar"): NumberObject(52),
                NameObject("/Widths"): ArrayObject([NumberObject(600)] * 4),
                NameObject("/ToUnicode"): w._add_object(tounicode),
            }
        )
        pg = w.add_blank_page(width=400, height=200)
        pg[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): w._add_object(font)})}
        )
        tj_gap = -gap_pt * 1000.0 / font_size
        ops = (
            f"BT /F1 {font_size:g} Tf 1 0 0 1 50 100 Tm [(12){tj_gap:.2f}(34)] TJ "
            f"1 0 0 1 50 60 Tm (4321) Tj ET\n"
        )
        cs = StreamObject()
        cs._data = ops.encode("ascii")
        pg[NameObject("/Contents")] = w._add_object(cs)
        b = io.BytesIO()
        w.write(b)
        return b.getvalue()

    # 1. Scale-invariant 4x3 affine solver: tiny uniform scales match normal scale identically.
    small_cases = [
        "BT /F1 1200 Tf .0096 .0028 -.0028 .0096 150 150 Tm (Total ) Tj [(12)-500(34)] TJ ET\n",
    ]
    for scale in (0.01, 0.005, 0.001):
        c = math.cos(math.radians(8.0)) * scale
        s = math.sin(math.radians(8.0)) * scale
        fs = 12.0 / scale
        small_cases.append(
            f"BT /F1 {fs:g} Tf {c:.8f} {s:.8f} {-s:.8f} {c:.8f} 200 200 Tm (Total ) Tj [(12)-278(34)] TJ ET\n"
        )
    for ops in small_cases:
        adoc = index_pdf(_pdf_with_ops(400, 400, ops), ocr_words=False)
        assert [w.text for w in adoc.get_page(1).words] == ["Total", "12", "34"], ops
        assert ground_document(adoc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, ops

    # 2. Type3 FontMatrix guard derives em_x from tight glyph height and solved advance.
    t3_big = index_pdf(_pdf_type3([1.0, 0.0, 0.0, 1.0, 0.0, 0.0], 0.01, 0.6), ocr_words=False)
    assert [w.text for w in t3_big.get_page(1).words] == ["1234", "4321"]
    t3_big_lk = ground_document(t3_big, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert t3_big_lk.boxes_pt is not None and t3_big_lk.support == "literal"

    t3_small = index_pdf(_pdf_type3([0.0001, 0.0, 0.0, 0.0001, 0.0, 0.0], 120.0, 6.0), ocr_words=False)
    assert [w.text for w in t3_small.get_page(1).words] == ["12", "34", "4321"]
    assert ground_document(t3_small, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None

    # 3. `kr.` keeps its abbreviation period even directly before digits.
    kr100 = index_pdf(_pdf_line("Balance kr.100"), ocr_words=False)
    assert ground_document(kr100, {"x": 0.1}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    kr100_ok = ground_document(kr100, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert kr100_ok.boxes_pt is not None and kr100_ok.support == "supporting"

    kr1100 = index_pdf(_pdf_line("Balance kr.1 100"), ocr_words=False)
    assert ground_document(kr1100, {"x": 0.11}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    assert ground_document(kr1100, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    kr1100_ok = ground_document(kr1100, {"x": 1100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert kr1100_ok.boxes_pt is not None and kr1100_ok.support == "supporting"

    kr_neg = index_pdf(_pdf_line("Balance ( kr.100 )"), ocr_words=False)
    assert ground_document(kr_neg, {"x": -0.1}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    assert ground_document(kr_neg, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    kr_neg_ok = ground_document(kr_neg, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert kr_neg_ok.boxes_pt is not None and kr_neg_ok.support == "supporting"

    # 4. Accounting wrappers with combined signs, trailing minus, and repeated/leading punctuation.
    for txt in (
        "Balance ( +$ 100 )",
        "Balance ( $+ 100 )",
        "Balance ( 100 - )",
        "Balance ( 100 -)",
        "Balance ( 100 . . )",
        "Balance ( . 100 )",
    ):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
        assert ground_document(doc, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt

    for txt in ("Balance ( $.50 - )", "Balance ( $.50 -)"):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"x": 0.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
        assert ground_document(doc, {"x": -0.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt

    cu_doc = index_pdf(_pdf_line("Balance ( 100 , USD . )"), ocr_words=False)
    assert ground_document(cu_doc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    cu_neg = ground_document(cu_doc, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert cu_neg.boxes_pt is not None and cu_neg.support == "supporting"

    pr_doc = index_pdf(_pdf_line("Range ( 100 - 200 )"), ocr_words=False)
    p100 = ground_document(pr_doc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    p200 = ground_document(pr_doc, {"x": 200}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert p100.boxes_pt is not None and p100.support == "literal"
    assert p200.boxes_pt is not None and p200.support == "literal"
    assert ground_document(pr_doc, {"x": -200}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None


def test_round19_type3_fontbbox_mid_currency_kr_dot_space_group_and_plus() -> None:
    from pypdf import PdfWriter
    from pypdf.generic import ArrayObject, DictionaryObject, FloatObject, NameObject, NumberObject, StreamObject
    from kei_exp.kie.vision.ground import _parse_decimal

    def _pdf_type3(font_matrix: list[float], font_bbox: list[int], font_size: float, gap_pt: float) -> bytes:
        w = PdfWriter()
        glyph_names = ["/g1", "/g2", "/g3", "/g4"]
        char_procs = DictionaryObject()
        for gname in glyph_names:
            gs = StreamObject()
            gs._data = b"600 0 0 0 600 800 d1\n50 0 500 700 re f\n"
            char_procs[NameObject(gname)] = w._add_object(gs)
        tounicode = StreamObject()
        tounicode._data = (
            b"/CIDInit /ProcSet findresource begin\n"
            b"12 dict begin begincmap\n"
            b"/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
            b"/CMapName /TestUCS def /CMapType 2 def\n"
            b"1 begincodespacerange <31> <34> endcodespacerange\n"
            b"4 beginbfchar <31> <0031> <32> <0032> <33> <0033> <34> <0034> endbfchar\n"
            b"endcmap CMapName currentdict /CMap defineresource pop end end\n"
        )
        encoding = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Encoding"),
                NameObject("/Differences"): ArrayObject([NumberObject(49), *(NameObject(g) for g in glyph_names)]),
            }
        )
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type3"),
                NameObject("/FontBBox"): ArrayObject([NumberObject(v) for v in font_bbox]),
                NameObject("/FontMatrix"): ArrayObject([FloatObject(v) for v in font_matrix]),
                NameObject("/CharProcs"): char_procs,
                NameObject("/Encoding"): encoding,
                NameObject("/FirstChar"): NumberObject(49),
                NameObject("/LastChar"): NumberObject(52),
                NameObject("/Widths"): ArrayObject([NumberObject(600)] * 4),
                NameObject("/ToUnicode"): w._add_object(tounicode),
            }
        )
        pg = w.add_blank_page(width=400, height=200)
        pg[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): w._add_object(font)})}
        )
        tj_gap = -gap_pt * 1000.0 / font_size
        ops = (
            f"BT /F1 {font_size:g} Tf 1 0 0 1 50 100 Tm [(12){tj_gap:.2f}(34)] TJ "
            f"1 0 0 1 50 60 Tm (4321) Tj ET\n"
        )
        cs = StreamObject()
        cs._data = ops.encode("ascii")
        pg[NameObject("/Contents")] = w._add_object(cs)
        b = io.BytesIO()
        w.write(b)
        return b.getvalue()

    # 1. Type3 fallback uses solved advance w_adv, immune to oversized /FontBBox heights.
    for bbox in (
        [0, -200, 600, 800],
        [-1000, -2000, 2000, 2050],
        [-2000, -2000, 3000, 3000],
        [-5000, -5000, 9000, 9000],
    ):
        tdoc = index_pdf(_pdf_type3([0.001, 0.0, 0.0, 0.001, 0.0, 0.0], bbox, 12.0, 3.34), ocr_words=False)
        assert [w.text for w in tdoc.get_page(1).words] == ["12", "34", "4321"], bbox
        assert ground_document(tdoc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, bbox

    t3_nonstd = index_pdf(_pdf_type3([1.0, 0.0, 0.0, 1.0, 0.0, 0.0], [-500, -500, 1500, 1500], 0.012, 3.34), ocr_words=False)
    assert [w.text for w in t3_nonstd.get_page(1).words] == ["12", "34", "4321"]
    assert ground_document(t3_nonstd, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None

    # 2. Edge-only currency stripping rejects currency tokens between digits.
    for txt, bad_vals in (
        ("Balance 100kr.200", (100200,)),
        ("Balance 100kr.50", (10050, 100.5)),
        ("Balance 5kr.50", (550,)),
        ("Balance 1kr.500", (1500,)),
        ("Balance 100USD50", (10050,)),
    ):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        for bad_v in bad_vals:
            assert ground_document(doc, {"x": bad_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, (txt, bad_v)
    assert _parse_decimal("12\u20ac50") is None
    assert _parse_decimal("100kr.50") is None
    assert _parse_decimal("- - 100") is None

    # 3. `kr .100` and `kr .50` never ground the decimal fragment after bare `kr`.
    kr_d100 = index_pdf(_pdf_line("Balance kr .100"), ocr_words=False)
    assert ground_document(kr_d100, {"x": 0.1}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    kr_d100_ok = ground_document(kr_d100, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert kr_d100_ok.boxes_pt is not None and kr_d100_ok.support == "supporting"

    kr_d50 = index_pdf(_pdf_line("Balance kr .50"), ocr_words=False)
    assert ground_document(kr_d50, {"x": 0.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    kr_d50_ok = ground_document(kr_d50, {"x": 50}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert kr_d50_ok.boxes_pt is not None and kr_d50_ok.support == "supporting"

    kr_dp = index_pdf(_pdf_line("Balance ( kr .100 )"), ocr_words=False)
    for bad_v in (0.1, -0.1, 100):
        assert ground_document(kr_dp, {"x": bad_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, bad_v
    kr_dp_neg = ground_document(kr_dp, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert kr_dp_neg.boxes_pt is not None and kr_dp_neg.support == "supporting"

    # 4. Space-grouped number with trailing sign abstains on its constituent parts.
    sg_doc = index_pdf(_pdf_line("Balance 1 100.00-"), ocr_words=False)
    for bad_v in (1, 100, 1100, -1100):
        assert ground_document(sg_doc, {"x": bad_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, bad_v

    # 5. Right-side `+` in accounting parens abstains on both signs; `100 + 200` stays literal.
    for txt in ("Balance ( 100 + )", "Balance ( 100 +$ )", "Balance ( 100 USD + )"):
        pdoc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(pdoc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
        assert ground_document(pdoc, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
    sum_doc = index_pdf(_pdf_line("Balance 100 + 200"), ocr_words=False)
    assert ground_document(sum_doc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].support == "literal"
    assert ground_document(sum_doc, {"x": 200}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].support == "literal"

    # 6. Separated-unit-period range (`kr . 100 - kr . 200`) vs trailing minus (`100 - kr .`).
    kr_rng = index_pdf(_pdf_line("Balance kr . 100 - kr . 200"), ocr_words=False)
    assert ground_document(kr_rng, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].support == "literal"
    assert ground_document(kr_rng, {"x": 200}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].support == "literal"
    assert ground_document(kr_rng, {"x": -200}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None
    for txt in ("Balance 100 - kr .", "Balance ( 100 - kr . )"):
        tdoc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(tdoc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt


def test_round20_type3_all_scales_kr_group_double_sign_and_trailing_minus() -> None:
    from pypdf import PdfWriter
    from pypdf.generic import ArrayObject, DictionaryObject, FloatObject, NameObject, NumberObject, StreamObject

    def _pdf_type3(
        font_matrix: list[float],
        font_bbox: list[int],
        font_size: float,
        gap_pt: float,
        *,
        width_units: int = 600,
        base_font: str | None = None,
    ) -> bytes:
        w = PdfWriter()
        glyph_names = ["/g1", "/g2", "/g3", "/g4"]
        char_procs = DictionaryObject()
        for gname in glyph_names:
            gs = StreamObject()
            inner_w = max(20, width_units - 40)
            gs._data = f"{width_units} 0 0 0 {width_units} 800 d1\n20 0 {inner_w} 700 re f\n".encode("ascii")
            char_procs[NameObject(gname)] = w._add_object(gs)
        tounicode = StreamObject()
        tounicode._data = (
            b"/CIDInit /ProcSet findresource begin\n"
            b"12 dict begin begincmap\n"
            b"/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
            b"/CMapName /TestUCS def /CMapType 2 def\n"
            b"1 begincodespacerange <31> <34> endcodespacerange\n"
            b"4 beginbfchar <31> <0031> <32> <0032> <33> <0033> <34> <0034> endbfchar\n"
            b"endcmap CMapName currentdict /CMap defineresource pop end end\n"
        )
        encoding = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Encoding"),
                NameObject("/Differences"): ArrayObject([NumberObject(49), *(NameObject(g) for g in glyph_names)]),
            }
        )
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type3"),
                NameObject("/FontBBox"): ArrayObject([NumberObject(v) for v in font_bbox]),
                NameObject("/FontMatrix"): ArrayObject([FloatObject(v) for v in font_matrix]),
                NameObject("/CharProcs"): char_procs,
                NameObject("/Encoding"): encoding,
                NameObject("/FirstChar"): NumberObject(49),
                NameObject("/LastChar"): NumberObject(52),
                NameObject("/Widths"): ArrayObject([NumberObject(width_units)] * 4),
                NameObject("/ToUnicode"): w._add_object(tounicode),
            }
        )
        if base_font is not None:
            font[NameObject("/BaseFont")] = NameObject(base_font)
        pg = w.add_blank_page(width=400, height=200)
        pg[NameObject("/Resources")] = DictionaryObject(
            {NameObject("/Font"): DictionaryObject({NameObject("/F1"): w._add_object(font)})}
        )
        tj_gap = -gap_pt * 1000.0 / font_size
        ops = (
            f"BT /F1 {font_size:g} Tf 1 0 0 1 50 100 Tm [(12){tj_gap:.2f}(34)] TJ "
            f"1 0 0 1 50 60 Tm (4321) Tj ET\n"
        )
        cs = StreamObject()
        cs._data = ops.encode("ascii")
        pg[NameObject("/Contents")] = w._add_object(cs)
        b = io.BytesIO()
        w.write(b)
        return b.getvalue()

    # 1. Type3 pixel-identical scales all split identically regardless of /FontMatrix or /FontBBox.
    for scale, fs, gap in (
        (0.001, 12.0, 3.34),
        (0.0005, 24.0, 3.34),
        (0.0002, 60.0, 3.34),
        (0.0002, 60.0, 6.0),
        (0.0001, 120.0, 3.34),
        (1.0, 0.012, 3.34),
    ):
        tdoc = index_pdf(_pdf_type3([scale, 0.0, 0.0, scale, 0.0, 0.0], [0, -200, 600, 800], fs, gap), ocr_words=False)
        assert [w.text for w in tdoc.get_page(1).words] == ["12", "34", "4321"], (scale, fs, gap)
        assert ground_document(tdoc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None

    # Opposite Type3 scales stay joined at 1.0 pt gap and ground 1234 literal.
    for scale, fs in ((0.002, 6.0), (0.003, 4.0), (0.004, 3.0)):
        tdoc = index_pdf(_pdf_type3([scale, 0.0, 0.0, scale, 0.0, 0.0], [0, -200, 600, 800], fs, 1.0), ocr_words=False)
        assert [w.text for w in tdoc.get_page(1).words] == ["1234", "4321"], (scale, fs)
        lk = ground_document(tdoc, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
        assert lk.boxes_pt is not None and lk.support == "literal"

    # Narrow 250-unit Type3 glyph keeps TJ -100 (1.2 pt) joined and splits 3.34 pt.
    for scale, fs in ((0.001, 12.0), (0.0002, 60.0)):
        t_join = index_pdf(
            _pdf_type3([scale, 0.0, 0.0, scale, 0.0, 0.0], [0, -200, 600, 800], fs, 1.2, width_units=250),
            ocr_words=False,
        )
        assert [w.text for w in t_join.get_page(1).words] == ["1234", "4321"], (scale, fs)
        t_split = index_pdf(
            _pdf_type3([scale, 0.0, 0.0, scale, 0.0, 0.0], [0, -200, 600, 800], fs, 3.34, width_units=250),
            ocr_words=False,
        )
        assert [w.text for w in t_split.get_page(1).words] == ["12", "34", "4321"], (scale, fs)

    # Type3 with illegal /BaseFont is still detected and split identically.
    t_bf = index_pdf(
        _pdf_type3([0.0002, 0.0, 0.0, 0.0002, 0.0, 0.0], [0, -200, 600, 800], 60.0, 3.34, base_font="/FakeBase"),
        ocr_words=False,
    )
    assert [w.text for w in t_bf.get_page(1).words] == ["12", "34", "4321"]

    # 2. Space-grouped `kr .1 100`, `kr .1 100.00`, `( kr .1 100 )`, plus `$ .50` and `kr. .50`.
    for txt in ("Balance kr .1 100", "Balance kr .1 100.00"):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        for bad_v in (1, 0.1, 100):
            assert ground_document(doc, {"x": bad_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, (txt, bad_v)
        ok_lk = ground_document(doc, {"x": 1100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
        assert ok_lk.boxes_pt is not None and ok_lk.support == "supporting", txt

    doc_par = index_pdf(_pdf_line("Balance ( kr .1 100 )"), ocr_words=False)
    for bad_v in (1100, 100, 1, 0.1, -0.1):
        assert ground_document(doc_par, {"x": bad_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, bad_v
    neg_lk = ground_document(doc_par, {"x": -1100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
    assert neg_lk.boxes_pt is not None and neg_lk.support == "supporting"

    for txt in ("Balance $ .50", "Balance kr. .50"):
        hdoc = index_pdf(_pdf_line(txt), ocr_words=False)
        hlk = ground_document(hdoc, {"x": 0.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
        assert hlk.boxes_pt is not None, txt

    # 3. Double/contradictory leading signs, `- , .50`, trailing-minus before text, and `.-` paren token.
    for txt in (
        "Balance - - 100",
        "Balance + - 100",
        "Balance ( - - 100 )",
        "Balance - ( 100 )",
        "Balance + ( 100 )",
    ):
        ddoc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(ddoc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
        assert ground_document(ddoc, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt

    cm_doc = index_pdf(_pdf_line("Balance - , .50"), ocr_words=False)
    assert ground_document(cm_doc, {"x": -0.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None

    for txt in (
        "Balance 100 - kr . due",
        "Balance 100 - due",
        "Balance ( 100 kr .- )",
        "Balance ( 100 kr .-)",
    ):
        tdoc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(tdoc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt


def test_round21_type3_isolation_nested_forms_wrapper_matrix_and_mixed_decimals() -> None:
    from pypdf import PdfWriter
    from pypdf.generic import ArrayObject, DictionaryObject, FloatObject, NameObject, NumberObject, StreamObject
    from kei_exp.kie.vision.ground import _parse_decimal
    from kei_exp.kie.vision.page_index import _read_page_pdf_meta

    def _make_type3_font(w: PdfWriter, font_matrix: list[float], font_bbox: list[int], width_units: int = 600):
        glyph_names = ["/g1", "/g2", "/g3", "/g4"]
        char_procs = DictionaryObject()
        for gname in glyph_names:
            gs = StreamObject()
            inner_w = max(20, width_units - 40)
            gs._data = f"{width_units} 0 0 0 {width_units} 800 d1\n20 0 {inner_w} 700 re f\n".encode("ascii")
            char_procs[NameObject(gname)] = w._add_object(gs)
        tounicode = StreamObject()
        tounicode._data = (
            b"/CIDInit /ProcSet findresource begin\n"
            b"12 dict begin begincmap\n"
            b"/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
            b"/CMapName /TestUCS def /CMapType 2 def\n"
            b"1 begincodespacerange <31> <34> endcodespacerange\n"
            b"4 beginbfchar <31> <0031> <32> <0032> <33> <0033> <34> <0034> endbfchar\n"
            b"endcmap CMapName currentdict /CMap defineresource pop end end\n"
        )
        encoding = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Encoding"),
                NameObject("/Differences"): ArrayObject([NumberObject(49), *(NameObject(g) for g in glyph_names)]),
            }
        )
        return w._add_object(
            DictionaryObject(
                {
                    NameObject("/Type"): NameObject("/Font"),
                    NameObject("/Subtype"): NameObject("/Type3"),
                    NameObject("/FontBBox"): ArrayObject([NumberObject(v) for v in font_bbox]),
                    NameObject("/FontMatrix"): ArrayObject([FloatObject(v) for v in font_matrix]),
                    NameObject("/CharProcs"): char_procs,
                    NameObject("/Encoding"): encoding,
                    NameObject("/FirstChar"): NumberObject(49),
                    NameObject("/LastChar"): NumberObject(52),
                    NameObject("/Widths"): ArrayObject([NumberObject(width_units)] * 4),
                    NameObject("/ToUnicode"): w._add_object(tounicode),
                }
            )
        )

    # 1. Oversized Type3 /FontBBox keeps stacked rows separated instead of fusing them.
    w_rows = PdfWriter()
    pg_rows = w_rows.add_blank_page(width=400, height=200)
    f_rows = _make_type3_font(w_rows, [0.001, 0.0, 0.0, 0.001, 0.0, 0.0], [-500, -500, 1500, 1500])
    pg_rows[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): f_rows})})
    cs_rows = StreamObject()
    cs_rows._data = b"BT /F1 12 Tf 50 100 Td (1) Tj 10 -12 Td (234) Tj 140 -48 Td (4321) Tj ET\n"
    pg_rows[NameObject("/Contents")] = w_rows._add_object(cs_rows)
    b_rows = io.BytesIO()
    w_rows.write(b_rows)
    d_rows = index_pdf(b_rows.getvalue(), ocr_words=False)
    assert [ln.text for ln in d_rows.get_page(1).lines] == ["1", "234", "4321"]
    assert ground_document(d_rows, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None

    # 2. 10-level nested Form XObjects preserve Type3 detection.
    w_nest = PdfWriter()
    f_nest = _make_type3_font(w_nest, [0.0002, 0.0, 0.0, 0.0002, 0.0, 0.0], [0, -200, 600, 800])
    tj_gap = -3.34 * 1000.0 / 60.0
    leaf = StreamObject()
    leaf._data = f"BT /F1 60 Tf 1 0 0 1 50 100 Tm [(12){tj_gap:.2f}(34)] TJ 1 0 0 1 50 60 Tm (4321) Tj ET\n".encode("ascii")
    leaf[NameObject("/Type")] = NameObject("/XObject")
    leaf[NameObject("/Subtype")] = NameObject("/Form")
    leaf[NameObject("/BBox")] = ArrayObject([NumberObject(0), NumberObject(0), NumberObject(400), NumberObject(200)])
    leaf[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): f_nest})})
    cur_ref = w_nest._add_object(leaf)
    for _ in range(10):
        wrap = StreamObject()
        wrap._data = b"/Fm Do\n"
        wrap[NameObject("/Type")] = NameObject("/XObject")
        wrap[NameObject("/Subtype")] = NameObject("/Form")
        wrap[NameObject("/BBox")] = ArrayObject([NumberObject(0), NumberObject(0), NumberObject(400), NumberObject(200)])
        wrap[NameObject("/Resources")] = DictionaryObject({NameObject("/XObject"): DictionaryObject({NameObject("/Fm"): cur_ref})})
        cur_ref = w_nest._add_object(wrap)
    pg_nest = w_nest.add_blank_page(width=400, height=200)
    pg_nest[NameObject("/Resources")] = DictionaryObject({NameObject("/XObject"): DictionaryObject({NameObject("/Fm"): cur_ref})})
    cs_nest = StreamObject()
    cs_nest._data = b"/Fm Do\n"
    pg_nest[NameObject("/Contents")] = w_nest._add_object(cs_nest)
    b_nest = io.BytesIO()
    w_nest.write(b_nest)
    d_nest = index_pdf(b_nest.getvalue(), ocr_words=False)
    assert [w.text for w in d_nest.get_page(1).words] == ["12", "34", "4321"]
    assert ground_document(d_nest, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None

    # 3. Corrupt XObject stream on page 2 never disables page 1 /UserUnit or Type3 detection.
    w_cor = PdfWriter()
    pg1 = w_cor.add_blank_page(width=400, height=200)
    pg1[NameObject("/UserUnit")] = NumberObject(2)
    f_cor = _make_type3_font(w_cor, [0.0002, 0.0, 0.0, 0.0002, 0.0, 0.0], [0, -200, 600, 800])
    pg1[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): f_cor})})
    cs1 = StreamObject()
    cs1._data = f"BT /F1 60 Tf 1 0 0 1 50 100 Tm [(12){tj_gap:.2f}(34)] TJ 1 0 0 1 50 60 Tm (4321) Tj ET\n".encode("ascii")
    pg1[NameObject("/Contents")] = w_cor._add_object(cs1)
    pg2 = w_cor.add_blank_page(width=400, height=200)
    im = StreamObject()
    im._data = b"\x00\x00\x00"
    im[NameObject("/Type")] = NameObject("/XObject")
    im[NameObject("/Subtype")] = NameObject("/Image")
    im[NameObject("/Width")] = NumberObject(1)
    im[NameObject("/Height")] = NumberObject(1)
    im[NameObject("/ColorSpace")] = NameObject("/DeviceRGB")
    im[NameObject("/BitsPerComponent")] = NumberObject(8)
    pg2[NameObject("/Resources")] = DictionaryObject({NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): w_cor._add_object(im)})})
    b_cor = io.BytesIO()
    w_cor.write(b_cor)
    cor_bytes = b_cor.getvalue()
    pos_im = cor_bytes.rfind(b"endstream")
    assert pos_im > 0
    corrupted_im = cor_bytes[:pos_im] + b"endstrXam" + cor_bytes[pos_im + len(b"endstream") :]
    d_cor = index_pdf(corrupted_im, ocr_words=False)
    assert d_cor.get_page(1).user_unit == 2.0
    assert [w.text for w in d_cor.get_page(1).words] == ["12", "34", "4321"]
    assert ground_document(d_cor, {"x": 1234}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None

    # 4. Accounting wrappers touching units/signs (B2), contradictory signs (B3), trailing minus after negative, and prefix x suffix matrix.
    for txt, pos_v, neg_v in (
        ("$( 100 )", 100, -100),
        ("USD( 100 )", 100, -100),
        ("kr.( 100 )", 100, -100),
        ("( 100 )%", 100, -100),
        ("( 100 )USD", 100, -100),
        ("$ ( 100 )%", 100, -100),
        ("( 5.2 )%", 5.2, -5.2),
        ("$( 5.2 )%", 5.2, -5.2),
        ("$( 1 100 )", 1100, -1100),
    ):
        doc = index_pdf(_pdf_line(f"Balance {txt}"), ocr_words=False)
        assert ground_document(doc, {"x": pos_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
        neg_lk = ground_document(doc, {"x": neg_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0]
        assert neg_lk.boxes_pt is not None and neg_lk.support == "supporting", txt

    for txt in (
        "-( 100 )",
        "+( 100 )",
        "-$( 100 )",
        "+$( 100 )",
        "+ $ - 100",
        "+ USD - 100",
        "+ $-100",
        "- kr . - 100",
        "+ kr . - 100",
        "- , - 100",
        "+ , - 100",
        "+ ( - 100 )",
        "- ( - 100 )",
        "- 100 -",
        "-100 -",
        "( 100 ) -",
    ):
        doc = index_pdf(_pdf_line(f"Balance {txt}"), ocr_words=False)
        assert ground_document(doc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
        assert ground_document(doc, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt

    rng_neg = index_pdf(_pdf_line("Balance - 100 - 200"), ocr_words=False)
    assert ground_document(rng_neg, {"x": -100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is not None
    assert ground_document(rng_neg, {"x": 200}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is not None

    for pref in ("(", "$(", "USD(", "kr.(", "-(", "+(", "-$("):
        for suff in (")", ")%", ")USD", "kr.)", ".-)"):
            mdoc = index_pdf(_pdf_line(f"Balance {pref} 100 {suff}"), ocr_words=False)
            assert ground_document(mdoc, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, (pref, suff)

    # 5. Strict mixed-separator thousands grouping while preserving valid EU/US decimals and prose commas.
    assert _parse_decimal("1.2.3,45") is None
    assert _parse_decimal("1,2.50") is None
    for txt, bad_v in (("Balance 1.2.3,45", 123.45), ("Balance 1,2.50", 12.5)):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"x": bad_v}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is None, txt
    for txt in ("Balance 1.234,50", "Balance 1,234.50"):
        doc = index_pdf(_pdf_line(txt), ocr_words=False)
        assert ground_document(doc, {"x": 1234.5}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is not None, txt
    prose = index_pdf(_pdf_line("Total 100, tax 20"), ocr_words=False)
    assert ground_document(prose, {"x": 100}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is not None
    assert ground_document(prose, {"x": 20}, [["x", 1, 1, 1]], field_types={("x",): "number"})[0].boxes_pt is not None


@pytest.mark.parametrize("layout", ["paired", "reversed", "one_anchor", "crossed", "shifted", "single", "triple"])
def test_parallel_catalog_cards_require_two_consistent_printed_anchors(layout):
    """Two cards can repeat a list item at the same height. A single ID cannot assign its box."""
    words, lines = [], []
    for line, labels in enumerate([("Alpha", "Bravo"), ("Lyon", "Turin"), ("Oak", "Oak")], 1):
        if line == 3 and layout == "triple":
            labels = ("Oak", "Oak", "Oak")
        row = []
        for column, label in enumerate(labels):
            x = [0.1, 0.6, 0.85][column]
            if layout == "shifted" and line == 3 and column == 1:
                x = 0.4
            box = (x, line * 0.12, 0.08, 0.04)
            word = WordSpan(len(words), label, box, box, True, "ocr")
            words.append(word)
            row.append(word)
        lines.append(VisualLine(line, " ".join(labels), (0.1, line * 0.12, 0.8, 0.04), tuple(row), 1))
    doc = object.__new__(DocumentIndex)
    doc.pages = [PageIndex(1, 400, 300, 0, 1, "scanned_or_broken", "ocr", tuple(words), tuple(lines), 1, (), "")]
    records = [{"name": "Alpha", "place": "Lyon", "tags": ["Oak"]},
               {"name": "Bravo", "place": "Turin", "tags": ["Oak"]}]
    if layout == "reversed":
        records.reverse()
    if layout == "one_anchor":
        records[1]["place"] = None
    if layout == "crossed":
        records[0]["place"], records[1]["place"] = records[1]["place"], records[0]["place"]
    if layout == "single":
        records.pop()
    links = ground_document(doc, {"records": records}, window_pages=[1])
    items = [link for link in links if "tags" in link.path]
    assert len(items) == len(records)
    for link in items:
        if layout in {"paired", "reversed"}:
            assert link.support == "literal" and link.text == "Oak"
            assert link.boxes_pt[0][0] == (40 if records[link.path[1]]["name"] == "Alpha" else 240)
        else:
            assert link.boxes_pt is None and link.text == ""


@pytest.mark.parametrize("text", ["-- 100", "------- 100"])
def test_ascii_table_leaders_are_not_minus_signs(text):
    doc = index_pdf(_pdf_line("Total " + text), ocr_words=False)
    hit, = ground_document(doc, {"x": 100}, window_pages=[1])
    assert hit.boxes_pt and hit.text == "100" and hit.support == "literal"
    assert not ground_document(doc, {"x": -100}, window_pages=[1])[0].boxes_pt


@pytest.mark.parametrize("text", ["( JPY 100 )", "- US$ 100", "( CAD 100 )", "Loss( 100 )", "( 100 )*"])
def test_the_positive_part_of_an_accounting_loss_is_not_a_printing(text):
    doc = index_pdf(_pdf_line(text), ocr_words=False)
    assert not ground_document(doc, {"x": 100}, window_pages=[1])[0].boxes_pt
    if text.startswith(("( JPY", "- US$", "( CAD")):
        assert ground_document(doc, {"x": -100}, window_pages=[1])[0].boxes_pt


@pytest.mark.parametrize("text", ["+ $ + 100", "( - 100 + )"])
def test_conflicting_accounting_signs_cannot_verify_either_amount(text):
    doc = index_pdf(_pdf_line(text), ocr_words=False)
    for amount in (100, -100):
        assert not ground_document(doc, {"x": amount}, window_pages=[1])[0].boxes_pt


def test_a_short_native_page_keeps_its_printed_code_without_starting_ocr():
    with patch.object(page_index_mod, "read_page_words", side_effect=AssertionError("unexpected OCR")):
        doc = index_pdf(_pdf_line("Q7"))
    hit, = ground_document(doc, {"code": "Q7"}, window_pages=[1])
    assert hit.boxes_pt and hit.source == "pdf" and hit.text == "Q7"


@pytest.mark.parametrize("columns", [1, 2])
def test_wrapped_phrases_stay_within_the_cited_column(columns):
    rows = [("Annual research", "Foreign names"), ("summary for", "from other"), ("public use", "pages only")]
    cmds = b"".join(_text_cmd(20 + 200 * c, 170 - 20 * r, text)
                    for r, labels in enumerate(rows) for c, text in enumerate(labels[:columns]))
    doc = index_pdf(_pdf_with_ops(400, 200, cmds.decode("ascii")), ocr_words=False)

    def locate(phrase, last=3):
        hit, = ground_document(doc, {"title": phrase}, [["title", 1, 1, last]])
        return hit

    title = locate("research summary for public")
    assert title.text == "research summary for public" and title.line_span == (1, 3)
    assert len(title.boxes_pt) == 3 and all(box[2] < 200 for box in title.boxes_pt)
    assert not locate(title.text, 2).boxes_pt
    if columns == 2:
        assert not locate("research Foreign names").boxes_pt
        assert not locate("Foreign names summary for").boxes_pt
        other = locate("Foreign names from other pages")
        assert len(other.boxes_pt) == 3 and all(box[0] > 200 for box in other.boxes_pt)


def test_verbatim_boxes_are_all_or_nothing_at_the_64_line_limit():
    labels = [f"word{i}" for i in range(65)]
    commands = b"".join(_text_cmd(20, 1350 - i * 19, text) for i, text in enumerate(labels))
    doc = index_pdf(_pdf_with_ops(400, 1400, commands.decode("ascii")), ocr_words=False)
    for count in (64, 65):
        hit, = ground_document(doc, {"text": " ".join(labels[:count])}, [["text", 1, 1, count]])
        if count == 64:
            assert len(hit.boxes_pt) == 64 and hit.support == "literal"
        else:
            assert hit.boxes_pt is None and hit.text == ""


@pytest.mark.parametrize("background", [0, 0.4, 1])
@pytest.mark.parametrize("ocr", [False, True])
def test_only_final_visible_text_reaches_index_prompt_projection_and_grounding(background, ocr):
    from kei_exp.kie.vision.projection import project_page

    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=600)
    _add_font(writer, page)
    stream = StreamObject()
    content = _add_rgb_image(writer, page, Image.new("RGB", (4, 4), "white"), w=400, h=600*background) if background else b""
    # Include enough legible rows to register a full-page raster. An unrelated high-contrast
    # pattern over the original word, or one visible first letter, must not reveal that word.
    content += b"".join(_text_cmd(40, 570 - i*14, f"VisibleRow{i}") for i in range(24))
    content += (
        _text_cmd(40, 205, "Covered") + b"0 g 38 200 90 18 re f\n"
        b"q 1 g " + _text_cmd(40, 175, "White") + b"Q\n"
        b"q 10 5 5 5 re W n " + _text_cmd(40, 145, "Clipped") + b"Q\n"
        + _text_cmd(40, 115, "Blocked") + b"0 g 38 112 90 17 re f 1 g 38 119 90 3 re f\n"
        b"0 g " + _text_cmd(40, 85, "Partial") + b"52 81 70 17 re f\n"
        b"38 51 90 18 re f 1 g " + _text_cmd(40, 55, "Reverse") + b"0 g " + _text_cmd(40, 25, "Small", size=5)
    )
    stream.set_data(content)
    page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    with patch.object(page_index_mod, "read_page_words", side_effect=AssertionError("unexpected OCR")):
        doc = index_pdf(out.getvalue(), ocr_words=ocr)
    p = doc.pages[0]
    assert p.mode == {0: "native_clean", 0.4: "hybrid_raster", 1: "ocr_layered"}[background]
    assert {w.text for w in p.words} == {*(f"VisibleRow{i}" for i in range(24)), "Reverse", "Small"}
    for surface in (p.line_index_text(), p.reading_order_text, project_page(p, "test").markdown):
        assert "Reverse" in surface and "Small" in surface
        assert all(token not in surface for token in ("Covered", "White", "Clipped", "Blocked", "Partial"))
    link = ground_document(doc, {"x": "Covered"}, [["x", 1, 1, 1]], field_types={("x",): "string"})[0]
    assert link.boxes_pt is None and link.support != "literal"
    # Filtering must not change the PDF offered for the actual read.
    assert doc.render_page(1)[3] == index_pdf(out.getvalue(), ocr_words=False).render_page(1)[3]


@pytest.mark.parametrize("background,foreground", [(0, 1), (1, 0)])
def test_overprinting_cannot_supply_the_ink_of_an_occluded_object(background, foreground):
    pdf = _pdf_with_ops(300, 180, "BT /F1 14 Tf 40 95 Td (Before) Tj ET "
                        f"{background} g 38 90 170 20 re f {foreground} g BT /F1 14 Tf 40 95 Td (REDACTED) Tj ET")
    page = index_pdf(pdf, ocr_words=False).pages[0]
    assert page.reading_order_text == "REDACTED"
    assert "Before" not in page.line_index_text()


@pytest.mark.parametrize("fallback", [False, True])
def test_registered_ocr_does_not_reveal_words_under_a_solid_redaction(fallback):
    from kei_exp.kie.vision.projection import project_page

    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=600)
    _add_font(writer, page)
    stream = StreamObject()
    # Many legible tokens establish registration for the page. A loose font
    # rectangle still includes a white strip around the covered word.
    content = _add_rgb_image(writer, page, Image.new("RGB", (4, 4), "white"), w=400, h=600)
    content += b"".join(_text_cmd(40, 570 - i*15, f"SampleRow{i}") for i in range(24))
    content += _text_cmd(40, 125, "Masked", mode=3) + b"0 g 38 124 90 11 re f\n"
    content += _text_cmd(40, 95, "Partial", mode=3) + _text_cmd(40, 95, "Pa") + b"0 g 53 94 70 11 re f\n"
    content += _text_cmd(40, 65, "314", mode=3) + b"0 g 38 64 90 11 re f\n"
    stream.set_data(content)
    page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    with patch.object(page_index_mod, "read_page_words", side_effect=AssertionError("unexpected OCR")):
        doc = index_pdf(out.getvalue(), ocr_words=fallback)
    p = doc.pages[0]
    assert p.mode == "ocr_layered" and p.word_source == "pdf"
    assert "SampleRow21" in p.reading_order_text
    for surface in (p.line_index_text(), p.reading_order_text, project_page(p, "test").markdown):
        assert all(word not in surface for word in ("Masked", "Partial", "314"))
    assert not ground_document(doc, {"x": "Masked"}, [["x", 1]])[0].boxes_pt


def _check_filtered_pdf(pdf, *, fallback, kept, rejected):
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.vision.projection import project_page
    from kei_exp.kie.vision.prompt import build_extract_prompt

    schema = Schema.model_validate({"recordDescription": "Test", "schemaNodes": [
        {"id": "x", "name": "x", "type": "string"},
    ]})
    with patch.object(page_index_mod, "read_page_words", side_effect=AssertionError("unexpected OCR")):
        doc = index_pdf(pdf, ocr_words=fallback)
    page = doc.get_page(1)
    assert page.word_source == "pdf"
    _, prompt = build_extract_prompt(schema, doc, [1])
    for surface in (page.reading_order_text, page.line_index_text(), prompt, project_page(page, "test").markdown):
        assert all(token in surface for token in kept), surface
        assert not any(token in surface for token in rejected), surface
    for token in rejected:
        link = ground_document(doc, {"x": token}, [["x", 1]])[0]
        assert not link.boxes_pt and not link.text


def _registered_scan(visible, embedded, overlays):
    # Render a synthetic scan first so no painted text can supply the indexed words.
    import pypdfium2 as pdfium

    rows = b"".join(_text_cmd(40, 570 - i*15, f"SampleRow{i}") for i in range(24))
    with pdfium.PdfDocument(_pdf_with_ops(400, 600, (rows + visible).decode())) as source:
        bitmap = source[0].render(scale=3)
        scan = bitmap.to_pil().convert("RGB")
        bitmap.close()
    writer = PdfWriter()
    page = writer.add_blank_page(width=400, height=600)
    _add_font(writer, page)
    content = _add_rgb_image(writer, page, scan, w=400, h=600)
    content += (rows + embedded).replace(b"0 Tr", b"3 Tr") + overlays
    stream = StreamObject()
    stream.set_data(content)
    page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.mark.parametrize("fallback", [False, True])
@pytest.mark.parametrize("mask", [0, 1])
def test_middle_of_registered_word_covered_on_scan(mask, fallback):
    text = _text_cmd(40, 150, "MASKEDWORD", size=16) + _text_cmd(40, 110, "123456789", size=16)
    reverse = _text_cmd(40, 60, "BRIGHT", size=16)
    # Both ends remain readable on either side of the solid bar.
    pdf = _registered_scan(text + b"0 g 37 52 110 30 re f 1 g " + reverse, text + reverse,
                           f"{mask} g 70 145 38 24 re f 66 105 27 24 re f".encode())
    _check_filtered_pdf(pdf, fallback=fallback, kept=["SampleRow21", "BRIGHT"],
                        rejected=["MASKEDWORD", "123456789"])


@pytest.mark.parametrize("mask", [0, 1])
def test_mask_edges_do_not_supply_a_shifted_ocr_digit_or_punctuation(mask):
    # The invisible layer is one point to the right of the printed digits.
    digits = _text_cmd(40, 150, "123456789", size=16)
    signs = (_text_cmd(40, 120, "-100", size=16) + _text_cmd(40, 90, "12.34", size=16)
             + _text_cmd(40, 60, "$1234", size=16))
    overlays = f"{mask} g 75.4 145 9.3 24 re f 39 115 6.4 24 re f 57.8 85 4.5 24 re f 39 55 10 24 re f".encode()
    pdf = _registered_scan(digits + signs, _text_cmd(41, 150, "123456789", size=16) + signs, overlays)
    _check_filtered_pdf(pdf, fallback=False, kept=["SampleRow21"], rejected=["123456789", "-100", "12.34", "$1234"])


@pytest.mark.parametrize("reverse", [False, True])
def test_registered_ocr_keeps_narrow_printed_stems_and_visible_signs(reverse):
    text = _text_cmd(40, 135, "Invoice Illinois", size=6) + _text_cmd(40, 75, "-100 12.34 $1234", size=16)
    background = b"0 g 32 60 180 95 re f 1 g " if reverse else b""
    pdf = _registered_scan(background + text, text, b"")
    _check_filtered_pdf(pdf, fallback=True, kept=["Invoice", "Illinois", "-100", "12.34", "$1234"], rejected=[])


def test_graphics_painted_over_a_scan_cannot_supply_replacement_ink():
    digits = _text_cmd(40, 150, "123456789", size=16)
    # The patch and its white stripe have contrast along both axes.
    overlay = b"0 g 75 145 10 20 re f 1 g 77 153 6 3 re f"
    pdf = _registered_scan(digits, digits, overlay)
    _check_filtered_pdf(pdf, fallback=True, kept=["SampleRow21"], rejected=["123456789"])
    # The comparison render must never escape into the image supplied for inference.
    clean = _registered_scan(digits.replace(b"(123456789) Tj", b"[(1234) -556 (6789)] TJ"), b"", overlay)
    assert index_pdf(pdf, ocr_words=False).render_page(1)[3] == index_pdf(clean, ocr_words=False).render_page(1)[3]


@pytest.mark.parametrize("matrix", ["0.8660254 0.5 -0.5 0.8660254", "1 0 0.65 1"])
def test_neighbouring_ink_does_not_prove_a_covered_digit_in_slanted_text(matrix):
    ops = f"q {matrix} 50 55 cm BT /F1 16 Tf 0 0 Td (123456789) Tj ET 35.4 -4 9.3 20 re f Q "
    ops += f"q {matrix} 50 135 cm BT /F1 16 Tf 0 0 Td (987654321) Tj ET Q"
    _check_filtered_pdf(_pdf_with_ops(300, 240, ops), fallback=True, kept=["987654321"], rejected=["123456789"])


@pytest.mark.parametrize("mask", [0, 1])
def test_native_digit_edges_left_by_a_partial_mask_do_not_reveal_the_number(mask):
    # A thin band of every digit remains visible above and below the bar.
    ops = ("BT /F1 16 Tf 40 100 Td (123456789) Tj ET "
           f"{mask} g 35 101 95 9 re f "
           "0 g 35 140 160 50 re f 1 g BT /F1 16 Tf 40 145 Td (Invoice: 98765) Tj ET "
           "BT /F1 5 Tf 40.4 170.4 Td (ABCDEFGHIJKLMNOPQRSTUVWXYZ) Tj ET")
    _check_filtered_pdf(_pdf_with_ops(240, 200, ops), fallback=False,
                        kept=["Invoice:", "98765", "ABCDEFGHIJKLMNOPQRSTUVWXYZ"], rejected=["123456789"])


@pytest.mark.parametrize("fallback", [False, True])
def test_actual_text_never_supplies_printed_words(fallback):
    pdf = _pdf_with_ops(320, 200, """
        BT /F1 14 Tf 40 170 Td /Span << /ActualText (HIDDEN) >> BDC (PUBLIC) Tj EMC
        0 -30 Td /Span << /Actual#54ext (SUBSTITUTE) >> BDC /Other BMC (INK) Tj EMC EMC
        0 -30 Td /Span << /MCID 7 >> BDC (Ordinary) Tj EMC ET
        0 g 38 45 150 25 re f 1 g BT /F1 14 Tf 40 50 Td (Reverse) Tj ET
    """)
    _check_filtered_pdf(pdf, fallback=fallback, kept=["Ordinary", "Reverse"],
                        rejected=["HIDDEN", "SUBSTITUTE", "PUBLIC", "INK"])


def test_actual_text_on_named_property_and_enclosing_form():
    from pypdf.generic import TextStringObject

    writer = PdfWriter()
    page = writer.add_blank_page(width=320, height=200)
    _add_font(writer, page)
    resources = page["/Resources"]
    resources[NameObject("/Properties")] = DictionaryObject({
        NameObject("/Alias"): DictionaryObject({NameObject("/ActualText"): TextStringObject("INJECTED")}),
    })
    form = StreamObject()
    form[NameObject("/Subtype")] = NameObject("/Form")
    form[NameObject("/BBox")] = RectangleObject((0, 0, 320, 200))
    form[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): resources["/Font"]})
    form.set_data(_text_cmd(40, 100, "Enclosed"))
    resources[NameObject("/XObject")] = DictionaryObject({NameObject("/Fm"): writer._add_object(form)})
    stream = StreamObject()
    stream.set_data(b"/Span /Alias BDC " + _text_cmd(40, 140, "Original") +
                    b"EMC /Span /Alias BDC /Fm Do EMC\n" + _text_cmd(40, 60, "Unmarked"))
    page[NameObject("/Contents")] = writer._add_object(stream)
    out = io.BytesIO()
    writer.write(out)
    _check_filtered_pdf(out.getvalue(), fallback=False, kept=["Unmarked"],
                        rejected=["INJECTED", "Original", "Enclosed"])
