"""Synthetic checks of Paddle preprocessing, geometry, HTTP clients and canonical v5 results."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import adapter_constraints
import infer_pilot
import numpy as np
import paddle_doclayout_server as doclayout_srv
import paddle_result as pr
import prep_paddleocr_vl as pvl
import prep_pp_structurev3 as pps
import pypdfium2 as pdfium
import pytest
import requests
import yaml
from kei_exp.kie.passages import project as project_evidence
from kei_exp.pagefile import (
    RESULT_VERSION,
    ResultError,
    load_result,
)
from kei_exp.pagefile import Result as KeiResult
from kei_exp.pagefile import result_digest as kei_result_digest
from PIL import Image
from pydantic import ValidationError

PILOT_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PILOT_DIR.parents[1]

HEX64_A = "a" * 64
HEX64_B = "b" * 64
SHA40_A = "1" * 40
SHA40_B = "2" * 40
SHA40_C = "3" * 40
SHA40_D = "4" * 40


def _make_synthetic_pdf(path: Path, *, pages: int = 2, width_pt: float = 612.0, height_pt: float = 792.0) -> Path:
    """Create a tiny valid multi-page blank PDF via pypdfium2 (zero external data)."""
    doc = pdfium.PdfDocument.new()
    try:
        for _ in range(pages):
            doc.new_page(width_pt, height_pt)
        doc.save(str(path))
    finally:
        doc.close()
    return path


def _synthetic_pp_structure_recipe(source_sha: str) -> dict[str, Any]:
    return pps.build_pp_structurev3_recipe(
        source_sha256=source_sha,
        config=pps.PPStructureConfig(dpi=250, device="gpu:0", lang="en", layout_model="PP-DocLayout_plus-L"),
        versions={
            "python": "3.12.0",
            "pydantic": "2.13.5",
            "pillow": "11.0.0",
            "pypdfium2": "5.13.0",
            "paddleocr": "3.8.0",
            "paddlex": "3.8.0",
            "paddlepaddle-gpu": "3.4.0",
        },
        model_hashes={"PP-DocLayout_plus-L/inference.pdiparams": HEX64_A},
        models_meta={"PP-DocLayout_plus-L": {"id": "PP-DocLayout_plus-L", "file_count": 1, "dir_sha256": HEX64_B}},
    )


# ---------------------------------------------------------------------------
# 1. Zero Paddle runtime imports at import time
# ---------------------------------------------------------------------------


def test_adapters_have_zero_paddle_imports_at_import_time() -> None:
    code = (
        "import sys; "
        f"sys.path.insert(0, {str(PILOT_DIR)!r}); "
        "import paddle_result, prep_pp_structurev3, prep_paddleocr_vl, paddle_doclayout_server; "
        "bad = [m for m in sys.modules if m == 'paddle' or m.startswith(('paddle.', 'paddleocr', 'paddlex'))]; "
        "assert not bad, f'unexpected paddle imports: {bad}'; "
        "assert 'kei_exp' not in sys.modules, 'paddle adapters must not import kei_exp at import time'"
    )
    proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"stderr={proc.stderr}\nstdout={proc.stdout}"


# ---------------------------------------------------------------------------
# 2. paddle_result.py RESULT_VERSION = 5 strict conformance & fail-closed checks
# ---------------------------------------------------------------------------


def test_paddle_result_coordinate_conversion_and_clamping() -> None:
    size_pt = (612.0, 792.0)
    pts = pr.pixel_box_to_points([250, 500, 750, 1000], size_pt=size_pt, dpi=250)
    assert pts is not None
    assert pts == pytest.approx((72.0, 144.0, 216.0, 288.0))

    quad_flat = [250, 500, 750, 500, 750, 1000, 250, 1000]
    quad_pts = [[250, 500], [750, 500], [750, 1000], [250, 1000]]
    assert pr.pixel_box_to_points(quad_flat, size_pt=size_pt, dpi=250) == pytest.approx(pts)
    assert pr.pixel_box_to_points(quad_pts, size_pt=size_pt, dpi=250) == pytest.approx(pts)

    clamped = pr.pixel_box_to_points([-50, -20, 5000, 6000], size_pt=size_pt, dpi=250, clamp=True)
    assert clamped == (0.0, 0.0, 612.0, 792.0)

    assert pr.pixel_box_to_points([100, 100, 100, 200], size_pt=size_pt, dpi=250) is None
    assert pr.pixel_box_to_points([float("nan"), 0, 10, 10], size_pt=size_pt, dpi=250) is None


def test_paddle_result_roundtrip_strict_kei_pagefile_and_digests(tmp_path: Path) -> None:
    pdf_path = _make_synthetic_pdf(tmp_path / "source.pdf", pages=1, width_pt=612.0, height_pt=792.0)
    source_sha = pr.sha256_file(pdf_path)
    recipe = _synthetic_pp_structure_recipe(source_sha)

    table_html = (
        "<table>"
        "<tr><th>Item</th><th colspan='2'>Metrics</th></tr>"
        "<tr><th scope='row' rowspan='2'>Alpha</th><td>10</td><td>20</td></tr>"
        "<tr><td>30</td><td>40</td></tr>"
        "</table>"
    )
    cell_boxes = [
        (50.0, 200.0, 150.0, 220.0),
        (150.0, 200.0, 350.0, 220.0),
        (50.0, 220.0, 150.0, 260.0),
        (150.0, 220.0, 250.0, 240.0),
        (250.0, 220.0, 350.0, 240.0),
        (150.0, 240.0, 250.0, 260.0),
        (250.0, 240.0, 350.0, 260.0),
    ]
    clean_html, table_text, page_table, tbl_warnings = pr.build_page_table(
        table_html,
        producer="pp_structurev3",
        cell_boxes_pt=cell_boxes,
        size_pt=(612.0, 792.0),
        table_bbox_pt=(50.0, 200.0, 350.0, 260.0),
    )
    assert not tbl_warnings
    assert page_table is not None
    assert page_table.rows == 3
    assert page_table.columns == 3
    assert [c.cell_id for c in page_table.cells] == ["r0_c0", "r0_c1", "r1_c0", "r1_c1", "r1_c2", "r2_c1", "r2_c2"]
    assert page_table.cells[0].role == "column_header"
    assert page_table.cells[1].colspan == 2
    assert page_table.cells[2].rowspan == 2 and page_table.cells[2].role == "row_header"
    assert all(c.bbox_pt == exp for c, exp in zip(page_table.cells, cell_boxes))

    multi_boxes = ((50.0, 80.0, 240.0, 95.0), (50.0, 98.0, 210.0, 113.0))
    seg_heading = pr.build_segment(
        label="Title",
        bbox_pt=(50.0, 40.0, 300.0, 68.0),
        bbox_px=(173.6, 138.9, 1041.7, 236.1),
        text="Quarterly Report",
        crop=1,
    )
    seg_multi = pr.build_segment(
        label="Text",
        bbox_pt=multi_boxes[0],
        bbox_px=(173.6, 277.8, 833.3, 329.9),
        text="First line\nSecond line",
        crop=1,
        boxes_pt=multi_boxes,
    )
    seg_table = pr.build_segment(
        label="Table",
        bbox_pt=(50.0, 200.0, 350.0, 260.0),
        bbox_px=(173.6, 694.4, 1215.3, 902.8),
        text=table_text,
        html=clean_html,
        crop=1,
        table=page_table,
    )

    crop = pr.CropResult(
        crop=1,
        kind="page",
        order=0,
        bbox_pt=(0.0, 0.0, 612.0, 792.0),
        origin_pt=(0.0, 0.0),
        pt_per_px=(72.0 / 250.0, 72.0 / 250.0),
        image_px=(2125, 2750),
        seconds=0.42,
    )
    draft = pr.PageDraft(page=1, size_pt=(612.0, 792.0), crops=[crop], segments=[seg_heading, seg_multi, seg_table])

    parse_dir = tmp_path / "parse_doc"
    manifest = pr.write_parse_directory(
        parse_dir,
        source_pdf=pdf_path,
        pages=[draft],
        recipe=recipe,
        page_count=1,
        seconds=0.5,
    )

    raw_manifest = json.loads((parse_dir / "result" / "result.json").read_text(encoding="utf-8"))
    validated = KeiResult.model_validate(raw_manifest)
    assert validated.result_version == RESULT_VERSION == 5
    assert validated.status == "success"

    # adding an unknown extra field to an otherwise-valid manifest must fail specifically on extra="forbid"
    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        KeiResult.model_validate({**raw_manifest, "unexpected_extra_field": True})

    page_bytes = (parse_dir / "result" / "pages" / "1.json").read_bytes()
    expected_page_sha = hashlib.sha256(page_bytes).hexdigest()
    assert validated.pages[1].sha256 == expected_page_sha
    assert validated.digest == kei_result_digest({1: expected_page_sha})

    loaded = load_result(
        parse_dir / "result",
        source_sha256=source_sha,
        transcriber="pp_structurev3",
        page_source="pdf",
        require_complete=True,
    )
    assert loaded.manifest.generation == manifest.generation
    assert len(loaded.pages[1].segments) == 3
    assert loaded.pages[1].segments[1].boxes_pt == multi_boxes
    assert loaded.pages[1].segments[2].table is not None
    assert loaded.pages[1].segments[2].table.cells[0].bbox_pt == cell_boxes[0]

    # Tampering with page JSON fails closed in load_result
    (parse_dir / "result" / "pages" / "1.json").write_bytes(page_bytes + b" ")
    with pytest.raises(ResultError, match="hashes to"):
        load_result(parse_dir / "result", require_complete=True)


def test_paddle_result_rejects_invalid_boxes_pt_bad_stage_sha_and_max_files_overflow(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="boxes_pt"):
        pr.build_segment(
            label="Text",
            bbox_pt=(10.0, 10.0, 50.0, 20.0),
            bbox_px=(10.0, 10.0, 50.0, 20.0),
            text="Mismatch",
            boxes_pt=((20.0, 10.0, 50.0, 20.0), (20.0, 25.0, 50.0, 35.0)),
        )

    # _stage_input_pdf verifies expected_sha256 after staging and rejects a bad copy before publication
    src_pdf = _make_synthetic_pdf(tmp_path / "src.pdf", pages=1)
    dest_pdf = tmp_path / "staged" / "input.pdf"
    with pytest.raises(ValueError, match="SHA-256"):
        pr._stage_input_pdf(src_pdf, dest_pdf, expected_sha256="0" * 64)
    assert not dest_pdf.exists()

    # hash_model_directory fails closed instead of silently truncating when max_files is exceeded
    model_dir = tmp_path / "huge_model"
    model_dir.mkdir()
    for idx in range(4):
        (model_dir / f"w_{idx}.onnx").write_bytes(f"w{idx}".encode())
    with pytest.raises(ValueError, match="max_files"):
        pr.hash_model_directory(model_dir, max_files=2)


def test_paddle_result_incomplete_page_fails_closed_and_sets_stop_none(tmp_path: Path) -> None:
    pdf_path = _make_synthetic_pdf(tmp_path / "src.pdf", pages=2)
    source_sha = pr.sha256_file(pdf_path)
    recipe = _synthetic_pp_structure_recipe(source_sha)

    ok_page = pr.PageDraft(
        page=1,
        size_pt=(612.0, 792.0),
        crops=[
            pr.CropResult(
                crop=1,
                kind="page",
                order=0,
                bbox_pt=(0.0, 0.0, 612.0, 792.0),
                origin_pt=(0.0, 0.0),
                pt_per_px=(72.0 / 250.0, 72.0 / 250.0),
                image_px=(2125, 2750),
            )
        ],
        segments=[
            pr.build_segment(
                label="Text",
                bbox_pt=(50.0, 50.0, 200.0, 70.0),
                bbox_px=(173.0, 173.0, 694.0, 243.0),
                text="Healthy page one",
                crop=1,
            )
        ],
    )
    failed_page = pr.make_failed_page(page=2, size_pt=(612.0, 792.0), reason="synthetic crop timeout", crop_ordinal=2)
    # failed page CropResult.stop must be None (not "error")
    assert failed_page.crops[0].stop is None

    parse_dir = tmp_path / "incomplete_parse"
    manifest = pr.write_parse_directory(
        parse_dir,
        source_pdf=pdf_path,
        pages=[ok_page, failed_page],
        recipe=recipe,
        page_count=2,
        seconds=1.2,
    )
    assert manifest.status == "incomplete"
    assert manifest.incomplete and "synthetic crop timeout" in manifest.incomplete

    with pytest.raises(ResultError, match="incomplete"):
        load_result(parse_dir / "result", require_complete=True)
    partial = load_result(parse_dir / "result", require_complete=False)
    assert partial.pages[1].complete is True
    assert partial.pages[2].complete is False
    assert partial.pages[2].units[0].crops[0].stop is None

    time_data = json.loads((parse_dir / "time.json").read_text(encoding="utf-8"))
    assert time_data["incompletePages"] == [2]
    assert time_data["status"] == "incomplete"


# ---------------------------------------------------------------------------
# 3. prep_pp_structurev3.py transformation
# ---------------------------------------------------------------------------


def test_pp_structurev3_transforms_tables_and_fails_closed_on_reordered_or_padded_cell_boxes(tmp_path: Path) -> None:
    pdf_path = _make_synthetic_pdf(tmp_path / "synth_pps.pdf", pages=3, width_pt=612.0, height_pt=792.0)
    img_px = (2125, 2750)  # 250 dpi on 8.5 x 11 in

    table_ok_html = (
        "<html><body><table>"
        "<tr><th colspan='2'>Summary</th></tr>"
        "<tr><td rowspan='2'>Dept</td><td>Q1</td></tr>"
        "<tr><td>Q2</td></tr>"
        "</table></body></html>"
    )
    page1_payload = {
        "parsing_res_list": [
            {"block_label": "doc_title", "block_content": "Annual Ledger", "block_bbox": [100, 100, 1200, 200], "block_score": 0.99},
            {"block_label": "paragraph_title", "block_content": "1. Overview", "block_bbox": [100, 250, 900, 320]},
            {"block_label": "text", "block_content": "Net total was 420 USD.", "block_bbox": [100, 350, 1400, 420]},
            {"block_label": "table", "block_content": table_ok_html, "block_bbox": [100, 500, 1500, 950]},
        ],
        "table_res_list": [
            {
                "pred_html": table_ok_html,
                "cell_box_list": [
                    [100, 500, 1500, 620],
                    [100, 620, 700, 950],
                    [700, 620, 1500, 785],
                    [700, 785, 1500, 950],
                ],
            }
        ],
    }

    # Same count (4 boxes for 4 cells), but rowspan box swapped with Q1 box (upstream y/x sort reorder!) -> MUST drop all cell boxes!
    page2_payload = {
        "parsing_res_list": [
            {"block_label": "table", "block_content": table_ok_html, "block_bbox": [100, 500, 1500, 950]},
        ],
        "table_res_list": [
            {
                "pred_html": table_ok_html,
                "cell_box_list": [
                    [100, 500, 1500, 620],
                    [700, 620, 1500, 785],  # swapped Q1 into rowspan Dept slot!
                    [100, 620, 700, 950],   # swapped Dept into Q1 slot!
                    [700, 785, 1500, 950],
                ],
            }
        ],
    }

    # Padded duplicate cell box with matching count (4 boxes for 4 cells) -> MUST drop all cell boxes!
    table_2x2_html = "<table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>"
    page3_payload = {
        "parsing_res_list": [
            {"block_label": "table", "block_content": table_2x2_html, "block_bbox": [100, 400, 1200, 800]},
        ],
        "table_res_list": [
            {
                "pred_html": table_2x2_html,
                "cell_box_list": [
                    [100, 400, 600, 600],
                    [600, 400, 1200, 600],
                    [100, 600, 600, 800],
                    [100, 600, 600, 800],  # duplicate padded box!
                ],
            }
        ],
    }

    # Cache with BOTH active model AND unrelated model (from paddle-doclayout) -> only active model hashed!
    cache_dir = tmp_path / "paddlex_cache"
    active_dir = cache_dir / "official_models" / "PP-DocLayout_plus-L"
    active_dir.mkdir(parents=True)
    (active_dir / "inference.pdiparams").write_bytes(b"active-layout-weights")
    unrelated_dir = cache_dir / "official_models" / "PP-DocLayoutV4"
    unrelated_dir.mkdir(parents=True)
    (unrelated_dir / "inference.pdiparams").write_bytes(b"unrelated-vl-layout-weights")

    config = pps.PPStructureConfig(dpi=250, device="cpu", layout_model="PP-DocLayout_plus-L", model_cache_dir=cache_dir)
    rendered = (
        3,
        [
            (1, (612.0, 792.0), img_px, "page-1-img", None),
            (2, (612.0, 792.0), img_px, "page-2-img", None),
            (3, (612.0, 792.0), img_px, "page-3-img", None),
        ],
    )
    responses = {"page-1-img": [page1_payload], "page-2-img": [page2_payload], "page-3-img": [page3_payload]}
    versions = {
        "python": "3.12.0",
        "pydantic": "2.13.5",
        "pillow": "11.0.0",
        "pypdfium2": "5.13.0",
        "paddleocr": "3.8.0",
        "paddlex": "3.8.0",
        "paddlepaddle": "3.4.0",
    }

    parse_dir = tmp_path / "pps_parse"
    manifest = pps.prepare_pdf_with_runner(
        pdf_path=pdf_path,
        parse_dir=parse_dir,
        config=config,
        predict_page=lambda img: responses[img],
        rendered_pages=rendered,
        versions=versions,
        active_models=("PP-DocLayout_plus-L",),
    )
    assert manifest.status == "success"
    assert "PP-DocLayout_plus-L/inference.pdiparams" in manifest.recipe["model_hashes"]
    assert not any("PP-DocLayoutV4" in k for k in manifest.recipe["model_hashes"])
    assert manifest.recipe["ocr_revision"].startswith("sha256:")
    assert manifest.effective["cell_geometry"] == "dropped"
    assert manifest.effective["cell_geometry_stats"]["tables"] == 3
    assert manifest.effective["cell_geometry_stats"]["kept"] == 1
    assert manifest.effective["cell_geometry_stats"]["dropped"] == 2

    loaded = load_result(parse_dir / "result", require_complete=True)
    infer_pilot._validate_recipe_ocr(
        loaded.manifest.recipe,
        ocr_model="PaddlePaddle/PP-StructureV3",
        ocr_revision=loaded.manifest.recipe["ocr_revision"],
    )

    # Page 1 kept valid cell bboxes
    p1_tbl = loaded.pages[1].segments[3].table
    assert p1_tbl is not None and all(c.bbox_pt is not None for c in p1_tbl.cells)
    # Page 2 (rowspan reorder) and Page 3 (duplicate padded box) dropped ALL cell bboxes fail-closed
    for page_no in (2, 3):
        tbl = loaded.pages[page_no].segments[0].table
        assert tbl is not None
        assert all(c.bbox_pt is None for c in tbl.cells)
        assert any("cell_geometry: dropped" in w for w in loaded.pages[page_no].warnings)


def test_pp_structurev3_orientation_unwarp_rejected_and_ndarray_and_env_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Config rejects orientation classify and unwarping flags
    with pytest.raises(ValueError, match="use_doc_orientation_classify"):
        pps.PPStructureConfig(use_doc_orientation_classify=True)
    with pytest.raises(ValueError, match="use_doc_unwarping"):
        pps.PPStructureConfig(use_doc_unwarping=True)

    # Page payload with nonzero detected angle is marked incomplete fail-closed
    rotated_draft = pps.convert_page_payload(
        {
            "doc_preprocessor_res": {"angle": 90, "use_doc_unwarping": False},
            "parsing_res_list": [{"block_label": "text", "block_content": "Rotated", "block_bbox": [50, 50, 400, 120]}],
        },
        page=1,
        size_pt=(612.0, 792.0),
        image_px=(2125, 2750),
    )
    assert rotated_draft.complete is False
    assert any("angle=90" in w for w in rotated_draft.warnings)

    # PaddleX 3.x angle=-1 sentinel (orientation disabled) is accepted as complete; real negative rotation (-90) fails closed
    sentinel_draft = pps.convert_page_payload(
        {
            "doc_preprocessor_res": {"angle": -1, "use_doc_unwarping": False},
            "parsing_res_list": [{"block_label": "text", "block_content": "Unrotated", "block_bbox": [50, 50, 400, 120]}],
        },
        page=1,
        size_pt=(612.0, 792.0),
        image_px=(2125, 2750),
    )
    assert sentinel_draft.complete is True
    neg_rot = pps.convert_page_payload(
        {
            "doc_preprocessor_res": {"angle": -90, "use_doc_unwarping": False},
            "parsing_res_list": [{"block_label": "text", "block_content": "NegRot", "block_bbox": [50, 50, 400, 120]}],
        },
        page=1,
        size_pt=(612.0, 792.0),
        image_px=(2125, 2750),
    )
    assert neg_rot.complete is False

    # overall_ocr_res fallback handles numpy ndarray rec_scores & rec_boxes without ValueError
    ndarray_payload = {
        "parsing_res_list": [],
        "overall_ocr_res": {
            "rec_texts": np.array(["Line One", "Line Two"]),
            "rec_scores": np.array([0.98, 0.95]),
            "rec_boxes": np.array([[100, 100, 600, 180], [100, 220, 650, 300]]),
        },
    }
    draft_nd = pps.convert_page_payload(
        ndarray_payload,
        page=1,
        size_pt=(612.0, 792.0),
        image_px=(2125, 2750),
    )
    assert draft_nd.complete is True
    assert [s.text for s in draft_nd.segments] == ["Line One", "Line Two"]
    assert draft_nd.segments[0].confidence == pytest.approx(0.98)

    # generic KEI_OCR_REVISION (for Surya) must NOT leak into PP-StructureV3 recipes
    monkeypatch.setenv("KEI_OCR_REVISION", "surya-should-not-leak")
    monkeypatch.delenv("PP_STRUCTUREV3_REVISION", raising=False)
    cpu_cfg = pps.PPStructureConfig(device="cpu")
    assert cpu_cfg.effective_cpu_threads == 1
    assert cpu_cfg.effective_text_det_limit_side_len == 960
    assert cpu_cfg.effective_text_det_limit_type == "max"
    cpu_rec_cfg = cpu_cfg.to_recipe_config()
    assert cpu_rec_cfg["cpu_threads"] == 1
    assert cpu_rec_cfg["text_det_limit_side_len"] == 960
    assert cpu_rec_cfg["text_det_limit_type"] == "max"
    gpu_cfg = pps.PPStructureConfig(device="gpu:0")
    assert gpu_cfg.effective_text_det_limit_side_len is None and gpu_cfg.effective_text_det_limit_type is None
    with pytest.raises(ValueError, match="text_det_limit_side_len"):
        pps.PPStructureConfig(text_det_limit_side_len=0)
    with pytest.raises(ValueError, match="text_det_limit_type"):
        pps.PPStructureConfig(text_det_limit_type="avg")
    rec = pps.build_pp_structurev3_recipe(
        source_sha256=HEX64_A,
        config=cpu_cfg,
        versions={"paddleocr": "3.8.0", "paddlepaddle": "3.4.0"},
        model_hashes={"PP-DocLayout_plus-L/w.pdiparams": HEX64_B},
    )
    assert rec["ocr_revision"] != "surya-should-not-leak"
    assert rec["ocr_revision"].startswith("sha256:")

    # Spark GB10 preflight guards: --extra-index-url, tokenizers<1, single-thread OpenBLAS
    df_pps = (PILOT_DIR / "docker" / "Dockerfile.pp-structurev3").read_text(encoding="utf-8")
    assert "--extra-index-url" in df_pps and " -i " not in df_pps
    assert "OPENBLAS_NUM_THREADS=1" in df_pps
    req_pps = (PILOT_DIR / "docker" / "requirements-pp-structurev3.txt").read_text(encoding="utf-8")
    assert "tokenizers==0.23.3" in req_pps
    assert "paddlex==3.8.0" in req_pps


def test_pp_structurev3_batch_isolation_and_skip_existing_validation(tmp_path: Path) -> None:
    good_pdf = _make_synthetic_pdf(tmp_path / "good.pdf", pages=1)
    missing_pdf = tmp_path / "does_not_exist.pdf"
    good_out = tmp_path / "out" / "good"
    missing_out = tmp_path / "out" / "missing"

    cfg = pps.PPStructureConfig(dpi=250, device="cpu")
    versions = {"paddleocr": "3.8.0", "paddlex": "3.8.0", "paddlepaddle": "3.4.0", "python": "3.12.0"}
    hashes = {"PP-DocLayout_plus-L/inference.pdiparams": HEX64_A}

    # One missing PDF does not abort the batch; good PDF still succeeds
    all_ok, rows = pps.run_batch(
        jobs=[("missing", missing_pdf, missing_out), ("good", good_pdf, good_out)],
        config=cfg,
        predict_page=lambda _img: [
            {"parsing_res_list": [{"block_label": "text", "block_content": "Healthy", "block_bbox": [50, 50, 500, 120]}]}
        ],
        versions=versions,
        model_hashes=hashes,
        models_meta={},
    )
    assert all_ok is False
    assert rows[0]["case"] == "missing" and rows[0]["status"] == "error"
    assert rows[1]["case"] == "good" and rows[1]["status"] == "success"
    load_result(good_out / "result", require_complete=True)

    # --skip-existing skips verified complete parse dir, but re-runs a tampered/corrupt parse dir
    ok_skip, rows_skip = pps.run_batch(
        jobs=[("good", good_pdf, good_out)],
        config=cfg,
        predict_page=lambda _img: pytest.fail("valid complete parse dir should be skipped"),
        skip_existing=True,
        versions=versions,
        model_hashes=hashes,
        models_meta={},
    )
    assert ok_skip is True and rows_skip[0]["status"] == "skipped_existing"

    # Corrupt page JSON -> --skip-existing must NOT skip it; it must re-run (when overwrite=True) or refuse (overwrite=False)
    (good_out / "result" / "pages" / "1.json").write_text("corrupt", encoding="utf-8")
    ok_rerun, rows_rerun = pps.run_batch(
        jobs=[("good", good_pdf, good_out)],
        config=cfg,
        predict_page=lambda _img: [
            {"parsing_res_list": [{"block_label": "text", "block_content": "Repaired", "block_bbox": [50, 50, 500, 120]}]}
        ],
        skip_existing=True,
        overwrite=True,
        versions=versions,
        model_hashes=hashes,
        models_meta={},
    )
    assert ok_rerun is True and rows_rerun[0]["status"] == "success"
    assert load_result(good_out / "result", require_complete=True).pages[1].segments[0].text == "Repaired"


# ---------------------------------------------------------------------------
# 4. prep_paddleocr_vl.py + paddle_doclayout_server.py + compose tests
# ---------------------------------------------------------------------------


class _FakeDocLayout:
    def __init__(self, responses: list[dict[str, Any] | Exception], info_payload: dict[str, Any] | None = None) -> None:
        self._responses = list(responses)
        self._info = info_payload or {
            "status": "ok",
            "ready": True,
            "model": "PP-DocLayoutV4",
            "device": "cpu",
            "engine": None,
            "versions": {"paddleocr": "3.8.0", "paddlepaddle": "3.4.0"},
            "model_files_sha256": {"PP-DocLayoutV4/inference.pdiparams": HEX64_A},
        }
        self.calls = 0

    def info(self) -> dict[str, Any]:
        return dict(self._info)

    def detect(self, _image: Image.Image, **_kwargs: Any) -> dict[str, Any]:
        idx = self.calls
        self.calls += 1
        resp = self._responses[min(idx, len(self._responses) - 1)]
        if isinstance(resp, Exception):
            raise resp
        return resp


class _FakeVllm:
    def __init__(self, handler, *, model: str = "PaddlePaddle/PaddleOCR-VL-1.8", root: str | None = None) -> None:
        self.model = model
        self._root = root or model
        self._handler = handler
        self.calls: list[tuple[str, tuple[int, int]]] = []

    def probe_server_info(self) -> dict[str, Any]:
        return {
            "vllm_version": "0.35.0",
            "served_models": [self.model],
            "models": [{"id": self.model, "root": self._root}],
        }

    def recognize(self, image: Image.Image, *, task: str, **_kwargs: Any) -> pvl.VlmReply:
        self.calls.append((task, image.size))
        return self._handler(task, image)


def test_served_model_verification_and_compose_pinning() -> None:
    # mismatching root (1.5 weights served under 1.8 name) MUST fail closed!
    with pytest.raises(ValueError, match="root"):
        pvl.verify_served_model(
            {
                "vllm_version": "0.35.0",
                "models": [{"id": "PaddlePaddle/PaddleOCR-VL-1.8", "root": "PaddlePaddle/PaddleOCR-VL-1.5"}],
            },
            served_model="PaddlePaddle/PaddleOCR-VL-1.8",
            model_id="PaddlePaddle/PaddleOCR-VL-1.8",
        )
    # missing served model fails closed
    with pytest.raises(ValueError, match="not served"):
        pvl.verify_served_model(
            {"vllm_version": "0.35.0", "models": [{"id": "other", "root": "other"}]},
            served_model="PaddlePaddle/PaddleOCR-VL-1.8",
            model_id="PaddlePaddle/PaddleOCR-VL-1.8",
        )
    # placeholder vllm_version fails closed
    with pytest.raises(ValueError, match="placeholder"):
        pvl.verify_served_model(
            {
                "vllm_version": "openai-compatible",
                "models": [{"id": "PaddlePaddle/PaddleOCR-VL-1.8", "root": "PaddlePaddle/PaddleOCR-VL-1.8"}],
            },
            served_model="PaddlePaddle/PaddleOCR-VL-1.8",
            model_id="PaddlePaddle/PaddleOCR-VL-1.8",
        )
    # non-40-hex commit SHA fails closed
    with pytest.raises(ValueError, match="40-char hex"):
        pvl.validate_commit_sha("main")
    assert pvl.validate_commit_sha(SHA40_A) == SHA40_A

    # Compose checks
    compose = yaml.safe_load((REPO_ROOT / "compose.spark-paddleocr-vl.yaml").read_text(encoding="utf-8"))
    vllm_svc = compose["services"]["vllm-paddleocr-vl"]
    cmd = vllm_svc["command"]
    assert vllm_svc["restart"] == "no"
    assert "--trust-remote-code" not in cmd
    assert "--trust-request-mm-kwargs" in cmd
    assert "--code-revision" in cmd and "--tokenizer-revision" in cmd
    served_idx = cmd.index("--served-model-name")
    assert "${PADDLEOCR_VL_MODEL:-" in cmd[served_idx + 1]
    rev_idx = cmd.index("--revision")
    assert ":?" in cmd[rev_idx + 1]  # requires pinned SHA, no mutable main fallback
    assert "PADDLEX_HOME" not in compose["services"]["paddle-doclayout"]["environment"]
    dl_env = compose["services"]["paddle-doclayout"]["environment"]
    assert dl_env["PADDLE_DOCLAYOUT_CPU_THREADS"].endswith(":-1}}")
    assert dl_env["OPENBLAS_NUM_THREADS"].endswith(":-1}")
    assert doclayout_srv.LayoutService().cpu_threads == 1
    assert "pp-structurev3" in compose["services"] and "pp-structurev3-cpu" in compose["services"]
    assert "deploy" in compose["services"]["pp-structurev3"]
    assert "deploy" not in compose["services"]["pp-structurev3-cpu"]


def test_doclayout_normalize_boxes_preserves_1based_order_and_appends_none_furniture() -> None:
    raw = {
        "res": {
            "boxes": [
                {"order": None, "label": "header", "score": 0.90, "coordinate": [50, 10, 900, 50]},
                {"order": 2, "label": "Text", "score": 0.91, "coordinate": [-10, 500, 1200, 900]},
                {"order": 1, "label": "Doc_Title", "score": 0.98, "coordinate": [50, 80, 600, 160]},
                {"order": None, "label": "footer", "score": 0.89, "coordinate": [50, 740, 900, 790]},
                {"order": 3, "label": "table", "score": 0.95, "coordinate": [100, 100, 100, 200]},  # degenerate
            ]
        }
    }
    boxes, warnings = doclayout_srv.normalize_layout_boxes(raw, (1000, 800))
    # Ordered boxes (1, 2) MUST come first; None-order furniture appended afterward in emitted sequence!
    assert [b["label"] for b in boxes] == ["doc_title", "text", "header", "footer"]
    assert [b["order"] for b in boxes] == [0, 1, 2, 3]
    assert boxes[1]["coordinate"] == [0.0, 500.0, 1000.0, 800.0]
    assert any("degenerate" in w for w in warnings)


def test_spotting_wrappers_residual_fail_closed_and_otsl_headers() -> None:
    # Upstream wrapped format with <|TEXT_START|>/<|TEXT_END|>/<|LOC_BEGIN|>/<|LOC_SEP|>/<|LOC_END|>
    wrapped = (
        "<|TEXT_START|>Hello World<|TEXT_END|>"
        "<|LOC_BEGIN|><|LOC_10|><|LOC_20|><|LOC_SEP|><|LOC_400|><|LOC_20|><|LOC_SEP|>"
        "<|LOC_400|><|LOC_120|><|LOC_SEP|><|LOC_10|><|LOC_120|><|LOC_END|>"
        "<|TEXT_START|>Second Line<|TEXT_END|>"
        "<|LOC_BEGIN|><|LOC_10|><|LOC_200|><|LOC_500|><|LOC_200|><|LOC_500|><|LOC_320|><|LOC_10|><|LOC_320|><|LOC_END|>"
    )
    lines, warnings, fatal = pvl.parse_spotting_output(wrapped, (1000, 500))
    assert fatal is None and not warnings
    assert [ln.text for ln in lines] == ["Hello World", "Second Line"]
    assert lines[0].bbox_px == pytest.approx((10.0, 10.0, 400.0, 60.0))

    # Bare format with <|LOC_SEP|>
    bare_sep = "Bare Line<|LOC_50|><|LOC_50|><|LOC_SEP|><|LOC_500|><|LOC_50|><|LOC_SEP|><|LOC_500|><|LOC_150|><|LOC_SEP|><|LOC_50|><|LOC_150|>"
    bare_lines, _, bare_fatal = pvl.parse_spotting_output(bare_sep, (1000, 1000))
    assert bare_fatal is None and len(bare_lines) == 1 and bare_lines[0].text == "Bare Line"

    # Malformed / unconsumed special tokens MUST fail closed (fatal_error non-None, zero leaked markup)
    bad_wrapped = "<|TEXT_START|>Broken<|TEXT_END|><|LOC_BEGIN|><|LOC_10|><|LOC_20|>"
    bad_lines, _, bad_fatal = pvl.parse_spotting_output(bad_wrapped, (1000, 500))
    assert bad_fatal is not None and not bad_lines

    bad_bare = "Leaked<|UNKNOWN_SPECIAL|>Text<|LOC_10|><|LOC_10|><|LOC_100|><|LOC_10|><|LOC_100|><|LOC_50|><|LOC_10|><|LOC_50|>"
    bad_lines2, _, bad_fatal2 = pvl.parse_spotting_output(bad_bare, (1000, 500))
    assert bad_fatal2 is not None and not bad_lines2

    # OTSL <ched> -> column_header, <rhed> -> row_header, colspan/rowspan preserved
    otsl_headers = (
        "<ched>Region<ched>Totals<lcel><nl>"
        "<rhed>North<fcel>100<fcel>200<nl>"
        "<ucel><fcel>150<fcel>250<nl>"
    )
    html_out, text_out, table_obj, tbl_warn = pvl.parse_table_output(otsl_headers, size_pt=(612.0, 792.0))
    assert not tbl_warn and table_obj is not None
    assert table_obj.rows == 3 and table_obj.columns == 3
    assert table_obj.cells[0].role == "column_header"
    assert table_obj.cells[1].colspan == 2 and table_obj.cells[1].role == "column_header"
    assert table_obj.cells[2].rowspan == 2 and table_obj.cells[2].role == "row_header"
    assert "North" in text_out and "<table>" in html_out

    # OTSL stray prefix text, text after <ecel>, and ragged rows MUST fail closed (PageTable=None)
    for malformed in (
        "Stray prefix<fcel>A<fcel>B<nl>",
        "<fcel>A<ecel>IllegalText<nl>",
        "<fcel>A<fcel>B<nl><fcel>C<nl>",  # ragged row
        "<lcel>Orphan<nl>",
    ):
        _, _, bad_tbl, bad_warn = pvl.parse_table_output(malformed, size_pt=(612.0, 792.0))
        assert bad_tbl is None, f"expected fail-closed PageTable=None for {malformed!r}"
        assert bad_warn


def test_vllm_client_retry_classification_and_upstream_request_body(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pvl.time, "sleep", lambda _s: None)

    # 404 HTTPError fails fast on attempt 1 (zero retries)
    attempts_404 = 0

    def _fail_404() -> None:
        nonlocal attempts_404
        attempts_404 += 1
        resp = requests.Response()
        resp.status_code = 404
        resp.url = "http://127.0.0.1:18084/v1/chat/completions"
        resp.raise_for_status()

    with pytest.raises(requests.HTTPError):
        pvl._retry_call(_fail_404, retries=3, base_delay=0.01)
    assert attempts_404 == 1

    # TransientRequestError (503/429) retries and succeeds
    attempts_503 = 0

    def _flaky_503() -> str:
        nonlocal attempts_503
        attempts_503 += 1
        if attempts_503 < 3:
            raise pvl.TransientRequestError("HTTP 503")
        return "recovered"

    assert pvl._retry_call(_flaky_503, retries=3, base_delay=0.01) == "recovered"
    assert attempts_503 == 3

    # VllmClient.recognize sends max_completion_tokens=8192, repetition_penalty, and mm_processor_kwargs
    captured_bodies: list[dict[str, Any]] = []

    class _FakeSession:
        def post(self, _url: str, *, headers: Any, json: dict[str, Any], timeout: float) -> Any:
            captured_bodies.append(json)

            class _Resp:
                status_code = 200
                text = ""

                def raise_for_status(self) -> None:
                    pass

                def json(self) -> dict[str, Any]:
                    return {
                        "choices": [{"message": {"content": "OK"}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 10, "completion_tokens": 2},
                    }

            return _Resp()

    client = pvl.VllmClient(
        "http://127.0.0.1:18084/v1",
        model="PaddlePaddle/PaddleOCR-VL-1.8",
        session=_FakeSession(),  # type: ignore[arg-type]
    )
    img = Image.new("RGB", (64, 64), color=(255, 255, 255))
    client.recognize(img, task="ocr")
    client.recognize(img, task="spotting")
    assert captured_bodies[0]["max_completion_tokens"] == 8192
    assert captured_bodies[0]["repetition_penalty"] == pytest.approx(1.05)
    assert "mm_processor_kwargs" in captured_bodies[0]
    assert "size" in captured_bodies[0]["mm_processor_kwargs"]  # 1.8 includes size
    assert captured_bodies[0]["skip_special_tokens"] is True
    assert captured_bodies[1]["skip_special_tokens"] is False
    assert captured_bodies[1]["mm_processor_kwargs"]["max_pixels"] == pvl.DEFAULT_SPOTTING_MAX_PIXELS


def test_paddleocr_vl_layout_spotting_bbox_px_consistency_and_fail_closed(tmp_path: Path) -> None:
    pdf_path = _make_synthetic_pdf(tmp_path / "vl_spot.pdf", pages=1, width_pt=612.0, height_pt=792.0)

    text_spotting = (
        "<|TEXT_START|>Alpha Value<|TEXT_END|>"
        "<|LOC_BEGIN|><|LOC_50|><|LOC_100|><|LOC_450|><|LOC_100|><|LOC_450|><|LOC_350|><|LOC_50|><|LOC_350|><|LOC_END|>"
        "<|TEXT_START|>Beta Value<|TEXT_END|>"
        "<|LOC_BEGIN|><|LOC_50|><|LOC_500|><|LOC_480|><|LOC_500|><|LOC_480|><|LOC_780|><|LOC_50|><|LOC_780|><|LOC_END|>"
    )
    table_html = "<table><tr><td>UniqueCode</td><td>Same</td></tr><tr><td>Same</td><td>99.5</td></tr></table>"
    table_spotting = (
        "<|TEXT_START|>UniqueCode<|TEXT_END|><|LOC_BEGIN|><|LOC_20|><|LOC_20|><|LOC_450|><|LOC_20|><|LOC_450|><|LOC_450|><|LOC_20|><|LOC_450|><|LOC_END|>"
        "<|TEXT_START|>Same<|TEXT_END|><|LOC_BEGIN|><|LOC_520|><|LOC_20|><|LOC_900|><|LOC_20|><|LOC_900|><|LOC_450|><|LOC_520|><|LOC_450|><|LOC_END|>"
        "<|TEXT_START|>Same<|TEXT_END|><|LOC_BEGIN|><|LOC_20|><|LOC_520|><|LOC_450|><|LOC_520|><|LOC_450|><|LOC_900|><|LOC_20|><|LOC_900|><|LOC_END|>"
        "<|TEXT_START|>99.5<|TEXT_END|><|LOC_BEGIN|><|LOC_520|><|LOC_520|><|LOC_900|><|LOC_520|><|LOC_900|><|LOC_900|><|LOC_520|><|LOC_900|><|LOC_END|>"
    )
    layout_boxes = {
        "boxes": [
            {"order": 0, "label": "text", "score": 0.94, "coordinate": [100, 100, 1100, 400]},
            {"order": 1, "label": "table", "score": 0.96, "coordinate": [100, 500, 1500, 1000]},
        ],
        "warnings": [],
    }

    def _make_vllm() -> _FakeVllm:
        def _handler(task: str, img: Image.Image) -> pvl.VlmReply:
            if task == "table":
                return pvl.VlmReply(content=table_html, finish_reason="stop", input_tokens=100, output_tokens=30, seconds=0.1)
            if task == "spotting":
                if img.size[0] >= 1200:
                    return pvl.VlmReply(content=table_spotting, finish_reason="stop", input_tokens=100, output_tokens=50, seconds=0.1)
                return pvl.VlmReply(content=text_spotting, finish_reason="stop", input_tokens=80, output_tokens=40, seconds=0.1)
            raise AssertionError(f"unexpected task {task}")
        return _FakeVllm(_handler)

    # 1) layout-spotting segment granularity -> bbox_px MUST map to bbox_pt (first line, NOT whole crop!)
    seg_dir = tmp_path / "vl_spot_seg"
    manifest_seg = pvl.prepare_pdf(
        pdf_path=pdf_path,
        out_dir=seg_dir,
        vllm=_make_vllm(),  # type: ignore[arg-type]
        doclayout=_FakeDocLayout([layout_boxes]),  # type: ignore[arg-type]
        config=pvl.PrepConfig(mode="layout-spotting", spotting_granularity="segment", table_spotting=True, dpi=250),
        ocr_revision=SHA40_B,
    )
    assert manifest_seg.status == "success"
    loaded_seg = load_result(seg_dir / "result", require_complete=True)
    infer_pilot._validate_recipe_ocr(
        loaded_seg.manifest.recipe,
        ocr_model="PaddlePaddle/PaddleOCR-VL-1.8",
        ocr_revision=SHA40_B,
    )
    text_seg, tbl_seg = loaded_seg.pages[1].segments
    crop0 = loaded_seg.pages[1].units[0].crops[0]
    assert text_seg.boxes_pt is not None and len(text_seg.boxes_pt) == 2
    assert text_seg.boxes_pt[0] == text_seg.bbox_pt
    assert text_seg.bbox_px is not None
    mapped_pt = (
        crop0.origin_pt[0] + text_seg.bbox_px[0] * crop0.pt_per_px[0],
        crop0.origin_pt[1] + text_seg.bbox_px[1] * crop0.pt_per_px[1],
        crop0.origin_pt[0] + text_seg.bbox_px[2] * crop0.pt_per_px[0],
        crop0.origin_pt[1] + text_seg.bbox_px[3] * crop0.pt_per_px[1],
    )
    assert mapped_pt == pytest.approx(text_seg.bbox_pt)

    assert tbl_seg.table is not None
    cells_by_text = [(c.text, c.bbox_pt) for c in tbl_seg.table.cells]
    assert cells_by_text[0][0] == "UniqueCode" and cells_by_text[0][1] is not None
    assert cells_by_text[1][0] == "Same" and cells_by_text[1][1] is None
    assert cells_by_text[2][0] == "Same" and cells_by_text[2][1] is None
    assert cells_by_text[3][0] == "99.5" and cells_by_text[3][1] is not None

    # 2) Full-page spotting mode (`mode="spotting"`, granularity="line")
    full_dir = tmp_path / "vl_spot_full"
    manifest_full = pvl.prepare_pdf(
        pdf_path=pdf_path,
        out_dir=full_dir,
        vllm=_FakeVllm(
            lambda _task, _img: pvl.VlmReply(
                content=text_spotting, finish_reason="stop", input_tokens=90, output_tokens=35, seconds=0.15
            )
        ),  # type: ignore[arg-type]
        doclayout=None,
        config=pvl.PrepConfig(mode="spotting", spotting_granularity="line", dpi=250),
        ocr_revision=SHA40_C,
    )
    assert manifest_full.status == "success"
    loaded_full = load_result(full_dir / "result", require_complete=True)
    assert loaded_full.manifest.recipe["cut"] == "none"
    assert loaded_full.manifest.recipe["layout_model"] is None
    infer_pilot._validate_recipe_ocr(
        loaded_full.manifest.recipe,
        ocr_model="PaddlePaddle/PaddleOCR-VL-1.8",
        ocr_revision=SHA40_C,
    )
    assert [s.text for s in loaded_full.pages[1].segments] == ["Alpha Value", "Beta Value"]


def test_paddleocr_vl_errors_length_truncation_and_residual_tokens_fail_closed(tmp_path: Path) -> None:
    pdf_path = _make_synthetic_pdf(tmp_path / "vl_fail.pdf", pages=2, width_pt=612.0, height_pt=792.0)

    # Page 1: vLLM returns finish_reason="length" -> incomplete
    # Page 2: DocLayout raises RuntimeError -> incomplete
    doclayout = _FakeDocLayout([
        {"boxes": [{"order": 0, "label": "text", "score": 0.9, "coordinate": [50, 50, 500, 200]}], "warnings": []},
        RuntimeError("doclayout HTTP 503"),
    ])
    vllm = _FakeVllm(
        lambda _task, _img: pvl.VlmReply(
            content="Truncated output...", finish_reason="length", input_tokens=100, output_tokens=8192, seconds=0.5
        )
    )
    fail_dir = tmp_path / "vl_fail_parse"
    manifest = pvl.prepare_pdf(
        pdf_path=pdf_path,
        out_dir=fail_dir,
        vllm=vllm,  # type: ignore[arg-type]
        doclayout=doclayout,  # type: ignore[arg-type]
        config=pvl.PrepConfig(mode="layout", dpi=250),
        ocr_revision=SHA40_D,
    )
    assert manifest.status == "incomplete"
    with pytest.raises(ResultError, match="incomplete"):
        load_result(fail_dir / "result", require_complete=True)
    partial = load_result(fail_dir / "result", require_complete=False)
    assert partial.pages[1].complete is False and partial.pages[1].units[0].crops[0].capped is True
    assert partial.pages[2].complete is False

    # Unconsumed spotting markup MUST mark page incomplete fail-closed!
    spot_fail_dir = tmp_path / "vl_spot_fail"
    manifest_spot = pvl.prepare_pdf(
        pdf_path=_make_synthetic_pdf(tmp_path / "vl_spot_fail.pdf", pages=1),
        out_dir=spot_fail_dir,
        vllm=_FakeVllm(
            lambda _task, _img: pvl.VlmReply(
                content="<|TEXT_START|>Unclosed<|LOC_10|>", finish_reason="stop", input_tokens=50, output_tokens=10, seconds=0.1
            )
        ),  # type: ignore[arg-type]
        doclayout=None,
        config=pvl.PrepConfig(mode="spotting", dpi=250),
        ocr_revision=SHA40_D,
    )
    assert manifest_spot.status == "incomplete"
    with pytest.raises(ResultError, match="incomplete"):
        load_result(spot_fail_dir / "result", require_complete=True)


# ---------------------------------------------------------------------------
# 5. Downstream compatibility with kei_exp.kie.passages & adapter_constraints
# ---------------------------------------------------------------------------


def test_downstream_passages_and_adapter_constraints_projection(tmp_path: Path) -> None:
    pdf_path = _make_synthetic_pdf(tmp_path / "downstream.pdf", pages=1, width_pt=612.0, height_pt=792.0)
    source_sha = pr.sha256_file(pdf_path)

    table_html = "<table><tr><th>Metric</th><th>Amount</th></tr><tr><td>Revenue</td><td>1250</td></tr></table>"
    cell_boxes = [
        (60.0, 300.0, 200.0, 325.0),
        (200.0, 300.0, 360.0, 325.0),
        (60.0, 325.0, 200.0, 350.0),
        (200.0, 325.0, 360.0, 350.0),
    ]
    clean_html, table_text, page_table, _ = pr.build_page_table(
        table_html,
        producer="pp_structurev3",
        cell_boxes_pt=cell_boxes,
        size_pt=(612.0, 792.0),
        table_bbox_pt=(60.0, 300.0, 360.0, 350.0),
    )
    seg_text = pr.build_segment(
        label="Text",
        bbox_pt=(60.0, 100.0, 420.0, 130.0),
        bbox_px=(208.3, 347.2, 1458.3, 451.4),
        text="Entity: Acme Synthetic Corp",
        crop=1,
    )
    seg_table = pr.build_segment(
        label="Table",
        bbox_pt=(60.0, 300.0, 360.0, 350.0),
        bbox_px=(208.3, 1041.7, 1250.0, 1215.3),
        text=table_text,
        html=clean_html,
        crop=1,
        table=page_table,
    )
    draft = pr.PageDraft(
        page=1,
        size_pt=(612.0, 792.0),
        crops=[
            pr.CropResult(
                crop=1,
                kind="page",
                order=0,
                bbox_pt=(0.0, 0.0, 612.0, 792.0),
                origin_pt=(0.0, 0.0),
                pt_per_px=(72.0 / 250.0, 72.0 / 250.0),
                image_px=(2125, 2750),
            )
        ],
        segments=[seg_text, seg_table],
    )
    parse_dir = tmp_path / "downstream_parse"
    pr.write_parse_directory(
        parse_dir,
        source_pdf=pdf_path,
        pages=[draft],
        recipe=_synthetic_pp_structure_recipe(source_sha),
        page_count=1,
        seconds=0.3,
    )

    loaded = load_result(parse_dir / "result", require_complete=True)
    evidence = project_evidence(parse_dir, loaded)
    assert not evidence.order_issues
    assert len(evidence.passages) == 2
    p_text, p_table = evidence.passages
    assert p_text.id == "p1_s0" and p_text.ocr is True
    assert p_table.id == "p1_s1" and p_table.table is not None
    amount_cell = p_table.table.cells[3]
    assert amount_cell.text == "1250" and amount_cell.bbox_pt == (200.0, 325.0, 360.0, 350.0)

    public_schema = {
        "type": "object",
        "properties": {
            "entity": {"type": "string"},
            "revenue": {"type": "number"},
        },
        "required": ["entity", "revenue"],
    }
    prepared_schema, collection = adapter_constraints.prepare(public_schema, allow_lift=False)
    extraction_result = {
        "schema": prepared_schema,
        "records": [{"entity": "Acme Synthetic Corp", "revenue": 1250}],
        "evidence": [
            {
                "path": ["records", 0, "entity"],
                "record": 0,
                "value": "Acme Synthetic Corp",
                "page": p_text.page,
                "segment": p_text.id,
                "bbox_pt": list(p_text.bbox_pt),
            },
            {
                "path": ["records", 0, "revenue"],
                "record": 0,
                "value": 1250,
                "page": p_table.page,
                "segment": p_table.id,
                "bbox_pt": list(p_table.bbox_pt),
                "location": {
                    "spans": [
                        {
                            "path": ["records", 0, "revenue"],
                            "record": 0,
                            "value": 1250,
                            "page": p_table.page,
                            "bbox_pt": list(amount_cell.bbox_pt),
                        }
                    ]
                },
            },
        ],
    }
    sizes = {n: page.size_pt for n, page in loaded.pages.items()}
    projected = adapter_constraints.project(collection, extraction_result, sizes, public_schema=public_schema)
    assert projected["extracted_data"] == {"entity": "Acme Synthetic Corp", "revenue": 1250}

    cites = {c["field_path"]: c for c in projected["field_citations"]}
    assert set(cites) == {"entity", "revenue"}
    assert cites["entity"]["page"] == 1
    assert cites["entity"]["bbox"] == pytest.approx([60.0 / 612.0, 100.0 / 792.0, 360.0 / 612.0, 30.0 / 792.0])
    assert cites["revenue"]["page"] == 1
    assert cites["revenue"]["bbox"] == pytest.approx([200.0 / 612.0, 325.0 / 792.0, 160.0 / 612.0, 25.0 / 792.0])
