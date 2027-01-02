"""Synthetic checks of inference and evaluation parity without a scorer installation."""
import hashlib
import importlib.util
import json
import sys
from argparse import Namespace
from pathlib import Path
from unittest.mock import MagicMock

import infer_base
import infer_pilot
import paddle_result
import prep_paddleocr_vl as vl
import pytest


@pytest.fixture
def harness(monkeypatch):
    # No evaluator or label is needed to compare already scored arms.
    for module in (
        "evaluation.evaluators.extract",
        "evaluation.metrics.extract.array_record_match_metric",
        "evaluation.runner",
        "evaluation.score_case",
        "schemas.evaluation",
        "schemas.extract_output",
        "schemas.pipeline_io",
        "schemas.product",
    ):
        monkeypatch.setitem(sys.modules, f"extract_bench.{module}", MagicMock())
    path = Path(__file__).resolve().parents[1] / "harness.py"
    spec = importlib.util.spec_from_file_location("pilot_parity_harness", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_pairing_checks_scan_availability_and_records_dev_exception(harness, monkeypatch):
    monkeypatch.setattr(harness, "paired_bootstrap_ci", lambda _deltas: {})
    row = {
        "doc_id": "d", "family": "F1", "status": "complete", "pdf_sha256": "p", "schema_sha256": "s",
        "model": "m", "limit_seconds": 1800, "seed": 1, "cache_mode": "cold", "concurrency": 1,
        "max_tokens": 8192, "metrics_30m": {"value_f1": 1, "page_f1": 1, "grounded_f1": 1},
    }
    legacy = {"cases": [row]}
    off = {"cases": [dict(row, scan_marks="off", scan_marks_available=False)]}
    on = {"cases": [dict(row, scan_marks="on", scan_marks_available=True)]}
    assert harness.compare_arms(legacy, off)["scan_marks_parity_mode"] == "strict"
    with pytest.raises(ValueError, match="scan_marks mismatch"):
        harness.compare_arms(off, on)
    for available in (False, None, "false"):
        other = {"cases": [dict(row, scan_marks="on", scan_marks_available=available)]}
        with pytest.raises(ValueError, match="scan_marks_available"):
            harness.compare_arms(other, on)
    report = harness.compare_arms(off, on, allow_scan_marks_change=True)
    assert report["scan_marks_parity_mode"] == "allowed_change"
    with pytest.raises(PermissionError, match="unfrozen"):
        harness.compare_arms(off, dict(on, split="holdout"), allow_scan_marks_change=True)


def test_frozen_candidate_matches_real_prep_and_marks(harness):
    config = {"scan_marks": "off", "ocr_model": "PaddleOCR-VL", "ocr_revision": "a" * 40}
    pre = {
        "transcriber": "paddleocr_vl", "mode": "spotting", "dpi": 300, "ocr_revision": "a" * 40,
        "ocr_vl": {"text_rules": vl.TEXT_RULES_VERSION},
    }
    run = {"pre": pre, "scan_marks": "off", "scan_marks_available": False}
    manifest = {"candidate": config, "manifest_version": 4}
    recipe = {
        "transcriber": "paddleocr_vl", "dpi": 300, "config": {"mode": "spotting"},
        "text_rules": vl.TEXT_RULES_VERSION,
    }
    with pytest.raises(PermissionError, match="ocr_dpi"):
        infer_pilot._check_frozen_prep(recipe, manifest)
    config["ocr_dpi"] = 300
    with pytest.raises(PermissionError, match="ocr_mode"):
        infer_pilot._check_frozen_prep(recipe, manifest)
    assert not harness._matches_prep_and_marks(run, config, 4)
    config["ocr_mode"] = "spotting"
    infer_pilot._check_frozen_prep(recipe, manifest)
    assert harness._matches_prep_and_marks(run, config, 4)
    assert not harness._matches_prep_and_marks(dict(run, scan_marks="on"), config, 4)
    assert not harness._matches_prep_and_marks(dict(run, scan_marks_available=None), config, 4)


@pytest.mark.parametrize("change", [
    {"text_rules": 3}, {"text_rules": 4}, {"text_rules": 5}, {"layout_threshold": 0.5}, {"table_bands": 0},
    {"ocr_figures": True}, {"crop_padding_px": 10},
])
def test_v4_frozen_layout_checks_actual_recipe_before_inference_and_scoring(harness, change):
    config = {"ocr_model": vl.DEFAULT_MODEL_ID, "ocr_revision": "a" * 40}
    manifest = {"candidate": config, "manifest_version": 4}
    pre = {"transcriber": "paddleocr_vl", "mode": "layout", "dpi": 250, "ocr_revision": "a" * 40}
    run = {"pre": pre, "scan_marks": "off", "scan_marks_available": False}
    recipe = {
        "transcriber": "paddleocr_vl", "dpi": 250, "text_rules": vl.TEXT_RULES_VERSION,
        "config": {"mode": "layout", "layout_threshold": vl.DEFAULT_LAYOUT_THRESHOLD,
                   "table_bands": vl.DEFAULT_TABLE_BANDS, "ocr_figures": False, "crop_padding_px": 0},
    }

    pre["ocr_vl"] = paddle_result.vl_settings(recipe)
    infer_pilot._check_frozen_prep(recipe, manifest)
    assert harness._matches_prep_and_marks(run, config, 4)

    if "text_rules" in change:
        recipe.update(change)
    else:
        recipe["config"].update(change)
    pre["ocr_vl"] = paddle_result.vl_settings(recipe)
    with pytest.raises(PermissionError, match="ocr_vl"):
        infer_pilot._check_frozen_prep(recipe, manifest)
    assert not harness._matches_prep_and_marks(run, config, 4)

    config["ocr_vl"] = change
    infer_pilot._check_frozen_prep(recipe, manifest)
    assert harness._matches_prep_and_marks(run, config, 4)
    assert not harness._matches_prep_and_marks(dict(run, pre={}, status="complete"), config, 4)
    assert harness._matches_prep_and_marks(dict(run, pre={}, status="parse_error"), config, 4)
    del pre["ocr_vl"]
    assert not harness._matches_prep_and_marks(run, config, 4, historical=True)
    del config["ocr_vl"]
    assert not harness._matches_prep_and_marks(run, config, 4)
    assert harness._matches_prep_and_marks(run, config, 4, historical=True)


@pytest.mark.parametrize(("key", "invalid"), [
    ("table_bands", False), ("table_bands", 0.0), ("layout_threshold", False), ("text_rules", True),
])
def test_frozen_recipe_rejects_settings_with_wrong_json_types(harness, key, invalid):
    settings = {"text_rules": 1, "table_bands": 0, "layout_threshold": 0.0}
    config = {"ocr_model": vl.DEFAULT_MODEL_ID, "ocr_revision": "a" * 40, "ocr_vl": settings}
    recipe = {
        "transcriber": "paddleocr_vl", "dpi": 250, "text_rules": 1,
        "config": {"mode": "layout", "layout_threshold": 0.0, "table_bands": 0},
    }
    target = recipe if key == "text_rules" else recipe["config"]
    target[key] = invalid
    with pytest.raises(PermissionError, match="ocr_vl"):
        infer_pilot._check_frozen_prep(recipe, {"candidate": config, "manifest_version": 4})
    pre = {
        "transcriber": "paddleocr_vl", "mode": "layout", "dpi": 250, "ocr_revision": "a" * 40,
        "ocr_vl": paddle_result.vl_settings(recipe),
    }
    run = {"pre": pre, "scan_marks": "off", "scan_marks_available": False}
    assert not harness._matches_prep_and_marks(run, config, 4)


@pytest.mark.parametrize("override", [
    {"text_rules": 0}, {"table_bands": False}, {"layout_threshold": 1.1}, {"unknown": 1},
    {"ocr_figures": 0}, {"crop_padding_px": False}, {"crop_padding_px": -1},
    {"text_rules": 4, "ocr_figures": True},
])
def test_invalid_vl_pins_are_rejected(override):
    with pytest.raises(PermissionError, match="ocr_vl"):
        paddle_result.frozen_vl_settings({"ocr_vl": override})


@pytest.mark.parametrize(("key", "invalid"), [
    ("ocr_figures", 0), ("ocr_figures", None), ("crop_padding_px", False), ("crop_padding_px", 0.0),
])
def test_recovery_settings_must_be_measured_with_their_exact_types(key, invalid):
    actual = paddle_result.frozen_vl_settings({})
    assert paddle_result.matches_vl_settings({}, actual)
    assert not paddle_result.matches_vl_settings({}, {**actual, key: invalid})
    del actual[key]
    assert not paddle_result.matches_vl_settings({}, actual)


def test_batch_cannot_mask_measured_settings_or_bypass_freeze(tmp_path):
    case = {"case": "c", "doc_dir": tmp_path / "input", "dest_dir": tmp_path / "out"}
    with pytest.raises(ValueError, match="freeze_binding"):
        infer_pilot.run_batch_cases([dict(case, freeze_binding={"scan_marks": "on"})], frozen=True)
    with pytest.raises(ValueError, match="disable --frozen"):
        infer_pilot.run_batch_cases([dict(case, frozen=False)], frozen=True)
    with pytest.raises(PermissionError, match="offline"):
        infer_pilot.run_batch_cases([dict(case, allow_historical_freeze=True)], frozen=True)
    with pytest.raises(PermissionError, match="missing"):
        infer_pilot.verify_holdout_guard("d", tmp_path / "Holdout" / "d", pilot_root=tmp_path)
    assert not (tmp_path / "out").exists()


def test_precomputed_case_cannot_claim_cold_prep(tmp_path):
    (tmp_path / "input.pdf").write_bytes(b"synthetic")
    (tmp_path / "schema.json").write_text("{}", encoding="utf-8")
    case = {"case": "d", "doc_dir": tmp_path, "dest_dir": tmp_path / "out", "parse_dir": tmp_path / "prep"}
    summary = infer_pilot.run_batch_cases(
        [case], cache_mode="cold", limit_seconds=0, strategy_override="article", adapter_name="constraints"
    )
    assert summary["cache_mode"] == "warm_shared_prep"
    assert summary["results"][0]["cache_mode"] == "warm_shared_prep"


@pytest.mark.parametrize("options", [
    ["--prep-dir", "root", "--run-prep"],
    ["--batch-manifest", "cases.json", "--prep-dir", "root", "--parse-dir", "single"],
    ["--batch-manifest", "cases.json", "--parse-dir", "single"],
    ["--allow-historical-freeze", "--frozen"],
])
def test_conflicting_preparation_flags_fail_before_opening_manifest(options):
    with pytest.raises(SystemExit) as exc:
        infer_pilot.main(options)
    assert exc.value.code == 2


def test_resume_respects_historical_default_and_current_availability(tmp_path, monkeypatch):
    (tmp_path / "input.pdf").write_bytes(b"synthetic")
    (tmp_path / "schema.json").write_text(json.dumps({}), encoding="utf-8")
    previous = {
        "pdf_sha256": infer_base.sha256_file(tmp_path / "input.pdf"),
        "schema_sha256": infer_base.sha256_file(tmp_path / "schema.json"),
        "strategy_requested": "article", "model": "m", "limit_seconds": 1800, "cache_mode": "cold",
    }
    args = Namespace(
        model="m", limit_seconds=1800, cache_mode="cold", max_tokens=8192, reserve_seconds=0,
        concurrency=1, seed=20261216, scan_marks="off",
    )
    monkeypatch.setattr(infer_base.local_ocr, "available", lambda: False)
    infer_base._verify_resumed_run(tmp_path, previous, args, None)
    args.scan_marks = "on"
    previous.update(scan_marks="on", scan_marks_available=True)
    with pytest.raises(ValueError, match="scan_marks_available"):
        infer_base._verify_resumed_run(tmp_path, previous, args, None)
    monkeypatch.setattr(infer_base.local_ocr, "available", lambda: True)
    infer_base._verify_resumed_run(tmp_path, previous, args, None)


def test_native_prep_cannot_satisfy_requested_paddle_arm():
    with pytest.raises(ValueError, match="PaddleOCR-VL"):
        infer_pilot._validate_recipe_ocr(
            {"transcriber": "native", "model": None},
            ocr_model="PaddlePaddle/PaddleOCR-VL-1.8",
            ocr_revision="a" * 40,
        )

def test_v4_freeze_binds_pilot_code_and_keeps_scorer_separate(harness, tmp_path, monkeypatch):
    pilot = tmp_path / "artifacts" / "extractbench-pilot"
    pilot.mkdir(parents=True)
    (pilot / "CALIBRATION.json").write_text("{}", encoding="utf-8")
    for rel in (*harness.CRITICAL_PILOT_FILES, *harness.CRITICAL_V4_PILOT_FILES):
        (pilot / rel).write_text("# runtime", encoding="utf-8")
    for group in (
        harness.CRITICAL_REPO_FILES, harness.CRITICAL_V2_REPO_FILES,
        harness.CRITICAL_V3_REPO_FILES, harness.CRITICAL_V4_REPO_FILES, harness.CRITICAL_EVAL_FILES,
    ):
        for rel in group:
            path = tmp_path / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("# source", encoding="utf-8")
    monkeypatch.setattr(harness.subprocess, "check_output", lambda *args, **kw: "a" * 40 if kw.get("text") else b"")
    config = dict.fromkeys(harness.REQUIRED_FREEZE_CONFIG_KEYS, "fixture")
    config.update(strategy="article", routing_mode="article", allowed_strategies=["article"],
                  prep_mode="warm_shared_prep", max_prep_workers=1, scan_marks="off", scan_marks_available=False)
    freeze = harness.build_freeze_manifest(
        pilot_root=pilot, repo_root=tmp_path, holdout_score_manifest_sha256="b" * 64,
        control=config, candidate=dict(config, ocr_vl={"table_bands": 0}), retry_policy={"retries": 0}, manifest_version=4,
        runtime_revisions=dict.fromkeys(harness.REQUIRED_V2_RUNTIME_REVISION_KEYS, "fixture"),
        control_provenance={"base_git_commit": "a" * 40, "control_files_sha256": {"fixture": "b" * 64}},
        predecessor_freeze_manifest="prior.json", predecessor_freeze_sha256="c" * 64,
    )
    assert freeze["candidate"]["ocr_vl"] == {
        "table_bands": 0, "layout_threshold": 0.3, "text_rules": 6,
        "ocr_figures": False, "crop_padding_px": 0,
    }
    (pilot / "FREEZE_MANIFEST.json").write_text(json.dumps(freeze), encoding="utf-8")
    harness.verify_freeze_manifest(pilot, repo_root=tmp_path, expected_binding=config)
    infer_base.verify_freeze_manifest(pilot, repo_root=tmp_path, expected_control_binding=config)
    for verify in (harness.verify_freeze_manifest, infer_pilot.verify_freeze_manifest):
        with pytest.raises(PermissionError, match="ocr_vl"):
            verify(pilot, repo_root=tmp_path, expected_binding=dict(config, ocr_vl={"table_bands": 3}))
    verifiers = (harness.verify_freeze_manifest, infer_pilot.verify_freeze_manifest, infer_base.verify_freeze_manifest)
    for rel in infer_pilot.LOCAL_OCR_FILES:
        path = tmp_path / rel
        assert freeze["files_sha256"][rel] == infer_pilot.sha256_file(path)
        path.write_text("# changed", encoding="utf-8")
        for verify in verifiers:
            with pytest.raises(PermissionError, match=path.name):
                verify(pilot, repo_root=tmp_path)
        path.write_text("# source", encoding="utf-8")
    # Earlier v4 manifests did not have these files. Only offline rescoring may accept them.
    older = dict(freeze)
    del older["freeze_sha256"]
    older["files_sha256"] = {k: v for k, v in freeze["files_sha256"].items() if k not in harness.LOCAL_OCR_FILES}
    payload = json.dumps(older, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    older["freeze_sha256"] = hashlib.sha256(payload).hexdigest()
    prior = pilot / "older.json"
    prior.write_text(json.dumps(older), encoding="utf-8")
    harness.verify_freeze_manifest(pilot, freeze_manifest_path=prior, verify_disk_hashes=False)
    for verify in verifiers:
        with pytest.raises(PermissionError, match="local_ocr"):
            verify(pilot, repo_root=tmp_path, freeze_manifest_path=prior)
    (pilot / "harness.py").unlink()
    infer_pilot.verify_freeze_manifest(pilot, repo_root=tmp_path)
    (pilot / "paddle_result.py").write_text("# changed", encoding="utf-8")
    with pytest.raises(PermissionError, match="paddle_result"):
        infer_pilot.verify_freeze_manifest(pilot, repo_root=tmp_path)
