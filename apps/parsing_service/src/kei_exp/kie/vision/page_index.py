"""Single-parse PDF geometry, page classification, ink registration, local OCR, and bounded LRU render cache.

Uses PDFium under kei_exp._pdfium.pdfium_lock, pypdf for metadata and local RapidOCR for scans.
The native lock protects extraction and its disposable visibility render. Release it before
encoding page images, registering embedded OCR or running a local OCR subprocess.
"""

from __future__ import annotations

import ctypes
import hashlib
import io
import json
import logging
import math
import os
import re
import threading
from collections import OrderedDict
from collections.abc import Callable, Iterator, Sequence
from contextlib import closing
from ctypes import c_float, c_uint
from dataclasses import dataclass
from functools import cached_property
from itertools import islice, pairwise
from pathlib import Path
from typing import Any, Literal

import numpy as np
import pypdf
import pypdfium2 as pdfium
from PIL import Image
from pypdfium2 import raw

from kei_exp._pdfium import pdfium_lock
from kei_exp.kie import local_ocr
from kei_exp.kie.extract import value_mark
from kei_exp.kie.vision.protocol import BBox, EvidenceSource, ImageRef, PageIndex, PageMode, VisualLine, WordSource, WordSpan

# The recovery parser logs raw PDF keys and byte fragments, even on a successful read.
# Keep its diagnostics out of worker and Desktop logs across concurrent reads.
logging.getLogger("pypdf").setLevel(logging.CRITICAL + 1)

_HYBRID_THRESHOLD = 0.12
_OCR_LAYERED_THRESHOLD = 0.70
_RENDER_CACHE_MAX_BYTES = 64 * 1024 * 1024
_MAX_RENDER_PIXELS = 40_000_000
_MAX_RENDER_EDGE = 16_384
_OCR_CACHE_MAX_PAGES = 128
_OCR_PAGE_CACHE: OrderedDict[tuple[Any, ...], tuple[WordSpan, ...]] = OrderedDict()
_OCR_CACHE_LOCK = threading.Lock()

_LayerInk = dict[int, list[tuple[BBox, BBox]]]
_Strip = tuple[float, float, float]
_Painted = dict[int, list[tuple[int, BBox, _Strip | None, bool]]]


def _merge_bboxes(boxes: list[BBox]) -> BBox:
    x0 = max(0.0, min(1.0, min(b[0] for b in boxes)))
    y0 = max(0.0, min(1.0, min(b[1] for b in boxes)))
    x1 = max(x0, min(1.0, max(b[0] + b[2] for b in boxes)))
    y1 = max(y0, min(1.0, max(b[1] + b[3] for b in boxes)))
    return (x0, y0, max(x1 - x0, 1e-6), max(y1 - y0, 1e-6))


def _clamp_norm_box(left: float, top: float, right: float, bottom: float) -> BBox | None:
    if not all(math.isfinite(v) for v in (left, top, right, bottom)):
        return None
    x0 = max(0.0, min(1.0, left))
    y0 = max(0.0, min(1.0, top))
    x1 = max(x0, min(1.0, right))
    y1 = max(y0, min(1.0, bottom))
    if x1 - x0 <= 1e-7 or y1 - y0 <= 1e-7:
        return None
    return (x0, y0, x1 - x0, y1 - y0)


def _rotate_norm_rect(left: float, top: float, right: float, bottom: float, quarters: int) -> BBox | None:
    for _ in range(quarters % 4):
        left, top, right, bottom = 1.0 - bottom, left, 1.0 - top, right
    return _clamp_norm_box(left, top, right, bottom)


def _cap_render_scale(disp_w: float, disp_h: float, scale: float) -> float:
    """Bound native allocation using PDFium's upward pixel rounding, including extreme UserUnit values."""
    if not all(math.isfinite(n) and n > 0 for n in (disp_w, disp_h, scale)):
        raise ValueError("Invalid render dimensions or scale")
    longest = max(disp_w, disp_h)
    capped = min(scale, _MAX_RENDER_EDGE / longest)
    if longest * capped > _MAX_RENDER_EDGE:  # division rounded upward
        capped = math.nextafter(capped, 0.0)
    if math.ceil(disp_w * capped) * math.ceil(disp_h * capped) > _MAX_RENDER_PIXELS:
        capped = min(capped, math.sqrt(_MAX_RENDER_PIXELS / (disp_w * disp_h)))
        # Rounding both sides up can still exceed the area budget. Drop one pixel.
        while math.ceil(disp_w * capped) * math.ceil(disp_h * capped) > _MAX_RENDER_PIXELS:
            capped = min(math.nextafter(capped, 0.0), (math.ceil(disp_w * capped) - 1) / disp_w,
                         (math.ceil(disp_h * capped) - 1) / disp_h)
    if round(min(disp_w, disp_h) * capped) < 1:
        raise ValueError("Page cannot render within pixel/edge bounds")
    return capped


def _bitmap_to_image(raw_bytes: bytes, width: int, height: int, stride: int, n_channels: int) -> Image.Image:
    """Let Pillow unpack PDFium rows, including their padding, after releasing the native lock."""
    if n_channels == 1:
        return Image.frombytes("L", (width, height), raw_bytes, "raw", "L", stride).convert("RGB")
    layout = {3: "BGR", 4: "BGRX"}[n_channels]
    return Image.frombytes("RGB", (width, height), raw_bytes, "raw", layout, stride)


def _collect_type3_fonts(resources: Any) -> tuple[bool, frozenset[str]]:
    """Walk nested Forms once. An unreadable object cannot hide a valid sibling."""
    stack, visited = [resources], set()
    names: set[str] = set()
    possible = False

    def resolve(ref):
        nonlocal possible
        try:
            obj = ref.get_object() if hasattr(ref, "get_object") else ref
            if isinstance(obj, dict) and id(obj) not in visited:
                visited.add(id(obj))
                return obj
        except Exception:
            possible = True
        return {}

    while stack:
        page = resolve(stack.pop())
        for key in ("/Font", "/XObject"):
            try:
                entries = resolve(page.get(key)).values()
            except Exception:
                possible = True
                continue
            for ref in entries:
                try:
                    obj = resolve(ref)
                    subtype = obj.get("/Subtype")
                    if key == "/XObject" and subtype == "/Form":
                        stack.append(obj.get("/Resources"))
                    elif key == "/Font" and subtype == "/Type3":
                        possible = True
                        name = str(obj.get("/BaseFont") or "").lstrip("/")
                        if name:
                            names.add(name)
                except Exception:
                    possible = True
    return possible, frozenset(names)


def _read_page_pdf_meta(pdf_bytes: bytes, check: Callable[[], None] | None = None) -> tuple[list[float], list[tuple[bool, frozenset[str]]]]:
    try:
        reader = pypdf.PdfReader(io.BytesIO(pdf_bytes))
        pages = list(reader.pages)
    except Exception:
        return ([], [])
    units: list[float] = []
    type3_meta: list[tuple[bool, frozenset[str]]] = []
    for page in pages:
        if check:
            check()
        unit_val = 1.0
        try:
            raw_unit = page.get("/UserUnit", 1.0)
            val = float(raw_unit)
            if math.isfinite(val) and val > 0.0:
                unit_val = val
        except Exception:
            unit_val = 1.0
        units.append(unit_val)
        try:
            type3_meta.append(_collect_type3_fonts(page.get("/Resources")))
        except Exception:
            type3_meta.append((True, frozenset()))
    return (units, type3_meta)


def _is_char_type3(
    textpage: Any,
    index: int,
    page_has_type3: bool,
    type3_base_fonts: frozenset[str],
) -> bool:
    if not page_has_type3:
        return False
    tobj = raw.FPDFText_GetTextObject(textpage, index)
    if not tobj:
        return False
    fobj = raw.FPDFTextObj_GetFont(tobj)
    if not fobj:
        return False
    nlen = raw.FPDFFont_GetBaseFontName(fobj, None, 0)
    if nlen <= 1:
        return True
    buf = ctypes.create_string_buffer(nlen)
    raw.FPDFFont_GetBaseFontName(fobj, buf, nlen)
    base_name = buf.value.decode("utf-8", "replace")
    if not base_name:
        return True
    if base_name in type3_base_fonts and raw.FPDFFont_GetFlags(fobj) == 0:
        return True
    return False


def _has_replacement_text(obj: Any) -> bool:
    # PDFium can assign /ActualText characters the boxes of unrelated painted
    # glyphs. Inspect the resolved marks, including marks enclosing a Form.
    while obj is not None:
        count = raw.FPDFPageObj_CountMarks(obj.raw)
        if count < 0:
            return True
        for i in range(count):
            mark = raw.FPDFPageObj_GetMark(obj.raw, i)
            if not mark or raw.FPDFPageObjMark_GetParamValueType(mark, b"ActualText") != raw.FPDF_OBJECT_UNKNOWN:
                return True
        obj = obj.container
    return False


def _paint_object(textpage: Any, index: int, objects: dict[int, Any]) -> int | None:
    """Page-local object identity, 0 for an OCR layer, None for unusable glyphs."""
    glyph = raw.FPDFText_GetTextObject(textpage, index)
    if not glyph:
        return None
    address = ctypes.addressof(glyph.contents)
    if address not in objects:
        return None
    mode = raw.FPDFTextObj_GetTextRenderMode(glyph)
    if mode == 3:
        return 0
    r, g, b, alpha = c_uint(), c_uint(), c_uint(), c_uint()
    if mode in (0, 2, 4, 6) and raw.FPDFText_GetFillColor(textpage, index, r, g, b, alpha) and alpha.value:
        return address
    if mode in (1, 2, 5, 6) and raw.FPDFText_GetStrokeColor(textpage, index, r, g, b, alpha) and alpha.value:
        return address
    return None


def _compose_matrix(parent: tuple[float, ...], child: tuple[float, ...]) -> tuple[float, ...]:
    """Compose two PDF 2D affine matrices (a, b, c, d, e, f) as parent(child(p))."""
    pa, pb, pc, pd, pe, pf = parent
    ca, cb, cc, cd, ce, cf = child
    return (
        pa * ca + pc * cb,
        pb * ca + pd * cb,
        pa * cc + pc * cd,
        pb * cc + pd * cd,
        pa * ce + pc * cf + pe,
        pb * ce + pd * cf + pf,
    )


def _apply_matrix(matrix: tuple[float, ...], x: float, y: float) -> tuple[float, float]:
    a, b, c, d, e, f = matrix
    return (a * x + c * y + e, b * x + d * y + f)


def _object_matrix(obj: Any) -> tuple[float, ...]:
    mat = raw.FS_MATRIX()
    if raw.FPDFPageObj_GetMatrix(obj, mat):
        return (float(mat.a), float(mat.b), float(mat.c), float(mat.d), float(mat.e), float(mat.f))
    return (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def _collect_image_bounds(
    count_fn: Any,
    get_fn: Any,
    container: Any,
    transform: tuple[float, ...],
    out: list[tuple[float, float, float, float]],
    depth: int = 0,
) -> None:
    if depth > 8:
        return
    count = count_fn(container)
    for idx in range(count):
        obj = get_fn(container, idx)
        if not obj:
            continue
        obj_type = raw.FPDFPageObj_GetType(obj)
        if obj_type == raw.FPDF_PAGEOBJ_IMAGE:
            left, bottom, right, top = c_float(), c_float(), c_float(), c_float()
            if not raw.FPDFPageObj_GetBounds(obj, left, bottom, right, top):
                continue
            corners = [
                _apply_matrix(transform, float(left.value), float(bottom.value)),
                _apply_matrix(transform, float(right.value), float(bottom.value)),
                _apply_matrix(transform, float(left.value), float(top.value)),
                _apply_matrix(transform, float(right.value), float(top.value)),
            ]
            xs = [pt[0] for pt in corners]
            ys = [pt[1] for pt in corners]
            out.append((min(xs), min(ys), max(xs), max(ys)))
        elif obj_type == raw.FPDF_PAGEOBJ_FORM:
            child_transform = _compose_matrix(transform, _object_matrix(obj))
            _collect_image_bounds(
                raw.FPDFFormObj_CountObjects,
                raw.FPDFFormObj_GetObject,
                obj,
                child_transform,
                out,
                depth + 1,
            )


def _compute_raster_coverage(page: Any, crop_bbox: tuple[float, float, float, float]) -> float:
    x0, y0, x1, y1 = crop_bbox
    page_area = (x1 - x0) * (y1 - y0)
    if page_area <= 0.0:
        return 0.0
    bounds: list[tuple[float, float, float, float]] = []
    try:
        _collect_image_bounds(
            raw.FPDFPage_CountObjects,
            raw.FPDFPage_GetObject,
            page.raw,
            (1.0, 0.0, 0.0, 1.0, 0.0, 0.0),
            bounds,
        )
    except Exception:
        return 0.0
    max_cov = 0.0
    total_cov = 0.0
    for bx0, by0, bx1, by1 in bounds:
        ix0 = max(x0, bx0)
        iy0 = max(y0, by0)
        ix1 = min(x1, bx1)
        iy1 = min(y1, by1)
        if ix1 <= ix0 or iy1 <= iy0:
            continue
        cov = ((ix1 - ix0) * (iy1 - iy0)) / page_area
        max_cov = max(max_cov, cov)
        total_cov += cov
    return round(min(1.0, max(max_cov, min(total_cov, 1.0))), 4)


def _snap_cardinal_angle(angle_rad: float) -> float:
    quarter = round(angle_rad / (math.pi * 0.5)) * (math.pi * 0.5)
    if abs(angle_rad - quarter) <= math.radians(15.0):
        return quarter
    return angle_rad


def _pixel_bounds(gray_image: np.ndarray, norm_box: BBox) -> tuple[int, int, int, int]:
    img_h, img_w = gray_image.shape[:2]
    px0 = max(0, min(img_w - 1, int(math.floor(norm_box[0] * img_w))))
    py0 = max(0, min(img_h - 1, int(math.floor(norm_box[1] * img_h))))
    px1 = max(px0 + 1, min(img_w, int(math.ceil((norm_box[0] + norm_box[2]) * img_w))))
    py1 = max(py0 + 1, min(img_h, int(math.ceil((norm_box[1] + norm_box[3]) * img_h))))
    return px0, py0, px1, py1


def _pixel_box(gray_image: np.ndarray, norm_box: BBox) -> np.ndarray:
    x0, y0, x1, y1 = _pixel_bounds(gray_image, norm_box)
    return gray_image[y0:y1, x0:x1]


def _layer_word_visible(gray: np.ndarray, word: WordSpan, glyphs: list[tuple[BBox, BBox]]) -> bool:
    if not glyphs:
        return np.ptp(_pixel_box(gray, word.bbox)) >= local_ocr.MIN_CONTRAST
    vertical = not word.upright and word.ink_bbox[3] * gray.shape[0] > word.ink_bbox[2] * gray.shape[1]
    for ink, loose in glyphs:
        # A mask edge is not a stroke. Check across the baseline near
        # the middle of the glyph and along it within the character cell.
        # A narrow stem or sign can fill its tight box completely. Only
        # then include the font height to see the ends of the stroke.
        x, y, w, h = ink
        short = min(w * gray.shape[1], h * gray.shape[0])
        em = loose[2] * gray.shape[1] if vertical else loose[3] * gray.shape[0]
        span = loose if short < em / 4 else ink
        box = (span[0], y + h / 4, span[2], h / 2) if vertical else (x + w / 4, span[1], w / 2, span[3])
        strip, cell = _pixel_box(gray, box), _pixel_box(gray, loose)
        if vertical:
            strip, cell = strip.T, cell.T
        if (np.ptp(strip, axis=0).max() < local_ocr.MIN_CONTRAST
                or np.ptp(cell, axis=1).max() < local_ocr.MIN_CONTRAST):
            return False
    return True


def _proj_box_along(box: BBox, page_w: float, page_h: float, ux: float, uy: float) -> tuple[float, float, float, float]:
    """Project an unrotated y-DOWN PDF-point box onto reading axis (ux, uy) and perpendicular axis (-uy, ux)."""
    x0, y0 = box[0] * page_w, box[1] * page_h
    x1, y1 = (box[0] + box[2]) * page_w, (box[1] + box[3]) * page_h
    vx, vy = -uy, ux
    us = (x0 * ux + y0 * uy, x1 * ux + y0 * uy, x0 * ux + y1 * uy, x1 * ux + y1 * uy)
    vs = (x0 * vx + y0 * vy, x1 * vx + y0 * vy, x0 * vx + y1 * vy, x1 * vx + y1 * vy)
    return (min(us), max(us), min(vs), max(vs))


def _solve_affine_advance_height(
    ux: float, uy: float, vx: float, vy: float, sine: float, bounds: BBox, origin: tuple[float, float],
) -> tuple[float | None, float | None]:
    """Recover advance and perpendicular height from the loose box along the glyph's unit axes."""
    ll, lb, lr, lt = bounds
    ox, oy = origin
    rows = (
        (max(0.0, ux), max(0.0, vx), max(0.0, -vx), lr - ox),
        (max(0.0, -ux), max(0.0, -vx), max(0.0, vx), ox - ll),
        (max(0.0, uy), max(0.0, vy), max(0.0, -vy), lt - oy),
        (max(0.0, -uy), max(0.0, -vy), max(0.0, vy), oy - lb),
    )
    g = [[sum(r[i] * r[j] for r in rows) for j in range(3)] for i in range(3)]
    rhs = [sum(r[i] * r[3] for r in rows) for i in range(3)]

    def _det3(m: list[list[float]]) -> float:
        return (
            m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
        )

    det_g = _det3(g)
    if not math.isfinite(det_g) or abs(det_g) <= 1e-12:
        return (None, None)

    def _rep(col: int) -> list[list[float]]:
        return [[rhs[r] if cc == col else g[r][cc] for cc in range(3)] for r in range(3)]

    w_adv = _det3(_rep(0)) / det_g
    d_asc_len = _det3(_rep(1)) / det_g
    d_desc_len = _det3(_rep(2)) / det_g
    h_perp = (d_asc_len + d_desc_len) * sine
    if math.isfinite(w_adv) and math.isfinite(h_perp) and w_adv >= 0.0 and h_perp > 0.0:
        return (w_adv, h_perp)
    return (None, None)


@dataclass(slots=True)
class _Glyph:
    text: str
    box: BBox
    ink: BBox
    owner: int | None
    angle: float = 0.0
    shear: float = 0.0
    origin: tuple[float, float] | None = None
    advance: float | None = None
    height: float | None = None
    em: float | None = None
    across: tuple[float, float] | None = None

    def paint_strip(self, left, top, width, height, quarters) -> _Strip | None:
        """Map normalized display coordinates to a fraction of a slanted glyph's advance."""
        if not self.across or not self.origin or not self.advance:
            return None
        u, v = self.across
        a, b = u * width / self.advance, -v * height / self.advance
        c = (u * (left - self.origin[0]) + v * (top - self.origin[1])) / self.advance
        for _ in range(quarters):
            a, b, c = -b, a, c + b
        return a, b, c

    def follows(self, prev: _Glyph, width: float, height: float) -> bool:
        """Test the gap in unrotated PDF points before grouping this glyph with its predecessor."""
        if bool(self.owner) != bool(prev.owner) or math.cos(self.angle - prev.angle) < 0.9:
            return False
        ux, uy = math.cos(prev.angle), math.sin(prev.angle)
        if (self.origin and prev.origin and prev.advance is not None and prev.height is not None):
            # Origins are y-up. Use the actual advance to avoid box inflation under rotation and shear.
            dx, dy = self.origin[0] - prev.origin[0], self.origin[1] - prev.origin[1]
            start, end = 0.0, prev.advance
            current = dx * ux - dy * uy
            offset = abs(dx * uy + dy * ux)
            size = max(prev.height, self.height or prev.height)
            gap = current - end
        else:
            start, end, top, bottom = _proj_box_along(prev.box, width, height, ux, uy)
            current, _, y0, y1 = _proj_box_along(self.box, width, height, ux, uy)
            size = max(bottom - top, y1 - y0)
            offset = abs(0.5 * (y0 + y1) - 0.5 * (top + bottom))
            gap = current - end + max(prev.shear, self.shear) * size
        em = max(self.em or 0.0, prev.em or 0.0) or size
        return current >= start - 0.15 * em and gap <= max(0.25, 0.16 * em) and offset <= 0.65 * size

    def fit_type3(self, width: float, height: float, aspect: float) -> None:
        # A Type 3 font may supply a single oversized loose box for every glyph.
        _, _, low, high = _proj_box_along(self.ink, width, height, math.cos(self.angle), math.sin(self.angle))
        ink_height = max(0.0, high - low)
        estimate = 1.25 * ink_height * aspect
        if self.advance:
            self.em = max(min(estimate, 4.0 * self.advance), 1.6 * self.advance)
        elif estimate > 0.0:
            self.em = estimate
        if self.height and ink_height:
            self.height = min(self.height, 2.0 * ink_height)
        if self.box[2] > 1.5 * self.ink[2] or self.box[3] > 1.5 * self.ink[3]:
            self.box = self.ink


_METRIC_ERRORS = (RuntimeError, TypeError, ValueError, AttributeError)


def _fallback_angle(text: Any, index: int) -> float:
    try:
        angle = float(raw.FPDFText_GetCharAngle(text, index))
        return _snap_cardinal_angle(angle) if math.isfinite(angle) else 0.0
    except _METRIC_ERRORS:
        return 0.0


def _glyph_metrics(
    text: Any, index: int, glyph: _Glyph, bounds: BBox | None,
    width: float, height: float, has_type3: bool, type3_fonts: frozenset[str],
) -> None:
    try:
        x, y = ctypes.c_double(), ctypes.c_double()
        if raw.FPDFText_GetCharOrigin(text, index, ctypes.byref(x), ctypes.byref(y)):
            if math.isfinite(x.value) and math.isfinite(y.value):
                glyph.origin = (x.value, y.value)
    except _METRIC_ERRORS:
        pass
    try:
        matrix = raw.FS_MATRIX()
        if not raw.FPDFText_GetMatrix(text, index, matrix):
            glyph.angle = _fallback_angle(text, index)
            return
        a, b, c, d = matrix.a, matrix.b, matrix.c, matrix.d
        scale_x, scale_y = math.hypot(a, b), math.hypot(c, d)
        if not (0 < scale_x < math.inf):
            glyph.angle = _fallback_angle(text, index)
            return
        try:
            fs = float(raw.FPDFText_GetFontSize(text, index))
        except _METRIC_ERRORS:
            fs = 0.0
        if math.isfinite(fs) and fs < 0:
            a, b, c, d = -a, -b, -c, -d
        em = abs(fs) * scale_x
        glyph.em = em if 0 < em < math.inf else None
        ux, uy = a / scale_x, b / scale_x
        glyph.angle = math.atan2(-uy, ux)
        if not (0 < scale_y < math.inf):
            return
        vx, vy = c / scale_y, d / scale_y
        det = ux * vy - uy * vx
        sine = abs(det)
        if sine <= 1e-6:
            return
        glyph.shear = min(2.0, abs(ux * vx + uy * vy) / sine)
        if abs(ux * uy) > 1e-6 or glyph.shear > 1e-6:
            # First row of the inverse glyph transform, in PDF points.
            glyph.across = (vy / det, -vx / det)
        if bounds is not None and glyph.origin:
            glyph.advance, glyph.height = _solve_affine_advance_height(ux, uy, vx, vy, sine, bounds, glyph.origin)
        if _is_char_type3(text, index, has_type3, type3_fonts):
            glyph.fit_type3(width, height, scale_x / (scale_y * sine))
        elif glyph.em and glyph.advance and not 0.10 <= glyph.advance / glyph.em <= 2.5:
            glyph.em = 1.6 * glyph.advance
    except _METRIC_ERRORS:
        glyph.angle = _fallback_angle(text, index)
        glyph.shear = 0.0
        glyph.em = glyph.advance = glyph.height = None


def _characters(textpage: Any) -> Iterator[tuple[str, int, int]]:
    """One Unicode character and its half-open range of PDFium indices, or a word break."""
    count = textpage.count_chars()
    index = 0
    while index < count:
        start = index
        code = raw.FPDFText_GetUnicode(textpage.raw, index)
        index += 1
        if not code or code > 0x10FFFF:
            yield "", start, index
            continue
        if 0xD800 <= code <= 0xDBFF and index < count:
            low = raw.FPDFText_GetUnicode(textpage.raw, index)
            if 0xDC00 <= low <= 0xDFFF:
                code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                index += 1
        ch = "\ufffd" if 0xD800 <= code <= 0xDFFF else chr(code)
        if ch.isspace():
            # Use geometry for spaces PDFium inserts between abutting glyphs.
            if raw.FPDFText_IsGenerated(textpage.raw, start):
                continue
            ch = ""
        yield ch, start, index


def _glyph_boxes(
    textpage: Any, index: int, normalize: Callable[[BBox], BBox | None],
) -> tuple[BBox | None, BBox | None, BBox | None]:
    """Loose bounds in PDF coordinates and normalized loose and ink boxes."""
    try:
        loose = textpage.get_charbox(index, loose=True)
    except (RuntimeError, TypeError):
        loose = None
    try:
        tight = textpage.get_charbox(index, loose=False)
    except RuntimeError:
        tight = loose
    if tight is None:
        return None, None, None
    bounds = loose or tight
    return bounds, normalize(bounds), normalize(tight)


def _gray(page: Any, scale: float) -> np.ndarray:
    width, height = page.get_size()
    bitmap = page.render(scale=_cap_render_scale(float(width), float(height), scale), grayscale=True)
    try:
        return bitmap.to_numpy().copy()
    finally:
        bitmap.close()


def _scan_overprints(page: Any, visible: np.ndarray, layer: _LayerInk) -> set[int]:
    """Reject OCR words where later artwork altered the scanned glyphs.

    A patterned patch or a new label over a mask can supply apparent ink.
    Compare against the underlying scan on a disposable page. Never use
    the comparison render for recognition, caching or inference.
    """
    extent = None
    overlays = []
    for obj in page.get_objects():
        if obj.type == raw.FPDF_PAGEOBJ_FORM:
            continue  # get_objects visits the children in painting order.
        if obj.type == raw.FPDF_PAGEOBJ_IMAGE:
            left, bottom, right, top = obj.get_bounds()
            if extent is None:
                extent = left, bottom, right, top
                continue
            x0, y0, x1, y1 = extent
            if not obj.container and (right <= x0 or top <= y0 or left >= x1 or bottom >= y1):
                # Disjoint image strips are common on scanned pages.
                extent = min(x0, left), min(y0, bottom), max(x1, right), max(y1, top)
                continue
        if extent is None or (obj.type == raw.FPDF_PAGEOBJ_TEXT and raw.FPDFTextObj_GetTextRenderMode(obj.raw) == 3):
            continue
        overlays.append(obj.raw)
    if not overlays:
        return set()
    changed = []
    try:
        for obj in overlays:
            active = ctypes.c_int()
            if not raw.FPDFPageObj_GetIsActive(obj, active):
                return set(layer)
            if active.value:
                if not raw.FPDFPageObj_SetIsActive(obj, False):
                    return set(layer)
                changed.append(obj)
        scan = _gray(page, value_mark.SCALE)
    finally:
        for obj in changed:
            if not raw.FPDFPageObj_SetIsActive(obj, True):
                raise ValueError("Cannot restore PDF artwork")
    if scan.shape != visible.shape:
        return set(layer)
    # A single patch can replace only the sign or a decimal separator.
    return {word for word, glyphs in layer.items()
            if any(not np.array_equal(_pixel_box(scan, ink), _pixel_box(visible, ink)) for ink, _ in glyphs)}


def _contributes_ink(ink: np.ndarray, box: BBox, strip: _Strip | None, check_extent: bool) -> bool:
    # A bar can leave a few pixels of *every* digit. Require ink across
    # at least half the rows and columns of a letter or digit's tight box.
    # Disconnected punctuation such as a colon need not span that much.
    x0, y0, x1, y1 = _pixel_bounds(ink, box)
    if strip is None:
        crop = ink[y0:y1, x0:x1]
        if not check_extent:
            return crop.max() >= local_ocr.MIN_CONTRAST
        return (2 * np.count_nonzero(crop.max(axis=1) >= local_ocr.MIN_CONTRAST) >= y1 - y0
                and 2 * np.count_nonzero(crop.max(axis=0) >= local_ocr.MIN_CONTRAST) >= x1 - x0)
    # Rotated and sheared neighbours in the same text object can paint
    # inside this axis-aligned box. Test only this glyph's own advance.
    a, b, c = strip
    xs = (np.arange(x0, x1) + 0.5) * (a / ink.shape[1]) + c
    columns = np.zeros(x1 - x0, dtype=bool)
    rows = 0
    for start in range(y0, y1, 128):
        stop = min(start + 128, y1)
        ys = (np.arange(start, stop) + 0.5) * (b / ink.shape[0])
        along = xs + ys[:, None]
        present = (along >= 0.1) & (along <= 0.9) & (ink[start:stop, x0:x1] >= local_ocr.MIN_CONTRAST)
        if not check_extent and present.any():
            return True
        rows += np.count_nonzero(present.any(axis=1))
        columns |= present.any(axis=0)
    return 2 * rows >= y1 - y0 and 2 * np.count_nonzero(columns) >= x1 - x0


def _occluded_words(page: Any, text_objects: dict[int, Any], objects: _Painted) -> set[int]:
    """Withhold a whole word when a glyph contributes too little ink to the final composition.

    Render the disposable indexing page with and without text. Disjoint objects can
    be checked together. Separate overlapping objects so a replacement text cannot
    supply the ink for what it covers. Abstain on deeper overlaps or unknown objects.
    """
    if not objects:
        return set()
    visible = _gray(page, 2.0)
    hidden: set[int] = set()
    occupied = np.empty(visible.shape, dtype=bool)
    for _ in range(4):
        occupied.fill(False)
        batch = {}
        for key, glyphs in objects.items():
            obj = text_objects.get(key)
            if not obj:
                continue
            region = _pixel_box(occupied, _merge_bboxes([box for _, box, _, _ in glyphs]))
            if region.any():
                continue
            active = ctypes.c_int()
            if not raw.FPDFPageObj_GetIsActive(obj, active) or not active.value:
                continue
            if not raw.FPDFPageObj_SetIsActive(obj, False):
                raise ValueError("Cannot verify PDF text visibility")
            region[:] = True
            batch[key] = obj
        if not batch:
            break
        background = _gray(page, 2.0)
        ink = np.maximum(visible, background) - np.minimum(visible, background)
        for key, obj in batch.items():
            for word, box, strip, check_extent in objects.pop(key):
                if word not in hidden and not _contributes_ink(ink, box, strip, check_extent):
                    hidden.add(word)
            if not raw.FPDFPageObj_SetIsActive(obj, True):
                raise ValueError("Cannot restore PDF text visibility")
        if not objects:
            break
    hidden.update(word for remaining in objects.values() for word, _, _, _ in remaining)
    return hidden


def _extract_pdf_words(
    page: Any,
    *,
    page_has_type3: bool = False,
    type3_base_fonts: frozenset[str] = frozenset(),
) -> tuple[list[WordSpan], set[int], _LayerInk, float, float, int]:
    """Collect words and mark occlusions before discarding the native page handle."""
    x0, y0, x1, y1 = page.get_bbox()
    width, height = float(x1 - x0), float(y1 - y0)
    rotation = int(page.get_rotation())
    quarters = (rotation % 360) // 90
    disp_w, disp_h = (height, width) if quarters % 2 else (width, height)
    if not (0 < width < math.inf and 0 < height < math.inf):
        return ([], set(), {}, max(disp_w, 1.0), max(disp_h, 1.0), rotation)

    def normalize(bounds: BBox) -> BBox | None:
        left, bottom, right, top = bounds
        return _clamp_norm_box((left - x0) / width, (y1 - top) / height, (right - x0) / width, (y1 - bottom) / height)

    def rotate(boxes: list[BBox]) -> BBox | None:
        x, y, w, h = _merge_bboxes(boxes)
        return _rotate_norm_rect(x, y, x + w, y + h, quarters)

    words: list[WordSpan] = []
    letters: list[_Glyph] = []
    painted: _Painted = {}
    layer_ink: _LayerInk = {}
    text_objects = {}
    before_artwork = 0
    for obj in page.get_objects():
        if obj.type == raw.FPDF_PAGEOBJ_TEXT:
            if not _has_replacement_text(obj):
                text_objects[ctypes.addressof(obj.raw.contents)] = obj.raw
        elif obj.type != raw.FPDF_PAGEOBJ_FORM:
            # Only later artwork can mask a glyph. Avoid measuring a
            # thin stem against a rounded box on a text-only page.
            before_artwork = len(text_objects)
    overprinted = set(islice(text_objects, before_artwork))

    def finish() -> None:
        if not letters:
            return
        box = rotate([g.box for g in letters])
        if box:
            words.append(WordSpan(
                word_id=len(words) + 1,
                text="".join(g.text for g in letters),
                bbox=box,
                ink_bbox=rotate([g.ink for g in letters]) or box,
                painted=all(g.owner for g in letters),
                source="pdf",
                upright=math.cos(letters[0].angle + math.radians(rotation)) >= 0.85,
            ))
            for g in letters:
                ink = rotate([g.ink]) or box
                if g.owner == 0:
                    layer_ink.setdefault(len(words), []).append((ink, rotate([g.box]) or ink))
                else:
                    strip = g.paint_strip(x0, y1, width, height, quarters)
                    owner = None if g.across and not strip else g.owner
                    check_extent = owner in overprinted and g.text.isalnum()
                    painted.setdefault(owner or -1, []).append((len(words), ink, strip, check_extent))
        letters.clear()

    textpage = page.get_textpage()
    try:
        for ch, start, stop in _characters(textpage):
            if not ch:
                finish()
                continue
            # A surrogate pair may have geometry on either or both indices.
            index = start
            bounds, box, ink = _glyph_boxes(textpage, start, normalize)
            if stop - start == 2:
                _, pair_box, pair_ink = _glyph_boxes(textpage, start + 1, normalize)
                if box is None:
                    index, box, ink = start + 1, pair_box, pair_ink
                else:
                    if pair_ink:
                        ink = _merge_bboxes([ink or box, pair_ink])
                    if pair_box:
                        ink = ink or box
                        box = _merge_bboxes([box, pair_box])
                bounds = None  # The advance of either half does not describe the pair.
            if box is None:
                finish()
                continue
            glyph = _Glyph(ch, box, ink or box, _paint_object(textpage.raw, index, text_objects))
            _glyph_metrics(textpage.raw, index, glyph, bounds, width, height, page_has_type3, type3_base_fonts)
            if letters and not glyph.follows(letters[-1], width, height):
                finish()
            letters.append(glyph)
        finish()
    finally:
        textpage.close()
    hidden = _occluded_words(page, text_objects, painted)
    return words, hidden, layer_ink, disp_w, disp_h, rotation


def _is_garbled_text(words: list[WordSpan]) -> bool:
    if not words:
        return True
    full = " ".join(w.text for w in words)
    if not full.strip():
        return True
    total = len(full)
    bad = sum(
        1
        for ch in full
        if ch == "\ufffd" or (0xE000 <= ord(ch) <= 0xF8FF) or (ord(ch) < 32 and ch not in "\t\n\r")
    )
    return (bad / total) > 0.15


def is_column_gap(prev: WordSpan, word: WordSpan) -> bool:
    """Keep projected text and numbered lines on the same visual column boundaries."""
    gap = word.bbox[0] - (prev.bbox[0] + prev.bbox[2])
    char_width = (prev.bbox[2] / max(len(prev.text), 1) + word.bbox[2] / max(len(word.text), 1)) / 2
    return gap > max(0.025, 2.8 * char_width)


def line_fragments(line: VisualLine) -> Iterator[tuple[WordSpan, ...]]:
    """Stay in visual line order, with separate evidence on either side of a gutter."""
    start = 0
    for i, (left, right) in enumerate(pairwise(line.words), 1):
        if is_column_gap(left, right):
            yield line.words[start:i]
            start = i
    if start < len(line.words):
        yield line.words[start:]


def _group_words_into_lines(words: list[WordSpan]) -> list[VisualLine]:
    if not words:
        return []
    # Font-metric bbox vertically groups words to match M's line bands.
    sorted_words = sorted(words, key=lambda w: (w.y_center, w.bbox[0]))
    bands: list[list[WordSpan]] = []
    band_y: list[float] = []
    band_h: list[float] = []
    band_upright: list[bool] = []

    for w in sorted_words:
        placed = False
        wy = w.y_center
        wh = w.bbox[3]
        if w.upright:
            for i in range(len(bands) - 1, -1, -1):
                if not band_upright[i]:
                    continue
                tol = max(0.006, 0.55 * max(band_h[i], wh))
                if abs(wy - band_y[i]) <= tol:
                    bands[i].append(w)
                    n = len(bands[i])
                    band_y[i] = (band_y[i] * (n - 1) + wy) / n
                    band_h[i] = (band_h[i] * (n - 1) + wh) / n
                    placed = True
                    break
                if wy - band_y[i] > tol * 2.5:
                    break
        if not placed:
            bands.append([w])
            band_y.append(wy)
            band_h.append(wh)
            band_upright.append(w.upright)

    lines: list[VisualLine] = []
    for idx, band in enumerate(bands, start=1):
        band.sort(key=lambda w: w.bbox[0])
        parts: list[str] = []
        gaps = 0
        for j, w in enumerate(band):
            if j > 0:
                if is_column_gap(band[j - 1], w):
                    parts.append(" | ")
                    gaps += 1
                else:
                    parts.append(" ")
            parts.append(w.text)
        line_text = "".join(parts).strip()
        line_bbox = _merge_bboxes([w.bbox for w in band])
        lines.append(
            VisualLine(
                line_id=idx,
                text=line_text,
                bbox=line_bbox,
                words=tuple(band),
                column_gaps=gaps,
            )
        )
    return lines


def _detect_tabular_lines(lines: list[VisualLine]) -> tuple[int, ...]:
    if len(lines) < 3:
        return ()
    tabular: list[int] = []
    for ln in lines:
        if ln.column_gaps >= 1 or (len(ln.words) >= 3 and any(any(c.isdigit() for c in w.text) for w in ln.words)):
            tabular.append(ln.line_id)
    return tuple(tabular) if len(tabular) >= 3 else ()


def _words_registered_on_ink(gray_image: np.ndarray, words: list[WordSpan], disp_w: float, disp_h: float) -> bool:
    """Verify embedded OCR-layer word boxes against rendered page ink (value_mark.on_ink)."""
    scale_x = gray_image.shape[1] / max(disp_w, 1e-6)
    scale_y = gray_image.shape[0] / max(disp_h, 1e-6)
    if abs(scale_x - scale_y) > 0.05:
        return False
    # Check candidate whole tokens of length >= TOKEN_CHARS evenly distributed across the page.
    candidates = [w for w in words if len(w.text) >= value_mark.TOKEN_CHARS]
    if not candidates:
        return False
    chosen = (
        candidates
        if len(candidates) <= value_mark.TOKENS
        else [candidates[i * len(candidates) // value_mark.TOKENS] for i in range(value_mark.TOKENS)]
    )
    # on_ink expects coordinates in units where multiplying by value_mark.SCALE matches bitmap pixels.
    sx = gray_image.shape[1] / value_mark.SCALE
    sy = gray_image.shape[0] / value_mark.SCALE
    verdicts: list[bool] = []
    for w in chosen:
        box = (w.ink_bbox[0] * sx, w.ink_bbox[1] * sy, (w.ink_bbox[0] + w.ink_bbox[2]) * sx, (w.ink_bbox[1] + w.ink_bbox[3]) * sy)
        verdict = value_mark.on_ink(gray_image, box, token=True)
        if verdict is not None:
            verdicts.append(verdict)
    if len(verdicts) < value_mark.JUDGED:
        return False
    return sum(verdicts) >= value_mark.REGISTERED * len(verdicts)


def _ocr_settings() -> tuple:
    # This partitions the cache. It never authorizes reuse of OCR words.
    return os.environ.get("FREE_DESKTOP"), os.environ.get("FREE_RAPIDOCR_DIR"), os.environ.get("KEI_OCR_REVISION")


def read_page_words(gray_image: np.ndarray, *, seconds: float = local_ocr.SECONDS) -> tuple[WordSpan, ...] | None:
    if not local_ocr.enabled():
        return ()
    height, width = gray_image.shape
    digest = hashlib.blake2b(gray_image.tobytes(), digest_size=16).digest()
    cache_key = (_ocr_settings(), width, height, digest)
    with _OCR_CACHE_LOCK:
        cached = _OCR_PAGE_CACHE.get(cache_key)
        if cached is not None:
            _OCR_PAGE_CACHE.move_to_end(cache_key)
    if cached is not None:
        return cached if local_ocr.available() else ()

    # On a miss the worker already verifies the full archive after admission.
    reading = local_ocr.read_words(gray_image, seconds=seconds, queue_in_timeout=False)
    if reading is None:
        return None
    if not reading and not local_ocr.available():
        return ()  # A disabled or missing archive must not cache a blank reading.
    words = []
    for text, (x0, y0, x1, y1), _ in reading:
        box = _clamp_norm_box(x0 / width, y0 / height, x1 / width, y1 / height)
        if box is not None:
            words.append(WordSpan(len(words) + 1, text, box, box, True, "ocr"))
    result = tuple(words)
    with _OCR_CACHE_LOCK:
        _OCR_PAGE_CACHE[cache_key] = result
        while len(_OCR_PAGE_CACHE) > _OCR_CACHE_MAX_PAGES:
            _OCR_PAGE_CACHE.popitem(last=False)
    return result


class _ByteLRUCache:
    """Thread-safe byte-bounded LRU cache for rendered page images."""

    def __init__(self, max_bytes: int = _RENDER_CACHE_MAX_BYTES) -> None:
        self.max_bytes = max_bytes
        self._items: OrderedDict[tuple[Any, ...], tuple[bytes, int, int, str]] = OrderedDict()
        self._bytes = 0
        self._lock = threading.Lock()

    def get(self, key: tuple[Any, ...]) -> tuple[bytes, int, int, str] | None:
        with self._lock:
            item = self._items.get(key)
            if item is not None:
                self._items.move_to_end(key)
            return item

    def put(self, key: tuple[Any, ...], value: tuple[bytes, int, int, str]) -> None:
        size = len(value[0])
        if size > self.max_bytes:
            return
        with self._lock:
            old = self._items.pop(key, None)
            if old is not None:
                self._bytes -= len(old[0])
            self._items[key] = value
            self._bytes += size
            while self._bytes > self.max_bytes and self._items:
                _, evicted = self._items.popitem(last=False)
                self._bytes -= len(evicted[0])

    def __len__(self) -> int:
        with self._lock:
            return len(self._items)


class DocumentIndex:
    """Single-parse PDF index built on pypdfium2 + pypdf + Pillow with local word recovery."""

    def __init__(
        self,
        pdf_bytes: bytes,
        *,
        ocr_layered_threshold: float = _OCR_LAYERED_THRESHOLD,
        hybrid_threshold: float = _HYBRID_THRESHOLD,
        ocr_words: bool = True,
        image_format: Literal["PNG", "JPEG"] = "PNG",
        jpeg_quality: int = 88,
        render_cache_bytes: int = _RENDER_CACHE_MAX_BYTES,
        check: Callable[[], None] | None = None,
    ) -> None:
        self.pdf_bytes = bytes(pdf_bytes)
        self.ocr_layered_threshold = ocr_layered_threshold
        self.hybrid_threshold = hybrid_threshold
        self.ocr_words = ocr_words
        self.image_format = image_format.upper()
        self.jpeg_quality = jpeg_quality
        self._render_cache = _ByteLRUCache(render_cache_bytes)
        self._page_refs: dict[int, tuple[int, ImageRef]] = {}
        self.pages: list[PageIndex] = []
        self.source_sha256: str = hashlib.sha256(self.pdf_bytes).hexdigest()
        self.error: str | None = None
        self._parse(check)

    @cached_property
    def index_digest(self) -> str:
        """Bind the full line order and word geometry, including lines omitted from the prompt."""
        sha = hashlib.sha256(self.source_sha256.encode())
        for page in self.pages:
            lines = [(line.text, [(word.text, word.bbox, word.ink_bbox, word.source, word.upright)
                                  for word in line.words]) for line in page.lines]
            sha.update(json.dumps((page.page, page.mode, page.word_source, lines), separators=(",", ":")).encode())
        return sha.hexdigest()

    @property
    def ocr_failed(self) -> bool:
        return any(page.ocr_failed for page in self.pages)

    @property
    def num_pages(self) -> int:
        return len(self.pages)

    @property
    def render_count(self) -> int:
        return len(self._render_cache)

    def get_page(self, page_no: int) -> PageIndex:
        if not 1 <= page_no <= self.num_pages:
            raise ValueError("Page outside PDF")
        return self.pages[page_no - 1]

    def _render_grayscale(self, doc, index: int, *, scale: float) -> np.ndarray | None:
        try:
            with pdfium_lock, closing(doc[index]) as page:
                return _gray(page, scale)
        except (ValueError, pdfium.PdfiumError):
            return None

    def _parse(self, check: Callable[[], None] | None) -> None:
        if len(self.pdf_bytes) < 5 or not self.pdf_bytes.startswith(b"%PDF"):
            self.error = "Input PDF bytes are empty or invalid"
            return

        units, fonts = _read_page_pdf_meta(self.pdf_bytes, check)
        try:
            with pdfium_lock:
                doc = pdfium.PdfDocument(self.pdf_bytes)
        except Exception as exc:
            self.error = f"Failed to parse PDF ({type(exc).__name__})"
            return
        try:
            with pdfium_lock:
                count = len(doc)
            if not count:
                self.error = "PDF contains zero pages"
            for index in range(count):
                if check:
                    check()
                unit = units[index] if index < len(units) else 1.0
                type3 = fonts[index] if index < len(fonts) else (True, frozenset())
                self.pages.append(self._index_page(doc, index, unit, type3, check))
        finally:
            with pdfium_lock:
                doc.close()

    def _index_page(self, doc, index, unit, type3, check) -> PageIndex:
        # Keep a single document open, but never block unrelated PDFium work
        # while checking for cancellation, registering ink or waiting for OCR.
        try:
            with pdfium_lock, closing(doc[index]) as page:
                raster_cov = _compute_raster_coverage(page, page.get_bbox())
                pdf_words, hidden, layer_ink, disp_w, disp_h, rotation = _extract_pdf_words(
                    page, page_has_type3=type3[0], type3_base_fonts=type3[1],
                )
        except (pdfium.PdfiumError, ValueError) as exc:
            return PageIndex(
                page=index + 1, width_pt=0.0, height_pt=0.0, rotation=0, user_unit=unit,
                mode="scanned_or_broken", word_source="none", words=(), lines=(),
                raster_coverage=0.0, tabular_line_ids=(), reading_order_text="", load_error=type(exc).__name__,
            )
        if check:
            check()
        mode: PageMode
        word_source: WordSource = "none"
        final_words = []
        gray = None
        # Even one native code can be the whole page. A few characters on top of a scan,
        # such as a page number, do not establish that it has a usable text layer.
        raster = raster_cov >= self.hybrid_threshold
        if _is_garbled_text(pdf_words) or (raster and sum(len(w.text) for w in pdf_words) < 8):
            mode = "scanned_or_broken"
        elif raster_cov >= self.ocr_layered_threshold:
            mode = "ocr_layered"
            gray = self._render_grayscale(doc, index, scale=value_mark.SCALE)
            if gray is not None and _words_registered_on_ink(gray, pdf_words, disp_w, disp_h):
                if layer_ink:
                    try:
                        with pdfium_lock, closing(doc[index]) as page:
                            hidden.update(_scan_overprints(page, gray, layer_ink))
                    except (ValueError, pdfium.PdfiumError):
                        hidden.update(layer_ink)
                final_words = [w for w in pdf_words if w.word_id not in hidden
                               and _layer_word_visible(gray, w, layer_ink.get(w.word_id, []))]
            elif not self.ocr_words:
                final_words = [w for w in pdf_words if w.painted and w.word_id not in hidden]
        else:
            mode = "hybrid_raster" if raster else "native_clean"
            # Never promote hidden text from native or hybrid pages to literal Evidence.
            painted = [w for w in pdf_words if w.painted and w.word_id not in hidden]
            if not raster or sum(len(w.text) for w in painted) >= 8:
                final_words = painted

        ocr_failed = False
        if final_words:
            word_source = "pdf"
        elif self.ocr_words and mode != "native_clean":
            # PDFium rounds dimensions up. Avoid an extra pixel when the division rounds up too.
            scale = math.nextafter(local_ocr.MAX_EDGE / max(disp_w, disp_h, 1.0), 0.0)
            if gray is None or scale < value_mark.SCALE:
                gray = self._render_grayscale(doc, index, scale=scale)
            recovered = None if gray is None else read_page_words(gray)
            if recovered is None:
                ocr_failed = True
            elif recovered:
                word_source = "ocr"
                final_words = list(recovered)

        lines = _group_words_into_lines(final_words)
        # Geometry stays in canonical PDFium points. Only the image scale uses /UserUnit.
        return PageIndex(
            page=index + 1, width_pt=disp_w, height_pt=disp_h, rotation=rotation, user_unit=unit,
            mode=mode, word_source=word_source, words=tuple(final_words), lines=tuple(lines),
            raster_coverage=raster_cov, tabular_line_ids=_detect_tabular_lines(lines),
            reading_order_text=" ".join(w.text for w in final_words), ocr_failed=ocr_failed,
        )

    def page_ref(self, page_no: int, dpi: int, image_format: Literal["PNG", "JPEG"]) -> ImageRef:
        """Retain one planning descriptor per page even after its bytes leave the LRU."""
        cached = self._page_refs.get(page_no)
        if cached is not None:
            quality, ref = cached
            if quality == self.jpeg_quality and ref.dpi == dpi and ref.format == image_format.lower():
                return ref
        _, width, height, sha = self.render_page(page_no, dpi=dpi, image_format=image_format)
        ref = ImageRef(page_no, dpi, image_format.lower(), None, width, height, sha)
        self._page_refs[page_no] = self.jpeg_quality, ref
        return ref

    def verified_images(self, refs: Sequence[ImageRef]) -> list[tuple[str, bytes]]:
        """Check the exact page images in memory before any provider sees them."""
        if not 1 <= len(refs) <= 4 or len({ref.page for ref in refs}) != len(refs):
            raise ValueError("invalid vision image count or repeated page")
        images = []
        for ref in refs:
            if ref.format not in ("jpeg", "png"):
                raise ValueError("unsupported vision image format")
            crop = tuple(ref.crop_norm) if ref.crop_norm is not None else None
            data, width, height, digest = self.render_page(
                ref.page, dpi=ref.dpi, crop_norm=crop, image_format=ref.format.upper(),
            )
            if (width, height, digest) != (ref.width_px, ref.height_px, ref.sha256):
                raise ValueError("vision imageRef digest mismatch")
            images.append(("image/" + ref.format, data))
        return images

    def render_page(
        self,
        page_no: int,
        *,
        dpi: int = 150,
        crop_norm: BBox | None = None,
        image_format: Literal["PNG", "JPEG"] | None = None,
    ) -> tuple[bytes, int, int, str]:
        """Render displayed page (or crop) returning (bytes, width_px, height_px, sha256)."""
        fmt = (image_format or self.image_format).upper()
        if self.error is not None:
            raise RuntimeError(self.error)
        indexed = self.get_page(page_no)
        if indexed.load_error is not None:
            raise ValueError(f"PDFium page load failed on page {page_no}: {indexed.load_error}")

        key = (page_no, int(dpi), crop_norm, fmt, self.jpeg_quality)
        cached = self._render_cache.get(key)
        if cached is not None:
            return cached
        if crop_norm is None:
            try:
                with pdfium_lock, closing(pdfium.PdfDocument(self.pdf_bytes)) as doc, closing(doc[page_no - 1]) as page:
                    scale = _cap_render_scale(*page.get_size(), (int(dpi) / 72.0) * indexed.user_unit)
                    with closing(page.render(scale=scale, rotation=0)) as bitmap:
                        width, height = bitmap.width, bitmap.height
                        if (not 1 <= width <= _MAX_RENDER_EDGE or not 1 <= height <= _MAX_RENDER_EDGE
                                or width * height > _MAX_RENDER_PIXELS):
                            raise ValueError("Rendered bitmap exceeds pixel/edge bounds")
                        stride, channels, raw_bytes = bitmap.stride, bitmap.n_channels, bytes(bitmap.buffer)
            except pdfium.PdfiumError as exc:
                raise ValueError(f"PDFium render failed on page {page_no} ({type(exc).__name__})") from None
            image = _bitmap_to_image(raw_bytes, width, height, stride, channels)
        else:
            full, w, h, _ = self.render_page(page_no, dpi=dpi, image_format=fmt)
            x, y, cw, ch = crop_norm
            x0, y0 = max(0, min(w - 1, round(x * w))), max(0, min(h - 1, round(y * h)))
            x1, y1 = max(x0 + 1, min(w, round((x + cw) * w))), max(y0 + 1, min(h, round((y + ch) * h)))
            with Image.open(io.BytesIO(full)) as page_image:
                image = page_image.crop((x0, y0, x1, y1)).convert("RGB")
        buf = io.BytesIO()
        if fmt == "JPEG":
            image.save(buf, format=fmt, quality=self.jpeg_quality)
        else:
            image.save(buf, format="PNG")
        data = buf.getvalue()
        entry = (data, image.width, image.height, hashlib.sha256(data).hexdigest())
        self._render_cache.put(key, entry)
        return entry


def index_pdf(
    pdf: bytes | Path,
    *,
    ocr_words: bool = True,
    check: Callable[[], None] | None = None,
) -> DocumentIndex:
    """Load and index a PDF from bytes or a filesystem path."""
    raw_bytes = pdf.read_bytes() if isinstance(pdf, Path) else bytes(pdf)
    return DocumentIndex(raw_bytes, ocr_words=ocr_words, check=check)


_DURABLE_INDEXES: OrderedDict[tuple[Any, ...], DocumentIndex] = OrderedDict()
_INDEX_LOCK = threading.Lock()


def durable_index(path: Path, *, ocr_words: bool, check: Callable[[], None] | None = None) -> DocumentIndex:
    """Validate consent and the actual archive before returning any cached word index."""
    return _load_index(path, ocr_words=ocr_words, check=check)


def durable_images(path: Path, refs: Sequence[ImageRef]) -> list[tuple[str, bytes]]:
    """Hydration returns only verified pixels. It never exposes or needs OCR words."""
    doc = _load_index(path, ocr_words=False, images_only=True)
    if doc.error is not None:
        raise ValueError(f"cannot hydrate vision imageRefs: {doc.error}")
    return doc.verified_images(refs)


def _load_index(path: Path, *, ocr_words: bool, images_only: bool = False,
                check: Callable[[], None] | None = None) -> DocumentIndex:
    data = path.read_bytes()
    source = path.resolve(), hashlib.sha256(data).hexdigest()
    config = None if images_only else (*_ocr_settings(), local_ocr.available())
    key = (*source, config)
    with _INDEX_LOCK:
        if images_only:  # Pixels depend on the pinned PDF, not on the OCR settings.
            key = next((k for k in reversed(_DURABLE_INDEXES) if k[:2] == source), key)
        cached = _DURABLE_INDEXES.get(key)
        if cached is not None and (cached.ocr_words or not ocr_words):
            _DURABLE_INDEXES.move_to_end(key)
            return cached
    doc = index_pdf(data, ocr_words=ocr_words, check=check)
    if doc.ocr_failed:
        # A retry may recover different lines. Never pin or cache a transient failure.
        raise RuntimeError("PDF word recovery failed before admission")
    if doc.error is None and not any(page.load_error for page in doc.pages):
        with _INDEX_LOCK:
            if ocr_words or key not in _DURABLE_INDEXES:
                _DURABLE_INDEXES[key] = doc
                _DURABLE_INDEXES.move_to_end(key)
                while len(_DURABLE_INDEXES) > 2:
                    _DURABLE_INDEXES.popitem(last=False)
    return doc
