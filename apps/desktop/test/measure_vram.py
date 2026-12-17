"""Manual dev-only VRAM calibration script (not distributed in release bundles).

Generates synthetic PDFs on the fly and measures Layout, Surya 2, and
Granite Docling v2 2B peak accelerator memory with and without
`_release_accelerator` between Layout and OCR.
"""
import argparse
import io
import json
import os
import sys
import tempfile
from contextlib import suppress
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "python"), str(ROOT.parent / "parsing_service" / "src")]
os.environ["FREE_DESKTOP"] = "1"

import torch
from PIL import Image, ImageDraw
import pdf as desktop_pdf


def _mib(value: int | None) -> float | None:
    if value is None:
        return None
    return round(value / (1024 * 1024), 2)


def _make_synthetic_scan_pdf(path: Path, *, dense: bool = False) -> None:
    img = Image.new("RGB", (1240, 1754), "white")
    draw = ImageDraw.Draw(img)
    lines = 60 if dense else 18
    for i in range(lines):
        y = 60 + i * (26 if dense else 72)
        draw.text((70, y), f"Catalogue Entry {i + 1:03d}: Synthetic calibration line (1891) — archive folio {i + 1}", fill="black")
        if dense:
            draw.rectangle((65, y - 2, 1175, y + 20), outline=(180, 180, 180))
    buf = io.BytesIO()
    img.save(buf, format="PDF", resolution=150)
    path.write_bytes(buf.getvalue())


def _snapshot(device: str) -> dict:
    if device.startswith("cuda"):
        free_b, total_b = torch.cuda.mem_get_info(device)
        return {
            "allocated_mib": _mib(torch.cuda.memory_allocated(device)),
            "reserved_mib": _mib(torch.cuda.memory_reserved(device)),
            "max_allocated_mib": _mib(torch.cuda.max_memory_allocated(device)),
            "max_reserved_mib": _mib(torch.cuda.max_memory_reserved(device)),
            "free_mib": _mib(free_b),
            "total_mib": _mib(total_b),
        }
    if device == "mps":
        cur = drv = None
        with suppress(AttributeError, RuntimeError):
            cur = torch.mps.current_allocated_memory()
        with suppress(AttributeError, RuntimeError):
            drv = torch.mps.driver_allocated_memory()
        return {"allocated_mib": _mib(cur), "driver_allocated_mib": _mib(drv)}
    return {}


def _reset_peaks(device: str) -> None:
    if device.startswith("cuda"):
        torch.cuda.reset_peak_memory_stats(device)


def _safe_select_device() -> str:
    try:
        return desktop_pdf._select_device()
    except Exception:
        return "cpu"


def measure_one(pdf_path: Path, ocr_model: str, release_between: bool) -> dict:
    device = _safe_select_device()
    layout_snap = None
    after_release_snap = None
    orig_layout = desktop_pdf._layout
    orig_release = desktop_pdf._release_accelerator

    def wrapped_layout(dev, *args, **kwargs):
        nonlocal layout_snap
        _reset_peaks(dev)
        res = orig_layout(dev, *args, **kwargs)
        layout_snap = _snapshot(dev)
        return res

    def wrapped_release(dev):
        nonlocal after_release_snap
        if release_between:
            orig_release(dev)
        after_release_snap = _snapshot(dev)
        _reset_peaks(dev)

    with tempfile.TemporaryDirectory() as tmp:
        run_dir = Path(tmp) / "run"
        run_dir.mkdir()
        _reset_peaks(device)
        before = _snapshot(device)
        desktop_pdf._layout = wrapped_layout
        desktop_pdf._release_accelerator = wrapped_release
        try:
            summary = desktop_pdf.convert(pdf_path, run_dir, ocr=True, ocr_model=ocr_model)
        finally:
            desktop_pdf._layout = orig_layout
            desktop_pdf._release_accelerator = orig_release
        ocr_snap = _snapshot(device)
        orig_release(device)
        post_release = _snapshot(device)
    return {
        "ocr_model": ocr_model,
        "release_between": release_between,
        "device_selected": device,
        "summary": summary,
        "before": before,
        "layout": layout_snap,
        "after_layout_release": after_release_snap,
        "ocr": ocr_snap,
        "post_release": post_release,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Measure FREE Desktop Layout + OCR VRAM peaks on synthetic PDFs.")
    parser.add_argument("--models", nargs="+", default=["surya", "granite_docling_v2_2b"],
                        choices=["surya", "granite_docling_v2_2b"])
    parser.add_argument("--dense", action="store_true", help="Generate a dense synthetic scanned page.")
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as tmp:
        sample = Path(tmp) / "synthetic.pdf"
        _make_synthetic_scan_pdf(sample, dense=args.dense)
        results = []
        for model in args.models:
            for release_between in (False, True):
                results.append(measure_one(sample, model, release_between))
    print(json.dumps({"results": results}, indent=2))


if __name__ == "__main__":
    main()
