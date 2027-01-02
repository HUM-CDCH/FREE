"""Offline RapidOCR for the service and Desktop. Run in an isolated process with one grey page on stdin."""
from __future__ import annotations

import hashlib
import io
import json
import math
import sys
from importlib.util import find_spec
from pathlib import Path

# This file also runs under python -I, without the parent package on the import path.
MAX_EDGE = 2550

# The locked RapidOCR wheel includes the three models and its recognizer's character set.
_MODELS = {
    "Det": ("PP-OCRv6_det_small.onnx", "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f"),
    "Rec": ("PP-OCRv6_rec_small.onnx", "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884"),
    "Cls": ("ch_ppocr_mobile_v2.0_cls_mobile.onnx", "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c"),
}


def model_paths(directory: Path | None = None) -> dict[str, str]:
    if directory is None:
        package = find_spec("rapidocr")
        if not package or not package.origin:
            raise ImportError("RapidOCR is required for scan indexing")
        directory = Path(package.origin).parent / "models"
    params = {}
    for stage, (name, expected) in _MODELS.items():
        path = directory / name
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError("unexpected OCR model")
        params[stage + ".model_path"] = str(path)
    return params


def _offline(event, args):
    if event in ("socket.connect", "socket.getaddrinfo"):
        raise PermissionError("offline OCR")


def main():
    sys.addaudithook(_offline)
    args = sys.argv[1:]
    if args in ([], ["--check"]):
        params = model_paths()
    elif len(args) == 2 and args[0] == "--models":
        params = model_paths(Path(args[1]))
    else:
        raise ValueError("unexpected worker arguments")
    import numpy as np
    from PIL import Image, ImageOps
    from rapidocr import RapidOCR
    from rapidocr.main import flatten_word_results

    reader = RapidOCR(params={
        **params, "Global.log_level": "error", "Global.max_side_len": MAX_EDGE,
        "EngineConfig.onnxruntime.intra_op_num_threads": 3,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    })
    if args == ["--check"]:
        # RapidOCR initializes lazily. Exercise detection, orientation and recognition
        # on a local sample so a broken runtime fails the image build.
        from PIL import ImageDraw, ImageFont

        sample = Image.new("RGB", (480, 120), "white")
        ImageDraw.Draw(sample).text((40, 20), "4250", fill="black", font=ImageFont.load_default(size=60))
        probe = reader(np.asarray(sample), return_word_box=True)
        if not any(text == "4250" for text, _, _ in flatten_word_results(probe.word_results or ())):
            raise RuntimeError("offline OCR self-test failed")
        return
    # A pipe may deliver a short read on Windows. The parent caps grey pages at 2550².
    with Image.open(io.BytesIO(sys.stdin.buffer.read(7_000_000))) as image:
        if image.mode != "L" or max(image.size) > MAX_EDGE or max(image.size) > 20 * min(image.size):
            raise ValueError("unsupported scan dimensions")
        # Stretch faint ink for recognition only. The parent still checks each box
        # against the original grey pixels, and the extraction model sees the original page.
        result = reader(np.asarray(ImageOps.autocontrast(image).convert("RGB")), return_word_box=True)
    rows = []
    # Preserve the recognizer's line grouping for crop alignment. It emits a sentinel
    # without points for empty images. Only measured words have a box.
    for line, items in enumerate(result.word_results or ()):
        for text, confidence, points in flatten_word_results([items]):
            xs, ys = zip(*points)
            rows.append((" ".join(text.split()), math.floor(min(xs)), math.floor(min(ys)),
                         math.ceil(max(xs)), math.ceil(max(ys)), line, float(confidence)))
            if len(rows) > 10_000:
                raise ValueError("too many OCR words")
    data = json.dumps(rows, ensure_ascii=False, allow_nan=False).encode()
    if len(data) > 16 * 1024 * 1024:
        raise ValueError("oversized OCR response")
    sys.stdout.buffer.write(data)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # A dependency exception can include recognized text. The parent records a failed read.
        raise SystemExit(1) from None
