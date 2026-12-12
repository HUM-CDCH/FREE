"""The transcriber contract: what a run was asked for, what will run, and what a backend gives back.

The types below and their docstrings state it. The backends beside this module
(`native`, `surya`, `vlm`) implement `Transcriber` and nothing else; which one runs is `kei_exp.kie.stages.ocr`'s
decision, and this module never imports them, so an adapter can be read without the stage that registers it.
"""
import os
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path
from typing import Protocol

from PIL import Image

from kei_exp.files import load_dotenv
from kei_exp.geometry import PointBox
from kei_exp.progress import Emit
from kei_exp.regions import DEFAULT_LAYOUT_MODEL, Crop, CropPlan

load_dotenv()
DEFAULT_URL = os.environ.get("KEI_VLLM_URL", "http://localhost:8000/v1/chat/completions")
# The version of the rules by which a transcriber turns what its engine read into canonical text, per transcriber
# kind, recorded in the recipe: a change here writes other text for the same PDF, so it must not share a fingerprint.
# native 2: a list item publishes its source text with the printed marker (Docling strips it from `text`).
# native 3: a block merged across a column break publishes every box it is printed in (`PageSegment.boxes_pt`).
# native 4: line joins preserve identifier/compound hyphens; overlapping paragraphs retain their line order;
# horizontally separated native cells retain their whitespace boundary.
# hybrid 1: native pages with textless artwork read by OCR, spliced at the artwork's place. A hybrid page also
# publishes native blocks and OCR text, so a hybrid recipe records those kinds' rules too (`kei_exp.result.recipe`).
# hybrid 2: native blocks with undecodable font glyphs read by OCR in place, from a white-margined crop (`cut.TEXT_MARGIN`);
# OCR HTML exported as UTF-8 (was guessed).
# hybrid 3: that crop's white margin is 24 pt (`cut.TEXT_MARGIN`), not 15% of its long side; an OCR read whose only
# content is an image placeholder no longer counts as text for a replaced block.
# hybrid 4: repeated empty artwork can retry once with real page context; only text owned by the original
# artwork is accepted. Surya full-page scans retain their previous policy.
# hybrid 5: reject a table crop whose picture appears only in the Markdown export.
# surya 1: OCR HTML exported as UTF-8; a guessed encoding could read superscripts (cm⁻¹) as Shift JIS.
# surya 2: an input whose full-page generation produced looping or token-capped text and whose final recognition
# holds no text (before artwork ownership filtering) is incomplete, not an empty success. Hybrid recipes record it.
# native 5: a learned table grid must agree with native word alignment before it becomes canonical text.
# native 6: retain native cells absorbed by pictures; exclude text wholly outside a PDF object's clip.
# native 7: preserve text-clipping documents and visible glyphs even when their Unicode is space-like.
# native 8: exclude a rejected table's rich fallback paragraphs before OCR, preserving its caption.
TEXT_RULES: dict[str, int] = {"native": 8, "hybrid": 5, "surya": 2}
# The RunParams fields each transcriber kind honours beyond pdf, model, url, cut, layout_model, crop_dpi, pages and
# debug_dir: every adapter's `knobs`, and what the API lists per model without constructing an adapter.
TRANSCRIBER_KNOBS: dict[str, frozenset[str]] = {
    "vlm": frozenset({"stream", "max_output_tokens", "max_image_size"}),
    "surya": frozenset({"stream"}),  # live tokens per page; the image and token budgets are Surya's own
    "native": frozenset(),
}


@dataclass(frozen=True)
class OcrRegion:
    """Textless embedded artwork to read, in its PDF page's top-left points."""
    page: int
    bbox: PointBox


@dataclass(frozen=True)
class RunParams:
    """Everything one conversion depends on; the CLI flags and the API form both map onto it."""
    pdf: Path
    model: str = "granite_vision"
    url: str = DEFAULT_URL
    cut: str = "auto"                        # auto | none
    layout_model: str = DEFAULT_LAYOUT_MODEL
    crop_dpi: int = 250
    max_image_size: int | None = None
    max_output_tokens: int | None = None
    stream: bool = False
    pages: tuple[int, int] | None = None     # 1-based inclusive; None = every page
    debug_dir: Path | None = None
    result_dir: Path | None = None           # where the accepted page files and manifest go; None = not written
    page_source: str = "pdf"                 # pdf | ingest: the PDF's pages, or the book pages the KIE ingest cuts from them
    ingest_dir: Path | None = None           # the ingest's run directory; None = runs/kie/<pdf stem>
    source_name: str | None = None           # the source's own name (an upload's filename); None = the path's
    ingest: dict | None = None               # IngestConfig settings for page_source ingest (split, gutter overrides);
                                             # None = the defaults. Bound into the parse through the ingest digest


@dataclass(frozen=True)
class Execution:
    """What will actually run, resolved once from RunParams: the transcriber and the settings it honours.

    A native execution has no model, repo, url, layout model or crop dpi and cuts nothing, whatever the request
    asked for; params.json and the debug report record these fields as they are.
    """
    pdf: Path
    transcriber: str                         # vlm | surya | native, a registry key; or hybrid, which the OCR stage
                                             # runs as native text plus the model's transcriber on ocr_regions
    model: str | None                        # record key; None when no model runs
    repo: str | None                         # the model's vLLM id
    url: str | None
    cut: str                                 # auto | none
    layout_model: str | None                 # the cut's layout detector; None without a cut
    crop_dpi: int | None
    max_image_size: int | None
    max_output_tokens: int | None
    stream: bool
    pages: tuple[int, int] | None            # 1-based inclusive; None = every page, always in PDF pages (spreads)
    debug_dir: Path | None
    result_dir: Path | None
    page_source: str                 # pdf | ingest; a native execution reads the PDF
    ingest_dir: Path | None
    source_name: str | None = None
    ingest: dict | None = None               # the requested IngestConfig settings; None for defaults and native runs
    ocr_regions: tuple[OcrRegion, ...] = ()   # hybrid only: native text plus these image/form crops
    ocr_text: bool = False                    # hybrid only: also OCR native blocks with undecodable glyphs
    # The run's input ordinals (first, last) one transcriber call is given: the OCR stage transcribes a run batch by
    # batch (`kei_exp.kie.stages.ocr.transcribe`). Its crops are exactly those inputs; whole pages, the pages at
    # those positions of `pages`. Records, events and messages number every input by its run ordinal. None: all.
    batch: tuple[int, int] | None = None


class ConversionError(RuntimeError):
    """A run that produced no trustworthy output; the message is what the CLI prints before exit 1. An adapter raises
    it only when nothing can be reported (a page range outside the document, the backend's own runtime failure); any
    other loss is an incomplete outcome."""


class ArtworkNeedsContext(ConversionError):
    """Internal recovery signal after all OCR requests close: original, one-based artwork input ordinals."""

    def __init__(self, ordinals: tuple[int, ...]) -> None:
        self.ordinals = ordinals
        super().__init__(f"Artwork inputs {ordinals} need page context after repeated empty figures")


class IncompleteConversionError(ConversionError):
    """The recognition itself came back incomplete (a capped page, a block that errored): about this document
    at this budget, and another attempt at the same budget would fail identically. `kei_exp.failures.classify`
    matches this type, not the message text, to keep it out of the retried set; every caller that already
    catches `ConversionError` catches this too."""


@dataclass(frozen=True)
class PageRecord:
    """What one transcriber input (a crop, or a whole page) came back as.

    `page` is the input ordinal: the input's 1-based position in what the transcriber was given, a crop number
    with cuts or a position in the selected page range without. Which PDF page, unit and crop it names is the
    OCR stage's business, not the adapter's.
    """
    page: int                      # input ordinal
    region: dict | None            # region_info(crop); None for whole pages
    image: Image.Image | None      # the input given to the backend, in the mode to save, before its own resizing
                                   # (Surya scales to fit); None when not kept
    seconds: float | None          # generation time when the backend reports one
    input_tokens: int | None
    output_tokens: int | None
    stop: str | None               # VLM stop reason; None for Surya
    capped: bool                   # the kept output used up its token cap
    payload: dict                  # VLM prediction, plus blocks and image_bbox for located DocLang or Surya
    stats: dict                    # extra page_stats event fields, exactly as rendered today; empty means no event
    markdown: str                  # this input's Markdown, whatever the outcome
    text: str                      # block HTML through html_to_text, DocTags/DocLang export or a VLM's own Markdown
    incomplete: str | None         # why this input's output is not trustworthy; None when it is
    source_page: int | None        # the backend's page number for a whole page; None for a crop
    ocr: tuple["OcrRecord", ...] = ()  # hybrid supplements; each keeps its own engine space and render transform


@dataclass(frozen=True)
class OcrRecord:
    """One image-only OCR input and its unchanged backend outcome, attached to its native page."""
    ordinal: int                   # the crop: its position in the run's OCR regions (artwork, then text), 1-based
    crop: CropPlan                 # as it was read; its image is released with its batch
    record: PageRecord
    anchor: int                    # reads before this index of the native page's blocks (len: after the last)


@dataclass(frozen=True)
class Transcription:
    """A transcriber's outcome. Adapters never write files and never decide acceptance.

    Completeness is judged from the records; `unattributed` holds only what no record can carry (a capped
    request Surya could not attribute to a page, a Docling status without a page).
    """
    header: dict                   # backend facts for the report: prompt, scale, max_size, max_output_tokens,
                                   # generation_params, errors (plus docling_status for VLMs)
    pages: list[PageRecord]
    unattributed: str | None = None
    advice: str | None = None      # what to change when anything is incomplete, said once after every reason

    @property
    def incomplete(self) -> str | None:
        """Why the run is incomplete, every record's reason then the run's own; None when nothing was lost."""
        reasons = [record.incomplete for record in self.pages if record.incomplete]
        if self.unattributed:
            reasons.append(self.unattributed)
        if self.advice and reasons:
            reasons.append(self.advice)
        return "; ".join(reasons) or None


class Transcriber(Protocol):
    """One backend behind the OCR stage: registered under kind, honouring only its knobs."""
    kind: str                      # registry key: the value of Model.kind that selects it, or "native"
    knobs: frozenset[str]          # RunParams fields honoured: its kind's row of TRANSCRIBER_KNOBS

    def transcribe(self, execution: Execution, crops: list[Crop] | None, emit: Emit) -> Transcription: ...


class _TextOf(HTMLParser):
    """The text of block HTML: data and entities as given, a newline where a block ends, a tab where a cell does."""
    BLOCKS = frozenset({"p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "table"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "br":
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("td", "th"):
            self.parts.append("\t")
        elif tag in self.BLOCKS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def html_to_text(html: str) -> str:
    """Plain text of Surya's block HTML, never normalised: a cleaned reading is a separate view with a mapping."""
    parser = _TextOf()
    parser.feed(html)
    parser.close()
    return "".join(parser.parts).rstrip()


class _TableView(_TextOf):
    """Remember formatting whitespace between table tags, keeping cell content and row ends intact."""

    STRUCTURE = frozenset({"table", "caption", "tr", "td", "th"})

    def __init__(self) -> None:
        super().__init__()
        self.stack: list[str] = []
        self.has_rows = False
        self.after_caption = False
        self.padding: list[int] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self.STRUCTURE:
            self.stack.append(tag)
        super().handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if tag in self.STRUCTURE:
            if not self.stack or self.stack.pop() != tag:
                raise ValueError("unbalanced table")
            self.after_caption = tag == "caption"
            if tag == "tr":
                self.has_rows = True
        super().handle_endtag(tag)

    def handle_data(self, data: str) -> None:
        # Unlike </tr>, </caption> adds no break of its own. Preserve a following line break.
        if not self.after_caption and self.stack and self.stack[-1] in ("table", "tr") and not data.strip(" \t\r\n\f"):
            self.padding.append(len(self.parts))
        if data.strip(" \t\f"):
            self.after_caption = False
        super().handle_data(data)


def table_row_view(html: str, text: str) -> str:
    """Use HTML only to locate indentation in the exact stored text. One space per code point keeps offsets."""
    parser = _TableView()
    try:
        parser.feed(html)
        parser.close()
    except (ValueError, AssertionError):  # HTMLParser also rejects invalid marked sections.
        return text
    if parser.stack or not parser.has_rows or "".join(parser.parts).rstrip() != text:
        return text
    for index in parser.padding:
        parser.parts[index] = " " * len(parser.parts[index])
    return "".join(parser.parts)[:len(text)]
