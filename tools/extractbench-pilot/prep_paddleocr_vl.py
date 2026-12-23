"""PaddleOCR-VL (1.8 / 1.6 / 1.5) -> canonical RESULT_VERSION = 5 preparation adapter.

Architecture:
- Stage 1 (Layout): calls an isolated `PP-DocLayout` HTTP service (`paddle_doclayout_server.py`
  running `PP-DocLayoutV4`/`V3`/`V2` in a separate PaddlePaddle container) on 250 dpi rendered
  PDF pages to obtain typed layout regions in reading order.
- Stage 2 (Recognition): calls an OpenAI-compatible `vllm serve` endpoint hosting
  `PaddlePaddle/PaddleOCR-VL-1.8` (or `1.6`/`1.5`) per region crop (or full page in
  `--mode spotting`) with deterministic sampling (`temperature=0`), upstream token/pixel
  budgets (`max_completion_tokens=8192`, `repetition_penalty`, `mm_processor_kwargs`),
  bounded concurrency, and exponential-backoff retry on transient transport/429/5xx errors.
- Spotting / fine-box support: supports `"Spotting:"` mode (`--spotting` / `--mode layout-spotting`
  / `--mode spotting`) parsing both upstream wrapped (`<|TEXT_START|>...<|TEXT_END|><|LOC_BEGIN|>...<|LOC_END|>`)
  and bare 4-point `<|LOC_n|>` / `<LOC_n>` quadrilateral outputs (with optional `<|LOC_SEP|>`) into
  fine line-level `PageSegment`s or `boxes_pt`, failing closed on residual `<|...|>` markup.
- Output: individually published `RESULT_VERSION = 5` files (`input.pdf`, `time.json`,
  `result/pages/<n>.json`, `result/result.json`) via shared `paddle_result.py`.
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
import html as html_mod
import io
import itertools
import json
import math
import os
import re
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, Literal

import paddle_result as pr
import requests
from PIL import Image

DEFAULT_VLLM_URL: Final[str] = "http://127.0.0.1:18084/v1"
DEFAULT_DOCLAYOUT_URL: Final[str] = "http://127.0.0.1:18085"
DEFAULT_MODEL_ID: Final[str] = "PaddlePaddle/PaddleOCR-VL-1.8"
DEFAULT_LAYOUT_MODEL: Final[str] = "PP-DocLayoutV4"
DEFAULT_DPI: Final[int] = 250
DEFAULT_MAX_OUTPUT_TOKENS: Final[int] = 8192
DEFAULT_REPETITION_PENALTY: Final[float] = 1.05
DEFAULT_MIN_PIXELS: Final[int] = 4 * 28 * 28           # 3,136
DEFAULT_MAX_PIXELS: Final[int] = 1280 * 28 * 28        # 1,003,520
DEFAULT_SPOTTING_MAX_PIXELS: Final[int] = 2048 * 28 * 28  # 1,605,632
DEFAULT_CONCURRENCY: Final[int] = 4
DEFAULT_TIMEOUT: Final[float] = 180.0
# Without an explicit threshold the detector left out whole tables that it scores between 0.3 and 0.5.
DEFAULT_LAYOUT_THRESHOLD: Final[float] = pr.VL_LAYOUT_THRESHOLD
DEFAULT_TABLE_BANDS: Final[int] = pr.VL_TABLE_BANDS
DEFAULT_RETRIES: Final[int] = 3
TEXT_RULES_VERSION: Final[int] = pr.VL_TEXT_RULES

# Matches `apps/parsing_service/src/kei_exp/pages.py:24` decompression-bomb / OOM cap.
MAX_RENDER_PIXELS: Final[int] = 178_956_970

TASKS: Final[dict[str, str]] = {
    "ocr": "OCR:",
    "table": "Table Recognition:",
    "formula": "Formula Recognition:",
    "chart": "Chart Recognition:",
    "spotting": "Spotting:",
    "seal": "Seal Recognition:",
}

_FORMULA_LABELS: Final[frozenset[str]] = frozenset({
    "formula",
    "display_formula",
    "inline_formula",
    "formula_number",
    "equation",
})
_FIGURE_LABELS: Final[frozenset[str]] = frozenset({
    "image",
    "figure",
    "picture",
    "header_image",
    "footer_image",
})
_CHART_LABELS: Final[frozenset[str]] = frozenset({"chart"})
_SEAL_LABELS: Final[frozenset[str]] = frozenset({"seal"})
_TABLE_LABELS: Final[frozenset[str]] = frozenset({"table"})

_COMMIT_SHA_RE = re.compile(r"^[0-9a-fA-F]{40}$")
_EOS_TOKENS_RE = re.compile(
    r"(?:<\|end_of_sentence\|>|<\|endoftext\|>|<\|im_end\|>|<\|im_start\|>|</s>|<eos>|<bos>|<pad>|<otsl>|</otsl>)",
    re.IGNORECASE,
)
_RESIDUAL_SPECIAL_RE = re.compile(r"<\|[^|<>]+\|>|<LOC_\d{1,4}>", re.IGNORECASE)
_LOC_TOKEN_RE = re.compile(r"<\|?LOC_(\d{1,4})\|?>")
_LOC_SEP_RE = re.compile(r"<\|LOC_SEP\|>", re.IGNORECASE)
_WRAPPED_SPOT_RE = re.compile(
    r"<\|TEXT_START\|>(.*?)<\|TEXT_END\|>\s*<\|LOC_BEGIN\|>(.*?)<\|LOC_END\|>",
    re.DOTALL,
)
_BARE_SPOT_QUAD_RE = re.compile(
    r"((?:<\|?LOC_\d{1,4}\|?>(?:\s|<\|LOC_SEP\|>)*){7}<\|?LOC_\d{1,4}\|?>)",
    re.IGNORECASE,
)
_OTSL_TOKEN_RE = re.compile(r"(<fcel>|<ecel>|<lcel>|<ucel>|<xcel>|<ched>|<rhed>|<srow>|<nl>)")
_WHITESPACE_RE = re.compile(r"\s+")
_TRANSIENT_STATUS_CODES: Final[frozenset[int]] = frozenset({408, 429, 500, 502, 503, 504})


# ---------------------------------------------------------------------------
# Provenance & validation helpers
# ---------------------------------------------------------------------------


def validate_commit_sha(revision: str) -> str:
    """Require an explicit 40-char hexadecimal Hugging Face commit SHA."""
    rev = (revision or "").strip()
    if not _COMMIT_SHA_RE.fullmatch(rev):
        raise ValueError(
            f"PaddleOCR-VL requires a pinned 40-char hex commit SHA for ocr_revision, got {revision!r}"
        )
    return rev.lower()


def verify_served_model(
    vllm_info: Mapping[str, Any],
    *,
    served_model: str,
    model_id: str,
) -> tuple[str, str]:
    """Fail closed unless `/version` and `/v1/models` prove the server serves `model_id` as `served_model`.

    Returns `(vllm_version, verified_root)`.
    """
    vllm_version = str(vllm_info.get("vllm_version") or "").strip()
    if not vllm_version or vllm_version.lower() in ("unknown", "openai-compatible", "none"):
        raise ValueError(
            f"vLLM /version probe failed or returned placeholder version {vllm_version!r}; refusing unverified run"
        )

    entries = vllm_info.get("models")
    if not isinstance(entries, list) or not entries:
        raise ValueError(
            "vLLM /v1/models probe returned no served models; refusing to run without served-model verification"
        )

    matched: Mapping[str, Any] | None = None
    available_ids: list[str] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        eid = str(entry.get("id") or "").strip()
        if eid:
            available_ids.append(eid)
        if eid == served_model:
            matched = entry
            break

    if matched is None:
        raise ValueError(
            f"Requested served model {served_model!r} is not served by vLLM (available: {available_ids!r})"
        )

    root = str(matched.get("root") or "").strip()
    if not root:
        raise ValueError(
            f"vLLM /v1/models entry for {served_model!r} is missing 'root'; cannot verify loaded weights match {model_id!r}"
        )

    norm_root = root.rstrip("/")
    norm_model = model_id.strip().rstrip("/")
    if not norm_model or norm_root != norm_model:
        raise ValueError(
            f"vLLM served model {served_model!r} has root={root!r}, which does not match requested model_id={model_id!r}"
        )
    return vllm_version, root


# ---------------------------------------------------------------------------
# Pure parsing & conversion helpers (zero runtime side effects)
# ---------------------------------------------------------------------------


def clean_vlm_text(raw: str) -> str:
    """Strip known model EOS/wrapper control tokens while preserving inner text."""
    return _EOS_TOKENS_RE.sub("", raw).strip()


def select_task_for_label(
    raw_label: str,
    *,
    spotting: bool = False,
    ocr_figures: bool = False,
) -> str | None:
    """Map a PP-DocLayout region label to a PaddleOCR-VL task key (or None to skip)."""
    key = re.sub(r"[\s\-]+", "_", (raw_label or "").strip().lower())
    if key in _TABLE_LABELS:
        return "table"
    if key in _FORMULA_LABELS:
        return "formula"
    if key in _CHART_LABELS:
        return "chart"
    if key in _SEAL_LABELS:
        return "spotting" if spotting else "seal"
    if key in _FIGURE_LABELS:
        return ("spotting" if spotting else "ocr") if ocr_figures else None
    return "spotting" if spotting else "ocr"


@dataclass(frozen=True)
class SpottedLine:
    """One recognized text line and its 4-point quad in crop/image pixel space."""

    text: str
    bbox_px: tuple[float, float, float, float]
    polygon_px: tuple[tuple[float, float], ...]


def _quad_from_loc_block(
    loc_block: str,
    width: float,
    height: float,
    *,
    widen_flat: bool = False,
) -> tuple[tuple[float, float, float, float], tuple[tuple[float, float], ...]] | None:
    """Scale one quad to pixels. `widen_flat` gives an axis without extent the full image range."""
    stripped = _LOC_SEP_RE.sub(" ", loc_block)
    nums = [int(m.group(1)) for m in _LOC_TOKEN_RE.finditer(stripped)]
    if len(nums) != 8 or any(n < 0 or n > 1000 for n in nums):
        return None
    pts: list[tuple[float, float]] = []
    for idx in range(0, 8, 2):
        x = max(0.0, min(width, (nums[idx] / 1000.0) * width))
        y = max(0.0, min(height, (nums[idx + 1] / 1000.0) * height))
        pts.append((round(x, 4), round(y, 4)))
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    if not (x0 < x1 and y0 < y1):
        if not widen_flat:
            return None
        if x0 >= x1:
            x0, x1 = 0.0, width
        if y0 >= y1:
            y0, y1 = 0.0, height
        pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    return (x0, y0, x1, y1), tuple(pts)


def parse_spotting_output(
    raw: str,
    image_size: tuple[int, int],
    *,
    widen_flat: bool = False,
) -> tuple[list[SpottedLine], list[str], str | None]:
    """Parse PaddleOCR-VL `"Spotting:"` output into pixel lines.

    Supports both upstream formats:
    1. Wrapped: `<|TEXT_START|>text<|TEXT_END|><|LOC_BEGIN|><|LOC_x1|>...<|LOC_y4|><|LOC_END|>`
       (with optional `<|LOC_SEP|>` separators inside `<|LOC_BEGIN|>...<|LOC_END|>`).
    2. Bare: `text<|LOC_x1|>...<|LOC_y4|>` (or `<LOC_n>`, with optional `<|LOC_SEP|>`).

    Returns `(lines, warnings, fatal_error)`. Fails closed (`fatal_error` non-None) if any
    residual `<|...|>` or `<LOC_...>` markup remains unconsumed in parsed text or leftovers,
    so raw control tokens can never silently leak into canonical text.

    The model can return a quad without height for a line that fills a low crop. With
    `widen_flat` that line keeps its text and spans the image on the flat axis. Leave it off
    where a box must locate one line, as for table cells.
    """
    width, height = float(image_size[0]), float(image_size[1])
    if width <= 0 or height <= 0:
        raise ValueError(f"image_size must be positive, got {image_size!r}")

    cleaned = clean_vlm_text(raw)
    if not cleaned:
        return [], [], None

    lines: list[SpottedLine] = []
    warnings: list[str] = []

    has_wrapped = "<|TEXT_START|>" in cleaned or "<|LOC_BEGIN|>" in cleaned
    if has_wrapped:
        cursor = 0
        for match in _WRAPPED_SPOT_RE.finditer(cleaned):
            between = cleaned[cursor:match.start()].strip()
            if between and _RESIDUAL_SPECIAL_RE.search(between):
                return [], warnings, f"malformed wrapped spotting output with unconsumed special tokens: {between[:120]!r}"
            if between:
                return [], warnings, "unpaired text before wrapped spotting coordinates"
            cursor = match.end()
            text_chunk = match.group(1).strip()
            loc_block = match.group(2)
            leftover_loc = _LOC_TOKEN_RE.sub("", _LOC_SEP_RE.sub("", loc_block)).strip()
            if leftover_loc:
                return [], warnings, f"unexpected content inside <|LOC_BEGIN|>...<|LOC_END|>: {leftover_loc[:80]!r}"
            if _RESIDUAL_SPECIAL_RE.search(text_chunk):
                return [], warnings, f"residual special token inside spotted text: {text_chunk[:120]!r}"
            quad = _quad_from_loc_block(loc_block, width, height, widen_flat=widen_flat)
            if quad is None:
                warnings.append("skipped malformed or degenerate wrapped spotting quad")
                continue
            if not text_chunk:
                continue
            bbox_px, polygon_px = quad
            lines.append(SpottedLine(text=text_chunk, bbox_px=bbox_px, polygon_px=polygon_px))

        tail = cleaned[cursor:].strip()
        if tail and _RESIDUAL_SPECIAL_RE.search(tail):
            return [], warnings, f"trailing unconsumed special tokens in wrapped spotting output: {tail[:120]!r}"
        if tail:
            return [], warnings, "unpaired text after wrapped spotting coordinates"
        if not lines and cleaned:
            return [], warnings, "wrapped spotting markers present but no valid text+quad pairs parsed"
        return lines, warnings, None

    # Bare format: `text` followed by 8 `<|LOC_n|>` / `<LOC_n>` tokens (optional `<|LOC_SEP|>`).
    cursor = 0
    for match in _BARE_SPOT_QUAD_RE.finditer(cleaned):
        text_chunk = cleaned[cursor:match.start()].strip()
        cursor = match.end()
        if _RESIDUAL_SPECIAL_RE.search(text_chunk):
            return [], warnings, f"residual special token in bare spotting text: {text_chunk[:120]!r}"
        quad = _quad_from_loc_block(match.group(1), width, height, widen_flat=widen_flat)
        if quad is None:
            warnings.append("skipped malformed or degenerate bare spotting quad")
            continue
        if not text_chunk:
            continue
        bbox_px, polygon_px = quad
        lines.append(SpottedLine(text=text_chunk, bbox_px=bbox_px, polygon_px=polygon_px))

    tail = cleaned[cursor:].strip()
    if tail and _RESIDUAL_SPECIAL_RE.search(tail):
        return [], warnings, f"unparsed residual special tokens in spotting output: {tail[:120]!r}"
    if tail and lines:
        return [], warnings, "unpaired text after bare spotting coordinates"
    if tail:
        warnings.append("spotting response contained plain text without LOC quads")
    return lines, warnings, None


def otsl_to_html(raw: str) -> tuple[str | None, dict[tuple[int, int], str], list[str]]:
    """Convert PaddleOCR-VL OTSL table markup into HTML plus per-cell role overrides.

    Supported OTSL tokens:
    - `<fcel>`: data cell (`<td>`)
    - `<ched>`: column header cell (`<th>`, role `"column_header"`)
    - `<rhed>`: row header cell (`<th>`, role `"row_header"`)
    - `<srow>`: spanning/section header cell (`<th>`, role `"column_header"`)
    - `<ecel>`: empty cell (`<td></td>`; fails closed if non-whitespace text follows it)
    - `<lcel>`, `<ucel>`, `<xcel>`: span continuation tokens (fail closed if non-whitespace text follows)
    - `<nl>`: end of row

    Fails closed (returns `None`) on stray text before the first token, text attached to
    empty/continuation tokens, ragged rows (unequal column counts), or overlapping/orphan spans.
    """
    cleaned = clean_vlm_text(raw)
    if not cleaned or not _OTSL_TOKEN_RE.search(cleaned):
        return None, {}, ["no OTSL tokens found in table recognition output"]

    first_tok = _OTSL_TOKEN_RE.search(cleaned)
    assert first_tok is not None
    if cleaned[:first_tok.start()].strip():
        return None, {}, ["malformed OTSL table: stray text before first OTSL token"]

    raw_rows = cleaned.split("<nl>")
    parsed_rows: list[list[tuple[str, str]]] = []
    for row_idx, raw_row in enumerate(raw_rows):
        if not raw_row.strip():
            continue
        tokens = list(_OTSL_TOKEN_RE.finditer(raw_row))
        if not tokens:
            return None, {}, [f"malformed OTSL row {row_idx}: text without OTSL cell token"]
        if raw_row[:tokens[0].start()].strip():
            return None, {}, [f"malformed OTSL row {row_idx}: stray text before first cell token"]
        row_cells: list[tuple[str, str]] = []
        for idx, tok in enumerate(tokens):
            tag = tok.group(1)
            if tag == "<nl>":
                continue
            content_start = tok.end()
            content_end = tokens[idx + 1].start() if idx + 1 < len(tokens) else len(raw_row)
            cell_text = raw_row[content_start:content_end].strip()
            if tag in ("<ecel>", "<lcel>", "<ucel>", "<xcel>") and cell_text:
                return None, {}, [f"malformed OTSL table: non-empty text after {tag} in row {row_idx}"]
            row_cells.append((tag, cell_text))
        if row_cells:
            parsed_rows.append(row_cells)

    if not parsed_rows:
        return None, {}, ["OTSL table contained no rows"]

    col_counts = {len(r) for r in parsed_rows}
    if len(col_counts) != 1:
        return None, {}, [f"malformed OTSL table: ragged row lengths {[len(r) for r in parsed_rows]}"]

    num_rows = len(parsed_rows)
    num_cols = next(iter(col_counts))
    if num_cols <= 0:
        return None, {}, ["OTSL table contained zero columns"]

    grid = parsed_rows
    occupied: set[tuple[int, int]] = set()
    role_overrides: dict[tuple[int, int], str] = {}
    html_rows: list[str] = []
    warnings: list[str] = []

    for r in range(num_rows):
        row_parts: list[str] = []
        for c in range(num_cols):
            if (r, c) in occupied:
                continue
            tag, text = grid[r][c]
            if tag in ("<lcel>", "<ucel>", "<xcel>"):
                return None, {}, [f"malformed OTSL orphan continuation token {tag} at r{r}_c{c}"]

            colspan = 1
            while c + colspan < num_cols and grid[r][c + colspan][0] == "<lcel>":
                colspan += 1

            rowspan = 1
            while r + rowspan < num_rows and grid[r + rowspan][c][0] == "<ucel>":
                rowspan += 1

            for r2 in range(r, r + rowspan):
                for c2 in range(c, c + colspan):
                    if (r2, c2) in occupied:
                        return None, {}, [f"overlapping OTSL span at r{r2}_c{c2}"]
                    if (r2, c2) != (r, c):
                        inner_tag = grid[r2][c2][0]
                        if inner_tag not in ("<lcel>", "<ucel>", "<xcel>"):
                            return None, {}, [f"conflicting OTSL cell {inner_tag} inside span at r{r2}_c{c2}"]
                    occupied.add((r2, c2))

            attrs = ""
            if rowspan > 1:
                attrs += f' rowspan="{rowspan}"'
            if colspan > 1:
                attrs += f' colspan="{colspan}"'

            if tag == "<rhed>":
                html_tag = "th"
                attrs = f' scope="row"{attrs}'
                role_overrides[(r, c)] = "row_header"
            elif tag in ("<ched>", "<srow>"):
                html_tag = "th"
                role_overrides[(r, c)] = "column_header"
            else:
                html_tag = "td"

            cell_body = "" if tag == "<ecel>" else html_mod.escape(text, quote=False).replace("\n", "<br>")
            row_parts.append(f"<{html_tag}{attrs}>{cell_body}</{html_tag}>")
        html_rows.append(f"<tr>{''.join(row_parts)}</tr>")

    return f"<table>{''.join(html_rows)}</table>", role_overrides, warnings


def _norm_cell_text(value: str) -> str:
    return _WHITESPACE_RE.sub(" ", value.strip()).casefold()


def align_spotting_to_table_cells(
    table: pr.PageTable,
    spotted_lines: Sequence[SpottedLine],
    *,
    origin_pt: tuple[float, float],
    pt_per_px: tuple[float, float],
    size_pt: tuple[float, float],
) -> tuple[list[pr.PointBox | None], list[str]]:
    """Conservatively align spotted lines to table cells ONLY on unambiguous 1:1 normalized text match.

    Never fabricates coordinates: repeated or unmatched cell texts keep `None`.
    """
    if not spotted_lines or not table.cells:
        return [None] * len(table.cells), []

    line_boxes_by_norm: dict[str, list[pr.PointBox]] = {}
    for line in spotted_lines:
        key = _norm_cell_text(line.text)
        if not key:
            continue
        pt_box = pr.pixel_box_to_points(
            line.bbox_px,
            size_pt=size_pt,
            origin_pt=origin_pt,
            pt_per_px=pt_per_px,
            clamp=True,
        )
        if pt_box is not None:
            line_boxes_by_norm.setdefault(key, []).append(pt_box)

    cell_counts: dict[str, int] = {}
    for cell in table.cells:
        key = _norm_cell_text(cell.text)
        if key:
            cell_counts[key] = cell_counts.get(key, 0) + 1

    aligned: list[pr.PointBox | None] = []
    for cell in table.cells:
        key = _norm_cell_text(cell.text)
        if not key or cell_counts.get(key, 0) != 1:
            aligned.append(None)
            continue
        candidates = line_boxes_by_norm.get(key, [])
        aligned.append(candidates[0] if len(candidates) == 1 else None)
    return aligned, []


def _apply_role_overrides(table: pr.PageTable, role_overrides: Mapping[tuple[int, int], str]) -> pr.PageTable:
    if not role_overrides:
        return table
    updated_cells = [
        cell.model_copy(update={"role": role_overrides[(cell.row, cell.column)]})
        if (cell.row, cell.column) in role_overrides
        else cell
        for cell in table.cells
    ]
    return table.model_copy(update={"cells": updated_cells})


def parse_table_output(
    raw: str,
    *,
    size_pt: tuple[float, float],
    spotted_lines: Sequence[SpottedLine] | None = None,
    origin_pt: tuple[float, float] = (0.0, 0.0),
    pt_per_px: tuple[float, float] | None = None,
) -> tuple[str, str, pr.PageTable | None, list[str]]:
    """Parse PaddleOCR-VL table output (HTML or OTSL) into canonical `(html, text, PageTable|None, warnings)`."""
    cleaned = clean_vlm_text(raw)
    warnings: list[str] = []
    role_overrides: dict[tuple[int, int], str] = {}

    if re.search(r"<table\b", cleaned, re.IGNORECASE):
        table_html = pr.extract_table_html(cleaned)
    elif _OTSL_TOKEN_RE.search(cleaned):
        converted, role_overrides, otsl_warnings = otsl_to_html(cleaned)
        warnings.extend(otsl_warnings)
        if converted is None:
            fallback_text = _OTSL_TOKEN_RE.sub(" ", cleaned).strip()
            fallback_html = pr.wrap_block_html(fallback_text, "Table")
            return fallback_html, pr.html_to_text(fallback_html), None, warnings
        table_html = converted
    else:
        warnings.append("table recognition output contained neither HTML table nor OTSL markup; PageTable omitted")
        fallback_html = pr.wrap_block_html(cleaned, "Table")
        return fallback_html, pr.html_to_text(fallback_html), None, warnings

    clean_html, text, initial_table, table_warnings = pr.build_page_table(
        table_html,
        producer="paddleocr_vl",
        cell_boxes_pt=None,
        size_pt=size_pt,
    )
    warnings.extend(table_warnings)
    if initial_table is None:
        return clean_html, text, None, warnings

    initial_table = _apply_role_overrides(initial_table, role_overrides)

    if spotted_lines and pt_per_px is not None:
        aligned_boxes, align_warnings = align_spotting_to_table_cells(
            initial_table,
            spotted_lines,
            origin_pt=origin_pt,
            pt_per_px=pt_per_px,
            size_pt=size_pt,
        )
        warnings.extend(align_warnings)
        if any(b is not None for b in aligned_boxes):
            # Spotting yields tight text-line quads (not full cell grid borders), so centered
            # spanning headers may not span the full width of merged columns; skip grid-border
            # span-reach checks while still enforcing page-bounds clamping and 1:1 text uniqueness.
            clean_html, text, enriched_table, enrich_warnings = pr.build_page_table(
                clean_html,
                producer="paddleocr_vl",
                cell_boxes_pt=aligned_boxes,
                size_pt=size_pt,
                validate_grid_geometry=False,
            )
            warnings.extend(enrich_warnings)
            if enriched_table is not None:
                enriched_table = _apply_role_overrides(enriched_table, role_overrides)
            return clean_html, text, enriched_table, warnings

    return clean_html, text, initial_table, warnings


# ---------------------------------------------------------------------------
# HTTP clients (isolated PP-DocLayout + OpenAI-compatible vLLM)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class VlmReply:
    """Normalized response from one OpenAI-compatible vLLM chat completion."""

    content: str
    finish_reason: str | None
    input_tokens: int | None
    output_tokens: int | None
    seconds: float


class TransientRequestError(RuntimeError):
    """Retryable transport or server error (408/429/5xx)."""


def _encode_png_base64(image: Image.Image) -> str:
    buf = io.BytesIO()
    image.convert("RGB").save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _retry_call(
    fn: Callable[[], Any],
    *,
    retries: int,
    base_delay: float = 1.0,
) -> Any:
    """Retry ONLY transient network/timeout/408/429/5xx errors; fail fast on non-transient 4xx."""
    attempt = 0
    while True:
        try:
            return fn()
        except (TransientRequestError, requests.Timeout, requests.ConnectionError):
            attempt += 1
            if attempt > retries:
                raise
            time.sleep(base_delay * (2 ** (attempt - 1)))


class DocLayoutClient:
    """Thread-safe HTTP client for `paddle_doclayout_server.py`."""

    def __init__(
        self,
        base_url: str = DEFAULT_DOCLAYOUT_URL,
        *,
        timeout: float = DEFAULT_TIMEOUT,
        retries: int = DEFAULT_RETRIES,
        session: requests.Session | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = float(timeout)
        self.retries = int(retries)
        self._injected_session = session
        self._local = threading.local()

    def _session(self) -> requests.Session:
        if self._injected_session is not None:
            return self._injected_session
        sess = getattr(self._local, "session", None)
        if sess is None:
            sess = requests.Session()
            sess.trust_env = False
            self._local.session = sess
        return sess

    def info(self) -> dict[str, Any]:
        def _do() -> dict[str, Any]:
            resp = self._session().get(f"{self.base_url}/info", timeout=min(self.timeout, 30.0))
            if resp.status_code in _TRANSIENT_STATUS_CODES:
                raise TransientRequestError(f"doclayout /info HTTP {resp.status_code}")
            resp.raise_for_status()
            data = resp.json()
            if not isinstance(data, dict):
                raise TypeError("doclayout /info returned non-object JSON")
            return data

        return _retry_call(_do, retries=self.retries)

    def detect(
        self,
        image: Image.Image,
        *,
        layout_nms: bool = True,
        threshold: float | None = None,
        layout_unclip_ratio: float | None = None,
        layout_merge_bboxes_mode: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "image_base64": _encode_png_base64(image),
            "layout_nms": bool(layout_nms),
        }
        if threshold is not None:
            payload["threshold"] = float(threshold)
        if layout_unclip_ratio is not None:
            payload["layout_unclip_ratio"] = float(layout_unclip_ratio)
        if layout_merge_bboxes_mode is not None:
            payload["layout_merge_bboxes_mode"] = str(layout_merge_bboxes_mode)

        def _do() -> dict[str, Any]:
            resp = self._session().post(
                f"{self.base_url}/layout",
                json=payload,
                timeout=self.timeout,
            )
            if resp.status_code in _TRANSIENT_STATUS_CODES:
                raise TransientRequestError(f"doclayout /layout HTTP {resp.status_code}: {resp.text[:200]}")
            resp.raise_for_status()
            data = resp.json()
            if not isinstance(data, dict) or not isinstance(data.get("boxes"), list):
                raise TypeError("doclayout /layout returned malformed payload")
            return data

        return _retry_call(_do, retries=self.retries)


class VllmClient:
    """Thread-safe OpenAI-compatible HTTP client for `vllm serve PaddlePaddle/PaddleOCR-VL-*`."""

    def __init__(
        self,
        base_url: str = DEFAULT_VLLM_URL,
        *,
        model: str = DEFAULT_MODEL_ID,
        model_id: str | None = None,
        api_key: str = "EMPTY",
        max_tokens: int = DEFAULT_MAX_OUTPUT_TOKENS,
        repetition_penalty: float = DEFAULT_REPETITION_PENALTY,
        min_pixels: int = DEFAULT_MIN_PIXELS,
        max_pixels: int = DEFAULT_MAX_PIXELS,
        spotting_max_pixels: int = DEFAULT_SPOTTING_MAX_PIXELS,
        timeout: float = DEFAULT_TIMEOUT,
        retries: int = DEFAULT_RETRIES,
        session: requests.Session | None = None,
    ) -> None:
        normalized = base_url.rstrip("/")
        if normalized.endswith("/chat/completions"):
            self.completions_url = normalized
            self.api_root = normalized.rsplit("/chat/completions", 1)[0]
        elif normalized.endswith("/v1"):
            self.completions_url = f"{normalized}/chat/completions"
            self.api_root = normalized
        else:
            self.completions_url = f"{normalized}/v1/chat/completions"
            self.api_root = f"{normalized}/v1"
        self.server_root = self.api_root.removesuffix("/v1")
        self.model = model
        self.model_id = model_id or model
        self.api_key = api_key
        self.max_tokens = int(max_tokens)
        self.repetition_penalty = float(repetition_penalty)
        self.min_pixels = int(min_pixels)
        self.max_pixels = int(max_pixels)
        self.spotting_max_pixels = int(spotting_max_pixels)
        self.timeout = float(timeout)
        self.retries = int(retries)
        self._injected_session = session
        self._local = threading.local()

    def _session(self) -> requests.Session:
        if self._injected_session is not None:
            return self._injected_session
        sess = getattr(self._local, "session", None)
        if sess is None:
            sess = requests.Session()
            sess.trust_env = False
            self._local.session = sess
        return sess

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def probe_server_info(self) -> dict[str, Any]:
        """Query vLLM `/version` and `/v1/models` (id + root) for fail-closed provenance verification."""
        out: dict[str, Any] = {}

        def _get_json(url: str) -> Any:
            resp = self._session().get(url, headers=self._headers(), timeout=min(self.timeout, 15.0))
            if resp.status_code in _TRANSIENT_STATUS_CODES:
                raise TransientRequestError(f"vLLM probe {url} HTTP {resp.status_code}")
            resp.raise_for_status()
            return resp.json()

        ver_data = _retry_call(lambda: _get_json(f"{self.server_root}/version"), retries=self.retries)
        if isinstance(ver_data, dict) and ver_data.get("version"):
            out["vllm_version"] = str(ver_data["version"]).strip()

        models_data = _retry_call(lambda: _get_json(f"{self.api_root}/models"), retries=self.retries)
        models_list = models_data.get("data") if isinstance(models_data, dict) else None
        if isinstance(models_list, list):
            parsed: list[dict[str, str]] = []
            for entry in models_list:
                if not isinstance(entry, dict):
                    continue
                mid = str(entry.get("id") or "").strip()
                root = str(entry.get("root") or "").strip()
                if mid:
                    parsed.append({"id": mid, "root": root})
            out["models"] = parsed
            out["served_models"] = [m["id"] for m in parsed]
        return out

    def build_request_body(
        self,
        image: Image.Image,
        *,
        task: str,
        max_tokens: int | None = None,
    ) -> dict[str, Any]:
        if task not in TASKS:
            raise ValueError(f"unknown PaddleOCR-VL task {task!r}; expected one of {sorted(TASKS)}")
        prompt_text = TASKS[task]
        data_uri = f"data:image/png;base64,{_encode_png_base64(image)}"
        preserve_special = task in ("spotting", "table")
        task_max_pixels = self.spotting_max_pixels if task == "spotting" else self.max_pixels
        mm_kwargs: dict[str, Any] = {
            "min_pixels": self.min_pixels,
            "max_pixels": task_max_pixels,
        }
        if "1.8" in self.model_id:
            mm_kwargs["size"] = {
                "shortest_edge": self.min_pixels,
                "longest_edge": task_max_pixels,
            }
        return {
            "model": self.model,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": data_uri}},
                        {"type": "text", "text": prompt_text},
                    ],
                }
            ],
            "temperature": 0.0,
            "top_p": 1.0,
            "max_completion_tokens": int(max_tokens or self.max_tokens),
            "repetition_penalty": self.repetition_penalty,
            "skip_special_tokens": not preserve_special,
            "mm_processor_kwargs": mm_kwargs,
        }

    def recognize(
        self,
        image: Image.Image,
        *,
        task: str,
        max_tokens: int | None = None,
    ) -> VlmReply:
        body = self.build_request_body(image, task=task, max_tokens=max_tokens)

        def _do() -> VlmReply:
            t0 = time.monotonic()
            resp = self._session().post(
                self.completions_url,
                headers=self._headers(),
                json=body,
                timeout=self.timeout,
            )
            elapsed = time.monotonic() - t0
            if resp.status_code in _TRANSIENT_STATUS_CODES:
                raise TransientRequestError(f"vLLM HTTP {resp.status_code}: {resp.text[:200]}")
            resp.raise_for_status()
            payload = resp.json()
            choices = payload.get("choices") if isinstance(payload, dict) else None
            if not isinstance(choices, list) or not choices:
                raise ValueError("vLLM returned empty choices")
            first = choices[0]
            message = first.get("message") if isinstance(first, dict) else None
            content = message.get("content") if isinstance(message, dict) else None
            if not isinstance(content, str):
                raise TypeError(f"vLLM returned non-string content: {type(content).__name__}")
            finish = first.get("finish_reason")
            usage = payload.get("usage") if isinstance(payload, dict) else None
            prompt_toks = usage.get("prompt_tokens") if isinstance(usage, dict) else None
            comp_toks = usage.get("completion_tokens") if isinstance(usage, dict) else None
            return VlmReply(
                content=content,
                finish_reason=str(finish) if finish is not None else None,
                input_tokens=int(prompt_toks) if isinstance(prompt_toks, int) and prompt_toks >= 0 else None,
                output_tokens=int(comp_toks) if isinstance(comp_toks, int) and comp_toks >= 0 else None,
                seconds=round(elapsed, 4),
            )

        return _retry_call(_do, retries=self.retries)


# ---------------------------------------------------------------------------
# Core page assembly (testable directly on PIL Images + mock clients)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PrepConfig:
    """Deterministic configuration for PaddleOCR-VL page preparation."""

    mode: Literal["layout", "layout-spotting", "spotting"] = "layout"
    spotting_granularity: Literal["line", "segment"] = "line"
    table_spotting: bool = False
    dpi: int = DEFAULT_DPI
    max_output_tokens: int = DEFAULT_MAX_OUTPUT_TOKENS
    repetition_penalty: float = DEFAULT_REPETITION_PENALTY
    min_pixels: int = DEFAULT_MIN_PIXELS
    max_pixels: int = DEFAULT_MAX_PIXELS
    spotting_max_pixels: int = DEFAULT_SPOTTING_MAX_PIXELS
    concurrency: int = DEFAULT_CONCURRENCY
    crop_padding_px: int = 0
    layout_nms: bool = True
    layout_threshold: float = DEFAULT_LAYOUT_THRESHOLD
    layout_unclip_ratio: float | None = None
    layout_merge_bboxes_mode: str | None = None
    ocr_figures: bool = False
    spotting_min_dim: int = 0
    table_bands: int = DEFAULT_TABLE_BANDS


@dataclass
class _RegionWorkItem:
    ordinal: int
    order: int
    raw_label: str
    canonical_label: str
    task: str
    score: float | None
    crop_rect_px: tuple[int, int, int, int]
    region_bbox_px: tuple[float, float, float, float]
    crop_image: Image.Image
    origin_pt: tuple[float, float]
    pt_per_px: tuple[float, float]
    crop_bbox_pt: pr.PointBox


@dataclass(frozen=True)
class _RegionReading:
    """The replies that produce one crop. `discarded` replies only count towards its cost."""

    item: _RegionWorkItem
    primary: VlmReply | None
    spotting: VlmReply | None = None
    error: str | None = None
    discarded: tuple[VlmReply, ...] = ()


def _crop_rect(coord: Any, image_size: tuple[int, int], padding_px: int) -> tuple[int, int, int, int] | None:
    img_w, img_h = image_size
    norm = pr.normalize_pixel_box(coord)
    if norm is None:
        return None
    x0 = max(0, int(norm[0]) - padding_px)
    y0 = max(0, int(norm[1]) - padding_px)
    x1 = min(img_w, round(norm[2]) + padding_px)
    y1 = min(img_h, round(norm[3]) + padding_px)
    if x1 <= x0 or y1 <= y0:
        return None
    return x0, y0, x1, y1


def _crop_region(
    page_image: Image.Image,
    coord: Sequence[float],
    *,
    padding_px: int,
    size_pt: tuple[float, float],
    page_pt_per_px: tuple[float, float],
) -> tuple[tuple[int, int, int, int], Image.Image, tuple[float, float], pr.PointBox] | None:
    rect = _crop_rect(coord, page_image.size, padding_px)
    if rect is None:
        return None
    x0, y0, x1, y1 = rect
    crop_img = page_image.crop(rect)
    sx, sy = page_pt_per_px
    origin_pt = (x0 * sx, y0 * sy)
    crop_bbox_pt = pr.clamp_point_box((x0 * sx, y0 * sy, x1 * sx, y1 * sy), size_pt)
    if crop_bbox_pt is None:
        return None
    return (x0, y0, x1, y1), crop_img, origin_pt, crop_bbox_pt


_Bounds = tuple[float, float, float, float]
_STRICT_LAYOUT_THRESHOLD = 0.5


@dataclass(frozen=True)
class _LayoutRegion:
    index: int
    box: Mapping[str, Any]
    bounds: _Bounds
    crop: pr.PixelBox
    task: str | None

    @property
    def weak(self) -> bool:
        score = self.box.get("score")
        return isinstance(score, (int, float)) and score < _STRICT_LAYOUT_THRESHOLD


def _area(box: _Bounds) -> float:
    return (box[2] - box[0]) * (box[3] - box[1])


def _intersection(a: _Bounds, b: _Bounds) -> float:
    return max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))


def _clip_expansion(
    expanded: _Bounds,
    index: int,
    occupied: list[pr.PixelBox],
    image_size: tuple[int, int],
    padding: int,
) -> tuple[_Bounds, pr.PixelBox] | None:
    """Stop at neighbouring padded crops. Existing overlaps must not become containment."""
    current = occupied[index]
    proposed = _crop_rect(expanded, image_size, padding)
    if proposed is None:
        return None
    left, top, right, bottom = expanded
    for j, other in enumerate(occupied):
        if j == index or not _intersection(proposed, other):
            continue
        if current[2] <= other[0]:
            right = min(right, other[0] - padding)
        if current[0] >= other[2]:
            left = max(left, other[2] + padding)
        if current[3] <= other[1]:
            bottom = min(bottom, other[1] - padding)
        if current[1] >= other[3]:
            top = max(top, other[3] + padding)
    clipped = left, top, right, bottom
    crop = _crop_rect(clipped, image_size, padding)
    if crop is None or crop == current:
        return None
    for j, other in enumerate(occupied):
        if j == index:
            continue
        overlap = _intersection(crop, other)
        if overlap == _area(other) and _intersection(current, other) < overlap:
            return None
    return clipped, crop


def _restore_margins(
    readings: list[_LayoutRegion],
    retry: list[_LayoutRegion],
    occupied: list[pr.PixelBox],
    image_size: tuple[int, int],
    padding: int,
) -> dict[int, Mapping[str, Any]]:
    """A merged region can clip the outer lines of one or more stricter detections."""
    original = {r.bounds for r in readings}
    bounds = [r.bounds for r in readings]
    for part in retry:
        if part.task not in ("ocr", "table") or part.bounds in original:
            continue
        # Match against the original detector geometry, never padding or a previous expansion.
        overlaps = [_intersection(r.bounds, part.bounds) for r in readings]
        best = max(overlaps)
        if best <= _area(part.bounds) / 2 or overlaps.count(best) != 1:
            continue
        index = overlaps.index(best)
        owner = readings[index]
        # Even a retained high-scoring table can lose a smaller table at its edge.
        if owner.task not in ("ocr", "table") or not (owner.weak or owner.task == part.task == "table"):
            continue

        left, top, right, bottom = bounds[index]
        x0, y0, x1, y1 = part.bounds
        expanded = min(left, x0), min(top, y0), max(right, x1), max(bottom, y1)
        if expanded == bounds[index]:
            continue
        fixed = _clip_expansion(expanded, index, occupied, image_size, padding)
        if fixed is not None and _area(fixed[1]) <= 2 * _area(owner.crop):
            bounds[index], occupied[index] = fixed

    return {
        r.index: {**r.box, "coordinate": list(expanded)}
        for r, expanded in zip(readings, bounds) if expanded != r.bounds
    }


def _recover_layout_regions(
    boxes: list[Any],
    image_size: tuple[int, int],
    config: PrepConfig,
    detect: Callable[[float], dict[str, Any]],
    warnings: list[str],
) -> list[Any]:
    """Recover suppressed regions and clipped margins with at most one stricter layout pass."""
    if config.ocr_figures or config.layout_threshold >= _STRICT_LAYOUT_THRESHOLD:
        return boxes

    def regions(raw_boxes):
        for index, box in enumerate(raw_boxes):
            if not isinstance(box, Mapping):
                continue
            coord = box.get("coordinate") or box.get("bbox") or box.get("polygon_points")
            bounds = pr.normalize_pixel_box(coord)
            rect = _crop_rect(coord, image_size, config.crop_padding_px)
            if bounds is not None and rect is not None:
                task = select_task_for_label(str(box.get("label") or "text"))
                yield _LayoutRegion(index, box, bounds, rect, task)

    initial = list(regions(boxes))
    readings = [r for r in initial if r.task is not None]
    figures = [r for r in initial if r.task is None and r.weak]
    check_margins = any(r.weak and r.task in ("ocr", "table") for r in readings)
    if not readings or not (figures or check_margins):
        return boxes

    retry = detect(_STRICT_LAYOUT_THRESHOLD)
    warnings.extend(str(w) for w in retry.get("warnings") or [] if w)
    candidates = [r for r in regions(retry.get("boxes") or []) if r.task is not None]
    occupied = [r.crop for r in readings]
    additions: dict[int, list[Any]] = {}
    for part in candidates:
        if not figures:
            break
        if any(_intersection(part.crop, rect) for rect in occupied):
            continue
        x0, y0, x1, y1 = part.bounds
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        for figure in figures:
            left, top, right, bottom = figure.bounds
            if left <= cx < right and top <= cy < bottom:
                additions.setdefault(figure.index, []).append(part.box)
                occupied.append(part.crop)
                break
    if check_margins:
        expanded = _restore_margins(readings, candidates, occupied, image_size, config.crop_padding_px)
        additions.update({index: [box] for index, box in expanded.items()})
    return [region for index, box in enumerate(boxes) for region in additions.get(index, [box])]


def _split_into_bands(item: _RegionWorkItem, bands: int) -> list[_RegionWorkItem]:
    """Cut a region into horizontal bands, each time on the row with least ink near an even split."""
    image = item.crop_image
    height = image.height
    if bands < 2 or height < bands * 4:
        return []
    reach = height // (bands * 4)
    ink = image.convert("L").point(lambda v: 255 if v < 160 else 0).resize((1, height), Image.Resampling.BOX).tobytes()
    cuts = [0]
    for i in range(1, bands):
        middle = height * i // bands
        window = ink[middle - reach:middle + reach]
        cuts.append(middle - reach + window.index(min(window)))
    cuts.append(height)

    x0, top, x1, _ = item.crop_rect_px
    sx, sy = item.pt_per_px
    left_pt, _, right_pt, bottom_pt = item.crop_bbox_pt
    out: list[_RegionWorkItem] = []
    for y0, y1 in itertools.pairwise(cuts):
        band = image.crop((0, y0, image.width, y1))
        out.append(
            replace(
                item,
                crop_rect_px=(x0, top + y0, x1, top + y1),
                region_bbox_px=(0.0, 0.0, float(band.width), float(band.height)),
                crop_image=band,
                origin_pt=(x0 * sx, (top + y0) * sy),
                crop_bbox_pt=(left_pt, (top + y0) * sy, right_pt, min((top + y1) * sy, bottom_pt)),
            )
        )
    return out


def _segments_from_spotting(
    *,
    raw_content: str,
    image_size: tuple[int, int],
    label: str,
    confidence: float | None,
    crop_ordinal: int,
    origin_pt: tuple[float, float],
    pt_per_px: tuple[float, float],
    size_pt: tuple[float, float],
    fallback_bbox_pt: pr.PointBox,
    granularity: Literal["line", "segment"],
    widen_flat: bool = False,
) -> tuple[list[pr.PageSegment], list[str], str | None]:
    lines, warnings, fatal_error = parse_spotting_output(raw_content, image_size, widen_flat=widen_flat)
    if widen_flat and lines != parse_spotting_output(raw_content, image_size)[0]:
        warnings.append(f"crop {crop_ordinal} spotting returned a flat line box; widened to the region")
    if fatal_error is not None:
        return [], warnings, fatal_error

    if not lines:
        cleaned = clean_vlm_text(raw_content)
        if not cleaned:
            return [], warnings, None
        if _RESIDUAL_SPECIAL_RE.search(cleaned):
            return [], warnings, f"residual special markup in unparsed spotting fallback: {cleaned[:120]!r}"
        seg = pr.build_segment(
            label=label,
            bbox_pt=fallback_bbox_pt,
            unit=0,
            crop=crop_ordinal,
            bbox_px=(0.0, 0.0, float(image_size[0]), float(image_size[1])),
            text=cleaned,
            confidence=confidence,
        )
        return [seg], warnings, None

    if granularity == "segment":
        valid_pairs: list[tuple[SpottedLine, pr.PointBox]] = []
        for line in lines:
            pt_box = pr.pixel_box_to_points(
                line.bbox_px,
                size_pt=size_pt,
                origin_pt=origin_pt,
                pt_per_px=pt_per_px,
                clamp=True,
            )
            if pt_box is not None:
                valid_pairs.append((line, pt_box))
        if not valid_pairs:
            return [], warnings, None

        joined_text = "\n".join(line.text for line, _ in valid_pairs)
        pt_boxes = [pt_box for _, pt_box in valid_pairs]
        first_line_px = valid_pairs[0][0].bbox_px
        # Keep `bbox_px` and `bbox_pt` describing the exact same first-line box so `pt_per_px`
        # maps `bbox_px -> bbox_pt` consistently while `boxes_pt` holds every line in reading order.
        if len(pt_boxes) >= 2:
            seg = pr.build_segment(
                label=label,
                bbox_pt=pt_boxes[0],
                unit=0,
                crop=crop_ordinal,
                bbox_px=first_line_px,
                text=joined_text,
                confidence=confidence,
                boxes_pt=pt_boxes,
            )
        else:
            seg = pr.build_segment(
                label=label,
                bbox_pt=pt_boxes[0],
                unit=0,
                crop=crop_ordinal,
                bbox_px=first_line_px,
                text=joined_text,
                confidence=confidence,
            )
        return [seg], warnings, None

    segments: list[pr.PageSegment] = []
    for line in lines:
        pt_box = pr.pixel_box_to_points(
            line.bbox_px,
            size_pt=size_pt,
            origin_pt=origin_pt,
            pt_per_px=pt_per_px,
            clamp=True,
        )
        if pt_box is None:
            warnings.append("skipped out-of-bounds spotted line box")
            continue
        segments.append(
            pr.build_segment(
                label=label,
                bbox_pt=pt_box,
                unit=0,
                crop=crop_ordinal,
                bbox_px=line.bbox_px,
                text=line.text,
                confidence=confidence,
            )
        )
    return segments, warnings, None


def _maybe_upscale_for_spotting(image: Image.Image, min_dim: int) -> Image.Image:
    """Proportionally upscale small images when `min_dim > 0`, bounded by `MAX_RENDER_PIXELS`."""
    if min_dim <= 0:
        return image
    w, h = image.size
    short = min(w, h)
    if short <= 0 or short >= min_dim:
        return image
    scale = float(min_dim) / float(short)
    new_w = max(1, round(w * scale))
    new_h = max(1, round(h * scale))
    if new_w * new_h > MAX_RENDER_PIXELS:
        cap_scale = math.sqrt(MAX_RENDER_PIXELS / float(w * h))
        new_w = max(w, int(w * cap_scale))
        new_h = max(h, int(h * cap_scale))
    if new_w <= w and new_h <= h:
        return image
    return image.resize((new_w, new_h), Image.Resampling.LANCZOS)


def process_page_image(
    *,
    page_number: int,
    page_image: Image.Image,
    size_pt: tuple[float, float],
    vllm: VllmClient,
    doclayout: DocLayoutClient | None,
    config: PrepConfig,
    next_crop_ordinal: int = 1,
) -> tuple[pr.PageDraft, int]:
    """Process one rendered page image into a canonical `PageDraft` and next crop ordinal."""
    width_pt, height_pt = float(size_pt[0]), float(size_pt[1])
    rgb_page = page_image.convert("RGB")
    img_w, img_h = rgb_page.size
    page_pt_per_px = pr.pdfium_pt_per_px((width_pt, height_pt), (img_w, img_h))
    page_bbox_pt: pr.PointBox = (0.0, 0.0, width_pt, height_pt)

    # Full-page spotting mode (no PP-DocLayout required).
    if config.mode == "spotting":
        work_img = _maybe_upscale_for_spotting(rgb_page, config.spotting_min_dim)
        work_w, work_h = work_img.size
        work_pt_per_px = pr.pdfium_pt_per_px((width_pt, height_pt), (work_w, work_h))
        ordinal = next_crop_ordinal
        try:
            reply = vllm.recognize(work_img, task="spotting", max_tokens=config.max_output_tokens)
        except (OSError, RuntimeError, TypeError, ValueError, LookupError) as exc:
            reason = f"page {page_number} spotting failed: {type(exc).__name__}: {exc}"
            return (
                pr.make_failed_page(
                    page=page_number,
                    size_pt=(width_pt, height_pt),
                    reason=reason,
                    crop_ordinal=ordinal,
                    image_px=(work_w, work_h),
                ),
                ordinal + 1,
            )

        capped = reply.finish_reason == "length"
        incomplete_reasons: list[str] = []
        if capped:
            incomplete_reasons.append(f"page {page_number} spotting output truncated (finish_reason=length)")
        elif reply.finish_reason != "stop":
            incomplete_reasons.append(f"page {page_number} spotting failed (finish_reason={reply.finish_reason})")

        segments, warnings, spot_fatal = _segments_from_spotting(
            raw_content=reply.content,
            image_size=(work_w, work_h),
            label="Text",
            confidence=None,
            crop_ordinal=ordinal,
            origin_pt=(0.0, 0.0),
            pt_per_px=work_pt_per_px,
            size_pt=(width_pt, height_pt),
            fallback_bbox_pt=page_bbox_pt,
            granularity=config.spotting_granularity,
        )
        if spot_fatal is not None:
            incomplete_reasons.append(f"page {page_number} spotting parse error: {spot_fatal}")

        incomplete_reason = "; ".join(incomplete_reasons) if incomplete_reasons else None
        if incomplete_reason:
            warnings.append(incomplete_reason)

        crop_res = pr.CropResult(
            crop=ordinal,
            kind="page",
            order=0,
            bbox_pt=page_bbox_pt,
            ink=None,
            origin_pt=(0.0, 0.0),
            pt_per_px=work_pt_per_px,
            source_px=None,
            image_px=(work_w, work_h),
            input_tokens=reply.input_tokens,
            output_tokens=reply.output_tokens,
            seconds=reply.seconds,
            stop=reply.finish_reason,
            capped=capped,
            incomplete=incomplete_reason,
        )
        return (
            pr.PageDraft(
                page=page_number,
                size_pt=(width_pt, height_pt),
                crops=[crop_res],
                segments=segments,
                complete=incomplete_reason is None,
                warnings=warnings,
            ),
            ordinal + 1,
        )

    # Two-stage mode (`layout` or `layout-spotting`): Stage 1 PP-DocLayout -> Stage 2 vLLM.
    if doclayout is None:
        raise ValueError(f"mode={config.mode!r} requires a DocLayoutClient")

    try:
        detect_kwargs: dict[str, Any] = {
            "layout_nms": config.layout_nms,
            "threshold": config.layout_threshold,
        }
        if config.layout_unclip_ratio is not None:
            detect_kwargs["layout_unclip_ratio"] = config.layout_unclip_ratio
        if config.layout_merge_bboxes_mode is not None:
            detect_kwargs["layout_merge_bboxes_mode"] = config.layout_merge_bboxes_mode
        layout_res = doclayout.detect(rgb_page, **detect_kwargs)
    except (OSError, RuntimeError, TypeError, ValueError, LookupError) as exc:
        reason = f"page {page_number} PP-DocLayout failed: {type(exc).__name__}: {exc}"
        return (
            pr.make_failed_page(
                page=page_number,
                size_pt=(width_pt, height_pt),
                reason=reason,
                crop_ordinal=next_crop_ordinal,
                image_px=(img_w, img_h),
            ),
            next_crop_ordinal + 1,
        )

    page_warnings: list[str] = [str(w) for w in (layout_res.get("warnings") or []) if w]
    raw_boxes = list(layout_res.get("boxes") or [])
    spotting_enabled = config.mode == "layout-spotting"
    page_complete = True
    try:
        raw_boxes = _recover_layout_regions(
            raw_boxes, rgb_page.size, config,
            lambda threshold: doclayout.detect(rgb_page, **(detect_kwargs | {"threshold": threshold})),
            page_warnings,
        )
    except (OSError, RuntimeError, TypeError, ValueError, LookupError) as exc:
        page_complete = False
        page_warnings.append(f"page {page_number} layout recovery failed: {type(exc).__name__}: {exc}")

    work_items: list[_RegionWorkItem] = []
    ordinal_cursor = next_crop_ordinal

    for idx, box in enumerate(raw_boxes):
        if not isinstance(box, Mapping):
            continue
        raw_label = str(box.get("label") or "text").strip().lower()
        task = select_task_for_label(raw_label, spotting=spotting_enabled, ocr_figures=config.ocr_figures)
        if task is None:
            continue
        coord = box.get("coordinate") or box.get("bbox") or box.get("polygon_points")
        cropped = _crop_region(
            rgb_page,
            coord,  # type: ignore[arg-type]
            padding_px=config.crop_padding_px,
            size_pt=(width_pt, height_pt),
            page_pt_per_px=page_pt_per_px,
        )
        if cropped is None:
            page_warnings.append(f"page {page_number} skipped invalid layout box at order {idx}")
            continue
        rect_px, crop_img, origin_pt, crop_bbox_pt = cropped
        score_raw = box.get("score")
        score = float(score_raw) if isinstance(score_raw, (int, float)) else None
        work_items.append(
            _RegionWorkItem(
                ordinal=ordinal_cursor,
                order=len(work_items),
                raw_label=raw_label,
                canonical_label=pr.map_paddle_label(raw_label),
                task=task,
                score=score,
                crop_rect_px=rect_px,
                region_bbox_px=(0.0, 0.0, float(crop_img.size[0]), float(crop_img.size[1])),
                crop_image=crop_img,
                origin_pt=origin_pt,
                pt_per_px=page_pt_per_px,
                crop_bbox_pt=crop_bbox_pt,
            )
        )
        ordinal_cursor += 1

    if not work_items:
        fallback_task = "spotting" if spotting_enabled else "ocr"
        page_warnings.append(
            f"page {page_number} had no actionable layout regions; falling back to whole-page {fallback_task}"
        )
        work_items.append(
            _RegionWorkItem(
                ordinal=ordinal_cursor,
                order=0,
                raw_label="text",
                canonical_label="Text",
                task=fallback_task,
                score=None,
                crop_rect_px=(0, 0, img_w, img_h),
                region_bbox_px=(0.0, 0.0, float(img_w), float(img_h)),
                crop_image=rgb_page,
                origin_pt=(0.0, 0.0),
                pt_per_px=page_pt_per_px,
                crop_bbox_pt=page_bbox_pt,
            )
        )
        ordinal_cursor += 1

    def _read(item: _RegionWorkItem) -> _RegionReading:
        try:
            primary = vllm.recognize(item.crop_image, task=item.task, max_tokens=config.max_output_tokens)
        except (OSError, RuntimeError, TypeError, ValueError, LookupError) as exc:
            return _RegionReading(item, None, error=f"{type(exc).__name__}: {exc}")
        spot_reply: VlmReply | None = None
        if item.task == "table" and config.table_spotting and primary.finish_reason == "stop":
            try:
                spot_reply = vllm.recognize(item.crop_image, task="spotting", max_tokens=config.max_output_tokens)
            except (OSError, RuntimeError, TypeError, ValueError, LookupError) as exc:
                spot_reply = VlmReply(
                    content="",
                    finish_reason=f"spotting_error:{type(exc).__name__}",
                    input_tokens=None,
                    output_tokens=None,
                    seconds=0.0,
                )
        return _RegionReading(item, primary, spot_reply)

    def _run_item(item: _RegionWorkItem) -> list[_RegionReading]:
        whole = _read(item)
        # Decoding is deterministic, so a table that runs into the token limit does so again on a
        # retry. Shorter crops of the same rows change the input and can end normally.
        if item.task != "table" or whole.primary is None or whole.primary.finish_reason != "length":
            return [whole]
        parts = _split_into_bands(item, config.table_bands)
        if not parts:
            return [whole]
        bands: list[_RegionReading] = []
        has_text = False
        for number, part in enumerate(parts, 1):
            band = _read(part)
            bands.append(band)
            reply = band.primary
            if reply is None:
                reason = band.error
            elif reply.finish_reason != "stop":
                reason = f"finish_reason={reply.finish_reason}"
            else:
                _, text, table, warnings = parse_table_output(reply.content, size_pt=size_pt)
                if table is not None:
                    has_text |= bool(text.strip())
                    continue
                reason = warnings[0] if warnings else "invalid table"
            failure = f"band {number}/{len(parts)} failed: {reason}"
            break
        else:
            # A blank band is legitimate, but a set of empty grids must not erase known text.
            if has_text or not parse_table_output(whole.primary.content, size_pt=size_pt)[1].strip():
                return [replace(bands[0], discarded=(whole.primary,)), *bands[1:]]
            failure = f"all {len(parts)} bands were empty"
        spent = tuple(r for band in bands for r in (band.primary, band.spotting) if r is not None)
        return [replace(whole, error=failure, discarded=spent)]

    results_by_order: dict[int, list[_RegionReading]] = {}
    max_workers = max(1, min(config.concurrency, len(work_items)))
    if max_workers == 1:
        for item in work_items:
            results_by_order[item.order] = _run_item(item)
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {pool.submit(_run_item, item): item.order for item in work_items}
            for fut in concurrent.futures.as_completed(futures):
                results_by_order[futures[fut]] = fut.result()

    # A table read in bands takes several crops, so number the crops once all replies are in.
    readings: list[_RegionReading] = []
    for region in work_items:
        region_readings = results_by_order[region.order]
        first = next_crop_ordinal + len(readings)
        if len(region_readings) > 1:
            page_warnings.append(
                f"page {page_number} crops {first}-{first + len(region_readings) - 1} (table) were read in bands "
                "after the whole table was truncated"
            )
        for reading in region_readings:
            number = len(readings)
            readings.append(
                replace(reading, item=replace(reading.item, ordinal=next_crop_ordinal + number, order=number))
            )
    ordinal_cursor = next_crop_ordinal + len(readings)

    crops: list[pr.CropResult] = []
    segments: list[pr.PageSegment] = []
    for reading in readings:
        item, primary, spot_reply = reading.item, reading.primary, reading.spotting
        crop_kind = "page" if item.crop_rect_px == (0, 0, img_w, img_h) else "text"
        if item.canonical_label == "Figure":
            crop_kind = "figure"

        if primary is None:
            reason = f"page {page_number} crop {item.ordinal} ({item.task}) failed: {reading.error}"
            page_complete = False
            page_warnings.append(reason)
            crops.append(
                pr.CropResult(
                    crop=item.ordinal,
                    kind=crop_kind,
                    order=item.order,
                    bbox_pt=item.crop_bbox_pt,
                    ink=None,
                    origin_pt=item.origin_pt,
                    pt_per_px=item.pt_per_px,
                    source_px=item.crop_rect_px,
                    image_px=item.crop_image.size,
                    input_tokens=None,
                    output_tokens=None,
                    seconds=None,
                    stop=None,
                    capped=False,
                    incomplete=reason,
                )
            )
            continue

        capped = primary.finish_reason == "length"
        crop_incompletes: list[str] = []
        if capped:
            crop_incompletes.append(
                f"page {page_number} crop {item.ordinal} ({item.task}) truncated (finish_reason=length)"
                + (f", {reading.error}" if reading.error else "")
            )
        elif primary.finish_reason != "stop":
            crop_incompletes.append(
                f"page {page_number} crop {item.ordinal} ({item.task}) failed (finish_reason={primary.finish_reason})"
            )

        total_in = primary.input_tokens
        total_out = primary.output_tokens
        total_sec = primary.seconds
        for reply in (spot_reply, *reading.discarded):
            if reply is None:
                continue
            if reply.input_tokens is not None:
                total_in = (total_in or 0) + reply.input_tokens
            if reply.output_tokens is not None:
                total_out = (total_out or 0) + reply.output_tokens
            total_sec = round(total_sec + reply.seconds, 4)

        item_segments: list[pr.PageSegment] = []
        if item.task == "spotting":
            segs, spot_warnings, spot_fatal = _segments_from_spotting(
                raw_content=primary.content,
                image_size=item.crop_image.size,
                label=item.canonical_label,
                confidence=item.score,
                crop_ordinal=item.ordinal,
                origin_pt=item.origin_pt,
                pt_per_px=item.pt_per_px,
                size_pt=(width_pt, height_pt),
                fallback_bbox_pt=item.crop_bbox_pt,
                granularity=config.spotting_granularity,
                widen_flat=True,
            )
            page_warnings.extend(spot_warnings)
            if spot_fatal is not None:
                crop_incompletes.append(f"page {page_number} crop {item.ordinal} spotting parse error: {spot_fatal}")
            else:
                item_segments.extend(segs)
        elif item.task == "table":
            spotted_lines: list[SpottedLine] | None = None
            # A partial response cannot establish text uniqueness across the entire table.
            if spot_reply is not None and spot_reply.finish_reason != "stop":
                page_warnings.append(
                    f"page {page_number} crop {item.ordinal} table spotting ignored (finish_reason={spot_reply.finish_reason})"
                )
            elif spot_reply is not None and spot_reply.content:
                parsed_lines, spot_warn, spot_fatal = parse_spotting_output(spot_reply.content, item.crop_image.size)
                page_warnings.extend(spot_warn)
                if spot_fatal is not None or spot_warn:
                    page_warnings.append(
                        f"page {page_number} crop {item.ordinal} table spotting ignored: {spot_fatal or spot_warn[0]}"
                    )
                else:
                    spotted_lines = parsed_lines
            clean_html, text, table_obj, tbl_warnings = parse_table_output(
                primary.content,
                size_pt=(width_pt, height_pt),
                spotted_lines=spotted_lines,
                origin_pt=item.origin_pt,
                pt_per_px=item.pt_per_px,
            )
            page_warnings.extend(tbl_warnings)
            if table_obj is None and _OTSL_TOKEN_RE.search(primary.content):
                crop_incompletes.append(f"page {page_number} crop {item.ordinal} malformed OTSL table")
            if text.strip() or table_obj is not None:
                item_segments.append(
                    pr.build_segment(
                        label="Table",
                        bbox_pt=item.crop_bbox_pt,
                        unit=0,
                        crop=item.ordinal,
                        bbox_px=item.region_bbox_px,
                        text=text,
                        html=clean_html,
                        confidence=item.score,
                        table=table_obj,
                    )
                )
        else:
            cleaned = clean_vlm_text(primary.content)
            if cleaned:
                item_segments.append(
                    pr.build_segment(
                        label=item.canonical_label,
                        bbox_pt=item.crop_bbox_pt,
                        unit=0,
                        crop=item.ordinal,
                        bbox_px=item.region_bbox_px,
                        text=cleaned,
                        confidence=item.score,
                    )
                )

        incomplete_reason = "; ".join(crop_incompletes) if crop_incompletes else None
        if incomplete_reason:
            page_complete = False
            page_warnings.append(incomplete_reason)

        crops.append(
            pr.CropResult(
                crop=item.ordinal,
                kind=crop_kind,
                order=item.order,
                bbox_pt=item.crop_bbox_pt,
                ink=None,
                origin_pt=item.origin_pt,
                pt_per_px=item.pt_per_px,
                source_px=item.crop_rect_px,
                image_px=item.crop_image.size,
                input_tokens=total_in,
                output_tokens=total_out,
                seconds=total_sec,
                stop=primary.finish_reason,
                capped=capped,
                incomplete=incomplete_reason,
            )
        )
        segments.extend(item_segments)

    return (
        pr.PageDraft(
            page=page_number,
            size_pt=(width_pt, height_pt),
            crops=crops,
            segments=segments,
            complete=page_complete,
            warnings=page_warnings,
        ),
        ordinal_cursor,
    )


# ---------------------------------------------------------------------------
# Lazy PDF rendering & document-level driver
# ---------------------------------------------------------------------------


def _short_model_name(model_id: str) -> str:
    return model_id.rsplit("/", 1)[-1].strip() or model_id


def _estimate_render_pixels(size_pt: tuple[float, float], dpi: int) -> tuple[int, int]:
    scale = float(dpi) / 72.0
    w = max(1, math.ceil(size_pt[0] * scale))
    h = max(1, math.ceil(size_pt[1] * scale))
    return w, h


def prepare_pdf(
    *,
    pdf_path: Path,
    out_dir: Path,
    vllm: VllmClient,
    doclayout: DocLayoutClient | None,
    config: PrepConfig,
    model_id: str = DEFAULT_MODEL_ID,
    served_model: str | None = None,
    ocr_revision: str = "",
    layout_model_hint: str = DEFAULT_LAYOUT_MODEL,
    pages_range: tuple[int, int] | None = None,
    local_model_dir: Path | None = None,
    link_pdf: bool = False,
    vllm_info: Mapping[str, Any] | None = None,
    doclayout_info: Mapping[str, Any] | None = None,
    overwrite: bool = False,
    skip_existing: bool = False,
) -> pr.Result | None:
    """Write a v5 parse or return None on a verified cache hit for this exact recipe."""
    import pypdfium2 as pdfium

    pdf_path = Path(pdf_path)
    out_dir = Path(out_dir)
    started_iso = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    t0 = time.monotonic()

    resolved_revision = validate_commit_sha(ocr_revision)
    resolved_served = (served_model or vllm.model or model_id).strip()
    if resolved_served != vllm.model or getattr(vllm, "model_id", model_id) != model_id:
        raise ValueError("vLLM client does not match the requested served model and model ID")

    vl_info = dict(vllm_info) if vllm_info is not None else vllm.probe_server_info()
    vllm_version, verified_root = verify_served_model(
        vl_info,
        served_model=resolved_served,
        model_id=model_id,
    )

    dl_info: dict[str, Any] = {}
    resolved_layout_model = None
    if config.mode != "spotting":
        if doclayout is None:
            raise ValueError(f"mode={config.mode!r} requires a DocLayoutClient")
        dl_info = dict(doclayout_info) if doclayout_info is not None else doclayout.info()
        if dl_info.get("ready") is not True:
            raise RuntimeError("PP-DocLayout service is not ready")
        resolved_layout_model = dl_info.get("model")
        if not layout_model_hint or resolved_layout_model != layout_model_hint:
            raise ValueError(f"PP-DocLayout model {resolved_layout_model!r} differs from requested {layout_model_hint!r}")

    source_sha = pr.sha256_file(pdf_path)
    layout_defaults = dl_info.get("defaults", {})

    model_hashes: dict[str, str] = {}
    if isinstance(dl_info.get("model_files_sha256"), Mapping):
        for key, digest in sorted(dl_info["model_files_sha256"].items()):
            if not isinstance(digest, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", digest):
                raise ValueError(f"Invalid PP-DocLayout SHA-256 for {key}")
            model_hashes[f"layout/{key}"] = str(digest)
    if resolved_layout_model and not model_hashes:
        raise ValueError("PP-DocLayout service reported no model hashes")
    if local_model_dir is not None:
        local_hashes = pr.hash_model_directory(local_model_dir, prefix="vlm")
        if not local_hashes:
            raise ValueError("No matching model files in --local-model-dir")
        model_hashes.update(local_hashes)

    extra_versions: dict[str, str | None] = {
        "vllm": vllm_version,
        "vllm_model_root": verified_root,
    }
    if isinstance(dl_info.get("versions"), Mapping):
        for pkg_name, pkg_ver in dl_info["versions"].items():
            if pkg_ver:
                extra_versions[f"doclayout_{pkg_name}"] = str(pkg_ver)
    container_image = os.environ.get("PADDLEOCR_VL_VLLM_IMAGE", "").strip()
    if container_image:
        extra_versions["vllm_image"] = container_image

    versions = pr.collect_versions(("requests", "pypdfium2", "pillow", "pydantic"), extra=extra_versions)

    recipe = pr.build_recipe(
        transcriber="paddleocr_vl",
        source_sha256=source_sha,
        model=_short_model_name(model_id),
        repo=model_id,
        dpi=config.dpi,
        layout_model=resolved_layout_model,
        cut="pp_doclayout" if config.mode != "spotting" else "none",
        page_source="pdf",
        pages_requested=pages_range,
        ocr_revision=resolved_revision,
        config={
            "mode": config.mode,
            "spotting": config.mode in ("layout-spotting", "spotting"),
            "spotting_granularity": config.spotting_granularity,
            "table_spotting": bool(config.table_spotting),
            "dpi": config.dpi,
            "temperature": 0.0,
            "top_p": 1.0,
            "max_completion_tokens": config.max_output_tokens,
            "repetition_penalty": config.repetition_penalty,
            "min_pixels": config.min_pixels,
            "max_pixels": config.max_pixels,
            "spotting_max_pixels": config.spotting_max_pixels,
            "crop_padding_px": config.crop_padding_px,
            "layout_nms": bool(config.layout_nms),
            "layout_threshold": config.layout_threshold,
            "layout_unclip_ratio": (
                config.layout_unclip_ratio if config.layout_unclip_ratio is not None
                else layout_defaults.get("layout_unclip_ratio")
            ),
            "layout_merge_bboxes_mode": (
                config.layout_merge_bboxes_mode if config.layout_merge_bboxes_mode is not None
                else layout_defaults.get("layout_merge_bboxes_mode")
            ),
            "ocr_figures": bool(config.ocr_figures),
            "spotting_min_dim": config.spotting_min_dim,
            "table_bands": config.table_bands,
            "skip_special_tokens_structured": False,
        },
        models={
            "vlm": {
                "model_id": model_id,
                "served_model": resolved_served,
                "root": verified_root,
                "revision": resolved_revision,
                "backend": "vllm",
            },
            "layout": (
                {
                    "model_id": resolved_layout_model,
                    "device": dl_info.get("device"),
                    "engine": dl_info.get("engine"),
                    "cpu_threads": dl_info.get("cpu_threads"),
                }
                if resolved_layout_model is not None
                else None
            ),
        },
        model_hashes=model_hashes,
        versions=versions,
        text_rules=TEXT_RULES_VERSION,
        max_output_tokens=config.max_output_tokens,
    )

    if _check_output_guard(out_dir, overwrite=overwrite, skip_existing=skip_existing, recipe=recipe) == "skip":
        return None

    page_drafts: list[pr.PageDraft] = []
    next_ordinal = 1
    scale = float(config.dpi) / 72.0

    doc = pdfium.PdfDocument(str(pdf_path))
    try:
        total_pages = len(doc)
        if total_pages < 1:
            raise ValueError(f"PDF has no pages: {pdf_path}")
        if pages_range is None:
            start_page, end_page = 1, total_pages
        else:
            start_page, end_page = pages_range
            if start_page < 1 or end_page > total_pages or start_page > end_page:
                raise ValueError(f"requested page range {pages_range} outside 1..{total_pages}")

        for page_num in range(start_page, end_page + 1):
            size_pt = (612.0, 792.0)
            pil_img: Image.Image | None = None
            page = None
            bitmap = None
            try:
                page = doc[page_num - 1]
                size_pt = (float(page.get_width()), float(page.get_height()))
                est_w, est_h = _estimate_render_pixels(size_pt, config.dpi)
                if est_w * est_h > MAX_RENDER_PIXELS:
                    reason = (
                        f"page {page_num} would render at {est_w} x {est_h} px at {config.dpi} dpi, "
                        f"exceeding MAX_RENDER_PIXELS ({MAX_RENDER_PIXELS})"
                    )
                    page_drafts.append(
                        pr.make_failed_page(
                            page=page_num,
                            size_pt=size_pt,
                            reason=reason,
                            crop_ordinal=next_ordinal,
                        )
                    )
                    next_ordinal += 1
                    continue
                bitmap = page.render(scale=scale)
                pil_img = bitmap.to_pil().convert("RGB")
            except Exception as exc:  # noqa: BLE001 - isolate PDF renderer failures per page
                reason = f"page {page_num} render failed: {type(exc).__name__}: {exc}"
                page_drafts.append(
                    pr.make_failed_page(
                        page=page_num,
                        size_pt=size_pt,
                        reason=reason,
                        crop_ordinal=next_ordinal,
                    )
                )
                next_ordinal += 1
                continue
            finally:
                if bitmap is not None:
                    bitmap.close()
                if page is not None:
                    page.close()

            try:
                draft, next_ordinal = process_page_image(
                    page_number=page_num,
                    page_image=pil_img,
                    size_pt=size_pt,
                    vllm=vllm,
                    doclayout=doclayout,
                    config=config,
                    next_crop_ordinal=next_ordinal,
                )
                page_drafts.append(draft)
            except Exception as exc:  # noqa: BLE001 - failed pages stay in the manifest
                page_drafts.append(
                    pr.make_failed_page(
                        page=page_num,
                        size_pt=size_pt,
                        reason=f"page {page_num} recognition failed: {type(exc).__name__}: {exc}",
                        crop_ordinal=next_ordinal,
                        image_px=pil_img.size,
                    )
                )
                next_ordinal += 1
            finally:
                pil_img.close()
    finally:
        doc.close()

    elapsed = round(time.monotonic() - t0, 4)
    return pr.write_parse_directory(
        out_dir,
        source_pdf=pdf_path,
        pages=page_drafts,
        recipe=recipe,
        source_name="input.pdf",
        page_count=total_pages,
        effective={
            "max_size": None,
            "scale": scale,
            "mode": config.mode,
            "served_model": resolved_served,
            "layout_model": resolved_layout_model,
        },
        started=started_iso,
        seconds=elapsed,
        link_pdf=link_pdf,
    )


# ---------------------------------------------------------------------------
# Batch discovery & CLI
# ---------------------------------------------------------------------------


def _parse_pages_arg(raw: str | None) -> tuple[int, int] | None:
    if not raw:
        return None
    parts = raw.split(":", 1)
    if len(parts) == 1:
        num = int(parts[0])
        return (num, num)
    return (int(parts[0]), int(parts[1]))


def discover_batch_cases(
    *,
    corpus_dir: Path | None,
    manifest_path: Path | None,
) -> list[tuple[str, Path]]:
    """Discover `(case_id, pdf_path)` pairs from a manifest JSON or ExtractBench corpus directory."""
    if manifest_path is not None:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
        entries: Sequence[Any]
        if isinstance(raw, list):
            entries = raw
        elif isinstance(raw, dict):
            entries = raw.get("cases") or raw.get("documents") or raw.get("items") or []
        else:
            raise ValueError(f"unsupported manifest structure in {manifest_path}")

        base_dir = corpus_dir or manifest_path.parent
        cases: list[tuple[str, Path]] = []
        for entry in entries:
            if isinstance(entry, str):
                p = Path(entry)
                if not p.is_absolute():
                    p = base_dir / p
                cases.append((p.parent.name if p.name == "input.pdf" else p.stem, p))
            elif isinstance(entry, Mapping):
                case_id = str(entry.get("case_id") or entry.get("case") or entry.get("id") or entry.get("doc_id") or "").strip()
                pdf_rel = entry.get("pdf") or entry.get("pdf_path") or entry.get("path")
                if pdf_rel:
                    p = Path(str(pdf_rel))
                    if not p.is_absolute():
                        p = base_dir / p
                elif case_id and corpus_dir is not None:
                    sub = corpus_dir / case_id
                    pdfs = sorted(sub.glob("*.pdf")) if sub.is_dir() else []
                    # Missing files fail in the per-case handler, leaving later cases runnable.
                    p = sub / "input.pdf"
                    if not p.is_file() and pdfs:
                        p = pdfs[0]
                else:
                    raise ValueError(f"manifest entry missing pdf/case_id: {entry!r}")
                cases.append((case_id or (p.parent.name if p.name == "input.pdf" else p.stem), p))
            else:
                raise TypeError("manifest entries must be PDF paths or case objects")
        return cases

    if corpus_dir is None:
        raise ValueError("either --pdf or --corpus-dir/--manifest is required")

    corpus_dir = Path(corpus_dir)
    cases = []
    direct_pdfs = sorted(corpus_dir.glob("*.pdf"))
    if direct_pdfs:
        for pdf in direct_pdfs:
            cases.append((pdf.stem, pdf))
        return cases

    for child in sorted(corpus_dir.iterdir()):
        if not child.is_dir():
            continue
        pdfs = sorted(child.glob("*.pdf"))
        if not pdfs:
            continue
        chosen = next((p for p in pdfs if p.name == "input.pdf"), pdfs[0])
        cases.append((child.name, chosen))
    return cases


def _check_output_guard(
    dest: Path,
    *,
    overwrite: bool,
    skip_existing: bool,
    recipe: Mapping[str, Any],
) -> Literal["run", "skip"]:
    """Enforce overwrite/skip-existing safety on `dest` before preparing a PDF."""
    if not dest.exists() or not any(dest.iterdir()):
        return "run"
    if skip_existing:
        ok, reason = pr.validate_existing_parse_dir(
            dest,
            expected_source_sha256=recipe["source_sha256"],
            expected_transcriber="paddleocr_vl",
            expected_recipe=recipe,
            require_complete=True,
        )
        if ok:
            return "skip"
        if overwrite:
            return "run"
        raise FileExistsError(
            f"Output directory {dest} exists but failed RESULT_VERSION=5 validation ({reason}); "
            "pass --overwrite to replace it"
        )
    if overwrite:
        return "run"
    raise FileExistsError(
        f"Output directory {dest} is non-empty; pass --overwrite or --skip-existing"
    )


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Prepare PDFs into RESULT_VERSION=5 parse directories using PaddleOCR-VL + isolated PP-DocLayout."
    )
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--pdf", type=Path, help="Single input PDF path.")
    src.add_argument("--corpus-dir", type=Path, help="Directory of PDFs or <case_id>/*.pdf subdirectories.")

    parser.add_argument("--manifest", type=Path, default=None, help="Optional JSON manifest selecting cases.")
    parser.add_argument("--out-dir", type=Path, default=None, help="Output parse directory for --pdf mode.")
    parser.add_argument("--out-root", type=Path, default=None, help="Output root directory for batch mode.")

    parser.add_argument("--vllm-url", default=os.environ.get("PADDLEOCR_VL_URL", DEFAULT_VLLM_URL))
    parser.add_argument("--doclayout-url", default=os.environ.get("PADDLE_DOCLAYOUT_URL", DEFAULT_DOCLAYOUT_URL))
    parser.add_argument("--api-key", default=os.environ.get("PADDLEOCR_VL_API_KEY", "EMPTY"))
    parser.add_argument("--model", default=os.environ.get("PADDLEOCR_VL_MODEL", DEFAULT_MODEL_ID))
    parser.add_argument("--served-model", default=os.environ.get("PADDLEOCR_VL_SERVED_NAME", ""))
    parser.add_argument(
        "--ocr-revision",
        default=os.environ.get("PADDLEOCR_VL_REVISION", ""),
        help="Required pinned 40-char HF commit SHA recorded in recipe.ocr_revision.",
    )
    parser.add_argument("--layout-model", default=os.environ.get("PADDLE_DOCLAYOUT_MODEL", DEFAULT_LAYOUT_MODEL))
    parser.add_argument("--local-model-dir", type=Path, default=None, help="Optional local weights dir to SHA-256.")

    parser.add_argument("--dpi", type=int, default=DEFAULT_DPI)
    parser.add_argument(
        "--mode",
        choices=("layout", "layout-spotting", "spotting"),
        default="layout",
        help="layout: PP-DocLayout + per-region OCR/Table; layout-spotting: PP-DocLayout + per-region Spotting; spotting: full-page Spotting.",
    )
    parser.add_argument(
        "--spotting",
        action="store_true",
        help="Enable Spotting mode (promotes --mode layout to layout-spotting).",
    )
    parser.add_argument(
        "--spotting-granularity",
        choices=("line", "segment"),
        default="line",
        help="line: one PageSegment per spotted line; segment: one region segment with boxes_pt.",
    )
    parser.add_argument(
        "--table-spotting",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Run secondary Spotting on table crops to populate unambiguous TableCell.bbox_pt (defaults on for layout-spotting).",
    )
    parser.add_argument(
        "--spotting-min-dim",
        type=int,
        default=0,
        help="Optional minimum short-side pixel dimension for full-page spotting (0 disables upscaling).",
    )
    parser.add_argument("--ocr-figures", action="store_true", help="Send figure/image regions to OCR instead of skipping.")
    parser.add_argument("--crop-padding-px", type=int, default=0)
    parser.add_argument("--no-layout-nms", action="store_true")
    parser.add_argument(
        "--layout-threshold",
        type=float,
        default=DEFAULT_LAYOUT_THRESHOLD,
        help="Minimum detection score of a layout region.",
    )
    parser.add_argument(
        "--table-bands",
        type=int,
        default=DEFAULT_TABLE_BANDS,
        help="Bands for rereading a table that reached the output token limit (0 disables the reread).",
    )
    parser.add_argument("--layout-unclip-ratio", type=float, default=None)
    parser.add_argument("--layout-merge-bboxes-mode", default=None)

    parser.add_argument("--concurrency", type=int, default=DEFAULT_CONCURRENCY)
    parser.add_argument("--max-output-tokens", type=int, default=DEFAULT_MAX_OUTPUT_TOKENS)
    parser.add_argument("--repetition-penalty", type=float, default=DEFAULT_REPETITION_PENALTY)
    parser.add_argument("--min-pixels", type=int, default=DEFAULT_MIN_PIXELS)
    parser.add_argument("--max-pixels", type=int, default=DEFAULT_MAX_PIXELS)
    parser.add_argument("--spotting-max-pixels", type=int, default=DEFAULT_SPOTTING_MAX_PIXELS)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    parser.add_argument("--retries", type=int, default=DEFAULT_RETRIES)
    parser.add_argument("--pages", default=None, help="Optional 1-based inclusive page range, e.g. 1:5.")
    parser.add_argument("--link-pdf", action="store_true", help="Hardlink input.pdf instead of copying.")
    parser.add_argument("--overwrite", action="store_true", help="Allow overwriting non-empty output directories.")
    parser.add_argument(
        "--skip-existing",
        action="store_true",
        help="Skip verified, complete RESULT_VERSION=5 parses matching the requested source and recipe.",
    )
    parser.add_argument("--fail-fast", action="store_true", help="Abort batch immediately on first error/incomplete PDF.")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    mode: Literal["layout", "layout-spotting", "spotting"] = args.mode
    if args.spotting and mode == "layout":
        mode = "layout-spotting"
    table_spotting = (mode == "layout-spotting") if args.table_spotting is None else bool(args.table_spotting)

    resolved_revision = validate_commit_sha(args.ocr_revision)

    config = PrepConfig(
        mode=mode,
        spotting_granularity=args.spotting_granularity,
        table_spotting=table_spotting,
        dpi=args.dpi,
        max_output_tokens=args.max_output_tokens,
        repetition_penalty=args.repetition_penalty,
        min_pixels=args.min_pixels,
        max_pixels=args.max_pixels,
        spotting_max_pixels=args.spotting_max_pixels,
        concurrency=max(1, args.concurrency),
        crop_padding_px=max(0, args.crop_padding_px),
        layout_nms=not args.no_layout_nms,
        layout_threshold=args.layout_threshold,
        layout_unclip_ratio=args.layout_unclip_ratio,
        layout_merge_bboxes_mode=args.layout_merge_bboxes_mode,
        ocr_figures=bool(args.ocr_figures),
        spotting_min_dim=max(0, int(args.spotting_min_dim)),
        table_bands=max(0, args.table_bands),
    )

    served_model = args.served_model.strip() or args.model
    vllm = VllmClient(
        args.vllm_url,
        model=served_model,
        model_id=args.model,
        api_key=args.api_key,
        max_tokens=config.max_output_tokens,
        repetition_penalty=config.repetition_penalty,
        min_pixels=config.min_pixels,
        max_pixels=config.max_pixels,
        spotting_max_pixels=config.spotting_max_pixels,
        timeout=args.timeout,
        retries=args.retries,
    )
    doclayout = (
        DocLayoutClient(args.doclayout_url, timeout=args.timeout, retries=args.retries)
        if mode != "spotting"
        else None
    )

    vllm_info = vllm.probe_server_info()
    verify_served_model(vllm_info, served_model=served_model, model_id=args.model)

    doclayout_info: dict[str, Any] = {}
    if doclayout is not None:
        doclayout_info = doclayout.info()
        if doclayout_info.get("ready") is not True:
            raise RuntimeError("PP-DocLayout service is not ready")

    pages_range = _parse_pages_arg(args.pages)

    def prepare(pdf: Path, dest: Path) -> pr.Result | None:
        return prepare_pdf(
            pdf_path=pdf,
            out_dir=dest,
            vllm=vllm,
            doclayout=doclayout,
            config=config,
            model_id=args.model,
            served_model=served_model,
            ocr_revision=resolved_revision,
            layout_model_hint=args.layout_model,
            pages_range=pages_range,
            local_model_dir=args.local_model_dir,
            link_pdf=args.link_pdf,
            vllm_info=vllm_info,
            doclayout_info=doclayout_info,
            overwrite=args.overwrite,
            skip_existing=args.skip_existing,
        )

    if args.pdf is not None:
        if args.out_dir is None:
            raise SystemExit("--out-dir is required with --pdf")
        manifest = prepare(args.pdf, args.out_dir)
        if manifest is None:
            print(json.dumps({"out_dir": str(args.out_dir), "status": "skipped_existing"}, ensure_ascii=False))
            return 0
        print(
            json.dumps(
                {
                    "out_dir": str(args.out_dir),
                    "status": manifest.status,
                    "pages": manifest.page_count,
                    "seconds": manifest.seconds,
                    "digest": manifest.digest,
                    "incomplete": manifest.incomplete,
                },
                ensure_ascii=False,
            )
        )
        return 0 if manifest.status == "success" else 1

    if args.out_root is None:
        raise SystemExit("--out-root is required with --corpus-dir")

    cases = discover_batch_cases(corpus_dir=args.corpus_dir, manifest_path=args.manifest)
    if not cases:
        raise SystemExit(f"No PDFs found in {args.corpus_dir}")

    pr.validate_batch_outputs((case, args.out_root / case) for case, _ in cases)

    args.out_root.mkdir(parents=True, exist_ok=True)
    summary_rows: list[dict[str, Any]] = []
    any_failed = False
    t_batch = time.monotonic()

    for case_id, pdf_path in cases:
        dest = args.out_root / case_id
        try:
            manifest = prepare(pdf_path, dest)
            if manifest is None:
                row: dict[str, Any] = {"case_id": case_id, "status": "skipped_existing"}
                summary_rows.append(row)
                print(json.dumps(row, ensure_ascii=False), flush=True)
                continue

            incomplete_pages = sorted(n for n, entry in manifest.pages.items() if not entry.complete)
            row = {
                "case_id": case_id,
                "status": manifest.status,
                "pages": manifest.page_count,
                "incomplete_pages": incomplete_pages,
                "prep_s": manifest.seconds,
                "digest": manifest.digest,
                "incomplete": manifest.incomplete,
            }
            summary_rows.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            if manifest.status != "success":
                any_failed = True
                if args.fail_fast:
                    break
        except Exception as exc:  # noqa: BLE001 - keep failed cases in the batch denominator
            any_failed = True
            row = {
                "case_id": case_id,
                "status": "error",
                "error": f"{type(exc).__name__}: {exc}",
            }
            summary_rows.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            if args.fail_fast:
                break

    summary = {
        "transcriber": "paddleocr_vl",
        "model": args.model,
        "served_model": served_model,
        "ocr_revision": resolved_revision,
        "layout_model": doclayout_info.get("model") if mode != "spotting" else None,
        "mode": mode,
        "dpi": config.dpi,
        "total_cases": len(cases),
        "processed_cases": len(summary_rows),
        "complete_cases": sum(1 for r in summary_rows if r["status"] in ("success", "skipped_existing")),
        "failed_cases": sum(1 for r in summary_rows if r["status"] not in ("success", "skipped_existing")),
        "total_prep_s": round(time.monotonic() - t_batch, 4),
        "cases": summary_rows,
    }
    with pr.publish(args.out_root / "prep_summary.json") as part:
        part.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 1 if any_failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
