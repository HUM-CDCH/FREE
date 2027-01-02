"""One isolated CPU reader for PDF pages, evidence crops and local evaluations."""
from __future__ import annotations

import hashlib
import io
import json
import logging
import math
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from contextlib import contextmanager
from pathlib import Path
from typing import NamedTuple

import numpy as np
from PIL import Image

logger = logging.getLogger(__name__)
MAX_EDGE = 2550
MIN_CONTRAST = 40
SECONDS = 45
_WORKER = Path(__file__).with_name("vision") / "rapid.py"
_MANIFEST = json.loads(_WORKER.with_name("desktop_rapidocr.json").read_text(encoding="utf-8"))
# Several planners can share one worker process. Bound the total ONNX arena per process.
_SLOT = threading.Lock()


class Word(NamedTuple):
    text: str
    box: tuple[int, int, int, int]  # x0, y0, x1, y1 in input pixels
    line: tuple[int, ...]


def service_disabled() -> bool:
    raw = os.environ.get("FREE_SCAN_MARKS")
    if raw is None or raw.strip().lower() in {"1", "true", "yes", "on"}:
        return False
    if raw.strip().lower() not in {"0", "false", "no", "off"}:
        logger.warning("Unrecognized FREE_SCAN_MARKS setting, disabling scan marks")
    return True


def enabled() -> bool:
    """Cheap opt-out check only. Cached desktop words still require a verified archive."""
    if os.environ.get("FREE_DESKTOP") == "1":
        return os.environ.get("FREE_SCAN_MARKS") == "1"
    return not service_disabled()


def _desktop_archive() -> bytes | None:
    """Verify consent and the actual bytes, including before a cached reading is used."""
    if os.environ.get("FREE_DESKTOP") != "1" or not enabled():
        return None
    directory = Path(os.environ.get("FREE_RAPIDOCR_DIR", ""))
    if not directory.is_absolute() or ".." in directory.parts or directory.drive.startswith("\\\\"):
        return None
    path = directory / _MANIFEST["name"]
    try:
        for folder in reversed(path.parents):
            info = folder.lstat()
            if not stat.S_ISDIR(info.st_mode) or _reparse(info):
                return None
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or _reparse(info) or info.st_nlink != 1 or info.st_size != _MANIFEST["size"]:
            return None
        with path.open("rb") as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())):
                return None
            data = stream.read(info.st_size + 1)
        if len(data) == info.st_size and hashlib.sha256(data).hexdigest() == _MANIFEST["sha256"]:
            return data
    except (OSError, ValueError):
        pass
    return None


def _reparse(info: os.stat_result) -> bool:
    return bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def available(*, desktop: bool = False) -> bool:
    if desktop or os.environ.get("FREE_DESKTOP") == "1":
        return _desktop_archive() is not None
    return enabled()


@contextmanager
def _models(archive: bytes | None):
    if archive is None:
        yield []
        return
    from kei_exp.kie.vision.rapid import _MODELS

    # The cache is never on sys.path. Copy only the three pinned data files. The parent
    # owns their lifetime, including when a timed-out child has to be killed.
    with tempfile.TemporaryDirectory(prefix="free-ocr-") as directory:
        with zipfile.ZipFile(io.BytesIO(archive)) as wheel:
            for name, _ in _MODELS.values():
                (Path(directory) / name).write_bytes(wheel.read("rapidocr/models/" + name))
        yield ["--models", directory]


def _words(output: bytes, pixels: np.ndarray) -> list[Word]:
    if len(output) > 16 * 1024 * 1024:
        raise ValueError("oversized OCR response")
    rows = json.loads(output)
    if not isinstance(rows, list) or len(rows) > 10_000:
        raise ValueError("invalid OCR response")
    height, width = pixels.shape
    words = []
    for text, x0, y0, x1, y1, line, confidence in rows:
        if not isinstance(text, str) or not text.strip() or "\0" in text:
            continue
        if not all(type(v) is int for v in (x0, y0, x1, y1, line)):
            continue
        if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height and line >= 0):
            continue
        if type(confidence) not in (int, float) or not (math.isfinite(confidence) and confidence > 0):
            continue
        if np.ptp(pixels[y0:y1, x0:x1]) >= MIN_CONTRAST:
            words.append(Word(text.strip(), (x0, y0, x1, y1), (line,)))
    return words


def read_words(
    gray_image: np.ndarray | Image.Image, *, seconds: float = SECONDS, desktop: bool = False,
    queue_in_timeout: bool = True,
) -> list[Word] | None:
    """Whole pages get a per-read budget. Historical crop rounds have a fixed end time."""
    deadline = time.monotonic() + seconds if queue_in_timeout else None
    is_desktop = desktop or os.environ.get("FREE_DESKTOP") == "1"
    if not is_desktop and service_disabled():
        return []
    pixels = np.asarray(gray_image)
    if pixels.ndim != 2 or pixels.dtype != np.uint8 or not pixels.size or max(pixels.shape) > MAX_EDGE:
        return []
    if max(pixels.shape) > 20 * min(pixels.shape) or np.ptp(pixels) < MIN_CONTRAST:
        return []
    wait = -1 if deadline is None else max(0.0, deadline - time.monotonic())
    if not _SLOT.acquire(timeout=wait):
        return None
    try:
        if deadline is None:
            deadline = time.monotonic() + seconds
            if not is_desktop and service_disabled():
                return []
        archive = _desktop_archive() if is_desktop else None
        if is_desktop and archive is None:
            return []
        buf = io.BytesIO()
        Image.fromarray(pixels).save(buf, format="PPM")
        env = {k: os.environ[k] for k in ("SYSTEMROOT", "TEMP", "TMP", "TMPDIR") if k in os.environ}
        with _models(archive) as args:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            result = subprocess.run(
                [sys.executable, "-I", "-B", str(_WORKER), *args],
                input=buf.getvalue(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=remaining, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                env={**env, "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1"},
            )
        return _words(result.stdout, pixels)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, OverflowError, zipfile.BadZipFile) as exc:
        # Never log process output, paths, provider settings or recognized text.
        logger.warning("OCR read failed: %s", type(exc).__name__)
        return None
    finally:
        _SLOT.release()
