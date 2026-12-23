"""Shared pure-Python/Pydantic RESULT_VERSION = 5 builder and atomic writer for Paddle OCR adapters.

Produces canonical FREE parse directories (`input.pdf`, `time.json`, `result/result.json`,
`result/pages/<n>.json`) that strictly validate through `kei_exp.pagefile.load_result`
(`RESULT_VERSION = 5`, `extra="forbid"`, `allow_inf_nan=False`) without importing any Paddle
runtime, vLLM client, or `kei_exp` converter module at import time.
"""
from __future__ import annotations

import hashlib
import html as html_mod
import json
import math
import os
import platform
import re
import secrets
import shutil
from collections.abc import Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime
from html.parser import HTMLParser
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as pkg_version
from pathlib import Path, PureWindowsPath
from typing import Any, Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

RESULT_VERSION: Final[int] = 5
MANIFEST: Final[str] = "result.json"
DEFAULT_DPI: Final[int] = 250
# The preparer and the two sides of a frozen evaluation must agree on these defaults.
VL_TEXT_RULES: Final[int] = 6
VL_LAYOUT_THRESHOLD: Final[float] = 0.3
VL_TABLE_BANDS: Final[int] = 3
_HASH_CHUNK: Final[int] = 1 << 20

PointBox = tuple[float, float, float, float]  # (left, top, right, bottom) in top-left PDF points
PixelBox = tuple[int, int, int, int]          # half-open pixel rectangle [left, right) x [top, bottom)

_WEIGHT_EXTENSIONS: Final[frozenset[str]] = frozenset({
    ".pdiparams",
    ".pdmodel",
    ".pdopt",
    ".onnx",
    ".safetensors",
    ".bin",
    ".pt",
    ".pth",
    ".json",
    ".yml",
    ".yaml",
})

_LABEL_MAP: Final[dict[str, str]] = {
    "doc_title": "Title",
    "document_title": "Title",
    "title": "Title",
    "paragraph_title": "SectionHeader",
    "section_header": "SectionHeader",
    "section_title": "SectionHeader",
    "sub_title": "SectionHeader",
    "subtitle": "SectionHeader",
    "abstract_title": "SectionHeader",
    "reference_title": "SectionHeader",
    "content_title": "SectionHeader",
    "text": "Text",
    "paragraph": "Text",
    "abstract": "Text",
    "content": "Text",
    "reference": "Text",
    "reference_content": "Text",
    "aside_text": "Text",
    "vertical_text": "Text",
    "algorithm": "Text",
    "code": "Text",
    "table": "Table",
    "table_title": "Caption",
    "figure_title": "Caption",
    "chart_title": "Caption",
    "caption": "Caption",
    "header": "PageHeader",
    "header_image": "PageHeader",
    "page_header": "PageHeader",
    "footer": "PageFooter",
    "footer_image": "PageFooter",
    "number": "PageFooter",
    "page_number": "PageFooter",
    "page_footer": "PageFooter",
    "footnote": "Footnote",
    "vision_footnote": "Footnote",
    "formula": "Formula",
    "display_formula": "Formula",
    "inline_formula": "Formula",
    "formula_number": "Formula",
    "equation": "Formula",
    "list": "ListItem",
    "list_item": "ListItem",
    "image": "Figure",
    "figure": "Figure",
    "chart": "Figure",
    "picture": "Figure",
    "seal": "Seal",
}

_TABLE_EXTRACT_RE = re.compile(r"<table\b[^>]*>.*?</table>", re.IGNORECASE | re.DOTALL)


# ---------------------------------------------------------------------------
# Canonical hashing & atomic publishing (matches kei_exp.canonical / files)
# ---------------------------------------------------------------------------


def canonical_json(value: BaseModel | Mapping[str, Any] | Sequence[Any]) -> bytes:
    """Canonical JSON bytes matching `kei_exp.canonical.canonical_json`."""
    payload = value.model_dump(mode="json") if isinstance(value, BaseModel) else value
    return json.dumps(
        payload,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    """Chunked SHA-256 hex digest matching `kei_exp.canonical.sha256_file`."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(_HASH_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def result_digest(hashes: Mapping[int, str]) -> str:
    """Content digest over page-file hashes matching `kei_exp.pagefile.result_digest`."""
    return hashlib.sha256(
        canonical_json({"pages": {str(n): hashes[n] for n in sorted(hashes)}})
    ).hexdigest()


def vl_settings(recipe: Mapping[str, Any]) -> dict[str, Any]:
    """Read the actual settings without filling in missing values from an older recipe."""
    config = recipe["config"]
    settings = {"text_rules": recipe.get("text_rules")}
    if config["mode"] != "spotting":
        settings.update(layout_threshold=config.get("layout_threshold"), table_bands=config.get("table_bands"))
        if type(settings["text_rules"]) is int and settings["text_rules"] >= 5:
            settings.update(ocr_figures=config.get("ocr_figures"), crop_padding_px=config.get("crop_padding_px"))
    return settings


def frozen_vl_settings(candidate: Mapping[str, Any]) -> dict[str, Any]:
    """Resolve the candidate's optional overrides against the defaults in the frozen code."""
    pins = candidate.get("ocr_vl", {})
    if not isinstance(pins, dict):
        raise PermissionError("Invalid frozen ocr_vl settings")
    rules = pins.get("text_rules", VL_TEXT_RULES)
    if type(rules) is not int or rules < 1:
        raise PermissionError("Invalid frozen ocr_vl.text_rules")
    settings: dict[str, Any] = {"text_rules": rules}
    if candidate.get("ocr_mode", "layout") != "spotting":
        settings.update(layout_threshold=VL_LAYOUT_THRESHOLD, table_bands=VL_TABLE_BANDS)
        if rules >= 5:
            settings.update(ocr_figures=False, crop_padding_px=0)
    if pins.keys() - settings.keys():
        raise PermissionError("Invalid frozen ocr_vl settings for this mode")
    settings.update(pins)
    threshold = settings.get("layout_threshold", VL_LAYOUT_THRESHOLD)
    bands = settings.get("table_bands", VL_TABLE_BANDS)
    padding = settings.get("crop_padding_px", 0)
    if type(padding) is not int or padding < 0:
        raise PermissionError("Invalid frozen ocr_vl.crop_padding_px")
    if type(settings.get("ocr_figures", False)) is not bool:
        raise PermissionError("Invalid frozen ocr_vl.ocr_figures")
    if type(threshold) not in (int, float) or not 0 <= threshold <= 1:
        raise PermissionError("Invalid frozen ocr_vl.layout_threshold")
    if type(bands) is not int or bands < 0:
        raise PermissionError("Invalid frozen ocr_vl.table_bands")
    return settings


def matches_vl_settings(candidate: Mapping[str, Any], actual: Any) -> bool:
    """Python equality alone accepts both false and 0.0 for an integer pin of zero."""
    if not isinstance(actual, Mapping) or actual != frozen_vl_settings(candidate):
        return False
    for key, value in actual.items():
        if key == "ocr_figures":
            if type(value) is not bool:
                return False
        elif type(value) is not int and not (key == "layout_threshold" and type(value) is float):
            return False
    return True


def recipe_fingerprint(recipe: Mapping[str, Any]) -> str:
    """Recipe fingerprint matching `kei_exp.result.fingerprint`."""
    return hashlib.sha256(canonical_json(dict(recipe))).hexdigest()


def new_generation() -> str:
    """Generation identity matching `kei_exp.result.new_generation`."""
    return f"{datetime.now(UTC):%Y%m%dT%H%M%S.%f}Z-{secrets.token_hex(4)}"


def page_path(result_dir: Path, number: int) -> Path:
    """Page file path matching `kei_exp.pagefile.page_path` (`pages/<n>.json`)."""
    return result_dir / "pages" / f"{number}.json"


@contextmanager
def publish(target: Path) -> Iterator[Path]:
    """Atomically write `target` via a same-directory `.part` sibling and `os.replace`."""
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(f"{target.name}.{secrets.token_hex(4)}.part")
    try:
        yield part
        os.replace(part, target)
    except BaseException:
        with suppress(OSError):
            part.unlink(missing_ok=True)
        raise


# ---------------------------------------------------------------------------
# RESULT_VERSION = 5 Pydantic models (field-for-field compatible with pagefile.py)
# ---------------------------------------------------------------------------


class _Base(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class CropResult(_Base):
    crop: int
    kind: str
    order: int
    bbox_pt: PointBox
    ink: float | None = None
    origin_pt: tuple[float, float]
    pt_per_px: tuple[float, float]
    source_px: PixelBox | None = None
    image_px: tuple[int, int]
    input_tokens: int | None = None
    output_tokens: int | None = None
    seconds: float | None = None
    stop: str | None = None
    capped: bool = False
    incomplete: str | None = None


class Unit(_Base):
    index: int
    kind: Literal["pdf_page", "book_page"]
    bbox_pt: PointBox
    crops: list[CropResult]

    @model_validator(mode="after")
    def _kind_follows_index(self) -> Self:
        if (self.kind == "pdf_page") != (self.index == 0):
            raise ValueError(
                f"unit {self.index} is {self.kind}: index 0 is the PDF page itself, any other a book page"
            )
        return self


class TableCell(_Base):
    cell_id: str
    row: int = Field(ge=0)
    column: int = Field(ge=0)
    rowspan: int = Field(ge=1)
    colspan: int = Field(ge=1)
    role: str | None
    text: str
    start: int = Field(ge=0)
    end: int = Field(ge=0)
    bbox_pt: PointBox | None

    @model_validator(mode="after")
    def _identity(self) -> Self:
        if self.cell_id != f"r{self.row}_c{self.column}" or self.end < self.start:
            raise ValueError("invalid table cell identity or text range")
        return self


class PageTable(_Base):
    rows: int = Field(ge=0)
    columns: int = Field(ge=0)
    cells: list[TableCell]
    producer: str

    @model_validator(mode="after")
    def _grid(self) -> Self:
        occupied: set[tuple[int, int]] = set()
        for cell in self.cells:
            if cell.row + cell.rowspan > self.rows or cell.column + cell.colspan > self.columns:
                raise ValueError("table cell extends beyond its grid")
            positions = {
                (r, c)
                for r in range(cell.row, cell.row + cell.rowspan)
                for c in range(cell.column, cell.column + cell.colspan)
            }
            if occupied & positions:
                raise ValueError("overlapping table cells")
            occupied |= positions
        return self


class PageSegment(_Base):
    model_config = ConfigDict(frozen=True, extra="forbid", allow_inf_nan=False)
    text: str
    html: str | None
    markdown: str | None
    label: str
    confidence: float | None
    status: Literal["ok", "error", "skipped"]
    unit: int
    crop: int | None
    bbox_px: tuple[float, float, float, float] | None
    bbox_pt: PointBox
    extent: Literal["block", "input"]
    table: PageTable | None = None
    boxes_pt: tuple[PointBox, ...] | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def _extent_follows_the_box(self) -> Self:
        if (self.extent == "input") != (self.bbox_px is None):
            raise ValueError(
                f"a segment of extent {self.extent!r} with bbox_px {self.bbox_px}: input means no engine box"
            )
        if self.boxes_pt is not None and (len(self.boxes_pt) < 2 or self.boxes_pt[0] != self.bbox_pt):
            raise ValueError("a segment's boxes must be several, bbox_pt the first")
        if self.table:
            for cell in self.table.cells:
                if cell.end > len(self.text) or self.text[cell.start:cell.end] != cell.text:
                    raise ValueError("table cell text does not match its parent segment")
        return self


class PageResult(_Base):
    generation: str
    page: int
    size_pt: tuple[float, float]
    units: list[Unit]
    segments: list[PageSegment]
    markdown: str
    complete: bool
    warnings: list[str]

    @model_validator(mode="after")
    def _cell_geometry(self) -> Self:
        width, height = self.size_pt
        for segment in self.segments:
            for cell in segment.table.cells if segment.table else []:
                if cell.bbox_pt is not None:
                    x0, y0, x1, y1 = cell.bbox_pt
                    if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height):
                        raise ValueError("table cell geometry is outside its physical page")
        return self


class PageEntry(_Base):
    sha256: str
    complete: bool


class Result(_Base):
    result_version: int
    generation: str
    digest: str
    fingerprint: str
    recipe: dict[str, Any]
    source_name: str
    page_count: int
    effective: dict[str, Any]
    started: str | None
    seconds: float | None
    status: Literal["success", "incomplete"]
    incomplete: str | None
    pages: dict[int, PageEntry]
    tokens: dict[str, int | None]
    reused_from: dict[str, str] | None = Field(default=None, exclude_if=lambda value: value is None)


# ---------------------------------------------------------------------------
# Coordinate conversion helpers
# ---------------------------------------------------------------------------


def _as_finite_float(value: Any) -> float | None:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def normalize_pixel_box(raw_box: Any) -> tuple[float, float, float, float] | None:
    """Normalize `[x0, y0, x1, y1]`, 8-value flat quad, or N-point polygon into ordered pixel `(x0, y0, x1, y1)`."""
    if raw_box is None:
        return None
    if hasattr(raw_box, "tolist"):
        raw_box = raw_box.tolist()
    if not isinstance(raw_box, (list, tuple)) or not raw_box:
        return None

    first = raw_box[0]
    if isinstance(first, (list, tuple)):
        xs: list[float] = []
        ys: list[float] = []
        for point in raw_box:
            if not isinstance(point, (list, tuple)) or len(point) < 2:
                return None
            x = _as_finite_float(point[0])
            y = _as_finite_float(point[1])
            if x is None or y is None:
                return None
            xs.append(x)
            ys.append(y)
        if len(xs) < 2:
            return None
        x0, x1 = min(xs), max(xs)
        y0, y1 = min(ys), max(ys)
    elif len(raw_box) == 4:
        nums = [_as_finite_float(v) for v in raw_box]
        if any(v is None for v in nums):
            return None
        a, b, c, d = nums  # type: ignore[misc]
        x0, x1 = (a, c) if a <= c else (c, a)
        y0, y1 = (b, d) if b <= d else (d, b)
    elif len(raw_box) >= 8 and len(raw_box) % 2 == 0:
        nums = [_as_finite_float(v) for v in raw_box]
        if any(v is None for v in nums):
            return None
        xs = [nums[i] for i in range(0, len(nums), 2)]  # type: ignore[misc]
        ys = [nums[i] for i in range(1, len(nums), 2)]  # type: ignore[misc]
        x0, x1 = min(xs), max(xs)
        y0, y1 = min(ys), max(ys)
    else:
        return None

    if x1 <= x0 or y1 <= y0:
        return None
    return (x0, y0, x1, y1)


def pdfium_pt_per_px(size_pt: tuple[float, float], image_px: tuple[int, int]) -> tuple[float, float]:
    """Exact per-axis PDF points per pixel for a page rendered at `(image_w, image_h)`."""
    width_pt, height_pt = float(size_pt[0]), float(size_pt[1])
    img_w, img_h = int(image_px[0]), int(image_px[1])
    if width_pt <= 0 or height_pt <= 0 or img_w <= 0 or img_h <= 0:
        raise ValueError(f"invalid page/image dimensions: size_pt={size_pt!r}, image_px={image_px!r}")
    return (width_pt / img_w, height_pt / img_h)


def clamp_point_box(box: PointBox, size_pt: tuple[float, float]) -> PointBox | None:
    """Clamp a point box to `[0, width] x [0, height]`, returning None if degenerate."""
    width, height = float(size_pt[0]), float(size_pt[1])
    vals = [_as_finite_float(v) for v in box]
    if any(v is None for v in vals):
        return None
    x0, y0, x1, y1 = vals  # type: ignore[misc]
    if x0 > x1:
        x0, x1 = x1, x0
    if y0 > y1:
        y0, y1 = y1, y0
    x0 = max(0.0, min(width, x0))
    x1 = max(0.0, min(width, x1))
    y0 = max(0.0, min(height, y0))
    y1 = max(0.0, min(height, y1))
    if not (0.0 <= x0 < x1 <= width and 0.0 <= y0 < y1 <= height):
        return None
    return (x0, y0, x1, y1)


def pixel_box_to_points(
    bbox_px: Any,
    *,
    size_pt: tuple[float, float],
    dpi: float = DEFAULT_DPI,
    origin_pt: tuple[float, float] = (0.0, 0.0),
    pt_per_px: tuple[float, float] | None = None,
    clamp: bool = True,
) -> PointBox | None:
    """Convert pixel bbox (4-box or quad) to top-left PDF points `(left, top, right, bottom)`."""
    norm = normalize_pixel_box(bbox_px)
    if norm is None:
        return None
    if pt_per_px is not None:
        sx, sy = float(pt_per_px[0]), float(pt_per_px[1])
    else:
        if dpi <= 0 or not math.isfinite(dpi):
            raise ValueError(f"dpi must be positive finite, got {dpi!r}")
        sx = sy = 72.0 / float(dpi)
    ox, oy = float(origin_pt[0]), float(origin_pt[1])
    x0, y0, x1, y1 = norm
    pts: PointBox = (ox + x0 * sx, oy + y0 * sy, ox + x1 * sx, oy + y1 * sy)
    if clamp:
        return clamp_point_box(pts, size_pt)
    if not all(math.isfinite(v) for v in pts) or pts[0] >= pts[2] or pts[1] >= pts[3]:
        return None
    return pts


# ---------------------------------------------------------------------------
# HTML -> text & PageTable projection (exact match with kei_exp.transcription)
# ---------------------------------------------------------------------------


class _TextOf(HTMLParser):
    """Exact match with `kei_exp.transcription.types._TextOf`."""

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
    """Plain text of block HTML matching `kei_exp.transcription.types.html_to_text`."""
    parser = _TextOf()
    parser.feed(html)
    parser.close()
    return "".join(parser.parts).rstrip()


class _Cells(_TextOf):
    """Exact match with `kei_exp.transcription.tables._Cells`."""

    def __init__(self) -> None:
        super().__init__()
        self.cells: list[dict[str, Any]] = []
        self.occupied: set[tuple[int, int]] = set()
        self.row = -1
        self.depth = 0
        self.current: dict[str, Any] | None = None
        self.valid = True

    def text_offset(self) -> int:
        return sum(map(len, self.parts))

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        super().handle_starttag(tag, attrs)
        if tag == "table":
            self.depth += 1
            if self.depth > 1:
                self.valid = False
        if self.depth != 1:
            return
        if tag == "tr":
            self.row += 1
        elif tag in ("td", "th"):
            if self.current is not None or self.row < 0:
                self.valid = False
                return
            attributes = dict(attrs)
            try:
                rowspan = int(attributes.get("rowspan") or 1)
                colspan = int(attributes.get("colspan") or 1)
            except ValueError:
                self.valid = False
                return
            if not (1 <= rowspan <= 1000 and 1 <= colspan <= 1000 and rowspan * colspan <= 10000):
                self.valid = False
                return
            column = 0
            while (self.row, column) in self.occupied:
                column += 1
            positions = {
                (r, c)
                for r in range(self.row, self.row + rowspan)
                for c in range(column, column + colspan)
            }
            if self.occupied & positions:
                self.valid = False
            self.occupied |= positions
            if tag == "th":
                scope = (attributes.get("scope") or "").strip().lower()
                role = "row_header" if scope == "row" else "column_header"
            else:
                role = "data"
            self.current = {
                "cell_id": f"r{self.row}_c{column}",
                "row": self.row,
                "column": column,
                "rowspan": rowspan,
                "colspan": colspan,
                "role": role,
                "start": self.text_offset(),
                "bbox_pt": None,
            }

    def handle_endtag(self, tag: str) -> None:
        if tag in ("td", "th") and self.depth == 1 and self.current is not None:
            self.cells.append({**self.current, "end": self.text_offset()})
            self.current = None
        if tag == "table":
            self.depth -= 1
        super().handle_endtag(tag)


def extract_table_html(raw_html: str) -> str:
    """Strip outer `<html><body>` wrapper when present, returning the `<table>...</table>` fragment."""
    stripped = raw_html.strip()
    match = _TABLE_EXTRACT_RE.search(stripped)
    return match.group(0) if match else stripped


def _box_intersection_area(box_a: PointBox, box_b: PointBox) -> float:
    x0 = max(box_a[0], box_b[0])
    y0 = max(box_a[1], box_b[1])
    x1 = min(box_a[2], box_b[2])
    y1 = min(box_a[3], box_b[3])
    if x1 <= x0 or y1 <= y0:
        return 0.0
    return (x1 - x0) * (y1 - y0)


def _validate_cell_boxes_geometry(
    raw_cells: Sequence[Mapping[str, Any]],
    aligned_boxes: Sequence[PointBox | None],
    *,
    table_bbox_pt: PointBox | None = None,
) -> str | None:
    """Verify span-aware grid monotonicity, table containment, and non-duplication for table cell boxes.

    Returns None if geometry is consistent, or a short diagnostic reason why all cell boxes must be dropped.
    """
    populated = [(cell, box) for cell, box in zip(raw_cells, aligned_boxes) if box is not None]
    if not populated:
        return None

    if table_bbox_pt is not None:
        tb_x0, tb_y0, tb_x1, tb_y1 = table_bbox_pt
        tol_x = max(2.0, 0.02 * max(0.0, tb_x1 - tb_x0))
        tol_y = max(2.0, 0.02 * max(0.0, tb_y1 - tb_y0))
        for cell, box in populated:
            if (
                box[0] < tb_x0 - tol_x
                or box[1] < tb_y0 - tol_y
                or box[2] > tb_x1 + tol_x
                or box[3] > tb_y1 + tol_y
            ):
                return f"cell {cell['cell_id']} lies outside table bbox"

    tol_pt = 2.0
    n = len(populated)
    for i in range(n):
        cell_a, box_a = populated[i]
        area_a = (box_a[2] - box_a[0]) * (box_a[3] - box_a[1])
        cx_a = 0.5 * (box_a[0] + box_a[2])
        cy_a = 0.5 * (box_a[1] + box_a[3])
        r0_a, r1_a = cell_a["row"], cell_a["row"] + cell_a["rowspan"]
        c0_a, c1_a = cell_a["column"], cell_a["column"] + cell_a["colspan"]
        rounded_a = tuple(round(v, 2) for v in box_a)

        for j in range(i + 1, n):
            cell_b, box_b = populated[j]
            rounded_b = tuple(round(v, 2) for v in box_b)
            if rounded_a == rounded_b:
                return f"duplicate cell boxes for {cell_a['cell_id']} and {cell_b['cell_id']}"

            area_b = (box_b[2] - box_b[0]) * (box_b[3] - box_b[1])
            inter = _box_intersection_area(box_a, box_b)
            min_area = min(area_a, area_b)
            if min_area > 0.0 and (inter / min_area) > 0.5:
                return f"heavily overlapping cell boxes for {cell_a['cell_id']} and {cell_b['cell_id']}"

            cx_b = 0.5 * (box_b[0] + box_b[2])
            cy_b = 0.5 * (box_b[1] + box_b[3])
            r0_b, r1_b = cell_b["row"], cell_b["row"] + cell_b["rowspan"]
            c0_b, c1_b = cell_b["column"], cell_b["column"] + cell_b["colspan"]

            rows_overlap = r0_a < r1_b and r0_b < r1_a
            cols_overlap = c0_a < c1_b and c0_b < c1_a

            # Horizontal monotonicity within overlapping row bands
            if rows_overlap and c1_a <= c0_b:
                if not (
                    cx_a < cx_b
                    and box_a[0] < box_b[0]
                    and box_a[2] <= box_b[0] + tol_pt
                    and min(box_a[3], box_b[3]) > max(box_a[1], box_b[1]) - tol_pt
                ):
                    return f"horizontal grid order violated between {cell_a['cell_id']} and {cell_b['cell_id']}"
            elif rows_overlap and c1_b <= c0_a and not (
                cx_b < cx_a
                and box_b[0] < box_a[0]
                and box_b[2] <= box_a[0] + tol_pt
                and min(box_a[3], box_b[3]) > max(box_a[1], box_b[1]) - tol_pt
            ):
                return f"horizontal grid order violated between {cell_b['cell_id']} and {cell_a['cell_id']}"

            # Vertical monotonicity when one cell is strictly above the other
            if r1_a <= r0_b:
                if not (cy_a < cy_b and box_a[1] < box_b[3]):
                    return f"vertical row order violated between {cell_a['cell_id']} and {cell_b['cell_id']}"
                if cols_overlap and not (
                    box_a[1] < box_b[1]
                    and box_a[3] <= box_b[1] + tol_pt
                    and min(box_a[2], box_b[2]) > max(box_a[0], box_b[0]) - tol_pt
                ):
                    return f"vertical column order violated between {cell_a['cell_id']} and {cell_b['cell_id']}"
            elif r1_b <= r0_a:
                if not (cy_b < cy_a and box_b[1] < box_a[3]):
                    return f"vertical row order violated between {cell_b['cell_id']} and {cell_a['cell_id']}"
                if cols_overlap and not (
                    box_b[1] < box_a[1]
                    and box_b[3] <= box_a[1] + tol_pt
                    and min(box_a[2], box_b[2]) > max(box_a[0], box_b[0]) - tol_pt
                ):
                    return f"vertical column order violated between {cell_b['cell_id']} and {cell_a['cell_id']}"

            # Span-extent checks: a spanning cell must reach into its final spanned row/column
            if cell_a["rowspan"] > 1 and r0_b == r1_a - 1 and box_a[3] <= box_b[1]:
                return f"rowspan cell {cell_a['cell_id']} does not reach row {r0_b}"
            if cell_b["rowspan"] > 1 and r0_a == r1_b - 1 and box_b[3] <= box_a[1]:
                return f"rowspan cell {cell_b['cell_id']} does not reach row {r0_a}"
            if cell_a["colspan"] > 1 and c0_b == c1_a - 1 and box_a[2] <= box_b[0]:
                return f"colspan cell {cell_a['cell_id']} does not reach column {c0_b}"
            if cell_b["colspan"] > 1 and c0_a == c1_b - 1 and box_b[2] <= box_a[0]:
                return f"colspan cell {cell_b['cell_id']} does not reach column {c0_a}"

    return None


def build_page_table(
    raw_html: str,
    *,
    producer: str,
    cell_boxes_pt: Sequence[PointBox | None] | None = None,
    size_pt: tuple[float, float] | None = None,
    table_bbox_pt: PointBox | None = None,
    require_complete_boxes: bool = False,
    validate_grid_geometry: bool = True,
) -> tuple[str, str, PageTable | None, list[str]]:
    """Parse HTML table into canonical `(clean_html, text, PageTable | None, warnings)`.

    Fails closed on malformed HTML (returning `PageTable=None`) and fails closed on
    `cell_boxes_pt` count mismatch, missing/invalid boxes (when `require_complete_boxes=True`),
    or unproven/misaligned grid geometry (clearing every `cell.bbox_pt` to `None` and recording
    `cell_geometry: dropped` in warnings instead of corrupting cell geometry).
    """
    clean_html = extract_table_html(raw_html)
    warnings: list[str] = []
    parser = _Cells()
    parser.feed(clean_html)
    parser.close()
    text = "".join(parser.parts).rstrip()
    if not parser.valid or parser.current is not None or parser.depth != 0 or not parser.cells:
        warnings.append("malformed or empty HTML table; PageTable omitted")
        return clean_html, text, None, warnings

    aligned_boxes: list[PointBox | None] = [None] * len(parser.cells)
    if cell_boxes_pt is not None:
        if len(cell_boxes_pt) != len(parser.cells):
            warnings.append(
                f"cell_geometry: dropped: table cell box count mismatch ({len(cell_boxes_pt)} boxes vs "
                f"{len(parser.cells)} HTML cells); cell bbox_pt cleared"
            )
        else:
            invalid_count = 0
            missing_count = 0
            for idx, box in enumerate(cell_boxes_pt):
                if box is None:
                    missing_count += 1
                    continue
                # Reject padded or off-page detector boxes before clamping can make
                # them look like plausible cells at a page edge. Allow roundoff only.
                if require_complete_boxes and size_pt is not None and not (
                    -1e-6 <= box[0] < box[2] <= size_pt[0] + 1e-6
                    and -1e-6 <= box[1] < box[3] <= size_pt[1] + 1e-6
                ):
                    invalid_count += 1
                    continue
                validated = clamp_point_box(box, size_pt) if size_pt is not None else box
                if validated is None or validated[0] >= validated[2] or validated[1] >= validated[3]:
                    invalid_count += 1
                    continue
                if size_pt is not None:
                    w, h = size_pt
                    if not (0.0 <= validated[0] < validated[2] <= w and 0.0 <= validated[1] < validated[3] <= h):
                        invalid_count += 1
                        continue
                aligned_boxes[idx] = validated

            if require_complete_boxes and (invalid_count > 0 or missing_count > 0):
                aligned_boxes = [None] * len(parser.cells)
                warnings.append(
                    f"cell_geometry: dropped: {invalid_count} invalid and {missing_count} missing cell boxes "
                    "in complete cell_box_list"
                )
            else:
                if invalid_count:
                    warnings.append(f"{invalid_count} invalid or out-of-bounds table cell bbox_pt entries cleared")
                if validate_grid_geometry:
                    geom_err = _validate_cell_boxes_geometry(
                        parser.cells,
                        aligned_boxes,
                        table_bbox_pt=table_bbox_pt,
                    )
                    if geom_err is not None:
                        aligned_boxes = [None] * len(parser.cells)
                        warnings.append(f"cell_geometry: dropped: {geom_err}")

    cells: list[TableCell] = []
    for raw_cell, bbox in zip(parser.cells, aligned_boxes):
        start = min(raw_cell["start"], len(text))
        end = min(raw_cell["end"], len(text))
        cells.append(
            TableCell(
                cell_id=raw_cell["cell_id"],
                row=raw_cell["row"],
                column=raw_cell["column"],
                rowspan=raw_cell["rowspan"],
                colspan=raw_cell["colspan"],
                role=raw_cell["role"],
                text=text[start:end],
                start=start,
                end=end,
                bbox_pt=bbox,
            )
        )
    table = PageTable(
        rows=max(c.row + c.rowspan for c in cells),
        columns=max(c.column + c.colspan for c in cells),
        cells=cells,
        producer=producer,
    )
    return clean_html, text, table, warnings


def map_paddle_label(raw_label: str | None) -> str:
    """Map PaddleOCR / PP-DocLayout block labels onto FREE canonical segment labels."""
    if not raw_label:
        return "Text"
    key = re.sub(r"[\s\-]+", "_", str(raw_label).strip().lower())
    if key in _LABEL_MAP:
        return _LABEL_MAP[key]
    cleaned = str(raw_label).strip()
    return cleaned if cleaned else "Text"


def wrap_block_html(text: str, label: str) -> str:
    """Wrap plain text in semantic block HTML so `html_to_text(html) == text.rstrip()`."""
    escaped = html_mod.escape(text, quote=False).replace("\r\n", "\n").replace("\r", "\n").replace("\n", "<br>")
    if label == "Title":
        return f"<h1>{escaped}</h1>"
    if label == "SectionHeader":
        return f"<h2>{escaped}</h2>"
    if label == "ListItem":
        return f"<li>{escaped}</li>"
    return f"<p>{escaped}</p>"


# ---------------------------------------------------------------------------
# Segment & page draft builders
# ---------------------------------------------------------------------------


def build_segment(
    *,
    label: str,
    bbox_pt: PointBox | None = None,
    unit: int = 0,
    crop: int | None = None,
    bbox_px: tuple[float, float, float, float] | None = None,
    text: str | None = None,
    html: str | None = None,
    markdown: str | None = None,
    confidence: float | None = None,
    status: Literal["ok", "error", "skipped"] = "ok",
    table: PageTable | None = None,
    boxes_pt: Sequence[PointBox] | None = None,
) -> PageSegment:
    """Construct a validated `PageSegment` adhering strictly to `pagefile.py` invariants."""
    resolved_boxes: tuple[PointBox, ...] | None = None
    if boxes_pt is not None:
        valid_boxes = tuple(tuple(float(v) for v in b) for b in boxes_pt)  # type: ignore[misc]
        if len(valid_boxes) >= 2:
            if bbox_pt is None:
                bbox_pt = valid_boxes[0]
            elif tuple(float(v) for v in bbox_pt) != valid_boxes[0]:
                raise ValueError(
                    f"PageSegment requires boxes_pt[0] == bbox_pt; got bbox_pt={bbox_pt!r}, boxes_pt[0]={valid_boxes[0]!r}"
                )
            resolved_boxes = valid_boxes  # type: ignore[assignment]
        elif len(valid_boxes) == 1 and bbox_pt is None:
            bbox_pt = valid_boxes[0]

    if bbox_pt is None:
        raise ValueError("build_segment requires bbox_pt (or non-empty boxes_pt)")
    resolved_bbox_pt: PointBox = tuple(float(v) for v in bbox_pt)  # type: ignore[assignment]

    resolved_bbox_px: tuple[float, float, float, float] | None = (
        tuple(float(v) for v in bbox_px) if bbox_px is not None else None  # type: ignore[assignment]
    )
    extent: Literal["block", "input"] = "block" if resolved_bbox_px is not None else "input"

    if extent == "block":
        if html is None:
            raw_text = "" if text is None else text
            html = wrap_block_html(raw_text, label)
            resolved_text = html_to_text(html)
        else:
            resolved_text = html_to_text(html) if text is None else text
        resolved_markdown = None
    else:
        resolved_text = "" if text is None else text
        resolved_markdown = resolved_text if markdown is None else markdown
        html = None

    conf = _as_finite_float(confidence) if confidence is not None else None
    return PageSegment(
        text=resolved_text,
        html=html,
        markdown=resolved_markdown,
        label=label,
        confidence=conf,
        status=status,
        unit=unit,
        crop=crop,
        bbox_px=resolved_bbox_px,
        bbox_pt=resolved_bbox_pt,
        extent=extent,
        table=table,
        boxes_pt=resolved_boxes,
    )


def make_page_markdown(segments: Sequence[PageSegment]) -> str:
    """Derive clean page Markdown from ordered segments when the backend emits none."""
    chunks: list[str] = []
    for seg in segments:
        if seg.status != "ok":
            continue
        if seg.markdown and seg.markdown.strip():
            chunks.append(seg.markdown.strip())
            continue
        body = seg.text.strip()
        if not body:
            continue
        if seg.label == "Title":
            chunks.append(f"# {body}")
        elif seg.label == "SectionHeader":
            chunks.append(f"## {body}")
        elif seg.label == "ListItem":
            chunks.append(f"- {body}" if not body.startswith(("-", "*", "•")) else body)
        elif seg.table is not None and seg.html:
            chunks.append(seg.html.strip())
        else:
            chunks.append(body)
    return "\n\n".join(chunks)


@dataclass(frozen=True)
class PageDraft:
    """Per-page input passed to `write_result_directory` / `write_parse_directory`."""

    page: int
    size_pt: tuple[float, float]
    crops: list[CropResult] = field(default_factory=list)
    segments: list[PageSegment] = field(default_factory=list)
    markdown: str | None = None
    complete: bool = True
    warnings: list[str] = field(default_factory=list)
    units: list[Unit] | None = None


def make_failed_page(
    *,
    page: int,
    size_pt: tuple[float, float],
    reason: str,
    crop_ordinal: int | None = None,
    image_px: tuple[int, int] = (1, 1),
    seconds: float | None = None,
) -> PageDraft:
    """Fail-closed helper recording an errored/incomplete page rather than dropping it."""
    width, height = float(size_pt[0]), float(size_pt[1])
    ordinal = page if crop_ordinal is None else crop_ordinal
    img_w, img_h = max(1, int(image_px[0])), max(1, int(image_px[1]))
    crop = CropResult(
        crop=ordinal,
        kind="page",
        order=0,
        bbox_pt=(0.0, 0.0, width, height),
        ink=None,
        origin_pt=(0.0, 0.0),
        pt_per_px=(width / img_w, height / img_h),
        source_px=None,
        image_px=(img_w, img_h),
        input_tokens=None,
        output_tokens=None,
        seconds=seconds,
        stop=None,
        capped=False,
        incomplete=reason,
    )
    return PageDraft(
        page=page,
        size_pt=(width, height),
        crops=[crop],
        segments=[],
        markdown="",
        complete=False,
        warnings=[reason],
    )


# ---------------------------------------------------------------------------
# Provenance, versions, model hashes, and recipe contract
# ---------------------------------------------------------------------------


def collect_versions(
    packages: Sequence[str] = (),
    *,
    extra: Mapping[str, str | None] | None = None,
) -> dict[str, str]:
    """Collect installed distribution versions without importing runtime packages."""
    found: dict[str, str] = {"python": platform.python_version()}
    defaults = ("pydantic", "pillow", "pypdfium2")
    seen: set[str] = set()
    for name in (*defaults, *packages):
        if name in seen:
            continue
        seen.add(name)
        try:
            found[name] = pkg_version(name)
        except PackageNotFoundError:
            continue
    if extra:
        for key, value in extra.items():
            if value is not None and str(value).strip():
                found[str(key)] = str(value).strip()
    return found


def hash_model_directory(
    root: Path,
    *,
    prefix: str = "",
    max_files: int = 512,
    extensions: frozenset[str] = _WEIGHT_EXTENSIONS,
) -> dict[str, str]:
    """Deterministically SHA-256 weight/config files under a local model directory using relative paths."""
    root = Path(root)
    if not root.exists():
        return {}
    if root.is_file():
        key = f"{prefix}/{root.name}" if prefix else root.name
        return {key: sha256_file(root)}
    hashes: dict[str, str] = {}
    files = sorted(
        p for p in root.rglob("*")
        if p.is_file() and (not extensions or p.suffix.lower() in extensions)
    )
    if len(files) > max_files:
        raise ValueError(
            f"model directory {root.name!r} has {len(files)} matching files, exceeding max_files={max_files}; "
            "refusing to emit a truncated model hash"
        )
    for path in files:
        rel = path.relative_to(root).as_posix()
        key = f"{prefix}/{rel}" if prefix else rel
        hashes[key] = sha256_file(path)
    return hashes


def summarize_model_hashes(model_hashes: Mapping[str, str]) -> str | None:
    """Deterministic SHA-256 summary digest over a `model_hashes` map (or None if empty)."""
    if not model_hashes:
        return None
    ordered = {k: model_hashes[k] for k in sorted(model_hashes)}
    return hashlib.sha256(canonical_json(ordered)).hexdigest()


def build_recipe(
    *,
    transcriber: str,
    source_sha256: str,
    model: str,
    repo: str,
    dpi: int = DEFAULT_DPI,
    layout_model: str | None = None,
    cut: str = "none",
    page_source: str = "pdf",
    pages_requested: tuple[int, int] | Sequence[int] | None = None,
    ocr_revision: str | None = None,
    config: Mapping[str, Any] | None = None,
    models: Mapping[str, Any] | None = None,
    model_hashes: Mapping[str, str] | None = None,
    versions: Mapping[str, str] | None = None,
    text_rules: int = 1,
    max_image_size: int | None = None,
    max_output_tokens: int | None = None,
    ingest_digest: str | None = None,
) -> dict[str, Any]:
    """Build the canonical `Result.recipe` dictionary shared by Paddle adapters and `_validate_recipe_ocr`.

    Required top-level keys for Paddle transcribers (`pp_structurev3`, `paddleocr_vl`):
    - `result_version`: 5
    - `source_sha256`: 64-char hex SHA-256 of `input.pdf`
    - `ingest_digest`: None (for `page_source="pdf"`)
    - `transcriber`: `"pp_structurev3"` or `"paddleocr_vl"`
    - `model`: short pipeline/model name
    - `repo`: canonical upstream repo/model identifier
    - `dpi` & `crop_dpi`: positive integer render DPI (default 250)
    - `cut`: `"none"` or `"pp_doclayout"`
    - `layout_model`: layout detector name/ID (or None)
    - `page_source`: `"pdf"`
    - `pages_requested`: None or `[first, last]`
    - `ocr_revision`: pinned model revision, weights digest, or explicit revision string
    - `config`: dict of deterministic adapter/pipeline flags
    - `models`: dict of sub-model metadata (IDs, revisions, optional digests)
    - `model_hashes`: dict of `{relative_key: sha256}` for local weights (empty dict when remote-only)
    - `versions`: dict of package/runtime version strings
    - `text_rules`: positive integer adapter text-projection version
    """
    if not transcriber or not isinstance(transcriber, str):
        raise ValueError(f"transcriber must be a non-empty string, got {transcriber!r}")
    if not isinstance(source_sha256, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", source_sha256):
        raise ValueError(f"source_sha256 must be a 64-char hex digest, got {source_sha256!r}")
    if not model or not repo:
        raise ValueError("model and repo must be non-empty strings")
    if type(dpi) is not int or dpi <= 0:
        raise ValueError(f"dpi must be a positive int, got {dpi!r}")

    hashes_clean = {str(k): str(v) for k, v in sorted((model_hashes or {}).items())}
    resolved_revision = (ocr_revision or "").strip() or summarize_model_hashes(hashes_clean) or ""
    versions_clean = dict(versions) if versions is not None else collect_versions()

    recipe: dict[str, Any] = {
        "result_version": RESULT_VERSION,
        "source_sha256": source_sha256,
        "ingest_digest": ingest_digest,
        "transcriber": transcriber,
        "model": model,
        "repo": repo,
        "cut": cut,
        "crop_dpi": dpi,
        "dpi": dpi,
        "layout_model": layout_model,
        "page_source": page_source,
        "pages_requested": list(pages_requested) if pages_requested is not None else None,
        "max_image_size": max_image_size,
        "max_output_tokens": max_output_tokens,
        "config": dict(config or {}),
        "models": dict(models or {}),
        "model_hashes": hashes_clean,
        "versions": versions_clean,
        "text_rules": int(text_rules),
    }
    if resolved_revision:
        recipe["ocr_revision"] = resolved_revision
    return recipe


# ---------------------------------------------------------------------------
# Atomic RESULT_VERSION = 5 writers
# ---------------------------------------------------------------------------


def _sum_optional_ints(values: Iterable[int | None]) -> int | None:
    known = [v for v in values if v is not None]
    return sum(known) if known else None


def _build_page_results(
    drafts: Sequence[PageDraft],
    *,
    generation: str,
) -> list[PageResult]:
    seen_pages: set[int] = set()
    page_results: list[PageResult] = []
    for draft in sorted(drafts, key=lambda d: d.page):
        if draft.page < 1:
            raise ValueError(f"page number must be >= 1, got {draft.page}")
        if draft.page in seen_pages:
            raise ValueError(f"duplicate page {draft.page}")
        seen_pages.add(draft.page)

        width, height = float(draft.size_pt[0]), float(draft.size_pt[1])
        if width <= 0 or height <= 0:
            raise ValueError(f"page {draft.page} size_pt must be positive, got {draft.size_pt!r}")

        units = (
            list(draft.units)
            if draft.units is not None
            else [
                Unit(
                    index=0,
                    kind="pdf_page",
                    bbox_pt=(0.0, 0.0, width, height),
                    crops=list(draft.crops),
                )
            ]
        )
        crop_incompletes = [
            crop.incomplete
            for unit in units
            for crop in unit.crops
            if crop.incomplete
        ]
        page_complete = bool(draft.complete) and not crop_incompletes
        warnings = list(draft.warnings)
        for reason in crop_incompletes:
            if reason not in warnings:
                warnings.append(reason)
        if not page_complete and not warnings:
            warnings.append(f"page {draft.page} marked incomplete")

        markdown = draft.markdown if draft.markdown is not None else make_page_markdown(draft.segments)
        page_results.append(
            PageResult(
                generation=generation,
                page=draft.page,
                size_pt=(width, height),
                units=units,
                segments=list(draft.segments),
                markdown=markdown,
                complete=page_complete,
                warnings=warnings,
            )
        )
    return page_results


def write_result_directory(
    result_dir: Path,
    *,
    pages: Sequence[PageDraft],
    recipe: Mapping[str, Any],
    source_name: str,
    page_count: int,
    effective: Mapping[str, Any] | None = None,
    started: str | None = None,
    seconds: float | None = None,
    generation: str | None = None,
    extra_incomplete: Sequence[str] = (),
) -> Result:
    """Atomically write `result/pages/<n>.json` and `result/result.json` (manifest last)."""
    if not pages:
        raise ValueError("cannot write a RESULT_VERSION = 5 directory with zero pages")
    if page_count < 1:
        raise ValueError(f"page_count must be >= 1, got {page_count}")

    result_dir = Path(result_dir)
    gen = generation or new_generation()
    recipe_dict = dict(recipe)
    fp = recipe_fingerprint(recipe_dict)
    built_pages = _build_page_results(pages, generation=gen)

    page_numbers = [p.page for p in built_pages]
    if page_numbers[0] < 1 or page_numbers[-1] > page_count:
        raise ValueError(f"page numbers {page_numbers} outside 1..{page_count}")

    pages_dir = result_dir / "pages"
    pages_dir.mkdir(parents=True, exist_ok=True)
    entries: dict[int, PageEntry] = {}
    for page_obj in built_pages:
        raw = (page_obj.model_dump_json(indent=2) + "\n").encode("utf-8")
        with publish(page_path(result_dir, page_obj.page)) as part:
            part.write_bytes(raw)
        entries[page_obj.page] = PageEntry(sha256=sha256_bytes(raw), complete=page_obj.complete)

    # Remove stale numeric page files so `load_result` finds exactly the listed set.
    for existing in pages_dir.glob("*.json"):
        if existing.stem.isdigit() and int(existing.stem) not in entries:
            existing.unlink()

    incomplete_reasons: list[str] = []
    for page_obj in built_pages:
        if not page_obj.complete:
            if page_obj.warnings:
                incomplete_reasons.extend(page_obj.warnings)
            else:
                incomplete_reasons.append(f"page {page_obj.page} is incomplete")
    for reason in extra_incomplete:
        if reason and reason not in incomplete_reasons:
            incomplete_reasons.append(reason)

    status: Literal["success", "incomplete"] = "incomplete" if incomplete_reasons else "success"
    incomplete_str = "; ".join(incomplete_reasons) if incomplete_reasons else None

    all_crops = [crop for p in built_pages for unit in p.units for crop in unit.crops]
    tokens_map = {
        "input": _sum_optional_ints(c.input_tokens for c in all_crops),
        "output": _sum_optional_ints(c.output_tokens for c in all_crops),
    }

    dpi_val = recipe_dict.get("dpi") or recipe_dict.get("crop_dpi")
    default_effective = {
        "max_size": recipe_dict.get("max_image_size"),
        "scale": (float(dpi_val) / 72.0) if isinstance(dpi_val, (int, float)) else None,
    }
    effective_dict = {**default_effective, **dict(effective or {})}

    manifest = Result(
        result_version=RESULT_VERSION,
        generation=gen,
        digest=result_digest({n: entry.sha256 for n, entry in entries.items()}),
        fingerprint=fp,
        recipe=recipe_dict,
        source_name=source_name,
        page_count=page_count,
        effective=effective_dict,
        started=started,
        seconds=round(float(seconds), 4) if seconds is not None else None,
        status=status,
        incomplete=incomplete_str,
        pages=entries,
        tokens=tokens_map,
    )
    manifest_bytes = (manifest.model_dump_json(indent=2) + "\n").encode("utf-8")
    with publish(result_dir / MANIFEST) as part:
        part.write_bytes(manifest_bytes)
    return manifest


def validate_batch_outputs(outputs: Iterable[tuple[str, Path]]) -> None:
    """Check all case IDs and destinations before allowing a batch to overwrite anything."""
    ids: set[str] = set()
    destinations: set[Path] = set()
    for case_id, dest in outputs:
        if case_id in ("", ".", "..") or PureWindowsPath(case_id).name != case_id:
            raise ValueError(f"Invalid case ID: {case_id!r}")
        resolved = dest.resolve()
        if case_id in ids or dest.is_symlink() or resolved in destinations:
            raise ValueError(f"Duplicate or redirected output for case {case_id!r}")
        ids.add(case_id)
        destinations.add(resolved)


def _stage_input_pdf(source_pdf: Path, dest_pdf: Path, *, expected_sha256: str, link_pdf: bool = False) -> None:
    """Copy (or hardlink) `source_pdf` to `dest_pdf` atomically and verify its SHA-256 on disk."""
    source_pdf = Path(source_pdf)
    dest_pdf = Path(dest_pdf)
    same_path = dest_pdf.exists() and dest_pdf.resolve() == source_pdf.resolve()
    if dest_pdf.exists():
        existing_sha = sha256_file(dest_pdf)
        if existing_sha == expected_sha256:
            return
        if same_path:
            raise ValueError(
                f"source PDF {source_pdf} SHA-256 mismatch: expected {expected_sha256}, got {existing_sha}"
            )
    # Verify the temporary file before publishing so a failed overwrite preserves the previous input.
    with publish(dest_pdf) as part:
        if link_pdf:
            try:
                os.link(source_pdf, part)
            except OSError:
                shutil.copyfile(source_pdf, part)
        else:
            shutil.copyfile(source_pdf, part)
        actual_sha = sha256_file(part)
        if actual_sha != expected_sha256:
            raise ValueError(
                f"staged input.pdf SHA-256 mismatch at {dest_pdf}: expected {expected_sha256}, got {actual_sha}"
            )


def _timing_metadata(manifest: Result) -> dict[str, Any]:
    """Keep the prep cost and its generation together across interrupted overwrites."""
    return {
        "seconds": manifest.seconds,
        "prep_s": manifest.seconds,
        "transcriber": manifest.recipe.get("transcriber"),
        "model": manifest.recipe.get("model"),
        "repo": manifest.recipe.get("repo"),
        "dpi": manifest.recipe.get("dpi") or manifest.recipe.get("crop_dpi"),
        "pages": manifest.page_count,
        "incompletePages": sorted(n for n, entry in manifest.pages.items() if not entry.complete),
        "status": manifest.status,
        "tokens": manifest.tokens,
        "result_digest": manifest.digest,
        "generation": manifest.generation,
        "fingerprint": manifest.fingerprint,
        "source_sha256": manifest.recipe.get("source_sha256"),
    }


def validate_timing_metadata(manifest: Result, pre: Mapping[str, Any]) -> None:
    """Reject stale or inconsistent Paddle prep metadata before reuse or inference."""
    if recipe_fingerprint(manifest.recipe) != manifest.fingerprint:
        raise ValueError("manifest fingerprint does not match recipe")
    if manifest.seconds is None or not math.isfinite(manifest.seconds) or manifest.seconds < 0:
        raise ValueError("invalid prep seconds in manifest")
    if not isinstance(pre, Mapping):
        raise TypeError("time.json must contain an object")
    for key, expected in _timing_metadata(manifest).items():
        if key not in pre or type(pre[key]) is not type(expected) or pre[key] != expected:
            raise ValueError(f"time.json {key} does not match manifest")


def validate_existing_parse_dir(
    parse_dir: Path,
    *,
    expected_source_sha256: str | None = None,
    expected_transcriber: str | None = None,
    expected_recipe: Mapping[str, Any] | None = None,
    require_complete: bool = True,
) -> tuple[bool, str]:
    """Validate an existing parse directory (`result/result.json`, `result/pages/<n>.json`, `time.json`).

    Require a consistent PDF, recipe, timing and generation in addition to the v5 page checks.
    """
    parse_dir = Path(parse_dir)
    result_dir = parse_dir / "result"
    manifest_path = result_dir / MANIFEST
    if not manifest_path.is_file():
        return False, "missing result/result.json"
    if not (parse_dir / "time.json").is_file():
        return False, "missing time.json"
    try:
        manifest = Result.model_validate_json(manifest_path.read_bytes())
    except (OSError, ValueError) as exc:
        return False, f"invalid manifest: {exc}"
    if manifest.result_version != RESULT_VERSION:
        return False, f"result_version={manifest.result_version} != {RESULT_VERSION}"
    if require_complete and manifest.status != "success":
        return False, f"manifest status={manifest.status!r} ({manifest.incomplete})"
    if expected_source_sha256 and manifest.recipe.get("source_sha256") != expected_source_sha256:
        return False, "source_sha256 mismatch"
    if expected_transcriber and manifest.recipe.get("transcriber") != expected_transcriber:
        return False, f"transcriber={manifest.recipe.get('transcriber')!r} != {expected_transcriber!r}"
    if expected_recipe is not None and recipe_fingerprint(expected_recipe) != manifest.fingerprint:
        return False, "requested recipe differs from existing parse"
    try:
        if sha256_file(parse_dir / "input.pdf") != manifest.recipe.get("source_sha256"):
            return False, "staged input.pdf SHA-256 mismatch"
        validate_timing_metadata(manifest, json.loads((parse_dir / "time.json").read_text(encoding="utf-8")))
    except (OSError, TypeError, ValueError) as exc:
        return False, str(exc)

    listed = sorted(manifest.pages)
    if not listed:
        return False, "manifest lists no pages"
    if listed[0] < 1 or listed[-1] > manifest.page_count:
        return False, f"listed pages {listed} outside 1..{manifest.page_count}"
    if require_complete and len(listed) != manifest.page_count:
        return False, f"listed {len(listed)} pages != page_count {manifest.page_count}"

    incomplete_pages = [n for n in listed if not manifest.pages[n].complete]
    if (manifest.status == "success") != (manifest.incomplete is None and not incomplete_pages):
        return False, "manifest status disagrees with page entries"

    pages_dir = result_dir / "pages"
    if not pages_dir.is_dir():
        return False, "missing result/pages directory"
    present = {int(p.stem) for p in pages_dir.glob("*.json") if p.stem.isdigit()}
    if present != set(listed):
        return False, f"present page files {sorted(present)} != listed {listed}"

    for num in listed:
        p_path = page_path(result_dir, num)
        try:
            raw = p_path.read_bytes()
        except OSError as exc:
            return False, str(exc)
        entry = manifest.pages[num]
        if sha256_bytes(raw) != entry.sha256:
            return False, f"page {num} sha256 mismatch"
        try:
            page_obj = PageResult.model_validate_json(raw)
        except ValueError as exc:
            return False, f"invalid page {num}: {exc}"
        if page_obj.page != num or page_obj.generation != manifest.generation or page_obj.complete != entry.complete:
            return False, f"page {num} header/completeness mismatch"

    expected_digest = result_digest({n: e.sha256 for n, e in manifest.pages.items()})
    if expected_digest != manifest.digest:
        return False, "result_digest mismatch"
    return True, "ok"


def write_parse_directory(
    parse_dir: Path,
    *,
    source_pdf: Path | None,
    pages: Sequence[PageDraft],
    recipe: Mapping[str, Any],
    source_name: str = "input.pdf",
    page_count: int,
    effective: Mapping[str, Any] | None = None,
    started: str | None = None,
    seconds: float = 0.0,
    generation: str | None = None,
    extra_incomplete: Sequence[str] = (),
    link_pdf: bool = False,
) -> Result:
    """Write a complete `infer_pilot.py`-compatible parse directory (`input.pdf`, `result/`, `time.json`)."""
    parse_dir = Path(parse_dir)
    parse_dir.mkdir(parents=True, exist_ok=True)
    if source_pdf is not None:
        expected_sha = str(recipe.get("source_sha256") or sha256_file(source_pdf))
        _stage_input_pdf(source_pdf, parse_dir / "input.pdf", expected_sha256=expected_sha, link_pdf=link_pdf)

    manifest = write_result_directory(
        parse_dir / "result",
        pages=pages,
        recipe=recipe,
        source_name=source_name,
        page_count=page_count,
        effective=effective,
        started=started,
        seconds=seconds,
        generation=generation,
        extra_incomplete=extra_incomplete,
    )

    time_payload = _timing_metadata(manifest)
    with publish(parse_dir / "time.json") as part:
        part.write_text(json.dumps(time_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest
