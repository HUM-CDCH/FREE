"""Native PDF text (kei_exp.transcription.native), with no vLLM server: the text-layer classification of whole PDFs
and selected ranges, the page-bound Docling pipeline that keeps a paragraph hyphenated across a page break, the
per-block provenance a born-digital page publishes — its branches over a hand-built document that needs no
conversion, its geometry over the fixture's own pages — and the native path through resolve(), the worker's
conversion steps and the CLI, which must neither start a server nor cut nor OCR anything.

Two full conversions of the eight-page digital fixture run here, the worker steps' and the CLI's, tens of seconds of
docling on CPU each; the CLI's result directory is a module-scoped fixture, so the geometry assertions add one
conversion to this module, not one per test."""
import ctypes
import hashlib
import json
import re
import unicodedata
from html import unescape
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pypdfium2 as pdfium
import pytest
from docling.datamodel.base_models import ConversionStatus, InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling.pipeline.standard_pdf_pipeline import StandardPdfPipeline
from docling_core.types.doc import (
    BoundingBox,
    ContentLayer,
    CoordOrigin,
    DocItemLabel,
    DoclingDocument,
    GroupLabel,
    ProvenanceItem,
    Size,
    TableCell,
    TableData,
)
from PIL import Image

import kei_exp.convert as conversion
from kei_exp import runs, runtime
from kei_exp.geometry import CropTransform
from kei_exp.kie.stages import ocr
from kei_exp.kie.stages.ocr import TRANSCRIBERS, resolve
from kei_exp.models import DEFAULT_OCR_MODEL, MODELS
from kei_exp.pagefile import read_manifest, read_page
from kei_exp.result import _segments  # the seam rule an empty block list feeds: one coarse segment, never none
from kei_exp.transcription.native import blocks_of, native_regions
from kei_exp.transcription.types import PageRecord, RunParams
from kei_exp.workflows import convert as workflow
from tests.helpers import kei as kei_helper
from tests.helpers.pdfs import text_pdf


def _words(text: str) -> str:
    """Text as one line of comparable words: composed, without the marks pdfium leaves at a hyphenated break."""
    return " ".join(unicodedata.normalize("NFKC", text).replace("\x02", "").replace("­", "").split())


def _opening(markdown: str) -> str:
    """How a page's accepted Markdown opens, as words: its first line without its heading, list or table marker
    and without Markdown's own escaping, which the segments' text does not carry."""
    line = next((line for line in markdown.splitlines() if line.strip()), "")
    return _words(unescape(re.sub(r"^[#\->*|\s]+", "", line)).replace("\\", ""))


@pytest.fixture(scope="module")
def font() -> Path | None:
    """A TrueType font installed on this machine, when there is one: text_pdf keeps a soft hyphen only with it."""
    fonts = [directory for directory in (Path("/usr/share/fonts"), Path.home() / ".fonts") if directory.is_dir()]
    return next((path for directory in fonts
                 for name in ("DejaVuSans.ttf", "NotoSans-Regular.ttf", "LiberationSans-Regular.ttf")
                 for path in directory.rglob(name)), None)


@pytest.fixture
def mixed_pdf(digital_pdf, scan_pdf, tmp_path) -> Path:
    """The first page of the digital fixture followed by the first page of the scan."""
    path = tmp_path / "mixed.pdf"
    with (
        pdfium.PdfDocument.new() as mixed,
        pdfium.PdfDocument(str(digital_pdf)) as native_pdf,
        pdfium.PdfDocument(str(scan_pdf)) as scanned_pdf,
    ):
        mixed.import_pages(native_pdf, pages=[0])
        mixed.import_pages(scanned_pdf, pages=[0])
        mixed.save(path)
    return path


def test_the_fixture_pdfs_are_a_digital_pdf_and_a_scan(digital_pdf, scan_pdf):
    assert native_regions(digital_pdf) == () and native_regions(scan_pdf) is None


@pytest.mark.live_model
def test_a_paragraph_hyphenated_across_a_page_break_stays_on_its_pages_hyphen_included(font, tmp_path):
    # A paragraph hyphenated across a page break: Docling's standard pipeline merges it into one item whose
    # provenance charspans are two characters off where the join dropped the hyphen (docling 2.127), so the native
    # transcriber runs a pipeline that never merges across pages and each page's text is exactly what it prints,
    # hyphen included. With a TrueType font at hand, a soft hyphen (Docling's other split-word join) is covered too.
    prose = ["carries a paragraph of ordinary prose that", "runs on for a few lines before the page ends"]
    fixture = [["The first page " + prose[0], prose[1], "in the middle of a word, printed as Rechenzent-"],
               ["rum and the second page " + prose[0], prose[1],
                "in the middle of a word, at a soft hyphen: Rechenzent­"],
               ["rum and the third page " + prose[0], "closes the paragraph on a last line."]]
    if font is None:
        print("No TrueType font found: the second page break is checked at a hard hyphen too")
        fixture[1][-1] = fixture[1][-1].replace("­", "-")
    text_pdf(tmp_path / "hyphen.pdf", fixture, font)
    options = PdfPipelineOptions(do_ocr=False, force_backend_text=True)
    plain = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_cls=StandardPdfPipeline,
                                                                                pipeline_options=options)})
    spanning = [sorted({prov.page_no for prov in item.prov})
                for item in plain.convert(tmp_path / "hyphen.pdf").document.texts
                if len({prov.page_no for prov in item.prov}) > 1]
    assert spanning == [[1, 2, 3]], spanning  # the fixture is a real merge case: one item over the three pages
    native = TRANSCRIBERS["native"].transcribe(resolve(RunParams(pdf=tmp_path / "hyphen.pdf", model="surya")), None,
                                               lambda event: None)
    assert [record.source_page for record in native.pages] == [1, 2, 3] and native.incomplete is None, \
        native.incomplete
    for record, lines in zip(native.pages, fixture):
        assert " ".join(record.text.split()) == " ".join(lines), (record.source_page, record.text)
        assert " ".join(record.markdown.split()) == " ".join(lines), (record.source_page, record.markdown)


def test_a_native_page_cannot_make_a_following_scanned_page_disappear(mixed_pdf):
    # A native page cannot make a following scanned page disappear; selected ranges are classified separately.
    assert native_regions(mixed_pdf) is None
    assert native_regions(mixed_pdf, (1, 1)) == ()
    assert native_regions(mixed_pdf, (2, 2)) is None


def test_a_page_sized_raster_with_some_embedded_text_still_takes_the_scan_path(digital_pdf, tmp_path):
    # A page-sized raster with some embedded text must still take the scan path.
    with pdfium.PdfDocument(str(digital_pdf)) as overlay:
        page = overlay[0]
        bitmap = pdfium.PdfBitmap.from_pil(Image.new("RGB", (8, 8), "white"))
        image = pdfium.PdfImage.new(overlay)
        image.set_bitmap(bitmap)
        width, height = page.get_size()
        image.set_matrix(pdfium.PdfMatrix(width, 0, 0, height, 0, 0))
        page.insert_obj(image)
        page.gen_content()
        overlay.save(tmp_path / "overlay.pdf")
        bitmap.close()
        page.close()
    assert native_regions(tmp_path / "overlay.pdf") is None


@pytest.mark.parametrize("share,page_source,overlay,rotation,pages,route", [
    (.49, "pdf", False, 0, None, "hybrid"),
    (.50, "pdf", False, 0, None, "hybrid"),
    (.53, "pdf", False, 0, None, "hybrid"),
    (.53, "ingest", False, 0, None, "surya"),
    (.53, "pdf", True, 0, None, "hybrid"),
    (1., "pdf", True, 0, None, "hybrid"),
    (.53, "pdf", False, 90, None, "hybrid"),
    (.53, "pdf", False, 0, (1, 1), "native"),
    (.53, "pdf", False, 0, (2, 2), "hybrid"),
])
def test_large_artwork_preserves_native_prose_without_changing_scan_or_book_routes(
        tmp_path, share, page_source, overlay, rotation, pages, route):
    # A textless raster beside native prose is artwork even above half a page; overlapping native text
    # remains a possible scan overlay, routing mixed native+overlay/rotated PDFs as hybrid with whole-page OCR
    # for the overlay/rotated page. Book processing retains its original split/gutter route.
    path = tmp_path / "native.pdf"
    text_pdf(path, [["Native cover title."], ["Native second-page heading."]])
    output = tmp_path / "artwork.pdf"
    with pdfium.PdfDocument(path) as document:
        page = document[1]
        width, height = page.get_size()
        image_width = width if share == 1 else 450
        image_height = share * width * height / image_width
        left = 0 if share == 1 else 50
        bottom = 0 if share == 1 else (800 - image_height if overlay else 100)
        with Image.new("RGB", (40, 60), "white") as pixels:
            bitmap = pdfium.PdfBitmap.from_pil(pixels)
            artwork = pdfium.PdfImage.new(document)
            artwork.set_bitmap(bitmap)
            artwork.set_matrix(pdfium.PdfMatrix(image_width, 0, 0, image_height, left, bottom))
            page.insert_obj(artwork)
            page.gen_content()
            page.set_rotation(rotation)
            document.save(output)
            bitmap.close()
        page.close()
    execution = resolve(RunParams(pdf=output, model="surya", page_source=page_source, pages=pages))
    assert execution.transcriber == route
    if route == "hybrid":
        if overlay or rotation:
            assert execution.ocr_pages == (2,) and execution.ocr_regions == ()
        else:
            region, = execution.ocr_regions
            assert region.page == 2
            assert region.bbox == pytest.approx((left, height - bottom - image_height,
                                                left + image_width, height - bottom))
    if page_source == "ingest":
        assert execution.page_source == "ingest" and execution.cut == "auto"


def test_resolve_makes_the_execution_choice_once_following_the_selected_range(digital_pdf, scan_pdf, mixed_pdf):
    # resolve() makes the execution choice once: native text for the digital PDF, the record's transcriber for the
    # scan, and hybrid with whole-page OCR for a mixed native+scan selection, following the selected page range;
    # a native execution carries no model, server, cut or image knob, whatever the request asked for.
    assert resolve(RunParams(pdf=digital_pdf, model="surya")).transcriber == "native"
    assert resolve(RunParams(pdf=scan_pdf, model="surya")).transcriber == "surya"
    mixed = resolve(RunParams(pdf=mixed_pdf, model="surya"))
    assert mixed.transcriber == "hybrid" and mixed.ocr_pages == (2,)
    assert resolve(RunParams(pdf=mixed_pdf, model="surya", pages=(1, 1))).transcriber == "native"
    assert resolve(RunParams(pdf=mixed_pdf, model="surya", pages=(2, 2))).transcriber == "surya"
    native = resolve(RunParams(pdf=digital_pdf, model="surya", pages=(2, 3), max_image_size=800, crop_dpi=300))
    assert (native.model, native.repo, native.url, native.cut, native.layout_model, native.crop_dpi) == \
        (None, None, None, "none", None, None)
    assert native.max_image_size is None and native.stream is False and native.pages == (2, 3)


@pytest.mark.parametrize("size, needs_ocr", [(200, True), (10, False)])
def test_textless_vector_form_on_a_native_page_needs_ocr_unless_it_is_small_artwork(tmp_path, size, needs_ocr):
    """A table drawn as outlines has no PDF text, even though the surrounding prose does."""
    raw = pdfium.raw
    path = tmp_path / "embedded.pdf"
    text_pdf(path, [["Text outside the outlined table."]])
    with pdfium.PdfDocument.new() as artwork, pdfium.PdfDocument(path) as doc:
        source = artwork.new_page(size, size)
        rect = raw.FPDFPageObj_CreateNewRect(0, 0, size, size)
        raw.FPDFPath_SetDrawMode(rect, 1, 0)
        raw.FPDFPage_InsertObject(source, rect)
        source.gen_content()
        xobject = raw.FPDF_NewXObjectFromPage(doc, artwork, 0)
        form = raw.FPDF_NewFormObjectFromXObject(xobject)
        raw.FPDFPageObj_Transform(form, 1, 0, 0, 1, 72, 400)
        page = doc[0]
        raw.FPDFPage_InsertObject(page, form)
        page.gen_content()
        doc.save(tmp_path / "with-form.pdf")
        page.close()
        raw.FPDF_CloseXObject(xobject)
        source.close()
    assert (native_regions(tmp_path / "with-form.pdf") == ()) is not needs_ocr
    execution = resolve(RunParams(pdf=tmp_path / "with-form.pdf", model="surya"))
    assert execution.transcriber == ("hybrid" if needs_ocr else "native")


FILL, INVISIBLE, CLIP = (pdfium.raw.FPDF_TEXTRENDERMODE_FILL, pdfium.raw.FPDF_TEXTRENDERMODE_INVISIBLE,
                         pdfium.raw.FPDF_TEXTRENDERMODE_CLIP)


def objects_pdf(path: Path, pages: list[list[tuple]], font: Path | None = None) -> Path:
    """A4 pages of ("text", line, x, y, render mode), ("image", x, y, width, height) and ("path", x, y, width, height)
    objects. The image is a blank raster: routing reads where objects are and which text is painted, not pixels."""
    raw = pdfium.raw
    bitmaps = []
    with pdfium.PdfDocument.new() as pdf:
        if font is not None:
            data = font.read_bytes()
            loaded = raw.FPDFText_LoadFont(pdf, (ctypes.c_ubyte * len(data)).from_buffer_copy(data), len(data),
                                           raw.FPDF_FONT_TRUETYPE, 1)
        for objects in pages:
            page = pdf.new_page(595, 842)
            for kind, *spec in objects:
                if kind == "text":
                    line, x, y, mode = spec
                    obj = raw.FPDFPageObj_CreateTextObj(pdf, loaded, 11.0) if font is not None else \
                        raw.FPDFPageObj_NewTextObj(pdf, b"Helvetica", 11.0)
                    text = (line + "\0").encode("utf-16-le")
                    raw.FPDFText_SetText(obj, ctypes.cast((ctypes.c_ubyte * len(text)).from_buffer_copy(text),
                                                          raw.FPDF_WIDESTRING))
                    raw.FPDFTextObj_SetTextRenderMode(obj, mode)
                    raw.FPDFPageObj_Transform(obj, 1, 0, 0, 1, x, y)
                    raw.FPDFPage_InsertObject(page, obj)
                elif kind == "image":
                    x, y, width, height = spec
                    with Image.new("RGB", (40, 20), "white") as pixels:
                        bitmaps.append(pdfium.PdfBitmap.from_pil(pixels))
                    image = pdfium.PdfImage.new(pdf)
                    image.set_bitmap(bitmaps[-1])
                    image.set_matrix(pdfium.PdfMatrix(width, 0, 0, height, x, y))
                    page.insert_obj(image)
                else:
                    rect = raw.FPDFPageObj_CreateNewRect(*spec)
                    raw.FPDFPath_SetDrawMode(rect, 1, 0)
                    raw.FPDFPage_InsertObject(page, rect)
            page.gen_content()
            page.close()
        pdf.save(path)
    for bitmap in bitmaps:
        bitmap.close()
    return path


PROSE = ("text", "Printed native prose of this page.", 72, 780, FILL)
NOTE = ("text", "Hidden layer note", 400, 60, INVISIBLE)  # over empty space, clear of every other object


@pytest.mark.parametrize("embedded", [False, True], ids=["standard font", "embedded font"])
@pytest.mark.parametrize("before", [0, 1], ids=["first page", "after a native page"])
@pytest.mark.parametrize("share, page_source", [(.02, "pdf"), (.2, "pdf"), (.6, "pdf"), (.6, "ingest")])
@pytest.mark.parametrize("body", [False, True], ids=["raster alone", "beside prose"])
def test_an_unpainted_note_never_changes_how_a_page_with_a_printed_raster_is_read(
        tmp_path, font, embedded, before, share, page_source, body):
    # An invisible (render mode 3) note prints nothing. Over empty space it cannot make a page whose only printed
    # matter is a raster read natively and lose that raster's text: every route is the one without the note.
    if embedded and font is None:
        pytest.skip("no TrueType font installed")
    raster = ("image", 72, 100, 450, share * 595 * 842 / 450)
    routes = {}
    for hidden in (False, True):
        pages = [[PROSE]] * before + [[PROSE] * body + [raster] + [NOTE] * hidden]
        path = objects_pdf(tmp_path / f"hidden-{hidden}.pdf", pages, font if embedded else None)
        execution = resolve(RunParams(pdf=path, model="surya", page_source=page_source))
        routes[hidden] = execution.transcriber, execution.ocr_regions
    # The existing rules: a page printing no text is a scan (whole-page OCR in hybrid when paired with a native page
    # on pdf); small artwork beside prose stays native, larger artwork is OCR'd in place, and a book's large raster
    # keeps its scan route.
    expected = ("hybrid" if before and not body and page_source == "pdf"
                else "surya" if not body or page_source == "ingest" else "native" if share < .05 else "hybrid")
    assert routes[False][0] == expected
    assert routes[True] == routes[False]


FIGURE = ("image", 72, 300, 300, 200)  # 12% of the page
FIGURE_LAYER = ("text", "Words the figure prints", 100, 400, INVISIBLE)  # an OCR layer over the figure


@pytest.mark.parametrize("pages, route", [
    pytest.param([[NOTE]], "surya", id="unpainted text alone prints nothing, like a blank page"),
    pytest.param([[]], "surya", id="a blank page"),
    pytest.param([[PROSE], [NOTE]], "native", id="an unpainted page among native pages is skipped like a blank one"),
    pytest.param([[PROSE], []], "native", id="a blank page among native pages"),
    pytest.param([[PROSE], [("image", 0, 0, 595, 842), ("text", "Scanned words", 72, 400, INVISIBLE)]], "hybrid",
                 id="an OCR-layered scan after a native page"),
    pytest.param([[PROSE, FIGURE, FIGURE_LAYER]], "native", id="an OCR-layered figure beside prose keeps its layer"),
    pytest.param([[FIGURE, FIGURE_LAYER]], "surya", id="an OCR-layered figure that is all the page prints"),
    pytest.param([[("path", 72, 300, 300, 200), ("text", "Outlined words", 100, 400, INVISIBLE)]], "surya",
                 id="outlined glyphs under a search layer"),
    pytest.param([[("text", "Slug", 700, 400, FILL), ("image", 72, 100, 100, 100)]], "surya",
                 id="painted text off the displayed page prints nothing on it"),
    pytest.param([[("text", "Slug", 700, 400, FILL), ("path", 72, 300, 300, 200)]], "surya",
                 id="painted text off the page beside outlines"),
    pytest.param([[("text", "Clipping text", 72, 780, CLIP), ("image", 72, 100, 100, 50)]], "native",
                 id="a clipping-only (mode 7) line is unchanged: still counted as the page's text"),
])
def test_only_painted_text_makes_a_page_native(tmp_path, pages, route):
    # Pages are routed on the text they print. Unpainted glyphs neither make a page native nor, alone, nonblank;
    # an OCR layer over a figure still covers that figure beside printed prose, and the clipping modes are unchanged.
    assert resolve(RunParams(pdf=objects_pdf(tmp_path / "objects.pdf", pages), model="surya")).transcriber == route


def test_native_empty_table_is_incomplete_not_a_successful_caption_only_parse(digital_pdf, monkeypatch):
    document = DoclingDocument(name="empty-table")
    document.add_page(page_no=1, size=Size(width=595, height=842))
    document.add_table(data=TableData(num_rows=0, num_cols=0, table_cells=[]), prov=ProvenanceItem(
        page_no=1, charspan=(0, 0), bbox=BoundingBox(l=10, t=10, r=300, b=200, coord_origin=CoordOrigin.TOPLEFT)))
    result = SimpleNamespace(document=document, pages=[SimpleNamespace(page_no=1)], errors=[],
                             status=ConversionStatus.SUCCESS)
    monkeypatch.setattr("kei_exp.transcription.native.DocumentConverter", lambda **_: SimpleNamespace(
        convert=lambda *args, **kwargs: result))
    outcome = TRANSCRIBERS["native"].transcribe(resolve(RunParams(pdf=digital_pdf, model="surya")), None, lambda _: None)
    assert "table has no readable cells" in outcome.incomplete


@pytest.mark.parametrize('error', [ValueError('unreadable PDF'), KeyError('/BBox'), pdfium.PdfiumError('bad form')])
def test_native_filter_failure_uses_original_and_marks_evidence_incomplete(digital_pdf, monkeypatch, error):
    document = DoclingDocument(name='fallback')
    document.add_page(page_no=1, size=Size(width=595, height=842))
    document.add_text(label=DocItemLabel.TEXT, text='A printed value: 34.51', prov=ProvenanceItem(
        page_no=1, charspan=(0, 22), bbox=BoundingBox(l=10, t=10, r=300, b=30, coord_origin=CoordOrigin.TOPLEFT)))
    def fail(path, pages):
        assert path == digital_pdf and pages == (1, 1)
        raise error
    def convert(source, **kwargs):
        assert source == digital_pdf and kwargs['page_range'] == (1, 1)
        return SimpleNamespace(document=document, pages=[SimpleNamespace(page_no=1)], errors=[],
                               status=ConversionStatus.SUCCESS)
    monkeypatch.setattr('kei_exp.transcription.native.visible_text_source', fail)
    monkeypatch.setattr('kei_exp.transcription.native.DocumentConverter', lambda **_: SimpleNamespace(convert=convert))
    outcome = TRANSCRIBERS['native'].transcribe(
        resolve(RunParams(pdf=digital_pdf, model='surya', pages=(1, 1))), None, lambda _: None)
    assert 'A printed value: 34.51' in outcome.pages[0].text
    assert 'native clipping filter failed' in outcome.pages[0].incomplete
    assert 'original PDF used' in outcome.incomplete


@pytest.mark.live_model
def test_the_native_worker_run_reads_the_pdf_without_a_server_a_cut_or_ocr(digital_pdf, tmp_path, monkeypatch):
    # The real native path must work without checking, starting, or calling the OCR server or cutter. The run asks
    # for no model, as Studio does when the researcher chose none: kei's default OCR model is what prepare_run
    # records, and the conversion's own resolution is what finds the text layer and runs natively — with no model,
    # so it never queries a server. The steps are called directly, as `convert` calls them: no DBOS, no database.
    monkeypatch.setattr(runs, "RUNS", tmp_path / "runs")
    monkeypatch.setattr(runs, "INBOX", tmp_path / "inbox")
    staged = runs.INBOX / "project-1" / "attempt-1.pdf"
    staged.parent.mkdir(parents=True)
    staged.write_bytes(digital_pdf.read_bytes())
    sha = hashlib.sha256(staged.read_bytes()).hexdigest()
    workflow_id = "kei-convert:ingest:project-1:attempt-1"
    requested = kei_helper.convert_request("project-1/attempt-1.pdf", sha, source_name=digital_pdf.name,
                                           debug=True)  # this test reads the debug report
    default = MODELS[DEFAULT_OCR_MODEL]
    with (
        patch.object(runtime, "loaded_model", side_effect=AssertionError("native PDF queried vLLM")),
        patch.object(ocr, "cut_pages", side_effect=AssertionError("native PDF was raster-cut")),
        patch.object(TRANSCRIBERS[default.kind], "transcribe", side_effect=AssertionError("native PDF used OCR")),
    ):
        params = workflow.prepare_run(workflow_id, requested, workflow.resolve_models(None, None))
        directory = runs.RUNS / params["id"]
        execution = runs.execution_for(directory, params)
        # The recorded request is what was asked for (the default model and cut); the execution is what runs.
        assert (params["transcriber"], params["model"], params["cut"]) == (default.kind, DEFAULT_OCR_MODEL, "auto")
        assert params["workflow_id"] == workflow_id and "extraction" not in params
        assert execution.transcriber == "native" and execution.pdf == directory / "input.pdf"
        assert execution.model is None and execution.cut == "none"
        output = workflow.convert_run(workflow_id, params)
    assert output["ok"] and output["run_id"] == params["id"] and output["page_count"] == params["page_count"]
    manifest = json.loads((directory / "result" / "result.json").read_text(encoding="utf-8"))
    assert manifest["source_name"] == digital_pdf.name
    assert manifest["recipe"]["source_sha256"] == params["source_sha256"] == sha
    # Page evidence comes from the claimed page: no word ending a page's text is printed only on the next
    # page and none opening it only on the previous one (pdfium's own text layer), so a paragraph Docling
    # merged across a page break is split back to its pages.
    word = re.compile(r"[^\W\d_]{5,}")

    def printed_words(text: str) -> set[str]:  # as pdfium reads them, joined across a hyphenated break
        text = unicodedata.normalize("NFKC", text)
        # pdfium marks a hyphen it read at a line break with \x02; a soft hyphen is invisible print
        return set(word.findall(text)) | set(word.findall(re.sub(r"[\x02­]|-\s*[\r\n]+\s*", "", text)))

    with pdfium.PdfDocument(str(digital_pdf)) as pdf:
        printed = {n + 1: printed_words(pdf[n].get_textpage().get_text_bounded()) for n in range(len(pdf))}
    for number, words in printed.items():
        page = json.loads((directory / "result" / "pages" / f"{number}.json").read_text(encoding="utf-8"))
        found = word.findall(" ".join(segment["text"] for segment in page["segments"]))
        leaked = [w for w in found[-25:] if w not in words and w in printed.get(number + 1, set())] + \
                 [w for w in found[:25] if w not in words and w in printed.get(number - 1, set())]
        assert not leaked, (number, leaked)
    report = json.loads((directory / "debug/report.json").read_text())
    assert report["transcriber"] == "native" and report["model"] is None and report["url"] is None
    assert report["cut"] == "none" and report["tokens"] == {"input": 0, "output": 0}
    assert report["layout_model"] is None
    assert len(report["pages"]) == params["page_count"]


@pytest.fixture
def synthetic() -> DoclingDocument:
    """A document built by hand, with one of every kind of item `blocks_of` decides about, so its branches are
    covered without a conversion: a running header and a page number on Docling's FURNITURE layer, text needing
    HTML escaping, a heading, a label it does not map, a table with a caption, a document index, and a bare
    picture. Page 2 exists and holds nothing; page 3 does not exist."""
    document = DoclingDocument(name="synthetic")
    for number in (1, 2):
        document.add_page(page_no=number, size=Size(width=200.0, height=400.0))

    def at(top: float, bottom: float, page_no: int = 1) -> ProvenanceItem:  # bottom-left, as Docling reports PDFs
        return ProvenanceItem(page_no=page_no, charspan=(0, 0),
                              bbox=BoundingBox(l=10, t=top, r=190, b=bottom, coord_origin=CoordOrigin.BOTTOMLEFT))

    cells = [TableCell(text=text, start_row_offset_idx=0, end_row_offset_idx=1,
                       start_col_offset_idx=column, end_col_offset_idx=column + 1)
             for column, text in enumerate(("x", "y"))]
    data = TableData(num_rows=1, num_cols=2, table_cells=cells)
    # The furniture the PDF pipeline files every running header and footer under, in the document order Docling
    # yields it: the header opens the page, the page number closes it.
    document.add_text(label=DocItemLabel.PAGE_HEADER, text="Bauer, Catalogue", prov=at(398, 392),
                      content_layer=ContentLayer.FURNITURE)
    document.add_text(label=DocItemLabel.TEXT, text="a & b <c>", prov=at(390, 370))
    document.add_heading(text="Head", level=1, prov=at(360, 350))
    document.add_text(label=DocItemLabel.REFERENCE, text="Bibliography", prov=at(340, 330))  # not in BLOCK_LABELS
    caption = document.add_text(label=DocItemLabel.CAPTION, text="Table 1: counts", prov=at(320, 310))
    document.add_table(data=data, prov=at(300, 200), caption=caption)
    document.add_table(data=data, prov=at(190, 120), label=DocItemLabel.DOCUMENT_INDEX)
    document.add_picture(prov=at(110, 20))
    document.add_text(label=DocItemLabel.PAGE_FOOTER, text="7", prov=at(14, 6),
                      content_layer=ContentLayer.FURNITURE)
    return document


def test_blocks_of_carries_every_item_that_holds_evidence_and_nothing_twice(synthetic):
    blocks = blocks_of(synthetic, 1)
    # The bare picture holds no evidence and is left out; the caption is serialised inside the table's own HTML,
    # so publishing the caption item as well would put that text on the page twice.
    assert [block["label"] for block in blocks] == ["PageHeader", "Text", "SectionHeader", "reference", "Table",
                                                    "TableOfContents", "PageFooter"]
    header, text, heading, unmapped, table, index, footer = blocks
    assert text["html"] == "<p>a &amp; b &lt;c&gt;</p>"  # a text item is its text, escaped, in a paragraph
    assert heading["html"] == "<p>Head</p>" and unmapped["html"] == "<p>Bibliography</p>"
    assert "<table" in table["html"] and "Table 1: counts" in table["html"]  # the caption stays in the table
    assert "<table" in index["html"]
    for block in blocks:  # Docling reports no per-item confidence, and a table with readable cells is no error
        assert (block["confidence"], block["error"], block["skipped"]) == (None, False, False)
    # Bottom-left provenance becomes the page's top-left points: the first item sits at the top of a 400 pt page.
    assert text["bbox"] == [10.0, 10.0, 190.0, 30.0] and table["bbox"] == [10.0, 100.0, 190.0, 200.0]
    assert header["bbox"] == [10.0, 2.0, 190.0, 8.0] and footer["bbox"] == [10.0, 386.0, 190.0, 394.0]


def test_a_native_page_publishes_its_running_header_and_page_number(synthetic):
    """Docling's PDF pipeline files every PAGE_HEADER and PAGE_FOOTER item under the FURNITURE content layer,
    which `iterate_items` leaves out unless it is asked for. Left out, a born-digital page published no running
    header, no running footer and no page number, while the same page scanned publishes Surya's `PageHeader`
    blocks — two evidence sets for one page, against "one consumer mapping serves both paths". A catalogue's
    running header is evidence a record may inherit from, so it is published, in the
    document order Docling yields it, under the same Surya-vocabulary labels as the rest.
    """
    blocks = blocks_of(synthetic, 1)
    labelled = {block["label"]: block["html"] for block in blocks}
    assert labelled["PageHeader"] == "<p>Bauer, Catalogue</p>" and labelled["PageFooter"] == "<p>7</p>"
    # In document order, not appended after the body: the header opens the page and the page number closes it.
    labels = [block["label"] for block in blocks]
    assert labels[0] == "PageHeader" and labels[-1] == "PageFooter"


def test_a_page_docling_found_nothing_on_keeps_its_one_coarse_segment(synthetic):
    # No block means no `blocks` key on the record, and `result._segments` then writes the one coarse segment
    # that says so: the whole input's box, `extent: "input"`, never a fabricated per-item box.
    assert blocks_of(synthetic, 2) == []   # a page of the document with no item on it
    assert blocks_of(synthetic, 3) == []   # a page Docling could not build at all
    record = PageRecord(page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0, stop=None,
                        capped=False, payload={}, stats={}, markdown="", text="", incomplete=None, source_page=2)
    (segment,) = _segments(0, None, record, CropTransform(0.0, 0.0, 1.0, 1.0, None), lambda box: box,
                           (0.0, 0.0, 200.0, 400.0))
    assert segment.extent == "input" and segment.bbox_px is None and segment.bbox_pt == (0.0, 0.0, 200.0, 400.0)


def test_a_numbered_list_item_keeps_its_printed_marker_from_the_source_text():
    """Docling strips a list item's printed marker from `text` and keeps the PDF's own characters in `orig`. A
    catalogue's entry numbers are such markers, so the block publishes `orig`: the printed "31." is source text,
    never a number derived from the item's position. An item whose source carries no marker stays as it is."""
    document = DoclingDocument(name="list")
    document.add_page(page_no=1, size=Size(width=200.0, height=400.0))
    group = document.add_group(label=GroupLabel.LIST, name="list")

    def at(top: float, bottom: float) -> ProvenanceItem:
        return ProvenanceItem(page_no=1, charspan=(0, 0),
                              bbox=BoundingBox(l=10, t=top, r=190, b=bottom, coord_origin=CoordOrigin.BOTTOMLEFT))
    document.add_list_item(text="Oak: an urn.", orig="31. Oak: an urn.", marker="31.", enumerated=True,
                           prov=at(390, 380), parent=group)
    document.add_list_item(text="Brook: an axe.", orig="Brook: an axe.", marker="", prov=at(370, 360), parent=group)
    assert [block["html"] for block in blocks_of(document, 1)] == ["<p>31. Oak: an urn.</p>", "<p>Brook: an axe.</p>"]


def test_a_paragraph_continued_in_the_next_column_publishes_every_box_it_is_printed_in():
    """Docling merges a paragraph running from the foot of one column to the head of the next into one item with a
    provenance per place, and `PageBoundPipeline` keeps that merge on a page. Its block publishes each of the page's
    boxes, not only the first, and the page file carries them through the record's transform. A provenance on
    another page is that page's box."""
    document = DoclingDocument(name="columns")
    for number in (1, 2):
        document.add_page(page_no=number, size=Size(width=200.0, height=400.0))

    def at(left: float, right: float, top: float, bottom: float, page_no: int = 1) -> ProvenanceItem:
        return ProvenanceItem(page_no=page_no, charspan=(0, 0), bbox=BoundingBox(
            l=left, t=top, r=right, b=bottom, coord_origin=CoordOrigin.BOTTOMLEFT))
    item = document.add_text(label=DocItemLabel.TEXT, text="runs on", prov=at(10, 95, 40, 10))
    item.prov += [at(105, 190, 390, 360), at(10, 95, 390, 380, page_no=2)]
    document.add_text(label=DocItemLabel.TEXT, text="in one place", prov=at(105, 190, 350, 330))
    continued, single = blocks_of(document, 1)
    assert continued["bbox"] == [10.0, 360.0, 95.0, 390.0]
    assert continued["boxes"] == [[10.0, 360.0, 95.0, 390.0], [105.0, 10.0, 190.0, 40.0]]
    assert "boxes" not in single
    (overleaf,) = blocks_of(document, 2)
    assert overleaf["bbox"] == [10.0, 10.0, 95.0, 20.0] and "boxes" not in overleaf
    record = PageRecord(page=1, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0, stop=None,
                        capped=False, payload={"blocks": [continued, single]}, stats={}, markdown="", text="",
                        incomplete=None, source_page=1)
    first, second = _segments(0, None, record, CropTransform(0.0, 0.0, 1.0, 1.0, None),
                              lambda box: tuple(v + 1 for v in box), (0.0, 0.0, 200.0, 400.0))
    assert first.boxes_pt == ((11.0, 361.0, 96.0, 391.0), (106.0, 11.0, 191.0, 41.0))
    assert first.bbox_pt == first.boxes_pt[0]
    assert second.boxes_pt is None and "boxes_pt" not in second.model_dump_json()  # one place: the file as before


@pytest.fixture(scope="module")
def native_result(recorded_digital_pdf, tmp_path_factory) -> Path:
    """One real native run over the whole digital fixture, written as an accepted result directory: no model
    server, no database, no cut. Module-scoped, because docling over the eight pages is this module's slow part."""
    directory = tmp_path_factory.mktemp("native-result")
    with patch("sys.argv", ["kei-exp", str(recorded_digital_pdf), "--model", "surya",
                            "--result-dir", str(directory / "result"), "--output-dir", str(directory / "output")]):
        conversion.main()
    return directory / "result"


@pytest.mark.live_model
def test_a_native_page_carries_doclings_own_blocks_with_real_geometry(native_result, recorded_digital_pdf):
    # Born-digital provenance already exists: Docling knows every item's page and box, so a native page must
    # publish one segment per item rather than flatten the page into one coarse `input` segment. The boxes are
    # checked against the page they claim, not merely for being present: inside the page, non-empty, top-left.
    manifest = read_manifest(native_result)
    pages = {number: read_page(native_result, number, manifest) for number in manifest.pages}
    with pdfium.PdfDocument(str(recorded_digital_pdf)) as pdf:
        assert sorted(pages) == list(range(1, len(pdf) + 1))
        printed = {n + 1: _words(pdf[n].get_textpage().get_text_bounded()) for n in range(len(pdf))}
    tables = []
    for number, page in pages.items():
        blocks = [segment for segment in page.segments if segment.extent == "block"]
        assert blocks, f"page {number} has no block segment"
        # The coarse whole-input segment is gone wherever Docling found items: no fabricated page-sized box.
        assert [segment for segment in page.segments if segment.extent == "input"] == [], number
        width, height = page.size_pt
        for segment in blocks:
            x0, y0, x1, y1 = segment.bbox_pt
            assert x0 < x1 and y0 < y1, (number, segment.label, segment.bbox_pt)
            assert 0 <= x0 and x1 <= width and 0 <= y0 and y1 <= height, (number, segment.bbox_pt, page.size_pt)
            # With no engine raster, the transform is the identity: the engine box is already in page points.
            assert segment.bbox_px == tuple(segment.bbox_pt), (number, segment.label)
            assert segment.markdown is None and segment.confidence is None and segment.status == "ok"
        # Top-left origin: every page of this fixture opens at its top, so the first block's y0 is in the top
        # half. A bottom-left box of the same item would land in the bottom half instead.
        assert blocks[0].bbox_pt[1] < height / 2, (number, blocks[0].bbox_pt, page.size_pt)
        # The segments carry the page's own text: the words its accepted Markdown opens with — the page's first
        # heading or paragraph — are among them, and pdfium confirms this page is where they are printed.
        joined = " ".join(_words(segment.text) for segment in blocks)
        opening = [word for word in _opening(page.markdown).split() if len(word) > 3][:6]
        assert opening and all(word in joined for word in opening), (number, opening, joined[:300])
        assert all(word in _words(printed[number]) for word in opening), (number, opening)
        tables += [segment for segment in blocks if segment.label == "Table"]
    assert any(len(page.segments) > 1 for page in pages.values()), "a page of prose has more than one item"
    # Docling's table structure survives as the segment's HTML, as Surya's table blocks do.
    assert tables, "the fixture's table page must publish a Table segment"
    for table in tables:
        assert "<table" in (table.html or ""), table.html


@pytest.mark.live_model
def test_a_selected_native_page_keeps_its_number_and_the_cli_starts_no_server(digital_pdf, tmp_path):
    # OCR-only knobs are irrelevant to a selected native page, and its source number survives.
    with (
        patch("sys.argv", ["kei-exp", str(digital_pdf), "--model", "surya", "--pages", "4-4",
                           "--max-image-size", "800", "--debug-dir", str(tmp_path / "debug"),
                           "--output-dir", str(tmp_path / "output")]),
    ):
        conversion.main()
    report = json.loads((tmp_path / "debug/report.json").read_text())
    assert report["pages_requested"] == [4, 4] and len(report["pages"]) == 1
    assert report["pages"][0]["source_page"] == 4 and report["pages"][0]["incomplete"] is None
    assert report["pages"][0]["markdown"] == (tmp_path / "output" / f"{digital_pdf.stem}.md").read_text()
    assert report["pages"][0]["text"].strip() and not report["pages"][0]["text"].startswith("#")  # plain, not Markdown


def test_an_out_of_range_page_range_is_refused_before_a_server_could_start(digital_pdf, tmp_path):
    # An out-of-range page range is refused with exit 1 before conversion.
    with pdfium.PdfDocument(str(digital_pdf)) as document:
        beyond = f"{len(document) + 1}-{len(document) + 1}"
    with (
        patch("sys.argv", ["kei-exp", str(digital_pdf), "--model", "surya", "--pages", beyond,
                           "--output-dir", str(tmp_path / "output")]),
        pytest.raises(SystemExit) as refused,  # anything else, or no exit at all, is the pages being accepted
    ):
        conversion.main()
    assert refused.value.code == 1, refused.value.code


@pytest.mark.parametrize("strips,top,route", [
    (25, 842, "surya"),   # a whole-page scan in 4% strips under a caption layer: the scan is read
    (15, 600, "hybrid"),  # strips making 60% of the page, below the native prose: OCR'd as one artwork region
    (10, 400, "native"),  # strips making 40%: small artwork, as before
])
def test_a_scan_stored_as_small_strips_is_judged_as_one_raster(tmp_path, strips, top, route):
    path = tmp_path / "native.pdf"
    text_pdf(path, [["Fig. 3. Caption printed over the scanned page."]])
    output = tmp_path / "strips.pdf"
    with pdfium.PdfDocument(path) as document:
        page = document[0]
        width, height = page.get_size()
        strip = height / 25  # each under the 5% artwork threshold
        with Image.new("RGB", (40, 4), "white") as pixels:
            bitmap = pdfium.PdfBitmap.from_pil(pixels)
            for n in range(strips):
                image = pdfium.PdfImage.new(document)
                image.set_bitmap(bitmap)
                image.set_matrix(pdfium.PdfMatrix(width, 0, 0, strip, 0, top - (n + 1) * strip))
                page.insert_obj(image)
            page.gen_content()
            document.save(output)
            bitmap.close()
        page.close()
    execution = resolve(RunParams(pdf=output, model="surya", page_source="pdf"))
    assert execution.transcriber == route
    if route == "hybrid":
        region, = execution.ocr_regions
        assert region.bbox == pytest.approx((0, height - top, width, height - top + strips * strip))
