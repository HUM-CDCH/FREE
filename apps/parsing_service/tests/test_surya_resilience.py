"""Black-box acceptance & regression tests for R3: Surya OCR-2 per-page/region resilience
under strict fail-closed policy (inkless figure skip, padded/context retry, whole-page cut retry,
horizontal band splitting, and composition precedence)."""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pypdfium2 as pdfium
import pytest
from docling.datamodel.base_models import ConversionStatus
from docling_core.types.doc import (
    BoundingBox,
    CoordOrigin,
    DocItemLabel,
    DoclingDocument,
    ProvenanceItem,
    Size,
    TableData,
)
from PIL import Image, ImageDraw

from kei_exp.cut import CutError, _plan, artwork_crops
from kei_exp.geometry import CropTransform
from kei_exp.kie.stages import ocr
from kei_exp.pagefile import read_manifest, read_page
from kei_exp.pages import PdfPages
from kei_exp.regions import Region
from kei_exp.transcription import surya
from kei_exp.transcription.types import (
    TEXT_RULES,
    IncompleteConversionError,
    OcrRegion,
    PageRecord,
    RunParams,
    Transcription,
)
from tests.helpers.pdfs import text_pdf
from tests.test_hybrid import block as base_block, record as base_record
from tests.test_native import FILL, objects_pdf


def _surya_block(text: str, box: tuple[float, float, float, float], label: str = "Text") -> dict:
    x0, y0, x1, y1 = box
    blk = base_block(text, box, label=label)
    blk["polygon"] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
    return blk


def _surya_record(
    number: int,
    blocks: list[dict],
    *,
    image: Image.Image | None = None,
    incomplete: str | None = None,
    capped: bool = False,
    input_tokens: int = 10,
    output_tokens: int = 20,
    markdown: str | None = None,
    text: str | None = None,
) -> PageRecord:
    md = markdown if markdown is not None else "\n\n".join(b["html"].replace("<p>", "").replace("</p>", "") for b in blocks)
    txt = text if text is not None else md
    rec = base_record(number, blocks, image=image, incomplete=incomplete)
    return replace(
        rec,
        capped=capped,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        stats={
            "blocks": len(blocks),
            "errors": 0,
            "skipped": 0,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "capped": capped,
        },
        markdown=md,
        text=txt,
    )


def _blank_and_ink_pdf(tmp_path: Path) -> Path:
    """1-page PDF: white image at top (72,100,372,200), dark ink image at bottom (72,300,372,420)."""
    pdf = tmp_path / "blank-and-ink.pdf"
    objects_pdf(pdf, [[]])
    with pdfium.PdfDocument(str(pdf)) as doc:
        page = doc[0]
        white_bmp = pdfium.PdfBitmap.from_pil(Image.new("RGB", (100, 50), "white"))
        white_img = pdfium.PdfImage.new(doc)
        white_img.set_bitmap(white_bmp)
        white_img.set_matrix(pdfium.PdfMatrix(300, 0, 0, 100, 72, 642))  # top in TOPLEFT: 842-742=100..200
        page.insert_obj(white_img)

        dark_bmp = pdfium.PdfBitmap.from_pil(Image.new("RGB", (100, 50), "black"))
        dark_img = pdfium.PdfImage.new(doc)
        dark_img.set_bitmap(dark_bmp)
        dark_img.set_matrix(pdfium.PdfMatrix(300, 0, 0, 120, 72, 422))  # top in TOPLEFT: 300..420
        page.insert_obj(dark_img)
        page.gen_content()
        page.close()
        doc.save(pdf)
        white_bmp.close()
        dark_bmp.close()
    return pdf


def test_inkless_figure_skips_surya_while_hybrid_tables_and_ink_crops_do_not(tmp_path, monkeypatch):
    assert TEXT_RULES == {"native": 9, "hybrid": 6, "surya": 2}

    # 1) cut="auto" with an inkless figure (ink==0.0, white pixels >= 240) and an ink-bearing figure
    pdf = _blank_and_ink_pdf(tmp_path)
    monkeypatch.setattr(
        "kei_exp.kie.stages.ocr.cut_pages",
        lambda pages, numbers, dpi, **kw: iter([
            _plan(pages.page(1), 1, Region("figure", (72.0, 100.0, 372.0, 200.0), 0, 0.0), dpi),
            _plan(pages.page(1), 1, Region("figure", (72.0, 300.0, 372.0, 420.0), 1, 0.8), dpi),
        ]),
    )
    seen_surya_regions = []

    def fake_surya(request, crops, emit):
        seen_surya_regions.extend((pno, reg.kind, reg.bbox, reg.ink) for pno, reg, _ in crops)
        return Transcription({}, [
            _surya_record(n, [_surya_block("Dark figure text", (10, 10, 200, 40))], image=img)
            for n, (_, _, img) in enumerate(crops, 1)
        ])

    with monkeypatch.context() as m:
        m.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)
        exec_cut = ocr.resolve(RunParams(
            pdf=pdf, model="surya", cut="auto", crop_dpi=144,
            result_dir=tmp_path / "cut-result",
        ))
        md = ocr.run(exec_cut, lambda _: None)
    assert "Dark figure text" in md
    assert len(seen_surya_regions) == 1
    assert seen_surya_regions[0][2] == (72.0, 300.0, 372.0, 420.0)
    assert read_manifest(exec_cut.result_dir).status == "success"
    p1 = read_page(exec_cut.result_dir, 1, read_manifest(exec_cut.result_dir))
    assert len(p1.units[0].crops) == 2

    # 2) hybrid: blank artwork figure skips Surya's RecognitionPredictor, whereas unreadable Table
    #    (ordinal in tables) with ink==0.0 does NOT!
    hybrid_pdf = tmp_path / "hybrid-table-vs-blank-art.pdf"
    text_pdf(hybrid_pdf, [["Native header."]])
    with pdfium.PdfDocument(str(hybrid_pdf)) as doc:
        p = doc[0]
        bmp = pdfium.PdfBitmap.from_pil(Image.new("RGB", (100, 50), "white"))
        img = pdfium.PdfImage.new(doc)
        img.set_bitmap(bmp)
        img.set_matrix(pdfium.PdfMatrix(300, 0, 0, 150, 72, 300))  # TOPLEFT ~ (72, 392, 372, 542)
        p.insert_obj(img)
        p.gen_content()
        p.close()
        doc.save(hybrid_pdf)
        bmp.close()

    docling_doc = DoclingDocument(name="table-vs-art")
    docling_doc.add_page(page_no=1, size=Size(width=595, height=842))
    docling_doc.add_text(
        label=DocItemLabel.TEXT,
        text="Native header.",
        prov=ProvenanceItem(page_no=1, charspan=(0, 14),
                            bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)),
    )
    # Unreadable table over white region (ink == 0.0) — ordinal in tables MUST still go to Surya!
    docling_doc.add_table(
        data=TableData(num_rows=0, num_cols=0, table_cells=[]),
        prov=ProvenanceItem(page_no=1, charspan=(0, 0),
                            bbox=BoundingBox(l=72, t=140, r=272, b=240, coord_origin=CoordOrigin.TOPLEFT)),
    )
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *a, **kw: SimpleNamespace(
            document=docling_doc, pages=[SimpleNamespace(page_no=1)], errors=[], status=ConversionStatus.SUCCESS)))

    predictor_sizes: list[tuple[int, int]] = []

    def fake_predictor(images):
        predictor_sizes.extend(im.size for im in images)
        return [SimpleNamespace(blocks=[], model_dump=lambda mode="json": {"blocks": []}) for _ in images]

    monkeypatch.setattr("surya.recognition.RecognitionPredictor", lambda mgr: fake_predictor)
    monkeypatch.setattr("kei_exp.transcription.surya._InferenceManager", lambda *a, **kw: SimpleNamespace())
    exec_hybrid = ocr.resolve(RunParams(pdf=hybrid_pdf, model="surya", crop_dpi=144, result_dir=tmp_path / "hyb-res"))
    # Blank artwork figure (600x300 px at 144 dpi) is skipped; unreadable table (400x200 px at 144 dpi) is NOT skipped!
    with pytest.raises(IncompleteConversionError):
        ocr.run(exec_hybrid, lambda _: None)
    assert predictor_sizes == [(400, 200)]


@pytest.mark.parametrize("failure_kind", ["failed_text", "fallback"])
def test_padded_retry_updates_plans_and_crops_for_band_avoids_double_pad_text_and_fails_closed(
        tmp_path, monkeypatch, failure_kind):
    pdf = _blank_and_ink_pdf(tmp_path)
    # Use cut="auto" emitting a tight band (height < 80 pt, ink > 0) and a kind="text" crop.
    tight_band_bbox = (72.0, 300.0, 200.0, 320.0)
    monkeypatch.setattr(
        "kei_exp.kie.stages.ocr.cut_pages",
        lambda pages, numbers, dpi, **kw: iter([
            _plan(pages.page(1), 1, Region("band", tight_band_bbox, 0, 0.2), dpi),
        ]),
    )

    calls = []
    reason = (
        "page 1 (source page 1, region 0): empty recognition remains unresolved after an unreliable text-bearing generation"
        if failure_kind == "failed_text"
        else "page 1 (source page 1, region 0) came back empty after Surya rejected its full-page output and its layout request failed"
    )

    def retry_surya(request, crops, emit):
        calls.append((request, [(pno, reg, img.size) for pno, reg, img in crops]))
        if len(calls) == 1:
            return Transcription({}, [_surya_record(1, [], image=crops[0][2], incomplete=reason)])
        # Sub-call MUST receive sanitized Execution(ocr_regions=(), batch=None)
        assert request.ocr_regions == ()
        assert request.batch is None
        # Check padded size & shifted CropTransform origin!
        _, reg, img = crops[0]
        assert reg.transform is not None
        pad_px = round(24.0 / reg.transform.pt_per_px_x)
        orig_w = calls[0][1][0][2][0]
        orig_h = calls[0][1][0][2][1]
        assert img.size == (orig_w + 2 * pad_px, orig_h + 2 * pad_px)
        assert reg.transform.origin_x == pytest.approx(tight_band_bbox[0] - pad_px * reg.transform.pt_per_px_x)
        assert reg.transform.origin_y == pytest.approx(tight_band_bbox[1] - pad_px * reg.transform.pt_per_px_y)
        # Place a block at padded coordinates (pad_px, pad_px, pad_px + 50, pad_px + 20) -> maps back to tight_band_bbox origin!
        return Transcription({}, [
            _surya_record(
                1,
                [_surya_block("Recovered tight band", (pad_px, pad_px, pad_px + 50, pad_px + 20))],
                image=img,
            )
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", retry_surya)
    exec_band = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / f"band-{failure_kind}",
    ))
    md = ocr.run(exec_band, lambda _: None)
    assert "Recovered tight band" in md
    assert len(calls) == 2
    manifest = read_manifest(exec_band.result_dir)
    p1 = read_page(exec_band.result_dir, 1, manifest)
    seg = p1.segments[0]
    # Because plans[0] was updated with shifted origin, bbox_pt starts right at tight_band_bbox[0], tight_band_bbox[1]!
    assert seg.bbox_pt[0] == pytest.approx(tight_band_bbox[0], abs=0.5)
    assert seg.bbox_pt[1] == pytest.approx(tight_band_bbox[1], abs=0.5)

    # Verify kind="text" does NOT get double-padded, and persistent failure fails closed with IncompleteConversionError
    monkeypatch.setattr(
        "kei_exp.kie.stages.ocr.cut_pages",
        lambda pages, numbers, dpi, **kw: artwork_crops(pages, [(1, tight_band_bbox, 0, "text")], dpi),
    )
    text_calls = []

    def fail_text_surya(request, crops, emit):
        text_calls.append([(pno, reg.kind, img.size) for pno, reg, img in crops])
        return Transcription({}, [_surya_record(1, [], image=crops[0][2], incomplete=reason)])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fail_text_surya)
    exec_text = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / f"text-fail-{failure_kind}",
    ))
    with pytest.raises(IncompleteConversionError):
        ocr.run(exec_text, lambda _: None)
    assert read_manifest(exec_text.result_dir).status == "incomplete"
    if len(text_calls) == 2:
        assert text_calls[1][0][2] == text_calls[0][0][2]  # never double-padded


def test_whole_page_empty_read_cut_retry_remaps_coords_handles_cut_error_and_fails_closed(tmp_path, monkeypatch):
    # Page 1: native digital text. Page 2: dark scan covering two regions (< 90% page area).
    pdf = tmp_path / "hybrid-whole-page-retry.pdf"
    objects_pdf(pdf, [[("text", "Native page 1.", 72, 760, FILL)], []])
    with pdfium.PdfDocument(str(pdf)) as doc:
        p2 = doc[1]
        bmp = pdfium.PdfBitmap.from_pil(Image.new("RGB", (100, 100), "black"))
        for x, y_pdf, w, h in [(50, 500, 200, 250), (320, 500, 200, 250)]:
            im = pdfium.PdfImage.new(doc)
            im.set_bitmap(bmp)
            im.set_matrix(pdfium.PdfMatrix(w, 0, 0, h, x, y_pdf))
            p2.insert_obj(im)
        p2.gen_content()
        p2.close()
        doc.save(pdf)
        bmp.close()

    docling_doc = DoclingDocument(name="whole-page-retry")
    docling_doc.add_page(page_no=1, size=Size(width=595, height=842))
    docling_doc.add_text(
        label=DocItemLabel.TEXT, text="Native page 1.",
        prov=ProvenanceItem(page_no=1, charspan=(0, 14),
                            bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)),
    )
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *a, **kw: SimpleNamespace(
            document=docling_doc, pages=[SimpleNamespace(page_no=1)], errors=[], status=ConversionStatus.SUCCESS)))

    col1_box = (42.0, 84.0, 258.0, 350.0)
    col2_box = (312.0, 84.0, 528.0, 350.0)
    monkeypatch.setattr(
        ocr,
        "find_regions",
        lambda page, page_no, **kw: [
            Region("column", col1_box, 0, 0.5),
            Region("column", col2_box, 1, 0.5),
        ],
    )

    surya_calls = []

    def whole_then_subcrops(request, crops, emit):
        surya_calls.append((request, [(pno, reg.kind, reg.bbox, img.size) for pno, reg, img in crops]))
        if len(surya_calls) == 1:
            # Whole-page OCR returns empty / skipped picture block
            return Transcription({}, [_surya_record(1, [], image=crops[0][2], markdown="<!-- image -->", text="")])
        # Second call MUST have sanitized Execution(ocr_regions=(), batch=None)
        assert request.ocr_regions == ()
        assert request.batch is None
        assert len(crops) == 2
        return Transcription({}, [
            _surya_record(1, [_surya_block("Column 1 text", (20, 30, 180, 70))], image=crops[0][2], input_tokens=50, output_tokens=12),
            _surya_record(2, [_surya_block("Column 2 text", (20, 30, 180, 70))], image=crops[1][2], input_tokens=60, output_tokens=14),
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", whole_then_subcrops)
    debug_dir = tmp_path / "debug-cut-success"
    exec_ok = ocr.resolve(RunParams(
        pdf=pdf, model="surya", crop_dpi=144,
        result_dir=tmp_path / "res-ok", debug_dir=debug_dir,
    ))
    md = ocr.run(exec_ok, lambda _: None)
    assert "Column 1 text" in md and "Column 2 text" in md
    assert len(surya_calls) == 2
    manifest = read_manifest(exec_ok.result_dir)
    p2_out = read_page(exec_ok.result_dir, 2, manifest)
    # Remapped coordinates must land inside col1_box and col2_box in PDF points!
    seg1, seg2 = p2_out.segments
    assert col1_box[0] <= seg1.bbox_pt[0] < seg1.bbox_pt[2] <= col1_box[2]
    assert col1_box[1] <= seg1.bbox_pt[1] < seg1.bbox_pt[3] <= col1_box[3]
    assert col2_box[0] <= seg2.bbox_pt[0] < seg2.bbox_pt[2] <= col2_box[2]
    assert col2_box[1] <= seg2.bbox_pt[1] < seg2.bbox_pt[3] <= col2_box[3]

    # Case B: Degenerate single kind="page" >= 90% skips duplicate Surya call and fails closed
    monkeypatch.setattr(
        ocr,
        "find_regions",
        lambda page, page_no, **kw: [Region("page", (0.0, 0.0, 595.0, 842.0), 0, 1.0)],
    )
    degen_calls = []
    monkeypatch.setattr(
        ocr.TRANSCRIBERS["surya"],
        "transcribe",
        lambda req, crops, emit: degen_calls.append(len(crops)) or Transcription({}, [
            _surya_record(1, [], image=crops[0][2], markdown="", text="")
        ]),
    )
    exec_degen = ocr.resolve(RunParams(pdf=pdf, model="surya", crop_dpi=144, result_dir=tmp_path / "res-degen"))
    with pytest.raises(IncompleteConversionError, match="whole-page OCR crop 1 returned no text"):
        ocr.run(exec_degen, lambda _: None)
    assert degen_calls == [1]

    # Case C: CutError during find_regions still runs debug.write before raising IncompleteConversionError!
    monkeypatch.setattr(
        ocr,
        "find_regions",
        lambda *a, **kw: (_ for _ in ()).throw(CutError("dark border layout failure")),
    )
    debug_err_dir = tmp_path / "debug-cut-err"
    exec_cut_err = ocr.resolve(RunParams(
        pdf=pdf, model="surya", crop_dpi=144,
        result_dir=tmp_path / "res-cuterr", debug_dir=debug_err_dir,
    ))
    with pytest.raises(IncompleteConversionError, match="whole-page OCR crop 1 returned no text"):
        ocr.run(exec_cut_err, lambda _: None)
    assert any(debug_err_dir.iterdir())


def _dense_grid_or_banded_pdf(tmp_path: Path, *, bordered_grid: bool) -> Path:
    """Create a 1-page PDF with a dense 500x400 pt image block (either blank-gap banded or bordered grid)."""
    pdf = tmp_path / ("grid.pdf" if bordered_grid else "banded.pdf")
    objects_pdf(pdf, [[]])
    w_px, h_px = 500, 400
    img = Image.new("L", (w_px, h_px), 255)
    draw = ImageDraw.Draw(img)
    if bordered_grid:
        # Continuous vertical column rules across all rows -> no row has row_ink <= 0.005!
        for vx in (10, 160, 320, 490):
            draw.line([(vx, 0), (vx, h_px - 1)], fill=0, width=3)
        # Thick horizontal text bands with clean low-ink troughs between them inside [0.35, 0.65] (y=140..260)
        for y0, y1 in [(20, 80), (100, 165), (195, 255), (275, 360)]:
            draw.rectangle([20, y0, 480, y1], fill=0)
    else:
        # Two dense horizontal bands separated by a clean blank white gap around y=170..230
        draw.rectangle([20, 20, 480, 160], fill=0)
        draw.rectangle([20, 240, 480, 380], fill=0)

    with pdfium.PdfDocument(str(pdf)) as doc:
        page = doc[0]
        bmp = pdfium.PdfBitmap.from_pil(img.convert("RGB"))
        pimg = pdfium.PdfImage.new(doc)
        pimg.set_bitmap(bmp)
        # In PDF bottom-up coords, place at (50, 392) with size 500x400 -> TOPLEFT bbox (50, 50, 550, 450)
        pimg.set_matrix(pdfium.PdfMatrix(500, 0, 0, 400, 50, 392))
        page.insert_obj(pimg)
        page.gen_content()
        page.close()
        doc.save(pdf)
        bmp.close()
    return pdf


@pytest.mark.parametrize("bordered_grid", [False, True], ids=["blank-gap", "bordered-grid-trough"])
def test_horizontal_band_split_handles_blank_gap_and_bordered_grid_with_sanitized_execution(
        tmp_path, monkeypatch, bordered_grid):
    pdf = _dense_grid_or_banded_pdf(tmp_path, bordered_grid=bordered_grid)
    dense_bbox = (50.0, 50.0, 550.0, 450.0)
    monkeypatch.setattr(
        "kei_exp.kie.stages.ocr.cut_pages",
        lambda pages, numbers, dpi, **kw: iter([
            _plan(pages.page(1), 1, Region("figure", dense_bbox, 0, 0.7), dpi),
        ]),
    )

    seen_calls = []

    def split_surya(request, crops, emit):
        seen_calls.append((request, [(reg.kind, reg.bbox, img.size) for _, reg, img in crops]))
        if len(seen_calls) == 1:
            return Transcription({}, [
                _surya_record(
                    1, [], image=crops[0][2], capped=True,
                    incomplete="page 1 (source page 1, region 0) stopped at its block request's 5280-token estimate",
                    input_tokens=500, output_tokens=5280,
                )
            ])
        assert request.ocr_regions == ()
        assert request.batch is None
        assert len(crops) == 2
        if bordered_grid:
            # Top slice height in 72-dpi coords should land in the clean trough between 165 and 195!
            top_pt = crops[0][2].height * crops[0][1].transform.pt_per_px_y
            assert 164.0 <= top_pt <= 196.0, f"split landed mid-text-row at {top_pt} pt"
        return Transcription({}, [
            _surya_record(
                n, [_surya_block(f"Slice {n}", (20, 10, img.width - 20, 30))],
                image=img, input_tokens=100, output_tokens=40,
            )
            for n, (_, _, img) in enumerate(crops, 1)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", split_surya)
    exec_run = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / f"split-{'grid' if bordered_grid else 'gap'}",
    ))
    md = ocr.run(exec_run, lambda _: None)
    assert "Slice 1" in md and "Slice 2" in md
    assert len(seen_calls) == 2
    p1 = read_page(exec_run.result_dir, 1, read_manifest(exec_run.result_dir))
    assert [s.text for s in p1.segments] == ["Slice 1", "Slice 2"]
    # Second slice's segment must be positioned vertically BELOW the first slice's segment!
    assert p1.segments[1].bbox_pt[1] > p1.segments[0].bbox_pt[3]


def test_horizontal_band_split_recursive_depth3_and_fail_closed_at_max_depth(tmp_path, monkeypatch):
    pdf = _dense_grid_or_banded_pdf(tmp_path, bordered_grid=False)
    dense_bbox = (50.0, 50.0, 550.0, 610.0)
    monkeypatch.setattr(
        "kei_exp.kie.stages.ocr.cut_pages",
        lambda pages, numbers, dpi, **kw: iter([
            _plan(pages.page(1), 1, Region("figure", dense_bbox, 0, 0.7), dpi),
        ]),
    )

    # 1) Recursive depth 3 (max 8 bands) succeeds when depth-1 and depth-2 slices stay capped and depth-3 slices succeed
    depth_calls = 0

    def depth3_success(request, crops, emit):
        nonlocal depth_calls
        depth_calls += 1
        # Call 1 (root, 560pt): capped=True
        if depth_calls == 1:
            return Transcription({}, [
                _surya_record(1, [], image=crops[0][2], capped=True, incomplete="root stopped at cap")
            ])
        # Call 2 (depth 0 split -> ~280pt halves): half 1 capped, half 2 succeeds
        if depth_calls == 2:
            assert len(crops) == 2
            return Transcription({}, [
                _surya_record(1, [], image=crops[0][2], capped=True, incomplete="half 1 stopped at cap"),
                _surya_record(2, [_surya_block("Band bottom", (10, 5, crops[1][2].width - 10, 25))], image=crops[1][2]),
            ])
        # Call 3 (depth 1 split -> ~140pt quarters): quarter 1 capped, quarter 2 succeeds
        if depth_calls == 3:
            assert len(crops) == 2
            return Transcription({}, [
                _surya_record(1, [], image=crops[0][2], capped=True, incomplete="quarter 1 stopped at cap"),
                _surya_record(2, [_surya_block("Band mid", (10, 5, crops[1][2].width - 10, 25))], image=crops[1][2]),
            ])
        # Call 4 (depth 2 split -> ~70pt eighths): both succeed!
        assert len(crops) == 2
        return Transcription({}, [
            _surya_record(n, [_surya_block(f"Band top-{n}", (10, 5, img.width - 10, 25))], image=img)
            for n, (_, _, img) in enumerate(crops, 1)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", depth3_success)
    exec_d3 = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / "depth3-ok",
    ))
    md = ocr.run(exec_d3, lambda _: None)
    assert all(b in md for b in ("Band top-1", "Band top-2", "Band mid", "Band bottom"))
    assert depth_calls == 4

    # 2) Depth-3 leaf remaining capped MUST fail closed with IncompleteConversionError!
    def depth3_still_capped(request, crops, emit):
        return Transcription({}, [
            _surya_record(n, [], image=img, capped=True, incomplete="still capped at max depth")
            for n, (_, _, img) in enumerate(crops, 1)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", depth3_still_capped)
    exec_fail = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / "depth3-fail",
    ))
    with pytest.raises(IncompleteConversionError):
        ocr.run(exec_fail, lambda _: None)
    assert read_manifest(exec_fail.result_dir).status == "incomplete"


def test_composition_precedence_capped_plus_failed_text_and_retry_then_capped(tmp_path, monkeypatch):
    pdf = _dense_grid_or_banded_pdf(tmp_path, bordered_grid=False)
    dense_bbox = (50.0, 50.0, 550.0, 450.0)
    monkeypatch.setattr(
        "kei_exp.kie.stages.ocr.cut_pages",
        lambda pages, numbers, dpi, **kw: iter([
            _plan(pages.page(1), 1, Region("figure", dense_bbox, 0, 0.7), dpi),
        ]),
    )

    # Case 1: Initial region hits BOTH capped=True AND failed_text+empty.
    # MUST run horizontal band split FIRST (NOT padded retry first); then leaf slice with failed_text+empty gets 1 padded retry!
    call_sizes_1: list[list[tuple[int, int]]] = []

    def capped_and_failed_text(request, crops, emit):
        call_sizes_1.append([img.size for _, _, img in crops])
        if len(call_sizes_1) == 1:
            return Transcription({}, [
                _surya_record(
                    1, [], image=crops[0][2], capped=True,
                    incomplete="page 1: empty recognition remains unresolved after an unreliable text-bearing generation; stopped at its cap",
                )
            ])
        if len(call_sizes_1) == 2:
            # First recovery must be horizontal band split (2 unpadded slices of same width, smaller height)!
            assert len(crops) == 2
            orig_w, orig_h = call_sizes_1[0][0]
            assert all(w == orig_w and h < orig_h for w, h in call_sizes_1[1])
            return Transcription({}, [
                _surya_record(
                    1, [], image=crops[0][2], capped=False,
                    incomplete="page 1: empty recognition remains unresolved after an unreliable text-bearing generation",
                ),
                _surya_record(2, [_surya_block("Bottom direct", (30, 30, 200, 60))], image=crops[1][2]),
            ])
        # Call 3: Padded retry of top slice ONLY: wider & taller than call_sizes_1[1][0]
        assert len(crops) == 1
        assert call_sizes_1[2][0][0] > call_sizes_1[1][0][0] and call_sizes_1[2][0][1] > call_sizes_1[1][0][1]
        return Transcription({}, [_surya_record(1, [_surya_block("Top padded", (30, 30, 200, 60))], image=crops[0][2])])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", capped_and_failed_text)
    exec_c1 = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / "comp-capped-first",
    ))
    md1 = ocr.run(exec_c1, lambda _: None)
    assert "Top padded" in md1 and "Bottom direct" in md1
    assert len(call_sizes_1) == 3

    # Case 2: Initial region hits non-capped failed_text+empty -> runs padded retry FIRST;
    # when that padded retry hits capped=True, runs horizontal band split once on it!
    call_sizes_2: list[list[tuple[int, int]]] = []

    def failed_text_then_capped(request, crops, emit):
        call_sizes_2.append([img.size for _, _, img in crops])
        if len(call_sizes_2) == 1:
            return Transcription({}, [
                _surya_record(
                    1, [], image=crops[0][2], capped=False,
                    incomplete="page 1: empty recognition remains unresolved after an unreliable text-bearing generation",
                )
            ])
        if len(call_sizes_2) == 2:
            # Padded retry is larger than initial crop, and now hits capped=True
            assert len(crops) == 1
            assert call_sizes_2[1][0][0] > call_sizes_2[0][0][0] and call_sizes_2[1][0][1] > call_sizes_2[0][0][1]
            return Transcription({}, [
                _surya_record(1, [], image=crops[0][2], capped=True, incomplete="page 1 stopped at its cap")
            ])
        # Call 3: Split slices from the padded retry (2 slices of padded width, smaller height)
        assert len(crops) == 2
        pad_w, pad_h = call_sizes_2[1][0]
        assert all(w == pad_w and h < pad_h for w, h in call_sizes_2[2])
        return Transcription({}, [
            _surya_record(n, [_surya_block(f"Padded-split {n}", (30, 20, 200, 50))], image=img)
            for n, (_, _, img) in enumerate(crops, 1)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", failed_text_then_capped)
    exec_c2 = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / "comp-pad-then-split",
    ))
    md2 = ocr.run(exec_c2, lambda _: None)
    assert "Padded-split 1" in md2 and "Padded-split 2" in md2
    assert len(call_sizes_2) == 3


def test_small_capped_crop_padded_retry_recovers_and_fails_closed(tmp_path, monkeypatch):
    pdf = _dense_grid_or_banded_pdf(tmp_path, bordered_grid=False)
    # Short 24pt figure crop (< MIN_BAND_SPLIT_HEIGHT_PT = 80pt) that cannot be band-split.
    short_bbox = (200.0, 40.0, 360.0, 64.0)
    monkeypatch.setattr(
        "kei_exp.kie.stages.ocr.cut_pages",
        lambda pages, numbers, dpi, **kw: iter([
            _plan(pages.page(1), 1, Region("figure", short_bbox, 0, 0.0), dpi),
        ]),
    )
    # Ensure crop is NOT skipped as inkless (e.g., light gray faint text with ink=0.0 at <128).
    monkeypatch.setattr("kei_exp.kie.stages.ocr.crop_is_inkless", lambda _img: False)

    # 1) Small capped figure gets exactly 1 padded white-border retry and recovers cleanly.
    seen_sizes: list[tuple[int, int]] = []
    seen_origins: list[tuple[float, float]] = []

    def recover_on_pad(request, crops, emit):
        assert len(crops) == 1
        _, reg, img = crops[0]
        seen_sizes.append(img.size)
        seen_origins.append((reg.transform.origin_x, reg.transform.origin_y))
        if len(seen_sizes) == 1:
            return Transcription({}, [
                _surya_record(
                    1, [], image=img, capped=True,
                    incomplete="page 1 (source page 1, region 0) stopped at its full page request's 16384-token cap",
                )
            ])
        return Transcription({}, [
            _surya_record(1, [_surya_block("INVOICE", (60, 50, 180, 70))], image=img)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", recover_on_pad)
    exec_ok = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / "small-cap-ok",
    ))
    md = ocr.run(exec_ok, lambda _: None)
    assert "INVOICE" in md
    assert len(seen_sizes) == 2
    assert seen_sizes[1][0] > seen_sizes[0][0] and seen_sizes[1][1] > seen_sizes[0][1]
    assert seen_origins[1][0] < seen_origins[0][0] and seen_origins[1][1] < seen_origins[0][1]

    # 2) If padded retry STILL hits cap (even if padded height >= 80pt), fail closed after max-1 retry (no band split).
    fail_calls = 0

    def always_capped(request, crops, emit):
        nonlocal fail_calls
        fail_calls += 1
        return Transcription({}, [
            _surya_record(1, [], image=crops[0][2], capped=True, incomplete="page 1 stopped at its cap")
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", always_capped)
    exec_fail = ocr.resolve(RunParams(
        pdf=pdf, model="surya", cut="auto", crop_dpi=144,
        result_dir=tmp_path / "small-cap-fail",
    ))
    with pytest.raises(IncompleteConversionError):
        ocr.run(exec_fail, lambda _: None)
    assert fail_calls == 2
    assert read_manifest(exec_fail.result_dir).status == "incomplete"
