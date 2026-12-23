"""Native PDF text extraction, before the scan-only cut and OCR paths."""
# docling_core re-exports its document types without an __all__, which Pylance reads as private imports.
# pyright: reportPrivateImportUsage=false
from collections.abc import Callable, Collection
from dataclasses import dataclass
from html import escape
from io import BytesIO
from itertools import groupby
from math import isfinite
from pathlib import Path
import time

import pypdfium2 as pdfium
from docling.datamodel.base_models import Cluster, ConversionStatus, DocumentStream, FailureCategory, InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.datamodel.settings import DEFAULT_PAGE_RANGE
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling.pipeline.standard_pdf_pipeline import StandardPdfPipeline
from docling.models.stages.page_assemble.page_assemble_model import PageAssembleModel, PageAssembleOptions
from docling_core.types.doc import (
    ContentLayer,
    DocItem,
    DocItemLabel,
    DoclingDocument,
    FormulaItem,
    ListItem,
    RichTableCell,
    TableData,
    TableItem,
    TextItem,
)
from docling_core.types.doc.page import TextCellUnit

from kei_exp import weights
from kei_exp._pdfium import pdfium_lock
from kei_exp.geometry import PointBox
from kei_exp.progress import Emit
from kei_exp.regions import Crop
from kei_exp.transcription.types import TRANSCRIBER_KNOBS, ConversionError, Execution, OcrRegion, PageRecord, Transcription
from kei_exp.transcription.table_decoder import TableDecoder
from kei_exp.transcription.tables import table_of_html
from kei_exp.transcription.native_tables import align_native_table
from kei_exp.transcription.native_pdf import (
    inspect_pages_tree,
    visible_text_source,
    visible_text_source_bytes,
)


@dataclass(frozen=True)
class PageClassification:
    """Per-page classification of a PDF selection: native digital pages (with optional artwork regions),
    scan/overlay pages requiring whole-page OCR, blank pages, and artwork regions on native pages."""
    native_pages: tuple[int, ...]
    ocr_pages: tuple[int, ...]
    blank_pages: tuple[int, ...]
    ocr_regions: tuple[OcrRegion, ...]


def classify_pages(path: Path, pages: tuple[int, int] | None = None, *,
                   allow_large_raster_artwork: bool = False) -> PageClassification:
    """Classify each selected PDF page as native digital (with optional OcrRegions), whole-page OCR, or blank.

    PDFium measures objects and text in canvas space, whose origin is the MediaBox's, not the displayed page's:
    a region is returned in displayed top-left points (what `PdfPage.render` crops and Docling's boxes use).
    """
    with (
        pdfium_lock,
        pdfium.PdfDocument(str(path)) as document,
    ):
        first, last = pages or (1, len(document))
        if not 1 <= first <= last <= len(document):
            # The same refusal (CLI exit 1) as the cut and whole-page guards; ValueError would be a usage error.
            raise ConversionError(f"page range {first}-{last} outside 1-{len(document)}")
        native_pages: list[int] = []
        ocr_pages: list[int] = []
        blank_pages: list[int] = []
        regions: list[OcrRegion] = []
        invisible = pdfium.raw.FPDF_TEXTRENDERMODE_INVISIBLE
        for index in range(first - 1, last):
            page_no = index + 1
            page = document[index]
            try:
                textpage = page.get_textpage()
                try:
                    x0, y0, x1, y1 = page.get_bbox()  # the displayed page in canvas space: MediaBox and CropBox
                    # Only painted characters on the displayed page show that it prints text: an unpainted glyph
                    # (render mode 3) prints nothing, so a hidden note must not route a page natively and lose its
                    # raster's OCR. (A broken ToUnicode map can report a code past Unicode's last, which still prints.)
                    printed = any((glyph := pdfium.raw.FPDFText_GetTextObject(textpage, char))
                                  and pdfium.raw.FPDFTextObj_GetTextRenderMode(glyph) != invisible
                                  and not chr(min(pdfium.raw.FPDFText_GetUnicode(textpage, char), 0x10FFFF)).isspace()
                                  and (box := textpage.get_charbox(char))[0] < x1 and box[2] > x0
                                  and box[1] < y1 and box[3] > y0
                                  for char in range(textpage.count_chars()))
                    objects = list(page.get_objects())
                    if not printed:
                        # Unpainted text alone prints nothing, like a blank page.
                        if any(obj.type != pdfium.raw.FPDF_PAGEOBJ_TEXT
                               or pdfium.raw.FPDFTextObj_GetTextRenderMode(obj.raw) != invisible for obj in objects):
                            ocr_pages.append(page_no)
                        else:
                            blank_pages.append(page_no)
                        continue
                    width, height = page.get_size()
                    page_regions: list[OcrRegion] = []
                    tiles: list[tuple[float, float, float, float]] = []
                    bounded = []
                    for obj in objects:
                        if obj.type not in {pdfium.raw.FPDF_PAGEOBJ_IMAGE, pdfium.raw.FPDF_PAGEOBJ_FORM}:
                            continue
                        left, bottom, right, top = _canvas_bounds(obj)
                        left, bottom, right, top = max(left, x0), max(bottom, y0), min(right, x1), min(top, y1)
                        area = max(0, right - left) * max(0, top - bottom)
                        if area < width * height / 20:
                            if obj.type == pdfium.raw.FPDF_PAGEOBJ_IMAGE and area:
                                tiles.append((left, bottom, right, top))
                            continue
                        bounded.append((obj.type == pdfium.raw.FPDF_PAGEOBJ_IMAGE, left, bottom, right, top, area))
                    # A scan stored as many small strips is one raster: judged by their union, as a single image is,
                    # so a sparse caption layer over it cannot leave the scanned page unread.
                    if sum((u1 - u0) * (v1 - v0) for u0, v0, u1, v1 in tiles) >= width * height / 2:
                        u0, v0 = min(tile[0] for tile in tiles), min(tile[1] for tile in tiles)
                        u1, v1 = max(tile[2] for tile in tiles), max(tile[3] for tile in tiles)
                        bounded.append((True, u0, v0, u1, v1, (u1 - u0) * (v1 - v0)))
                    needs_whole_ocr = False
                    for is_image, left, bottom, right, top, area in bounded:
                        # Artwork needs OCR of its own contents, small artwork aside (under 5% of the page, unless
                        # its strips together make a raster). Native text on a large raster may be a scan's OCR
                        # overlay, so route that page to OCR.
                        large_raster = is_image and area >= width * height / 2
                        if textpage.get_text_bounded(left, bottom, right, top).strip():
                            if large_raster:
                                needs_whole_ocr = True
                                break
                            continue
                        if large_raster and not allow_large_raster_artwork:
                            needs_whole_ocr = True
                            break
                        # PDFium object bounds are unrotated; the crop renderer uses displayed page space.
                        # Until the projection is supported, rotated artwork routes to OCR.
                        if page.get_rotation():
                            needs_whole_ocr = True
                            break
                        page_regions.append(OcrRegion(page_no, (left - x0, y1 - top, right - x0, y1 - bottom)))
                    if needs_whole_ocr:
                        ocr_pages.append(page_no)
                        continue
                    distinct = _distinct_regions(page_regions)
                    # A bounding union of overlapping objects can enclose native prose between them. Route
                    # that page to OCR rather than replace those original characters with OCR.
                    if any(textpage.get_text_bounded(left + x0, y1 - bottom, right + x0, y1 - top).strip()
                           for region in distinct for left, top, right, bottom in [region.bbox]):
                        ocr_pages.append(page_no)
                        continue
                    regions.extend(distinct)
                    native_pages.append(page_no)
                finally:
                    textpage.close()
            finally:
                page.close()
        return PageClassification(
            native_pages=tuple(native_pages),
            ocr_pages=tuple(ocr_pages),
            blank_pages=tuple(blank_pages),
            ocr_regions=tuple(regions),
        )


def is_nonblank_page(path: Path, page_no: int) -> bool:
    """Whether `page_no` (1-based) contains painted text or non-invisible PDF objects."""
    classified = classify_pages(path, (page_no, page_no), allow_large_raster_artwork=True)
    return page_no not in classified.blank_pages


def native_regions(path: Path, pages: tuple[int, int] | None = None, *,
                   allow_large_raster_artwork: bool = False) -> tuple[OcrRegion, ...] | None:
    """Native PDF with its textless artwork, or None when any nonblank page requires the scan path; () when the
    selected pages need no OCR at all.

    Keep the 5% artwork threshold and scan-overlay safeguard. A large raster without native text on it may
    use the artwork path when allowed; the default retains the conservative route for book splitting.
    A digital page's image table needs OCR, while native text overlapping a large scan may be an OCR overlay.
    """
    classified = classify_pages(path, pages, allow_large_raster_artwork=allow_large_raster_artwork)
    if classified.ocr_pages or not classified.native_pages:
        return None
    return classified.ocr_regions


_TEXT_CONTROLS = frozenset(map(ord, "\t\n\r"))  # the C0 controls that are real text


def undecodable_glyphs(path: Path, pages: tuple[int, int] | None = None, *,
                       only_pages: Collection[int] | None = None) -> bool:
    """Whether a selected page's embedded font renders a symbol (a minus, a degree sign) whose Unicode map exposes
    only a control code. Native text would lose it, so the blocks carrying one are read by OCR (`undecodable`)."""
    included = set(only_pages) if only_pages is not None else None
    with pdfium_lock, pdfium.PdfDocument(str(path)) as document:
        first, last = pages or (1, len(document))
        for index in range(first - 1, last):
            if included is not None and (index + 1) not in included:
                continue
            page = document[index]
            try:
                textpage = page.get_textpage()
                try:
                    if _has_undecodable_glyph(textpage):
                        return True
                finally:
                    textpage.close()
            finally:
                page.close()
    return False


def undecodable(text: str) -> bool:
    """Native text where Docling kept an undecodable glyph's control code; never guess the symbol it renders."""
    return any(ord(char) < 32 and ord(char) not in _TEXT_CONTROLS for char in text)


def _has_undecodable_glyph(textpage: pdfium.PdfTextPage) -> bool:
    for index in range(textpage.count_chars()):
        code = pdfium.raw.FPDFText_GetUnicode(textpage, index)
        if code < 32 and code not in _TEXT_CONTROLS \
                and not pdfium.raw.FPDFText_IsGenerated(textpage, index) \
                and not pdfium.raw.FPDFText_IsHyphen(textpage, index):
            return True
    return False


def _canvas_bounds(obj: pdfium.PdfObject) -> tuple[float, float, float, float]:
    """An object's bounds on the page canvas. PDFium bounds an object inside a Form XObject in that form's own
    space; the forms around it place it on the page. Recursing still matters: a page-sized scan or a textless
    image can sit inside a form whose own box also holds text."""
    bounds = obj.get_bounds()
    container = obj.container
    while container is not None:
        bounds = container.get_matrix().on_rect(*bounds)
        container = container.container
    return bounds


def _distinct_regions(regions: list[OcrRegion]) -> tuple[OcrRegion, ...]:
    """Overlapping form/image objects describe one crop, never duplicate OCR of the same printed region."""
    merged: list[OcrRegion] = []
    for region in regions:
        remaining = merged.copy()
        merged = []
        while remaining:
            other = remaining.pop(0)
            a, b = region.bbox, other.bbox
            if region.page == other.page and max(a[0], b[0]) < min(a[2], b[2]) \
                    and max(a[1], b[1]) < min(a[3], b[3]):
                region = OcrRegion(region.page, (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])))
                remaining = merged + remaining
                merged = []
            else:
                merged.append(other)
        merged.append(region)
    return tuple(sorted(merged, key=lambda region: (region.page, region.bbox[1], region.bbox[0])))


class NativePageAssembly(PageAssembleModel):
    """Preserve native identifiers and let reading order see interleaved paragraph lines separately."""

    def sanitize_text(self, lines: list[str]) -> str:
        # Docling treats every alphanumeric suffix as a hyphenated word, including an identifier's digits.
        # Only letters continuing in lowercase can be a split word; join other attached hyphens literally first.
        joined: list[str] = []
        for line in lines:
            if (joined and joined[-1].endswith("-") and len(joined[-1]) > 1 and line
                    and joined[-1][-2].isalnum()
                    and not (joined[-1][-2].isalpha() and line[0].islower())):
                joined[-1] += line
            else:
                joined.append(line)
        return super().sanitize_text(joined)

    def __call__(self, conv_res, page_batch):
        for page in page_batch:
            if page.predictions.layout is not None:
                clusters = page.predictions.layout.clusters
                # Container children are resolved by ID later; keep their original clusters intact.
                contained = {child.id for cluster in clusters for child in cluster.children}
                paragraphs = [c for c in clusters if c.label in {DocItemLabel.TEXT, DocItemLabel.PARAGRAPH}
                              and not c.children and c.id not in contained]
                interleaved = {c.id for c in paragraphs
                               if any(c.id != other.id and c.bbox.overlaps(other.bbox) for other in paragraphs)}
                next_id = max((c.id for c in clusters), default=0) + 1
                repaired = []
                owned = {cell.index for c in clusters if c.label != DocItemLabel.PICTURE for cell in c.cells}
                for cluster in clusters:
                    if cluster.label == DocItemLabel.PICTURE:
                        # Layout can absorb visible prose into a figure; PictureItem drops those native cells.
                        for cell in cluster.cells:
                            if cell.index not in owned:
                                repaired.append(Cluster(id=next_id, label=DocItemLabel.TEXT,
                                    confidence=cluster.confidence, cells=[cell],
                                    bbox=cell.rect.to_bounding_box().to_top_left_origin(page.size.height)))
                                owned.add(cell.index)
                                next_id += 1
                    if cluster.id not in interleaved or not cluster.cells:
                        repaired.append(cluster)
                        continue
                    # Whole overlapping paragraphs can interleave their lines. Keeping the cells separate lets
                    # Docling order those lines without guessing at new paragraph ownership or column boundaries.
                    for cell in cluster.cells:
                        repaired.append(Cluster(id=next_id, label=cluster.label, confidence=cluster.confidence,
                            bbox=cell.rect.to_bounding_box().to_top_left_origin(page.size.height), cells=[cell]))
                        next_id += 1
                page.predictions.layout.clusters = repaired
            for assembled in super().__call__(conv_res, [page]):
                if assembled.assembled is None:
                    yield assembled
                    continue
                # On one baseline, a gap wider than a character's height separates cells, not words.
                # Retain that layout boundary as whitespace instead of flattening adjacent metadata fields.
                for element in assembled.assembled.elements:
                    if element.cluster.label == DocItemLabel.TABLE:
                        segmented = assembled._backend.get_segmented_page()
                        if segmented is not None:
                            words = segmented.get_cells_in_bbox(cell_unit=TextCellUnit.WORD, bbox=element.cluster.bbox)
                            align_native_table(element, words)
                    cells = element.cluster.cells
                    boxes = [c.rect.to_bounding_box().to_top_left_origin(page.size.height) for c in cells]
                    if (element.cluster.label in {DocItemLabel.TEXT, DocItemLabel.PARAGRAPH} and len(cells) > 1
                            and max(b.t for b in boxes) < min(b.b for b in boxes)):
                        normalized = [self.sanitize_text([c.text.replace("\x02", "-").strip()]) for c in cells]
                        parts = [normalized[0]]
                        for previous, box, text in zip(boxes, boxes[1:], normalized[1:]):
                            separator = "\t" if box.l - previous.r > max(previous.height, box.height) else " "
                            parts += [separator, text]
                        element.text = "".join(parts)
                yield assembled


class PageBoundPipeline(StandardPdfPipeline):
    """Docling's standard pipeline with no item merged across a page break, so a page's export carries what is
    printed on it and nothing of its neighbour. The merge's provenance charspans cannot be trusted to slice a
    page's text back out: docling 2.127 computes them before the join drops a hyphen or soft hyphen, two
    characters off exactly where a word breaks across pages. A paragraph continued on the next page stays one
    item per page, hyphen as printed; a column continuation on one page still merges."""

    def __init__(self, pipeline_options: PdfPipelineOptions) -> None:
        # Local weights: without the folder Docling asks the hub for each model's revision on every conversion.
        super().__init__(pipeline_options.model_copy(update={"artifacts_path": weights.local(pipeline_options)}))
        self.assemble_model = NativePageAssembly(options=PageAssembleOptions())
        # Desktop can also supply a separately verified table model after construction.
        if pipeline_options.do_table_structure:
            TableDecoder.install(self.table_model)
        predictor = self.reading_order_model.ro_model
        predict = predictor.predict_merges

        def within_pages(sorted_elements):
            page = {element.cid: element.page_no for element in sorted_elements}
            merges = {}
            for head, tail in predict(sorted_elements=sorted_elements).items():
                for _, run in groupby([head, *tail], key=page.__getitem__):  # a chain cut at every page break
                    first, *rest = run
                    if rest:
                        merges[first] = rest
            return merges
        predictor.predict_merges = within_pages


# Docling's item labels in the vocabulary Surya's blocks use, so one consumer mapping serves both paths; a label
# with no counterpart there is carried as Docling writes it. `SectionHeader`, `PageHeader` and `PageFooter` are
# the names the installed Surya canonicalises its layout predictions to (surya/layout/label.py).
BLOCK_LABELS = {
    DocItemLabel.SECTION_HEADER: "SectionHeader",
    DocItemLabel.TITLE: "Title",
    DocItemLabel.TEXT: "Text",
    DocItemLabel.PARAGRAPH: "Text",
    DocItemLabel.LIST_ITEM: "List-item",
    DocItemLabel.TABLE: "Table",
    DocItemLabel.PICTURE: "Picture",
    DocItemLabel.CAPTION: "Caption",
    DocItemLabel.FORMULA: "Formula",
    DocItemLabel.CODE: "Code",
    DocItemLabel.FOOTNOTE: "Footnote",
    DocItemLabel.PAGE_HEADER: "PageHeader",
    DocItemLabel.PAGE_FOOTER: "PageFooter",
    DocItemLabel.DOCUMENT_INDEX: "TableOfContents",
    DocItemLabel.FORM: "Form",
}

# The content layers a page's blocks are read from. BODY alone — `iterate_items`' default — drops every running
# header, running footer and page number, because Docling's PDF pipeline files each PAGE_HEADER/PAGE_FOOTER item
# under FURNITURE. A scan publishes Surya's PageHeader blocks, so a native page that dropped them would give the
# same page two different evidence sets depending on how it was read; and a catalogue's running header is
# evidence a record may inherit from (shared heading context). BACKGROUND, INVISIBLE and NOTES stay out: they are
# not printed matter. The page's `text`/`markdown` exports keep Docling's own default (BODY), so the accepted
# Markdown is unchanged — the blocks are the evidence set, deliberately wider than the reading text.
BLOCK_LAYERS = {ContentLayer.BODY, ContentLayer.FURNITURE}


def blocks_of(document: DoclingDocument, page_no: int, *, omit: tuple[PointBox, ...] = (),
              ocr: bool = False) -> list[dict]:
    """The items Docling placed on one page, as the blocks a Surya page returns, in the document's own order.

    Born-digital provenance already exists — Docling knows each item's page and box — so a native page publishes
    one block per body and furniture item rather than one coarse box around the whole page. A table keeps its
    structure as HTML, any other text-bearing item is its text in a paragraph; an item with neither (a bare
    picture) carries no evidence and is left out. A table's caption is serialised inside that table's HTML, so
    the caption item itself is left out too rather than published twice; a picture's caption is published,
    because the picture it belongs to is not. The box is the item's first provenance on *this* page, in the page's
    own top-left points, which is where `kei_exp.result` expects an engine box whose record has no image to be
    transformed through. An item printed in several places on the page (a paragraph Docling merged across a column
    break) also lists every such box, the first included, in reading order as `boxes`.

    A DocLang OCR document contains a single input. Read its items without a page filter so a missing location
    makes the entire input fall back to coarse text. Keep a printed table caption at its own predicted location.
    Only a native table can attest to individual cells.
    """
    page = document.pages.get(page_no)
    if page is None:  # a page Docling could not build: its record keeps the coarse segment
        return []
    source = document.iterate_items(page_no=None if ocr else page_no, included_content_layers=BLOCK_LAYERS,
                                    traverse_pictures=ocr)
    items = [item for item, _ in source if isinstance(item, DocItem) and not _covered(item, document, page_no, omit)]
    inlined = {reference.cref for item in items if isinstance(item, TableItem) for reference in item.captions}
    if not ocr:
        # When the grid is rejected Docling may put the original paragraphs in a rich cell with empty text.
        # Both the HTML serializer and iterate_items see them. Only the caption belongs before the OCR read.
        for index, item in enumerate(items):
            if not isinstance(item, TableItem) or any(c.text.strip() for c in item.data.table_cells):
                continue
            roots = [c.ref.resolve(document) for c in item.data.table_cells if isinstance(c, RichTableCell)]
            if roots:
                for root in roots:
                    inlined.update(node.self_ref for node, _ in document.iterate_items(
                        root=root, page_no=page_no, included_content_layers=BLOCK_LAYERS))
                items[index] = item.model_copy(update={"data": TableData(num_rows=0, num_cols=0, table_cells=[])})
    # Exporting a table validates the entire document and can clamp even a later item's box. Check every
    # DocLang location before the first export, so a bad prediction cannot acquire a plausible position.
    placed = []
    for item in items:
        if not ocr and item.self_ref in inlined:
            continue
        boxes = [[box.l, box.t, box.r, box.b] for prov in item.prov if prov.page_no == page_no
                 for box in [prov.bbox.to_top_left_origin(page.size.height)]]
        if ocr:
            width, height = page.size.as_tuple()
            if not boxes and (isinstance(item, TableItem) or getattr(item, "text", "")):
                return []
            if any(not (0 <= x < r <= width and 0 <= y < b <= height) for x, y, r, b in boxes):
                return []
        if boxes:
            placed.append((item, boxes))
    blocks = []
    for item, boxes in placed:
        if isinstance(item, TableItem):
            table = item.model_copy(update={"captions": []}) if ocr and item.captions else item
            html = table.export_to_html(doc=document)
        elif isinstance(item, ListItem) and ocr and item.enumerated and item.marker:
            html = f"<p>{escape(item.marker)} {escape(item.text)}</p>"
        elif isinstance(item, ListItem) and item.orig.strip():
            # Docling strips a list item's printed marker ("31.") from `text`; `orig` keeps the PDF's own
            # characters. A catalogue's entry numbers are such markers, so the source text is what is published.
            html = f"<p>{escape(item.orig)}</p>"
        elif text := getattr(item, "text", ""):
            html = f"<p>{escape(text)}</p>"
        else:
            continue
        # A table Docling found no readable cells in (text printed as images or outlines, a blank grid) is an error
        # block, never a successful caption-only read: a hybrid run OCRs it (`kei_exp.kie.stages.ocr.unreadable_blocks`)
        # and a native-only run, which has no OCR, refuses its page (`NativeText.transcribe`).
        unreadable = not ocr and isinstance(item, TableItem) and not any(
            cell.text.strip() for cell in item.data.table_cells)
        block = {"html": html, "label": BLOCK_LABELS.get(item.label, str(item.label)),
                 "bbox": boxes[0], "confidence": None, "error": unreadable, "skipped": False}
        if len(boxes) > 1:
            block["boxes"] = boxes
        if isinstance(item, TableItem) and not ocr:
            block["table"] = _table_of(item, document, page_no, html)
            # Where the caption its HTML carries is printed: OCR read in the table's place must read it too.
            captions = [[box.l, box.t, box.r, box.b] for reference in item.captions
                        for prov in getattr(reference.resolve(document), "prov", []) if prov.page_no == page_no
                        for box in [prov.bbox.to_top_left_origin(page.size.height)]]
            if captions:
                block["caption_boxes"] = captions
        blocks.append(block)
    return blocks


def _covered(item, document: DoclingDocument, page_no: int, boxes: tuple[PointBox, ...]) -> bool:
    """An item inside an OCR crop belongs to that crop; keep its caption when it lies outside the crop."""
    provenance = next((prov for prov in getattr(item, "prov", []) if prov.page_no == page_no), None)
    page = document.pages.get(page_no)
    if provenance is None or page is None or not boxes:  # a page Docling could not build has no item to omit
        return False
    box = provenance.bbox.to_top_left_origin(page.size.height)
    area = (box.r - box.l) * (box.b - box.t)
    return area > 0 and any(max(0, min(box.r, right) - max(box.l, left)) * max(0, min(box.b, bottom) - max(box.t, top))
                           >= area * 0.95 for left, top, right, bottom in boxes)


def _table_of(item: TableItem, document: DoclingDocument, page_no: int, html: str) -> dict | None:
    table = table_of_html(html)
    if table is None:
        return None
    page = document.pages[page_no]
    sources: dict[tuple[int, int], list] = {}
    for source in item.data.table_cells:
        sources.setdefault((source.start_row_offset_idx, source.start_col_offset_idx), []).append(source)
    for cell in table["cells"]:
        candidates = sources.get((cell["row"], cell["column"]), [])
        if len(candidates) != 1:
            continue
        source = candidates[0]
        if (source.row_span, source.col_span) != (cell["rowspan"], cell["colspan"]):
            continue
        box = source.bbox
        # Rich cells may carry their geometry on a referenced document item.
        if reference := getattr(source, "ref", None):
            resolved = reference.resolve(document)
            provenances = [p for p in getattr(resolved, "prov", []) if p.page_no == page_no]
            box = provenances[0].bbox if len(provenances) == 1 else None
        if box is None:
            continue
        box = box.to_top_left_origin(page.size.height)
        values = [box.l, box.t, box.r, box.b]
        if all(isfinite(v) for v in values) and 0 <= box.l < box.r <= page.size.width \
                and 0 <= box.t < box.b <= page.size.height:
            cell["bbox_pt"] = values
        cell["role"] = ("column_header" if source.column_header else "row_header" if source.row_header
                        else "row_section" if source.row_section else "data")
    return table


def _has_pages_tree_cue(message: str) -> bool:
    msg = message.lower()
    if "/pages" in msg or "getallpages" in msg or "failed to load document" in msg:
        return True
    if ("loop" in msg or "recursion" in msg) and ("pages" in msg or "pdf" in msg):
        return True
    return False


def _is_pages_tree_failure(result) -> bool:
    if result.status != ConversionStatus.FAILURE or result.pages:
        return False
    return any(_has_pages_tree_cue(error.error_message) for error in result.errors)


def _is_pages_tree_exception(error: Exception) -> bool:
    return _has_pages_tree_cue(str(error))


def _contiguous_intervals(selected: list[int], excluded: frozenset[int]) -> list[tuple[int, int]]:
    intervals: list[tuple[int, int]] = []
    start = prev = None
    for page_no in selected:
        if page_no in excluded:
            if start is not None and prev is not None:
                intervals.append((start, prev))
                start = prev = None
            continue
        if start is None:
            start = prev = page_no
        else:
            prev = page_no
    if start is not None and prev is not None:
        intervals.append((start, prev))
    return intervals


def normalize_formulas(document: DoclingDocument) -> None:
    # Without formula recognition Docling leaves native formula characters in orig and exports a placeholder.
    # Preserve those characters as text; they are not decoded LaTeX.
    document.texts = [TextItem(**{**item.model_dump(), "label": DocItemLabel.TEXT, "text": item.orig})
                      if isinstance(item, FormulaItem) and not item.text else item for item in document.texts]


class NativeText:
    """Transcriber over the PDF's own text through Docling's standard layout/table pipeline: no OCR, VLM or server."""
    kind = "native"
    knobs = TRANSCRIBER_KNOBS[kind]

    def transcribe(self, execution: Execution, crops: list[Crop] | None, emit: Emit, *,
                   should_stop: Callable[[], bool] | None = None,
                   deadline: float | None = None) -> Transcription:
        options = PdfPipelineOptions(do_ocr=False, force_backend_text=True)
        converter = DocumentConverter(format_options={
            InputFormat.PDF: PdfFormatOption(pipeline_cls=PageBoundPipeline, pipeline_options=options)})
        emit({"type": "log", "text": "Embedded PDF text found; extracting without OCR."})
        pages = execution.pages
        ocr_pages = frozenset(execution.ocr_pages)
        selected_pages: list[int] | None = None
        if ocr_pages:
            if pages is not None:
                first, last = pages
            else:
                with pdfium_lock, pdfium.PdfDocument(str(execution.pdf)) as document:
                    first, last = 1, len(document)
            selected_pages = list(range(first, last + 1))
            native_intervals = _contiguous_intervals(selected_pages, ocr_pages)
            emit({"type": "phase", "name": "native", "total": len(selected_pages)})
        else:
            native_intervals = [pages or DEFAULT_PAGE_RANGE]
            emit({"type": "phase", "name": "native", "total": pages[1] - pages[0] + 1 if pages else None})

        source_warning = None
        source_cycle_error = False
        try:
            if ocr_pages:
                try:
                    source = visible_text_source(execution.pdf, pages, exclude_pages=ocr_pages)
                except TypeError:
                    source = visible_text_source(execution.pdf, pages)
            else:
                source = visible_text_source(execution.pdf, pages)
        except Exception as error:
            # Optional normalization must not prevent Docling reading a PDF, or silently certify unchecked text.
            source = execution.pdf
            source_cycle_error = _is_pages_tree_exception(error)
            source_warning = f"native clipping filter failed ({type(error).__name__}); original PDF used"
            emit({"type": "log", "text": source_warning})

        class _DeadlineExceeded(ConversionError):
            pass

        def _check_deadline() -> None:
            emit({"type": "cancel_point"})
            if (deadline is not None and time.monotonic() >= deadline) or (should_stop is not None and should_stop()):
                raise _DeadlineExceeded("native conversion cancelled or deadline exceeded")

        def convert_all(conv_source: Path | DocumentStream):
            stream_bytes = conv_source.stream.getvalue() if isinstance(conv_source, DocumentStream) else None
            conv_results = []
            for interval in native_intervals:
                _check_deadline()
                target = (DocumentStream(name=conv_source.name, stream=BytesIO(stream_bytes))
                          if stream_bytes is not None else conv_source)
                conv_results.append(converter.convert(target, raises_on_error=False, page_range=interval))
            return conv_results

        repair_info: dict | None = None
        initial_started = time.monotonic()
        caught_error: Exception | None = None
        results: list = []
        try:
            results = convert_all(source)
        except _DeadlineExceeded:
            raise
        except Exception as error:
            caught_error = error
        initial_failure_seconds = time.monotonic() - initial_started

        needs_inspect = caught_error is not None or any(
            res.status != ConversionStatus.SUCCESS or not res.pages or bool(res.errors)
            for res in results
        )
        if needs_inspect:
            _check_deadline()
            repair_started = time.monotonic()
            repaired_bytes, has_tree_defect = inspect_pages_tree(execution.pdf.read_bytes())
            if repaired_bytes is not None:
                repaired_warning = None
                try:
                    repaired_source: Path | DocumentStream = visible_text_source_bytes(
                        repaired_bytes, execution.pdf.name, pages, exclude_pages=ocr_pages)
                except Exception as error:
                    repaired_source = DocumentStream(name=execution.pdf.name, stream=BytesIO(repaired_bytes))
                    repaired_warning = f"native clipping filter failed ({type(error).__name__}); original PDF used"
                    emit({"type": "log", "text": repaired_warning})
                try:
                    _check_deadline()
                    results = convert_all(repaired_source)
                except Exception as retry_error:
                    repair_retry_seconds = time.monotonic() - repair_started
                    repair_info = {
                        "applied": True,
                        "pages_tree_defect": True,
                        "initial_failure_seconds": round(initial_failure_seconds, 4),
                        "repair_retry_seconds": round(repair_retry_seconds, 4),
                        "retry_error": f"{type(retry_error).__name__}: {retry_error}",
                    }
                    emit({"type": "log", "text": (
                        f"Repaired empty /Pages sibling cycle in memory, retry failed "
                        f"(initial failure {repair_info['initial_failure_seconds']}s, "
                        f"repair+retry {repair_info['repair_retry_seconds']}s): {retry_error}")})
                    try:
                        setattr(retry_error, "pages_tree_repair", repair_info)
                    except AttributeError:
                        pass
                    raise
                source_warning = repaired_warning
                repair_retry_seconds = time.monotonic() - repair_started
                repair_info = {
                    "applied": True,
                    "pages_tree_defect": True,
                    "initial_failure_seconds": round(initial_failure_seconds, 4),
                    "repair_retry_seconds": round(repair_retry_seconds, 4),
                }
                emit({"type": "log", "text": (
                    f"Repaired empty /Pages sibling cycle in memory "
                    f"(initial failure {repair_info['initial_failure_seconds']}s, "
                    f"repair+retry {repair_info['repair_retry_seconds']}s).")})
            else:
                repair_info = {
                    "applied": False,
                    "pages_tree_defect": has_tree_defect,
                    "initial_failure_seconds": round(initial_failure_seconds, 4),
                }
                if caught_error is not None:
                    if has_tree_defect or _is_pages_tree_exception(caught_error) or source_cycle_error:
                        try:
                            setattr(caught_error, "pages_tree_repair", repair_info)
                        except AttributeError:
                            pass
                    raise caught_error

        records: list[PageRecord] = []
        if not ocr_pages:
            result = results[0]
            document = result.document
            normalize_formulas(document)
            all_errors = list(result.errors)
            worst_status = result.status
            built_by_no = {page.page_no: page for page in result.pages}
            expected_pages: list[int] | None
            if pages is not None:
                expected_pages = list(range(pages[0], pages[1] + 1))
            else:
                try:
                    with pdfium_lock, pdfium.PdfDocument(str(execution.pdf)) as document_pdf:
                        expected_pages = list(range(1, len(document_pdf) + 1))
                except Exception:
                    expected_pages = None
            stray_msg = "; ".join(error.error_message for error in all_errors if not error.page_no)
            if expected_pages is not None and (not result.pages or set(built_by_no) != set(expected_pages)):
                for index, page_no in enumerate(expected_pages, 1):
                    if page_no not in built_by_no:
                        page_errors = [error.error_message for error in all_errors if error.page_no == page_no]
                        if (
                            not page_errors
                            and not stray_msg
                            and not source_warning
                            and (result.pages or worst_status == ConversionStatus.SUCCESS)
                            and not is_nonblank_page(execution.pdf, page_no)
                        ):
                            records.append(PageRecord(
                                page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                                stop=None, capped=False, payload={}, stats={}, markdown="", text="",
                                incomplete=None, source_page=page_no,
                            ))
                            continue
                        if source_warning:
                            page_errors.append(source_warning)
                        if not page_errors:
                            page_errors = [stray_msg or (
                                f"native PDF extraction: {worst_status.value}"
                                if worst_status != ConversionStatus.SUCCESS
                                else f"native conversion omitted page {page_no}")]
                        records.append(PageRecord(
                            page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                            stop=None, capped=False, payload={}, stats={}, markdown="", text="",
                            incomplete=f"page {page_no}: " + "; ".join(page_errors), source_page=page_no,
                        ))
                        continue
                    omit = tuple(region.bbox for region in execution.ocr_regions if region.page == page_no)
                    errors = [error.error_message for error in result.errors if error.page_no == page_no]
                    if source_warning:
                        errors.append(source_warning)
                    blocks = blocks_of(document, page_no, omit=omit)
                    if execution.transcriber == self.kind:  # no OCR follows to read such a table
                        errors += ["table has no readable cells; OCR is required" for block in blocks if block["error"]]
                    records.append(PageRecord(
                        page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0, stop=None,
                        capped=False, payload={"blocks": blocks} if blocks else {}, stats={},
                        markdown=document.export_to_markdown(page_no=page_no),
                        text=document.export_to_text(page_no=page_no),
                        incomplete=f"page {page_no}: " + "; ".join(errors) if errors else None, source_page=page_no,
                    ))
            else:
                for index, page in enumerate(result.pages, 1):
                    omit = tuple(region.bbox for region in execution.ocr_regions if region.page == page.page_no)
                    errors = [error.error_message for error in result.errors if error.page_no == page.page_no]
                    if source_warning:
                        errors.append(source_warning)
                    blocks = blocks_of(document, page.page_no, omit=omit)
                    if execution.transcriber == self.kind:  # no OCR follows to read such a table
                        errors += ["table has no readable cells; OCR is required" for block in blocks if block["error"]]
                    records.append(PageRecord(
                        page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0, stop=None,
                        capped=False, payload={"blocks": blocks} if blocks else {}, stats={},
                        markdown=document.export_to_markdown(page_no=page.page_no),
                        text=document.export_to_text(page_no=page.page_no),
                        incomplete=f"page {page.page_no}: " + "; ".join(errors) if errors else None,
                        source_page=page.page_no,
                    ))
        else:
            assert selected_pages is not None
            built_pages: dict[int, tuple] = {}
            all_errors = []
            worst_status = ConversionStatus.SUCCESS
            for res in results:
                normalize_formulas(res.document)
                all_errors.extend(res.errors)
                if res.status != ConversionStatus.SUCCESS and worst_status == ConversionStatus.SUCCESS:
                    worst_status = res.status
                for page in res.pages:
                    built_pages[page.page_no] = (page, res.document, res.errors)
            for index, page_no in enumerate(selected_pages, 1):
                if page_no in ocr_pages:
                    records.append(PageRecord(
                        page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0, stop=None,
                        capped=False, payload={"blocks": []}, stats={}, markdown="", text="",
                        incomplete=None, source_page=page_no,
                    ))
                    continue
                built = built_pages.get(page_no)
                if built is None:
                    errors = [error.error_message for error in all_errors if error.page_no == page_no]
                    chunk_stray = [error.error_message for error in all_errors if not error.page_no]
                    if (
                        not errors
                        and not chunk_stray
                        and not source_warning
                        and (built_pages or worst_status == ConversionStatus.SUCCESS)
                        and not is_nonblank_page(execution.pdf, page_no)
                    ):
                        records.append(PageRecord(
                            page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0,
                            stop=None, capped=False, payload={}, stats={}, markdown="", text="",
                            incomplete=None, source_page=page_no,
                        ))
                        continue
                    if source_warning:
                        errors.append(source_warning)
                    if not errors:
                        errors = ["; ".join(chunk_stray) if chunk_stray else "native conversion failed for page"]
                    records.append(PageRecord(
                        page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0, stop=None,
                        capped=False, payload={}, stats={}, markdown="", text="",
                        incomplete=f"page {page_no}: " + "; ".join(errors), source_page=page_no,
                    ))
                    continue
                _, document, res_errors = built
                omit = tuple(region.bbox for region in execution.ocr_regions if region.page == page_no)
                errors = [error.error_message for error in res_errors if error.page_no == page_no]
                if source_warning:
                    errors.append(source_warning)
                blocks = blocks_of(document, page_no, omit=omit)
                if execution.transcriber == self.kind:
                    errors += ["table has no readable cells; OCR is required" for block in blocks if block["error"]]
                records.append(PageRecord(
                    page=index, region=None, image=None, seconds=None, input_tokens=0, output_tokens=0, stop=None,
                    capped=False, payload={"blocks": blocks} if blocks else {}, stats={},
                    markdown=document.export_to_markdown(page_no=page_no),
                    text=document.export_to_text(page_no=page_no),
                    incomplete=f"page {page_no}: " + "; ".join(errors) if errors else None, source_page=page_no,
                ))

        stray = "; ".join(error.error_message for error in all_errors if not error.page_no)
        unattributed = source_warning if not records else None
        if worst_status != ConversionStatus.SUCCESS:
            status = f"native PDF extraction: {worst_status.value}"
            attributed = any(record.incomplete for record in records)
            unattributed = f"{status}: {stray}" if stray else (None if attributed else status)
        header: dict = {"prompt": None, "scale": 1.0, "max_size": None, "max_output_tokens": None,
                        "generation_params": None, "errors": [error.model_dump(mode="json") for error in all_errors],
                        "docling_status": worst_status.value}
        if repair_info is not None:
            header["pages_tree_repair"] = repair_info
        emit({"type": "phase", "name": "export", "total": None})
        return Transcription(header, records, unattributed)
