"""Isolated HTTP microservice wrapping PaddleOCR PP-DocLayout (V4/V3/V2).

Runs inside its own container/environment so neither the host ExtractBench adapter
nor the vLLM container ever imports PaddlePaddle.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import inspect
import io
import json
import logging
import os
import platform
import tempfile
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from typing import Any

from PIL import Image

LOGGER = logging.getLogger("paddle_doclayout_server")

DEFAULT_MODEL = "PP-DocLayoutV4"
DEFAULT_DEVICE = "cpu"
DEFAULT_CPU_THREADS = 1
DEFAULT_LAYOUT_UNCLIP_RATIO = 1.0
DEFAULT_LAYOUT_MERGE_BBOXES_MODE = "large"
MAX_BODY_BYTES = 50 * 1024 * 1024
MODEL_HASH_SUFFIXES = (".pdiparams", ".pdmodel", ".json", ".onnx", ".safetensors", ".yml", ".yaml")
MAX_HASHED_FILES = 64


def collect_runtime_versions() -> dict[str, str]:
    """Return installed package versions relevant to layout detection provenance."""
    out: dict[str, str] = {"python": platform.python_version()}
    for pkg in ("paddleocr", "paddlepaddle", "paddlepaddle-gpu", "paddlex", "onnxruntime", "pillow", "numpy"):
        try:
            out[pkg] = version(pkg)
        except PackageNotFoundError:
            continue
    return out


def discover_model_hashes(model_name: str, cache_roots: list[Path] | None = None) -> dict[str, str]:
    """Compute SHA-256 digests for local cached model files matching `model_name`."""
    roots = cache_roots
    if roots is None:
        env_dirs = [
            os.environ.get("PADDLE_PDX_CACHE_HOME"),
            os.environ.get("HF_HOME"),
            str(Path.home() / ".paddlex"),
            str(Path.home() / ".paddleocr"),
        ]
        roots = [Path(p) for p in env_dirs if p]

    # Prefer PaddleX's active model over unrelated backups and Hugging Face snapshots.
    for root in roots:
        if not root.is_dir():
            continue
        for model_dir in (root / "official_models" / model_name, root / model_name):
            if not model_dir.is_dir():
                continue
            files = sorted(
                path for path in model_dir.rglob("*")
                if path.is_file() and path.suffix.lower() in MODEL_HASH_SUFFIXES
            )
            if len(files) > MAX_HASHED_FILES:
                raise ValueError(f"{model_name} exceeds {MAX_HASHED_FILES} files, refusing partial model hashes")
            if not any(path.suffix.lower() in (".pdiparams", ".onnx", ".safetensors") for path in files):
                continue
            hashes: dict[str, str] = {}
            for path in files:
                with path.open("rb") as fh:
                    digest = hashlib.file_digest(fh, "sha256").hexdigest()
                hashes[f"{model_name}/{path.relative_to(model_dir).as_posix()}"] = digest
            return hashes
    raise ValueError(f"Unable to identify cached layout weights for {model_name}")


def _extract_raw_boxes(raw_output: Any) -> list[dict[str, Any]]:
    """Extract the list of layout box dicts from PaddleOCR / PaddleX predict output."""
    if raw_output is None:
        return []
    items = list(raw_output) if not isinstance(raw_output, (dict, str, bytes)) else [raw_output]
    boxes: list[dict[str, Any]] = []
    for item in items:
        payload: Any = item
        if hasattr(item, "json"):
            j = item.json
            payload = j() if callable(j) else j
        elif hasattr(item, "res"):
            payload = item.res
        if isinstance(payload, dict):
            if isinstance(payload.get("res"), dict):
                payload = payload["res"]
            candidate = payload.get("boxes")
            if isinstance(candidate, list):
                boxes.extend(b for b in candidate if isinstance(b, dict))
                continue
            if "coordinate" in payload or "bbox" in payload:
                boxes.append(payload)
        elif isinstance(payload, list):
            boxes.extend(b for b in payload if isinstance(b, dict))
    return boxes


def _clamp_box(
    coords: Any,
    width: float,
    height: float,
) -> list[float] | None:
    """Normalize `[x0, y0, x1, y1]` or 4-point polygon into clamped `[x0, y0, x1, y1]`."""
    if not isinstance(coords, (list, tuple)):
        return None
    if len(coords) == 4 and all(isinstance(v, (int, float)) for v in coords):
        x0, y0, x1, y1 = (float(v) for v in coords)
    elif len(coords) >= 3 and all(isinstance(pt, (list, tuple)) and len(pt) >= 2 for pt in coords):
        xs = [float(pt[0]) for pt in coords]
        ys = [float(pt[1]) for pt in coords]
        x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    else:
        return None
    if x0 > x1:
        x0, x1 = x1, x0
    if y0 > y1:
        y0, y1 = y1, y0
    x0 = max(0.0, min(width, x0))
    y0 = max(0.0, min(height, y0))
    x1 = max(0.0, min(width, x1))
    y1 = max(0.0, min(height, y1))
    if not (x0 < x1 and y0 < y1):
        return None
    return [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]


def _normalize_polygon(raw_poly: Any, width: float, height: float) -> list[list[float]] | None:
    if not isinstance(raw_poly, (list, tuple)) or len(raw_poly) < 3:
        return None
    points: list[list[float]] = []
    for pt in raw_poly:
        if not isinstance(pt, (list, tuple)) or len(pt) < 2:
            return None
        try:
            x = max(0.0, min(width, float(pt[0])))
            y = max(0.0, min(height, float(pt[1])))
        except (TypeError, ValueError):
            return None
        points.append([round(x, 4), round(y, 4)])
    return points


def normalize_layout_boxes(
    raw_output: Any,
    image_size: tuple[int, int],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Normalize raw PP-DocLayout output into deterministic reading-order box records.

    Upstream PP-DocLayoutV3/V4 emits 1-based integer `order` for reading-order elements
    and `None` for non-body furniture (e.g., headers/footers). Ordered elements are sorted
    by `(order, idx)` first, and unordered (`order is None`) elements are appended after
    them in their original emitted sequence so furniture never sorts into the body.
    """
    width, height = float(image_size[0]), float(image_size[1])
    raw_boxes = _extract_raw_boxes(raw_output)
    warnings: list[str] = []
    ordered_entries: list[tuple[int, int, dict[str, Any]]] = []
    unordered_entries: list[tuple[int, dict[str, Any]]] = []

    for idx, box in enumerate(raw_boxes):
        poly = _normalize_polygon(box.get("polygon_points") or box.get("polygon"), width, height)
        raw_coord = box.get("coordinate")
        if raw_coord is None:
            raw_coord = box.get("bbox")
        if raw_coord is None and poly is not None:
            raw_coord = poly
        coord = _clamp_box(raw_coord, width, height)
        if coord is None:
            warnings.append(f"skipped degenerate layout box at index {idx}")
            continue

        raw_label = box.get("label") or box.get("cls_name") or "text"
        label = str(raw_label).strip().lower() or "text"
        cls_id = box.get("cls_id")
        if cls_id is not None:
            try:
                cls_id = int(cls_id)
            except (TypeError, ValueError):
                cls_id = None
        score = box.get("score")
        if score is not None:
            try:
                score = round(float(score), 6)
            except (TypeError, ValueError):
                score = None

        raw_order = box.get("order")
        has_int_order = isinstance(raw_order, int) and not isinstance(raw_order, bool)

        entry: dict[str, Any] = {
            "order": 0,
            "raw_order": int(raw_order) if has_int_order else None,
            "cls_id": cls_id,
            "label": label,
            "score": score,
            "coordinate": coord,
        }
        if poly is not None:
            entry["polygon_points"] = poly

        if has_int_order:
            ordered_entries.append((int(raw_order), idx, entry))
        else:
            unordered_entries.append((idx, entry))

    ordered_entries.sort(key=lambda item: (item[0], item[1]))
    combined = [entry for _, _, entry in ordered_entries] + [entry for _, entry in unordered_entries]
    normalized: list[dict[str, Any]] = []
    for final_order, entry in enumerate(combined):
        entry["order"] = final_order
        normalized.append(entry)
    return normalized, warnings


def _callable_accepts_kwargs(fn: Any) -> tuple[bool, frozenset[str]]:
    """Inspect a callable's signature to determine accepted keyword arguments."""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return True, frozenset()
    accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
    names = frozenset(
        name
        for name, p in sig.parameters.items()
        if p.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)
    )
    return accepts_var_kw, names


def build_predict_kwargs(
    predict_fn: Any,
    *,
    layout_nms: bool = True,
    threshold: float | None = None,
    layout_unclip_ratio: float | dict[Any, Any] | None = DEFAULT_LAYOUT_UNCLIP_RATIO,
    layout_merge_bboxes_mode: str | dict[Any, Any] | None = DEFAULT_LAYOUT_MERGE_BBOXES_MODE,
) -> tuple[dict[str, Any], list[str]]:
    """Build explicit kwargs for `LayoutDetection.predict` without silently dropping parameters."""
    accepts_var_kw, supported = _callable_accepts_kwargs(predict_fn)
    requested: dict[str, Any] = {"batch_size": 1, "layout_nms": bool(layout_nms)}
    if threshold is not None:
        requested["threshold"] = float(threshold)
    if layout_unclip_ratio is not None:
        requested["layout_unclip_ratio"] = layout_unclip_ratio
    if layout_merge_bboxes_mode is not None:
        requested["layout_merge_bboxes_mode"] = layout_merge_bboxes_mode

    if accepts_var_kw:
        return requested, []

    kept: dict[str, Any] = {}
    unsupported: list[str] = []
    for key, value in requested.items():
        if key in supported:
            kept[key] = value
        else:
            unsupported.append(key)
    return kept, unsupported


class LayoutService:
    """Thread-safe wrapper around PaddleOCR `LayoutDetection`."""

    def __init__(
        self,
        *,
        model_name: str = DEFAULT_MODEL,
        device: str = DEFAULT_DEVICE,
        engine: str | None = None,
        cpu_threads: int | None = DEFAULT_CPU_THREADS,
        layout_unclip_ratio: float | None = DEFAULT_LAYOUT_UNCLIP_RATIO,
        layout_merge_bboxes_mode: str | None = DEFAULT_LAYOUT_MERGE_BBOXES_MODE,
    ) -> None:
        self.model_name = model_name
        self.device = device
        self.engine = engine or None
        self.cpu_threads = int(cpu_threads) if cpu_threads is not None else None
        self.layout_unclip_ratio = layout_unclip_ratio
        self.layout_merge_bboxes_mode = layout_merge_bboxes_mode
        self._predictor: Any = None
        self._lock = threading.Lock()
        self._ready = False
        self._versions: dict[str, str] = {}
        self._model_hashes: dict[str, str] = {}
        self._predict_supported_kwargs: list[str] = []
        self._predict_accepts_var_kw: bool = False
        self._init_warnings: list[str] = []

    @property
    def ready(self) -> bool:
        return self._ready

    def load(self) -> None:
        from paddleocr import LayoutDetection

        accepts_var_kw, supported_init = _callable_accepts_kwargs(LayoutDetection.__init__)
        kwargs: dict[str, Any] = {"model_name": self.model_name}
        if self.device:
            if accepts_var_kw or "device" in supported_init:
                kwargs["device"] = self.device
            else:
                msg = f"LayoutDetection.__init__ does not accept device={self.device!r}"
                LOGGER.warning(msg)
                self._init_warnings.append(msg)
        if self.engine:
            if accepts_var_kw or "engine" in supported_init:
                kwargs["engine"] = self.engine
            else:
                msg = f"LayoutDetection.__init__ does not accept engine={self.engine!r}"
                LOGGER.warning(msg)
                self._init_warnings.append(msg)
        if self.cpu_threads is not None:
            if accepts_var_kw or "cpu_threads" in supported_init:
                kwargs["cpu_threads"] = self.cpu_threads
            else:
                msg = f"LayoutDetection.__init__ does not accept cpu_threads={self.cpu_threads!r}"
                LOGGER.warning(msg)
                self._init_warnings.append(msg)

        self._predictor = LayoutDetection(**kwargs)
        self._predict_accepts_var_kw, pred_supported = _callable_accepts_kwargs(self._predictor.predict)
        self._predict_supported_kwargs = sorted(pred_supported)
        self._versions = collect_runtime_versions()
        self._model_hashes = discover_model_hashes(self.model_name)
        self._ready = True

    def info(self) -> dict[str, Any]:
        return {
            "status": "ok" if self._ready else "loading",
            "ready": self._ready,
            "model": self.model_name,
            "device": self.device,
            "engine": self.engine,
            "cpu_threads": self.cpu_threads,
            "defaults": {
                "layout_nms": True,
                "layout_unclip_ratio": self.layout_unclip_ratio,
                "layout_merge_bboxes_mode": self.layout_merge_bboxes_mode,
            },
            "predict_accepts_var_kw": self._predict_accepts_var_kw,
            "predict_supported_kwargs": self._predict_supported_kwargs,
            "init_warnings": list(self._init_warnings),
            "versions": self._versions or collect_runtime_versions(),
            "model_files_sha256": self._model_hashes,
        }

    def predict_image_bytes(
        self,
        image_bytes: bytes,
        *,
        layout_nms: bool = True,
        threshold: float | None = None,
        layout_unclip_ratio: float | dict[Any, Any] | None = None,
        layout_merge_bboxes_mode: str | dict[Any, Any] | None = None,
    ) -> dict[str, Any]:
        if not self._ready or self._predictor is None:
            raise RuntimeError("LayoutDetection model is not loaded")

        effective_unclip = self.layout_unclip_ratio if layout_unclip_ratio is None else layout_unclip_ratio
        effective_merge = (
            self.layout_merge_bboxes_mode if layout_merge_bboxes_mode is None else layout_merge_bboxes_mode
        )

        predict_kwargs, unsupported = build_predict_kwargs(
            self._predictor.predict,
            layout_nms=layout_nms,
            threshold=threshold,
            layout_unclip_ratio=effective_unclip,
            layout_merge_bboxes_mode=effective_merge,
        )
        call_warnings: list[str] = []
        if unsupported:
            critical = {"layout_nms", "threshold"}
            if layout_unclip_ratio is not None:
                critical.add("layout_unclip_ratio")
            if layout_merge_bboxes_mode is not None:
                critical.add("layout_merge_bboxes_mode")
            dropped = sorted(critical.intersection(unsupported))
            if dropped:
                raise TypeError(f"LayoutDetection.predict does not support required parameters: {dropped}")
            msg = f"LayoutDetection.predict skipped unsupported optional kwargs: {unsupported}"
            LOGGER.warning(msg)
            call_warnings.append(msg)

        # Keep the PNG and lock until even a lazy predictor has yielded all its boxes.
        with tempfile.TemporaryDirectory() as work:
            tmp_path = Path(work) / "page.png"
            with Image.open(io.BytesIO(image_bytes)) as img:
                width, height = img.size
                with img.convert("RGB") as rgb:
                    rgb.save(tmp_path, format="PNG")
            t0 = time.monotonic()
            with self._lock:
                raw = self._predictor.predict(str(tmp_path), **predict_kwargs)
                boxes, norm_warnings = normalize_layout_boxes(raw, (width, height))
            elapsed = round(time.monotonic() - t0, 4)
        return {
            "model": self.model_name,
            "device": self.device,
            "engine": self.engine,
            "image_px": [width, height],
            "seconds": elapsed,
            "boxes": boxes,
            "warnings": call_warnings + norm_warnings,
        }


def make_handler(service: LayoutService) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path in ("/health", "/info"):
                info = service.info()
                status = HTTPStatus.OK if service.ready else HTTPStatus.SERVICE_UNAVAILABLE
                self._send_json(int(status), info)
                return
            self._send_json(int(HTTPStatus.NOT_FOUND), {"error": f"unknown route: {self.path}"})

        def do_POST(self) -> None:
            if self.path != "/layout":
                self._send_json(int(HTTPStatus.NOT_FOUND), {"error": f"unknown route: {self.path}"})
                return
            if not service.ready:
                self._send_json(int(HTTPStatus.SERVICE_UNAVAILABLE), {"error": "layout model not ready"})
                return
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                self._send_json(int(HTTPStatus.BAD_REQUEST), {"error": "invalid Content-Length"})
                return
            if length <= 0 or length > MAX_BODY_BYTES:
                self._send_json(
                    int(HTTPStatus.REQUEST_ENTITY_TOO_LARGE if length > MAX_BODY_BYTES else HTTPStatus.BAD_REQUEST),
                    {"error": f"request body size {length} out of bounds (1..{MAX_BODY_BYTES})"},
                )
                return

            raw_body = self.rfile.read(length)
            content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            layout_nms = True
            threshold: float | None = None
            layout_unclip_ratio: float | dict[Any, Any] | None = None
            layout_merge_bboxes_mode: str | dict[Any, Any] | None = None

            if content_type in ("image/png", "image/jpeg", "application/octet-stream"):
                image_bytes = raw_body
            else:
                try:
                    data = json.loads(raw_body.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    self._send_json(int(HTTPStatus.BAD_REQUEST), {"error": f"invalid JSON payload: {exc}"})
                    return
                if not isinstance(data, dict) or not isinstance(data.get("image_base64"), str):
                    self._send_json(
                        int(HTTPStatus.BAD_REQUEST),
                        {"error": "JSON body must contain string field 'image_base64'"},
                    )
                    return
                try:
                    image_bytes = base64.b64decode(data["image_base64"], validate=True)
                except ValueError as exc:
                    self._send_json(int(HTTPStatus.BAD_REQUEST), {"error": f"invalid base64 image: {exc}"})
                    return
                layout_nms = bool(data.get("layout_nms", True))
                if data.get("threshold") is not None:
                    try:
                        threshold = float(data["threshold"])
                    except (TypeError, ValueError):
                        self._send_json(int(HTTPStatus.BAD_REQUEST), {"error": "threshold must be numeric"})
                        return
                if data.get("layout_unclip_ratio") is not None:
                    raw_unclip = data["layout_unclip_ratio"]
                    if isinstance(raw_unclip, dict):
                        layout_unclip_ratio = raw_unclip
                    else:
                        try:
                            layout_unclip_ratio = float(raw_unclip)
                        except (TypeError, ValueError):
                            self._send_json(
                                int(HTTPStatus.BAD_REQUEST),
                                {"error": "layout_unclip_ratio must be numeric or object"},
                            )
                            return
                if data.get("layout_merge_bboxes_mode") is not None:
                    raw_merge = data["layout_merge_bboxes_mode"]
                    if isinstance(raw_merge, (str, dict)):
                        layout_merge_bboxes_mode = raw_merge
                    else:
                        self._send_json(
                            int(HTTPStatus.BAD_REQUEST),
                            {"error": "layout_merge_bboxes_mode must be string or object"},
                        )
                        return

            try:
                result = service.predict_image_bytes(
                    image_bytes,
                    layout_nms=layout_nms,
                    threshold=threshold,
                    layout_unclip_ratio=layout_unclip_ratio,
                    layout_merge_bboxes_mode=layout_merge_bboxes_mode,
                )
            except Exception as exc:  # noqa: BLE001 - report predictor failures at the HTTP boundary
                self._send_json(int(HTTPStatus.INTERNAL_SERVER_ERROR), {"error": type(exc).__name__})
                return
            self._send_json(int(HTTPStatus.OK), result)

    return Handler


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Isolated PP-DocLayout HTTP microservice")
    parser.add_argument("--host", default=os.environ.get("PADDLE_DOCLAYOUT_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PADDLE_DOCLAYOUT_PORT_INTERNAL", "8011")))
    parser.add_argument("--model", default=os.environ.get("PADDLE_DOCLAYOUT_MODEL", DEFAULT_MODEL))
    parser.add_argument("--device", default=os.environ.get("PADDLE_DOCLAYOUT_DEVICE", DEFAULT_DEVICE))
    parser.add_argument("--engine", default=os.environ.get("PADDLE_DOCLAYOUT_ENGINE", ""))
    parser.add_argument(
        "--cpu-threads",
        type=int,
        default=int(os.environ.get("PADDLE_DOCLAYOUT_CPU_THREADS", str(DEFAULT_CPU_THREADS))),
        help="PaddleX CPU thread count passed to LayoutDetection (keep 1 on ARM64 OpenBLAS builds).",
    )
    parser.add_argument(
        "--layout-unclip-ratio",
        type=float,
        default=float(os.environ.get("PADDLE_DOCLAYOUT_UNCLIP_RATIO", str(DEFAULT_LAYOUT_UNCLIP_RATIO))),
    )
    parser.add_argument(
        "--layout-merge-bboxes-mode",
        default=os.environ.get("PADDLE_DOCLAYOUT_MERGE_BBOXES_MODE", DEFAULT_LAYOUT_MERGE_BBOXES_MODE),
    )
    parser.add_argument(
        "--one-shot",
        type=Path,
        default=None,
        help="Run layout detection once on a single image path and print JSON to stdout.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    args = parse_args(argv)
    service = LayoutService(
        model_name=args.model,
        device=args.device,
        engine=args.engine or None,
        cpu_threads=max(1, int(args.cpu_threads)),
        layout_unclip_ratio=args.layout_unclip_ratio,
        layout_merge_bboxes_mode=args.layout_merge_bboxes_mode or None,
    )
    service.load()
    if args.one_shot is not None:
        result = service.predict_image_bytes(args.one_shot.read_bytes())
        print(json.dumps(result, ensure_ascii=False))
        return 0

    server = ThreadingHTTPServer((args.host, args.port), make_handler(service))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
