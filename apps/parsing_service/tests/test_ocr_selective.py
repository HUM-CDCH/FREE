"""Per-page selective OCR routing, post-Docling unreadable-table/failed-page escalation, and negative controls."""
import hashlib
from dataclasses import replace
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pypdfium2 as pdfium
import pytest
from docling.datamodel.base_models import ConversionStatus, DoclingComponentType, ErrorItem, FailureCategory
from docling_core.types.doc import (
    BoundingBox,
    CoordOrigin,
    DocItemLabel,
    DoclingDocument,
    ProvenanceItem,
    Size,
    TableCell,
    TableData,
)
from PIL import Image
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NumberObject

from kei_exp import reuse, runs, runtime
from kei_exp.kie import passages
from kei_exp.kie.stages import ocr
from kei_exp.models import DEFAULT_OCR_MODEL
from kei_exp.pagefile import read_manifest, read_page
from kei_exp.transcription.native import classify_pages, native_regions
from kei_exp.transcription.tables import table_of_html
from kei_exp.transcription.types import (
    DEFAULT_URL,
    TEXT_RULES,
    ConversionError,
    IncompleteConversionError,
    OcrFallback,
    PageRecord,
    RunParams,
    Transcription,
)
from kei_exp.workflows import convert as workflow
from tests.helpers import kei as kei_helper
from tests.helpers.pdfs import text_pdf
from tests.test_hybrid import block, record, table_html
from tests.test_native import FILL, INVISIBLE, objects_pdf


def _mixed_four_page_pdf(tmp_path: Path) -> Path:
    """Page 1: native digital; Page 2: image-only scan; Page 3: scan+OCR overlay; Page 4: blank."""
    path = tmp_path / "mixed-4.pdf"
    objects_pdf(
        path,
        [
            [("text", "Native page 1 prose.", 72, 760, FILL)],
            [("image", 0, 0, 595, 842)],
            [("image", 0, 0, 595, 842), ("text", "Hidden OCR overlay", 72, 400, INVISIBLE)],
            [],
        ],
    )
    return path


def test_mixed_native_and_scan_overlay_routes_as_hybrid_while_native_regions_stays_compatible(
        tmp_path, monkeypatch):
    pdf = _mixed_four_page_pdf(tmp_path)
    assert native_regions(pdf) is None

    classified = classify_pages(pdf, allow_large_raster_artwork=True)
    assert classified.native_pages == (1,)
    assert classified.ocr_pages == (2, 3)
    assert classified.blank_pages == (4,)
    assert classified.ocr_regions == ()

    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "run" / "result"))
    assert execution.transcriber == "hybrid"
    assert execution.ocr_pages == (2, 3)
    assert execution.ocr_regions == ()

    # NativeText runs Docling only on native/blank pages (1 and 4), skipping scan/overlay pages 2 and 3.
    seen_intervals = []
    doc = DoclingDocument(name="mixed")
    for pno in (1, 4):
        doc.add_page(page_no=pno, size=Size(width=595, height=842))
    table_html_str = "<table><tr><th>Item</th><th>Count</th></tr><tr><td>Bead</td><td>3</td></tr></table>"
    doc.add_text(
        label=DocItemLabel.TEXT,
        text="Native page 1 prose.",
        prov=ProvenanceItem(page_no=1, charspan=(0, 20),
                            bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)),
    )
    cells = [
        TableCell(text="Item", column_header=True, start_row_offset_idx=0, end_row_offset_idx=1,
                  start_col_offset_idx=0, end_col_offset_idx=1,
                  bbox=BoundingBox(l=72, t=100, r=180, b=120, coord_origin=CoordOrigin.TOPLEFT)),
        TableCell(text="Count", column_header=True, start_row_offset_idx=0, end_row_offset_idx=1,
                  start_col_offset_idx=1, end_col_offset_idx=2,
                  bbox=BoundingBox(l=180, t=100, r=280, b=120, coord_origin=CoordOrigin.TOPLEFT)),
        TableCell(text="Bead", start_row_offset_idx=1, end_row_offset_idx=2,
                  start_col_offset_idx=0, end_col_offset_idx=1,
                  bbox=BoundingBox(l=72, t=120, r=180, b=140, coord_origin=CoordOrigin.TOPLEFT)),
        TableCell(text="3", start_row_offset_idx=1, end_row_offset_idx=2,
                  start_col_offset_idx=1, end_col_offset_idx=2,
                  bbox=BoundingBox(l=180, t=120, r=280, b=140, coord_origin=CoordOrigin.TOPLEFT)),
    ]
    doc.add_table(
        data=TableData(num_rows=2, num_cols=2, table_cells=cells),
        prov=ProvenanceItem(page_no=1, charspan=(0, 0),
                            bbox=BoundingBox(l=72, t=100, r=280, b=140, coord_origin=CoordOrigin.TOPLEFT)),
    )

    def fake_convert(source, page_range=None, **kwargs):
        seen_intervals.append(page_range)
        built = [SimpleNamespace(page_no=n) for n in range(page_range[0], page_range[1] + 1)]
        return SimpleNamespace(document=doc, pages=built, errors=[], status=ConversionStatus.SUCCESS)

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter",
                        lambda **_: SimpleNamespace(convert=fake_convert))

    ocr_seen = []

    def fake_surya(request, crops, emit):
        ocr_seen.extend((pno, reg.kind, reg.bbox) for pno, reg, _ in crops)
        return Transcription({}, [
            record(n, [block(f"OCR text page {pno}", (40, 50, 400, 90))], image=img)
            for n, (pno, _, img) in enumerate(crops, 1)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)
    markdown = ocr.run(execution, lambda _: None)

    assert seen_intervals == [(1, 1), (4, 4)]
    assert ocr_seen == [(2, "page", (0.0, 0.0, 595.0, 842.0)), (3, "page", (0.0, 0.0, 595.0, 842.0))]
    assert "Native page 1 prose." in markdown
    assert "OCR text page 2" in markdown and "OCR text page 3" in markdown

    manifest = read_manifest(execution.result_dir)
    assert manifest.status == "success"
    assert manifest.recipe["ocr_pages"] == [2, 3]
    assert manifest.recipe["text_rules"]["hybrid"] == TEXT_RULES["hybrid"] == 6

    p1 = read_page(execution.result_dir, 1, manifest)
    p2 = read_page(execution.result_dir, 2, manifest)
    p3 = read_page(execution.result_dir, 3, manifest)
    p4 = read_page(execution.result_dir, 4, manifest)
    assert p1.segments[1].table is not None and len(p1.segments[1].table.cells) == 4
    assert p1.segments[1].table.cells[2].bbox_pt == (72.0, 120.0, 180.0, 140.0)
    assert [s.text for s in p2.segments] == ["OCR text page 2"] and p2.units[0].crops[0].kind == "page"
    assert [s.text for s in p3.segments] == ["OCR text page 3"] and p3.units[0].crops[0].kind == "page"
    assert [s for s in p4.segments if s.text.strip()] == [] and p4.segments[0].extent == "input"

    evidence = passages.load(tmp_path / "run")
    assert evidence.order_issues == ()
    assert [(p.page, p.ocr, p.text) for p in evidence.passages if "OCR" in p.text or "Native" in p.text] == [
        (1, False, "Native page 1 prose."),
        (2, True, "OCR text page 2"),
        (3, True, "OCR text page 3"),
    ]


def test_post_docling_unreadable_table_escalates_only_table_crop_with_lazy_probe(tmp_path, monkeypatch):
    pdf = tmp_path / "native-two-page.pdf"
    text_pdf(pdf, [["Page 1 native prose."], ["Page 2 prose above unreadable table."]])

    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "result"))
    assert execution.transcriber == "native"
    assert (execution.model, execution.url, execution.crop_dpi) == (None, None, None)

    doc = DoclingDocument(name="unreadable-table")
    for pno in (1, 2):
        doc.add_page(page_no=pno, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 native prose.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 20), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 2 prose above unreadable table.", prov=ProvenanceItem(
        page_no=2, charspan=(0, 36), bbox=BoundingBox(l=72, t=60, r=360, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    doc.add_table(data=TableData(num_rows=0, num_cols=0, table_cells=[]), prov=ProvenanceItem(
        page_no=2, charspan=(0, 0), bbox=BoundingBox(l=72, t=120, r=372, b=260, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc, pages=[SimpleNamespace(page_no=1), SimpleNamespace(page_no=2)],
            errors=[], status=ConversionStatus.SUCCESS)))

    probes = []
    ocr_crops = []

    def fake_surya(request, crops, emit):
        ocr_crops.extend((pno, reg.kind, reg.bbox) for pno, reg, _ in crops)
        return Transcription({}, [
            record(1, [table_html("Item", "42")], image=crops[0][2]),
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)
    fallback = OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append)
    markdown = ocr.run(execution, lambda _: None, ocr_fallback=fallback)

    assert len(probes) == 1 and probes[0].transcriber == "hybrid" and probes[0].model == "surya"
    assert ocr_crops == [(2, "figure", (72.0, 120.0, 372.0, 260.0))]
    assert "Item" in markdown and "42" in markdown
    manifest = read_manifest(execution.result_dir)
    assert manifest.status == "success" and manifest.recipe["transcriber"] == "hybrid"
    p1 = read_page(execution.result_dir, 1, manifest)
    p2 = read_page(execution.result_dir, 2, manifest)
    assert p1.units[0].crops == [] and [s.text for s in p1.segments] == ["Page 1 native prose."]
    assert [(c.kind, c.bbox_pt) for c in p2.units[0].crops] == [("figure", (72.0, 120.0, 372.0, 260.0))]
    assert [(s.label, s.text, s.status) for s in p2.segments] == [
        ("Text", "Page 2 prose above unreadable table.", "ok"),
        ("Table", "", "ok"),
        ("Table", "Item\t42", "ok"),
    ]


def test_post_docling_failed_nonblank_page_escalates_while_blank_page_stays_skipped(tmp_path, monkeypatch):
    pdf = tmp_path / "native-with-blank.pdf"
    objects_pdf(pdf, [
        [("text", "Page 1 healthy native.", 72, 760, FILL)],
        [("text", "Page 2 native text Docling drops.", 72, 760, FILL)],
        [],
    ])
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "result"))
    assert execution.transcriber == "native"

    doc = DoclingDocument(name="partial-empty")
    for pno in (1, 2, 3):
        doc.add_page(page_no=pno, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 healthy native.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 22), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    # Page 2 has NO items from Docling (empty nonblank page), Page 3 is genuinely blank.

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc,
            pages=[SimpleNamespace(page_no=1), SimpleNamespace(page_no=2), SimpleNamespace(page_no=3)],
            errors=[], status=ConversionStatus.SUCCESS)))

    ocr_crops = []

    def fake_surya(request, crops, emit):
        ocr_crops.extend((pno, reg.kind) for pno, reg, _ in crops)
        return Transcription({}, [record(1, [block("Recovered page 2", (50, 50, 300, 90))], image=crops[0][2])])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)
    probes = []
    ocr.run(execution, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))

    assert len(probes) == 1
    assert ocr_crops == [(2, "page")]
    manifest = read_manifest(execution.result_dir)
    assert manifest.status == "success" and manifest.recipe["ocr_pages"] == [2]
    assert [s.text for s in read_page(execution.result_dir, 1, manifest).segments] == ["Page 1 healthy native."]
    assert [s.text for s in read_page(execution.result_dir, 2, manifest).segments] == ["Recovered page 2"]
    p3 = read_page(execution.result_dir, 3, manifest)
    assert [s for s in p3.segments if s.text.strip()] == [] and p3.segments[0].extent == "input"


def test_convert_run_escalates_unreadable_table_lazily_without_changing_healthy_native(tmp_path, monkeypatch):
    monkeypatch.setattr(runs, "RUNS", tmp_path / "runs")
    monkeypatch.setattr(runs, "INBOX", tmp_path / "inbox")
    (tmp_path / "runs").mkdir()
    (tmp_path / "inbox").mkdir()
    pdf = tmp_path / "src.pdf"
    text_pdf(pdf, [["Native table document."]])
    raw_pdf = pdf.read_bytes()
    (runs.INBOX / "doc.pdf").write_bytes(raw_pdf)
    sha = hashlib.sha256(raw_pdf).hexdigest()

    doc = DoclingDocument(name="unreadable")
    doc.add_page(page_no=1, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Native table document.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 22), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    doc.add_table(data=TableData(num_rows=0, num_cols=0, table_cells=[]), prov=ProvenanceItem(
        page_no=1, charspan=(0, 0), bbox=BoundingBox(l=72, t=120, r=372, b=260, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc, pages=[SimpleNamespace(page_no=1)], errors=[], status=ConversionStatus.SUCCESS)))
    probes = []
    monkeypatch.setattr(runtime, "loaded_model", lambda url: probes.append(url) or (True, "datalab-to/surya-ocr-2"))
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        record(1, [table_html("Col", "Val")], image=crops[0][2])]))

    wid = "kei-convert:escalate:1"
    params = workflow.prepare_run(wid, kei_helper.convert_request("doc.pdf", sha), workflow.resolve_models("surya", None))
    result = workflow.convert_run(wid, params)
    assert result["ok"] is True
    assert len(probes) == 1
    manifest = read_manifest(runs.RUNS / params["id"] / "result")
    assert manifest.recipe["transcriber"] == "hybrid"


def test_negative_controls_decorative_artwork_and_unrepairable_cycle(tmp_path, monkeypatch):
    # 1. Small (< 5%) decorative artwork on a native PDF stays pure native with zero OCR probe/calls.
    small_pdf = tmp_path / "small-decor.pdf"
    objects_pdf(small_pdf, [[("text", "Native body text.", 72, 760, FILL), ("image", 72, 600, 50, 50)]])
    exec_small = ocr.resolve(RunParams(pdf=small_pdf, model="surya", result_dir=tmp_path / "res-small"))
    assert exec_small.transcriber == "native"
    doc = DoclingDocument(name="small-decor")
    doc.add_page(page_no=1, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Native body text.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 17), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc, pages=[SimpleNamespace(page_no=1)], errors=[], status=ConversionStatus.SUCCESS)))
    probes = []
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", Mock(side_effect=AssertionError("no OCR")))
    md = ocr.run(exec_small, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))
    assert "Native body text." in md and probes == []

    # 2. Large (>= 5%) non-table decorative figure returning empty/Picture OCR does not fail or emit false text.
    large_pdf = tmp_path / "large-decor.pdf"
    objects_pdf(large_pdf, [[("text", "Native body text.", 72, 760, FILL), ("image", 72, 200, 300, 300)]])
    exec_large = ocr.resolve(RunParams(pdf=large_pdf, model="surya", result_dir=tmp_path / "res-large"))
    assert exec_large.transcriber == "hybrid" and len(exec_large.ocr_regions) == 1
    picture = {"html": "", "bbox": [0, 0, 10, 10], "label": "Picture", "confidence": 1.0, "error": False, "skipped": True}
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        replace(record(1, [picture], image=crops[0][2]), markdown="", text="")]))
    md_large = ocr.run(exec_large, lambda _: None)
    assert md_large.strip() == "Native body text."
    assert read_manifest(exec_large.result_dir).status == "success"

    # 3. Non-empty /Pages duplicate cycle negative control: repair returns None and conversion stays failed.
    raw = small_pdf.read_bytes()
    writer = PdfWriter(clone_from=PdfReader(BytesIO(raw)))
    root_ref = writer._root_object["/Pages"].indirect_reference
    root_obj = root_ref.get_object()
    page_ref = root_obj["/Kids"][0]
    sub = DictionaryObject({
        NameObject("/Type"): NameObject("/Pages"),
        NameObject("/Parent"): root_ref,
        NameObject("/Kids"): ArrayObject([page_ref]),
        NameObject("/Count"): NumberObject(1),
    })
    sub_ref = writer._add_object(sub)
    page_ref.get_object()[NameObject("/Parent")] = sub_ref
    root_obj[NameObject("/Kids")] = ArrayObject([sub_ref, sub_ref])
    root_obj[NameObject("/Count")] = NumberObject(2)
    bad_pdf = tmp_path / "nonempty-cycle.pdf"
    with bad_pdf.open("wb") as handle:
        writer.write(handle)

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=DoclingDocument(name="failed"),
            pages=[],
            errors=[ErrorItem(
                component_type=DoclingComponentType.DOCUMENT_BACKEND,
                module_name="docling_parse",
                error_message="docling-parse could not load document: Failed to load document",
                category=FailureCategory.BACKEND_FAILURE,
                page_no=None,
            )],
            status=ConversionStatus.FAILURE,
        )))
    exec_bad = ocr.resolve(RunParams(pdf=bad_pdf, model="surya", result_dir=tmp_path / "res-bad"))
    with pytest.raises(IncompleteConversionError):
        ocr.run(exec_bad, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))
    assert probes == []


def test_docling_dropping_subset_of_pages_synthesizes_placeholders_and_escalates_only_dropped_page(
        tmp_path, monkeypatch):
    pdf = tmp_path / "three-pages.pdf"
    text_pdf(pdf, [["Page 1 native."], ["Page 2 dropped by Docling."], ["Page 3 native."]])
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "res-drop"))
    assert execution.transcriber == "native"

    doc = DoclingDocument(name="dropped-page-2")
    for pno in (1, 3):
        doc.add_page(page_no=pno, size=Size(width=595, height=842))
        doc.add_text(label=DocItemLabel.TEXT, text=f"Page {pno} native.", prov=ProvenanceItem(
            page_no=pno, charspan=(0, 14), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc, pages=[SimpleNamespace(page_no=1), SimpleNamespace(page_no=3)],
            errors=[], status=ConversionStatus.PARTIAL_SUCCESS)))

    ocr_seen = []

    def fake_surya(request, crops, emit):
        ocr_seen.extend((pno, reg.kind) for pno, reg, _ in crops)
        return Transcription({}, [record(1, [block("Recovered page 2", (50, 50, 300, 90))], image=crops[0][2])])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)
    probes = []
    markdown = ocr.run(execution, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))
    assert len(probes) == 1
    assert ocr_seen == [(2, "page")]
    assert "Page 1 native." in markdown and "Recovered page 2" in markdown and "Page 3 native." in markdown
    manifest = read_manifest(execution.result_dir)
    assert manifest.status == "success"
    assert manifest.recipe["ocr_pages"] == [2]
    assert [s.text for s in read_page(execution.result_dir, 1, manifest).segments] == ["Page 1 native."]
    assert [s.text for s in read_page(execution.result_dir, 2, manifest).segments] == ["Recovered page 2"]
    assert [s.text for s in read_page(execution.result_dir, 3, manifest).segments] == ["Page 3 native."]


def test_hybrid_run_escalating_extra_failed_page_updates_published_recipe(tmp_path, monkeypatch):
    # Page 1: native + artwork; Page 2: native that Docling drops; Page 3: healthy native.
    pdf = tmp_path / "hybrid-extra-fail.pdf"
    objects_pdf(pdf, [
        [("text", "Page 1 native.", 72, 760, FILL), ("image", 72, 200, 300, 200)],
        [("text", "Page 2 dropped.", 72, 760, FILL)],
        [("text", "Page 3 native.", 72, 760, FILL)],
    ])
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "res-hybrid-esc"))
    assert execution.transcriber == "hybrid" and execution.ocr_pages == () and len(execution.ocr_regions) == 1

    doc = DoclingDocument(name="hybrid-esc")
    for pno in (1, 3):
        doc.add_page(page_no=pno, size=Size(width=595, height=842))
        doc.add_text(label=DocItemLabel.TEXT, text=f"Page {pno} native.", prov=ProvenanceItem(
            page_no=pno, charspan=(0, 14), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc, pages=[SimpleNamespace(page_no=1), SimpleNamespace(page_no=3)],
            errors=[], status=ConversionStatus.PARTIAL_SUCCESS)))

    ocr_seen = []

    def fake_surya(request, crops, emit):
        ocr_seen.extend((pno, reg.kind) for pno, reg, _ in crops)
        return Transcription({}, [
            record(n, [block(f"OCR page {pno}", (40, 40, 200, 80))], image=img)
            for n, (pno, _, img) in enumerate(crops, 1)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)
    ocr.run(execution, lambda _: None)
    assert ocr_seen == [(1, "figure"), (2, "page")]
    manifest = read_manifest(execution.result_dir)
    assert manifest.status == "success"
    assert manifest.recipe["ocr_pages"] == [2]


def test_generic_backend_failure_on_valid_pages_tree_still_escalates_and_preserves_stray_errors(tmp_path, monkeypatch):
    # A PDF with a valid /Pages tree that fails Docling with a generic BACKEND_FAILURE must NOT be misclassified
    # as an unrepairable /Pages cycle: it escalates via ocr_fallback.
    pdf = tmp_path / "valid-tree-backend-fail.pdf"
    text_pdf(pdf, [["Page 1 native."], ["Page 2 native."]])
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "res-generic-fail"))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=DoclingDocument(name="failed"),
            pages=[],
            errors=[ErrorItem(
                component_type=DoclingComponentType.DOCUMENT_BACKEND,
                module_name="docling_parse",
                error_message="docling-parse could not load document: generic backend crash",
                category=FailureCategory.BACKEND_FAILURE,
                page_no=None,
            )],
            status=ConversionStatus.FAILURE,
        )))
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        record(n, [block(f"OCR page {pno}", (50, 50, 300, 90))], image=img)
        for n, (pno, _, img) in enumerate(crops, 1)
    ]))

    probes = []
    markdown = ocr.run(execution, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))
    assert len(probes) == 1
    assert "OCR page 1" in markdown and "OCR page 2" in markdown
    manifest = read_manifest(execution.result_dir)
    assert manifest.status == "success" and manifest.recipe["ocr_pages"] == [1, 2]

    # When only page 2 has an unreadable table and Docling also reports an unrelated stray error (page_no=None),
    # escalation must NOT silently discard the unrelated global stray error.
    doc = DoclingDocument(name="stray-error")
    for pno in (1, 2):
        doc.add_page(page_no=pno, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 healthy.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 15), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    doc.add_table(data=TableData(num_rows=0, num_cols=0, table_cells=[]), prov=ProvenanceItem(
        page_no=2, charspan=(0, 0), bbox=BoundingBox(l=72, t=120, r=372, b=260, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc,
            pages=[SimpleNamespace(page_no=1), SimpleNamespace(page_no=2)],
            errors=[ErrorItem(
                component_type=DoclingComponentType.PIPELINE,
                module_name="Pipeline",
                error_message="unexpected global font table failure",
                category=FailureCategory.UNKNOWN,
                page_no=None,
            )],
            status=ConversionStatus.PARTIAL_SUCCESS,
        )))
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        record(1, [table_html("Col", "Val")], image=crops[0][2]),
    ]))
    exec_stray = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "res-stray"))
    with pytest.raises(IncompleteConversionError, match="unexpected global font table failure"):
        ocr.run(exec_stray, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL))


def test_clipping_filter_warning_preserves_healthy_native_blocks_during_escalation(tmp_path, monkeypatch):
    pdf = tmp_path / "clip-warn.pdf"
    text_pdf(pdf, [["Page 1 healthy.", "Table goes here"], ["Page 2 healthy."]])
    monkeypatch.setattr("kei_exp.transcription.native.visible_text_source",
                        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("clip boom")))

    doc = DoclingDocument(name="clip-warn")
    for pno in (1, 2):
        doc.add_page(page_no=pno, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 healthy.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 15), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    doc.add_table(data=TableData(num_rows=0, num_cols=0, table_cells=[]), prov=ProvenanceItem(
        page_no=1, charspan=(0, 0), bbox=BoundingBox(l=72, t=120, r=372, b=260, coord_origin=CoordOrigin.TOPLEFT)))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 2 healthy.", prov=ProvenanceItem(
        page_no=2, charspan=(0, 15), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc,
            pages=[SimpleNamespace(page_no=1), SimpleNamespace(page_no=2)],
            errors=[],
            status=ConversionStatus.SUCCESS,
        )))
    ocr_seen = []

    def fake_surya(request, crops, emit):
        ocr_seen.extend((pno, reg.kind) for pno, reg, _ in crops)
        return Transcription({}, [record(1, [table_html("Metric", "42")], image=crops[0][2])])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)
    run_dir = tmp_path / "run-clip-warn"
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=run_dir / "result"))
    with pytest.raises(IncompleteConversionError, match="native clipping filter failed"):
        ocr.run(execution, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL))

    # Only the unreadable table crop was sent to Surya (never whole-page OCR), and healthy native blocks stayed!
    assert ocr_seen == [(1, "figure")]
    manifest = read_manifest(run_dir / "result")
    assert manifest.status == "incomplete"
    page1 = read_page(run_dir / "result", 1, manifest)
    assert any("Page 1 healthy." in seg.text for seg in page1.segments)
    assert any("Metric" in seg.text and "42" in seg.text for seg in page1.segments)
    with pytest.raises(passages.EvidenceUnavailable):
        passages.load(run_dir)


def test_docling_omitted_genuinely_blank_page_stays_clean_without_ocr(tmp_path, monkeypatch):
    pdf = tmp_path / "blank-page.pdf"
    writer = PdfWriter()
    p1 = tmp_path / "p1.pdf"
    text_pdf(p1, [["Page 1 native."]])
    reader = PdfReader(p1)
    writer.add_page(reader.pages[0])
    writer.add_blank_page(width=595, height=842)
    with pdf.open("wb") as handle:
        writer.write(handle)

    doc = DoclingDocument(name="omit-blank")
    doc.add_page(page_no=1, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 native.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 14), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc,
            pages=[SimpleNamespace(page_no=1)],  # Docling omitted genuinely blank page 2
            errors=[],
            status=ConversionStatus.SUCCESS,
        )))
    probes = []
    ocr_calls = []
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda *args: ocr_calls.append(args))

    run_dir = tmp_path / "run-blank"
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=run_dir / "result"))
    markdown = ocr.run(execution, lambda _: None,
                       ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))
    assert probes == []
    assert ocr_calls == []
    assert "Page 1 native." in markdown
    manifest = read_manifest(run_dir / "result")
    assert manifest.status == "success"
    assert manifest.pages[2].complete is True
    ev = passages.load(run_dir)
    assert any("Page 1 native." in p.text for p in ev.passages)


def test_incomplete_ocr_writes_incomplete_manifest_and_passages_load_refuses(tmp_path, monkeypatch):
    pdf = tmp_path / "incomplete-ocr.pdf"
    text_pdf(pdf, [["Page 1 native."], ["Page 2 lost."]])

    doc = DoclingDocument(name="drop-p2")
    doc.add_page(page_no=1, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 native.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 14), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))

    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc,
            pages=[SimpleNamespace(page_no=1)],
            errors=[],
            status=ConversionStatus.PARTIAL_SUCCESS,
        )))
    # Surya fails to recognize any text on dropped page 2.
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        record(1, [], image=crops[0][2], incomplete="Surya failed on page 2"),
    ]))

    run_dir = tmp_path / "run-incomplete"
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=run_dir / "result"))
    with pytest.raises(IncompleteConversionError):
        ocr.run(execution, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL))

    manifest = read_manifest(run_dir / "result")
    assert manifest.status == "incomplete"
    assert manifest.pages[1].complete is True
    assert manifest.pages[2].complete is False
    with pytest.raises(passages.EvidenceUnavailable):
        passages.load(run_dir)


def test_escalated_hybrid_second_run_reuses_cached_result_without_ocr(tmp_path, monkeypatch):
    # Case 1: already-hybrid (mixed native + scan page 2) + post-Docling dropped nonblank page 3.
    pdf = tmp_path / "reuse-hybrid.pdf"
    objects_pdf(
        pdf,
        [
            [("text", "Page 1 text", 72, 720, FILL)],
            [("image", 0, 0, 595, 842)],
            [("text", "Page 3 text", 72, 720, FILL)],
        ],
    )

    doc = DoclingDocument(name="drop-p3")
    doc.add_page(page_no=1, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 text", prov=ProvenanceItem(
        page_no=1, charspan=(0, 11), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc,
            pages=[SimpleNamespace(page_no=1)],  # Page 3 dropped!
            errors=[],
            status=ConversionStatus.PARTIAL_SUCCESS,
        )))
    ocr_calls = []

    def fake_surya(request, crops, emit):
        ocr_calls.append(len(crops))
        return Transcription({}, [
            record(n, [block(f"OCR page {pno}", (40, 40, 200, 80))], image=img)
            for n, (pno, _, img) in enumerate(crops, 1)
        ])

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", fake_surya)

    monkeypatch.setattr(runs, "RUNS", tmp_path / "runs")
    runs.RUNS.mkdir(exist_ok=True)
    run_a = runs.RUNS / "run-a"
    run_b = runs.RUNS / "run-b"
    (run_a / "input.pdf").parent.mkdir(parents=True, exist_ok=True)
    (run_a / "input.pdf").write_bytes(pdf.read_bytes())
    (run_b / "input.pdf").parent.mkdir(parents=True, exist_ok=True)
    (run_b / "input.pdf").write_bytes(pdf.read_bytes())
    src_sha = hashlib.sha256(pdf.read_bytes()).hexdigest()
    (run_a / "params.json").write_text(f'{{"source_sha256": "{src_sha}"}}', encoding="utf-8")
    (run_b / "params.json").write_text(f'{{"source_sha256": "{src_sha}"}}', encoding="utf-8")

    exec_a = ocr.resolve(RunParams(pdf=run_a / "input.pdf", model="surya", result_dir=run_a / "result"))
    md_a = ocr.run(exec_a, lambda _: None)
    assert len(ocr_calls) == 1
    assert read_manifest(run_a / "result").recipe["ocr_pages"] == [2, 3]

    exec_b = ocr.resolve(RunParams(pdf=run_b / "input.pdf", model="surya", result_dir=run_b / "result"))
    md_b = ocr.run(
        exec_b,
        lambda _: None,
        adopt=lambda fp, pgs: reuse.adopt_result(
            fp, exec_b.result_dir, source_sha256=src_sha, source_name="input.pdf",
            page_count=3, pages=pgs, own=run_b),
    )
    assert len(ocr_calls) == 1  # reused run-a's escalated result without repeating Surya OCR
    assert md_b == md_a

    # Case 2: initial NativeText escalated to hybrid via ocr_fallback reuses Run 1 without calling probe or Surya.
    native_pdf_path = tmp_path / "reuse-native-esc.pdf"
    text_pdf(native_pdf_path, [["Native p1."], ["Native p2."]])
    doc2 = DoclingDocument(name="drop-p2")
    doc2.add_page(page_no=1, size=Size(width=595, height=842))
    doc2.add_text(label=DocItemLabel.TEXT, text="Native p1.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 10), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc2, pages=[SimpleNamespace(page_no=1)], errors=[], status=ConversionStatus.PARTIAL_SUCCESS)))
    run_c = runs.RUNS / "run-c"
    run_d = runs.RUNS / "run-d"
    for rdir in (run_c, run_d):
        rdir.mkdir(parents=True, exist_ok=True)
        (rdir / "input.pdf").write_bytes(native_pdf_path.read_bytes())
    sha2 = hashlib.sha256(native_pdf_path.read_bytes()).hexdigest()
    for rdir in (run_c, run_d):
        (rdir / "params.json").write_text(f'{{"source_sha256": "{sha2}"}}', encoding="utf-8")

    probes = []
    fallback = OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append)
    md_c = ocr.run(ocr.resolve(RunParams(pdf=run_c / "input.pdf", model="surya", result_dir=run_c / "result")),
                   lambda _: None, ocr_fallback=fallback)
    assert len(probes) == 1 and len(ocr_calls) == 2

    exec_d = ocr.resolve(RunParams(pdf=run_d / "input.pdf", model="surya", result_dir=run_d / "result"))
    md_d = ocr.run(
        exec_d,
        lambda _: None,
        adopt=lambda fp, pgs: reuse.adopt_result(
            fp, exec_d.result_dir, source_sha256=sha2, source_name="input.pdf",
            page_count=2, pages=pgs, own=run_d),
        ocr_fallback=fallback,
    )
    assert len(probes) == 1 and len(ocr_calls) == 2
    assert md_d == md_c


def test_generic_backend_failure_does_not_trigger_pages_tree_repair(tmp_path, monkeypatch):
    from kei_exp.transcription import native_pdf as native_pdf_mod

    pdf = tmp_path / "generic-fail.pdf"
    text_pdf(pdf, [["Page 1 native."]])
    writer_calls = []
    orig_verify = native_pdf_mod.verify_repaired_pages_invariants
    monkeypatch.setattr(native_pdf_mod, "verify_repaired_pages_invariants",
                        lambda orig, rep: (writer_calls.append(True), orig_verify(orig, rep))[1])
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=DoclingDocument(name="failed"),
            pages=[],
            errors=[ErrorItem(
                component_type=DoclingComponentType.DOCUMENT_BACKEND,
                module_name="docling_parse",
                error_message="docling-parse could not load document: generic backend crash",
                category=FailureCategory.BACKEND_FAILURE,
                page_no=None,
            )],
            status=ConversionStatus.FAILURE,
        )))
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        record(1, [block("Recovered page 1", (40, 40, 200, 80))], image=crops[0][2]),
    ]))
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "res-no-repair"))
    md = ocr.run(execution, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL))
    assert writer_calls == []
    assert "Recovered page 1" in md


def test_resolve_calls_classify_pages_at_most_once(tmp_path, monkeypatch):
    pdf = _mixed_four_page_pdf(tmp_path)
    calls = []
    orig = ocr.classify_pages
    monkeypatch.setattr(ocr, "classify_pages", lambda *a, **kw: (calls.append((a, kw)), orig(*a, **kw))[1])
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya"))
    assert execution.transcriber == "hybrid"
    assert execution.ocr_pages == (2, 3)
    assert len(calls) == 1


def test_pages_tree_predicates_ignore_unrelated_event_loop_errors():
    from kei_exp.transcription.native import _is_pages_tree_exception, _is_pages_tree_failure

    assert _is_pages_tree_exception(RuntimeError("Event loop is closed")) is False
    assert _is_pages_tree_exception(RuntimeError("Loop detected in /Pages structure (getAllPages)")) is True

    event_loop_res = SimpleNamespace(
        status=ConversionStatus.FAILURE,
        pages=[],
        errors=[ErrorItem(
            component_type=DoclingComponentType.DOCUMENT_BACKEND,
            module_name="asyncio",
            error_message="Event loop is closed",
            category=FailureCategory.UNKNOWN,
            page_no=None,
        )],
    )
    assert _is_pages_tree_failure(event_loop_res) is False

    pages_loop_res = SimpleNamespace(
        status=ConversionStatus.FAILURE,
        pages=[],
        errors=[ErrorItem(
            component_type=DoclingComponentType.DOCUMENT_BACKEND,
            module_name="docling_parse",
            error_message="Loop detected in /Pages structure (getAllPages)",
            category=FailureCategory.BACKEND_FAILURE,
            page_no=None,
        )],
    )
    assert _is_pages_tree_failure(pages_loop_res) is True


def test_blank_white_raster_whole_page_ocr_empty_succeeds_while_ink_raster_fails(tmp_path, monkeypatch):
    # Page 1: native text; Page 2: pure white raster image (ink == 0).
    white_pdf = tmp_path / "white-raster.pdf"
    objects_pdf(white_pdf, [
        [("text", "Page 1 native.", 72, 760, FILL)],
        [("image", 0, 0, 595, 842)],
    ])
    doc = DoclingDocument(name="white-raster")
    doc.add_page(page_no=1, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 native.", prov=ProvenanceItem(
        page_no=1, charspan=(0, 14), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc, pages=[SimpleNamespace(page_no=1)], errors=[], status=ConversionStatus.SUCCESS)))
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        record(1, [], image=crops[0][2]),
    ]))
    run_white = tmp_path / "run-white"
    exec_white = ocr.resolve(RunParams(pdf=white_pdf, model="surya", result_dir=run_white / "result"))
    md = ocr.run(exec_white, lambda _: None)
    assert "Page 1 native." in md
    assert read_manifest(run_white / "result").status == "success"

    # Now add a real dark raster on Page 2 (ink > 0) and confirm empty Surya output STILL fails incomplete.
    ink_pdf = tmp_path / "ink-raster.pdf"
    objects_pdf(ink_pdf, [[("text", "Page 1 native.", 72, 760, FILL)], []])
    with pdfium.PdfDocument(str(ink_pdf)) as pdf_doc:
        page2 = pdf_doc[1]
        bmp = pdfium.PdfBitmap.from_pil(Image.new("RGB", (40, 20), "black"))
        img = pdfium.PdfImage.new(pdf_doc)
        img.set_bitmap(bmp)
        img.set_matrix(pdfium.PdfMatrix(400, 0, 0, 400, 80, 200))
        page2.insert_obj(img)
        page2.gen_content()
        page2.close()
        pdf_doc.save(ink_pdf)
        bmp.close()
    exec_ink = ocr.resolve(RunParams(pdf=ink_pdf, model="surya", result_dir=tmp_path / "run-ink" / "result"))
    with pytest.raises(IncompleteConversionError, match="whole-page OCR crop 1 returned no text"):
        ocr.run(exec_ink, lambda _: None)


def test_hybrid_escalated_result_is_adopted_even_when_before_ocr_server_is_down(tmp_path, monkeypatch):
    from kei_exp.failures import TransientBackendError

    pdf = tmp_path / "hybrid-adopt-server-down.pdf"
    objects_pdf(pdf, [
        [("text", "Page 1 text", 72, 720, FILL)],
        [("image", 0, 0, 595, 842)],
        [("text", "Page 3 text", 72, 720, FILL)],
    ])
    doc = DoclingDocument(name="drop-p3")
    doc.add_page(page_no=1, size=Size(width=595, height=842))
    doc.add_text(label=DocItemLabel.TEXT, text="Page 1 text", prov=ProvenanceItem(
        page_no=1, charspan=(0, 11), bbox=BoundingBox(l=72, t=60, r=300, b=80, coord_origin=CoordOrigin.TOPLEFT)))
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=doc, pages=[SimpleNamespace(page_no=1)], errors=[], status=ConversionStatus.PARTIAL_SUCCESS)))
    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe", lambda request, crops, emit: Transcription({}, [
        record(n, [block(f"OCR page {pno}", (40, 40, 200, 80))], image=img)
        for n, (pno, _, img) in enumerate(crops, 1)
    ]))

    monkeypatch.setattr(runs, "RUNS", tmp_path / "runs")
    runs.RUNS.mkdir(exist_ok=True)
    run_a = runs.RUNS / "run-a"
    run_b = runs.RUNS / "run-b"
    src_sha = hashlib.sha256(pdf.read_bytes()).hexdigest()
    for rdir in (run_a, run_b):
        rdir.mkdir(parents=True, exist_ok=True)
        (rdir / "input.pdf").write_bytes(pdf.read_bytes())
        (rdir / "params.json").write_text(f'{{"source_sha256": "{src_sha}"}}', encoding="utf-8")

    md_a = ocr.run(ocr.resolve(RunParams(pdf=run_a / "input.pdf", model="surya", result_dir=run_a / "result")),
                   lambda _: None)

    def broken_server():
        raise TransientBackendError("OCR server is down")

    monkeypatch.setattr(ocr.TRANSCRIBERS["surya"], "transcribe",
                        lambda *a: pytest.fail("adopted result must not call Surya"))
    exec_b = ocr.resolve(RunParams(pdf=run_b / "input.pdf", model="surya", result_dir=run_b / "result"))
    md_b = ocr.run(
        exec_b,
        lambda _: None,
        adopt=lambda fp, pgs: reuse.adopt_result(
            fp, exec_b.result_dir, source_sha256=src_sha, source_name="input.pdf",
            page_count=3, pages=pgs, own=run_b),
        before_ocr=broken_server,
    )
    assert md_b == md_a


def test_native_repair_retry_checks_deadline_and_should_stop(tmp_path, monkeypatch):
    from kei_exp.transcription import native as native_mod

    pdf = tmp_path / "repair-deadline.pdf"
    text_pdf(pdf, [["Page 1 native."]])
    raw = pdf.read_bytes()
    convert_calls = []
    stop_flag = False

    def fake_convert(source, **kwargs):
        nonlocal stop_flag
        convert_calls.append(source)
        stop_flag = True  # deadline/cancel fires during the initial failing conversion
        return SimpleNamespace(
            document=DoclingDocument(name="failed"),
            pages=[],
            errors=[ErrorItem(
                component_type=DoclingComponentType.DOCUMENT_BACKEND,
                module_name="docling_parse",
                error_message="Loop detected in /Pages structure (getAllPages)",
                category=FailureCategory.BACKEND_FAILURE,
                page_no=None,
            )],
            status=ConversionStatus.FAILURE,
        )

    monkeypatch.setattr(native_mod, "DocumentConverter", lambda **_: SimpleNamespace(convert=fake_convert))
    monkeypatch.setattr(native_mod, "inspect_pages_tree", lambda src: (raw, True))

    execution = ocr.resolve(RunParams(pdf=pdf, model="surya"))
    with pytest.raises(ConversionError, match="cancelled|deadline"):
        ocr.run(execution, lambda _: None, should_stop=lambda: stop_flag)
    assert len(convert_calls) == 1  # aborted before repair+retry conversion ran


def test_generic_docling_error_on_nonempty_pages_cycle_still_blocks_ocr_escalation(tmp_path, monkeypatch):
    base_pdf = tmp_path / "base.pdf"
    text_pdf(base_pdf, [["Page 1 native."]])
    writer = PdfWriter(clone_from=PdfReader(BytesIO(base_pdf.read_bytes())))
    root_ref = writer._root_object["/Pages"].indirect_reference
    root_obj = root_ref.get_object()
    page_ref = root_obj["/Kids"][0]
    sub = DictionaryObject({
        NameObject("/Type"): NameObject("/Pages"),
        NameObject("/Parent"): root_ref,
        NameObject("/Kids"): ArrayObject([page_ref]),
        NameObject("/Count"): NumberObject(1),
    })
    sub_ref = writer._add_object(sub)
    page_ref.get_object()[NameObject("/Parent")] = sub_ref
    root_obj[NameObject("/Kids")] = ArrayObject([sub_ref, sub_ref])
    root_obj[NameObject("/Count")] = NumberObject(2)
    bad_pdf = tmp_path / "nonempty-generic-err.pdf"
    with bad_pdf.open("wb") as handle:
        writer.write(handle)

    # Case 1: Docling raises an unrelated exception string (not matching _is_pages_tree_exception)
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("unexpected decoder error"))))
    probes = []
    exec1 = ocr.resolve(RunParams(pdf=bad_pdf, model="surya", result_dir=tmp_path / "res-exc" / "result"))
    with pytest.raises(IncompleteConversionError) as exc_info:
        ocr.run(exec1, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))
    assert probes == []
    assert exc_info.value.pages_tree_repair["applied"] is False
    assert exc_info.value.pages_tree_repair["pages_tree_defect"] is True

    # Case 2: Docling returns FAILURE with a generic error string (not matching _is_pages_tree_failure)
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: SimpleNamespace(
            document=DoclingDocument(name="failed"),
            pages=[],
            errors=[ErrorItem(
                component_type=DoclingComponentType.DOCUMENT_BACKEND,
                module_name="docling_parse",
                error_message="unknown pdf error",
                category=FailureCategory.UNKNOWN,
                page_no=None,
            )],
            status=ConversionStatus.FAILURE,
        )))
    exec2 = ocr.resolve(RunParams(pdf=bad_pdf, model="surya", result_dir=tmp_path / "res-fail" / "result"))
    with pytest.raises(IncompleteConversionError) as fail_info:
        ocr.run(exec2, lambda _: None, ocr_fallback=OcrFallback(model="surya", url=DEFAULT_URL, probe=probes.append))
    assert probes == []
    assert fail_info.value.pages_tree_repair["applied"] is False
    assert fail_info.value.pages_tree_repair["pages_tree_defect"] is True


def test_repair_retry_exception_preserves_pages_tree_repair_and_timings(tmp_path, monkeypatch):
    import json
    from kei_exp.transcription import native as native_mod

    pdf = tmp_path / "retry-raises.pdf"
    text_pdf(pdf, [["Page 1 native."]])
    raw = pdf.read_bytes()
    calls = []

    def fake_convert(source, **kwargs):
        calls.append(source)
        if len(calls) == 1:
            return SimpleNamespace(
                document=DoclingDocument(name="failed"),
                pages=[],
                errors=[ErrorItem(
                    component_type=DoclingComponentType.DOCUMENT_BACKEND,
                    module_name="docling_parse",
                    error_message="Loop detected in /Pages structure (getAllPages)",
                    category=FailureCategory.BACKEND_FAILURE,
                    page_no=None,
                )],
                status=ConversionStatus.FAILURE,
            )
        raise RuntimeError("docling retry crashed")

    monkeypatch.setattr(native_mod, "DocumentConverter", lambda **_: SimpleNamespace(convert=fake_convert))
    monkeypatch.setattr(native_mod, "inspect_pages_tree", lambda src: (raw, True))

    debug_dir = tmp_path / "debug"
    execution = ocr.resolve(RunParams(pdf=pdf, model="surya", result_dir=tmp_path / "res" / "result",
                                      debug_dir=debug_dir))
    with pytest.raises(IncompleteConversionError) as exc_info:
        ocr.run(execution, lambda _: None)
    assert len(calls) == 2
    repair = exc_info.value.pages_tree_repair
    assert repair["applied"] is True
    assert repair["pages_tree_defect"] is True
    assert repair["initial_failure_seconds"] >= 0
    assert repair["repair_retry_seconds"] >= 0
    assert "RuntimeError: docling retry crashed" in repair["retry_error"]
    report = json.loads((debug_dir / "report.json").read_text(encoding="utf-8"))
    assert report["pages_tree_repair"]["applied"] is True
    assert report["pages_tree_repair"]["repair_retry_seconds"] == repair["repair_retry_seconds"]


def test_ocr_prefetch_respects_batch_bytes_pdfium_lock_artwork_recovery_and_closes_on_cancel(tmp_path, monkeypatch):
    import threading
    from kei_exp.regions import Region
    from kei_exp.transcription.types import ArtworkNeedsContext, Execution

    open_images = set()
    img_lock = threading.Lock()
    render_active = 0
    render_overlap_detected = False

    class _FakePageSource:
        def page(self, number):
            return SimpleNamespace(page_no=number)

    render_calls = []

    def _fake_render_region(page, region, dpi):
        nonlocal render_active, render_overlap_detected
        with img_lock:
            render_active += 1
            if render_active > 1:
                render_overlap_detected = True
        try:
            render_calls.append((page.page_no, region.bbox))
            return _TrackedImg(size=(100, 100), idx=len(render_calls))
        finally:
            with img_lock:
                render_active -= 1

    class _TrackedImg:
        def __init__(self, size=(100, 100), idx=0):
            self.size = size
            self.idx = idx
            self.closed = False
            with img_lock:
                open_images.add(id(self))

        def close(self):
            self.closed = True
            with img_lock:
                open_images.discard(id(self))

    monkeypatch.setattr(ocr, "render_region", _fake_render_region)
    # Budget allows 2 * 60000 = 120000 bytes; BATCH_BYTES // 2 = 60000 -> 1 crop per batch,
    # active + prefetched = 120000 <= BATCH_BYTES (120000).
    monkeypatch.setattr(ocr, "CROP_BYTES", 6)
    monkeypatch.setattr(ocr, "BATCH_BYTES", 120_000)

    plans = [
        (i + 1, Region("figure", (10.0, 10.0, 110.0, 110.0), i, 0.5), (100, 100))
        for i in range(4)
    ]
    costs = ocr.crop_costs(plans)
    assert costs == [60_000, 60_000, 60_000, 60_000]
    inputs = ocr.inventory([1, 2, 3, 4], plans, None)
    execution = Execution(
        pdf=tmp_path / "doc.pdf",
        transcriber="fake_prefetch",
        model="surya",
        repo="fake/surya",
        url="http://unused",
        cut="auto",
        layout_model=None,
        crop_dpi=250,
        max_image_size=None,
        max_output_tokens=None,
        stream=False,
        pages=None,
        debug_dir=None,
        result_dir=None,
        page_source="pdf",
        ingest_dir=None,
    )

    transcribe_open_counts = []
    recovered_done = False

    class _FakeTranscriber:
        def transcribe(self, call, crops, emit):
            nonlocal recovered_done
            with img_lock:
                transcribe_open_counts.append(len(open_images))
            if call.batch == (2, 2) and not recovered_done:
                recovered_done = True
                raise ArtworkNeedsContext((2,))
            pages = [
                PageRecord(
                    page=n, region=None, image=None, seconds=0.01, input_tokens=1, output_tokens=1,
                    stop="stop", capped=False, stats={}, markdown=f"p{n}", text=f"p{n}", incomplete=None,
                    payload={}, source_page=None,
                )
                for n in range(call.batch[0], call.batch[1] + 1)
            ]
            return Transcription({}, pages)

    monkeypatch.setitem(ocr.TRANSCRIBERS, "fake_prefetch", _FakeTranscriber())

    def _recover(ordinal):
        return (ordinal, Region("figure", (0.0, 0.0, 100.0, 100.0), ordinal - 1, 0.5), (100, 100))

    # 1) Normal run with prefetch=True via KEI_OCR_PREFETCH=1 + artwork recovery succeeds with 0 open images left
    monkeypatch.setenv("KEI_OCR_PREFETCH", "1")
    out = ocr.transcribe(execution, "fake_prefetch", inputs, list(plans), costs, _FakePageSource(), lambda _: None, None,
                         recover=_recover)
    assert [p.page for p in out.pages] == [1, 2, 3, 4]
    assert not render_overlap_detected
    assert open_images == set()
    # Active (1) + at most 1 prefetched = <= 2 images open simultaneously (<= BATCH_BYTES)
    assert max(transcribe_open_counts) <= 2

    # 2) Huge batch (> BATCH_BYTES // 2) skips prefetching next batch so active + prefetched never exceeds BATCH_BYTES
    open_images.clear()
    transcribe_open_counts.clear()
    monkeypatch.setattr(ocr, "BATCH_BYTES", 80_000)  # 60_000 + 60_000 = 120_000 > 80_000
    ocr.transcribe(execution, "fake_prefetch", inputs, list(plans), costs, _FakePageSource(), lambda _: None, None,
                   prefetch=True)
    assert transcribe_open_counts == [1, 1, 1, 1]
    assert open_images == set()

    # 3) Cancel mid-run while batch k+1 is prefetched closes BOTH active and prefetched images cleanly
    open_images.clear()
    monkeypatch.setattr(ocr, "BATCH_BYTES", 120_000)

    class _Cancelled(RuntimeError):
        pass

    cancel_seen = 0

    def _cancel_emit(ev):
        nonlocal cancel_seen
        if ev.get("type") == "cancel_point":
            cancel_seen += 1
            if cancel_seen == 2:
                raise _Cancelled("stopped")

    with pytest.raises(_Cancelled):
        ocr.transcribe(execution, "fake_prefetch", inputs, list(plans), costs, _FakePageSource(), _cancel_emit, None,
                       prefetch=True)
    assert open_images == set()

    # 4) ConversionError inside transcriber closes active + prefetched images cleanly
    open_images.clear()

    class _FailingTranscriber:
        def transcribe(self, call, crops, emit):
            raise ConversionError("boom")

    monkeypatch.setitem(ocr.TRANSCRIBERS, "fake_prefetch", _FailingTranscriber())
    with pytest.raises(ConversionError, match="boom"):
        ocr.transcribe(execution, "fake_prefetch", inputs, list(plans), costs, _FakePageSource(), lambda _: None, None,
                       prefetch=True)
    assert open_images == set()





