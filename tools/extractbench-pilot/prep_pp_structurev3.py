"""CLI adapter converting PDFs at 250 dpi via PaddleOCR 3.x `PPStructureV3` into canonical RESULT_VERSION = 5 parse directories.

Supports single-PDF, batch-directory, and manifest-list execution while isolating all PaddleOCR /
PaddleX / pypdfium2 runtime imports to execution time so transformation helpers can be unit-tested
in standard Python environments without Paddle installed.
"""
from __future__ import annotations

import argparse
import inspect
import json
import math
import os
import sys
import time
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import paddle_result as pr

TRANSCRIBER_NAME = "pp_structurev3"
MODEL_NAME = "PP-StructureV3"
REPO_ID = "PaddlePaddle/PP-StructureV3"
DEFAULT_LAYOUT_MODEL = "PP-DocLayout_plus-L"
DEFAULT_LANG = "en"
DEFAULT_DEVICE = "gpu:0"
TEXT_RULES_VERSION = 2  # Reject unproven page transforms and mismatched or off-page evidence boxes.
MAX_RENDER_PIXELS = 178_956_970  # matches kei_exp.pages.MAX_RENDER_PIXELS

# Process-local memoization cache for scoped model-directory hashing:
# key = (resolved_cache_dir_str, frozenset_of_active_model_keys_or_None)
_MODEL_HASH_CACHE: dict[tuple[str, frozenset[str] | None], tuple[dict[str, str], dict[str, Any]]] = {}


@dataclass(frozen=True)
class PPStructureConfig:
    dpi: int = pr.DEFAULT_DPI
    device: str = DEFAULT_DEVICE
    lang: str = DEFAULT_LANG
    layout_model: str = DEFAULT_LAYOUT_MODEL
    use_doc_orientation_classify: bool = False
    use_doc_unwarping: bool = False
    use_textline_orientation: bool = False
    use_table_recognition: bool = True
    use_formula_recognition: bool = True
    use_chart_recognition: bool = False
    use_seal_recognition: bool = False
    ocr_revision: str = ""
    model_cache_dir: Path | None = None
    cpu_threads: int | None = None
    text_det_limit_side_len: int | None = None
    text_det_limit_type: str | None = None

    def __post_init__(self) -> None:
        if type(self.dpi) is not int or self.dpi <= 0:
            raise ValueError(f"dpi must be a positive int, got {self.dpi!r}")
        if self.cpu_threads is not None and (type(self.cpu_threads) is not int or self.cpu_threads < 1):
            raise ValueError(f"cpu_threads must be a positive int or None, got {self.cpu_threads!r}")
        if self.text_det_limit_side_len is not None and (
            type(self.text_det_limit_side_len) is not int or self.text_det_limit_side_len <= 0
        ):
            raise ValueError(
                f"text_det_limit_side_len must be a positive int or None, got {self.text_det_limit_side_len!r}"
            )
        if self.text_det_limit_type is not None and self.text_det_limit_type not in ("min", "max"):
            raise ValueError(
                f"text_det_limit_type must be 'min', 'max', or None, got {self.text_det_limit_type!r}"
            )
        if self.use_doc_orientation_classify:
            raise ValueError(
                "use_doc_orientation_classify=True is forbidden: PaddleX returns boxes in the rotated "
                "frame without an inverse coordinate mapping onto the PDF page"
            )
        if self.use_doc_unwarping:
            raise ValueError(
                "use_doc_unwarping=True is forbidden: PaddleX returns boxes in the unwarped frame "
                "without an inverse coordinate mapping onto the PDF page"
            )

    @property
    def effective_cpu_threads(self) -> int | None:
        """Default to 1 CPU thread when device is CPU to avoid ARM64 OpenBLAS multi-thread SIGSEGV."""
        if self.cpu_threads is not None:
            return self.cpu_threads
        if self.device.strip().lower().startswith("cpu"):
            return 1
        return None

    @property
    def effective_text_det_limit_side_len(self) -> int | None:
        """Default to 960 on CPU so 250 dpi pages do not run unscaled 5.8MP det inference and OOM."""
        if self.text_det_limit_side_len is not None:
            return self.text_det_limit_side_len
        if self.device.strip().lower().startswith("cpu"):
            return 960
        return None

    @property
    def effective_text_det_limit_type(self) -> str | None:
        """Default to 'max' on CPU (matching PaddleOCR TextDetection's default) to bound det memory."""
        if self.text_det_limit_type is not None:
            return self.text_det_limit_type
        if self.device.strip().lower().startswith("cpu"):
            return "max"
        return None

    def to_recipe_config(self) -> dict[str, Any]:
        cfg: dict[str, Any] = {
            "dpi": self.dpi,
            "device": self.device,
            "lang": self.lang,
            "layout_detection_model_name": self.layout_model,
            "use_doc_orientation_classify": False,
            "use_doc_unwarping": False,
            "use_textline_orientation": self.use_textline_orientation,
            "use_table_recognition": self.use_table_recognition,
            "use_formula_recognition": self.use_formula_recognition,
            "use_chart_recognition": self.use_chart_recognition,
            "use_seal_recognition": self.use_seal_recognition,
        }
        if self.effective_cpu_threads is not None:
            cfg["cpu_threads"] = self.effective_cpu_threads
        if self.effective_text_det_limit_side_len is not None:
            cfg["text_det_limit_side_len"] = self.effective_text_det_limit_side_len
        if self.effective_text_det_limit_type is not None:
            cfg["text_det_limit_type"] = self.effective_text_det_limit_type
        return cfg


# ---------------------------------------------------------------------------
# Pure transformation helpers (zero Paddle runtime imports)
# ---------------------------------------------------------------------------


def _as_sequence(value: Any) -> list[Any]:
    """Safely convert None, Python sequences, or numpy ndarrays into a Python list without array truthiness."""
    if value is None:
        return []
    if hasattr(value, "tolist"):
        converted = value.tolist()
        if isinstance(converted, (list, tuple)):
            return list(converted)
        return [converted]
    if isinstance(value, (list, tuple)):
        return list(value)
    return list(value)


def _field(obj: Any, *names: str, default: Any = None) -> Any:
    """Read the first present key/attribute from a dict or PaddleX object."""
    if isinstance(obj, Mapping):
        for name in names:
            if name in obj and obj[name] is not None:
                return obj[name]
        return default
    for name in names:
        if hasattr(obj, name):
            val = getattr(obj, name)
            if val is not None:
                return val
    return default


def extract_result_payload(raw_result: Any) -> dict[str, Any]:
    """Normalize a PaddleOCR 3.x `PPStructureV3` page result object or dict into a plain dict."""
    if raw_result is None:
        return {}
    if isinstance(raw_result, Mapping):
        inner = raw_result.get("res")
        if isinstance(inner, Mapping):
            return dict(inner)
        return dict(raw_result)

    json_attr = getattr(raw_result, "json", None)
    if callable(json_attr):
        try:
            json_attr = json_attr()
        except (AttributeError, TypeError, ValueError):
            json_attr = None
    if isinstance(json_attr, Mapping):
        inner = json_attr.get("res")
        if isinstance(inner, Mapping):
            return dict(inner)
        return dict(json_attr)

    payload: dict[str, Any] = {}
    for key in (
        "parsing_res_list",
        "table_res_list",
        "overall_ocr_res",
        "layout_det_res",
        "doc_preprocessor_res",
        "markdown",
    ):
        val = getattr(raw_result, key, None)
        if val is None and hasattr(raw_result, "__getitem__"):
            try:
                val = raw_result[key]
            except (LookupError, TypeError):
                val = None
        if val is not None:
            payload[key] = val
    return payload


def _bbox_iou(box_a: tuple[float, float, float, float], box_b: tuple[float, float, float, float]) -> float:
    x0 = max(box_a[0], box_b[0])
    y0 = max(box_a[1], box_b[1])
    x1 = min(box_a[2], box_b[2])
    y1 = min(box_a[3], box_b[3])
    if x1 <= x0 or y1 <= y0:
        return 0.0
    inter = (x1 - x0) * (y1 - y0)
    area_a = max(0.0, box_a[2] - box_a[0]) * max(0.0, box_a[3] - box_a[1])
    area_b = max(0.0, box_b[2] - box_b[0]) * max(0.0, box_b[3] - box_b[1])
    union = area_a + area_b - inter
    return (inter / union) if union > 0.0 else 0.0


def _bbox_containment(inner: tuple[float, float, float, float], outer: tuple[float, float, float, float]) -> float:
    x0 = max(inner[0], outer[0])
    y0 = max(inner[1], outer[1])
    x1 = min(inner[2], outer[2])
    y1 = min(inner[3], outer[3])
    if x1 <= x0 or y1 <= y0:
        return 0.0
    inter = (x1 - x0) * (y1 - y0)
    area_inner = max(0.0, inner[2] - inner[0]) * max(0.0, inner[3] - inner[1])
    return (inter / area_inner) if area_inner > 0.0 else 0.0


def _table_res_bbox_px(table_res: Mapping[str, Any]) -> tuple[float, float, float, float] | None:
    for key in ("table_bbox", "bbox", "block_bbox"):
        box = pr.normalize_pixel_box(table_res.get(key))
        if box is not None:
            return box
    raw_cells = _as_sequence(table_res.get("cell_box_list"))
    if not raw_cells:
        return None
    boxes = [b for item in raw_cells if (b := pr.normalize_pixel_box(item)) is not None]
    if not boxes:
        return None
    return (
        min(b[0] for b in boxes),
        min(b[1] for b in boxes),
        max(b[2] for b in boxes),
        max(b[3] for b in boxes),
    )


def match_table_result(
    *,
    block_bbox_px: tuple[float, float, float, float] | None,
    block_content: str,
    table_res_list: Sequence[Mapping[str, Any]],
    used_indices: set[int],
) -> tuple[int | None, Mapping[str, Any] | None]:
    """Match a `table` layout block to its `table_res_list` entry via HTML identity or spatial overlap."""
    block_html = pr.extract_table_html(block_content) if block_content else ""
    if block_html:
        for idx, t_res in enumerate(table_res_list):
            if idx in used_indices:
                continue
            pred_html = str(_field(t_res, "pred_html", "html", default="") or "")
            if pred_html and pr.extract_table_html(pred_html) == block_html:
                return idx, t_res

    if block_bbox_px is not None:
        best_idx: int | None = None
        best_score = 0.0
        for idx, t_res in enumerate(table_res_list):
            if idx in used_indices:
                continue
            t_box = _table_res_bbox_px(t_res)
            if t_box is None:
                continue
            score = max(_bbox_iou(block_bbox_px, t_box), 0.8 * _bbox_containment(t_box, block_bbox_px))
            if score > best_score:
                best_score = score
                best_idx = idx
        if best_idx is not None and best_score >= 0.25:
            return best_idx, table_res_list[best_idx]

    return None, None


def _extract_overall_ocr_segments(
    overall_ocr: Any,
    *,
    size_pt: tuple[float, float],
    dpi: int,
    pt_per_px: tuple[float, float],
    crop_ordinal: int,
) -> list[pr.PageSegment]:
    """Fallback projection when `parsing_res_list` is empty but `overall_ocr_res` has line detections."""
    if not isinstance(overall_ocr, Mapping):
        return []
    texts = _as_sequence(overall_ocr.get("rec_texts"))
    scores = _as_sequence(overall_ocr.get("rec_scores"))
    # Recognition can discard detections. Never index a longer detection list by a recognition index.
    boxes = []
    for key in ("rec_boxes", "rec_polys", "dt_polys"):
        candidates = _as_sequence(overall_ocr.get(key))
        if len(candidates) == len(texts):
            boxes = candidates
            break

    segments: list[pr.PageSegment] = []
    for idx, raw_text in enumerate(texts):
        text_str = str(raw_text or "").strip()
        if not text_str:
            continue
        raw_box = boxes[idx] if idx < len(boxes) else None
        bbox_px = pr.normalize_pixel_box(raw_box)
        bbox_pt = (
            pr.pixel_box_to_points(bbox_px, size_pt=size_pt, dpi=dpi, pt_per_px=pt_per_px, clamp=True)
            if bbox_px is not None
            else None
        )
        conf = scores[idx] if idx < len(scores) else None
        if bbox_px is not None and bbox_pt is not None:
            segments.append(
                pr.build_segment(
                    label="Text",
                    bbox_px=bbox_px,
                    bbox_pt=bbox_pt,
                    text=text_str,
                    confidence=conf,
                    crop=crop_ordinal,
                )
            )
        else:
            segments.append(
                pr.build_segment(
                    label="Text",
                    bbox_px=None,
                    bbox_pt=(0.0, 0.0, size_pt[0], size_pt[1]),
                    text=text_str,
                    confidence=conf,
                    crop=crop_ordinal,
                )
            )
    return segments


def _detect_uninverted_preprocessor_transform(payload: Mapping[str, Any]) -> str | None:
    """Return a fail-closed reason if PaddleX applied page rotation or unwarping without inverse mapping."""
    pre = payload.get("doc_preprocessor_res")
    if not isinstance(pre, Mapping):
        return None
    angle = pre.get("angle")
    if angle is not None:
        try:
            angle_val = float(angle)
        except (TypeError, ValueError):
            return f"unrecognized doc_preprocessor_res.angle={angle!r}"
        if not math.isfinite(angle_val):
            return f"non-finite doc_preprocessor_res.angle={angle!r}"
        # PaddleX 3.x emits angle=-1 as its sentinel when doc orientation classification is disabled.
        if angle_val != -1.0 and angle_val % 360 != 0:
            return f"doc_preprocessor_res applied rotation angle={angle_val:g} without inverse coordinate mapping"
    settings = pre.get("model_settings")
    if pre.get("use_doc_unwarping") is True or pre.get("unwarped") is True or (
        isinstance(settings, Mapping) and settings.get("use_doc_unwarping") is True
    ):
        return "doc_preprocessor_res applied unwarping without inverse coordinate mapping"
    return None


def convert_page_payload(
    raw_result: Any,
    *,
    page: int,
    size_pt: tuple[float, float],
    image_px: tuple[int, int],
    dpi: int = pr.DEFAULT_DPI,
    seconds: float | None = None,
    crop_ordinal: int | None = None,
) -> pr.PageDraft:
    """Transform one `PPStructureV3` page payload into a canonical `PageDraft`."""
    width_pt, height_pt = float(size_pt[0]), float(size_pt[1])
    img_w, img_h = int(image_px[0]), int(image_px[1])
    pt_per_px = pr.pdfium_pt_per_px((width_pt, height_pt), (img_w, img_h))
    ordinal = page if crop_ordinal is None else crop_ordinal

    payload = extract_result_payload(raw_result)
    # A blank page has an explicit empty block or recognition list. An error response
    # or unrecognized result shape must never become a successful blank page.
    overall_ocr = payload.get("overall_ocr_res")
    texts = overall_ocr.get("rec_texts") if isinstance(overall_ocr, Mapping) else None
    has_ocr = isinstance(texts, (list, tuple)) or hasattr(texts, "tolist")
    blocks = payload.get("parsing_res_list")
    if payload.get("error") or not (isinstance(blocks, (list, tuple)) or (blocks is None and has_ocr)):
        return pr.make_failed_page(
            page=page,
            size_pt=(width_pt, height_pt),
            reason=f"page {page}: missing or failed PP-StructureV3 result",
            crop_ordinal=ordinal,
            image_px=(img_w, img_h),
            seconds=seconds,
        )

    # Fail closed if an unexpected rotation or unwarping transform was applied upstream.
    transform_err = _detect_uninverted_preprocessor_transform(payload)
    if transform_err is not None:
        return pr.make_failed_page(
            page=page,
            size_pt=(width_pt, height_pt),
            reason=f"page {page}: {transform_err}",
            crop_ordinal=ordinal,
            image_px=(img_w, img_h),
            seconds=round(float(seconds), 4) if seconds is not None else None,
        )

    parsing_res = _as_sequence(payload.get("parsing_res_list"))
    raw_tables = _as_sequence(payload.get("table_res_list"))
    table_res_list: list[Mapping[str, Any]] = [
        t if isinstance(t, Mapping) else extract_result_payload(t) for t in raw_tables
    ]

    warnings: list[str] = []
    segments: list[pr.PageSegment] = []
    used_tables: set[int] = set()

    for block_idx, block in enumerate(parsing_res):
        raw_label = _field(block, "block_label", "label", "type", default="text")
        label = pr.map_paddle_label(str(raw_label))
        raw_content = _field(block, "block_content", "content", "text", default="")
        content = "" if raw_content is None else str(raw_content)
        raw_bbox = _field(block, "block_bbox", "bbox", "coordinate")
        bbox_px = pr.normalize_pixel_box(raw_bbox)
        bbox_pt = (
            pr.pixel_box_to_points(bbox_px, size_pt=(width_pt, height_pt), dpi=dpi, pt_per_px=pt_per_px, clamp=True)
            if bbox_px is not None
            else None
        )
        confidence = _field(block, "block_score", "score", "confidence")

        if label == "Table":
            matched_idx, table_res = match_table_result(
                block_bbox_px=bbox_px,
                block_content=content,
                table_res_list=table_res_list,
                used_indices=used_tables,
            )
            if matched_idx is not None:
                used_tables.add(matched_idx)

            pred_html = ""
            raw_cell_boxes: list[Any] | None = None
            if table_res is not None:
                pred_html = str(_field(table_res, "pred_html", "html", default="") or "")
                raw_cb = table_res.get("cell_box_list")
                if raw_cb is not None:
                    raw_cell_boxes = _as_sequence(raw_cb)
            table_html_src = pred_html or content
            if not table_html_src.strip():
                warnings.append(f"page {page} table block {block_idx} had empty HTML; skipped")
                continue

            cell_boxes_pt: list[pr.PointBox | None] | None = None
            if raw_cell_boxes is not None and bbox_pt is None:
                warnings.append(f"page {page} table block {block_idx}: cell_geometry: dropped: missing table bbox")
            elif raw_cell_boxes is not None:
                cell_boxes_pt = [
                    pr.pixel_box_to_points(
                        cb,
                        size_pt=(width_pt, height_pt),
                        dpi=dpi,
                        pt_per_px=pt_per_px,
                        clamp=False,
                    )
                    for cb in raw_cell_boxes
                ]

            clean_html, table_text, page_table, table_warnings = pr.build_page_table(
                table_html_src,
                producer=TRANSCRIBER_NAME,
                cell_boxes_pt=cell_boxes_pt,
                size_pt=(width_pt, height_pt),
                table_bbox_pt=bbox_pt,
                require_complete_boxes=True,
                validate_grid_geometry=True,
            )
            warnings.extend(f"page {page} table block {block_idx}: {w}" for w in table_warnings)

            if bbox_px is None or bbox_pt is None:
                warnings.append(f"page {page} table block {block_idx}: invalid bbox; using page extent")
                segments.append(
                    pr.build_segment(
                        label="Table",
                        bbox_px=None,
                        bbox_pt=(0.0, 0.0, width_pt, height_pt),
                        text=table_text,
                        markdown=clean_html,
                        confidence=confidence,
                        crop=ordinal,
                        table=page_table,
                    )
                )
            else:
                segments.append(
                    pr.build_segment(
                        label="Table",
                        bbox_px=bbox_px,
                        bbox_pt=bbox_pt,
                        text=table_text,
                        html=clean_html,
                        confidence=confidence,
                        crop=ordinal,
                        table=page_table,
                    )
                )
            continue

        # Non-table block: skip pure graphic blocks with no text content
        if not content.strip():
            continue

        if bbox_px is None or bbox_pt is None:
            warnings.append(f"page {page} block {block_idx} ({label}): invalid bbox; using page extent")
            segments.append(
                pr.build_segment(
                    label=label,
                    bbox_px=None,
                    bbox_pt=(0.0, 0.0, width_pt, height_pt),
                    text=content.rstrip(),
                    confidence=confidence,
                    crop=ordinal,
                )
            )
        else:
            block_html = pr.wrap_block_html(content, label)
            segments.append(
                pr.build_segment(
                    label=label,
                    bbox_px=bbox_px,
                    bbox_pt=bbox_pt,
                    html=block_html,
                    confidence=confidence,
                    crop=ordinal,
                )
            )

    if not segments and payload.get("overall_ocr_res") is not None:
        fallback_segments = _extract_overall_ocr_segments(
            payload["overall_ocr_res"],
            size_pt=(width_pt, height_pt),
            dpi=dpi,
            pt_per_px=pt_per_px,
            crop_ordinal=ordinal,
        )
        if fallback_segments:
            warnings.append(f"page {page}: parsing_res_list produced no segments; fell back to overall_ocr_res")
            segments.extend(fallback_segments)

    crop = pr.CropResult(
        crop=ordinal,
        kind="page",
        order=0,
        bbox_pt=(0.0, 0.0, width_pt, height_pt),
        ink=None,
        origin_pt=(0.0, 0.0),
        pt_per_px=pt_per_px,
        source_px=None,
        image_px=(img_w, img_h),
        input_tokens=None,
        output_tokens=None,
        seconds=round(float(seconds), 4) if seconds is not None else None,
        stop=None,
        capped=False,
        incomplete=None,
    )
    return pr.PageDraft(
        page=page,
        size_pt=(width_pt, height_pt),
        crops=[crop],
        segments=segments,
        markdown=pr.make_page_markdown(segments),
        complete=True,
        warnings=warnings,
    )


# ---------------------------------------------------------------------------
# Local model cache discovery & scoped, memoized provenance
# ---------------------------------------------------------------------------


def _collect_model_names_from_config(obj: Any, out: set[str], *, _depth: int = 0) -> None:
    """Recursively harvest model_name / model_dir identifiers from a PaddleX pipeline config dict."""
    if _depth > 10 or obj is None:
        return
    if isinstance(obj, Mapping):
        for key, val in obj.items():
            if key in ("model_name", "model_dir") and isinstance(val, str) and val.strip():
                out.add(Path(val.strip()).name if ("/" in val or "\\" in val) else val.strip())
            elif isinstance(val, (Mapping, list, tuple)):
                _collect_model_names_from_config(val, out, _depth=_depth + 1)
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            _collect_model_names_from_config(item, out, _depth=_depth + 1)


def extract_pipeline_model_names(pipeline: Any, config: PPStructureConfig) -> set[str]:
    """Extract the set of model directory names actually configured on a `PPStructureV3` pipeline."""
    names: set[str] = {config.layout_model}
    candidates = [
        pipeline,
        getattr(pipeline, "paddlex_pipeline", None),
        getattr(pipeline, "_pipeline", None),
    ]
    for obj in candidates:
        if obj is None:
            continue
        for attr in ("_config", "config", "_paddlex_config", "paddlex_config"):
            cfg = getattr(obj, attr, None)
            if cfg is not None:
                _collect_model_names_from_config(cfg, names)
        # Walk direct sub-pipeline / predictor attributes if exposed
        for attr_val in getattr(obj, "__dict__", {}).values():
            if isinstance(attr_val, Mapping):
                _collect_model_names_from_config(attr_val, names)
            else:
                for sub_attr in ("model_name", "model_dir", "_model_name", "_model_dir"):
                    val = getattr(attr_val, sub_attr, None)
                    if isinstance(val, str) and val.strip():
                        names.add(Path(val.strip()).name if ("/" in val or "\\" in val) else val.strip())
    return {n for n in names if n}


def clear_model_hash_cache() -> None:
    """Clear the process-local model-hash memoization cache (useful for tests)."""
    _MODEL_HASH_CACHE.clear()


def discover_paddlex_model_hashes(
    cache_dir: Path | None = None,
    *,
    active_models: Collection[str | Path] | None = None,
    use_cache: bool = True,
) -> tuple[dict[str, str], dict[str, Any]]:
    """Hash local PaddleX official model weights deterministically without exposing host paths.

    When `active_models` is supplied, hashes ONLY those model directories so unrelated models
    on a shared volume (such as `paddle-doclayout` models) cannot perturb `model_hashes` or
    `ocr_revision`. Results are memoized per process when `use_cache=True`.
    """
    base = cache_dir
    if base is None:
        env_home = os.environ.get("PADDLE_PDX_CACHE_HOME")
        base = Path(env_home) if env_home else (Path.home() / ".paddlex")
    official_dir = base / "official_models" if (base / "official_models").is_dir() else base

    active_names: frozenset[str] | None = None
    explicit_dirs: list[Path] = []
    if active_models is not None:
        names: set[str] = set()
        for item in active_models:
            if isinstance(item, Path) and item.is_dir():
                explicit_dirs.append(item)
                names.add(item.name)
            else:
                text = str(item).strip()
                if text:
                    p = Path(text)
                    if p.is_dir():
                        explicit_dirs.append(p)
                        names.add(p.name)
                    else:
                        names.add(p.name)
        active_names = frozenset(names)

    cache_key = (str(official_dir.resolve()) if official_dir.exists() else str(official_dir), active_names)
    if use_cache and cache_key in _MODEL_HASH_CACHE:
        cached_hashes, cached_meta = _MODEL_HASH_CACHE[cache_key]
        return dict(cached_hashes), dict(cached_meta)

    target_dirs: list[Path] = []
    seen_dirs: set[Path] = set()
    for d in sorted(explicit_dirs, key=lambda p: p.name):
        resolved = d.resolve()
        if resolved not in seen_dirs:
            seen_dirs.add(resolved)
            target_dirs.append(d)

    if official_dir.is_dir():
        for entry in sorted(official_dir.iterdir()):
            if not entry.is_dir():
                continue
            if active_names is not None and entry.name not in active_names:
                continue
            resolved = entry.resolve()
            if resolved not in seen_dirs:
                seen_dirs.add(resolved)
                target_dirs.append(entry)

    model_hashes: dict[str, str] = {}
    models_meta: dict[str, Any] = {}
    for entry in sorted(target_dirs, key=lambda p: p.name):
        sub_hashes = pr.hash_model_directory(entry, prefix=entry.name)
        if not sub_hashes:
            continue
        model_hashes.update(sub_hashes)
        models_meta[entry.name] = {
            "id": entry.name,
            "file_count": len(sub_hashes),
            "dir_sha256": pr.summarize_model_hashes(sub_hashes),
        }

    if use_cache:
        _MODEL_HASH_CACHE[cache_key] = (dict(model_hashes), dict(models_meta))
    return model_hashes, models_meta


def build_pp_structurev3_recipe(
    *,
    source_sha256: str,
    config: PPStructureConfig,
    pages_requested: tuple[int, int] | None = None,
    versions: Mapping[str, str] | None = None,
    model_hashes: Mapping[str, str] | None = None,
    models_meta: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Construct the canonical `RESULT_VERSION = 5` recipe for `PP-StructureV3`.

    Never reads generic `KEI_OCR_REVISION` (which belongs to Surya) and never fabricates
    placeholder revisions such as `paddleocr-unknown`. Uses explicit `--ocr-revision` /
    `PP_STRUCTUREV3_REVISION` when provided, or a deterministic `sha256:<digest>` over
    `model_hashes` when local weights were hashed.
    """
    resolved_versions = (
        dict(versions)
        if versions is not None
        else pr.collect_versions(
            ("paddleocr", "paddlex", "paddlepaddle-gpu", "paddlepaddle", "numpy", "opencv-python-headless")
        )
    )
    hashes_map = dict(model_hashes or {})
    weight_suffixes = (".pdiparams", ".onnx", ".safetensors", ".bin", ".pt", ".pth")
    if not any(key.lower().endswith(weight_suffixes) for key in hashes_map):
        raise ValueError("PP-StructureV3 requires hashes of local model weights")
    explicit_rev = (config.ocr_revision or os.environ.get("PP_STRUCTUREV3_REVISION") or "").strip()
    if not explicit_rev:
        digest = pr.summarize_model_hashes(hashes_map)
        if digest:
            explicit_rev = f"sha256:{digest}"

    models_payload: dict[str, Any] = {
        "pipeline": {"id": MODEL_NAME, "repo": REPO_ID},
        "layout_detection": {"id": config.layout_model},
        **dict(models_meta or {}),
    }
    return pr.build_recipe(
        transcriber=TRANSCRIBER_NAME,
        source_sha256=source_sha256,
        model=MODEL_NAME,
        repo=REPO_ID,
        dpi=config.dpi,
        layout_model=config.layout_model,
        cut="none",
        page_source="pdf",
        pages_requested=pages_requested,
        ocr_revision=explicit_rev or None,
        config=config.to_recipe_config(),
        models=models_payload,
        model_hashes=hashes_map,
        versions=resolved_versions,
        text_rules=TEXT_RULES_VERSION,
    )


# ---------------------------------------------------------------------------
# Lazy page-by-page PDF rendering & PPStructureV3 runtime execution
# ---------------------------------------------------------------------------


PageRenderItem = tuple[int, tuple[float, float], tuple[int, int] | None, Any | None, str | None]


@contextmanager
def _open_pdf_page_stream(
    pdf_path: Path,
    *,
    dpi: int,
    pages_range: tuple[int, int] | None = None,
) -> Iterator[tuple[int, Iterator[PageRenderItem]]]:
    """Lazily render one PDF page at a time at `dpi` via pypdfium2 -> BGR numpy array.

    Enforces `MAX_RENDER_PIXELS`, isolates per-page render errors, and releases each page's
    bitmap/array before moving to the next page so long PDFs stay bounded in RAM.
    """
    import numpy as np
    import pypdfium2 as pdfium

    document = pdfium.PdfDocument(str(pdf_path))
    try:
        total_pages = len(document)
        if total_pages < 1:
            raise ValueError(f"PDF has no pages: {pdf_path}")
        first, last = pages_range or (1, total_pages)
        if not (1 <= first <= last <= total_pages):
            raise ValueError(f"page range {first}-{last} outside 1-{total_pages}")

        scale = dpi / 72.0

        def _gen() -> Iterator[PageRenderItem]:
            for page_no in range(first, last + 1):
                size_pt = (612.0, 792.0)
                try:
                    page = document[page_no - 1]
                    try:
                        w_pt, h_pt = page.get_size()
                        size_pt = (float(w_pt), float(h_pt))
                        est_w = math.ceil(size_pt[0] * scale)
                        est_h = math.ceil(size_pt[1] * scale)
                        if est_w * est_h > MAX_RENDER_PIXELS:
                            raise RuntimeError(
                                f"page {page_no} would render at {est_w}x{est_h} px at {dpi} dpi, "
                                f"exceeding MAX_RENDER_PIXELS={MAX_RENDER_PIXELS}"
                            )
                        bitmap = page.render(scale=scale)
                        try:
                            pil_img = bitmap.to_pil()
                            try:
                                rgb_img = pil_img.convert("RGB")
                                try:
                                    img_px = (rgb_img.width, rgb_img.height)
                                    bgr_array = np.asarray(rgb_img)[:, :, ::-1].copy()
                                finally:
                                    rgb_img.close()
                            finally:
                                pil_img.close()
                        finally:
                            bitmap.close()
                    finally:
                        page.close()
                    yield (page_no, size_pt, img_px, bgr_array, None)
                except Exception as exc:  # noqa: BLE001 - record PDF renderer failures per page
                    yield (
                        page_no,
                        size_pt,
                        None,
                        None,
                        f"render error on page {page_no}: {type(exc).__name__}: {exc}",
                    )

        yield total_pages, _gen()
    finally:
        document.close()


def create_pp_structurev3_pipeline(config: PPStructureConfig) -> Any:
    """Instantiate PaddleOCR 3.x `PPStructureV3` lazily."""
    if config.model_cache_dir is not None:
        os.environ["PADDLE_PDX_CACHE_HOME"] = str(config.model_cache_dir)
    cpu_threads = config.effective_cpu_threads
    if cpu_threads == 1:
        os.environ.setdefault("OMP_NUM_THREADS", "1")
        os.environ.setdefault("CPU_NUM_THREADS", "1")
        os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    from paddleocr import PPStructureV3

    kwargs: dict[str, Any] = {
        "layout_detection_model_name": config.layout_model,
        "device": config.device,
        "lang": config.lang,
        "use_doc_orientation_classify": False,
        "use_doc_unwarping": False,
        "use_textline_orientation": config.use_textline_orientation,
        "use_table_recognition": config.use_table_recognition,
        "use_formula_recognition": config.use_formula_recognition,
        "use_chart_recognition": config.use_chart_recognition,
        "use_seal_recognition": config.use_seal_recognition,
    }
    sig = inspect.signature(PPStructureV3.__init__)
    accepts_var_kw = any(p.kind is inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
    optional_kwargs: dict[str, Any] = {
        "cpu_threads": cpu_threads,
        "text_det_limit_side_len": config.effective_text_det_limit_side_len,
        "text_det_limit_type": config.effective_text_det_limit_type,
    }
    for key, val in optional_kwargs.items():
        if val is not None and (key in sig.parameters or accepts_var_kw):
            kwargs[key] = val
    return PPStructureV3(**kwargs)


def _summarize_cell_geometry(drafts: Sequence[pr.PageDraft]) -> dict[str, Any]:
    tables_total = 0
    tables_kept = 0
    tables_dropped = 0
    for draft in drafts:
        dropped_on_page = sum(1 for w in draft.warnings if "cell_geometry: dropped" in w)
        tables_dropped += dropped_on_page
        for seg in draft.segments:
            if seg.table is not None:
                tables_total += 1
                if any(c.bbox_pt is not None for c in seg.table.cells):
                    tables_kept += 1
    status = "dropped" if tables_dropped > 0 else ("kept" if tables_kept > 0 else "none")
    return {
        "cell_geometry": status,
        "cell_geometry_stats": {
            "tables": tables_total,
            "kept": tables_kept,
            "dropped": tables_dropped,
        },
    }


def _process_page_items(
    page_items: Iterable[PageRenderItem],
    *,
    config: PPStructureConfig,
    predict_page: Callable[[Any], Any],
) -> list[pr.PageDraft]:
    drafts: list[pr.PageDraft] = []
    for page_no, size_pt, img_px, img_input, render_err in page_items:
        p_t0 = time.monotonic()
        if render_err is not None or img_px is None or img_input is None:
            drafts.append(
                pr.make_failed_page(
                    page=page_no,
                    size_pt=size_pt,
                    reason=render_err or f"page {page_no}: missing rendered image",
                    crop_ordinal=page_no,
                    image_px=img_px or (1, 1),
                    seconds=round(time.monotonic() - p_t0, 4),
                )
            )
            continue
        try:
            raw_out = predict_page(img_input)
            if isinstance(raw_out, list):
                if not raw_out:
                    raise RuntimeError("PPStructureV3 returned an empty result list")
                raw_page = raw_out[0]
            else:
                raw_page = raw_out
            if raw_page is None:
                raise RuntimeError("PPStructureV3 returned None")
            draft = convert_page_payload(
                raw_page,
                page=page_no,
                size_pt=size_pt,
                image_px=img_px,
                dpi=config.dpi,
                seconds=round(time.monotonic() - p_t0, 4),
                crop_ordinal=page_no,
            )
            drafts.append(draft)
        except Exception as exc:  # noqa: BLE001 - isolate third-party predictor failures per page
            drafts.append(
                pr.make_failed_page(
                    page=page_no,
                    size_pt=size_pt,
                    reason=f"page {page_no}: {type(exc).__name__}: {exc}",
                    crop_ordinal=page_no,
                    image_px=img_px,
                    seconds=round(time.monotonic() - p_t0, 4),
                )
            )
    return drafts


def prepare_pdf_with_runner(
    *,
    pdf_path: Path,
    parse_dir: Path,
    config: PPStructureConfig,
    predict_page: Callable[[Any], Any],
    rendered_pages: tuple[int, Iterable[PageRenderItem]] | None = None,
    pages_range: tuple[int, int] | None = None,
    versions: Mapping[str, str] | None = None,
    model_hashes: Mapping[str, str] | None = None,
    models_meta: Mapping[str, Any] | None = None,
    active_models: Collection[str | Path] | None = None,
    link_pdf: bool = False,
) -> pr.Result:
    """Prepare one PDF into a canonical `RESULT_VERSION = 5` parse directory using `predict_page`.

    Renders pages lazily one by one (unless `rendered_pages` is injected by unit tests) and
    isolates per-page render/prediction errors into fail-closed `status="incomplete"` results.
    """
    pdf_path = Path(pdf_path)
    parse_dir = Path(parse_dir)
    source_sha = pr.sha256_file(pdf_path)
    started_iso = datetime.now(UTC).isoformat()
    t0 = time.monotonic()

    if rendered_pages is None:
        with _open_pdf_page_stream(pdf_path, dpi=config.dpi, pages_range=pages_range) as (page_count, stream):
            drafts = _process_page_items(stream, config=config, predict_page=predict_page)
    else:
        page_count, page_items = rendered_pages
        drafts = _process_page_items(page_items, config=config, predict_page=predict_page)

    elapsed = time.monotonic() - t0
    if model_hashes is None:
        disc_hashes, disc_meta = discover_paddlex_model_hashes(
            config.model_cache_dir,
            active_models=active_models,
        )
        model_hashes = disc_hashes
        models_meta = disc_meta if models_meta is None else models_meta

    recipe = build_pp_structurev3_recipe(
        source_sha256=source_sha,
        config=config,
        pages_requested=pages_range,
        versions=versions,
        model_hashes=model_hashes,
        models_meta=models_meta,
    )
    cell_geom = _summarize_cell_geometry(drafts)
    return pr.write_parse_directory(
        parse_dir,
        source_pdf=pdf_path,
        pages=drafts,
        recipe=recipe,
        source_name="input.pdf",
        page_count=page_count,
        effective={
            "max_size": None,
            "scale": config.dpi / 72.0,
            "dpi": config.dpi,
            **cell_geom,
        },
        started=started_iso,
        seconds=elapsed,
        link_pdf=link_pdf,
    )


# ---------------------------------------------------------------------------
# Batch discovery & CLI
# ---------------------------------------------------------------------------


def _parse_pages_arg(spec: str | None) -> tuple[int, int] | None:
    if not spec:
        return None
    parts = spec.replace("-", ":").split(":")
    if len(parts) == 1:
        p = int(parts[0])
        return (p, p)
    if len(parts) == 2:
        return (int(parts[0]), int(parts[1]))
    raise ValueError(f"invalid --pages specification {spec!r}; expected FIRST:LAST")


def _case_id(pdf: Path) -> str:
    return pdf.parent.name if pdf.name == "input.pdf" and pdf.parent.name else pdf.stem


def _resolve_batch_jobs(
    *,
    pdf: Path | None,
    out_dir: Path | None,
    input_dir: Path | None,
    manifest: Path | None,
    out_root: Path | None,
) -> list[tuple[str, Path, Path]]:
    jobs: list[tuple[str, Path, Path]] = []
    if pdf is not None:
        if out_dir is None:
            raise ValueError("--out-dir is required with --pdf")
        jobs.append((_case_id(pdf), pdf, out_dir))
        return jobs

    if input_dir is not None:
        if out_root is None:
            raise ValueError("--out-root is required with --input-dir")
        subdirs = sorted(p for p in input_dir.iterdir() if p.is_dir() and (p / "input.pdf").is_file())
        if subdirs:
            for sub in subdirs:
                jobs.append((sub.name, sub / "input.pdf", out_root / sub.name))
        else:
            for pdf_file in sorted(input_dir.glob("*.pdf")):
                jobs.append((pdf_file.stem, pdf_file, out_root / pdf_file.stem))
        if not jobs:
            raise FileNotFoundError(f"no <case>/input.pdf or *.pdf found under {input_dir}")
        return jobs

    if manifest is not None:
        raw_text = manifest.read_text(encoding="utf-8").strip()
        if not raw_text:
            raise ValueError(f"empty manifest: {manifest}")
        if raw_text.startswith(("[", "{")):
            parsed = json.loads(raw_text)
            entries = parsed["cases"] if isinstance(parsed, dict) and "cases" in parsed else parsed
            if not isinstance(entries, list):
                raise ValueError(f"manifest JSON must be a list or {{'cases': [...]}}: {manifest}")
            for entry in entries:
                if isinstance(entry, str):
                    p = Path(entry)
                    pdf_p = (p / "input.pdf") if p.is_dir() else p
                    case_id = _case_id(pdf_p)
                    if out_root is None:
                        raise ValueError("--out-root is required for path-list manifests")
                    jobs.append((case_id, pdf_p, out_root / case_id))
                elif isinstance(entry, Mapping):
                    doc_dir_val = entry.get("doc_dir")
                    pdf_val = entry.get("pdf")
                    if pdf_val is not None:
                        pdf_p = Path(pdf_val)
                    elif doc_dir_val is not None:
                        pdf_p = Path(doc_dir_val) / "input.pdf"
                    else:
                        raise ValueError(f"manifest entry missing 'pdf' or 'doc_dir': {entry!r}")
                    case_id = str(entry.get("case_id") or entry.get("case") or _case_id(pdf_p))
                    dest_val = entry.get("parse_dir") or entry.get("out_dir")
                    if dest_val is not None:
                        dest_p = Path(dest_val)
                    elif out_root is not None:
                        dest_p = out_root / case_id
                    else:
                        raise ValueError(f"manifest entry {case_id!r} missing 'parse_dir'/'out_dir' and no --out-root")
                    jobs.append((case_id, pdf_p, dest_p))
                else:
                    raise TypeError(f"unsupported manifest entry: {entry!r}")
        else:
            if out_root is None:
                raise ValueError("--out-root is required for line-delimited manifests")
            for line in raw_text.splitlines():
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                p = Path(line)
                pdf_p = (p / "input.pdf") if p.is_dir() else p
                case_id = _case_id(pdf_p)
                jobs.append((case_id, pdf_p, out_root / case_id))
        if not jobs:
            raise ValueError(f"manifest resolved zero jobs: {manifest}")
        return jobs

    raise ValueError("one of --pdf, --input-dir, or --manifest is required")


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Prepare PDFs at 250 dpi with PaddleOCR 3.x PP-StructureV3 into RESULT_VERSION = 5 parse dirs."
    )
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--pdf", type=Path, help="Single input PDF path")
    src.add_argument("--input-dir", type=Path, help="Directory of <case>/input.pdf folders or *.pdf files")
    src.add_argument("--manifest", type=Path, help="JSON list or newline-delimited list of docs/PDFs")

    parser.add_argument("--out-dir", type=Path, default=None, help="Output parse dir (single --pdf mode)")
    parser.add_argument("--out-root", type=Path, default=None, help="Output root dir (batch --input-dir/--manifest)")
    parser.add_argument("--dpi", type=int, default=pr.DEFAULT_DPI, help="PDF render DPI (default: 250)")
    parser.add_argument("--device", default=DEFAULT_DEVICE, help="Paddle device string, e.g. gpu:0 or cpu")
    parser.add_argument(
        "--cpu-threads",
        type=int,
        default=None,
        help="PaddleX CPU inference thread count (defaults to 1 when --device is cpu to avoid ARM64 OpenBLAS SIGSEGV)",
    )
    parser.add_argument(
        "--text-det-limit-side-len",
        type=int,
        default=None,
        help="PP-OCR text detection resize side limit (defaults to 960 when --device is cpu to avoid CPU OOM at 250 dpi)",
    )
    parser.add_argument(
        "--text-det-limit-type",
        choices=("min", "max"),
        default=None,
        help="PP-OCR text detection resize mode: 'min' or 'max' (defaults to 'max' when --device is cpu)",
    )
    parser.add_argument("--lang", default=DEFAULT_LANG, help="PaddleOCR language code (default: en)")
    parser.add_argument("--layout-model", default=DEFAULT_LAYOUT_MODEL, help="PP-DocLayout model name")
    parser.add_argument(
        "--use-doc-orientation-classify",
        action="store_true",
        help="Unsupported (rejected fail-closed: rotated boxes lack inverse page transform)",
    )
    parser.add_argument(
        "--use-doc-unwarping",
        action="store_true",
        help="Unsupported (rejected fail-closed: unwarped boxes lack inverse page transform)",
    )
    parser.add_argument("--use-textline-orientation", action="store_true")
    parser.add_argument("--no-table-recognition", action="store_true")
    parser.add_argument("--no-formula-recognition", action="store_true")
    parser.add_argument("--use-chart-recognition", action="store_true")
    parser.add_argument("--use-seal-recognition", action="store_true")
    parser.add_argument("--ocr-revision", default="", help="Explicit ocr_revision string for recipe provenance")
    parser.add_argument("--model-cache-dir", type=Path, default=None, help="Override PADDLE_PDX_CACHE_HOME")
    parser.add_argument("--pages", default=None, help="Optional 1-based inclusive page range FIRST:LAST")
    parser.add_argument("--link-pdf", action="store_true", help="Hardlink input.pdf instead of copying when possible")
    parser.add_argument(
        "--skip-existing",
        action="store_true",
        help="Skip cases whose output directory already contains a verified complete RESULT_VERSION=5 parse",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Allow overwriting non-empty output directories",
    )
    parser.add_argument("--summary-json", type=Path, default=None, help="Optional path for batch summary JSON")
    return parser


def run_batch(
    jobs: Sequence[tuple[str, Path, Path]],
    *,
    config: PPStructureConfig,
    predict_page: Callable[[Any], Any],
    pages_range: tuple[int, int] | None = None,
    link_pdf: bool = False,
    skip_existing: bool = False,
    overwrite: bool = False,
    versions: Mapping[str, str] | None = None,
    model_hashes: Mapping[str, str] | None = None,
    models_meta: Mapping[str, Any] | None = None,
    active_models: Collection[str | Path] | None = None,
    summary_json: Path | None = None,
) -> tuple[bool, list[dict[str, Any]]]:
    """Run a batch of PDF prep jobs with per-case error isolation and validated skip/overwrite guards."""
    pr.validate_batch_outputs((case, dest) for case, _, dest in jobs)
    summary_rows: list[dict[str, Any]] = []
    all_ok = True

    for case_id, pdf_path, parse_dir in jobs:
        try:
            if not pdf_path.is_file():
                raise FileNotFoundError(f"missing PDF for case {case_id!r}: {pdf_path}")
            is_non_empty = parse_dir.exists() and any(parse_dir.iterdir())
            if is_non_empty:
                if skip_existing:
                    expected_sha = pr.sha256_file(pdf_path)
                    if model_hashes is None:
                        model_hashes, discovered = discover_paddlex_model_hashes(
                            config.model_cache_dir, active_models=active_models
                        )
                        if models_meta is None:
                            models_meta = discovered
                    expected_recipe = build_pp_structurev3_recipe(
                        source_sha256=expected_sha,
                        config=config,
                        pages_requested=pages_range,
                        versions=versions,
                        model_hashes=model_hashes,
                        models_meta=models_meta,
                    )
                    valid, reason = pr.validate_existing_parse_dir(
                        parse_dir,
                        expected_source_sha256=expected_sha,
                        expected_transcriber=TRANSCRIBER_NAME,
                        expected_recipe=expected_recipe,
                        require_complete=True,
                    )
                    if valid:
                        summary_rows.append(
                            {"case": case_id, "status": "skipped_existing", "parse_dir": str(parse_dir)}
                        )
                        continue
                    if not overwrite:
                        raise FileExistsError(
                            f"existing parse directory {parse_dir} failed validation ({reason}); "
                            "pass --overwrite to replace"
                        )
                elif not overwrite:
                    raise FileExistsError(
                        f"output directory {parse_dir} is non-empty; pass --overwrite or --skip-existing"
                    )

            manifest = prepare_pdf_with_runner(
                pdf_path=pdf_path,
                parse_dir=parse_dir,
                config=config,
                predict_page=predict_page,
                pages_range=pages_range,
                versions=versions,
                model_hashes=model_hashes,
                models_meta=models_meta,
                active_models=active_models,
                link_pdf=link_pdf,
            )
            incomplete_pages = sorted(n for n, entry in manifest.pages.items() if not entry.complete)
            if manifest.status != "success":
                all_ok = False
            row = {
                "case": case_id,
                "status": manifest.status,
                "prep_s": manifest.seconds,
                "pages": manifest.page_count,
                "incompletePages": incomplete_pages,
                "cell_geometry": manifest.effective.get("cell_geometry"),
                "cell_geometry_stats": manifest.effective.get("cell_geometry_stats"),
                "result_digest": manifest.digest,
                "ocr_revision": manifest.recipe.get("ocr_revision"),
                "parse_dir": str(parse_dir),
            }
            summary_rows.append(row)
            print(
                f"[pp-structurev3] {case_id}: status={manifest.status} pages={manifest.page_count} "
                f"prep_s={manifest.seconds} incomplete={incomplete_pages} "
                f"cell_geometry={row['cell_geometry']}",
                flush=True,
            )
        except Exception as exc:  # noqa: BLE001 - keep failed cases in the batch denominator
            all_ok = False
            err_msg = f"{type(exc).__name__}: {exc}"
            summary_rows.append({
                "case": case_id,
                "status": "error",
                "error": err_msg,
                "parse_dir": str(parse_dir),
            })
            print(f"[pp-structurev3] {case_id}: status=error error={err_msg}", file=sys.stderr, flush=True)

    if summary_json is not None:
        with pr.publish(summary_json) as part:
            part.write_text(json.dumps({"results": summary_rows}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return all_ok, summary_rows


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    if args.use_doc_orientation_classify or args.use_doc_unwarping:
        parser.error(
            "--use-doc-orientation-classify and --use-doc-unwarping are rejected fail-closed because "
            "PaddleX returns boxes in the transformed frame without an inverse PDF-page coordinate mapping"
        )
    pages_range = _parse_pages_arg(args.pages)
    jobs = _resolve_batch_jobs(
        pdf=args.pdf,
        out_dir=args.out_dir,
        input_dir=args.input_dir,
        manifest=args.manifest,
        out_root=args.out_root,
    )
    config = PPStructureConfig(
        dpi=args.dpi,
        device=args.device,
        lang=args.lang,
        layout_model=args.layout_model,
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=args.use_textline_orientation,
        use_table_recognition=not args.no_table_recognition,
        use_formula_recognition=not args.no_formula_recognition,
        use_chart_recognition=args.use_chart_recognition,
        use_seal_recognition=args.use_seal_recognition,
        ocr_revision=args.ocr_revision,
        model_cache_dir=args.model_cache_dir,
        cpu_threads=args.cpu_threads,
        text_det_limit_side_len=args.text_det_limit_side_len,
        text_det_limit_type=args.text_det_limit_type,
    )

    pipeline = create_pp_structurev3_pipeline(config)
    active_models = extract_pipeline_model_names(pipeline, config)
    cached_hashes, cached_meta = discover_paddlex_model_hashes(
        config.model_cache_dir,
        active_models=active_models,
    )

    all_ok, _ = run_batch(
        jobs,
        config=config,
        predict_page=lambda img: list(pipeline.predict(input=img)),
        pages_range=pages_range,
        link_pdf=args.link_pdf,
        skip_existing=args.skip_existing,
        overwrite=args.overwrite,
        model_hashes=cached_hashes,
        models_meta=cached_meta,
        active_models=active_models,
        summary_json=args.summary_json,
    )
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
