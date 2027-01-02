"""Pure data structures for vision-first page indexing and direct box Evidence."""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Literal

BBox = tuple[float, float, float, float]  # Normalized COCO [x, y, w, h] in displayed page space [0..1]
BoxPt = tuple[float, float, float, float]  # PDF points [x0, y0, x1, y1] from top-left of displayed page

PageMode = Literal["native_clean", "hybrid_raster", "ocr_layered", "scanned_or_broken"]
WordSource = Literal["pdf", "ocr", "none"]
EvidenceSource = Literal["pdf", "ocr"]
EvidenceSupport = Literal["literal", "supporting"]


def reading_window_id(first: int, last: int, continuation: int = 0) -> str:
    """The same logical window on initial read and replay, independent of the current budget."""
    return f"p{first}-{last}:{continuation}"


@dataclass(frozen=True)
class WordSpan:
    word_id: int
    text: str
    bbox: BBox
    ink_bbox: BBox
    painted: bool
    source: EvidenceSource
    upright: bool = True

    @property
    def y_center(self) -> float:
        return self.bbox[1] + self.bbox[3] * 0.5


@dataclass(frozen=True)
class VisualLine:
    line_id: int  # 1-based per page
    text: str
    bbox: BBox
    words: tuple[WordSpan, ...]
    column_gaps: int


@dataclass(frozen=True)
class PageIndex:
    page: int  # 1-based physical page number
    width_pt: float
    height_pt: float
    rotation: int
    user_unit: float
    mode: PageMode
    word_source: WordSource
    words: tuple[WordSpan, ...]
    lines: tuple[VisualLine, ...]
    raster_coverage: float
    tabular_line_ids: tuple[int, ...]
    reading_order_text: str
    load_error: str | None = None
    ocr_failed: bool = False

    def indexed_lines(self, max_chars: int = 5500) -> tuple[VisualLine, ...]:
        remaining = max_chars
        for index, line in enumerate(self.lines):
            remaining -= len(f"[L{line.line_id:02d}] {line.text}") + 1
            if remaining < 0:
                return self.lines[:index]
        return self.lines

    def line_index_text(self, max_chars: int = 5500, *, first_source: int | None = None) -> str:
        shown = self.indexed_lines(max_chars)
        entries = []
        for i, line in enumerate(shown):
            tag = f"L{line.line_id:02d}" if first_source is None else f"S{first_source + i}"
            entries.append(f"[{tag}] {line.text}")
        if len(shown) < len(self.lines):
            entries.append(f"... ({len(self.lines) - len(shown)} more lines truncated from index)")
        return "\n".join(entries)

    def line_by_id(self, line_id: int) -> VisualLine | None:
        if 1 <= line_id <= len(self.lines):
            return self.lines[line_id - 1]
        return None

    def norm_to_pt(self, bbox: BBox) -> BoxPt:
        """Convert normalized COCO [x, y, w, h] into clamped PDF points [x0, y0, x1, y1] rounded safely inward."""
        x, y, w, h = bbox
        raw_x0 = max(0.0, min(self.width_pt, x * self.width_pt))
        raw_y0 = max(0.0, min(self.height_pt, y * self.height_pt))
        raw_x1 = max(raw_x0, min(self.width_pt, (x + w) * self.width_pt))
        raw_y1 = max(raw_y0, min(self.height_pt, (y + h) * self.height_pt))
        x0 = max(0.0, min(math.floor(self.width_pt * 100) / 100, math.ceil(raw_x0 * 100) / 100))
        y0 = max(0.0, min(math.floor(self.height_pt * 100) / 100, math.ceil(raw_y0 * 100) / 100))
        x1 = min(math.floor(self.width_pt * 100) / 100, math.floor(raw_x1 * 100) / 100)
        y1 = min(math.floor(self.height_pt * 100) / 100, math.floor(raw_y1 * 100) / 100)
        if x1 <= x0:
            x0, x1 = raw_x0, raw_x1
        if y1 <= y0:
            y0, y1 = raw_y0, raw_y1
        return (x0, y0, x1, y1)


@dataclass(frozen=True)
class ImageRef:
    page: int
    dpi: int
    format: Literal["png", "jpeg"]
    crop_norm: BBox | None
    width_px: int
    height_px: int
    sha256: str


@dataclass(frozen=True)
class ParsedRef:
    path: str
    page: int
    line_span: tuple[int, int] | None = None


@dataclass(frozen=True)
class BoxLink:
    path: tuple[str | int, ...]
    page: int
    boxes_pt: tuple[BoxPt, ...] | None
    text: str
    source: EvidenceSource
    support: EvidenceSupport
    line_span: tuple[int, int] | None = None
    word_ids: tuple[int, ...] = ()
    abstention_reason: str | None = None

    def to_producer(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "kind": "box",
            "path": list(self.path),
            "page": int(self.page),
            "text": self.text if self.boxes_pt else "",
            "source": self.source,
            "support": self.support,
        }
        if self.boxes_pt:
            payload["boxes_pt"] = [[v for v in box] for box in self.boxes_pt]
        return payload
