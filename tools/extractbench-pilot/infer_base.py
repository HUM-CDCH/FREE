"""Baseline FREE inference runner (Article v2 REFERENCE + Docling/Surya prep).

Enforces:
- Blind inputs only: passes ONLY `input.pdf` (source_name="input.pdf") and `schema.json`.
- Strict unified `FREEZE_MANIFEST.json` contract for holdout access.
- No silent output reuse: refuses non-empty `--out-dir` unless `--resume-explicit` is set.
- Uniform `limit_seconds` across prep + inference + recomposition + serialization (timeout immediately
  if `prep_seconds >= limit_seconds`, never granting extra seconds past deadline).
- Accurate Catalog completeness check (`complete is True`, `completeness.processing`, `not incomplete`).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import traceback
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import requests

os.environ["KEI_NO_DOTENV"] = "1"

import kei_exp
from adapter_base import prepare
from adapter_base import project as project_output
from kei_exp.kie import local_ocr
from kei_exp.kie.extract import retained, run, tokens
from kei_exp.kie.extract.llm import OpenAIChat, _reply
from kei_exp.kie.passages import project as project_evidence
from kei_exp.kie.runner import convert
from kei_exp.kie.stages import ocr
from kei_exp.pagefile import ResultError, load_result
from kei_exp.transcription.types import RunParams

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


LOCAL_OCR_MODULES = ("kie/local_ocr.py", "kie/vision/rapid.py", "kie/vision/desktop_rapidocr.json")
CONTROL_PROVENANCE_MODULES = (
    "convert.py",
    "canonical.py",
    "files.py",
    "pagefile.py",
    "pages.py",
    "result.py",
    "workflows/convert.py",
    "transcription/native.py",
    "transcription/native_pdf.py",
    "transcription/hybrid.py",
    "transcription/types.py",
    *LOCAL_OCR_MODULES,
    "kie/runner.py",
    "kie/stages/ocr.py",
    "kie/extract/article.py",
    "kie/extract/assembly.py",
    "kie/extract/contexts.py",
    "kie/extract/discovery.py",
    "kie/extract/grounding.py",
    "kie/extract/method.py",
    "kie/extract/rendering.py",
    "kie/extract/retained.py",
    "kie/extract/routing.py",
    "kie/extract/run.py",
    "kie/extract/scan_mark.py",
    "kie/extract/schema.py",
    "kie/extract/source_batch.py",
    "kie/extract/stages.py",
    "kie/extract/tokens.py",
    "kie/extract/unified.py",
    "kie/extract/value_mark.py",
)


VALID_SCAN_MARKS = frozenset(("off", "on"))


@contextmanager
def _scan_marks_scope(mode: str):
    """Explicitly bind FREE_SCAN_MARKS for the duration of a run and restore the caller's env afterward."""
    if mode not in VALID_SCAN_MARKS:
        raise ValueError(f"Invalid scan_marks={mode!r}; expected 'off' or 'on'")
    prev = os.environ.get("FREE_SCAN_MARKS")
    os.environ["FREE_SCAN_MARKS"] = "1" if mode == "on" else "0"
    try:
        yield
    finally:
        if prev is None:
            os.environ.pop("FREE_SCAN_MARKS", None)
        else:
            os.environ["FREE_SCAN_MARKS"] = prev


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _collect_control_provenance(control_repo_root: Path | None = None) -> dict[str, Any]:
    """Capture actual loaded `kei_exp` package path, file digests, and optional git commit (#4)."""
    loaded_pkg_file = Path(kei_exp.__file__).resolve()
    pkg_dir = loaded_pkg_file.parent
    runtime_hashes: dict[str, str] = {}
    for rel_mod in CONTROL_PROVENANCE_MODULES:
        mod_path = pkg_dir / rel_mod
        if mod_path.is_file():
            runtime_hashes[f"apps/parsing_service/src/kei_exp/{rel_mod}"] = sha256_file(mod_path)
    control_git_commit: str | None = None
    if control_repo_root is not None and (control_repo_root / ".git").exists():
        control_git_commit = subprocess.check_output(
            ["git", "-C", str(control_repo_root), "rev-parse", "HEAD"], text=True
        ).strip()
    return {
        "control_repo_root": str(control_repo_root.resolve()) if control_repo_root is not None else None,
        "control_git_commit": control_git_commit,
        "control_loaded_package_path": str(loaded_pkg_file),
        "control_runtime_files_sha256": runtime_hashes,
    }


def verify_freeze_manifest(
    pilot_root: Path,
    *,
    repo_root: Path | None = None,
    control_repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    expected_control_binding: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Unified strict FREEZE_MANIFEST.json validator aligned across harness.py, infer_base.py, infer_pilot.py."""
    freeze_path = freeze_manifest_path or (pilot_root / "FREEZE_MANIFEST.json")
    if not freeze_path.is_file():
        raise PermissionError(f"Holdout access blocked: missing {freeze_path}")
    data = json.loads(freeze_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not data:
        raise PermissionError(f"Holdout access blocked: empty {freeze_path}")
    for req_key in REQUIRED_FREEZE_TOP_KEYS:
        if req_key not in data or data[req_key] in (None, "", {}):
            raise PermissionError(f"Holdout access blocked: missing or empty required {req_key!r} in {freeze_path}")
    manifest_version = int(data.get("manifest_version") or 1)
    for arm_name in ("control", "candidate"):
        arm_cfg = data[arm_name]
        if not isinstance(arm_cfg, dict):
            raise PermissionError(f"Holdout access blocked: {arm_name!r} must be a dict")
        missing_cfg = [k for k in REQUIRED_FREEZE_CONFIG_KEYS if k not in arm_cfg]
        extra_cfg = [k for k in arm_cfg if k not in ALLOWED_FREEZE_CONFIG_KEYS]
        if missing_cfg or extra_cfg:
            raise PermissionError(
                f"Holdout access blocked: {arm_name!r} config keys mismatch "
                f"(missing={missing_cfg}, extra={extra_cfg})"
            )
        prep_m = arm_cfg["prep_mode"]
        if prep_m not in ALLOWED_FREEZE_PREP_MODES:
            raise PermissionError(f"Holdout access blocked: invalid {arm_name}.prep_mode={prep_m!r}")
        if manifest_version >= 3 and "max_prep_workers" not in arm_cfg:
            raise PermissionError(f"Holdout access blocked: {arm_name!r} missing required 'max_prep_workers'")
        if "max_prep_workers" in arm_cfg:
            mpw = arm_cfg["max_prep_workers"]
            if type(mpw) is not int or mpw < 1:
                raise PermissionError(
                    f"Holdout access blocked: {arm_name}.max_prep_workers must be a positive int, got {mpw!r}"
                )
            if prep_m == "cold_overlapped" and mpw < 2:
                raise PermissionError(
                    f"Holdout access blocked: {arm_name}.prep_mode='cold_overlapped' requires max_prep_workers >= 2, got {mpw!r}"
                )
            if prep_m in ("cold", "warm_shared_prep", "docling_surya") and mpw != 1:
                raise PermissionError(
                    f"Holdout access blocked: {arm_name}.prep_mode={prep_m!r} requires max_prep_workers == 1, got {mpw!r}"
                )
        if "ocr_dpi" in arm_cfg or "ocr_mode" in arm_cfg or "ocr_vl" in arm_cfg:
            if manifest_version < 4 or arm_name != "candidate" or prep_m != "warm_shared_prep":
                raise PermissionError("Paddle OCR pins require a v4 precomputed candidate")
            if "ocr_dpi" in arm_cfg and (type(arm_cfg["ocr_dpi"]) is not int or arm_cfg["ocr_dpi"] <= 0):
                raise PermissionError("Invalid frozen ocr_dpi")
            if "ocr_mode" in arm_cfg and arm_cfg["ocr_mode"] not in ("layout", "layout-spotting", "spotting"):
                raise PermissionError("Invalid frozen ocr_mode")
            # The isolated control only ships infer_base and adapter_base. The candidate checks its values.
            if "ocr_vl" in arm_cfg and not isinstance(arm_cfg["ocr_vl"], dict):
                raise PermissionError("Invalid frozen ocr_vl")
        if manifest_version >= 4 and "scan_marks" not in arm_cfg:
            raise PermissionError(f"Holdout access blocked: {arm_name!r} missing required 'scan_marks'")
        if "scan_marks" in arm_cfg and arm_cfg["scan_marks"] not in VALID_SCAN_MARKS:
            raise PermissionError(
                f"Holdout access blocked: invalid {arm_name}.scan_marks={arm_cfg['scan_marks']!r}"
            )
        if "scan_marks_available" in arm_cfg and type(arm_cfg["scan_marks_available"]) is not bool:
            raise PermissionError(
                f"Holdout access blocked: invalid {arm_name}.scan_marks_available={arm_cfg['scan_marks_available']!r}"
            )

    files_map = data["files_sha256"]
    if not isinstance(files_map, dict) or not files_map:
        raise PermissionError("Holdout access blocked: files_sha256 must be a non-empty mapping")
    if manifest_version >= 4:
        for module in LOCAL_OCR_MODULES:
            if f"apps/parsing_service/src/kei_exp/{module}" not in files_map:
                raise PermissionError(f"Holdout access blocked: files_sha256 missing {module}")

    recorded = data["freeze_sha256"]
    payload = {k: v for k, v in data.items() if k != "freeze_sha256"}
    expected = hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    if recorded != expected:
        raise PermissionError(f"Holdout access blocked: freeze_sha256 mismatch in {freeze_path}")

    isolated_control_only = repo_root is None and control_repo_root is not None
    for rel_path, exp_sha in files_map.items():
        if isolated_control_only and rel_path not in ("infer_base.py", "adapter_base.py"):
            continue
        candidate_paths = [pilot_root / rel_path]
        if repo_root is not None:
            candidate_paths.append(repo_root / rel_path)
        target = next((p for p in candidate_paths if p.is_file()), None)
        if target is None:
            raise PermissionError(f"Holdout access blocked: missing frozen file {rel_path}")
        if sha256_file(target) != exp_sha:
            raise PermissionError(f"Holdout access blocked: SHA-256 mismatch for frozen file {rel_path}")

    if repo_root is not None and (repo_root / ".git").exists():
        actual_commit = subprocess.check_output(["git", "-C", str(repo_root), "rev-parse", "HEAD"], text=True).strip()
        if data["git_commit"] != actual_commit:
            raise PermissionError(f"Holdout access blocked: git_commit {data['git_commit']!r} != {actual_commit!r}")
        diff_bytes = subprocess.check_output(["git", "-C", str(repo_root), "diff"])
        actual_diff_sha = hashlib.sha256(diff_bytes).hexdigest()
        if data["git_diff_sha256"] != actual_diff_sha:
            raise PermissionError(f"Holdout access blocked: git_diff_sha256 mismatch vs {repo_root}")

    # Verify control provenance & actually-loaded kei_exp runtime (#4)
    ctrl_prov_runtime = _collect_control_provenance(control_repo_root)
    loaded_pkg_file = Path(ctrl_prov_runtime["control_loaded_package_path"])
    if control_repo_root is not None:
        ctrl_root_res = control_repo_root.resolve()
        try:
            loaded_pkg_file.relative_to(ctrl_root_res)
        except ValueError as exc:
            raise PermissionError(
                f"Control provenance mismatch: loaded kei_exp={loaded_pkg_file} is outside "
                f"--control-repo-root={ctrl_root_res}"
            ) from exc

    ctrl_prov_frozen = data.get("control_provenance") if isinstance(data.get("control_provenance"), dict) else {}
    exp_base_commit = ctrl_prov_frozen.get("base_git_commit")
    if exp_base_commit and ctrl_prov_runtime["control_git_commit"] not in (None, exp_base_commit):
        raise PermissionError(
            f"Control provenance mismatch: control_git_commit={ctrl_prov_runtime['control_git_commit']!r} "
            f"!= frozen {exp_base_commit!r}"
        )
    exp_ctrl_files = ctrl_prov_frozen.get("control_files_sha256")
    if isinstance(exp_ctrl_files, dict):
        loaded_hashes = ctrl_prov_runtime["control_runtime_files_sha256"]
        for rel_path, exp_sha in exp_ctrl_files.items():
            if rel_path in loaded_hashes:
                if loaded_hashes[rel_path] != exp_sha:
                    raise PermissionError(
                        f"Control provenance mismatch: loaded runtime {rel_path} SHA-256 "
                        f"{loaded_hashes[rel_path]} != frozen {exp_sha}"
                    )
            elif control_repo_root is not None:
                c_target = control_repo_root / rel_path
                if not c_target.is_file() or sha256_file(c_target) != exp_sha:
                    raise PermissionError(f"Control provenance mismatch on {c_target}")

    if expected_control_binding is not None:
        ctrl_cfg = data["control"]
        for key in REQUIRED_FREEZE_CONFIG_KEYS:
            if key not in expected_control_binding:
                raise PermissionError(f"Holdout access blocked: runtime missing control binding key {key!r}")
            if ctrl_cfg[key] != expected_control_binding[key]:
                raise PermissionError(
                    f"Holdout access blocked: control.{key}={ctrl_cfg[key]!r} != executed {expected_control_binding[key]!r}"
                )
        exp_sm = expected_control_binding.get("scan_marks", "off")
        frozen_sm = ctrl_cfg.get("scan_marks", "off")
        if frozen_sm != exp_sm:
            raise PermissionError(
                f"Holdout access blocked: control.scan_marks={frozen_sm!r} != executed {exp_sm!r}"
            )
        if "scan_marks_available" in ctrl_cfg:
            exp_sma = expected_control_binding.get("scan_marks_available")
            if ctrl_cfg["scan_marks_available"] != exp_sma:
                raise PermissionError(
                    f"Holdout access blocked: control.scan_marks_available={ctrl_cfg['scan_marks_available']!r} "
                    f"!= executed {exp_sma!r}"
                )
    return data


def enforce_holdout_guard(
    target_path: Path,
    pilot_root: Path,
    *,
    repo_root: Path | None = None,
    control_repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    frozen: bool = False,
    expected_control_binding: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    if frozen or any(part.lower() == "holdout" for part in (*target_path.parts, *target_path.resolve().parts)):
        return verify_freeze_manifest(
            pilot_root,
            repo_root=repo_root,
            control_repo_root=control_repo_root,
            freeze_manifest_path=freeze_manifest_path,
            expected_control_binding=expected_control_binding,
        )
    return None


class Local(OpenAIChat):
    def __init__(self, *, http: requests.Session, end_monotonic: float, seed: int | None = None, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._http = http
        self.end = end_monotonic
        self.seed = seed
        self.tally: list[list[Any]] = []
        self.llm_seconds: float = 0.0

    def request_body(self, **args: Any) -> dict[str, Any]:
        body = super().request_body(**args)
        if self.seed is not None:
            body["seed"] = self.seed
        return body

    def complete(self, **args: Any):
        body = self.request_body(**args)
        req_max_tokens = body.get("max_tokens", self.max_tokens)
        start = time.monotonic()
        remaining = self.end - start
        if remaining <= 0:
            self.tally.append([
                None, None, "timeout", 0.0,
                {"ok": False, "max_tokens": req_max_tokens, "seed": self.seed, "error": "TimeoutError: document_timeout"},
            ])
            raise TimeoutError("document_timeout")
        try:
            response = self._http.post(
                self.url, headers=self.headers, json=body, timeout=remaining, allow_redirects=False
            )
            response.raise_for_status()
            reply = _reply(response, start, ())
        except Exception as exc:
            dt = round(time.monotonic() - start, 3)
            self.tally.append([
                None, None, "error", dt,
                {"ok": False, "max_tokens": req_max_tokens, "seed": self.seed, "error": f"{type(exc).__name__}: {str(exc)[:160]}"},
            ])
            raise
        self.llm_seconds += reply.seconds
        self.tally.append([
            reply.input_tokens, reply.output_tokens, reply.finish, round(reply.seconds, 3),
            {"ok": True, "max_tokens": req_max_tokens, "seed": self.seed},
        ])
        print("call", self.tally[-1], flush=True)
        return reply


class TokenizeTimingProxy:
    """Thin proxy around TokenCounter to measure exact tokenize_seconds without modifying tokens.py."""

    def __init__(self, counter: tokens.TokenCounter) -> None:
        self._counter = counter
        self.tokenize_seconds = 0.0
        self.tokenize_calls = 0

    def __getattr__(self, name: str) -> Any:
        return getattr(self._counter, name)

    def request_tokens(self, system: str, user: str, schema: dict | None = None) -> int:
        t0 = time.monotonic()
        try:
            return self._counter.request_tokens(system, user, schema)
        finally:
            self.tokenize_seconds += time.monotonic() - t0
            self.tokenize_calls += 1


def _extract_partial_pre_state(result_dir: Path, prep_seconds: float) -> dict[str, Any]:
    """Preserve incompletePages, page count, and OCR tokens from partial result.json when prep fails (#23)."""
    fallback = {"seconds": prep_seconds, "incompletePages": [], "pages": None, "tokens": {}}
    with suppress(ResultError, OSError):
        loaded = load_result(result_dir)
        return {
            "seconds": prep_seconds,
            "transcriber": loaded.manifest.recipe.get("transcriber"),
            "pages": loaded.manifest.page_count,
            "incompletePages": sorted(p for p, pr in loaded.pages.items() if not pr.complete),
            "status": loaded.manifest.status,
            "tokens": loaded.manifest.tokens,
        }
    rj = result_dir / "result.json"
    if rj.is_file():
        with suppress(OSError, ValueError, AttributeError):
            raw = json.loads(rj.read_text(encoding="utf-8"))
            pages_obj = raw.get("pages") or {}
            inc = sorted(
                int(k) for k, v in pages_obj.items() if isinstance(v, dict) and not v.get("complete")
            ) if isinstance(pages_obj, dict) else []
            return {
                "seconds": prep_seconds,
                "transcriber": (raw.get("recipe") or {}).get("transcriber"),
                "pages": raw.get("page_count"),
                "incompletePages": inc,
                "status": raw.get("status"),
                "tokens": raw.get("tokens") or {},
            }
    return fallback


def run_one(
    *,
    pilot_root: Path,
    doc_dir: Path,
    out_dir: Path,
    llm_url: str,
    ocr_url: str,
    model: str,
    limit_seconds: float,
    reserve_seconds: float = 0.0,
    max_tokens: int = 8192,
    strategy: str = "article",
    cache_mode: str = "cold",
    frozen: bool = False,
    repo_root: Path | None = None,
    control_repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    expected_control_binding: dict[str, Any] | None = None,
    freeze_sha256: str | None = None,
    concurrency: int = 1,
    seed: int = 20261216,
    scan_marks: str = "off",
) -> dict[str, Any]:
    if scan_marks not in VALID_SCAN_MARKS:
        raise ValueError(f"Invalid scan_marks={scan_marks!r}; expected 'off' or 'on'")
    with _scan_marks_scope(scan_marks):
        scan_marks_available = local_ocr.available()
    if scan_marks == "on" and not scan_marks_available:
        print(
            "WARNING: --scan-marks on requested, but local RapidOCR is unavailable. Scan marks will not run.",
            file=sys.stderr,
            flush=True,
        )
    freeze_data = enforce_holdout_guard(
        doc_dir,
        pilot_root,
        repo_root=repo_root,
        control_repo_root=control_repo_root,
        freeze_manifest_path=freeze_manifest_path,
        frozen=frozen,
        expected_control_binding={
            **(expected_control_binding or {}),
            "scan_marks": scan_marks,
            "scan_marks_available": scan_marks_available,
        },
    )
    ctrl_provenance = _collect_control_provenance(control_repo_root)
    freeze_verified = freeze_data is not None
    if freeze_sha256 is None and freeze_data is not None:
        freeze_sha256 = freeze_data.get("freeze_sha256")
    input_pdf = doc_dir / "input.pdf"
    schema_path = doc_dir / "schema.json"
    if not input_pdf.is_file() or not schema_path.is_file():
        raise FileNotFoundError(f"Missing blind input.pdf or schema.json in {doc_dir}")

    started_iso = datetime.now(UTC).isoformat()
    doc_start = time.monotonic()
    deadline = doc_start + limit_seconds

    if out_dir.exists() and any(out_dir.iterdir()):
        raise FileExistsError(f"Refusing to overwrite or reuse existing non-empty per-doc output directory: {out_dir}")
    out_dir.mkdir(parents=True, exist_ok=True)
    work_dir = out_dir / "work"
    work_dir.mkdir(parents=True, exist_ok=True)

    blind_pdf = work_dir / "input.pdf"
    shutil.copyfile(input_pdf, blind_pdf)
    pdf_sha = sha256_file(blind_pdf)
    raw_schema_bytes = schema_path.read_bytes()
    schema_raw = json.loads(raw_schema_bytes.decode("utf-8"))
    schema_file_sha = hashlib.sha256(raw_schema_bytes).hexdigest()
    schema_canon_sha = hashlib.sha256(
        json.dumps(schema_raw, separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()

    info: dict[str, Any] = {
        "source_name": "input.pdf",
        "pdf_sha256": pdf_sha,
        "schema_sha256": schema_canon_sha,
        "schema_canonical_sha256": schema_canon_sha,
        "schema_file_sha256": schema_file_sha,
        "strategy_requested": strategy,
        "model": model,
        "max_tokens": max_tokens,
        "generation_options": {
            "max_tokens_default": int(max_tokens),
            "seed": int(seed),
        },
        "http_timeout_mode": "remaining_budget_per_call",
        "observed_max_request_max_tokens": None,
        "observed_max_completion_tokens": None,
        "limit_seconds": limit_seconds,
        "reserve_seconds": reserve_seconds,
        "cache_mode": cache_mode,
        "concurrency": concurrency,
        "seed": seed,
        "scan_marks": scan_marks,
        "scan_marks_available": scan_marks_available,
        "resumed": False,
        "freeze_sha256": freeze_sha256,
        "freeze_verified": freeze_verified,
        **ctrl_provenance,
        "started_at": started_iso,
        "calls": [],
    }

    # 1. Preparation stage (Docling + Surya)
    prep_t0 = time.monotonic()
    result_dir = work_dir / "result"
    try:
        params = RunParams(
            pdf=blind_pdf,
            model="surya",
            url=ocr_url,
            result_dir=result_dir,
            source_name="input.pdf",
        )
        execution = ocr.resolve(params)
        convert(execution, emit=lambda _ev: None)
        loaded = load_result(result_dir)
        assert loaded.manifest.recipe["source_sha256"] == pdf_sha
        prep_seconds = round(time.monotonic() - prep_t0, 4)
        incomplete_pages = sorted(p for p, pr in loaded.pages.items() if not pr.complete)
        info["pre"] = {
            "seconds": prep_seconds,
            "transcriber": loaded.manifest.recipe.get("transcriber"),
            "pages": loaded.manifest.page_count,
            "incompletePages": incomplete_pages,
            "status": loaded.manifest.status,
            "tokens": loaded.manifest.tokens,
        }
    except Exception as exc:  # noqa: BLE001 - preserve partial results from any prep failure
        prep_seconds = round(time.monotonic() - prep_t0, 4)
        traceback.print_exc()
        info["pre"] = _extract_partial_pre_state(result_dir, prep_seconds)
        info["status"] = "parse_error"
        info["error"] = f"{type(exc).__name__}: {str(exc)[:300]}"
        info["inference"] = 0.0
        info["inference_seconds"] = 0.0
        info["total_seconds"] = round(time.monotonic() - doc_start, 4)
        info["finished_at"] = datetime.now(UTC).isoformat()
        (out_dir / "run.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
        return info

    # Enforce uniform limit_seconds before starting inference (no extra 1s grace!)
    if time.monotonic() >= deadline:
        info["status"] = "timeout"
        info["error"] = "TimeoutError: document_timeout_during_prep"
        info["inference"] = 0.0
        info["inference_seconds"] = 0.0
        info["total_seconds"] = round(time.monotonic() - doc_start, 4)
        info["finished_at"] = datetime.now(UTC).isoformat()
        (out_dir / "run.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
        return info

    # 2. Extraction stage
    inf_t0 = time.monotonic()
    http = requests.Session()
    http.trust_env = False
    case_key = f"{cache_mode}_{pdf_sha[:12]}_{int(doc_start)}"
    proxy_counter: TokenizeTimingProxy | None = None
    chat: Local | None = None
    try:
        prepared_schema, collection = prepare(schema_raw, allow_lift=(strategy != "article"))
        request = run.ExtractRequest.model_validate(
            {"schema": prepared_schema, "options": run.historical_options(strategy)}
        )
        effective_options = request.options.dumped()
        info["effective_options"] = effective_options
        info["collection"] = collection if strategy == "catalog" else None
        if expected_control_binding is not None:
            actual_article = effective_options.get("article") or {}
            if actual_article != expected_control_binding.get("article_options"):
                raise PermissionError(
                    f"Executed article_options {actual_article!r} disagrees with frozen {expected_control_binding.get('article_options')!r}"
                )

        chat = Local(
            http=http,
            end_monotonic=deadline,
            seed=seed,
            model=model,
            url=llm_url,
            max_tokens=max_tokens,
        )
        base_counter = tokens.counter_for(chat, http=http)
        proxy_counter = TokenizeTimingProxy(base_counter)
        info["serving_probe"] = {
            "context_tokens": base_counter.context_tokens,
            "serving_digest_sha256": base_counter._serving.hex() if base_counter._serving else None,
            "max_tokens": chat.max_tokens,
            "seed": chat.seed,
        }
        info["calls"] = chat.tally

        ev = project_evidence(work_dir, loaded)
        with _scan_marks_scope(scan_marks), tokens.counting(case_key):
            result = run.dispatch(
                work_dir,
                ev,
                request,
                chat,
                counter={"fields": proxy_counter, "reasoning": proxy_counter},
                chunks=concurrency,
            )

        recomp_t0 = time.monotonic()
        sizes = {n: page.size_pt for n, page in loaded.pages.items()}
        out_collection = collection if strategy == "catalog" else None
        prediction = project_output(out_collection, result, sizes)
        recompose_seconds = round(time.monotonic() - recomp_t0, 4)

        native_json = json.dumps(result, ensure_ascii=False, allow_nan=False)
        pred_json = json.dumps(prediction, ensure_ascii=False, allow_nan=False)

        if time.monotonic() > deadline:
            raise TimeoutError("document_timeout")

        if strategy == "article":
            is_complete = retained.processing_complete(result)
        else:
            completeness = result.get("completeness") or {}
            is_complete = (
                result.get("complete") is True
                and completeness.get("processing", True) is True
                and completeness.get("boundaries", True) is True
                and completeness.get("evidence", True) is True
                and not result.get("incomplete")
            )

        info.update(
            status="complete" if (is_complete and not incomplete_pages) else "partial",
            records=len(result.get("records", [])),
            citations=len(prediction.get("field_citations", [])),
            issues=[item.get("code") for item in result.get("issues", [])],
            artifact_execution=result.get("execution"),
            recompose_seconds=recompose_seconds,
            error=None,
        )
        (out_dir / "native.json").write_text(native_json, encoding="utf-8")
        (out_dir / "prediction.json").write_text(pred_json, encoding="utf-8")
    except Exception as exc:  # noqa: BLE001 - report failed inference in the batch
        traceback.print_exc()
        info["status"] = "timeout" if time.monotonic() >= deadline else "error"
        info["error"] = f"{type(exc).__name__}: {str(exc)[:300]}"
    finally:
        if proxy_counter is not None:
            info["tokenize_seconds"] = round(proxy_counter.tokenize_seconds, 4)
            info["tokenize_calls"] = proxy_counter.tokenize_calls
        if chat is not None:
            info["llm_seconds"] = round(chat.llm_seconds, 4)
            info["calls"] = chat.tally
            req_caps = [
                c[4]["max_tokens"]
                for c in chat.tally
                if len(c) > 4 and isinstance(c[4], dict) and isinstance(c[4].get("max_tokens"), int)
            ]
            comp_toks = [c[1] for c in chat.tally if len(c) > 1 and isinstance(c[1], int)]
            info["observed_max_request_max_tokens"] = max(req_caps) if req_caps else None
            info["observed_max_completion_tokens"] = max(comp_toks) if comp_toks else None
        tokens.forget(case_key)
        http.close()

    inf_elapsed = round(time.monotonic() - inf_t0, 4)
    info["inference"] = inf_elapsed
    info["inference_seconds"] = inf_elapsed
    info["total_seconds"] = round(time.monotonic() - doc_start, 4)
    info["finished_at"] = datetime.now(UTC).isoformat()
    (out_dir / "run.tmp").write_text(json.dumps(info, indent=2), encoding="utf-8")
    (out_dir / "run.tmp").replace(out_dir / "run.json")
    return info


def verify_catalog_pins(
    *,
    pilot_root: Path,
    inputs_dir: Path,
    doc_ids: list[str],
    out_dir: Path,
    llm_url: str,
    ocr_url: str,
    model: str,
    scan_marks: str = "off",
) -> dict[str, Any]:
    """Verify Unified Catalog defaults=12 and entry_version=13 in actual request & artifact options."""
    results: dict[str, Any] = {}
    for doc_id in doc_ids:
        doc_dir = inputs_dir / "dev" / doc_id
        enforce_holdout_guard(doc_dir, pilot_root)
        schema_raw = json.loads((doc_dir / "schema.json").read_text(encoding="utf-8"))
        prepared, collection = prepare(schema_raw)
        if collection is None:
            arr_nodes = [n for n in prepared["schemaNodes"] if n["type"] == "array" and n.get("children")]
            assert len(arr_nodes) == 1, f"{doc_id} expected single array of objects"
            arr = arr_nodes[0]
            collection = arr["name"]
            meta_nodes = [{**n, "valueSource": "document"} for n in prepared["schemaNodes"] if n["name"] != collection]
            prepared = {
                "recordDescription": prepared["recordDescription"],
                "recordScope": "records",
                "schemaNodes": [*meta_nodes, *arr["children"]],
            }
        req = run.ExtractRequest.model_validate({"schema": prepared, "options": run.historical_options("catalog")})
        dumped = req.options.dumped()
        assert dumped["strategy"] == "catalog"
        assert dumped["unified"]["defaults"] == 12
        assert dumped["unified"]["entry_version"] == 13
        entry: dict[str, Any] = {"request_options_dumped": dumped, "collection": collection}
        if doc_id == doc_ids[0]:
            work_out = out_dir / f"catalog_pin_{doc_id}"
            work_out.mkdir(parents=True, exist_ok=True)
            work_dir = work_out / "work"
            if work_dir.exists():
                shutil.rmtree(work_dir)
            work_dir.mkdir(parents=True, exist_ok=True)
            blind_pdf = work_dir / "input.pdf"
            shutil.copyfile(doc_dir / "input.pdf", blind_pdf)
            params = RunParams(pdf=blind_pdf, model="surya", url=ocr_url, result_dir=work_dir / "result", source_name="input.pdf")
            convert(ocr.resolve(params), emit=lambda _ev: None)
            loaded = load_result(work_dir / "result")
            ev = project_evidence(work_dir, loaded)
            http = requests.Session()
            http.trust_env = False
            try:
                chat = Local(http=http, end_monotonic=time.monotonic() + 600.0, model=model, url=llm_url, max_tokens=8192)
                counter = tokens.counter_for(chat, http=http)
                with _scan_marks_scope(scan_marks):
                    result = run.dispatch(work_dir, ev, req, chat, counter={"fields": counter, "reasoning": counter})
            finally:
                http.close()
            exec_block = result.get("execution") or {}
            method_pins = exec_block.get("method") or {}
            eff = exec_block.get("effective") or {}
            assert method_pins.get("defaults") == 12, f"Expected execution.method.defaults==12, got {method_pins}"
            assert method_pins.get("entry_version") == 13, f"Expected execution.method.entry_version==13, got {method_pins}"
            assert eff.get("entry_version") == 13, f"Expected execution.effective.entry_version==13, got {eff}"
            entry["artifact_incomplete"] = result.get("incomplete")
            entry["artifact_complete"] = result.get("complete")
            entry["artifact_records"] = len(result.get("records", []))
            entry["artifact_execution"] = exec_block
        results[doc_id] = entry
    return results


def _build_executed_control_binding(args: argparse.Namespace) -> dict[str, Any]:
    probe_req = run.ExtractRequest.model_validate(
        {
            "schema": {
                "recordDescription": "probe",
                "recordScope": "document",
                "schemaNodes": [{"id": "probe", "name": "probe", "type": "string"}],
            },
            "options": run.historical_options("article"),
        }
    )
    dumped = probe_req.options.dumped()
    scan_marks_mode = getattr(args, "scan_marks", "off")
    with _scan_marks_scope(scan_marks_mode):
        scan_marks_avail = local_ocr.available()
    return {
        "model": args.model,
        "ocr_model": "surya",
        "ocr_revision": args.ocr_revision,
        "strategy": dumped["strategy"],
        "adapter": "adapter_base",
        "routing_mode": "article",
        "allowed_strategies": ["article"],
        "article_options": dumped.get("article") or {},
        "unified_options": {},
        "max_tokens": int(args.max_tokens),
        "limit_seconds": float(args.limit_seconds),
        "reserve_seconds": float(args.reserve_seconds),
        "prep_mode": "docling_surya",
        "concurrency": int(args.concurrency),
        "seed": int(args.seed),
        "scan_marks": scan_marks_mode,
        "scan_marks_available": scan_marks_avail,
    }


def _verify_resumed_run(doc_dir: Path, prev: dict[str, Any], args: argparse.Namespace, freeze_sha: str | None) -> None:
    pdf_sha = sha256_file(doc_dir / "input.pdf")
    raw_schema_bytes = (doc_dir / "schema.json").read_bytes()
    schema_file_sha = hashlib.sha256(raw_schema_bytes).hexdigest()
    schema_canon_sha = hashlib.sha256(
        json.dumps(json.loads(raw_schema_bytes.decode("utf-8")), separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    if prev.get("schema_sha256") not in (schema_canon_sha, schema_file_sha):
        raise ValueError(
            f"Cannot --resume-explicit {doc_dir.name}: schema_sha256={prev.get('schema_sha256')!r} "
            f"not in ({schema_canon_sha!r}, {schema_file_sha!r})"
        )
    checks = [
        ("pdf_sha256", prev.get("pdf_sha256"), pdf_sha),
        ("model", prev.get("model"), args.model),
        ("strategy_requested", prev.get("strategy_requested"), "article"),
        ("max_tokens", prev.get("max_tokens", 8192), int(args.max_tokens)),
        ("limit_seconds", prev.get("limit_seconds"), float(args.limit_seconds)),
        ("reserve_seconds", prev.get("reserve_seconds", 0.0), float(args.reserve_seconds)),
        ("cache_mode", prev.get("cache_mode"), args.cache_mode),
        ("concurrency", prev.get("concurrency", 1), int(args.concurrency)),
        ("seed", prev.get("seed", 20261216), int(args.seed)),
        ("scan_marks", prev.get("scan_marks", "off"), args.scan_marks),
    ]
    if freeze_sha is not None:
        checks.append(("freeze_sha256", prev.get("freeze_sha256"), freeze_sha))
        checks.append(("freeze_verified", prev.get("freeze_verified"), True))
    with _scan_marks_scope(args.scan_marks):
        available = local_ocr.available()
    # Historical runs predate both fields and always ran with scan marks off.
    if prev.get("scan_marks_available", False if "scan_marks" not in prev else None) is not available:
        raise ValueError(f"Cannot --resume-explicit {doc_dir.name}: scan_marks_available changed or missing")
    for k, got, exp in checks:
        if got != exp:
            raise ValueError(
                f"Cannot --resume-explicit {doc_dir.name}: {k}={got!r} != current config {exp!r}"
            )


def main() -> int:
    parser = argparse.ArgumentParser(description="Baseline FREE inference runner (Article v2 REFERENCE)")
    parser.add_argument("--pilot-root", type=Path, required=True)
    parser.add_argument("--inputs-dir", type=Path, default=None, help="Blind corpus dir (defaults to <pilot-root>/corpus)")
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--split", choices=["dev", "holdout", "neg"], default="dev")
    parser.add_argument("--doc-id", action="append", default=None, help="Specific doc_id(s); defaults to all in split")
    parser.add_argument("--llm-url", default="http://extraction_model:8000/v1/chat/completions")
    parser.add_argument("--ocr-url", default="http://ocr_model:8000/v1/chat/completions")
    parser.add_argument("--model", default="Qwen/Qwen4-35B-A3B-FP8")
    parser.add_argument("--ocr-revision", default="3b3d4cdf88d6928b0acdc75181b13206ea67c4a3")
    parser.add_argument("--max-tokens", type=int, default=8192)
    parser.add_argument("--limit-seconds", type=float, default=10800.0)
    parser.add_argument("--reserve-seconds", type=float, default=0.0)
    parser.add_argument("--cache-mode", choices=["cold", "warm"], default="cold")
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--seed", type=int, default=20261216)
    parser.add_argument(
        "--scan-marks",
        choices=["off", "on"],
        default="off",
        help="Disable or enable RapidOCR word localization (default: off for 4A baseline parity)",
    )
    parser.add_argument("--repo-root", type=Path, default=None)
    parser.add_argument("--control-repo-root", type=Path, default=None)
    parser.add_argument("--freeze-manifest", type=Path, default=None)
    parser.add_argument("--frozen", action="store_true")
    parser.add_argument("--resume-explicit", action="store_true", help="Allow skipping already-completed doc run.json")
    parser.add_argument("--verify-catalog-pins", action="store_true")
    args = parser.parse_args()

    if args.cache_mode == "warm":
        raise ValueError("infer_base.py runs fresh cold Docling preparation and does not support --cache-mode warm")

    inputs_dir = args.inputs_dir or (args.pilot_root / "corpus")
    split_dir = inputs_dir / args.split
    executed_control_binding = _build_executed_control_binding(args)
    freeze_data = enforce_holdout_guard(
        split_dir,
        args.pilot_root,
        repo_root=args.repo_root,
        control_repo_root=args.control_repo_root,
        freeze_manifest_path=args.freeze_manifest,
        frozen=args.frozen,
        expected_control_binding=None if args.verify_catalog_pins else executed_control_binding,
    )
    freeze_sha = freeze_data.get("freeze_sha256") if freeze_data else None

    if args.verify_catalog_pins:
        pins = verify_catalog_pins(
            pilot_root=args.pilot_root,
            inputs_dir=inputs_dir,
            doc_ids=args.doc_id or ["f4_dev_01", "f4_dev_02"],
            out_dir=args.out_dir,
            llm_url=args.llm_url,
            ocr_url=args.ocr_url,
            model=args.model,
            scan_marks=args.scan_marks,
        )
        args.out_dir.mkdir(parents=True, exist_ok=True)
        (args.out_dir / "catalog_pins_check.json").write_text(json.dumps(pins, indent=2), encoding="utf-8")
        print(json.dumps(pins, indent=2))
        return 0

    doc_dirs = sorted(p for p in split_dir.iterdir() if p.is_dir())
    if args.doc_id:
        wanted = set(args.doc_id)
        doc_dirs = [p for p in doc_dirs if p.name in wanted]

    if not args.resume_explicit:
        existing = [
            d.name for d in doc_dirs
            if (args.out_dir / d.name).exists() and any((args.out_dir / d.name).iterdir())
        ]
        if existing:
            raise FileExistsError(
                f"Refusing to overwrite or reuse existing non-empty run outputs in {args.out_dir}: {existing}. "
                "Use a fresh empty --out-dir or pass --resume-explicit."
            )

    run_started_iso = datetime.now(UTC).isoformat()
    run_t0 = time.monotonic()
    summary = {}
    resumed_any = False
    for d in doc_dirs:
        doc_out = args.out_dir / d.name
        if args.resume_explicit and (doc_out / "run.json").is_file():
            prev = json.loads((doc_out / "run.json").read_text(encoding="utf-8"))
            _verify_resumed_run(d, prev, args, freeze_sha)
            resumed_any = True
            print(f"Resuming: keeping verified {d.name}", flush=True)
            summary[d.name] = prev
            continue
        print(f"=== Running baseline on {d.name} ===", flush=True)
        res = run_one(
            pilot_root=args.pilot_root,
            doc_dir=d,
            out_dir=doc_out,
            llm_url=args.llm_url,
            ocr_url=args.ocr_url,
            model=args.model,
            limit_seconds=args.limit_seconds,
            reserve_seconds=args.reserve_seconds,
            max_tokens=args.max_tokens,
            strategy="article",
            cache_mode=args.cache_mode,
            frozen=args.frozen,
            repo_root=args.repo_root,
            control_repo_root=args.control_repo_root,
            freeze_manifest_path=args.freeze_manifest,
            expected_control_binding=executed_control_binding,
            freeze_sha256=freeze_sha,
            concurrency=args.concurrency,
            seed=args.seed,
            scan_marks=args.scan_marks,
        )
        summary[d.name] = res
        print(f"=== Done {d.name}: status={res['status']} total={res['total_seconds']}s ===", flush=True)

    run_wall_seconds = round(time.monotonic() - run_t0, 4)
    ctrl_prov = _collect_control_provenance(args.control_repo_root)
    with _scan_marks_scope(args.scan_marks):
        manifest_scan_marks_available = local_ocr.available()
    run_manifest = {
        "split": args.split,
        "model": args.model,
        "strategy": "article",
        "cache_mode": args.cache_mode,
        "max_tokens": args.max_tokens,
        "limit_seconds": args.limit_seconds,
        "reserve_seconds": args.reserve_seconds,
        "concurrency": args.concurrency,
        "seed": args.seed,
        "scan_marks": args.scan_marks,
        "scan_marks_available": manifest_scan_marks_available,
        "freeze_sha256": freeze_sha,
        "freeze_verified": freeze_data is not None,
        "control_repo_root": ctrl_prov["control_repo_root"],
        "control_git_commit": ctrl_prov["control_git_commit"],
        "control_loaded_package_path": ctrl_prov["control_loaded_package_path"],
        "resumed": resumed_any,
        "run_started_at": run_started_iso,
        "run_finished_at": datetime.now(UTC).isoformat(),
        "run_wall_seconds": None if resumed_any else run_wall_seconds,
        "docs": list(summary.keys()),
    }
    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / "run_manifest.json").write_text(json.dumps(run_manifest, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
