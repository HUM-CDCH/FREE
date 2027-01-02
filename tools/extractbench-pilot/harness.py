"""Evaluation harness for the 24-doc ExtractBench pilot and 6-doc `--test` gate (isolated from inference).

Computes dual-window (1,800s / 10,800s) ExtractEvaluator metrics, per-family breakdowns,
tightened F4 row coverage (>= ceil(n_leaves/2) + key/identifier match at both @30m and @3h,
keeping failures=0.0 in F4 denominator and strictly 'N/A' on non-row docs), latency percentiles,
cold vs warm cache separation (refusing to pool latency distributions), real batch wall-clock
throughput (refusing resumed multi-session mixing), OCR + LLM token totals, exact-marker negative
structural control validation, paired input SHA-256 verification, paired bootstrap + LOFO analysis
(guarded for <2 families), and `--mode test6` frozen verification.
Enforces strict unified `freeze_sha256` contract on holdout and `--mode test6`.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import math
import random
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import jsonschema
from extract_bench.evaluation.evaluators.extract import ExtractEvaluator
from extract_bench.evaluation.metrics.extract.array_record_match_metric import (
    _assign_rows,
    array_item_properties,
    as_rows,
    cell_match,
)
from extract_bench.evaluation.runner import EvaluationRunner
from extract_bench.evaluation.score_case import load_extract_test_case
from extract_bench.schemas.evaluation import EvaluationResult
from extract_bench.schemas.extract_output import ExtractOutput
from extract_bench.schemas.pipeline_io import InferenceRequest, InferenceResult
from extract_bench.schemas.product import ProductType

REQUIRED_FREEZE_TOP_KEYS = (
    "freeze_sha256",
    "frozen_at",
    "git_commit",
    "git_diff_sha256",
    "holdout_score_manifest_sha256",
    "files_sha256",
    "control",
    "candidate",
)
REQUIRED_FREEZE_CONFIG_KEYS = (
    "model",
    "ocr_model",
    "ocr_revision",
    "strategy",
    "adapter",
    "routing_mode",
    "allowed_strategies",
    "article_options",
    "unified_options",
    "max_tokens",
    "limit_seconds",
    "reserve_seconds",
    "prep_mode",
    "concurrency",
    "seed",
)
OPTIONAL_FREEZE_CONFIG_KEYS = ("max_prep_workers", "scan_marks", "scan_marks_available", "ocr_dpi", "ocr_mode", "ocr_vl")
ALLOWED_FREEZE_CONFIG_KEYS = frozenset((*REQUIRED_FREEZE_CONFIG_KEYS, *OPTIONAL_FREEZE_CONFIG_KEYS))
ALLOWED_FREEZE_PREP_MODES = frozenset(("cold", "cold_overlapped", "warm_shared_prep", "docling_surya"))
VALID_SCAN_MARKS = frozenset(("off", "on"))
CRITICAL_PILOT_FILES = (
    "adapter_base.py",
    "adapter_constraints.py",
    "adapter_routing.py",
    "infer_base.py",
    "infer_pilot.py",
)
CRITICAL_V4_PILOT_FILES = (
    "paddle_result.py",
    "prep_pp_structurev3.py",
    "prep_paddleocr_vl.py",
    "paddle_doclayout_server.py",
)
CRITICAL_REPO_FILES = (
    "apps/parsing_service/src/kei_exp/convert.py",
    "apps/parsing_service/src/kei_exp/canonical.py",
    "apps/parsing_service/src/kei_exp/pagefile.py",
    "apps/parsing_service/src/kei_exp/pages.py",
    "apps/parsing_service/src/kei_exp/kie/runner.py",
    "apps/parsing_service/src/kei_exp/kie/extract/article.py",
    "apps/parsing_service/src/kei_exp/kie/extract/grounding.py",
    "apps/parsing_service/src/kei_exp/kie/extract/method.py",
    "apps/parsing_service/src/kei_exp/kie/extract/routing.py",
    "apps/parsing_service/src/kei_exp/kie/extract/run.py",
    "apps/parsing_service/src/kei_exp/kie/extract/scan_mark.py",
    "apps/parsing_service/src/kei_exp/kie/extract/schema.py",
    "apps/parsing_service/src/kei_exp/kie/extract/source_batch.py",
    "apps/parsing_service/src/kei_exp/kie/extract/tokens.py",
    "apps/parsing_service/src/kei_exp/kie/extract/unified.py",
)
DEFAULT_TEST6_REVISION = "1107fe033a94e93cbc47bb44ded14f02e9c61c62"
DEFAULT_TEST6_IDS = frozenset({
    "long/real_sm0801_eco_full",
    "medium/real_pueblo_oct_2025",
    "medium/veralto_earnings_deck_q4fy25",
    "short/W14-Atascosa SWD Well No. 4 - W-14 (Updated 01.22.2025)",
    "short/bianco-2024",
    "short/real_wyo_Goshen_2024",
})
GENERIC_FORBIDDEN_NEG_MARKERS = frozenset({
    "runtimeerror",
    "assertionerror",
    "exception",
    "filenotfounderror",
    "connectionerror",
    "localentrynotfounderror",
    "oserror",
    "valueerror",
    "typeerror",
})
INFRA_ERROR_TOKENS = (
    "FileNotFoundError",
    "ConnectionError",
    "LocalEntryNotFoundError",
    "PermissionError",
    "ModuleNotFoundError",
    "ImportError",
)


CRITICAL_V2_REPO_FILES = (
    "apps/parsing_service/src/kei_exp/kie/extract/rendering.py",
)
CRITICAL_V3_REPO_FILES = (
    "apps/parsing_service/src/kei_exp/kie/extract/scheduler.py",
    "apps/parsing_service/src/kei_exp/kie/extract/durable.py",
    "apps/parsing_service/src/kei_exp/kie/extract/calls.py",
    "apps/parsing_service/src/kei_exp/kie/extract/llm.py",
    "apps/parsing_service/src/kei_exp/kie/extract/models.py",
    "apps/parsing_service/src/kei_exp/kie/extract/assembly.py",
    "apps/parsing_service/src/kei_exp/kie/extract/captured_provider.py",
    "apps/parsing_service/src/kei_exp/kie/extract/contexts.py",
    "apps/parsing_service/src/kei_exp/kie/extract/discovery.py",
    "apps/parsing_service/src/kei_exp/kie/extract/retained.py",
    "apps/parsing_service/src/kei_exp/kie/extract/stages.py",
    "apps/parsing_service/src/kei_exp/kie/extract/value_mark.py",
    "apps/parsing_service/src/kei_exp/kie/stages/ocr.py",
    "apps/parsing_service/src/kei_exp/workflows/config.py",
    "apps/parsing_service/src/kei_exp/workflows/durable_extract.py",
    "apps/parsing_service/src/kei_exp/workflows/convert.py",
    "apps/parsing_service/src/kei_exp/result.py",
    "apps/parsing_service/src/kei_exp/transcription/native.py",
    "apps/parsing_service/src/kei_exp/transcription/native_pdf.py",
    "apps/parsing_service/src/kei_exp/transcription/hybrid.py",
    "apps/parsing_service/src/kei_exp/transcription/types.py",
    "packages/extraction/src/extraction-method.ts",
)
LOCAL_OCR_FILES = (
    "apps/parsing_service/src/kei_exp/kie/local_ocr.py",
    "apps/parsing_service/src/kei_exp/kie/vision/rapid.py",
    "apps/parsing_service/src/kei_exp/kie/vision/desktop_rapidocr.json",
)
CRITICAL_V4_REPO_FILES = (
    "apps/parsing_service/src/kei_exp/files.py",
    *LOCAL_OCR_FILES,
)
CRITICAL_EVAL_FILES = (
    "artifacts/extractbench-pilot/harness.py",
    "artifacts/extractbench-pilot/historical_rescore.py",
)
ALLOWED_HTTP_TIMEOUT_MODES = frozenset({
    "remaining_budget_per_call",
    "capped_1800s_within_remaining_wall",
    "remaining_wall",
    "extract_timeout",
})
REQUIRED_V2_RUNTIME_REVISION_KEYS = (
    "docker_image_id",
    "vllm_version",
    "model_revision",
    "tokenizer_revision",
)


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _canonical_schema_sha256(schema_obj: Any) -> str:
    return hashlib.sha256(
        json.dumps(schema_obj, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def _schema_hashes_match(
    run_info: dict[str, Any],
    expected_canon_sha: str | None,
    expected_file_sha: str | None,
) -> bool:
    r_sha = run_info.get("schema_sha256")
    r_canon = run_info.get("schema_canonical_sha256")
    r_file = run_info.get("schema_file_sha256")
    if not r_sha:
        return False
    if expected_canon_sha and r_sha == expected_canon_sha:
        if r_canon is not None and r_canon != expected_canon_sha:
            return False
        return r_file is None or expected_file_sha is None or r_file == expected_file_sha
    return r_canon is None and r_file is None and expected_file_sha is not None and r_sha == expected_file_sha


def build_freeze_manifest(
    *,
    pilot_root: Path,
    repo_root: Path,
    holdout_score_manifest_sha256: str,
    control: dict[str, Any],
    candidate: dict[str, Any],
    retry_policy: dict[str, Any],
    runtime_revisions: dict[str, Any],
    control_provenance: dict[str, Any],
    extra_files: list[str] | tuple[str, ...] = (),
    extra_metadata: dict[str, Any] | None = None,
    manifest_version: int = 2,
    predecessor_freeze_manifest: str | None = None,
    predecessor_freeze_sha256: str | None = None,
) -> dict[str, Any]:
    """Build a v2–v4 freeze manifest with separate hashes for inference and evaluation."""
    m_ver = int(manifest_version)
    if m_ver < 2:
        raise ValueError(f"build_freeze_manifest requires manifest_version >= 2, got {manifest_version!r}")
    git_commit = subprocess.check_output(["git", "-C", str(repo_root), "rev-parse", "HEAD"], text=True).strip()
    git_diff_sha256 = hashlib.sha256(subprocess.check_output(["git", "-C", str(repo_root), "diff"])).hexdigest()
    files_sha: dict[str, str] = {}
    pilot_rel_list = (*CRITICAL_PILOT_FILES, *(CRITICAL_V4_PILOT_FILES if m_ver >= 4 else ()))
    for rel in pilot_rel_list:
        files_sha[rel] = sha256_file(pilot_root / rel)
    repo_rel_list = (
        *CRITICAL_REPO_FILES,
        *CRITICAL_V2_REPO_FILES,
        *(CRITICAL_V3_REPO_FILES if m_ver >= 3 else ()),
        *(CRITICAL_V4_REPO_FILES if m_ver >= 4 else ()),
        *extra_files,
    )
    for rel in dict.fromkeys(repo_rel_list):
        p = repo_root / rel
        if not p.is_file():
            raise FileNotFoundError(f"Missing required freeze file: {p}")
        files_sha[rel] = sha256_file(p)
    eval_files_sha: dict[str, str] = {}
    for rel in CRITICAL_EVAL_FILES:
        p = repo_root / rel
        if not p.is_file():
            raise FileNotFoundError(f"Missing required eval freeze file: {p}")
        eval_files_sha[rel] = sha256_file(p)
    cal_path = pilot_root / "CALIBRATION.json"
    if not cal_path.is_file():
        raise FileNotFoundError(f"Missing required CALIBRATION.json: {cal_path}")
    model_id = str(candidate.get("ocr_model", "")).rstrip("/").rsplit("/", 1)[-1]
    if m_ver >= 4 and ("ocr_vl" in candidate or "ocr_mode" in candidate or model_id.startswith("PaddleOCR-VL")):
        from paddle_result import frozen_vl_settings

        # Preserve resolved defaults so an offline rescore need not assume today's settings.
        candidate = dict(candidate, ocr_vl=frozen_vl_settings(candidate))
    payload: dict[str, Any] = {
        "manifest_version": m_ver,
        "frozen_at": datetime.now(UTC).isoformat(),
        "git_commit": git_commit,
        "git_diff_sha256": git_diff_sha256,
        "holdout_score_manifest_sha256": holdout_score_manifest_sha256,
        "calibration_sha256": sha256_file(cal_path),
        "retry_policy": retry_policy,
        "runtime_revisions": runtime_revisions,
        "control_provenance": control_provenance,
        "files_sha256": files_sha,
        "eval_files_sha256": eval_files_sha,
        "control": control,
        "candidate": candidate,
    }
    if predecessor_freeze_manifest is not None:
        payload["predecessor_freeze_manifest"] = predecessor_freeze_manifest
    if predecessor_freeze_sha256 is not None:
        payload["predecessor_freeze_sha256"] = predecessor_freeze_sha256
    if extra_metadata:
        payload.update(extra_metadata)
    freeze_sha = hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    return {**payload, "freeze_sha256": freeze_sha}


def verify_freeze_manifest(
    pilot_root: Path,
    *,
    repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    expected_binding: dict[str, Any] | None = None,
    require_critical_files: bool = True,
    verify_disk_hashes: bool = True,
) -> dict[str, Any]:
    """Verify a v1–v4 freeze manifest, including the v4 Paddle and scan mark settings."""
    freeze_path = freeze_manifest_path or (pilot_root / "FREEZE_MANIFEST.json")
    if not freeze_path.is_file():
        raise PermissionError(f"Frozen evaluation blocked: missing {freeze_path}")
    data = json.loads(freeze_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not data:
        raise PermissionError(f"Frozen evaluation blocked: empty or malformed {freeze_path}")

    for req_key in REQUIRED_FREEZE_TOP_KEYS:
        if req_key not in data or data[req_key] in (None, "", {}):
            raise PermissionError(f"Frozen evaluation blocked: missing or empty required {req_key!r} in {freeze_path}")

    manifest_version = int(data.get("manifest_version") or 1)
    for arm_name in ("control", "candidate"):
        arm_cfg = data[arm_name]
        if not isinstance(arm_cfg, dict):
            raise PermissionError(f"Frozen evaluation blocked: {arm_name!r} must be a dict")
        missing_cfg = [k for k in REQUIRED_FREEZE_CONFIG_KEYS if k not in arm_cfg]
        extra_cfg = [k for k in arm_cfg if k not in ALLOWED_FREEZE_CONFIG_KEYS]
        if missing_cfg or extra_cfg:
            raise PermissionError(
                f"Frozen evaluation blocked: {arm_name!r} config keys mismatch "
                f"(missing={missing_cfg}, extra={extra_cfg})"
            )
        prep_m = arm_cfg["prep_mode"]
        if prep_m not in ALLOWED_FREEZE_PREP_MODES:
            raise PermissionError(f"Frozen evaluation blocked: invalid {arm_name}.prep_mode={prep_m!r}")
        if manifest_version >= 3 and "max_prep_workers" not in arm_cfg:
            raise PermissionError(
                f"Frozen v3 evaluation blocked: {arm_name!r} missing required 'max_prep_workers'"
            )
        if "max_prep_workers" in arm_cfg:
            mpw = arm_cfg["max_prep_workers"]
            if type(mpw) is not int or mpw < 1:
                raise PermissionError(
                    f"Frozen evaluation blocked: {arm_name}.max_prep_workers must be a positive int, got {mpw!r}"
                )
            if prep_m == "cold_overlapped" and mpw < 2:
                raise PermissionError(
                    f"Frozen evaluation blocked: {arm_name}.prep_mode='cold_overlapped' requires max_prep_workers >= 2, got {mpw!r}"
                )
            if prep_m in ("cold", "warm_shared_prep", "docling_surya") and mpw != 1:
                raise PermissionError(
                    f"Frozen evaluation blocked: {arm_name}.prep_mode={prep_m!r} requires max_prep_workers == 1, got {mpw!r}"
                )
        if "ocr_dpi" in arm_cfg or "ocr_mode" in arm_cfg or "ocr_vl" in arm_cfg:
            if manifest_version < 4 or arm_name != "candidate" or prep_m != "warm_shared_prep":
                raise PermissionError("Paddle OCR pins require a v4 precomputed candidate")
            if "ocr_dpi" in arm_cfg and (type(arm_cfg["ocr_dpi"]) is not int or arm_cfg["ocr_dpi"] <= 0):
                raise PermissionError("Invalid frozen ocr_dpi")
            if "ocr_mode" in arm_cfg and arm_cfg["ocr_mode"] not in ("layout", "layout-spotting", "spotting"):
                raise PermissionError("Invalid frozen ocr_mode")
            if "ocr_vl" in arm_cfg and not isinstance(arm_cfg["ocr_vl"], dict):
                raise PermissionError("Invalid frozen ocr_vl")
        if manifest_version >= 4 and "scan_marks" not in arm_cfg:
            raise PermissionError(
                f"Frozen v4 evaluation blocked: {arm_name!r} missing required 'scan_marks'"
            )
        if "scan_marks" in arm_cfg and arm_cfg["scan_marks"] not in VALID_SCAN_MARKS:
            raise PermissionError(
                f"Frozen evaluation blocked: invalid {arm_name}.scan_marks={arm_cfg['scan_marks']!r}"
            )
        if "scan_marks_available" in arm_cfg and type(arm_cfg["scan_marks_available"]) is not bool:
            raise PermissionError(
                f"Frozen evaluation blocked: invalid {arm_name}.scan_marks_available={arm_cfg['scan_marks_available']!r}"
            )

    files_map = data["files_sha256"]
    if not isinstance(files_map, dict) or not files_map:
        raise PermissionError("Frozen evaluation blocked: files_sha256 must be a non-empty mapping")

    if require_critical_files:
        missing_critical = [
            rel for rel in (*CRITICAL_PILOT_FILES, *CRITICAL_REPO_FILES) if rel not in files_map
        ]
        if missing_critical:
            raise PermissionError(
                f"Frozen evaluation blocked: files_sha256 missing critical files {missing_critical}"
            )

    if manifest_version >= 2:
        if require_critical_files:
            for v2_rel in CRITICAL_V2_REPO_FILES:
                if v2_rel not in files_map:
                    raise PermissionError(f"Frozen v2 evaluation blocked: files_sha256 missing {v2_rel}")
            if manifest_version >= 3:
                for v3_rel in CRITICAL_V3_REPO_FILES:
                    if v3_rel not in files_map:
                        raise PermissionError(f"Frozen v3 evaluation blocked: files_sha256 missing {v3_rel}")
            if manifest_version >= 4:
                for v4_pilot in CRITICAL_V4_PILOT_FILES:
                    if v4_pilot not in files_map and f"artifacts/extractbench-pilot/{v4_pilot}" not in files_map:
                        raise PermissionError(f"Frozen v4 evaluation blocked: files_sha256 missing {v4_pilot}")
                for v4_rel in CRITICAL_V4_REPO_FILES:
                    # Offline rescoring accepts preserved v4 manifests from before the shared OCR reader.
                    if not verify_disk_hashes and v4_rel in LOCAL_OCR_FILES:
                        continue
                    if v4_rel not in files_map:
                        raise PermissionError(f"Frozen v4 evaluation blocked: files_sha256 missing {v4_rel}")
            for eval_rel in (*CRITICAL_EVAL_FILES, "harness.py", "historical_rescore.py"):
                if eval_rel in files_map:
                    raise PermissionError(
                        f"Frozen v2 evaluation blocked: eval file {eval_rel} must reside in eval_files_sha256, not runtime files_sha256"
                    )
        eval_files_map = data.get("eval_files_sha256")
        if not isinstance(eval_files_map, dict) or not eval_files_map:
            raise PermissionError("Frozen v2 evaluation blocked: missing or empty eval_files_sha256")
        if require_critical_files:
            for eval_rel in CRITICAL_EVAL_FILES:
                if eval_rel not in eval_files_map:
                    raise PermissionError(f"Frozen v2 evaluation blocked: eval_files_sha256 missing {eval_rel}")
        cal_sha = data.get("calibration_sha256")
        if not isinstance(cal_sha, str) or not cal_sha.strip():
            raise PermissionError("Frozen v2 evaluation blocked: missing calibration_sha256")
        cal_file = pilot_root / "CALIBRATION.json"
        if cal_file.is_file() and sha256_file(cal_file) != cal_sha:
            raise PermissionError("Frozen v2 evaluation blocked: CALIBRATION.json SHA-256 mismatch")
        if not isinstance(data.get("retry_policy"), dict) or not data["retry_policy"]:
            raise PermissionError("Frozen v2 evaluation blocked: missing or empty retry_policy")
        rt_rev = data.get("runtime_revisions")
        if not isinstance(rt_rev, dict):
            raise PermissionError("Frozen v2 evaluation blocked: missing runtime_revisions")
        for rk in REQUIRED_V2_RUNTIME_REVISION_KEYS:
            if not isinstance(rt_rev.get(rk), str) or not rt_rev[rk].strip():
                raise PermissionError(f"Frozen v2 evaluation blocked: missing runtime_revisions.{rk}")
        c_prov = data.get("control_provenance")
        if not isinstance(c_prov, dict):
            raise PermissionError("Frozen v2 evaluation blocked: missing control_provenance")
        if not isinstance(c_prov.get("base_git_commit"), str) or not c_prov["base_git_commit"].strip():
            raise PermissionError("Frozen v2 evaluation blocked: missing control_provenance.base_git_commit")
        if not isinstance(c_prov.get("control_files_sha256"), dict) or not c_prov["control_files_sha256"]:
            raise PermissionError("Frozen v2 evaluation blocked: missing control_provenance.control_files_sha256")
    if manifest_version >= 3:
        for pred_key in ("predecessor_freeze_manifest", "predecessor_freeze_sha256"):
            if not isinstance(data.get(pred_key), str) or not data[pred_key].strip():
                raise PermissionError(f"Frozen v3 evaluation blocked: missing or empty {pred_key}")

    recorded = data["freeze_sha256"]
    payload = {k: v for k, v in data.items() if k != "freeze_sha256"}
    expected = hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    if recorded != expected:
        raise PermissionError(f"Frozen evaluation blocked: freeze_sha256 mismatch in {freeze_path}")

    if verify_disk_hashes:
        for rel_path, exp_sha in files_map.items():
            candidate_paths = [pilot_root / rel_path]
            if repo_root is not None:
                candidate_paths.append(repo_root / rel_path)
            target = next((p for p in candidate_paths if p.is_file()), None)
            if target is None:
                raise PermissionError(f"Frozen evaluation blocked: missing frozen file {rel_path}")
            if sha256_file(target) != exp_sha:
                raise PermissionError(f"Frozen evaluation blocked: SHA-256 mismatch for frozen file {rel_path}")
        if manifest_version >= 2:
            for rel_path, exp_sha in (data.get("eval_files_sha256") or {}).items():
                candidate_paths = [pilot_root / rel_path, pilot_root / Path(rel_path).name]
                if repo_root is not None:
                    candidate_paths.insert(0, repo_root / rel_path)
                target = next((p for p in candidate_paths if p.is_file()), None)
                if target is None:
                    raise PermissionError(f"Frozen evaluation blocked: missing frozen eval file {rel_path}")
                if sha256_file(target) != exp_sha:
                    raise PermissionError(f"Frozen evaluation blocked: SHA-256 mismatch for frozen eval file {rel_path}")

        if repo_root is not None and (repo_root / ".git").exists():
            actual_commit = subprocess.check_output(
                ["git", "-C", str(repo_root), "rev-parse", "HEAD"], text=True
            ).strip()
            if data["git_commit"] != actual_commit:
                raise PermissionError(
                    f"Frozen evaluation blocked: git_commit {data['git_commit']!r} != {actual_commit!r}"
                )
            diff_bytes = subprocess.check_output(["git", "-C", str(repo_root), "diff"])
            actual_diff_sha = hashlib.sha256(diff_bytes).hexdigest()
            if data["git_diff_sha256"] != actual_diff_sha:
                raise PermissionError(
                    f"Frozen evaluation blocked: git_diff_sha256 mismatch vs {repo_root}"
                )

    if "ocr_vl" in data["candidate"]:
        from paddle_result import frozen_vl_settings

        frozen_vl_settings(data["candidate"])

    if expected_binding is not None:
        bound_sources = {"scan_marks": "off", "ocr_dpi": 250, "ocr_mode": "layout", **data, **data["candidate"]}
        if "ocr_vl" in expected_binding:
            from paddle_result import frozen_vl_settings

            expected = dict(bound_sources, ocr_vl=expected_binding["ocr_vl"])
            if frozen_vl_settings(expected) != frozen_vl_settings(bound_sources):
                raise PermissionError("Frozen ocr_vl differs from execution")
        for key in (*REQUIRED_FREEZE_CONFIG_KEYS, "git_commit", "git_diff_sha256", "scan_marks", "ocr_dpi", "ocr_mode"):
            frozen = bound_sources[key]
            if key in expected_binding and frozen != expected_binding[key]:
                raise PermissionError(
                    f"Frozen evaluation blocked: {key}={expected_binding[key]!r} != frozen {frozen!r}"
                )
        if ("scan_marks_available" in bound_sources
                and expected_binding.get("scan_marks_available") is not bound_sources["scan_marks_available"]):
            raise PermissionError("Frozen scan_marks_available differs from execution")
        if "max_prep_workers" in bound_sources or "max_prep_workers" in expected_binding:
            frozen_mpw = bound_sources.get("max_prep_workers", 1)
            exp_mpw = expected_binding.get("max_prep_workers", 1)
            if frozen_mpw != exp_mpw:
                raise PermissionError(
                    f"Frozen evaluation blocked: max_prep_workers={exp_mpw!r} != frozen {frozen_mpw!r}"
                )
    return data


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    if len(s) == 1:
        return s[0]
    idx = (len(s) - 1) * p
    lo = math.floor(idx)
    hi = min(len(s) - 1, lo + 1)
    frac = idx - lo
    return s[lo] * (1.0 - frac) + s[hi] * frac


def _flatten_schema_leaves(item_props: dict[str, Any], prefix: tuple[str, ...] = ()) -> list[tuple[tuple[str, ...], str]]:
    leaves: list[tuple[tuple[str, ...], str]] = []
    for k, v in item_props.items():
        if not isinstance(v, dict):
            leaves.append(((*prefix, k), k))
            continue
        sub_obj = None
        if v.get("type") == "object" and isinstance(v.get("properties"), dict):
            sub_obj = v["properties"]
        elif isinstance(v.get("anyOf"), list):
            for branch in v["anyOf"]:
                if isinstance(branch, dict) and branch.get("type") == "object" and isinstance(branch.get("properties"), dict):
                    sub_obj = branch["properties"]
                    break
        if sub_obj is not None:
            leaves.extend(_flatten_schema_leaves(sub_obj, (*prefix, k)))
        else:
            leaves.append(((*prefix, k), k))
    return leaves


def _get_nested(row: Any, path: tuple[str, ...]) -> Any:
    cur = row
    for part in path:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(part)
    return cur


def _select_row_key_specs(
    gt_rows: list[Any],
    non_null_specs: list[tuple[tuple[str, ...], str]],
) -> list[tuple[tuple[str, ...], str]]:
    """Select distinct primary row identifier leaf(s); never rely on repeating *_code columns (#21)."""
    n_rows = len(gt_rows)
    min_distinct = max(1, n_rows - 1) if n_rows >= 2 else 1

    id_exact = {"id", "seq", "line", "txn_id", "line_no", "item_id", "entry_id", "tx_id", "row_seq"}
    primary_suffixes = ("_id", "_no", "_num", "_number", "_seq", "_key", "_ref", "_line")

    candidates: list[tuple[int, int, tuple[tuple[str, ...], str]]] = []
    for idx, (path, name) in enumerate(non_null_specs):
        vals = [_get_nested(r, path) for r in gt_rows if isinstance(r, dict) and _get_nested(r, path) is not None]
        n_uniq = len({json.dumps(v, sort_keys=True) if isinstance(v, (dict, list)) else v for v in vals})
        if n_uniq < min_distinct:
            continue
        lname = name.lower()
        is_primary_name = 1 if (lname in id_exact or lname.endswith(primary_suffixes)) else 0
        candidates.append((is_primary_name, n_uniq, (path, name)))

    primary_matches = [c[2] for c in candidates if c[0] == 1]
    if primary_matches:
        return primary_matches
    if candidates:
        candidates.sort(key=lambda item: item[1], reverse=True)
        return [candidates[0][2]]
    return [non_null_specs[0]]


def _row_meets_strict_coverage(
    actual_row: Any,
    expected_row: Any,
    leaf_specs: list[tuple[tuple[str, ...], str]],
    key_specs: list[tuple[tuple[str, ...], str]],
) -> bool:
    """Require >= ceil(n_leaves / 2) matching fields AND primary distinct row key match."""
    if not isinstance(actual_row, dict) or not isinstance(expected_row, dict) or not leaf_specs:
        return False

    non_null_specs = [(p, name) for p, name in leaf_specs if _get_nested(expected_row, p) is not None]
    if not non_null_specs:
        return True

    active_keys = [
        (p, name) for p, name in key_specs if _get_nested(expected_row, p) is not None
    ] or [non_null_specs[0]]

    matched_leaves = 0
    key_matched = False
    key_paths = {p for p, _ in active_keys}
    for path, leaf_name in non_null_specs:
        e_val = _get_nested(expected_row, path)
        a_val = _get_nested(actual_row, path)
        if cell_match(a_val, e_val, leaf_name, fuzzy_field_thresholds={}):
            matched_leaves += 1
            if path in key_paths:
                key_matched = True

    min_required = math.ceil(len(non_null_specs) / 2)
    return key_matched and matched_leaves >= min_required


def _single_row_array_key(data_schema: dict[str, Any]) -> str | None:
    props = data_schema.get("properties", {}) if isinstance(data_schema, dict) else {}
    arr_keys = [
        k for k, v in props.items()
        if any(
            (isinstance(b, dict) and b.get("type") == "array" and isinstance(b.get("items"), dict) and b["items"].get("type") == "object")
            for b in (v.get("anyOf", [v]) if isinstance(v, dict) else [])
        )
    ]
    return arr_keys[0] if len(arr_keys) == 1 else None


def _is_multi_row_array_doc(data_schema: dict[str, Any], expected_output: dict[str, Any] | None) -> bool:
    arr_key = _single_row_array_key(data_schema)
    if arr_key is None or not isinstance(expected_output, dict):
        return False
    return len(as_rows(expected_output.get(arr_key))) >= 2


def compute_f4_row_coverage(expected_output: dict, predicted_data: dict, data_schema: dict) -> float | str:
    """Compute strict matched-row recall / coverage for any schema with 1 primary object array."""
    props = data_schema.get("properties", {})
    arr_key = _single_row_array_key(data_schema)
    if arr_key is None:
        return "N/A (no single primary row array)"
    gt_rows = as_rows(expected_output.get(arr_key))
    pred_rows = as_rows(predicted_data.get(arr_key))
    if not gt_rows:
        return 1.0 if not pred_rows else 0.0
    if not pred_rows:
        return 0.0

    arr_schema = props[arr_key]
    for b in arr_schema.get("anyOf", [arr_schema]):
        if b.get("type") == "array":
            arr_schema = b
            break
    item_props = dict(array_item_properties(arr_schema))
    subfields = list(item_props.keys())
    leaf_specs = _flatten_schema_leaves(item_props)
    key_specs = _select_row_key_specs(gt_rows, leaf_specs)
    pairs = _assign_rows(
        pred_rows,
        gt_rows,
        subfields=subfields,
        fuzzy_field_thresholds={},
        field_schemas=item_props,
    )
    matched = sum(
        1 for a_idx, e_idx in pairs
        if _row_meets_strict_coverage(pred_rows[a_idx], gt_rows[e_idx], leaf_specs, key_specs)
    )
    return round(matched / len(gt_rows), 6)


def _extract_ocr_tokens(pre: dict[str, Any]) -> tuple[int, int]:
    """Sum OCR input/output tokens across supported pagefile token shapes."""
    if not isinstance(pre, dict):
        return 0, 0
    in_tok = 0
    out_tok = 0
    if isinstance(pre.get("ocr_input_tokens"), int):
        in_tok += pre["ocr_input_tokens"]
    if isinstance(pre.get("ocr_output_tokens"), int):
        out_tok += pre["ocr_output_tokens"]
    tokens_obj = pre.get("tokens")
    if isinstance(tokens_obj, dict):
        if any(k in tokens_obj for k in ("input", "output", "input_tokens", "output_tokens", "prompt_tokens", "completion_tokens")):
            in_tok += int(tokens_obj.get("input") or tokens_obj.get("input_tokens") or tokens_obj.get("prompt_tokens") or 0)
            out_tok += int(tokens_obj.get("output") or tokens_obj.get("output_tokens") or tokens_obj.get("completion_tokens") or 0)
        else:
            for val in tokens_obj.values():
                if isinstance(val, dict):
                    in_tok += int(val.get("input") or val.get("input_tokens") or val.get("prompt_tokens") or 0)
                    out_tok += int(val.get("output") or val.get("output_tokens") or val.get("completion_tokens") or 0)
    return in_tok, out_tok


def _verify_unrepairable_nonempty_pages_cycle(pdf_path: Path | None) -> dict[str, Any]:
    """Independently inspect PDF /Pages graph to prove a cycle involving a non-empty /Pages node (#17)."""
    if pdf_path is None or not pdf_path.is_file():
        return {"verified": False, "reason": f"missing input PDF for structural inspection: {pdf_path}"}
    raw = pdf_path.read_bytes()
    objs: dict[tuple[int, int], bytes] = {}
    for m in re.finditer(rb"(?m)^(\d+)\s+(\d+)\s+obj\b(.*?)\bendobj", raw, flags=re.DOTALL):
        objs[(int(m.group(1)), int(m.group(2)))] = m.group(3)

    pages_nodes: dict[tuple[int, int], dict[str, Any]] = {}
    for ref, body in objs.items():
        if re.search(rb"/Type\s*/Pages\b", body):
            km = re.search(rb"/Kids\s*\[(.*?)\]", body, flags=re.DOTALL)
            kids = [(int(a), int(b)) for a, b in re.findall(rb"(\d+)\s+(\d+)\s+R", km.group(1))] if km else []
            cm = re.search(rb"/Count\s+(\d+)", body)
            count = int(cm.group(1)) if cm else 0
            pages_nodes[ref] = {"kids": kids, "count": count}

    if not pages_nodes:
        return {"verified": False, "reason": "no /Pages nodes found"}

    visited: set[tuple[int, int]] = set()
    stack: list[tuple[int, int]] = []
    defect_nodes: set[tuple[int, int]] = set()

    def dfs(u: tuple[int, int]) -> None:
        visited.add(u)
        stack.append(u)
        for v in pages_nodes.get(u, {}).get("kids", []):
            if v in stack:
                defect_nodes.update(stack[stack.index(v):])
            elif v in pages_nodes:
                if v in visited:
                    # Repeated/shared /Pages reference (diamond / duplicate kid in /Kids)
                    defect_nodes.add(v)
                else:
                    dfs(v)
        stack.pop()

    for node in pages_nodes:
        if node not in visited:
            dfs(node)

    has_defect = bool(defect_nodes)
    nonempty_defect_nodes = [
        node for node in defect_nodes
        if pages_nodes[node]["count"] > 0
        or any(k not in pages_nodes for k in pages_nodes[node]["kids"])
    ]
    unrepairable = has_defect and bool(nonempty_defect_nodes)
    return {
        "verified": unrepairable,
        "has_cycle_or_duplicate_pages_node": has_defect,
        "defect_nodes": [f"{a} {b}" for a, b in sorted(defect_nodes)],
        "nonempty_defect_nodes": [f"{a} {b}" for a, b in sorted(nonempty_defect_nodes)],
    }


def evaluate_negative_controls(
    manifest: dict[str, Any],
    neg_dir: Path | None,
    *,
    inputs_dir: Path | None = None,
) -> dict[str, Any] | None:
    if neg_dir is None:
        return None
    neg_docs = {doc_id: meta for doc_id, meta in sorted(manifest["docs"].items()) if meta["split"] == "neg"}
    if not neg_docs:
        return None
    controls: dict[str, Any] = {}
    all_passed = True
    for doc_id, meta in neg_docs.items():
        run_path = neg_dir / doc_id / "run.json"
        pred_path = neg_dir / doc_id / "prediction.json"
        if not run_path.is_file():
            controls[doc_id] = {
                "doc_id": doc_id,
                "excluded_from_f1_denominator": True,
                "f1": "N/A",
                "pass": False,
                "reason": "missing run.json",
            }
            all_passed = False
            continue
        n_run = json.loads(run_path.read_text(encoding="utf-8"))
        err_text = str(n_run.get("error") or "")
        has_fake_pred = pred_path.is_file()
        infra_error = any(tok in err_text for tok in INFRA_ERROR_TOKENS)
        neg_meta = meta.get("negative_control") or {}
        expected_all = list(neg_meta.get("expected_error_markers") or [])
        expected_any = list(neg_meta.get("expected_error_any_of") or [])
        invalid_generic = [
            m for m in (*expected_all, *expected_any)
            if m.strip().lower() in GENERIC_FORBIDDEN_NEG_MARKERS
        ]
        if (not expected_all and not expected_any) or invalid_generic:
            marker_ok = False
        else:
            ok_all = (not expected_all) or all(m.lower() in err_text.lower() for m in expected_all)
            ok_any = (not expected_any) or any(m.lower() in err_text.lower() for m in expected_any)
            marker_ok = ok_all and ok_any
        neg_schema_path = (inputs_dir / "neg" / doc_id / "schema.json") if inputs_dir else None
        neg_canon_sha = (
            _canonical_schema_sha256(json.loads(neg_schema_path.read_text(encoding="utf-8")))
            if neg_schema_path is not None and neg_schema_path.is_file()
            else None
        )
        hash_ok = (
            n_run.get("pdf_sha256") == meta["pdf_sha256"]
            and _schema_hashes_match(n_run, neg_canon_sha, meta["schema_sha256"])
        )

        # #17: For non-empty /Pages cycle, also prove structurally on input.pdf that repair is refused,
        # and verify candidate did NOT apply pages_tree_repair.
        structural_proof: dict[str, Any] | None = None
        structural_ok = True
        if neg_meta.get("require_unrepairable_tree") or neg_meta.get("kind") == "nonempty_pages_cycle":
            pdf_candidate = (inputs_dir / "neg" / doc_id / "input.pdf") if inputs_dir else None
            structural_proof = _verify_unrepairable_nonempty_pages_cycle(pdf_candidate)
            pre_block = n_run.get("pre") if isinstance(n_run.get("pre"), dict) else {}
            ptr_info = n_run.get("pages_tree_repair")
            if ptr_info is None:
                ptr_info = pre_block.get("pages_tree_repair")
            is_candidate_run = (
                "method" in n_run
                or "routing_mode" in n_run
                or "pages_tree_repair" in pre_block
                or (isinstance(n_run.get("effective_options"), dict) and "routing_mode" in n_run["effective_options"])
            )
            if is_candidate_run:
                not_repaired_ok = isinstance(ptr_info, dict) and ptr_info.get("applied") is False
            else:
                not_repaired_ok = (ptr_info is None) or (isinstance(ptr_info, dict) and ptr_info.get("applied") is False)
            structural_ok = bool(structural_proof["verified"]) and not_repaired_ok

        passed = (
            n_run.get("status") == "parse_error"
            and (not has_fake_pred)
            and (not infra_error)
            and marker_ok
            and hash_ok
            and structural_ok
        )
        if not passed:
            all_passed = False
        controls[doc_id] = {
            "doc_id": doc_id,
            "kind": neg_meta.get("kind"),
            "excluded_from_f1_denominator": True,
            "f1": "N/A (negative parser control)",
            "status": n_run.get("status"),
            "error": err_text,
            "expected_error_markers": expected_all,
            "expected_error_any_of": expected_any,
            "invalid_generic_markers": invalid_generic,
            "marker_matched": marker_ok,
            "hash_matched": hash_ok,
            "structural_proof": structural_proof,
            "structural_ok": structural_ok,
            "infra_error_detected": infra_error,
            "has_prediction_file": has_fake_pred,
            "pass": passed,
        }
    return {"all_passed": all_passed, "controls": controls}


def _observed_token_stats(run_info: dict[str, Any]) -> tuple[int | None, int | None]:
    obs_req = run_info.get("observed_max_request_max_tokens")
    obs_comp = run_info.get("observed_max_completion_tokens")
    calls = run_info.get("calls") or []
    if obs_req is None:
        req_vals: list[int] = []
        for c in calls:
            if isinstance(c, list) and len(c) > 4:
                if isinstance(c[4], dict) and isinstance(c[4].get("max_tokens"), int):
                    req_vals.append(c[4]["max_tokens"])
                elif isinstance(c[4], int):
                    req_vals.append(c[4])
        if req_vals:
            obs_req = max(req_vals)
    if obs_comp is None:
        comp_vals = [c[1] for c in calls if isinstance(c, list) and len(c) > 1 and isinstance(c[1], int)]
        if comp_vals:
            obs_comp = max(comp_vals)
    return obs_req, obs_comp


def _scan_settings(row: dict[str, Any]) -> tuple[str, bool]:
    """Older arms did not record availability and always had scan marks off."""
    mode = row.get("scan_marks", "off")
    available = row.get("scan_marks_available")
    if available is None and mode == "off":
        available = False
    if mode not in VALID_SCAN_MARKS or type(available) is not bool or (mode == "off" and available):
        raise ValueError(f"Invalid scan_marks={mode!r} or scan_marks_available={available!r}")
    return mode, available


def _matches_prep_and_marks(
    run: dict[str, Any], config: dict[str, Any], version: int, *, historical: bool = False,
) -> bool:
    if version >= 4 and ("scan_marks" not in run or type(run.get("scan_marks_available")) is not bool):
        return False
    mode, available = _scan_settings(run)
    if mode != config.get("scan_marks", "off") or config.get("scan_marks_available", available) is not available:
        return False
    pre = run.get("pre") or {}
    if "ocr_vl" in config and run.get("status") in ("complete", "partial") and pre.get("transcriber") != "paddleocr_vl":
        return False
    if pre.get("transcriber") in ("paddleocr_vl", "pp_structurev3"):
        if version < 4 or pre.get("dpi") != config.get("ocr_dpi", 250):
            return False
        if not pre.get("ocr_revision") or pre["ocr_revision"] != config["ocr_revision"]:
            return False
        if pre["transcriber"] == "paddleocr_vl":
            if pre.get("mode") != config.get("ocr_mode", "layout"):
                return False
            # Preserved test6 runs made before these settings were recorded lack both keys.
            if historical and "ocr_vl" not in config and "ocr_vl" not in pre:
                return True
            from paddle_result import matches_vl_settings

            return matches_vl_settings(config, pre.get("ocr_vl"))
    return True


def evaluate_split(
    *,
    pilot_root: Path,
    run_dir: Path,
    split: str,
    score_dir: Path | None = None,
    neg_dir: Path | None = None,
    inputs_dir: Path | None = None,
    repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    frozen: bool = False,
    allow_missing_runs: bool = False,
) -> dict[str, Any]:
    freeze_data: dict[str, Any] | None = None
    if split == "holdout" or frozen:
        freeze_data = verify_freeze_manifest(
            pilot_root, repo_root=repo_root, freeze_manifest_path=freeze_manifest_path,
        )

    score_root = score_dir or (pilot_root / "score")
    manifest = json.loads((pilot_root / "CORPUS_MANIFEST.json").read_text(encoding="utf-8"))
    docs = {
        doc_id: meta
        for doc_id, meta in sorted(manifest["docs"].items())
        if meta["split"] == split
    }
    if not docs:
        raise ValueError(f"No docs found for split={split!r}")

    holdout_manifest: dict[str, Any] | None = None
    if split == "holdout":
        hm_path = score_root / "HOLDOUT_SCORE_MANIFEST.json"
        if not hm_path.is_file():
            raise FileNotFoundError(
                f"Holdout scoring requires isolated {hm_path} (separate from public CORPUS_MANIFEST.json)"
            )
        assert freeze_data is not None
        actual_hm_sha = sha256_file(hm_path)
        if actual_hm_sha != freeze_data["holdout_score_manifest_sha256"]:
            raise PermissionError(
                f"Holdout manifest SHA-256 mismatch: {actual_hm_sha} != {freeze_data['holdout_score_manifest_sha256']}"
            )
        holdout_manifest = json.loads(hm_path.read_text(encoding="utf-8"))
        hm_docs = holdout_manifest.get("holdout_docs") or holdout_manifest.get("holdout_test_json_sha256") or {}
        if set(hm_docs.keys()) != set(docs.keys()):
            raise ValueError(f"HOLDOUT_SCORE_MANIFEST doc keys {sorted(hm_docs)} != {sorted(docs)}")

    run_manifest_path = run_dir / "run_manifest.json"
    run_manifest = json.loads(run_manifest_path.read_text(encoding="utf-8")) if run_manifest_path.is_file() else {}
    manifest_resumed = bool(run_manifest.get("resumed", False))

    evaluator = ExtractEvaluator()
    per_doc: list[dict[str, Any]] = []
    missing_run_ids: list[str] = []
    started_epochs: list[float] = []
    finished_epochs: list[float] = []

    with tempfile.TemporaryDirectory() as work, contextlib.redirect_stdout(sys.stderr):
        runner = EvaluationRunner(output_dir=Path(work))
        cases_30m, pred_30m, fail_30m = {}, [], []
        cases_3h, pred_3h, fail_3h = {}, [], []

        for doc_id, meta in docs.items():
            pdf_path = score_root / split / f"{doc_id}.pdf"
            tj_path = score_root / split / f"{doc_id}.test.json"
            assert sha256_file(pdf_path) == meta["pdf_sha256"], f"PDF hash mismatch for {doc_id}"
            if split == "holdout" and holdout_manifest is not None:
                hm_docs = holdout_manifest.get("holdout_docs") or holdout_manifest.get("holdout_test_json_sha256") or {}
                hm_entry = hm_docs[doc_id]
                if isinstance(hm_entry, dict):
                    assert hm_entry["pdf_sha256"] == meta["pdf_sha256"], f"Holdout manifest PDF hash mismatch for {doc_id}"
                    assert hm_entry["schema_sha256"] == meta["schema_sha256"], f"Holdout manifest schema hash mismatch for {doc_id}"
                    exp_tj_sha = hm_entry["test_json_sha256"]
                else:
                    exp_tj_sha = hm_entry
                assert sha256_file(tj_path) == exp_tj_sha, f"Holdout test.json hash mismatch for {doc_id}"
            else:
                assert sha256_file(tj_path) == meta["test_json_sha256"], f"test.json hash mismatch for {doc_id}"

            case = load_extract_test_case(tj_path, source_file=pdf_path)
            expected_canon_sha = _canonical_schema_sha256(case.data_schema)
            is_row_array_doc = (meta["family"] == "F4") or _is_multi_row_array_doc(
                case.data_schema, case.expected_output or {},
            )
            key = case.test_id
            cases_30m[key] = case
            cases_3h[key] = case

            doc_run_dir = run_dir / doc_id
            run_json_path = doc_run_dir / "run.json"
            if not run_json_path.is_file():
                missing_run_ids.append(doc_id)
                run_info = {
                    "status": "missing_run",
                    "error": "missing run.json",
                    "expected_pdf_sha256": meta["pdf_sha256"],
                    "expected_schema_sha256": meta["schema_sha256"],
                    "pdf_sha256": None,
                    "schema_sha256": None,
                    "cache_mode": run_manifest.get("cache_mode", "unknown"),
                    "model": run_manifest.get("model"),
                    "max_tokens": run_manifest.get("max_tokens"),
                    "limit_seconds": run_manifest.get("limit_seconds"),
                    "concurrency": run_manifest.get("concurrency", 1),
                    "seed": run_manifest.get("seed"),
                    "scan_marks": run_manifest.get("scan_marks", "off"),
                    "scan_marks_available": run_manifest.get("scan_marks_available"),
                    "freeze_sha256": None,
                    "freeze_verified": False,
                }
            else:
                try:
                    run_info = json.loads(run_json_path.read_text(encoding="utf-8"))
                except (OSError, ValueError) as exc:
                    run_info = {
                        "status": "error",
                        "error": f"malformed run.json: {exc}",
                        "pdf_sha256": None,
                        "schema_sha256": None,
                        "cache_mode": run_manifest.get("cache_mode", "unknown"),
                        "freeze_sha256": None,
                        "freeze_verified": False,
                    }
                if run_info.get("status") != "error":
                    assert run_info.get("pdf_sha256") == meta["pdf_sha256"], (
                        f"Run input PDF SHA-256 mismatch for {doc_id}: {run_info.get('pdf_sha256')} != {meta['pdf_sha256']}"
                    )
                    assert _schema_hashes_match(run_info, expected_canon_sha, meta["schema_sha256"]), (
                        f"Run input schema SHA-256 mismatch for {doc_id}: {run_info.get('schema_sha256')} "
                        f"(expected canon={expected_canon_sha} or legacy file={meta['schema_sha256']})"
                    )
                if freeze_data is not None:
                    arm = "control" if "strategy_requested" in run_info else "candidate"
                    version = int(freeze_data.get("manifest_version") or 1)
                    if not _matches_prep_and_marks(run_info, freeze_data[arm], version):
                        raise PermissionError(f"Frozen {arm} prep or scan marks mismatch for {doc_id}")
                    if run_info.get("freeze_verified") is not True or run_info.get("freeze_sha256") != freeze_data["freeze_sha256"]:
                        raise PermissionError(
                            f"Frozen run verification failed on {doc_id}: "
                            f"freeze_verified={run_info.get('freeze_verified')!r}, "
                            f"freeze_sha256={run_info.get('freeze_sha256')!r} != {freeze_data['freeze_sha256']!r}"
                        )

            pred_path = doc_run_dir / "prediction.json"
            inf_s = float(run_info.get("inference_seconds", run_info.get("inference", 0.0)))
            pre_info = run_info.get("pre") or {}
            prep_s = float(pre_info.get("seconds", 0.0))
            total_s = float(run_info.get("total_seconds", prep_s + inf_s))
            latency_ms = round(1000.0 * total_s)
            has_pred = pred_path.is_file() and run_info.get("status") in ("complete", "partial")

            if isinstance(run_info.get("started_at"), str) and isinstance(run_info.get("finished_at"), str):
                started_epochs.append(datetime.fromisoformat(run_info["started_at"]).timestamp())
                finished_epochs.append(datetime.fromisoformat(run_info["finished_at"]).timestamp())

            tally = run_info.get("calls", [])
            llm_in_tok = sum(c[0] for c in tally if c[0] is not None)
            llm_out_tok = sum(c[1] for c in tally if c[1] is not None)
            ocr_in_tok, ocr_out_tok = _extract_ocr_tokens(pre_info)
            resolved_max_tokens = run_info.get(
                "max_tokens",
                (run_info.get("generation_options") or {}).get(
                    "max_tokens_default",
                    (run_info.get("serving_probe") or {}).get("max_tokens", run_manifest.get("max_tokens")),
                ),
            )
            obs_req_max, obs_comp_max = _observed_token_stats(run_info)

            row_rec: dict[str, Any] = {
                "doc_id": doc_id,
                "family": meta["family"],
                "split": split,
                "expected_pdf_sha256": meta["pdf_sha256"],
                "expected_schema_sha256": meta["schema_sha256"],
                "expected_schema_canonical_sha256": expected_canon_sha,
                "has_multi_row_array": is_row_array_doc,
                "pdf_sha256": run_info.get("pdf_sha256"),
                "schema_sha256": run_info.get("schema_sha256"),
                "pages": meta["pages"],
                "schema_leaves": meta["schema_leaves"],
                "model": run_info.get("model", run_manifest.get("model")),
                "max_tokens": resolved_max_tokens,
                "max_tokens_default": resolved_max_tokens,
                "observed_max_request_max_tokens": obs_req_max,
                "observed_max_completion_tokens": obs_comp_max,
                "http_timeout_mode": run_info.get("http_timeout_mode"),
                "limit_seconds": run_info.get("limit_seconds", run_manifest.get("limit_seconds")),
                "reserve_seconds": run_info.get("reserve_seconds", run_manifest.get("reserve_seconds", 0.0)),
                "concurrency": run_info.get("concurrency", run_manifest.get("concurrency", 1)),
                "seed": run_info.get("seed", run_manifest.get("seed")),
                "scan_marks": run_info.get("scan_marks", run_manifest.get("scan_marks", "off")),
                "scan_marks_available": run_info.get("scan_marks_available", run_manifest.get("scan_marks_available")),
                "freeze_sha256": run_info.get("freeze_sha256", run_manifest.get("freeze_sha256")),
                "freeze_verified": bool(run_info.get("freeze_verified", False)),
                "cache_mode": run_info.get("cache_mode", run_manifest.get("cache_mode", "unknown")),
                "resumed": bool(run_info.get("resumed", False)),
                "status": run_info.get("status"),
                "error": run_info.get("error"),
                "prep_seconds": prep_s,
                "prep_wait_seconds": float(run_info.get("prep_wait_seconds", 0.0)),
                "charged_prep_seconds": float(run_info.get("charged_prep_seconds", prep_s)),
                "inference_seconds": inf_s,
                "llm_wall_seconds": float(run_info.get("llm_wall_seconds", run_info.get("llm_seconds", 0.0))),
                "queue_overhead_seconds": float(run_info.get("queue_overhead_seconds", 0.0)),
                "max_prep_workers": run_info.get("max_prep_workers", run_manifest.get("max_prep_workers", 1)),
                "tokenize_seconds": float(run_info.get("tokenize_seconds", 0.0)),
                "recompose_seconds": float(run_info.get("recompose_seconds", 0.0)),
                "total_seconds": round(total_s, 4),
                "on_time_30m": has_pred and total_s <= 1800.0,
                "on_time_3h": has_pred and total_s <= 10800.0,
                "calls": len(tally),
                "llm_input_tokens": llm_in_tok,
                "llm_output_tokens": llm_out_tok,
                "ocr_input_tokens": ocr_in_tok,
                "ocr_output_tokens": ocr_out_tok,
                "input_tokens": llm_in_tok + ocr_in_tok,
                "output_tokens": llm_out_tok + ocr_out_tok,
                "citations": run_info.get("citations", 0),
                "incomplete_pages": len(pre_info.get("incompletePages", [])),
                "effective_options": run_info.get("effective_options"),
            }

            raw_metrics_map: dict[str, float] = {}
            row_cov_raw: float | str = "N/A (no row array)"
            eval_ok = False
            if has_pred and total_s <= 10800.0:
                try:
                    pred = json.loads(pred_path.read_text(encoding="utf-8"))
                    jsonschema.validate(instance=pred.get("extracted_data"), schema=case.data_schema)
                    now = datetime.now(UTC)
                    item = InferenceResult(
                        request=InferenceRequest(example_id=key, source_file_path=str(pdf_path), product_type=ProductType.EXTRACT),
                        pipeline_name="FREE",
                        product_type=ProductType.EXTRACT,
                        raw_output={},
                        output=ExtractOutput(example_id=key, pipeline_name="FREE", **pred),
                        started_at=now - timedelta(milliseconds=latency_ms),
                        completed_at=now,
                        latency_in_ms=latency_ms,
                    )
                    bundle = evaluator.compute_metrics(item, case)
                    raw_metrics_map = {m.metric_name: m.value for m in bundle.metrics if m.value is not None}
                    if is_row_array_doc:
                        row_cov_raw = compute_f4_row_coverage(case.expected_output or {}, pred.get("extracted_data", {}), case.data_schema)
                    eval_ok = True
                except Exception as exc:  # noqa: BLE001 - include scorer failures in the denominator
                    row_rec["status"] = "error"
                    row_rec["error"] = f"malformed prediction.json: {type(exc).__name__}: {str(exc)[:180]}"
                    row_rec["on_time_30m"] = False
                    row_rec["on_time_3h"] = False

            if eval_ok:
                pred_3h.append(
                    EvaluationResult(
                        test_id=key, example_id=key, pipeline_name="FREE", product_type="extract",
                        success=True, metrics=bundle.metrics,
                    )
                )
                if total_s <= 1800.0:
                    pred_30m.append(
                        EvaluationResult(
                            test_id=key, example_id=key, pipeline_name="FREE", product_type="extract",
                            success=True, metrics=bundle.metrics,
                        )
                    )
                else:
                    fail_30m.append({"example_id": key, "error": "window_30m_exceeded", "latency_ms": latency_ms})
            else:
                if is_row_array_doc:
                    row_cov_raw = 0.0
                err_name = str(row_rec.get("error") or row_rec.get("status") or "missing")
                fail_30m.append({"example_id": key, "error": err_name, "latency_ms": latency_ms})
                fail_3h.append({"example_id": key, "error": err_name, "latency_ms": latency_ms})

            if is_row_array_doc:
                cov_num = float(row_cov_raw) if isinstance(row_cov_raw, (int, float)) else 0.0
                row_rec["row_coverage_30m"] = cov_num if row_rec["on_time_30m"] else 0.0
                row_rec["row_coverage_3h"] = cov_num if row_rec["on_time_3h"] else 0.0
            else:
                row_rec["row_coverage_30m"] = "N/A (no multi-row object array)"
                row_rec["row_coverage_3h"] = "N/A (no multi-row object array)"

            row_rec["metrics_30m"] = {
                "value_f1": raw_metrics_map.get("extract_unified_value_f1@30m", 0.0) if row_rec["on_time_30m"] else 0.0,
                "value_precision": raw_metrics_map.get("extract_unified_value_precision@30m", 0.0) if row_rec["on_time_30m"] else 0.0,
                "value_recall": raw_metrics_map.get("extract_unified_value_recall@30m", 0.0) if row_rec["on_time_30m"] else 0.0,
                "page_f1": raw_metrics_map.get("extract_unified_page_f1@30m", 0.0) if row_rec["on_time_30m"] else 0.0,
                "grounded_f1": raw_metrics_map.get("extract_unified_grounded_f1@30m", 0.0) if row_rec["on_time_30m"] else 0.0,
            }
            row_rec["metrics_3h"] = {
                "value_f1": raw_metrics_map.get("extract_unified_value_f1@3h", 0.0) if row_rec["on_time_3h"] else 0.0,
                "value_precision": raw_metrics_map.get("extract_unified_value_precision@3h", 0.0) if row_rec["on_time_3h"] else 0.0,
                "value_recall": raw_metrics_map.get("extract_unified_value_recall@3h", 0.0) if row_rec["on_time_3h"] else 0.0,
                "page_f1": raw_metrics_map.get("extract_unified_page_f1@3h", 0.0) if row_rec["on_time_3h"] else 0.0,
                "grounded_f1": raw_metrics_map.get("extract_unified_grounded_f1@3h", 0.0) if row_rec["on_time_3h"] else 0.0,
            }
            per_doc.append(row_rec)

        zeros_30m = runner._synthesize_failure_results(
            failure_entries=fail_30m,
            evaluated_result_keys={("FREE", r.test_id) for r in pred_30m},
            test_cases_dict=cases_30m,
            successful_results=pred_30m,
            pipeline_name="FREE",
            product_type="extract",
        )
        zeros_3h = runner._synthesize_failure_results(
            failure_entries=fail_3h,
            evaluated_result_keys={("FREE", r.test_id) for r in pred_3h},
            test_cases_dict=cases_3h,
            successful_results=pred_3h,
            pipeline_name="FREE",
            product_type="extract",
        )
        agg_30m = runner._aggregate_metrics(pred_30m + zeros_30m)
        agg_3h = runner._aggregate_metrics(pred_3h + zeros_3h)

    if missing_run_ids and not allow_missing_runs:
        raise FileNotFoundError(
            f"Missing run.json for {len(missing_run_ids)} doc(s): {missing_run_ids} "
            "(pass --allow-missing-runs to score with denominator penalties)"
        )

    any_resumed = manifest_resumed or any(r["resumed"] for r in per_doc)
    actual_wall_seconds: float | None = None
    if not any_resumed:
        if isinstance(run_manifest.get("run_wall_seconds"), (int, float)) and run_manifest["run_wall_seconds"] > 0:
            actual_wall_seconds = float(run_manifest["run_wall_seconds"])
        elif started_epochs and finished_epochs:
            span = max(finished_epochs) - min(started_epochs)
            if span > 0:
                actual_wall_seconds = span

    def summarize_subset(rows: list[dict[str, Any]], *, is_overall: bool = False) -> dict[str, Any]:
        n = len(rows)
        attempted = sum(1 for r in rows if r["status"] != "missing_run")
        missing_cnt = sum(1 for r in rows if r["status"] == "missing_run")
        attempted_rows = [r for r in rows if r["status"] != "missing_run"]
        latencies = [r["total_seconds"] for r in attempted_rows] or [0.0]
        sum_lat = sum(r["total_seconds"] for r in rows)
        f4_covs_30m = [r["row_coverage_30m"] for r in rows if r["family"] == "F4" and isinstance(r["row_coverage_30m"], (int, float))]
        f4_covs_3h = [r["row_coverage_3h"] for r in rows if r["family"] == "F4" and isinstance(r["row_coverage_3h"], (int, float))]
        all_arr_covs_30m = [r["row_coverage_30m"] for r in rows if isinstance(r["row_coverage_30m"], (int, float))]
        all_arr_covs_3h = [r["row_coverage_3h"] for r in rows if isinstance(r["row_coverage_3h"], (int, float))]
        cache_modes = sorted({r["cache_mode"] for r in (attempted_rows or rows)})
        mixed_cache = len(cache_modes) > 1
        subset_resumed = any_resumed or any(r["resumed"] for r in rows)

        if mixed_cache:
            med_lat: float | str = "N/A (mixed cache_modes — see by_cache_mode)"
            p90_lat: float | str = "N/A (mixed cache_modes — see by_cache_mode)"
        else:
            med_lat = round(statistics.median(latencies), 4)
            p90_lat = round(percentile(latencies, 0.9) or 0.0, 4)

        if is_overall:
            if subset_resumed or mixed_cache or actual_wall_seconds is None or attempted == 0:
                wall_out: float | str = "N/A (resumed or mixed-cache session)"
                tp_out: float | str = "N/A (resumed or mixed-cache session)"
            else:
                wall_out = round(actual_wall_seconds, 4)
                tp_out = round(attempted / (actual_wall_seconds / 3600.0), 4)
        else:
            wall_out = "N/A (subset)"
            tp_out = "N/A (subset)"

        return {
            "denominator": n,
            "attempted_count": attempted,
            "missing_run": missing_cnt,
            "cache_modes": cache_modes,
            "mixed_cache_modes": mixed_cache,
            "resumed_session": subset_resumed,
            "complete": sum(1 for r in rows if r["status"] == "complete"),
            "partial": sum(1 for r in rows if r["status"] == "partial"),
            "parse_error": sum(1 for r in rows if r["status"] == "parse_error"),
            "error_or_timeout": sum(1 for r in rows if r["status"] in ("error", "timeout")),
            "on_time_rate_30m": round(sum(1 for r in rows if r["on_time_30m"]) / n, 6),
            "mean_value_f1_30m": round(statistics.mean(r["metrics_30m"]["value_f1"] for r in rows), 6),
            "mean_value_precision_30m": round(statistics.mean(r["metrics_30m"]["value_precision"] for r in rows), 6),
            "mean_value_recall_30m": round(statistics.mean(r["metrics_30m"]["value_recall"] for r in rows), 6),
            "mean_page_f1_30m": round(statistics.mean(r["metrics_30m"]["page_f1"] for r in rows), 6),
            "mean_grounded_f1_30m": round(statistics.mean(r["metrics_30m"]["grounded_f1"] for r in rows), 6),
            "mean_value_f1_3h": round(statistics.mean(r["metrics_3h"]["value_f1"] for r in rows), 6),
            "mean_page_f1_3h": round(statistics.mean(r["metrics_3h"]["page_f1"] for r in rows), 6),
            "mean_grounded_f1_3h": round(statistics.mean(r["metrics_3h"]["grounded_f1"] for r in rows), 6),
            "f4_row_coverage_30m": round(statistics.mean(f4_covs_30m), 6) if f4_covs_30m else "N/A (no row array)",
            "f4_row_coverage_3h": round(statistics.mean(f4_covs_3h), 6) if f4_covs_3h else "N/A (no row array)",
            "all_array_docs_row_coverage_30m": round(statistics.mean(all_arr_covs_30m), 6) if all_arr_covs_30m else "N/A (no multi-row object array)",
            "all_array_docs_row_coverage_3h": round(statistics.mean(all_arr_covs_3h), 6) if all_arr_covs_3h else "N/A (no multi-row object array)",
            "median_total_seconds": med_lat,
            "p90_total_seconds": p90_lat,
            "sum_doc_seconds": round(sum_lat, 4),
            "wall_clock_seconds": wall_out,
            "throughput_docs_per_hour_wall": tp_out,
            "total_calls": sum(r["calls"] for r in rows),
            "total_llm_input_tokens": sum(r["llm_input_tokens"] for r in rows),
            "total_llm_output_tokens": sum(r["llm_output_tokens"] for r in rows),
            "total_ocr_input_tokens": sum(r["ocr_input_tokens"] for r in rows),
            "total_ocr_output_tokens": sum(r["ocr_output_tokens"] for r in rows),
            "total_input_tokens": sum(r["input_tokens"] for r in rows),
            "total_output_tokens": sum(r["output_tokens"] for r in rows),
            "total_tokenize_seconds": round(sum(r["tokenize_seconds"] for r in rows), 4),
        }

    by_family = {
        fam: summarize_subset([r for r in per_doc if r["family"] == fam])
        for fam in sorted({r["family"] for r in per_doc})
    }
    by_cache_mode = {
        cm: summarize_subset([r for r in per_doc if r["cache_mode"] == cm])
        for cm in sorted({r["cache_mode"] for r in per_doc})
    }

    run_config = {
        "model": sorted({str(r.get("model")) for r in per_doc if r.get("model") is not None}),
        "cache_mode": sorted({str(r.get("cache_mode")) for r in per_doc}),
        "max_tokens": sorted({int(r["max_tokens"]) for r in per_doc if r.get("max_tokens") is not None}),
        "limit_seconds": sorted({float(r["limit_seconds"]) for r in per_doc if r.get("limit_seconds") is not None}),
        "reserve_seconds": sorted({float(r["reserve_seconds"]) for r in per_doc if r.get("reserve_seconds") is not None}),
        "concurrency": sorted({int(r["concurrency"]) for r in per_doc if r.get("concurrency") is not None}),
        "seed": sorted({int(r["seed"]) for r in per_doc if r.get("seed") is not None}),
        "scan_marks": sorted({_scan_settings(r)[0] for r in per_doc}),
        "scan_marks_available": sorted({_scan_settings(r)[1] for r in per_doc}),
        "freeze_sha256": sorted({str(r["freeze_sha256"]) for r in per_doc if r.get("freeze_sha256") is not None}),
        "frozen": freeze_data is not None,
    }

    return {
        "split": split,
        "evaluated_at": datetime.now(UTC).isoformat(),
        "run_config": run_config,
        "overall": summarize_subset(per_doc, is_overall=True),
        "by_cache_mode": by_cache_mode,
        "official_runner_aggregates": {
            "30m": {k: v for k, v in agg_30m.items() if k.startswith("avg_extract_unified_") and not k.endswith("@3h")},
            "3h": {k: v for k, v in agg_3h.items() if k.startswith("avg_extract_unified_") and k.endswith("@3h")},
        },
        "by_family": by_family,
        "negative_parser_controls": evaluate_negative_controls(
            manifest,
            neg_dir,
            inputs_dir=inputs_dir or (pilot_root / "corpus"),
        ),
        "cases": per_doc,
    }


def paired_bootstrap_ci(deltas: list[float], n_boot: int = 10000, seed: int = 20261216) -> dict[str, float]:
    rng = random.Random(seed)
    n = len(deltas)
    means = sorted(sum(rng.choice(deltas) for _ in range(n)) / n for _ in range(n_boot))
    return {
        "mean_delta": round(sum(deltas) / n, 6),
        "median_delta": round(statistics.median(deltas), 6),
        "ci95_low": round(means[int(0.025 * n_boot)], 6),
        "ci95_high": round(means[int(0.975 * n_boot)], 6),
    }


def compare_arms(
    control_res: dict[str, Any],
    candidate_res: dict[str, Any],
    *,
    allow_concurrency_change: bool = False,
    allow_unfrozen_candidate: bool = False,
    allow_cache_mode_change: bool = False,
    allow_scan_marks_change: bool = False,
) -> dict[str, Any]:
    """Paired Delta Value F1 @ 30m/@3h comparison with hash/config parity check, bootstrap CI & LOFO stability."""
    if allow_scan_marks_change and (
        (candidate_res.get("run_config") or {}).get("frozen")
        or candidate_res.get("split") == "holdout" or control_res.get("split") == "holdout"
    ):
        raise PermissionError("Scan mark changes require an unfrozen dev candidate")
    ctrl_by_id = {c["doc_id"]: c for c in control_res["cases"]}
    cand_by_id = {c["doc_id"]: c for c in candidate_res["cases"]}
    doc_ids = sorted(ctrl_by_id.keys())
    assert set(cand_by_id.keys()) == set(doc_ids), "Paired comparison requires identical document IDs"
    missing_run_docs: list[str] = []
    parity_keys_list = ["model", "limit_seconds", "seed"]
    if not allow_cache_mode_change:
        parity_keys_list.append("cache_mode")
    if not allow_concurrency_change:
        parity_keys_list.append("concurrency")
    parity_keys = tuple(parity_keys_list)
    for d in doc_ids:
        c_row = ctrl_by_id[d]
        r_row = cand_by_id[d]
        any_missing = c_row.get("status") == "missing_run" or r_row.get("status") == "missing_run"
        if any_missing:
            missing_run_docs.append(d)
            c_exp_pdf = c_row.get("expected_pdf_sha256") or c_row.get("pdf_sha256")
            r_exp_pdf = r_row.get("expected_pdf_sha256") or r_row.get("pdf_sha256")
            c_exp_sch = c_row.get("expected_schema_sha256") or c_row.get("schema_sha256")
            r_exp_sch = r_row.get("expected_schema_sha256") or r_row.get("schema_sha256")
            if c_exp_pdf and r_exp_pdf:
                assert c_exp_pdf == r_exp_pdf, f"Paired comparison expected PDF SHA-256 mismatch for {d}"
            if c_exp_sch and r_exp_sch:
                assert c_exp_sch == r_exp_sch, f"Paired comparison expected schema SHA-256 mismatch for {d}"
            continue

        assert c_row.get("pdf_sha256") and c_row.get("pdf_sha256") == r_row.get("pdf_sha256"), (
            f"Paired comparison PDF SHA-256 mismatch for {d}"
        )
        c_exp_sch = c_row.get("expected_schema_sha256")
        r_exp_sch = r_row.get("expected_schema_sha256")
        c_exp_canon = c_row.get("expected_schema_canonical_sha256")
        r_exp_canon = r_row.get("expected_schema_canonical_sha256")
        if c_exp_sch and r_exp_sch:
            assert c_exp_sch == r_exp_sch, f"Paired comparison expected schema SHA-256 mismatch for {d}"
        if c_exp_canon and r_exp_canon:
            assert c_exp_canon == r_exp_canon, f"Paired comparison expected canonical schema SHA-256 mismatch for {d}"
        c_valid_schemas = {v for v in (c_exp_sch, c_exp_canon) if v}
        r_valid_schemas = {v for v in (r_exp_sch, r_exp_canon) if v}
        if c_valid_schemas and r_valid_schemas:
            assert c_row.get("schema_sha256") in c_valid_schemas and r_row.get("schema_sha256") in r_valid_schemas, (
                f"Paired comparison schema SHA-256 mismatch for {d}"
            )
        else:
            assert c_row.get("schema_sha256") and c_row.get("schema_sha256") == r_row.get("schema_sha256"), (
                f"Paired comparison schema SHA-256 mismatch for {d}"
            )
        for cfg_key in parity_keys:
            cv = c_row.get(cfg_key)
            rv = r_row.get(cfg_key)
            assert cv is not None and rv is not None and cv == rv, (
                f"Paired comparison {cfg_key} mismatch for {d}: {cv!r} != {rv!r}"
            )
        if allow_concurrency_change:
            assert c_row.get("concurrency") is not None and r_row.get("concurrency") is not None, (
                f"Paired comparison missing concurrency for {d}"
            )
        if allow_cache_mode_change:
            c_cm = c_row.get("cache_mode")
            r_cm = r_row.get("cache_mode")
            assert isinstance(c_cm, str) and c_cm.strip() and isinstance(r_cm, str) and r_cm.strip(), (
                f"Paired comparison missing cache_mode for {d}"
            )
        c_sm, c_sma = _scan_settings(c_row)
        r_sm, r_sma = _scan_settings(r_row)
        if not allow_scan_marks_change:
            if c_sm != r_sm:
                raise ValueError(f"Paired comparison scan_marks mismatch for {d}: {c_sm!r} != {r_sm!r}")
            if c_sma != r_sma:
                raise ValueError(f"Paired comparison scan_marks_available mismatch for {d}: {c_sma!r} != {r_sma!r}")
        c_mt = c_row.get("max_tokens_default", c_row.get("max_tokens"))
        r_mt = r_row.get("max_tokens_default", r_row.get("max_tokens"))
        assert c_mt is not None and r_mt is not None and c_mt == r_mt, (
            f"Paired comparison max_tokens mismatch for {d}: {c_mt!r} != {r_mt!r}"
        )
        c_http = c_row.get("http_timeout_mode")
        r_http = r_row.get("http_timeout_mode")
        if c_http is not None:
            assert c_http in ALLOWED_HTTP_TIMEOUT_MODES, (
                f"Unsupported control http_timeout_mode for {d}: {c_http!r}"
            )
        if r_http is not None:
            assert r_http in ALLOWED_HTTP_TIMEOUT_MODES, (
                f"Unsupported candidate http_timeout_mode for {d}: {r_http!r}"
            )
        c_fz = c_row.get("freeze_sha256")
        r_fz = r_row.get("freeze_sha256")
        if not allow_unfrozen_candidate and (
            (control_res.get("run_config") or {}).get("frozen")
            or (candidate_res.get("run_config") or {}).get("frozen")
            or c_fz is not None
            or r_fz is not None
        ):
            assert c_fz is not None and r_fz is not None and c_fz == r_fz, (
                f"Paired comparison freeze_sha256 mismatch for {d}: {c_fz!r} != {r_fz!r}"
            )

    def _window_summary(metric_key: str) -> dict[str, Any]:
        deltas = [cand_by_id[d][metric_key]["value_f1"] - ctrl_by_id[d][metric_key]["value_f1"] for d in doc_ids]
        page_deltas = [cand_by_id[d][metric_key]["page_f1"] - ctrl_by_id[d][metric_key]["page_f1"] for d in doc_ids]
        grounded_deltas = [cand_by_id[d][metric_key]["grounded_f1"] - ctrl_by_id[d][metric_key]["grounded_f1"] for d in doc_ids]
        families = sorted({ctrl_by_id[d]["family"] for d in doc_ids})
        lofo: dict[str, Any] | str
        all_lofo_pos: bool | None
        if len(families) < 2:
            lofo = "N/A (fewer than 2 families)"
            all_lofo_pos = None
        else:
            lofo = {}
            for fam in families:
                sub_deltas = [
                    cand_by_id[d][metric_key]["value_f1"] - ctrl_by_id[d][metric_key]["value_f1"]
                    for d in doc_ids
                    if ctrl_by_id[d]["family"] != fam
                ]
                lofo[f"excl_{fam}"] = paired_bootstrap_ci(sub_deltas)
            all_lofo_pos = all(v["mean_delta"] > 0 for v in lofo.values())
        per_family_delta = {
            fam: round(
                statistics.mean(
                    cand_by_id[d][metric_key]["value_f1"] - ctrl_by_id[d][metric_key]["value_f1"]
                    for d in doc_ids
                    if ctrl_by_id[d]["family"] == fam
                ),
                6,
            )
            for fam in families
        }
        delta_field = "delta_value_f1_30m" if metric_key == "metrics_30m" else "delta_value_f1_3h"
        regressions = [
            {
                "doc_id": d,
                delta_field: round(cand_by_id[d][metric_key]["value_f1"] - ctrl_by_id[d][metric_key]["value_f1"], 6),
            }
            for d in doc_ids
            if ctrl_by_id[d]["status"] == "complete"
            and (cand_by_id[d][metric_key]["value_f1"] - ctrl_by_id[d][metric_key]["value_f1"]) < -1e-6
        ]
        return {
            "overall_paired_delta": paired_bootstrap_ci(deltas),
            "paired_delta_page_f1": paired_bootstrap_ci(page_deltas),
            "paired_delta_grounded_f1": paired_bootstrap_ci(grounded_deltas),
            "by_family_mean_delta": per_family_delta,
            "leave_one_family_out": lofo,
            "all_lofo_means_positive": all_lofo_pos,
            "complete_doc_regressions": regressions,
        }

    s30 = _window_summary("metrics_30m")
    has_3h = all(isinstance(ctrl_by_id[d].get("metrics_3h"), dict) and isinstance(cand_by_id[d].get("metrics_3h"), dict) for d in doc_ids)
    s3h = _window_summary("metrics_3h") if has_3h else None

    ctrl_req_obs = [c["observed_max_request_max_tokens"] for c in control_res["cases"] if isinstance(c.get("observed_max_request_max_tokens"), int)]
    cand_req_obs = [c["observed_max_request_max_tokens"] for c in candidate_res["cases"] if isinstance(c.get("observed_max_request_max_tokens"), int)]
    ctrl_comp_obs = [c["observed_max_completion_tokens"] for c in control_res["cases"] if isinstance(c.get("observed_max_completion_tokens"), int)]
    cand_comp_obs = [c["observed_max_completion_tokens"] for c in candidate_res["cases"] if isinstance(c.get("observed_max_completion_tokens"), int)]
    ctrl_http_modes = sorted({str(c["http_timeout_mode"]) for c in control_res["cases"] if c.get("http_timeout_mode")})
    cand_http_modes = sorted({str(c["http_timeout_mode"]) for c in candidate_res["cases"] if c.get("http_timeout_mode")})
    ctrl_concurrencies = sorted({int(c["concurrency"]) for c in control_res["cases"] if isinstance(c.get("concurrency"), int)})
    cand_concurrencies = sorted({int(c["concurrency"]) for c in candidate_res["cases"] if isinstance(c.get("concurrency"), int)})
    ctrl_cache_modes = sorted({str(c["cache_mode"]) for c in control_res["cases"] if c.get("cache_mode")})
    cand_cache_modes = sorted({str(c["cache_mode"]) for c in candidate_res["cases"] if c.get("cache_mode")})
    return {
        "denominator": len(doc_ids),
        "missing_run_docs": missing_run_docs,
        "concurrency_parity_mode": "allowed_change" if allow_concurrency_change else "strict",
        "cache_mode_parity_mode": "allowed_change" if allow_cache_mode_change else "strict",
        "scan_marks_parity_mode": "allowed_change" if allow_scan_marks_change else "strict",
        "freeze_parity_mode": "allowed_unfrozen_candidate" if allow_unfrozen_candidate else "strict",
        "concurrency_values": {"control": ctrl_concurrencies, "candidate": cand_concurrencies},
        "cache_mode_values": {"control": ctrl_cache_modes, "candidate": cand_cache_modes},
        "overall_paired_delta_30m": s30["overall_paired_delta"],
        "paired_delta_page_f1_30m": s30["paired_delta_page_f1"],
        "paired_delta_grounded_f1_30m": s30["paired_delta_grounded_f1"],
        "overall_paired_delta_3h": s3h["overall_paired_delta"] if s3h else None,
        "paired_delta_page_f1_3h": s3h["paired_delta_page_f1"] if s3h else None,
        "paired_delta_grounded_f1_3h": s3h["paired_delta_grounded_f1"] if s3h else None,
        "observed_token_budget_parity": {
            "control_max_request_max_tokens": max(ctrl_req_obs) if ctrl_req_obs else None,
            "candidate_max_request_max_tokens": max(cand_req_obs) if cand_req_obs else None,
            "control_max_completion_tokens": max(ctrl_comp_obs) if ctrl_comp_obs else None,
            "candidate_max_completion_tokens": max(cand_comp_obs) if cand_comp_obs else None,
            "control_http_timeout_modes": ctrl_http_modes,
            "candidate_http_timeout_modes": cand_http_modes,
            "http_timeout_mode_control": ctrl_http_modes[0] if len(ctrl_http_modes) == 1 else (ctrl_http_modes or None),
            "http_timeout_mode_candidate": cand_http_modes[0] if len(cand_http_modes) == 1 else (cand_http_modes or None),
        },
        "by_family_mean_delta_30m": s30["by_family_mean_delta"],
        "by_family_mean_delta_3h": s3h["by_family_mean_delta"] if s3h else None,
        "leave_one_family_out_30m": s30["leave_one_family_out"],
        "leave_one_family_out_3h": s3h["leave_one_family_out"] if s3h else None,
        "complete_doc_regressions": s30["complete_doc_regressions"],
        "complete_doc_regressions_3h": s3h["complete_doc_regressions"] if s3h else None,
        "all_lofo_means_positive": s30["all_lofo_means_positive"],
        "all_lofo_means_positive_3h": s3h["all_lofo_means_positive"] if s3h else None,
    }


def _pdf_page_count(pdf_path: Path) -> int:
    """Count PDF pages using poppler `pdfinfo` if available or pure-Python PDF /Count /Page fallback."""
    if shutil.which("pdfinfo"):
        try:
            out = subprocess.check_output(["pdfinfo", str(pdf_path)], text=True, stderr=subprocess.DEVNULL)
            for line in out.splitlines():
                if line.startswith("Pages:"):
                    return int(line.split(":", 1)[1].strip())
        except (subprocess.CalledProcessError, OSError, ValueError):
            pass
    raw = pdf_path.read_bytes()
    counts = [int(m.group(1)) for m in re.finditer(rb"/Type\s*/Pages\b[^>]*/Count\s+(\d+)", raw, flags=re.DOTALL)]
    if counts:
        return max(counts)
    return len(re.findall(rb"/Type\s*/Page\b(?![A-Za-z])", raw))


def _schema_allows_field_path(
    schema: dict[str, Any],
    field_path: str,
    *,
    extracted_data: Any = None,
) -> bool:
    """Verify dotted/indexed citation `field_path` resolves inside `schema` and (when given) `extracted_data`."""
    if not field_path:
        return False
    tokens: list[str | int] = []
    for part in field_path.split("."):
        m = re.match(r"^([^\[\]]+)(.*)$", part)
        if not m:
            return False
        tokens.append(m.group(1))
        rest = m.group(2)
        while rest:
            im = re.match(r"^\[(\d+)\](.*)$", rest)
            if not im:
                return False
            tokens.append(int(im.group(1)))
            rest = im.group(2)

    def resolve_node(node: Any) -> dict[str, Any]:
        if not isinstance(node, dict):
            return {}
        cur = dict(node)
        while "$ref" in cur and isinstance(cur["$ref"], str) and cur["$ref"].startswith("#/"):
            target: Any = schema
            ref = cur.pop("$ref")
            for seg in ref[2:].split("/"):
                target = target[seg.replace("~1", "/").replace("~0", "~")]
            cur = {**resolve_node(target), **cur}
        for uk in ("anyOf", "oneOf"):
            if uk in cur and isinstance(cur[uk], list):
                non_null = [resolve_node(b) for b in cur[uk] if isinstance(b, dict) and b.get("type") != "null"]
                if non_null:
                    cur = {**non_null[0], **cur}
        if "allOf" in cur and isinstance(cur["allOf"], list):
            merged_props: dict[str, Any] = {}
            for b in cur["allOf"]:
                rb = resolve_node(b)
                if isinstance(rb.get("properties"), dict):
                    merged_props.update(rb["properties"])
            if merged_props:
                cur = {**cur, "type": "object", "properties": {**merged_props, **(cur.get("properties") or {})}}
        return cur

    _MISSING = object()
    cur_data: Any = extracted_data if extracted_data is not None else _MISSING
    cur_node = resolve_node(schema)
    for tok in tokens:
        cur_node = resolve_node(cur_node)
        if isinstance(tok, str):
            props = cur_node.get("properties")
            if not isinstance(props, dict) or tok not in props:
                return False
            cur_node = props[tok]
            if cur_data is not _MISSING:
                if not isinstance(cur_data, dict) or tok not in cur_data:
                    return False
                cur_data = cur_data[tok]
        else:
            if cur_node.get("type") != "array" or "items" not in cur_node:
                return False
            cur_node = cur_node["items"]
            if cur_data is not _MISSING:
                if not isinstance(cur_data, list) or tok < 0 or tok >= len(cur_data):
                    return False
                cur_data = cur_data[tok]
    return True


def verify_test6(
    *,
    pilot_root: Path,
    run_dir: Path,
    test_data_dir: Path,
    expected_git_sha: str | None = None,
    expected_test_ids: set[str] | frozenset[str] | None = None,
    freeze_manifest: Path | None = None,
    allow_historical_freeze: bool = False,
    inputs_dir: Path | None = None,
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Verify official 6-doc `--test` run (`extract_bench download --test` layout) with strict freeze, schema & pin checks."""
    freeze_path_used = freeze_manifest or (pilot_root / "FREEZE_MANIFEST.json")
    freeze_data = verify_freeze_manifest(
        pilot_root,
        repo_root=repo_root,
        freeze_manifest_path=freeze_path_used,
        verify_disk_hashes=not (allow_historical_freeze and freeze_manifest is not None),
    )
    cand_cfg = freeze_data["candidate"]
    run_manifest_path = run_dir / "run_manifest.json"
    run_manifest = json.loads(run_manifest_path.read_text(encoding="utf-8")) if run_manifest_path.is_file() else {}

    required_rev = expected_git_sha or DEFAULT_TEST6_REVISION
    required_ids = frozenset(expected_test_ids) if expected_test_ids is not None else DEFAULT_TEST6_IDS

    manifest_path = test_data_dir / ".extract_bench_manifest.json"
    if manifest_path.is_file():
        eb_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if eb_manifest.get("test") is not True:
            raise ValueError(f"{manifest_path} does not represent a --test dataset")
        test_revision = str(eb_manifest.get("revision") or "")
        if eb_manifest.get("cases") not in (None, 6):
            raise ValueError(f"{manifest_path} expected 6 cases, got {eb_manifest.get('cases')}")
    else:
        test_revision = subprocess.check_output(
            ["git", "-C", str(test_data_dir), "rev-parse", "HEAD"], text=True
        ).strip()
    if not test_revision or test_revision != required_rev:
        raise ValueError(f"test-data revision mismatch: {test_revision!r} != {required_rev!r}")

    test_files = sorted(test_data_dir.rglob("*.test.json"))
    if len(test_files) != 6:
        raise ValueError(f"test6 mode requires exactly 6 .test.json files, found {len(test_files)}")

    evaluator = ExtractEvaluator()
    per_doc: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    with tempfile.TemporaryDirectory() as work, contextlib.redirect_stdout(sys.stderr):
        runner = EvaluationRunner(output_dir=Path(work))
        cases_30m, pred_30m, fail_30m = {}, [], []
        cases_3h, pred_3h, fail_3h = {}, [], []

        for tj_path in test_files:
            pdf_path = tj_path.with_name(tj_path.name[: -len(".test.json")] + ".pdf")
            assert pdf_path.is_file(), f"Missing PDF for {tj_path}: {pdf_path}"
            case = load_extract_test_case(tj_path, source_file=pdf_path)
            raw_tj = json.loads(tj_path.read_text(encoding="utf-8"))
            if isinstance(raw_tj.get("json_schema"), dict):
                raw_schema = raw_tj["json_schema"]
            elif isinstance(raw_tj.get("data_schema"), dict):
                raw_schema = raw_tj["data_schema"]
            else:
                raw_schema = case.data_schema
            test_id = case.test_id
            assert test_id not in seen_ids, f"Duplicate test_id {test_id}"
            seen_ids.add(test_id)
            cases_30m[test_id] = case
            cases_3h[test_id] = case

            expected_pdf_sha = sha256_file(pdf_path)
            expected_schema_canonical_sha = hashlib.sha256(
                json.dumps(raw_schema, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            expected_schema_pretty_sha = hashlib.sha256(
                json.dumps(raw_schema, indent=2, ensure_ascii=False).encode("utf-8")
            ).hexdigest()
            pdf_pages = _pdf_page_count(pdf_path)

            doc_run_dir = run_dir / test_id
            if not (doc_run_dir / "run.json").is_file() and (run_dir / pdf_path.stem / "run.json").is_file():
                doc_run_dir = run_dir / pdf_path.stem
            run_json_path = doc_run_dir / "run.json"
            if not run_json_path.is_file():
                run_info = {"status": "error", "error": "missing run.json"}
            else:
                try:
                    run_info = json.loads(run_json_path.read_text(encoding="utf-8"))
                except (OSError, ValueError) as exc:
                    run_info = {"status": "error", "error": f"malformed run.json: {exc}"}

            freeze_ok = (
                run_info.get("freeze_verified") is True
                and run_info.get("freeze_sha256") == freeze_data["freeze_sha256"]
            )
            pdf_hash_ok = run_info.get("pdf_sha256") == expected_pdf_sha

            run_schema_sha = run_info.get("schema_sha256")
            run_schema_canon = run_info.get("schema_canonical_sha256")
            run_schema_file = run_info.get("schema_file_sha256")
            schema_input_semantic_ok: bool | None = None
            if inputs_dir is not None:
                in_schema_candidates = [
                    inputs_dir / tj_path.parent.name / pdf_path.stem / "schema.json",
                    inputs_dir / pdf_path.stem / "schema.json",
                ]
                in_schema_path = next((p for p in in_schema_candidates if p.is_file()), None)
                if in_schema_path is None:
                    schema_input_semantic_ok = False
                else:
                    in_schema_obj = json.loads(in_schema_path.read_text(encoding="utf-8"))
                    in_file_sha = sha256_file(in_schema_path)
                    schema_input_semantic_ok = (in_schema_obj == raw_schema) and (
                        in_file_sha in {run_schema_sha, run_schema_file, expected_schema_canonical_sha, expected_schema_pretty_sha}
                    )

            schema_hash_match_kind = "mismatch"
            if run_schema_canon is not None and run_schema_canon != expected_schema_canonical_sha:
                schema_hash_match_kind = "mismatch"
            elif run_schema_sha == expected_schema_canonical_sha:
                schema_hash_match_kind = "canonical"
            elif (
                run_schema_sha == expected_schema_pretty_sha
                or run_schema_file == expected_schema_pretty_sha
            ) and (run_schema_canon in (None, expected_schema_canonical_sha)):
                schema_hash_match_kind = "pretty_indent2"
            schema_hash_ok = (
                schema_hash_match_kind in ("canonical", "pretty_indent2")
                and (schema_input_semantic_ok is not False)
            )

            pre_info = run_info.get("pre")
            pre_s_raw = pre_info.get("seconds") if isinstance(pre_info, dict) else None
            inf_s_raw = run_info.get("inference_seconds", run_info.get("inference"))
            total_s_raw = run_info.get("total_seconds", (float(pre_s_raw) + float(inf_s_raw)) if isinstance(pre_s_raw, (int, float)) and isinstance(inf_s_raw, (int, float)) else None)
            extra_timings = [
                run_info.get("extract_seconds"),
                run_info.get("ocr_seconds"),
                pre_info.get("ocr_seconds") if isinstance(pre_info, dict) else None,
                run_info.get("prep_wait_seconds"),
                run_info.get("charged_prep_seconds"),
                run_info.get("llm_wall_seconds"),
                run_info.get("queue_overhead_seconds"),
                run_info.get("tokenize_seconds"),
                run_info.get("recompose_seconds"),
            ]
            timings_nonneg = all(
                (v is None) or (isinstance(v, (int, float)) and math.isfinite(v) and v >= 0.0)
                for v in (pre_s_raw, inf_s_raw, total_s_raw, *extra_timings)
            )
            timings_ok = (
                isinstance(pre_s_raw, (int, float))
                and isinstance(inf_s_raw, (int, float))
                and isinstance(total_s_raw, (int, float))
                and timings_nonneg
            )
            prep_s = float(pre_s_raw) if isinstance(pre_s_raw, (int, float)) else 0.0
            inf_s = float(inf_s_raw) if isinstance(inf_s_raw, (int, float)) else 0.0
            total_s = float(total_s_raw) if isinstance(total_s_raw, (int, float)) else 0.0
            latency_ms = max(0, round(1000.0 * total_s))

            # Verify FREE method pins directly in native.json AND all 15 frozen candidate settings (#18)!
            native_path = doc_run_dir / "native.json"
            native_data: dict[str, Any] = {}
            if native_path.is_file():
                try:
                    native_data = json.loads(native_path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    native_data = {}
            exec_block = native_data.get("execution") or run_info.get("artifact_execution") or {}
            method_pins = exec_block.get("method") or {}
            eff_opts = run_info.get("effective_options") or {}
            eff_strategy = eff_opts.get("strategy")
            pins_ok = False
            if eff_strategy == "catalog":
                pins_ok = method_pins.get("defaults") == 12 and method_pins.get("entry_version") == 13
            elif eff_strategy == "article":
                art = eff_opts.get("article") or {}
                native_art = ((native_data.get("options") or {}).get("article")) or (exec_block.get("article")) or {}
                native_art_ok = (
                    bool(native_art)
                    and native_art.get("reading") == "source_spans"
                    and native_art.get("document_overflow") == "batches"
                    and native_art.get("batches_version") == 2
                    and (
                        not isinstance(cand_cfg.get("article_options"), dict)
                        or all(native_art.get(k) == v for k, v in cand_cfg["article_options"].items())
                    )
                )
                pins_ok = (
                    art.get("reading") == "source_spans"
                    and art.get("document_overflow") == "batches"
                    and art.get("batches_version") == 2
                    and native_art_ok
                )

            resolved_max_tokens = run_info.get(
                "max_tokens",
                (run_info.get("generation_options") or {}).get("max_tokens_default"),
            )
            art_opts_actual = eff_opts.get("article") if isinstance(eff_opts.get("article"), dict) else {}
            uni_opts_actual = eff_opts.get("unified") if isinstance(eff_opts.get("unified"), dict) else {}
            art_match = (
                eff_strategy != "article"
                or not isinstance(cand_cfg.get("article_options"), dict)
                or all(art_opts_actual.get(k) == v for k, v in cand_cfg["article_options"].items())
            )
            uni_match = (
                eff_strategy != "catalog"
                or not isinstance(cand_cfg.get("unified_options"), dict)
                or all(uni_opts_actual.get(k) == v for k, v in cand_cfg["unified_options"].items())
            )
            ocr_model_run = run_info.get("ocr_model")
            ocr_rev_run = run_info.get("ocr_revision")
            routing_run = run_info.get("routing_mode")
            missing_v1_fields = [
                k for k, v in (
                    ("ocr_model", ocr_model_run),
                    ("ocr_revision", ocr_rev_run),
                    ("routing_mode", routing_run),
                )
                if not (isinstance(v, str) and bool(v.strip()))
            ]
            max_prep_workers_ok = (
                "max_prep_workers" not in cand_cfg
                or run_info.get("max_prep_workers") == cand_cfg["max_prep_workers"]
            )
            base_cfg_ok = (
                run_info.get("model") == cand_cfg["model"]
                and run_info.get("adapter") == cand_cfg["adapter"]
                and resolved_max_tokens == cand_cfg["max_tokens"]
                and run_info.get("limit_seconds") == cand_cfg["limit_seconds"]
                and (cand_cfg["reserve_seconds"] is None or run_info.get("reserve_seconds") == cand_cfg["reserve_seconds"])
                and run_info.get("cache_mode") == cand_cfg["prep_mode"]
                and max_prep_workers_ok
                and run_info.get("concurrency") == cand_cfg["concurrency"]
                and run_info.get("seed") == cand_cfg["seed"]
                and _matches_prep_and_marks(
                    run_info, cand_cfg, int(freeze_data.get("manifest_version") or 1),
                    historical=allow_historical_freeze and freeze_manifest is not None,
                )
                and eff_strategy in cand_cfg["allowed_strategies"]
                and (cand_cfg["strategy"] == "auto" or eff_strategy == cand_cfg["strategy"])
                and art_match
                and uni_match
            )
            strict_config_match_ok = (
                not missing_v1_fields
                and base_cfg_ok
                and ocr_model_run == cand_cfg["ocr_model"]
                and ocr_rev_run == cand_cfg["ocr_revision"]
                and routing_run == cand_cfg["routing_mode"]
            )
            if allow_historical_freeze and int(freeze_data.get("manifest_version") or 1) == 1:
                ocr_model_actual = ocr_model_run or run_manifest.get("ocr_model")
                ocr_rev_actual = ocr_rev_run or run_manifest.get("ocr_revision")
                routing_actual = routing_run or run_manifest.get("routing_mode") or run_manifest.get("strategy_mode")
                config_match_ok = (
                    base_cfg_ok
                    and isinstance(ocr_model_actual, str) and bool(ocr_model_actual.strip()) and ocr_model_actual == cand_cfg["ocr_model"]
                    and isinstance(ocr_rev_actual, str) and bool(ocr_rev_actual.strip()) and ocr_rev_actual == cand_cfg["ocr_revision"]
                    and isinstance(routing_actual, str) and bool(routing_actual.strip()) and routing_actual == cand_cfg["routing_mode"]
                )
            else:
                config_match_ok = strict_config_match_ok

            pred_path = doc_run_dir / "prediction.json"
            citation_valid = False
            schema_valid = False
            bbox_count = 0
            eval_ok = False
            if (
                pred_path.is_file()
                and run_info.get("status") in ("complete", "partial")
                and timings_ok
                and total_s <= 10800.0
            ):
                try:
                    pred = json.loads(pred_path.read_text(encoding="utf-8"))
                    out_obj = ExtractOutput(example_id=test_id, pipeline_name="FREE", **pred)
                    extracted_data = pred.get("extracted_data")
                    jsonschema.validate(instance=extracted_data, schema=case.data_schema)
                    schema_valid = True
                    citations = pred.get("field_citations") or []
                    citation_valid = True
                    for cit in citations:
                        fp = cit.get("field_path")
                        pg = cit.get("page")
                        if not isinstance(fp, str) or not _schema_allows_field_path(
                            case.data_schema, fp, extracted_data=extracted_data,
                        ):
                            citation_valid = False
                            break
                        if not isinstance(pg, int) or pg < 1 or (pdf_pages > 0 and pg > pdf_pages):
                            citation_valid = False
                            break
                        bbox = cit.get("bbox")
                        if bbox is not None:
                            if not (
                                isinstance(bbox, list)
                                and len(bbox) == 4
                                and all(isinstance(v, (int, float)) and math.isfinite(v) for v in bbox)
                                and 0.0 <= bbox[0] <= 1.0
                                and 0.0 <= bbox[1] <= 1.0
                                and 0.0 < bbox[2] <= 1.0
                                and 0.0 < bbox[3] <= 1.0
                                and (bbox[0] + bbox[2]) <= 1.0001
                                and (bbox[1] + bbox[3]) <= 1.0001
                            ):
                                citation_valid = False
                                break
                            bbox_count += 1
                    now = datetime.now(UTC)
                    item = InferenceResult(
                        request=InferenceRequest(example_id=test_id, source_file_path=str(pdf_path), product_type=ProductType.EXTRACT),
                        pipeline_name="FREE",
                        product_type=ProductType.EXTRACT,
                        raw_output={},
                        output=out_obj,
                        started_at=now - timedelta(milliseconds=latency_ms),
                        completed_at=now,
                        latency_in_ms=latency_ms,
                    )
                    bundle = evaluator.compute_metrics(item, case)
                    eval_ok = True
                except Exception as exc:  # noqa: BLE001 - include scorer failures in the denominator
                    run_info["status"] = "error"
                    run_info["error"] = f"invalid prediction.json: {type(exc).__name__}: {str(exc)[:180]}"

            if eval_ok and schema_valid and citation_valid and pdf_hash_ok and schema_hash_ok and freeze_ok and pins_ok and config_match_ok:
                pred_3h.append(EvaluationResult(test_id=test_id, example_id=test_id, pipeline_name="FREE", product_type="extract", success=True, metrics=bundle.metrics))
                if total_s <= 1800.0:
                    pred_30m.append(EvaluationResult(test_id=test_id, example_id=test_id, pipeline_name="FREE", product_type="extract", success=True, metrics=bundle.metrics))
                else:
                    fail_30m.append({"example_id": test_id, "error": "window_30m_exceeded", "latency_ms": latency_ms})
            else:
                err_s = str(run_info.get("error") or run_info.get("status") or "validation_failed")
                fail_30m.append({"example_id": test_id, "error": err_s, "latency_ms": latency_ms})
                fail_3h.append({"example_id": test_id, "error": err_s, "latency_ms": latency_ms})

            per_doc.append({
                "test_id": test_id,
                "split_subdir": tj_path.parent.name,
                "pdf_sha256": expected_pdf_sha,
                "pdf_pages": pdf_pages,
                "status": run_info.get("status"),
                "error": run_info.get("error"),
                "prep_seconds": prep_s if timings_ok else None,
                "inference_seconds": inf_s if timings_ok else None,
                "total_seconds": round(total_s, 4) if timings_ok else None,
                "timings_ok": timings_ok,
                "freeze_ok": freeze_ok,
                "pdf_hash_ok": pdf_hash_ok,
                "schema_hash_ok": schema_hash_ok,
                "schema_hash_match_kind": schema_hash_match_kind,
                "pins_ok": pins_ok,
                "config_match_ok": config_match_ok,
                "strict_config_match_ok": strict_config_match_ok,
                "historical_v1_strict_missing_fields": missing_v1_fields,
                "schema_valid": schema_valid,
                "citation_valid": citation_valid,
                "prediction_valid": eval_ok and schema_valid and citation_valid,
                "bbox_count": bbox_count,
            })

        zeros_30m = runner._synthesize_failure_results(
            failure_entries=fail_30m,
            evaluated_result_keys={("FREE", r.test_id) for r in pred_30m},
            test_cases_dict=cases_30m,
            successful_results=pred_30m,
            pipeline_name="FREE",
            product_type="extract",
        )
        zeros_3h = runner._synthesize_failure_results(
            failure_entries=fail_3h,
            evaluated_result_keys={("FREE", r.test_id) for r in pred_3h},
            test_cases_dict=cases_3h,
            successful_results=pred_3h,
            pipeline_name="FREE",
            product_type="extract",
        )
        agg_30m = runner._aggregate_metrics(pred_30m + zeros_30m)
        agg_3h = runner._aggregate_metrics(pred_3h + zeros_3h)

    assert len(per_doc) == 6, "test6 denominator must equal 6"
    if seen_ids != required_ids:
        raise ValueError(f"test6 test_ids mismatch: {sorted(seen_ids)} != {sorted(required_ids)}")
    all_valid = all(
        d["prediction_valid"]
        and d["pins_ok"]
        and d["config_match_ok"]
        and d["timings_ok"]
        and d["freeze_ok"]
        and d["pdf_hash_ok"]
        and d["schema_hash_ok"]
        and d["status"] in ("complete", "partial")
        for d in per_doc
    )
    all_valid_strict = all(
        d["prediction_valid"]
        and d["pins_ok"]
        and d["strict_config_match_ok"]
        and d["timings_ok"]
        and d["freeze_ok"]
        and d["pdf_hash_ok"]
        and d["schema_hash_ok"]
        and d["status"] in ("complete", "partial")
        for d in per_doc
    )
    return {
        "mode": "test6",
        "verified_at": datetime.now(UTC).isoformat(),
        "test_data_revision": test_revision,
        "freeze_manifest_used": str(freeze_path_used),
        "freeze_manifest_sha256": sha256_file(freeze_path_used),
        "freeze_sha256": freeze_data["freeze_sha256"],
        "denominator": len(per_doc),
        "all_valid": all_valid,
        "all_valid_strict": all_valid_strict,
        "official_runner_aggregates": {
            "30m": {k: v for k, v in agg_30m.items() if k.startswith("avg_extract_unified_") and not k.endswith("@3h")},
            "3h": {k: v for k, v in agg_3h.items() if k.startswith("avg_extract_unified_") and k.endswith("@3h")},
        },
        "cases": per_doc,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Score pilot run directory with ExtractEvaluator")
    parser.add_argument("--mode", choices=["pilot", "test6"], default="pilot")
    parser.add_argument("--pilot-root", type=Path, required=True)
    parser.add_argument("--repo-root", type=Path, default=None)
    parser.add_argument("--score-dir", type=Path, default=None, help="Isolated score dir (defaults to <pilot-root>/score)")
    parser.add_argument("--run-dir", type=Path, required=True)
    parser.add_argument("--control-json", type=Path, default=None, help="Optional evaluated control JSON for paired bootstrap/LOFO comparison")
    parser.add_argument("--split", choices=["dev", "holdout"], default="dev")
    parser.add_argument("--neg-dir", type=Path, default=None)
    parser.add_argument("--inputs-dir", type=Path, default=None)
    parser.add_argument("--test-data-dir", type=Path, default=None)
    parser.add_argument("--expected-test-data-sha", default=None)
    parser.add_argument("--freeze-manifest", type=Path, default=None, help="Explicit FREEZE_MANIFEST path (defaults to <pilot-root>/FREEZE_MANIFEST.json)")
    parser.add_argument("--allow-historical-freeze", action="store_true", help="Verify preserved historical artifacts against explicit pre-edit freeze manifest without live disk drift error")
    parser.add_argument("--frozen", action="store_true")
    parser.add_argument("--allow-missing-runs", action="store_true")
    parser.add_argument(
        "--allow-concurrency-change",
        action="store_true",
        help="Allow comparing paired arms with different concurrency/chunks (e.g. Phase 1-3 vs sequential baseline)",
    )
    parser.add_argument(
        "--allow-unfrozen-candidate",
        action="store_true",
        help="Allow comparing an unfrozen dev candidate against a frozen dev baseline (forbidden on holdout/--frozen)",
    )
    parser.add_argument(
        "--allow-cache-mode-change",
        action="store_true",
        help="Allow comparing paired arms with different cache_mode values (e.g. cold vs cold_overlapped; forbidden on holdout/--frozen)",
    )
    parser.add_argument(
        "--allow-scan-marks-change",
        action="store_true",
        help="Allow comparing paired arms with different scan_marks settings (e.g. off vs on ablation; forbidden on holdout/--frozen)",
    )
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()

    if args.allow_scan_marks_change and (args.split == "holdout" or args.frozen):
        raise PermissionError("--allow-scan-marks-change is forbidden on holdout or --frozen runs")

    if args.mode == "test6":
        if not args.frozen:
            raise PermissionError("--mode test6 requires --frozen")
        if args.test_data_dir is None:
            raise ValueError("--mode test6 requires --test-data-dir")
        res = verify_test6(
            pilot_root=args.pilot_root,
            run_dir=args.run_dir,
            test_data_dir=args.test_data_dir,
            expected_git_sha=args.expected_test_data_sha,
            freeze_manifest=args.freeze_manifest,
            allow_historical_freeze=args.allow_historical_freeze,
            inputs_dir=args.inputs_dir,
            repo_root=args.repo_root,
        )
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(res, indent=2), encoding="utf-8")
        print(json.dumps({"mode": "test6", "denominator": res["denominator"], "all_valid": res["all_valid"]}, indent=2))
        return 0 if res["all_valid"] else 1

    if args.allow_unfrozen_candidate and (args.split == "holdout" or args.frozen):
        raise PermissionError("--allow-unfrozen-candidate is forbidden on holdout or --frozen runs")
    if args.allow_cache_mode_change and (args.split == "holdout" or args.frozen):
        raise PermissionError("--allow-cache-mode-change is forbidden on holdout or --frozen runs")
    if args.frozen:
        verify_freeze_manifest(
            args.pilot_root, repo_root=args.repo_root, freeze_manifest_path=args.freeze_manifest,
        )

    res = evaluate_split(
        pilot_root=args.pilot_root,
        run_dir=args.run_dir,
        split=args.split,
        score_dir=args.score_dir,
        neg_dir=args.neg_dir,
        inputs_dir=args.inputs_dir,
        repo_root=args.repo_root,
        freeze_manifest_path=args.freeze_manifest,
        frozen=args.frozen,
        allow_missing_runs=args.allow_missing_runs,
    )
    if args.control_json is not None:
        ctrl = json.loads(args.control_json.read_text(encoding="utf-8"))
        res["paired_comparison"] = compare_arms(
            ctrl,
            res,
            allow_concurrency_change=args.allow_concurrency_change,
            allow_unfrozen_candidate=args.allow_unfrozen_candidate,
            allow_cache_mode_change=args.allow_cache_mode_change,
            allow_scan_marks_change=args.allow_scan_marks_change,
        )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(res, indent=2), encoding="utf-8")
    print(json.dumps({"overall": res["overall"], "by_family": res["by_family"], "neg": res["negative_parser_controls"]}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
