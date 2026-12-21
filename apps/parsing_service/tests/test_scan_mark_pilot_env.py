"""Black-box acceptance & regression tests for R2: KEI_NO_DOTENV / pilot runner env,
scan_mark PAD_PX out-of-bounds clipping, and coarse OCR Table placement in value_mark."""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image, ImageDraw

from kei_exp import files
from kei_exp.kie.extract import desktop_tesseract, scan_mark
from kei_exp.kie.extract.scan_mark import GROW_PX, PAD_PX, MARGIN_PX, Scan, Word
from kei_exp.kie.extract.value_mark import SCALE, place_links
from kei_exp.kie.passages import Passage
from kei_exp.pagefile import PageTable, TableCell
from tests.test_value_mark import block, located, write_pdf


def _tsv_output(rows: list[tuple[str, int, int, int, int, tuple[int, int, int, int]]]) -> bytes:
    """Build synthetic Tesseract TSV bytes from `(text, wx0, wy0, wx1, wy1, line_id)` in crop coords (pre-PAD_PX)."""
    header = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext"
    lines = [header]
    for idx, (text, wx0, wy0, wx1, wy1, line_id) in enumerate(rows, 1):
        p, b, par, ln = line_id
        left = wx0 + PAD_PX
        top = wy0 + PAD_PX
        width = wx1 - wx0
        height = wy1 - wy0
        lines.append(f"5\t{p}\t{b}\t{par}\t{ln}\t{idx}\t{left}\t{top}\t{width}\t{height}\t95\t{text}")
    return ("\n".join(lines) + "\n").encode("utf-8")


def test_kei_no_dotenv_skips_dotenv_while_keeping_service_scan_mark_available(tmp_path, monkeypatch):
    dotenv = tmp_path / ".env"
    dotenv.write_text("PILOT_SECRET_MARKER=loaded_from_dotenv\n", encoding="utf-8")

    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PILOT_SECRET_MARKER", raising=False)
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    monkeypatch.setenv("KEI_NO_DOTENV", "1")

    # 1) Default path=None skips .env when KEI_NO_DOTENV="1"
    files.load_dotenv()
    assert "PILOT_SECRET_MARKER" not in os.environ

    # 2) Explicit path still loads when asked explicitly
    files.load_dotenv(dotenv)
    assert os.environ.get("PILOT_SECRET_MARKER") == "loaded_from_dotenv"

    # 3) Without KEI_NO_DOTENV or FREE_DESKTOP, path=None loads .env from cwd
    monkeypatch.delenv("PILOT_SECRET_MARKER", raising=False)
    monkeypatch.delenv("KEI_NO_DOTENV", raising=False)
    files.load_dotenv()
    assert os.environ.get("PILOT_SECRET_MARKER") == "loaded_from_dotenv"

    # 4) With KEI_NO_DOTENV="1" and FREE_DESKTOP unset, scan_mark.available() uses _service_available(),
    #    NOT desktop_tesseract.installed()!
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.setenv("KEI_NO_DOTENV", "1")
    scan_mark._service_available.cache_clear()
    monkeypatch.setattr(
        desktop_tesseract,
        "installed",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("Desktop mode must not be used")),
    )
    monkeypatch.setattr(
        scan_mark.subprocess,
        "run",
        lambda *a, **kw: SimpleNamespace(stdout="eng\ndan\ndeu\nfra\n", returncode=0),
    )
    try:
        assert scan_mark.available() is True
    finally:
        scan_mark._service_available.cache_clear()


@pytest.mark.parametrize("module_name", ["infer_pilot", "infer_base"])
def test_pilot_runners_set_kei_no_dotenv_and_leave_free_desktop_unset(module_name):
    pilot_dir = Path(__file__).resolve().parents[3] / "tools" / "extractbench-pilot"
    env = os.environ.copy()
    env.pop("FREE_DESKTOP", None)
    env.pop("KEI_NO_DOTENV", None)
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{pilot_dir}{os.pathsep}{existing_pp}" if existing_pp else str(pilot_dir)

    script = (
        f"import os, {module_name}; "
        "assert os.environ.get('KEI_NO_DOTENV') == '1', os.environ.get('KEI_NO_DOTENV'); "
        "assert 'FREE_DESKTOP' not in os.environ, os.environ.get('FREE_DESKTOP')"
    )
    proc = subprocess.run([sys.executable, "-c", script], env=env, capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"{module_name} env check failed:\nstdout={proc.stdout}\nstderr={proc.stderr}"


def test_scan_mark_read_drops_outside_and_clamps_pad_px_overshoot_while_preserving_edge_refusal(monkeypatch):
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    width, height = 220, 60
    crop = np.full((height, width), 255, dtype=np.uint8)

    tsv = _tsv_output([
        # Wholly outside left / top / right / bottom -> all must be discarded
        ("LEFT_OUT", -30, 10, 0, 30, (1, 1, 1, 1)),
        ("TOP_OUT", 20, -20, 50, 0, (1, 1, 1, 1)),
        ("RIGHT_OUT", 220, 10, 250, 30, (1, 1, 1, 1)),
        ("BOT_OUT", 20, 60, 50, 80, (1, 1, 1, 1)),
        # Partially extending into PAD_PX on left/bottom -> clamped to [0, width] x [0, height]
        ("opening", -4, 15, 55, 35, (1, 1, 1, 1)),
        # Clean interior word
        ("amber", 70, 15, 120, 35, (1, 1, 1, 1)),
        # Partially extending into PAD_PX on right -> clamped to [0, width] x [0, height]
        ("closing", 140, 15, 224, 35, (1, 1, 1, 1)),
    ])
    monkeypatch.setattr(
        scan_mark.subprocess,
        "run",
        lambda *a, **kw: SimpleNamespace(returncode=0, stdout=tsv, stderr=b""),
    )

    words = scan_mark.read(crop)
    assert words is not None
    assert [w.text for w in words] == ["opening", "amber", "closing"]
    assert words[0].box == (0, 15, 55, 35)
    assert words[1].box == (70, 15, 120, 35)
    assert words[2].box == (140, 15, 220, 35)

    # Scan does NOT fail the entire block with "word outside the crop"; interior "amber" places cleanly!
    scan_obj = Scan("opening amber closing", words, (width, height))
    assert scan_obj.refusal is None
    assert scan_obj.place([(8, 13)]) == [(70 - GROW_PX, 15 - GROW_PX, 120 + GROW_PX, 35 + GROW_PX)]

    # Edge-clamped words STILL trigger per-value "at the crop's edge" refusal in Scan.place!
    assert scan_obj.place([(0, 7)]) == "at the crop's edge"
    assert scan_obj.place([(14, 21)]) == "at the crop's edge"

    # Direct Scan() calls still preserve Scan._disorder ("word outside the crop")
    direct_out = Scan("amber", [Word("amber", (-1, 15, 50, 35), (1, 1, 1, 1))], (width, height))
    assert direct_out.place([(0, 5)]) == "word outside the crop"
    assert scan_mark.MARGIN_PX == 6


def test_value_mark_place_links_allows_coarse_ocr_table_while_refusing_native_and_celled_tables(
        tmp_path, monkeypatch):
    # Create a pure scanned PDF (dark ink on white page, no native text layer)
    page_img = Image.new("L", (round(612 * SCALE), round(792 * SCALE)), 255)
    draw = ImageDraw.Draw(page_img)
    # Paint dark ink inside the table crop region so crop has ink
    x0_pt, y0_pt, x1_pt, y1_pt = 60.0, 90.0, 420.0, 160.0
    draw.rectangle(
        [round(x0_pt * SCALE) + 10, round(y0_pt * SCALE) + 10, round(x1_pt * SCALE) - 10, round(y1_pt * SCALE) - 10],
        fill=0,
    )
    pdf = write_pdf(tmp_path / "scan.pdf", [[]], scan=np.array(page_img))

    monkeypatch.setattr(scan_mark, "available", lambda: True)
    with scan_mark._LOCK:
        scan_mark._READINGS.clear()

    def fake_read(crop, *, desktop=False, seconds=scan_mark.SECONDS):
        h, w = crop.shape
        # Place three well-separated words cleanly inside the crop (clear of edge + GROW_PX)
        return [
            Word("Item", (20, 20, 80, 45), (1, 1, 1, 1)),
            Word("Total", (100, 20, 180, 45), (1, 1, 1, 1)),
            Word("1250", (200, 20, 280, 45), (1, 1, 1, 1)),
        ]

    monkeypatch.setattr(scan_mark, "read", fake_read)

    # 1) Coarse OCR Table (ocr=True, table=None): ALLOWED -> value_boxes_pt placed via scan_mark!
    coarse_ocr_table = Passage(
        id="p1_s0", page=1, index=0, text="Item Total 1250", label="Table",
        bbox_pt=(x0_pt, y0_pt, x1_pt, y1_pt), extent="block", ocr=True, table=None,
    )
    link_ocr = located(coarse_ocr_table, "1250")
    from kei_exp.kie.extract.unified import UnifiedOptions, mark_passages
    assert not mark_passages([coarse_ocr_table], UnifiedOptions(defaults=12))
    current = mark_passages([coarse_ocr_table], UnifiedOptions(defaults=12, entry_version=13))
    counts_ocr = place_links([link_ocr], current, pdf)
    assert counts_ocr == {"spans": 1, "placed": 1, "scan": 1}
    assert len(link_ocr.get("value_boxes_pt") or []) == 1

    # 2) Native uncelled Table (ocr=False, table=None): REFUSED
    native_uncelled_table = Passage(
        id="p1_s0", page=1, index=0, text="Item Total 1250", label="Table",
        bbox_pt=(x0_pt, y0_pt, x1_pt, y1_pt), extent="block", ocr=False, table=None,
    )
    link_native = located(native_uncelled_table, "1250")
    counts_native = place_links([link_native], [native_uncelled_table], pdf)
    assert counts_native == {"spans": 0, "placed": 0}
    assert "value_boxes_pt" not in link_native

    # 3) Celled Table (ocr=True, table=PageTable(...)) with un-celled link (cell=None): REFUSED
    celled_table = Passage(
        id="p1_s0", page=1, index=0, text="Item Total 1250", label="Table",
        bbox_pt=(x0_pt, y0_pt, x1_pt, y1_pt), extent="block", ocr=True,
        table=PageTable(
            rows=1,
            columns=3,
            cells=[
                TableCell(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, role=None,
                          text="Item", start=0, end=4, bbox_pt=(65.0, 95.0, 110.0, 115.0)),
                TableCell(cell_id="r0_c1", row=0, column=1, rowspan=1, colspan=1, role=None,
                          text="Total", start=5, end=10, bbox_pt=(120.0, 95.0, 170.0, 115.0)),
                TableCell(cell_id="r0_c2", row=0, column=2, rowspan=1, colspan=1, role=None,
                          text="1250", start=11, end=15, bbox_pt=(180.0, 95.0, 240.0, 115.0)),
            ],
            producer="surya",
        ),
    )
    link_celled = located(celled_table, "1250", cell=None)
    counts_celled = place_links([link_celled], [celled_table], pdf)
    assert counts_celled == {"spans": 0, "placed": 0}
    assert "value_boxes_pt" not in link_celled
