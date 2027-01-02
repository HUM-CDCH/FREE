"""Black-box acceptance & regression tests for R2: KEI_NO_DOTENV / pilot runner env,
scan_mark PAD_PX out-of-bounds clipping, and coarse OCR Table placement in value_mark."""
from __future__ import annotations

import os
import subprocess
import sys
from collections import OrderedDict
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

from kei_exp import files
from kei_exp.kie import local_ocr
from kei_exp.kie.extract import scan_mark
from kei_exp.kie.extract.scan_mark import GROW_PX, PAD_PX, Scan, Word
from kei_exp.kie.extract.value_mark import SCALE, place_links
from kei_exp.kie.passages import Passage
from kei_exp.pagefile import PageTable, TableCell
from tests.test_value_mark import located, write_pdf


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

    # Disabling dotenv discovery leaves service OCR enabled.
    monkeypatch.setenv("KEI_NO_DOTENV", "1")
    assert scan_mark.available() and not scan_mark.available(desktop=True)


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

    def padded(text, x0, y0, x1, y1):
        return Word(text, (x0 + PAD_PX, y0 + PAD_PX, x1 + PAD_PX, y1 + PAD_PX), (0,))

    reading = [
        padded("LEFT_OUT", -30, 10, 0, 30),
        padded("TOP_OUT", 20, -20, 50, 0),
        padded("RIGHT_OUT", 220, 10, 250, 30),
        padded("BOT_OUT", 20, 60, 50, 80),
        padded("opening", -4, -2, 55, 35),
        padded("amber", 70, 15, 120, 35),
        padded("closing", 140, 15, 224, 62),
    ]
    monkeypatch.setattr(local_ocr, "read_words", lambda *args, **kwargs: reading)

    words = scan_mark.read(crop)
    assert words is not None
    assert [w.text for w in words] == ["opening", "amber", "closing"]
    assert words[0].box == (0, 0, 55, 35)
    assert words[1].box == (70, 15, 120, 35)
    assert words[2].box == (140, 15, 220, 60)

    # Clipping an edge word still permits a clean interior match.
    scan_obj = Scan("opening amber closing", words, (width, height))
    assert scan_obj.refusal is None
    assert scan_obj.place([(8, 13)]) == [(70 - GROW_PX, 15 - GROW_PX, 120 + GROW_PX, 35 + GROW_PX)]

    # The grown boxes of the clipped words would cross the crop edge.
    assert scan_obj.place([(0, 7)]) == "at the crop's edge"
    assert scan_obj.place([(14, 21)]) == "at the crop's edge"

    # Unclipped input remains invalid for direct callers of Scan.
    direct_out = Scan("amber", [Word("amber", (-1, 15, 50, 35), (1, 1, 1, 1))], (width, height))
    assert direct_out.place([(0, 5)]) == "word outside the crop"
    assert scan_mark.MARGIN_PX == 6


@pytest.mark.parametrize("height,width", [(225, 2455), (2549, 310), (225, 2550), (2550, 2550)])
def test_long_crops_trim_only_the_border_and_keep_original_coordinates(height, width, monkeypatch):
    crop = np.full((height, width), 237, dtype=np.uint8)
    crop[30:70, 50:120] = 0

    def recognize(padded, **kwargs):
        assert max(padded.shape) <= local_ocr.MAX_EDGE
        y, x = np.where(padded == 0)
        assert len(x) == 40 * 70
        return [Word("4250", (min(x), min(y), max(x) + 1, max(y) + 1), (0,))]

    monkeypatch.setattr(local_ocr, "read_words", recognize)
    assert scan_mark.read(crop) == [Word("4250", (50, 30, 120, 70), (0,))]
    assert scan_mark.read(np.zeros((225, local_ocr.MAX_EDGE + 1), dtype=np.uint8)) == []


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
    monkeypatch.setattr(scan_mark, "_READINGS", OrderedDict())

    def fake_read(crop, *, desktop=False, seconds=scan_mark.SECONDS):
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
