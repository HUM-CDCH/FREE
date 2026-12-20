"""Synthetic regressions for Paddle prep integrity and PP-StructureV3 evidence."""
from __future__ import annotations

import json
from pathlib import Path

import paddle_result as pr
import prep_pp_structurev3 as pp
import pytest


@pytest.fixture
def prepared(tmp_path: Path) -> tuple[Path, Path, pr.Result]:
    source = tmp_path / "source.pdf"
    source.write_bytes(b"synthetic source")
    dest = tmp_path / "prepared"
    manifest = pp.prepare_pdf_with_runner(
        pdf_path=source,
        parse_dir=dest,
        config=pp.PPStructureConfig(device="cpu"),
        rendered_pages=(1, [(1, (100, 100), (100, 100), object(), None)]),
        predict_page=lambda _: {"parsing_res_list": []},
        versions={"paddleocr": "3.8.0", "paddlepaddle": "3.4.0"},
        model_hashes={"layout/inference.pdiparams": "a" * 64, "ocr/inference.pdiparams": "b" * 64},
    )
    return source, dest, manifest


@pytest.mark.parametrize("damage", ["missing", "changed", "bad_json", "generation", "seconds", "recipe"])
def test_skip_requires_consistent_input_recipe_and_timing(prepared, damage: str) -> None:
    _, dest, manifest = prepared
    assert pr.validate_existing_parse_dir(dest, expected_recipe=manifest.recipe) == (True, "ok")
    timing = dest / "time.json"
    if damage == "missing":
        (dest / "input.pdf").unlink()
    elif damage == "changed":
        (dest / "input.pdf").write_bytes(b"another source")
    elif damage == "bad_json":
        timing.write_text("{", encoding="utf-8")
    elif damage == "recipe":
        path = dest / "result" / "result.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["recipe"]["config"]["lang"] = "fr"
        path.write_text(json.dumps(data), encoding="utf-8")
    else:
        data = json.loads(timing.read_text(encoding="utf-8"))
        data[damage] = "stale" if damage == "generation" else manifest.seconds + 1
        timing.write_text(json.dumps(data), encoding="utf-8")
    assert not pr.validate_existing_parse_dir(dest, expected_recipe=manifest.recipe)[0]


def test_skip_refuses_a_different_pp_configuration(prepared) -> None:
    source, dest, manifest = prepared
    ok, rows = pp.run_batch(
        [("case", source, dest)],
        config=pp.PPStructureConfig(device="cpu", lang="fr"),
        predict_page=lambda _: pytest.fail("must refuse overwrite"),
        skip_existing=True,
        versions=manifest.recipe["versions"],
        model_hashes=manifest.recipe["model_hashes"],
    )
    assert not ok and "requested recipe differs" in rows[0]["error"]


@pytest.mark.parametrize("link", [False, True])
def test_failed_staging_preserves_previous_input(tmp_path: Path, link: bool) -> None:
    source, dest = tmp_path / "new.pdf", tmp_path / "input.pdf"
    source.write_bytes(b"changed while preparing")
    dest.write_bytes(b"old")
    with pytest.raises(ValueError, match="SHA-256"):
        pr._stage_input_pdf(source, dest, expected_sha256="0" * 64, link_pdf=link)
    assert dest.read_bytes() == b"old"
    assert not list(tmp_path.glob("*.part"))


@pytest.mark.parametrize("payload", [
    {},
    {"parsing_res_list": "invalid"},
    {"error": "failed", "parsing_res_list": []},
    {"parsing_res_list": [], "doc_preprocessor_res": {"model_settings": {"use_doc_unwarping": True}}},
])
def test_pp_failures_are_distinct_from_blank_pages(payload: dict) -> None:
    page = pp.convert_page_payload(payload, page=1, size_pt=(100, 100), image_px=(100, 100))
    assert not page.complete and page.crops[0].incomplete


def test_pp_uses_recognized_polygons_after_detection_filtering() -> None:
    payload = {"overall_ocr_res": {
        "rec_texts": ["kept"],
        "dt_polys": [[0, 0, 20, 20], [10, 30, 60, 50]],
        "rec_polys": [[10, 30, 60, 50]],
    }}
    draft = pp.convert_page_payload(payload, page=1, size_pt=(100, 100), image_px=(100, 100))
    assert draft.segments[0].bbox_pt == (10, 30, 60, 50)


def test_pp_drops_unverifiable_cell_boxes() -> None:
    html = "<table><tr><td>Keep text</td></tr></table>"
    payload = {
        "parsing_res_list": [{"block_label": "table", "block_content": html, "block_bbox": [0, 0, 80, 60]}],
        "table_res_list": [{"pred_html": html, "cell_box_list": [[-100, 0, 80, 60]]}],
    }
    draft = pp.convert_page_payload(payload, page=1, size_pt=(100, 100), image_px=(100, 100))
    cell = draft.segments[0].table.cells[0]
    assert cell.text == "Keep text" and cell.bbox_pt is None


def test_pp_config_files_alone_do_not_identify_weights() -> None:
    with pytest.raises(ValueError, match="weights"):
        pp.build_pp_structurev3_recipe(
            source_sha256="a" * 64,
            config=pp.PPStructureConfig(),
            model_hashes={"layout/config.json": "b" * 64},
        )


def test_pp_manifest_separates_same_named_inputs(tmp_path: Path) -> None:
    paths = [tmp_path / case / "input.pdf" for case in ("first", "second")]
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps([str(p) for p in paths]), encoding="utf-8")
    jobs = pp._resolve_batch_jobs(pdf=None, out_dir=None, input_dir=None, manifest=manifest, out_root=tmp_path / "out")
    assert [dest.name for _, _, dest in jobs] == ["first", "second"]

@pytest.mark.parametrize("names", [("first", "first"), ("first", "../second")])
def test_pp_rejects_duplicate_or_nested_cases_before_writing(tmp_path: Path, names) -> None:
    jobs = [(name, tmp_path / "input.pdf", tmp_path / name) for name in names]
    with pytest.raises(ValueError, match="case"):
        pp.run_batch(jobs, config=pp.PPStructureConfig(), predict_page=lambda _: [], overwrite=True)
