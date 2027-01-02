"""Pilot inference runner with evidence-first routing, tokenize timing, freeze binding, and cooperative deadlines."""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
from collections.abc import Sequence
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import requests

os.environ["KEI_NO_DOTENV"] = "1"
from kei_exp.kie import local_ocr
from kei_exp.kie.extract import retained, run, tokens
from kei_exp.kie.extract.article import RootUnanswered
from kei_exp.kie.extract.llm import COMPATIBLE_FRAMING, EXTRACT_TIMEOUT, OpenAIChat, _reply
from kei_exp.kie.passages import project as project_evidence
from kei_exp.kie.stages import ocr
from kei_exp.pagefile import ResultError, load_result
from kei_exp.transcription.types import RunParams

PILOT_DIR = Path(__file__).resolve().parent
if str(PILOT_DIR) not in sys.path:
    sys.path.insert(0, str(PILOT_DIR))

DEFAULT_SERVER = "http://127.0.0.1:18080"
DEFAULT_OCR_URL = "http://127.0.0.1:18082/v1/chat/completions"
DEFAULT_MODEL = "Qwen/Qwen4-35B-A3B-FP8"
DEFAULT_OCR_MODEL = "datalab-to/surya-ocr-2"
DEFAULT_LIMIT_SECONDS = 10_800.0
BASELINE_REPLY_CAP = 8_192
EXPANDED_REPLY_CAP = 16_384

REQUIRED_FREEZE_TOP_KEYS = (
    "freeze_sha256",
    "frozen_at",
    "git_commit",
    "git_diff_sha256",
    "files_sha256",
    "holdout_score_manifest_sha256",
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


def _tokenize_cache_key(system: str, user: str, schema: dict | None) -> bytes:
    h = hashlib.blake2b(digest_size=16)
    h.update(system.encode("utf-8", errors="surrogatepass"))
    h.update(b"\x00")
    h.update(user.encode("utf-8", errors="surrogatepass"))
    h.update(b"\x00")
    if schema is not None:
        try:
            h.update(json.dumps(schema, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        except (TypeError, ValueError):
            h.update(repr(schema).encode("utf-8", errors="surrogatepass"))
    return h.digest()


class TimedTokenCounter:
    """Time request sizing, deduplicating the first 10,000 keys. Counts include local cache work, not just HTTP."""

    def __init__(self, inner: Any):
        self._inner = inner
        self._lock = threading.Lock()
        self._seen_keys: set[bytes] = set()
        self.tokenize_seconds: float = 0.0
        self.tokenize_calls: int = 0
        self.tokenize_cache_hits: int = 0

    @property
    def context_tokens(self) -> int | None:
        return self._inner.context_tokens

    @context_tokens.setter
    def context_tokens(self, value: int | None) -> None:
        self._inner.context_tokens = value

    @property
    def upper_bound(self) -> bool:
        return getattr(self._inner, "upper_bound", False)

    @property
    def _serving(self) -> bytes | None:
        return getattr(self._inner, "_serving", None)

    @property
    def source(self) -> str:
        return getattr(self._inner, "source", "unknown")

    @property
    def model(self) -> str:
        return getattr(self._inner, "model", "unknown")

    def request_tokens(self, system: str, user: str, schema: dict | None = None) -> int:
        key = _tokenize_cache_key(system, user, schema)
        with self._lock:
            is_hit = key in self._seen_keys
        if is_hit:
            count = self._inner.request_tokens(system, user, schema)
            with self._lock:
                self.tokenize_cache_hits += 1
            return count
        t0 = time.perf_counter()
        count = self._inner.request_tokens(system, user, schema)
        elapsed = time.perf_counter() - t0
        with self._lock:
            if key in self._seen_keys:
                self.tokenize_cache_hits += 1
            else:
                if len(self._seen_keys) < 10_000:
                    self._seen_keys.add(key)
                self.tokenize_seconds += elapsed
                self.tokenize_calls += 1
        return count

    def identity(self) -> dict:
        return self._inner.identity()


class _ThreadLocalHTTP:
    """Thread-safe requests.Session pool for concurrent /tokenize calls."""

    def __init__(self) -> None:
        self._local = threading.local()
        self._sessions: list[requests.Session] = []
        self._lock = threading.Lock()

    def _session(self) -> requests.Session:
        sess = getattr(self._local, "session", None)
        if sess is None:
            sess = _default_session()
            self._local.session = sess
            with self._lock:
                self._sessions.append(sess)
        return sess

    def post(self, *args, **kwargs):
        return self._session().post(*args, **kwargs)

    def close(self) -> None:
        with self._lock:
            sessions = list(self._sessions)
            self._sessions.clear()
        for sess in sessions:
            with suppress(OSError):
                sess.close()


class Local(OpenAIChat):
    """OpenAIChat client for pilot inference with cooperative deadline, seed, isolated reply cap, and call logging."""

    def __init__(
        self,
        *,
        url: str = DEFAULT_SERVER + "/v1/chat/completions",
        model: str = DEFAULT_MODEL,
        max_tokens: int = BASELINE_REPLY_CAP,
        timeout: float = EXTRACT_TIMEOUT,
        end_monotonic: float = float("inf"),
        seed: int | None = None,
        compatible_context_tokens: int | None = None,
        session: requests.Session | None = None,
        headers: dict[str, str] | None = None,
    ):
        super().__init__(url=url, model=model, timeout=timeout, headers=headers or {}, max_tokens=max_tokens)
        self.end = end_monotonic
        self.seed = seed
        self.context_tokens = compatible_context_tokens
        self._injected_session = session
        self._thread_local = threading.local()
        self._sessions: list[requests.Session] = []
        self._lock = threading.Lock()
        self.tally: list[list[Any]] = []
        self.llm_seconds: float = 0.0
        self._call_intervals: list[tuple[float, float]] = []

    def _session(self) -> requests.Session:
        if self._injected_session is not None:
            return self._injected_session
        sess = getattr(self._thread_local, "session", None)
        if sess is None:
            sess = _default_session()
            self._thread_local.session = sess
            with self._lock:
                self._sessions.append(sess)
        return sess

    @property
    def session(self) -> requests.Session:
        return self._session()

    def close(self) -> None:
        with self._lock:
            sessions = list(self._sessions)
            self._sessions.clear()
        for sess in sessions:
            with suppress(OSError):
                sess.close()

    def snapshot_tally(self) -> list[list[Any]]:
        with self._lock:
            return list(self.tally)

    def llm_wall_seconds(self) -> float:
        """Return union wall-clock seconds across recorded HTTP calls under concurrency."""
        with self._lock:
            if not self._call_intervals:
                return 0.0
            intervals = sorted(self._call_intervals, key=lambda iv: (iv[0], iv[1]))
        total = 0.0
        cur_s, cur_e = intervals[0]
        for s, e in intervals[1:]:
            if s <= cur_e:
                cur_e = max(cur_e, e)
            else:
                total += cur_e - cur_s
                cur_s, cur_e = s, e
        total += cur_e - cur_s
        return total

    def request_body(self, **args) -> dict:
        payload = super().request_body(**args)
        if self.context_tokens is not None:
            payload.pop("chat_template_kwargs")
        if self.seed is not None:
            payload["seed"] = self.seed
        return payload

    def complete(self, **args):
        body = self.request_body(**args)
        start = time.monotonic()
        if start >= self.end:
            raise TimeoutError("document_timeout")
        timeout = max(0.001, min(self.timeout, self.end - start))
        try:
            response = self._session().post(
                self.url,
                headers=self.headers,
                json=body,
                timeout=timeout,
                allow_redirects=False,
            )
            response.raise_for_status()
            reply = _reply(response, start, ())
        except Exception as err:
            end_ts = time.monotonic()
            elapsed = end_ts - start
            interval = (start, max(start, end_ts))
            with self._lock:
                self.llm_seconds += elapsed
                self._call_intervals.append(interval)
                # Record failed HTTP/completion attempt cleanly so calls denominator never drops errors.
                self.tally.append([
                    None,
                    None,
                    "error",
                    round(elapsed, 3),
                    body.get("max_tokens"),
                    False,
                    f"{type(err).__name__}: {str(err)[:160]}",
                ])
            raise
        interval = (start, max(start, start + float(reply.seconds)))
        with self._lock:
            self.llm_seconds += reply.seconds
            self._call_intervals.append(interval)
            # Record [input_tokens, output_tokens, finish_reason, seconds, request_max_tokens].
            self.tally.append([
                reply.input_tokens,
                reply.output_tokens,
                reply.finish,
                round(reply.seconds, 3),
                body.get("max_tokens"),
            ])
        return reply


def _default_session() -> requests.Session:
    session = requests.Session()
    session.trust_env = False
    return session


def _has_populated_value(value: Any) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, dict):
        return any(_has_populated_value(v) for v in value.values())
    if isinstance(value, list):
        return any(_has_populated_value(item) for item in value)
    return True


def _canonical_strategy_opts(strategy: str, opts: Any) -> Any:
    if not isinstance(opts, dict) or not opts:
        return opts
    key = "article" if strategy == "article" else "unified"
    return run.Options.model_validate({"strategy": strategy, key: opts}).dumped().get(key)


def verify_freeze_manifest(
    pilot_root: Path,
    *,
    repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    expected_binding: dict[str, Any] | None = None,
    allow_historical_freeze: bool = False,
) -> dict[str, Any]:
    """Strictly validate unified `FREEZE_MANIFEST.json` contract and bind runtime config."""
    freeze_path = freeze_manifest_path or (pilot_root / "FREEZE_MANIFEST.json")
    if not freeze_path.is_file():
        raise PermissionError(f"Frozen execution blocked: missing {freeze_path}")
    data = json.loads(freeze_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not data:
        raise PermissionError(f"Frozen execution blocked: empty or malformed {freeze_path}")

    for req_key in REQUIRED_FREEZE_TOP_KEYS:
        if req_key not in data or data[req_key] in (None, "", {}):
            raise PermissionError(f"Frozen execution blocked: missing or empty required {req_key!r} in {freeze_path}")
    for str_key in ("freeze_sha256", "frozen_at", "git_commit", "git_diff_sha256", "holdout_score_manifest_sha256"):
        if not isinstance(data.get(str_key), str) or not data[str_key].strip():
            raise PermissionError(f"Frozen execution blocked: invalid {str_key!r} in {freeze_path}")

    manifest_version = int(data.get("manifest_version") or 1)
    for arm_name in ("control", "candidate"):
        arm_cfg = data[arm_name]
        if not isinstance(arm_cfg, dict):
            raise PermissionError(f"Frozen execution blocked: {arm_name!r} must be a dict in {freeze_path}")
        missing_cfg = [k for k in REQUIRED_FREEZE_CONFIG_KEYS if k not in arm_cfg]
        extra_cfg = [k for k in arm_cfg if k not in ALLOWED_FREEZE_CONFIG_KEYS]
        if missing_cfg or extra_cfg:
            raise PermissionError(
                f"Frozen execution blocked: {arm_name!r} config keys mismatch "
                f"(missing={missing_cfg}, extra={extra_cfg})"
            )
        prep_m = arm_cfg["prep_mode"]
        if prep_m not in ALLOWED_FREEZE_PREP_MODES:
            raise PermissionError(f"Frozen execution blocked: invalid {arm_name}.prep_mode={prep_m!r}")
        if manifest_version >= 3 and "max_prep_workers" not in arm_cfg:
            raise PermissionError(
                f"Frozen v3 execution blocked: {arm_name!r} missing required 'max_prep_workers'"
            )
        if "max_prep_workers" in arm_cfg:
            mpw = arm_cfg["max_prep_workers"]
            if type(mpw) is not int or mpw < 1:
                raise PermissionError(
                    f"Frozen execution blocked: {arm_name}.max_prep_workers must be a positive int, got {mpw!r}"
                )
            if prep_m == "cold_overlapped" and mpw < 2:
                raise PermissionError(
                    f"Frozen execution blocked: {arm_name}.prep_mode='cold_overlapped' requires max_prep_workers >= 2, got {mpw!r}"
                )
            if prep_m in ("cold", "warm_shared_prep", "docling_surya") and mpw != 1:
                raise PermissionError(
                    f"Frozen execution blocked: {arm_name}.prep_mode={prep_m!r} requires max_prep_workers == 1, got {mpw!r}"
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
                f"Frozen v4 execution blocked: {arm_name!r} missing required 'scan_marks'"
            )
        if "scan_marks" in arm_cfg and arm_cfg["scan_marks"] not in VALID_SCAN_MARKS:
            raise PermissionError(
                f"Frozen execution blocked: invalid {arm_name}.scan_marks={arm_cfg['scan_marks']!r}"
            )
        if "scan_marks_available" in arm_cfg and type(arm_cfg["scan_marks_available"]) is not bool:
            raise PermissionError(
                f"Frozen execution blocked: invalid {arm_name}.scan_marks_available={arm_cfg['scan_marks_available']!r}"
            )
        r_mode = arm_cfg["routing_mode"]
        if r_mode not in ("auto", "article", "catalog"):
            raise PermissionError(f"Frozen execution blocked: invalid {arm_name}.routing_mode={r_mode!r}")
        allowed = arm_cfg["allowed_strategies"]
        if (
            not isinstance(allowed, list)
            or not allowed
            or not set(allowed) <= {"article", "catalog"}
        ):
            raise PermissionError(
                f"Frozen execution blocked: {arm_name}.allowed_strategies must be a non-empty subset "
                f"of ['article', 'catalog'], got {allowed!r}"
            )

    recorded = data["freeze_sha256"]
    payload = {k: v for k, v in data.items() if k != "freeze_sha256"}
    expected = hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    if recorded != expected:
        raise PermissionError(f"Frozen execution blocked: freeze_sha256 mismatch in {freeze_path}")

    files_sha = data["files_sha256"]
    if not isinstance(files_sha, dict) or not files_sha:
        raise PermissionError(f"Frozen execution blocked: missing non-empty files_sha256 in {freeze_path}")
    if manifest_version >= 3:
        for pred_key in ("predecessor_freeze_manifest", "predecessor_freeze_sha256"):
            if not isinstance(data.get(pred_key), str) or not data[pred_key].strip():
                raise PermissionError(f"Frozen v3 execution blocked: missing or empty {pred_key!r} in {freeze_path}")
        eval_files_map = data.get("eval_files_sha256")
        if not isinstance(eval_files_map, dict) or not eval_files_map:
            raise PermissionError("Frozen v3 execution blocked: missing or empty eval_files_sha256")
        for eval_rel in (*CRITICAL_EVAL_FILES, "harness.py", "historical_rescore.py"):
            if eval_rel in files_sha:
                raise PermissionError(
                    f"Frozen v3 execution blocked: eval file {eval_rel} must reside in eval_files_sha256, not runtime files_sha256"
                )
        for eval_rel in CRITICAL_EVAL_FILES:
            if eval_rel not in eval_files_map:
                raise PermissionError(f"Frozen v3 execution blocked: eval_files_sha256 missing {eval_rel}")
        for crit_pilot in CRITICAL_PILOT_FILES:
            if crit_pilot not in files_sha and f"artifacts/extractbench-pilot/{crit_pilot}" not in files_sha:
                raise PermissionError(f"Frozen v3 execution blocked: files_sha256 missing critical file {crit_pilot!r}")
        for crit_repo in (*CRITICAL_REPO_FILES, *CRITICAL_V2_REPO_FILES, *CRITICAL_V3_REPO_FILES):
            if crit_repo not in files_sha:
                raise PermissionError(f"Frozen v3 execution blocked: files_sha256 missing critical file {crit_repo!r}")
    if manifest_version >= 4:
        for crit_pilot in CRITICAL_V4_PILOT_FILES:
            if crit_pilot not in files_sha and f"artifacts/extractbench-pilot/{crit_pilot}" not in files_sha:
                raise PermissionError(f"Frozen v4 execution blocked: files_sha256 missing critical file {crit_pilot!r}")
        for crit_repo in CRITICAL_V4_REPO_FILES:
            if crit_repo not in files_sha:
                raise PermissionError(f"Frozen v4 execution blocked: files_sha256 missing critical file {crit_repo!r}")
    resolved_repo = repo_root or (PILOT_DIR.parents[1] if len(PILOT_DIR.parents) >= 2 and pilot_root.resolve() == PILOT_DIR.resolve() else None)
    git_repo = resolved_repo if (resolved_repo is not None and (resolved_repo / ".git").exists()) else None
    if not allow_historical_freeze:
        if git_repo is not None:
            actual_commit = subprocess.check_output(["git", "-C", str(git_repo), "rev-parse", "HEAD"], text=True).strip()
            if data["git_commit"] != actual_commit:
                raise PermissionError(
                    f"Frozen execution blocked: repo HEAD={actual_commit!r} != frozen git_commit={data['git_commit']!r}"
                )
            actual_diff = hashlib.sha256(
                subprocess.check_output(["git", "-C", str(git_repo), "diff"])
            ).hexdigest()
            if data["git_diff_sha256"] != actual_diff:
                raise PermissionError(
                    f"Frozen execution blocked: repo git diff SHA-256={actual_diff!r} != frozen {data['git_diff_sha256']!r}"
                )
            for critical_rel in ("infer_pilot.py", "adapter_base.py", "adapter_constraints.py", "adapter_routing.py"):
                if critical_rel not in files_sha and f"artifacts/extractbench-pilot/{critical_rel}" not in files_sha:
                    raise PermissionError(f"Frozen execution blocked: files_sha256 missing critical file {critical_rel!r}")
        for rel_path, expected_sha in files_sha.items():
            # Blind inference only validates runtime `files_sha256` (never requiring eval-only harness/rescore files).
            candidate_paths = [pilot_root / rel_path]
            if resolved_repo is not None:
                candidate_paths.append(resolved_repo / rel_path)
            target = next((p for p in candidate_paths if p.is_file()), None)
            if target is None:
                raise PermissionError(f"Frozen execution blocked: missing {rel_path}")
            if sha256_file(target) != expected_sha:
                raise PermissionError(f"Frozen execution blocked: SHA-256 mismatch on {target}")

    if "ocr_vl" in data["candidate"]:
        from paddle_result import frozen_vl_settings

        frozen_vl_settings(data["candidate"])

    bound_sources = {**data, **data["candidate"]}
    if expected_binding is not None:
        if "ocr_vl" in expected_binding:
            from paddle_result import frozen_vl_settings

            expected = dict(bound_sources, ocr_vl=expected_binding["ocr_vl"])
            if frozen_vl_settings(expected) != frozen_vl_settings(bound_sources):
                raise PermissionError("Frozen ocr_vl differs from execution")
        always_bound = (
            "model",
            "ocr_model",
            "ocr_revision",
            "adapter",
            "routing_mode",
            "max_tokens",
            "limit_seconds",
            "reserve_seconds",
            "prep_mode",
            "concurrency",
            "seed",
        )
        for key in always_bound:
            if key not in expected_binding:
                raise PermissionError(f"Frozen execution blocked: runtime missing bound key {key!r}")
            if bound_sources[key] != expected_binding[key]:
                raise PermissionError(
                    f"Frozen execution blocked: {key}={expected_binding[key]!r} disagrees with "
                    f"frozen manifest {bound_sources[key]!r}"
                )
        if "max_prep_workers" in bound_sources:
            exp_mpw = expected_binding.get("max_prep_workers", 1)
            if bound_sources["max_prep_workers"] != exp_mpw:
                raise PermissionError(
                    f"Frozen execution blocked: max_prep_workers={exp_mpw!r} disagrees with "
                    f"frozen manifest {bound_sources['max_prep_workers']!r}"
                )
        elif "max_prep_workers" in expected_binding and expected_binding["max_prep_workers"] != 1:
            raise PermissionError(
                f"Frozen execution blocked: max_prep_workers={expected_binding['max_prep_workers']!r} disagrees with "
                "frozen manifest default 1"
            )
        exp_sm = expected_binding.get("scan_marks", "off")
        frozen_sm = bound_sources.get("scan_marks", "off")
        if frozen_sm != exp_sm:
            raise PermissionError(
                f"Frozen execution blocked: scan_marks={exp_sm!r} disagrees with frozen manifest {frozen_sm!r}"
            )
        if "scan_marks_available" in bound_sources:
            exp_sma = expected_binding.get("scan_marks_available")
            if bound_sources["scan_marks_available"] != exp_sma:
                raise PermissionError(
                    f"Frozen execution blocked: scan_marks_available={exp_sma!r} disagrees with "
                    f"frozen manifest {bound_sources['scan_marks_available']!r}"
                )
        for git_key in ("git_commit", "git_diff_sha256"):
            if expected_binding.get(git_key) is not None and bound_sources[git_key] != expected_binding[git_key]:
                raise PermissionError(
                    f"Frozen execution blocked: {git_key}={expected_binding[git_key]!r} disagrees with "
                    f"frozen manifest {bound_sources[git_key]!r}"
                )
        if expected_binding.get("freeze_sha256") and bound_sources["freeze_sha256"] != expected_binding["freeze_sha256"]:
            raise PermissionError(
                f"Frozen execution blocked: freeze_sha256={expected_binding['freeze_sha256']!r} disagrees with "
                f"frozen manifest {bound_sources['freeze_sha256']!r}"
            )
        frozen_routing_mode = bound_sources["routing_mode"]
        allowed = bound_sources["allowed_strategies"]
        if frozen_routing_mode == "auto":
            runtime_strategy = expected_binding.get("strategy")
            if runtime_strategy != "auto" and runtime_strategy not in allowed:
                raise PermissionError(
                    f"Frozen execution blocked: routed strategy={runtime_strategy!r} not in allowed_strategies={allowed!r}"
                )
            exp_art = _canonical_strategy_opts("article", expected_binding.get("article_options"))
            frz_art = _canonical_strategy_opts("article", bound_sources["article_options"])
            if frz_art != exp_art:
                raise PermissionError(
                    f"Frozen execution blocked: article_options={exp_art!r} disagrees with frozen manifest {frz_art!r}"
                )
            exp_uni = _canonical_strategy_opts("catalog", expected_binding.get("unified_options"))
            frz_uni = _canonical_strategy_opts("catalog", bound_sources["unified_options"])
            if frz_uni != exp_uni:
                raise PermissionError(
                    f"Frozen execution blocked: unified_options={exp_uni!r} disagrees with frozen manifest {frz_uni!r}"
                )
        else:
            if bound_sources["strategy"] not in allowed:
                raise PermissionError(
                    f"Frozen execution blocked: candidate strategy={bound_sources['strategy']!r} not in allowed_strategies={allowed!r}"
                )
            for key in ("strategy", "article_options", "unified_options"):
                if key not in expected_binding:
                    raise PermissionError(f"Frozen execution blocked: runtime missing bound key {key!r}")
                strat_kind = "article" if key == "article_options" else ("catalog" if key == "unified_options" else None)
                exp_v = _canonical_strategy_opts(strat_kind, expected_binding[key]) if strat_kind else expected_binding[key]
                frz_v = _canonical_strategy_opts(strat_kind, bound_sources[key]) if strat_kind else bound_sources[key]
                if frz_v != exp_v:
                    raise PermissionError(
                        f"Frozen execution blocked: {key}={exp_v!r} disagrees with "
                        f"frozen manifest {frz_v!r}"
                    )
    return data


def verify_holdout_guard(
    case_id: str,
    doc_dir: Path,
    pilot_root: Path = PILOT_DIR,
    *,
    repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    frozen: bool = False,
    expected_binding: dict[str, Any] | None = None,
    allow_historical_freeze: bool = False,
) -> dict[str, Any] | None:
    """Block holdout or `--frozen` runs unless `FREEZE_MANIFEST.json` exists, validates, and matches."""
    if _is_holdout_case(case_id, doc_dir, frozen=frozen):
        if allow_historical_freeze:
            raise PermissionError("Historical freezes are for offline evaluation only, never live inference")
        return verify_freeze_manifest(
            pilot_root,
            repo_root=repo_root,
            freeze_manifest_path=freeze_manifest_path,
            expected_binding=expected_binding,
        )
    return None


def _load_prep_metadata(parse_dir: Path) -> dict[str, Any]:
    """Read prep metadata from `time.json` or `run.json` (`pre`); fail loudly if absent."""
    time_path = parse_dir / "time.json"
    if time_path.is_file():
        pre = json.loads(time_path.read_text(encoding="utf-8"))
    else:
        pre = None
        for candidate in (parse_dir / "run.json", parse_dir.parent / "run.json"):
            if candidate.is_file():
                run_data = json.loads(candidate.read_text(encoding="utf-8"))
                if isinstance(run_data, dict) and isinstance(run_data.get("pre"), dict):
                    pre = run_data["pre"]
                    break
        if pre is None:
            raise FileNotFoundError(
                f"Missing prep metadata in {parse_dir}: neither time.json nor run.json['pre'] exists"
            )
    seconds = pre.get("seconds") if isinstance(pre, dict) else None
    if type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds < 0:
        raise ValueError(f"Invalid prep seconds in {parse_dir}: {pre!r}")
    if "incompletePages" not in pre or not isinstance(pre["incompletePages"], list):
        raise ValueError(f"Invalid incompletePages in prep metadata for {parse_dir}: {pre!r}")
    return pre


def _partial_prep_details(
    result_dir: Path,
    *,
    debug_dir: Path | None = None,
) -> tuple[list[int], int | None, dict[str, Any] | None, Any]:
    """Inspect written partial `result` and optional `ocr_debug/report.json` after failed `ocr.run`."""
    repair_info: Any = None
    if debug_dir is not None and (debug_dir / "report.json").is_file():
        with suppress(OSError, ValueError, AttributeError):
            rep = json.loads((debug_dir / "report.json").read_text(encoding="utf-8"))
            if isinstance(rep, dict):
                header = rep.get("header") if isinstance(rep.get("header"), dict) else rep
                repair_info = header.get("pages_tree_repair")
    try:
        partial_loaded = load_result(result_dir, require_complete=False)
        return (
            sorted(p for p, pr in partial_loaded.pages.items() if not pr.complete),
            partial_loaded.manifest.page_count,
            partial_loaded.manifest.tokens,
            repair_info,
        )
    except (ResultError, OSError):
        tokens_map = None
        page_count = None
        manifest_path = result_dir / "result.json"
        if manifest_path.is_file():
            with suppress(OSError, ValueError, AttributeError):
                m_data = json.loads(manifest_path.read_text(encoding="utf-8"))
                if isinstance(m_data, dict):
                    tokens_map = m_data.get("tokens")
                    page_count = m_data.get("page_count")
        pages_dir = result_dir / "pages"
        if not pages_dir.is_dir():
            return [], page_count, tokens_map, repair_info
        incomplete: list[int] = []
        total = 0
        for p_file in sorted(pages_dir.glob("*.json")):
            total += 1
            with suppress(OSError, ValueError, AttributeError):
                data = json.loads(p_file.read_text(encoding="utf-8"))
                if not data.get("complete", False):
                    incomplete.append(int(p_file.stem))
        return sorted(incomplete), (page_count or total or None), tokens_map, repair_info


_SHA256_HEX_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_GIT_SHA40_RE = re.compile(r"^[0-9a-fA-F]{40}$")
_PLACEHOLDER_VERSION_VALUES = frozenset((
    "openai-compatible",
    "unknown",
    "none",
    "null",
    "n/a",
    "na",
    "latest",
))
_PLACEHOLDER_REVISIONS = frozenset((
    "main",
    "master",
    "latest",
    "head",
    "unknown",
    "default",
    "none",
    "null",
    "n/a",
))
_PLACEHOLDER_REV_SUFFIXES = ("@main", "@master", "@latest", "@head", "@unknown", "-unknown")
_PADDLE_DEFAULT_DPI = 250
_PADDLE_WEIGHT_SUFFIXES = (".pdiparams", ".onnx", ".safetensors", ".bin", ".pt", ".pth")
_PADDLE_VL_MODES = frozenset(("layout", "layout-spotting", "spotting"))
_RAPIDOCR_PKG_KEYS = frozenset(("rapidocr", "rapidocr_onnxruntime", "rapidocr-onnxruntime"))
_RAPIDOCR_RUNTIME_KEYS = frozenset((
    "onnxruntime",
    "onnxruntime-gpu",
    "onnxruntime_gpu",
    "onnxruntime-directml",
    "openvino",
    "paddlepaddle",
    "paddlepaddle-gpu",
    "paddlepaddle_gpu",
    "torch",
))
_PADDLE_OCR_PKG_KEYS = frozenset(("paddleocr", "paddlex"))
_PADDLE_RUNTIME_KEYS = frozenset((
    "paddlepaddle",
    "paddlepaddle-gpu",
    "paddlepaddle_gpu",
    "paddlepaddle-cpu",
    "paddlepaddle_cpu",
    "paddle",
))
_PADDLE_VL_RUNTIME_KEYS = frozenset(("vllm", "vllm_image", "vllm_server", "paddleocr", "transformers"))


def _require_nonempty_str(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Parse recipe requires non-empty string {label}, got {value!r}")
    return value.strip()


def _is_placeholder_revision(rev: str) -> bool:
    low = rev.strip().lower()
    if not low or low in _PLACEHOLDER_REVISIONS:
        return True
    return low.endswith(_PLACEHOLDER_REV_SUFFIXES)


def _validate_versions_map(
    versions: Any,
    *,
    transcriber: str,
    required_any_groups: Sequence[tuple[str, frozenset[str]]],
) -> None:
    if not isinstance(versions, dict) or not versions:
        raise ValueError(f"{transcriber} recipe requires non-empty 'versions' dict, got {versions!r}")
    for pkg, ver in versions.items():
        if not isinstance(pkg, str) or not pkg.strip():
            raise ValueError(f"{transcriber} recipe has invalid version key {pkg!r}")
        if not isinstance(ver, str) or not ver.strip():
            raise ValueError(f"{transcriber} recipe version for {pkg!r} must be a non-empty string, got {ver!r}")
        if ver.strip().lower() in _PLACEHOLDER_VERSION_VALUES:
            raise ValueError(
                f"{transcriber} recipe version for {pkg!r} is a placeholder ({ver!r}); real runtime version required"
            )
    lowered_keys = {k.strip().lower() for k in versions}
    for group_name, candidates in required_any_groups:
        if not (lowered_keys & candidates):
            raise ValueError(
                f"{transcriber} recipe 'versions' missing required {group_name} key "
                f"(expected one of {sorted(candidates)}, got {sorted(versions.keys())})"
            )


def _validate_sha256_map(hashes: Any, *, field_name: str, transcriber: str) -> int:
    if not isinstance(hashes, dict):
        raise TypeError(f"{transcriber} recipe '{field_name}' must be a dict, got {type(hashes).__name__}")
    for key, digest in hashes.items():
        if not isinstance(key, str) or not key.strip():
            raise ValueError(f"{transcriber} recipe '{field_name}' has invalid key {key!r}")
        if not isinstance(digest, str) or not _SHA256_HEX_RE.fullmatch(digest):
            raise ValueError(
                f"{transcriber} recipe '{field_name}[{key!r}]' must be a 64-hex SHA-256 digest, got {digest!r}"
            )
    return len(hashes)


def _validate_recipe_ocr(
    recipe: dict[str, Any],
    *,
    ocr_model: str,
    ocr_revision: str,
    expected_dpi: int | None = None,
) -> None:
    """Strictly fail-closed validation of parse recipe transcriber, DPI, model identity, versions, and provenance."""
    if not isinstance(recipe, dict):
        raise TypeError(f"Parse recipe must be a dict, got {type(recipe).__name__}")
    transcriber = recipe.get("transcriber")
    if not isinstance(transcriber, str) or not transcriber.strip():
        raise ValueError(f"Parse recipe missing required 'transcriber': {transcriber!r}")

    model_id = ocr_model.rstrip("/").rsplit("/", 1)[-1]
    if model_id == "PP-StructureV3" and transcriber != "pp_structurev3":
        raise ValueError("PP-StructureV3 requires a pp_structurev3 parse")
    if model_id.startswith("PaddleOCR-VL") and transcriber != "paddleocr_vl":
        raise ValueError("PaddleOCR-VL requires a paddleocr_vl parse")

    if transcriber == "native":
        if recipe.get("model") is not None:
            raise ValueError(f"native recipe expected model=None, got {recipe.get('model')!r}")
        return

    if transcriber in ("surya", "hybrid", "vlm"):
        if transcriber == "vlm":
            _require_nonempty_str(recipe.get("model"), "vlm.model")
            _require_nonempty_str(recipe.get("repo"), "vlm.repo")
        if ocr_model and recipe.get("repo") != ocr_model and recipe.get("model") != ocr_model:
            raise ValueError(
                f"ocr_model mismatch: parse recipe has repo={recipe.get('repo')!r} "
                f"model={recipe.get('model')!r}, expected {ocr_model!r}"
            )
        if ocr_revision and (recipe.get("ocr_revision") or "") != ocr_revision:
            raise ValueError(
                f"ocr_revision mismatch: parse recipe has {recipe.get('ocr_revision')!r}, expected {ocr_revision!r}"
            )
        return

    if transcriber not in ("rapidocr", "pp_structurev3", "paddleocr_vl"):
        raise ValueError(f"Unsupported parse recipe transcriber: {transcriber!r}")

    # Common strict validation for RapidOCR and PaddleOCR 3.x arms.
    dpi = recipe.get("dpi")
    if type(dpi) is not int or dpi <= 0:
        raise ValueError(f"{transcriber} recipe requires positive integer 'dpi', got {dpi!r}")
    if "crop_dpi" in recipe and recipe["crop_dpi"] is not None:
        crop_dpi = recipe["crop_dpi"]
        if type(crop_dpi) is not int or crop_dpi != dpi:
            raise ValueError(
                f"{transcriber} recipe 'crop_dpi' ({crop_dpi!r}) must equal integer 'dpi' ({dpi!r})"
            )
    pinned_dpi = expected_dpi if expected_dpi is not None else (
        _PADDLE_DEFAULT_DPI if transcriber in ("pp_structurev3", "paddleocr_vl") else None
    )
    if pinned_dpi is not None and dpi != pinned_dpi:
        raise ValueError(f"{transcriber} recipe dpi={dpi!r} does not match expected dpi={pinned_dpi!r}")

    if recipe.get("page_source") != "pdf":
        raise ValueError(
            f"{transcriber} recipe requires page_source='pdf', got {recipe.get('page_source')!r}"
        )

    model_name = _require_nonempty_str(recipe.get("model"), f"{transcriber}.model")
    repo_val = recipe.get("repo")
    if transcriber in ("pp_structurev3", "paddleocr_vl"):
        repo_name = _require_nonempty_str(repo_val, f"{transcriber}.repo")
        if recipe.get("result_version") != 5:
            raise ValueError(
                f"{transcriber} recipe requires result_version=5, got {recipe.get('result_version')!r}"
            )
        for field in ("config", "models"):
            if not isinstance(recipe.get(field), dict) or not recipe[field]:
                raise ValueError(f"{transcriber} recipe requires non-empty {field!r} dict")
        if recipe["config"].get("dpi", dpi) != dpi:
            raise ValueError(f"{transcriber} recipe config.dpi disagrees with dpi")
        text_rules = recipe.get("text_rules")
        if type(text_rules) is not int or text_rules < 1:
            raise ValueError(f"{transcriber} recipe requires positive integer 'text_rules', got {text_rules!r}")
    else:
        repo_name = _require_nonempty_str(repo_val, f"{transcriber}.repo") if repo_val is not None else None

    if ocr_model:
        candidates = {model_name}
        if repo_name:
            candidates.add(repo_name)
        if ocr_model not in candidates:
            raise ValueError(
                f"ocr_model mismatch for {transcriber}: parse recipe has repo={repo_val!r} "
                f"model={model_name!r}, expected {ocr_model!r}"
            )

    if transcriber == "rapidocr":
        _validate_versions_map(
            recipe.get("versions"),
            transcriber=transcriber,
            required_any_groups=(
                ("RapidOCR package", _RAPIDOCR_PKG_KEYS),
                ("inference runtime", _RAPIDOCR_RUNTIME_KEYS),
            ),
        )
    elif transcriber == "pp_structurev3":
        if model_name != "PP-StructureV3" or repo_name != "PaddlePaddle/PP-StructureV3":
            raise ValueError("Invalid PP-StructureV3 model or repo")
        if recipe.get("cut") != "none":
            raise ValueError("pp_structurev3 recipe requires cut='none'")
        _require_nonempty_str(recipe.get("layout_model"), "pp_structurev3.layout_model")
        _validate_versions_map(
            recipe.get("versions"),
            transcriber=transcriber,
            required_any_groups=(
                ("PaddleOCR/PaddleX package", _PADDLE_OCR_PKG_KEYS),
                ("PaddlePaddle runtime", _PADDLE_RUNTIME_KEYS),
            ),
        )
    elif transcriber == "paddleocr_vl":
        if model_name != repo_name.rstrip("/").rsplit("/", 1)[-1]:
            raise ValueError("PaddleOCR-VL model disagrees with repo")
        vl_mode = recipe["config"].get("mode")
        if vl_mode not in _PADDLE_VL_MODES:
            raise ValueError(
                f"paddleocr_vl recipe config.mode must be one of {sorted(_PADDLE_VL_MODES)}, got {vl_mode!r}"
            )
        cut_val = recipe.get("cut")
        if vl_mode == "spotting":
            if cut_val != "none":
                raise ValueError(f"paddleocr_vl spotting mode requires cut='none', got {cut_val!r}")
        else:
            if cut_val != "pp_doclayout":
                raise ValueError(f"paddleocr_vl {vl_mode!r} mode requires cut='pp_doclayout', got {cut_val!r}")
            _require_nonempty_str(recipe.get("layout_model"), "paddleocr_vl.layout_model")
        _validate_versions_map(
            recipe.get("versions"),
            transcriber=transcriber,
            required_any_groups=(("VLM serving/runtime", _PADDLE_VL_RUNTIME_KEYS),),
        )

    model_hashes_map: dict[str, str] = {}
    hash_count = 0
    if "model_hashes" in recipe:
        hash_count += _validate_sha256_map(recipe["model_hashes"], field_name="model_hashes", transcriber=transcriber)
        model_hashes_map = recipe["model_hashes"]
    elif transcriber in ("pp_structurev3", "paddleocr_vl"):
        raise ValueError(f"{transcriber} recipe requires 'model_hashes' dict")
    if transcriber == "rapidocr" and "weights_sha256" in recipe and recipe["weights_sha256"] is not None:
        hash_count += _validate_sha256_map(
            recipe["weights_sha256"], field_name="weights_sha256", transcriber=transcriber
        )

    recipe_rev_raw = recipe.get("ocr_revision")
    recipe_rev = ""
    if recipe_rev_raw is not None:
        recipe_rev = _require_nonempty_str(recipe_rev_raw, f"{transcriber}.ocr_revision")
        if _is_placeholder_revision(recipe_rev):
            raise ValueError(
                f"{transcriber} recipe 'ocr_revision' is a mutable/placeholder reference ({recipe_rev!r}); "
                "pin an immutable revision or commit SHA"
            )
    if ocr_revision and recipe_rev != ocr_revision:
        raise ValueError(
            f"ocr_revision mismatch for {transcriber}: parse recipe has {recipe_rev_raw!r}, expected {ocr_revision!r}"
        )

    if transcriber == "pp_structurev3":
        if not any(k.lower().endswith(_PADDLE_WEIGHT_SUFFIXES) for k in model_hashes_map):
            raise ValueError(
                "pp_structurev3 recipe requires non-empty 'model_hashes' (SHA-256 weight digests); "
                "pseudo-repo ID without model hashes is rejected"
            )
    elif transcriber == "paddleocr_vl":
        vlm = recipe["models"].get("vlm")
        if not isinstance(vlm, dict) or vlm.get("model_id") != repo_name:
            raise ValueError("paddleocr_vl recipe models.vlm.model_id disagrees with repo")
        roots = (vlm.get("root", repo_name), recipe["versions"].get("vllm_model_root", repo_name))
        if any(not isinstance(root, str) or root.rstrip("/") != repo_name.rstrip("/") for root in roots):
            raise ValueError("paddleocr_vl served model root disagrees with repo")
        if vlm.get("revision", recipe.get("ocr_revision")) != recipe.get("ocr_revision"):
            raise ValueError("paddleocr_vl model revision disagrees with ocr_revision")
        has_vlm_hashes = any(
            k.startswith("vlm/") and k.lower().endswith(_PADDLE_WEIGHT_SUFFIXES) for k in model_hashes_map
        )
        has_pinned_sha = bool(recipe_rev and _GIT_SHA40_RE.fullmatch(recipe_rev))
        if not has_pinned_sha and not has_vlm_hashes:
            raise ValueError(
                "paddleocr_vl recipe requires a pinned 40-hex HF commit SHA 'ocr_revision' or "
                "local 'vlm/*' weight hashes in 'model_hashes' (layout-only digests or mutable refs are rejected)"
            )
    elif hash_count == 0 and not recipe_rev:
        raise ValueError(
            f"{transcriber} recipe requires provenance: non-empty 'model_hashes' (SHA-256) or non-empty 'ocr_revision'"
        )


def _check_frozen_prep(recipe: dict[str, Any], manifest: dict[str, Any]) -> None:
    """Bind the settings observed in a precomputed result before any extraction call."""
    candidate = manifest["candidate"]
    is_vl = recipe["transcriber"] == "paddleocr_vl"
    if "ocr_vl" in candidate and not is_vl:
        raise PermissionError("Frozen ocr_vl requires PaddleOCR-VL")
    if "ocr_mode" in candidate and not is_vl:
        raise PermissionError("Frozen ocr_mode requires PaddleOCR-VL")
    if not is_vl and recipe["transcriber"] != "pp_structurev3":
        if "ocr_dpi" in candidate:
            raise PermissionError("Frozen ocr_dpi requires a Paddle result")
        return
    if int(manifest.get("manifest_version") or 1) < 4:
        raise PermissionError("Frozen Paddle inference requires manifest_version >= 4")
    if not candidate["ocr_model"] or not candidate["ocr_revision"]:
        raise PermissionError("Frozen Paddle inference requires ocr_model and ocr_revision")
    if candidate.get("ocr_dpi", _PADDLE_DEFAULT_DPI) != recipe["dpi"]:
        raise PermissionError("Frozen ocr_dpi disagrees with Paddle parse recipe")
    if is_vl and candidate.get("ocr_mode", "layout") != recipe["config"]["mode"]:
        raise PermissionError("Frozen ocr_mode disagrees with PaddleOCR-VL parse recipe")
    if is_vl:
        from paddle_result import matches_vl_settings, vl_settings

        if not matches_vl_settings(candidate, vl_settings(recipe)):
            raise PermissionError("Frozen ocr_vl settings disagree with PaddleOCR-VL parse recipe")


def _run_fresh_prep(
    *,
    input_pdf: Path,
    work_dir: Path,
    ocr_url: str,
    ocr_model: str = DEFAULT_OCR_MODEL,
    ocr_revision: str = "",
    doc_deadline: float | None = None,
) -> tuple[dict[str, Any], Any, str]:
    """Run M2's full product preparation path (`ocr.resolve` + `ocr.run` with `ocr_fallback`)."""
    if doc_deadline is not None and time.monotonic() >= doc_deadline:
        raise TimeoutError("document_timeout_during_prep")
    env_rev = os.environ.get("KEI_OCR_REVISION")
    if ocr_revision and env_rev is not None and env_rev != ocr_revision:
        raise ValueError(f"KEI_OCR_REVISION={env_rev!r} disagrees with expected ocr_revision={ocr_revision!r}")
    work_dir.mkdir(parents=True, exist_ok=True)
    blind_pdf = work_dir / "input.pdf"
    shutil.copyfile(input_pdf, blind_pdf)
    pdf_sha = sha256_file(blind_pdf)
    result_dir = work_dir / "result"
    debug_dir = work_dir / "ocr_debug"

    t0 = time.monotonic()
    escalation_ts: float | None = None

    def _on_event(_ev: Any) -> None:
        if doc_deadline is not None and time.monotonic() >= doc_deadline:
            raise TimeoutError("document_timeout_during_prep")

    def _on_escalate(_escalated: Any) -> None:
        nonlocal escalation_ts
        escalation_ts = time.monotonic()
        if doc_deadline is not None and escalation_ts >= doc_deadline:
            raise TimeoutError("document_timeout_during_prep")

    params = RunParams(
        pdf=blind_pdf,
        model="surya",
        url=ocr_url,
        result_dir=result_dir,
        debug_dir=debug_dir,
        source_name="input.pdf",
    )
    execution = ocr.resolve(params)
    ocr_fallback = ocr.OcrFallback(model="surya", url=ocr_url, crop_dpi=250, probe=_on_escalate)
    try:
        ocr.run(execution, emit=_on_event, ocr_fallback=ocr_fallback)
        loaded = load_result(result_dir, require_complete=True)
        if loaded.manifest.recipe.get("source_sha256") != pdf_sha:
            raise ValueError("source_sha256 mismatch between input.pdf and fresh parse result")
        _validate_recipe_ocr(loaded.manifest.recipe, ocr_model=ocr_model, ocr_revision=ocr_revision)
    except Exception as exc:
        inc, p_cnt, tok_map, rep_info = _partial_prep_details(result_dir, debug_dir=debug_dir)
        t_end = time.monotonic()
        exc._pilot_pre = {
            "seconds": round(t_end - t0, 4),
            "incompletePages": inc,
            "pages": p_cnt,
            "tokens": tok_map or {},
            "attempt_1_seconds": round((escalation_ts - t0) if escalation_ts is not None else (t_end - t0), 4),
            "attempt_2_seconds": round(t_end - escalation_ts, 4) if escalation_ts is not None else 0.0,
            "pages_tree_repair": rep_info,
        }
        raise
    t_end = time.monotonic()
    _, _, _, rep_info = _partial_prep_details(result_dir, debug_dir=debug_dir)
    prep_seconds = round(t_end - t0, 4)
    incomplete_pages = sorted(p for p, pr in loaded.pages.items() if not pr.complete)
    pre = {
        "seconds": prep_seconds,
        "transcriber": loaded.manifest.recipe.get("transcriber"),
        "pages": loaded.manifest.page_count,
        "incompletePages": incomplete_pages,
        "status": loaded.manifest.status,
        "tokens": loaded.manifest.tokens,
        "attempt_1_seconds": round((escalation_ts - t0) if escalation_ts is not None else (t_end - t0), 4),
        "attempt_2_seconds": round(t_end - escalation_ts, 4) if escalation_ts is not None else 0.0,
        "pages_tree_repair": rep_info,
    }
    return pre, loaded, pdf_sha


def _load_adapter(adapter_name: str = "constraints"):
    if adapter_name == "constraints":
        import adapter_constraints as adapter
        return adapter
    if adapter_name == "base":
        import adapter_base as adapter
        return adapter
    if adapter_name == "routing":
        import adapter_routing as adapter
        return adapter
    raise ValueError(f"Unknown pilot adapter: {adapter_name!r}")


def _namespace_meta_collision(name: str, used_names: set[str]) -> str:
    candidate = f"__free_meta__{name}"
    if candidate not in used_names:
        return candidate
    idx = 2
    while f"__free_meta_{idx}__{name}" in used_names:
        idx += 1
    return f"__free_meta_{idx}__{name}"


def _prepare_for_strategy(
    *,
    adapter_name: str,
    adapter: Any,
    raw_schema: dict[str, Any],
    evidence: Any,
    strategy_mode: str,
) -> tuple[dict[str, Any], str | None, str]:
    """Prepare schema and select strategy using parsed `evidence`, strictly preserving `allow_lift` & collision rules."""
    if strategy_mode == "auto":
        if adapter_name == "routing":
            prepared_schema, collection = adapter.prepare(raw_schema, evidence)
            strategy = "catalog" if collection else "article"
            return prepared_schema, collection, strategy
        prepared_schema, collection = adapter.prepare(raw_schema)
        strategy = "catalog" if collection else "article"
        return prepared_schema, collection, strategy

    if strategy_mode == "article":
        if adapter_name == "base":
            # Respect --adapter base strictly while never forwarding a lifted records schema into Article!
            prepared_schema, lifted_collection = adapter.prepare(raw_schema)
            if lifted_collection is not None:
                from uuid import NAMESPACE_URL, uuid5
                prepared_schema = {
                    "recordDescription": prepared_schema["recordDescription"],
                    "recordScope": "document",
                    "schemaNodes": [{
                        "id": str(uuid5(NAMESPACE_URL, json.dumps((lifted_collection,)))),
                        "name": lifted_collection,
                        "type": "array",
                        "children": prepared_schema["schemaNodes"],
                    }],
                }
            prepared_schema["recordScope"] = "document"
            return prepared_schema, None, "article"
        if adapter_name == "routing":
            prepared_schema, _ = adapter.prepare(raw_schema, evidence, allow_lift=False)
            prepared_schema["recordScope"] = "document"
            return prepared_schema, None, "article"
        import adapter_constraints
        prepared_schema, _ = adapter_constraints.prepare(raw_schema, allow_lift=False)
        prepared_schema["recordScope"] = "document"
        return prepared_schema, None, "article"

    if strategy_mode == "catalog":
        if adapter_name == "routing":
            prepared_schema, collection = adapter.prepare(raw_schema, evidence)
        else:
            prepared_schema, collection = adapter.prepare(raw_schema)
        if collection is None:
            arr_nodes = [n for n in prepared_schema["schemaNodes"] if n["type"] == "array" and n.get("children")]
            if len(arr_nodes) != 1:
                raise ValueError("Catalog strategy requires exactly one array-of-objects property")
            arr = arr_nodes[0]
            collection = arr["name"]
            row_nodes = list(arr["children"])
            used_names = {n["name"] for n in row_nodes}
            meta_nodes = []
            for n in prepared_schema["schemaNodes"]:
                if n["name"] == collection:
                    continue
                m = {**n, "valueSource": "document"}
                if m["name"] in used_names:
                    orig = m["name"]
                    m["name"] = _namespace_meta_collision(orig, used_names)
                    existing_desc = m.get("description", "")
                    prefix = f"Document-level {orig}"
                    m["description"] = f"{prefix}: {existing_desc}" if existing_desc else prefix
                used_names.add(m["name"])
                meta_nodes.append(m)
            prepared_schema = {
                "recordDescription": prepared_schema["recordDescription"],
                "recordScope": "records",
                "schemaNodes": [*meta_nodes, *row_nodes],
            }
        prepared_schema["recordScope"] = "records"
        return prepared_schema, collection, "catalog"

    raise ValueError(f"Unsupported strategy_mode: {strategy_mode!r}")


def _write_run_json(dest_dir: Path, info: dict[str, Any]) -> None:
    tmp_path = dest_dir / "run.tmp"
    tmp_path.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp_path.replace(dest_dir / "run.json")


def _is_holdout_case(case_id: str, doc_dir: Path, *, frozen: bool = False) -> bool:
    resolved_parts = tuple(part.lower() for part in doc_dir.resolve().parts)
    raw_parts = tuple(part.lower() for part in doc_dir.parts)
    lowered_case = case_id.lower()
    return bool(
        frozen
        or "holdout" in resolved_parts
        or "holdout" in raw_parts
        or "holdout" in lowered_case
        or "_hold_" in lowered_case
    )


def _build_startup_binding(
    *,
    model: str,
    ocr_model: str,
    ocr_revision: str,
    strategy_mode: str,
    adapter_name: str,
    article_options: dict[str, Any] | None,
    row_blocks: str | None,
    limit_seconds: float,
    reserve_seconds: float | None,
    prep_mode: str,
    max_prep_workers: int,
    chunks: int,
    seed: int,
    scan_marks: str = "off",
    scan_marks_available: bool | None = None,
    freeze_binding: dict[str, Any] | None = None,
) -> tuple[int, dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any]]:
    if strategy_mode == "auto" and adapter_name == "constraints":
        raise ValueError("strategy='auto' requires adapter='routing' (or specify strategy='article'/'catalog' explicitly)")
    reply_budget = (article_options or {}).get("reply_budget")
    reply_cap = EXPANDED_REPLY_CAP if reply_budget == "context" else BASELINE_REPLY_CAP

    req_art_payload = dict(article_options or {})
    if row_blocks is not None:
        req_art_payload["row_blocks"] = row_blocks
    requested_article_dumped = (
        run.Options.model_validate({"strategy": "article", "article": req_art_payload}).dumped()["article"]
        if strategy_mode in ("auto", "article")
        else {}
    )
    req_uni_payload = run.historical_options("catalog")["unified"]
    if row_blocks is not None:
        req_uni_payload["row_blocks"] = row_blocks
    requested_unified_dumped = (
        run.Options.model_validate({"strategy": "catalog", "unified": req_uni_payload}).dumped()["unified"]
        if strategy_mode in ("auto", "catalog")
        else {}
    )

    if freeze_binding and freeze_binding.keys() - {"git_commit", "git_diff_sha256", "freeze_sha256"}:
        raise ValueError("freeze_binding may only supply provenance, never executed settings")
    base_binding: dict[str, Any] = {
        "model": model,
        "ocr_model": ocr_model,
        "ocr_revision": ocr_revision,
        "routing_mode": strategy_mode,
        "adapter": adapter_name,
        "max_tokens": reply_cap,
        "limit_seconds": limit_seconds,
        "reserve_seconds": float(reserve_seconds) if reserve_seconds is not None else None,
        "prep_mode": prep_mode,
        "max_prep_workers": int(max_prep_workers),
        "concurrency": chunks,
        "seed": seed,
        "scan_marks": scan_marks,
        **({"scan_marks_available": scan_marks_available} if scan_marks_available is not None else {}),
        **(freeze_binding or {}),
    }
    startup_binding: dict[str, Any] = {
        **base_binding,
        "strategy": strategy_mode,
        "article_options": requested_article_dumped,
        "unified_options": requested_unified_dumped,
    }
    return reply_cap, requested_article_dumped, requested_unified_dumped, base_binding, startup_binding


def _check_compatible(context, frozen):
    if context is None:
        return
    if frozen:
        raise PermissionError("Frozen execution blocked: the manifest requires the original tokenizer")
    if type(context) is not int or context <= COMPATIBLE_FRAMING:
        raise ValueError(f"--compatible-context-tokens must exceed {COMPATIBLE_FRAMING}")


def run_case(
    *,
    case_id: str,
    doc_dir: Path,
    dest_dir: Path,
    parse_dir: Path | None = None,
    run_prep: bool = False,
    server: str = DEFAULT_SERVER,
    ocr_url: str = DEFAULT_OCR_URL,
    model: str = DEFAULT_MODEL,
    ocr_model: str = DEFAULT_OCR_MODEL,
    ocr_revision: str = "",
    limit_seconds: float = DEFAULT_LIMIT_SECONDS,
    reserve_seconds: float | None = None,
    article_options: dict[str, Any] | None = None,
    row_blocks: str | None = None,
    adapter_name: str = "routing",
    strategy_override: str | None = None,
    chunks: int = 1,
    seed: int = 0,
    frozen: bool = False,
    freeze_binding: dict[str, Any] | None = None,
    pilot_root: Path = PILOT_DIR,
    repo_root: Path | None = None,
    freeze_manifest_path: Path | None = None,
    allow_historical_freeze: bool = False,
    chat_factory=None,
    counter_factory=None,
    compatible_context_tokens: int | None = None,
    precomputed_prep: tuple[dict[str, Any], Any, str] | BaseException | None = None,
    cache_mode_override: str | None = None,
    prep_submitted_at: float | None = None,
    prep_finished_at: float | None = None,
    prep_started_iso: str | None = None,
    max_prep_workers: int = 1,
    scan_marks: str = "off",
    expected_ocr_dpi: int | None = None,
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
    # #26: Refuse to reuse or overwrite an existing non-empty per-doc output directory.
    # When `precomputed_prep` is supplied by `run_batch_cases`, `dest_dir / "work"` was created by prep.
    if dest_dir.exists():
        existing = {entry.name for entry in dest_dir.iterdir()}
        disallowed = existing - ({"work"} if precomputed_prep is not None else set())
        if disallowed:
            raise FileExistsError(f"Output directory {dest_dir} is non-empty; refuse to overwrite/reuse stale outputs")

    strategy_mode = strategy_override or "auto"
    reply_budget = (article_options or {}).get("reply_budget")
    is_holdout_or_frozen = _is_holdout_case(case_id, doc_dir, frozen=frozen)
    _check_compatible(compatible_context_tokens, is_holdout_or_frozen)
    if is_holdout_or_frozen and cache_mode_override == "warm_docling":
        raise PermissionError("Frozen execution blocked: warm_docling is forbidden in frozen mode")
    use_fresh_prep = run_prep or parse_dir is None or precomputed_prep is not None
    prep_mode = (
        "cold_overlapped"
        if (use_fresh_prep and cache_mode_override == "cold_overlapped")
        else ("cold" if use_fresh_prep else "warm_shared_prep")
    )
    reported_cache_mode = (cache_mode_override or prep_mode) if use_fresh_prep else prep_mode

    reply_cap, requested_article_dumped, requested_unified_dumped, base_binding, startup_binding = _build_startup_binding(
        model=model,
        ocr_model=ocr_model,
        ocr_revision=ocr_revision,
        strategy_mode=strategy_mode,
        adapter_name=adapter_name,
        article_options=article_options,
        row_blocks=row_blocks,
        limit_seconds=limit_seconds,
        reserve_seconds=reserve_seconds,
        prep_mode=prep_mode,
        max_prep_workers=max_prep_workers,
        chunks=chunks,
        seed=seed,
        scan_marks=scan_marks,
        scan_marks_available=scan_marks_available,
        freeze_binding=freeze_binding,
    )
    freeze_verified = False
    freeze_sha256: str | None = None
    verified_manifest = None
    if is_holdout_or_frozen:
        # Validate FREEZE_MANIFEST.json strictly BEFORE OCR/preparation or reading document bytes!
        verified_manifest = verify_holdout_guard(
            case_id,
            doc_dir,
            pilot_root=pilot_root,
            frozen=frozen,
            expected_binding=startup_binding,
            repo_root=repo_root,
            freeze_manifest_path=freeze_manifest_path,
            allow_historical_freeze=allow_historical_freeze,
        )
        freeze_verified = verified_manifest is not None
        freeze_sha256 = verified_manifest.get("freeze_sha256") if verified_manifest is not None else None

    input_pdf = doc_dir / "input.pdf"
    schema_path = doc_dir / "schema.json"
    if not input_pdf.is_file() or not schema_path.is_file():
        raise FileNotFoundError(f"Missing input.pdf or schema.json in {doc_dir}")

    raw_schema_bytes = schema_path.read_bytes()
    raw_schema = json.loads(raw_schema_bytes.decode("utf-8"))
    schema_file_sha256 = hashlib.sha256(raw_schema_bytes).hexdigest()
    canonical_schema_sha256 = hashlib.sha256(
        json.dumps(raw_schema, separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()

    dest_dir.mkdir(parents=True, exist_ok=True)
    if prep_submitted_at is not None:
        doc_start = float(prep_submitted_at)
        started_at_iso = prep_started_iso or datetime.now(UTC).isoformat()
    else:
        doc_start = time.monotonic()
        started_at_iso = datetime.now(UTC).isoformat()
    doc_deadline = doc_start + limit_seconds

    info: dict[str, Any] = {
        "case": case_id,
        "source_name": "input.pdf",
        "pdf_sha256": sha256_file(input_pdf),
        "schema_sha256": canonical_schema_sha256,
        "schema_canonical_sha256": canonical_schema_sha256,
        "schema_file_sha256": schema_file_sha256,
        "adapter": adapter_name,
        "routing_mode": strategy_mode,
        "model": model,
        "ocr_model": ocr_model,
        "ocr_revision": ocr_revision,
        "max_tokens": reply_cap,
        "limit_seconds": limit_seconds,
        "reserve_seconds": float(reserve_seconds) if reserve_seconds is not None else None,
        "concurrency": chunks,
        "seed": seed,
        "scan_marks": scan_marks,
        "scan_marks_available": scan_marks_available,
        "cache_mode": reported_cache_mode,
        "max_prep_workers": int(max_prep_workers),
        "resumed": False,
        "freeze_verified": freeze_verified,
        "freeze_sha256": freeze_sha256,
        "pages_tree_repair": None,
        "observed_max_request_max_tokens": None,
        "observed_max_completion_tokens": None,
        "http_timeout_mode": f"capped_{int(EXTRACT_TIMEOUT)}s_within_remaining_wall",
        "started_at": started_at_iso,
        "calls": [],
    }

    if limit_seconds <= 0.0:
        now = time.monotonic()
        prep_wait_seconds = max(0.0, now - prep_finished_at) if prep_finished_at is not None else 0.0
        prep_elapsed = (
            round(max(0.0, prep_finished_at - prep_submitted_at), 4)
            if (prep_submitted_at is not None and prep_finished_at is not None)
            else 0.0
        )
        charged_prep_seconds = max(0.0, now - doc_start)
        info["pre"] = {"seconds": prep_elapsed, "incompletePages": [], "pages": None, "tokens": {}}
        info["prep_seconds"] = prep_elapsed
        info["prep_wait_seconds"] = round(prep_wait_seconds, 4)
        info["charged_prep_seconds"] = round(charged_prep_seconds, 4)
        info["status"] = "timeout"
        info["error"] = "TimeoutError: limit_seconds <= 0 before preparation"
        info["inference"] = 0.0
        info["inference_seconds"] = 0.0
        info["tokenize_seconds"] = 0.0
        info["recompose_seconds"] = 0.0
        info["llm_seconds"] = 0.0
        info["llm_call_seconds_sum"] = 0.0
        info["llm_wall_seconds"] = 0.0
        info["queue_overhead_seconds"] = 0.0
        info["total_seconds"] = round(charged_prep_seconds, 4)
        info["finished_at"] = datetime.now(UTC).isoformat()
        _write_run_json(dest_dir, info)
        return info

    # 1. Preparation stage (cold fresh OCR, precomputed overlapped prep, or validated existing parse directory)
    if use_fresh_prep:
        active_parse_dir = dest_dir / "work"
        try:
            if precomputed_prep is not None:
                if isinstance(precomputed_prep, BaseException):
                    raise precomputed_prep
                pre, loaded, _ = precomputed_prep
            else:
                pre, loaded, _ = _run_fresh_prep(
                    input_pdf=input_pdf,
                    work_dir=active_parse_dir,
                    ocr_url=ocr_url,
                    ocr_model=ocr_model,
                    ocr_revision=ocr_revision,
                    doc_deadline=doc_deadline,
                )
            info["pre"] = pre
            if "pages_tree_repair" in pre:
                info["pages_tree_repair"] = pre["pages_tree_repair"]
        except Exception as error:  # noqa: BLE001 - preserve partial results from any prep failure
            traceback.print_exc()
            now = time.monotonic()
            prep_wait_seconds = max(0.0, now - prep_finished_at) if prep_finished_at is not None else 0.0
            if prep_submitted_at is not None and prep_finished_at is not None:
                prep_elapsed = round(max(0.0, prep_finished_at - prep_submitted_at), 4)
            else:
                prep_elapsed = round(max(0.0, now - doc_start), 4)
            partial_pre = getattr(error, "_pilot_pre", None)
            if isinstance(partial_pre, dict):
                info["pre"] = partial_pre
                prep_elapsed = round(float(partial_pre.get("seconds", prep_elapsed)), 4)
            else:
                inc, p_cnt, tok_map, rep_info = _partial_prep_details(
                    active_parse_dir / "result",
                    debug_dir=active_parse_dir / "ocr_debug",
                )
                info["pre"] = {
                    "seconds": prep_elapsed,
                    "incompletePages": inc,
                    "pages": p_cnt,
                    "tokens": tok_map or {},
                    "pages_tree_repair": rep_info,
                }
            info["pages_tree_repair"] = info["pre"].get("pages_tree_repair")
            prep_check_ts = prep_finished_at if prep_finished_at is not None else now
            is_prep_timeout = isinstance(error, TimeoutError) or (prep_check_ts >= doc_deadline)
            charged_prep_seconds = (
                max(float(prep_elapsed) + prep_wait_seconds, now - doc_start)
                if prep_submitted_at is not None
                else float(prep_elapsed)
            )
            info["prep_seconds"] = prep_elapsed
            info["prep_wait_seconds"] = round(prep_wait_seconds, 4)
            info["charged_prep_seconds"] = round(charged_prep_seconds, 4)
            info["status"] = "timeout" if is_prep_timeout else "parse_error"
            info["error"] = f"{type(error).__name__}: {str(error)[:300]}"
            info["inference"] = 0.0
            info["inference_seconds"] = 0.0
            info["tokenize_seconds"] = 0.0
            info["recompose_seconds"] = 0.0
            info["llm_seconds"] = 0.0
            info["llm_call_seconds_sum"] = 0.0
            info["llm_wall_seconds"] = 0.0
            info["queue_overhead_seconds"] = 0.0
            info["total_seconds"] = round(charged_prep_seconds, 4)
            info["finished_at"] = datetime.now(UTC).isoformat()
            _write_run_json(dest_dir, info)
            return info
        now = time.monotonic()
        prep_wait_seconds = max(0.0, now - prep_finished_at) if prep_finished_at is not None else 0.0
        if prep_submitted_at is not None or precomputed_prep is None:
            charged_prep_seconds = max(0.0, now - doc_start)
        else:
            charged_prep_seconds = float(pre["seconds"])
    else:
        assert parse_dir is not None
        active_parse_dir = parse_dir
        try:
            pre = dict(_load_prep_metadata(parse_dir))
            loaded = load_result(parse_dir / "result", require_complete=True)
            recipe = loaded.manifest.recipe
            if recipe.get("source_sha256") != info["pdf_sha256"]:
                raise ValueError("source_sha256 mismatch between input.pdf and parse result")
            staged_pdf = parse_dir / "input.pdf"
            if staged_pdf.is_file() and sha256_file(staged_pdf) != info["pdf_sha256"]:
                raise ValueError("source_sha256 mismatch between doc_dir/input.pdf and parse_dir/input.pdf")
            manifest_page_count = getattr(loaded.manifest, "page_count", None)
            if manifest_page_count is not None and len(loaded.pages) != manifest_page_count:
                raise ValueError(
                    f"incomplete page subset in parse_dir: {len(loaded.pages)} loaded != {manifest_page_count} page_count"
                )
            _validate_recipe_ocr(
                recipe,
                ocr_model=ocr_model,
                ocr_revision=ocr_revision,
                expected_dpi=expected_ocr_dpi,
            )
            if recipe["transcriber"] in ("pp_structurev3", "paddleocr_vl"):
                from paddle_result import validate_timing_metadata, vl_settings

                if not staged_pdf.is_file() or not (parse_dir / "time.json").is_file():
                    raise ValueError("Paddle parse requires staged input.pdf and time.json")
                validate_timing_metadata(loaded.manifest, pre)
                pre["ocr_revision"] = recipe.get("ocr_revision")
                pre["mode"] = recipe["config"].get("mode")
                if recipe["transcriber"] == "paddleocr_vl":
                    pre["ocr_vl"] = vl_settings(recipe)
            if "tokens" not in pre:
                pre["tokens"] = getattr(loaded.manifest, "tokens", None) or {}
            info["pre"] = pre
            if "pages_tree_repair" in pre:
                info["pages_tree_repair"] = pre["pages_tree_repair"]
        except (OSError, ValueError, TypeError, ResultError) as error:
            traceback.print_exc()
            now = time.monotonic()
            inc, p_cnt, tok_map, _ = _partial_prep_details(parse_dir / "result")
            info["pre"] = {"seconds": 0.0, "incompletePages": inc, "pages": p_cnt, "tokens": tok_map or {}}
            info["prep_seconds"] = 0.0
            info["prep_wait_seconds"] = 0.0
            info["charged_prep_seconds"] = round(max(0.0, now - doc_start), 4)
            info["status"] = "parse_error"
            info["error"] = f"{type(error).__name__}: {str(error)[:300]}"
            info["inference"] = 0.0
            info["inference_seconds"] = 0.0
            info["tokenize_seconds"] = 0.0
            info["recompose_seconds"] = 0.0
            info["llm_seconds"] = 0.0
            info["llm_call_seconds_sum"] = 0.0
            info["llm_wall_seconds"] = 0.0
            info["queue_overhead_seconds"] = 0.0
            info["total_seconds"] = round(max(0.0, now - doc_start), 4)
            info["finished_at"] = datetime.now(UTC).isoformat()
            _write_run_json(dest_dir, info)
            return info
        if verified_manifest is not None:
            _check_frozen_prep(recipe, verified_manifest)
        now = time.monotonic()
        prep_wait_seconds = 0.0
        charged_prep_seconds = float(pre["seconds"]) + (now - doc_start)

    info["prep_seconds"] = round(float(pre["seconds"]), 4)
    info["prep_wait_seconds"] = round(prep_wait_seconds, 4)
    info["charged_prep_seconds"] = round(charged_prep_seconds, 4)

    # #13: If preparation already exhausted limit_seconds, immediately emit timeout without granting an extra 1s.
    remaining_budget = limit_seconds - charged_prep_seconds
    if remaining_budget <= 0.0:
        info["status"] = "timeout"
        info["error"] = (
            "TimeoutError: preparation and queue wait exhausted limit_seconds"
            if prep_wait_seconds > 0.0
            else "TimeoutError: preparation exhausted limit_seconds"
        )
        info["inference"] = 0.0
        info["inference_seconds"] = 0.0
        info["tokenize_seconds"] = 0.0
        info["recompose_seconds"] = 0.0
        info["llm_seconds"] = 0.0
        info["llm_call_seconds_sum"] = 0.0
        info["llm_wall_seconds"] = 0.0
        info["queue_overhead_seconds"] = 0.0
        info["total_seconds"] = (
            round(max(charged_prep_seconds, time.monotonic() - doc_start), 4)
            if (prep_submitted_at is not None or precomputed_prep is None)
            else round(charged_prep_seconds, 4)
        )
        info["finished_at"] = datetime.now(UTC).isoformat()
        _write_run_json(dest_dir, info)
        return info

    # 2. Evidence-first routing, schema preparation, counter probing, and extraction
    inf_start = time.monotonic()
    if prep_submitted_at is not None:
        prep_wait_seconds = max(0.0, inf_start - prep_finished_at) if prep_finished_at is not None else 0.0
        charged_prep_seconds = max(0.0, inf_start - doc_start)
        remaining_budget = max(0.0, limit_seconds - charged_prep_seconds)
        info["prep_wait_seconds"] = round(prep_wait_seconds, 4)
        info["charged_prep_seconds"] = round(charged_prep_seconds, 4)
    end_monotonic = inf_start + remaining_budget
    effective_reserve = (
        float(reserve_seconds)
        if reserve_seconds is not None
        else min(30.0, max(1.0, remaining_budget * 0.05))
    )
    info["reserve_seconds"] = effective_reserve

    http_pool = _ThreadLocalHTTP()
    chat = None
    timed_counter = None
    recompose_seconds = 0.0

    try:
        ev = project_evidence(active_parse_dir, loaded)
        adapter = _load_adapter(adapter_name)
        prepared_schema, collection, strategy = _prepare_for_strategy(
            adapter_name=adapter_name,
            adapter=adapter,
            raw_schema=raw_schema,
            evidence=ev,
            strategy_mode=strategy_mode,
        )

        opts_dict = run.historical_options(strategy)
        effective_article = None
        if strategy == "article":
            effective_article = dict(article_options or {})
            if row_blocks is not None:
                effective_article["row_blocks"] = row_blocks
            if effective_article:
                opts_dict["article"] = effective_article
        elif strategy == "catalog":
            opts_dict["unified"] = dict(requested_unified_dumped)

        request = run.ExtractRequest.model_validate({"schema": prepared_schema, "options": opts_dict})
        dumped_opts = request.options.dumped()
        info["method"] = strategy
        info["collection"] = collection
        info["effective_options"] = dumped_opts

        if _is_holdout_case(case_id, doc_dir, frozen=frozen):
            full_binding = {
                **base_binding,
                "strategy": strategy,
                "article_options": dumped_opts.get("article") if strategy == "article" else requested_article_dumped,
                "unified_options": dumped_opts.get("unified") if strategy == "catalog" else requested_unified_dumped,
            }
            verify_holdout_guard(
                case_id,
                doc_dir,
                pilot_root=pilot_root,
                repo_root=repo_root,
                freeze_manifest_path=freeze_manifest_path,
                frozen=frozen,
                expected_binding=full_binding,
                allow_historical_freeze=allow_historical_freeze,
            )

        chat = (
            chat_factory(
                model=model,
                url=f"{server.rstrip('/')}/v1/chat/completions",
                max_tokens=reply_cap,
                end_monotonic=end_monotonic,
            )
            if chat_factory is not None
            else Local(
                url=f"{server.rstrip('/')}/v1/chat/completions",
                model=model,
                max_tokens=reply_cap,
                timeout=EXTRACT_TIMEOUT,
                end_monotonic=end_monotonic,
                seed=seed,
                compatible_context_tokens=compatible_context_tokens,
            )
        )
        raw_counter = (
            counter_factory(chat)
            if counter_factory is not None
            else tokens.CompatibleCounter(chat) if compatible_context_tokens is not None
            else tokens.counter_for(chat, http=http_pool)
        )
        timed_counter = TimedTokenCounter(raw_counter)
        should_stop = lambda: time.monotonic() >= (chat.end - effective_reserve)
        serving_bytes = getattr(raw_counter, "_serving", None)
        info["generation_options"] = {
            "temperature": 0,
            "seed": seed,
            **({"enable_thinking": False} if compatible_context_tokens is None else
               {"provider": "openai-compatible", "context_tokens": compatible_context_tokens}),
            "max_tokens_default": getattr(chat, "max_tokens", reply_cap),
            "reply_budget_stages": "context_lifted_caps" if reply_budget == "context" else "baseline",
            "timeout_env": os.environ.get("KEI_EXTRACT_TIMEOUT"),
            "response_format": "json_schema_strict",
        }
        info["tokenizer_identity"] = raw_counter.identity()
        info["tokenizer_serving_sha256"] = (
            serving_bytes.hex() if isinstance(serving_bytes, (bytes, bytearray)) else None
        )
        info["calls"] = getattr(chat, "tally", [])

        dispatch_run_dir = active_parse_dir if (active_parse_dir / "input.pdf").is_file() else doc_dir
        with _scan_marks_scope(scan_marks), tokens.counting(case_id):
            result = run.dispatch(
                dispatch_run_dir,
                ev,
                request,
                chat,
                counter={"fields": timed_counter, "reasoning": timed_counter},
                chunks=chunks,
                should_stop=should_stop,
            )

        t_recompose = time.perf_counter()
        sizes = {n: page.size_pt for n, page in loaded.pages.items()}
        import inspect

        import adapter_constraints
        proj_params = inspect.signature(adapter.project).parameters
        if "public_schema" in proj_params:
            prediction = adapter.project(collection, result, sizes, public_schema=raw_schema)
        else:
            prediction = adapter.project(collection, result, sizes)
            if isinstance(prediction, dict) and "extracted_data" in prediction:
                prediction["extracted_data"] = adapter_constraints.sanitize_for_public_schema(
                    prediction["extracted_data"], raw_schema
                )
        issue_codes = [item.get("code") for item in result.get("issues", [])]
        raw_records = result.get("records") or []
        extracted_data = prediction.get("extracted_data") if isinstance(prediction, dict) else None
        empty_lifted_rows = False
        if len(raw_records) > 0:
            if collection is not None and isinstance(extracted_data, dict):
                col_rows = extracted_data.get(collection)
                if not isinstance(col_rows, list) or not any(_has_populated_value(r) for r in col_rows):
                    empty_lifted_rows = True
            elif strategy == "catalog":
                doc_meta_keys = set((result.get("document_values") or {}).keys())
                item_only = [
                    {k: v for k, v in r.items() if k not in doc_meta_keys and not str(k).startswith("__free_meta__")}
                    for r in raw_records
                    if isinstance(r, dict)
                ]
                if not any(_has_populated_value(r) for r in item_only):
                    empty_lifted_rows = True
        if empty_lifted_rows and "empty_lifted_rows" not in issue_codes:
            issue_codes.append("empty_lifted_rows")

        has_failed_calls = any(not c.get("ok") and not c.get("recovered") for c in result.get("calls", []))
        if not _has_populated_value(extracted_data):
            if strategy == "article" and has_failed_calls:
                raise RootUnanswered("article_root_unanswered: zero populated values after failed/incomplete calls")
            if strategy == "catalog":
                cat_comp = result.get("completeness") or {}
                cat_incomplete = (
                    result.get("complete") is not True
                    or cat_comp.get("processing", True) is False
                    or cat_comp.get("complete", True) is False
                    or bool(result.get("incomplete"))
                    or bool(pre.get("incompletePages"))
                    or empty_lifted_rows
                    or has_failed_calls
                    or bool(issue_codes)
                )
                if cat_incomplete:
                    raise RootUnanswered("catalog_unanswered: zero populated leaf values extracted")
        elif empty_lifted_rows and has_failed_calls:
            raise RootUnanswered("catalog_unanswered: empty_lifted_rows with failed calls")

        native_json = json.dumps(result, ensure_ascii=False, allow_nan=False)
        pred_json = json.dumps(prediction, ensure_ascii=False, allow_nan=False)
        recompose_seconds = time.perf_counter() - t_recompose

        if time.monotonic() > end_monotonic:
            raise TimeoutError("document_timeout")

        completion = result.get("completion") or {}
        if strategy == "article":
            is_partial = (
                "deadline_partial" in issue_codes
                or "localized_source_coverage" in issue_codes
                or "empty_lifted_rows" in issue_codes
                or bool(pre.get("incompletePages"))
                or completion.get("processing") is False
                or not retained.processing_complete(result)
            )
        else:
            # #9 & #6: Check Catalog completeness, deadline_partial, and empty_lifted_rows strictly.
            cat_comp = result.get("completeness") or {}
            is_complete = (
                result.get("complete") is True
                and cat_comp.get("processing", True) is True
                and cat_comp.get("complete", True) is True
                and not result.get("incomplete")
                and not pre.get("incompletePages")
                and "deadline_partial" not in issue_codes
                and not empty_lifted_rows
            )
            is_partial = not is_complete

        native_tmp = dest_dir / "native.tmp"
        pred_tmp = dest_dir / "prediction.tmp"
        native_tmp.write_text(native_json, encoding="utf-8")
        pred_tmp.write_text(pred_json, encoding="utf-8")
        if time.monotonic() > end_monotonic:
            native_tmp.unlink(missing_ok=True)
            pred_tmp.unlink(missing_ok=True)
            raise TimeoutError("document_timeout")
        native_tmp.replace(dest_dir / "native.json")
        pred_tmp.replace(dest_dir / "prediction.json")
        if time.monotonic() > end_monotonic:
            (dest_dir / "native.json").unlink(missing_ok=True)
            (dest_dir / "prediction.json").unlink(missing_ok=True)
            raise TimeoutError("document_timeout")

        info.update(
            status="partial" if is_partial else "complete",
            records=len(result["records"]),
            citations=len(prediction["field_citations"]),
            issues=issue_codes,
            recompose_seconds=round(recompose_seconds, 4),
            error=None,
        )
    except Exception as error:  # noqa: BLE001 - report failed inference in the batch
        traceback.print_exc()
        err_msg = str(error)
        err_lower = err_msg.casefold()
        is_timeout_error = isinstance(error, (TimeoutError, requests.Timeout)) or (
            "deadline" in err_lower
            or "timed out" in err_lower
            or "read timeout" in err_lower
            or "document_timeout" in err_lower
            or "document_deadline_exceeded" in err_lower
        )
        info["status"] = "timeout" if is_timeout_error else "error"
        info["error"] = f"{type(error).__name__}: {err_msg[:300]}"
        info["recompose_seconds"] = round(recompose_seconds, 4)
    finally:
        tokens.forget(case_id)
        http_pool.close()
        if chat is not None and hasattr(chat, "close"):
            chat.close()

    inference_seconds = time.monotonic() - inf_start
    if chat is not None and hasattr(chat, "snapshot_tally"):
        info["calls"] = chat.snapshot_tally()
    llm_call_seconds_sum = float(getattr(chat, "llm_seconds", 0.0)) if chat is not None else 0.0
    llm_wall_fn = getattr(chat, "llm_wall_seconds", None) if chat is not None else None
    llm_wall_seconds = float(llm_wall_fn()) if callable(llm_wall_fn) else llm_call_seconds_sum
    tokenize_seconds = float(timed_counter.tokenize_seconds) if timed_counter is not None else 0.0
    tokenize_calls = timed_counter.tokenize_calls if timed_counter is not None else 0
    tokenize_cache_hits = getattr(timed_counter, "tokenize_cache_hits", 0) if timed_counter is not None else 0
    queue_overhead = max(0.0, inference_seconds - llm_wall_seconds - tokenize_seconds - recompose_seconds)

    calls_list = info.get("calls") or []
    req_max_vals = [c[4] for c in calls_list if isinstance(c, (list, tuple)) and len(c) > 4 and type(c[4]) is int]
    comp_tok_vals = [c[1] for c in calls_list if isinstance(c, (list, tuple)) and len(c) > 1 and type(c[1]) is int]
    capped_timeout_label = f"capped_{int(EXTRACT_TIMEOUT)}s_within_remaining_wall"
    timeout_mode = (
        "extract_timeout"
        if (chat is not None and getattr(chat, "end", float("inf")) == float("inf"))
        else capped_timeout_label
    )

    info.update(
        observed_max_request_max_tokens=max(req_max_vals) if req_max_vals else None,
        observed_max_completion_tokens=max(comp_tok_vals) if comp_tok_vals else None,
        http_timeout_mode=timeout_mode,
        prep_wait_seconds=round(prep_wait_seconds, 4),
        charged_prep_seconds=round(charged_prep_seconds, 4),
        tokenize_seconds=round(tokenize_seconds, 4),
        tokenize_calls=tokenize_calls,
        tokenize_cache_hits=tokenize_cache_hits,
        llm_seconds=round(llm_call_seconds_sum, 4),
        llm_call_seconds_sum=round(llm_call_seconds_sum, 4),
        llm_wall_seconds=round(llm_wall_seconds, 4),
        queue_overhead_seconds=round(queue_overhead, 4),
        inference=round(inference_seconds, 4),
        inference_seconds=round(inference_seconds, 4),
        total_seconds=round(charged_prep_seconds + inference_seconds, 4),
        finished_at=datetime.now(UTC).isoformat(),
    )
    _write_run_json(dest_dir, info)
    return info


@contextmanager
def _warm_docling_scope(*, enabled: bool):
    """Experimental per-thread DocumentConverter reuse for `cache_mode='warm_docling'`.

    Never active during default cold runs (`enabled=False`), keeping `harness.py` parity untouched.
    """
    if not enabled:
        yield
        return
    from kei_exp.transcription import native as native_mod

    orig_cls = native_mod.DocumentConverter
    tl = threading.local()

    def _cached_converter(*args, **kwargs):
        cache = getattr(tl, "converters", None)
        if cache is None:
            cache = {}
            tl.converters = cache
        key = repr((args, sorted(kwargs.keys())))
        conv = cache.get(key)
        if conv is None:
            conv = orig_cls(*args, **kwargs)
            cache[key] = conv
        return conv

    native_mod.DocumentConverter = _cached_converter
    try:
        yield
    finally:
        native_mod.DocumentConverter = orig_cls


def run_batch_cases(
    cases: Sequence[dict[str, Any]],
    *,
    max_prep_workers: int = 1,
    warm_docling: bool = False,
    cache_mode: str | None = None,
    **shared_kwargs: Any,
) -> dict[str, Any]:
    """Run multiple documents with bounded CPU prep (`max_prep_workers=1..2`) overlapping GPU inference.

    At most `max_prep_workers` future documents are prepped concurrently while 1 document executes
    GPU extraction sequentially, staying well below `tokens.CACHED_ATTEMPTS` and preserving honest
    per-doc `prep_seconds` in each `run.json`.
    """
    workers = int(max_prep_workers)
    if not 1 <= workers <= 2:
        raise ValueError(f"max_prep_workers must be 1 or 2, not {max_prep_workers!r}")
    if workers > tokens.CACHED_ATTEMPTS:
        raise ValueError(f"max_prep_workers={workers} exceeds tokens.CACHED_ATTEMPTS={tokens.CACHED_ATTEMPTS}")

    if cache_mode == "cold" and (workers > 1 or warm_docling):
        raise ValueError("cache_mode='cold' cannot be combined with max_prep_workers > 1 or warm_docling=True")
    if cache_mode == "cold_overlapped" and (warm_docling or workers <= 1):
        raise ValueError("cache_mode='cold_overlapped' requires max_prep_workers > 1 and warm_docling=False")
    if cache_mode == "warm_docling" and not warm_docling:
        raise ValueError("cache_mode='warm_docling' requires warm_docling=True")
    resolved_cache_mode = cache_mode or (
        "warm_docling" if warm_docling else ("cold_overlapped" if workers > 1 else "cold")
    )
    normalized: list[dict[str, Any]] = []
    for entry in cases:
        case_id = str(entry.get("case_id") or entry["case"])
        doc_dir = Path(entry["doc_dir"])
        dest_dir = Path(entry["dest_dir"])
        parse_dir = Path(entry["parse_dir"]) if entry.get("parse_dir") is not None else None
        per_case = dict(shared_kwargs)
        for k in (
            "ocr_url",
            "ocr_model",
            "ocr_revision",
            "limit_seconds",
            "chunks",
            "frozen",
            "freeze_manifest_path",
            "pilot_root",
            "repo_root",
            "allow_historical_freeze",
            "freeze_binding",
            "scan_marks",
            "expected_ocr_dpi",
        ):
            if k in entry and entry[k] is not None:
                per_case[k] = entry[k]
        if shared_kwargs.get("frozen") and not per_case["frozen"]:
            raise ValueError("A batch case cannot disable --frozen")
        for key in ("freeze_manifest_path", "pilot_root", "repo_root"):
            if per_case.get(key) is not None:
                per_case[key] = Path(per_case[key])
        if dest_dir.exists() and any(dest_dir.iterdir()):
            raise FileExistsError(f"Output directory {dest_dir} is non-empty; refuse to overwrite/reuse stale outputs")
        normalized.append({
            "case_id": case_id,
            "doc_dir": doc_dir,
            "dest_dir": dest_dir,
            "parse_dir": parse_dir,
            "kwargs": per_case,
        })

    # Pre-submission freeze & warm_docling guards BEFORE creating ThreadPoolExecutor or submitting any _prep_one.
    any_frozen_or_holdout = any(
        _is_holdout_case(item["case_id"], item["doc_dir"], frozen=bool(item["kwargs"].get("frozen", False)))
        for item in normalized
    )
    if (warm_docling or resolved_cache_mode == "warm_docling") and any_frozen_or_holdout:
        raise PermissionError("Frozen execution blocked: warm_docling is forbidden in frozen mode")
    _check_compatible(shared_kwargs.get("compatible_context_tokens"), any_frozen_or_holdout)
    for item in normalized:
        kw = item["kwargs"]
        is_frozen = bool(kw.get("frozen", False))
        if _is_holdout_case(item["case_id"], item["doc_dir"], frozen=is_frozen):
            item_use_fresh = item["parse_dir"] is None or bool(kw.get("run_prep", False))
            item_prep_mode = (
                resolved_cache_mode
                if item["parse_dir"] is None
                else ("cold" if item_use_fresh else "warm_shared_prep")
            )
            item_mpw = workers if item["parse_dir"] is None else 1
            item_sm = str(kw.get("scan_marks", "off"))
            if item_sm not in VALID_SCAN_MARKS:
                raise ValueError(f"Invalid scan_marks={item_sm!r}; expected 'off' or 'on'")
            with _scan_marks_scope(item_sm):
                item_sma = local_ocr.available()
            _, _, _, _, startup_binding = _build_startup_binding(
                model=str(kw.get("model", DEFAULT_MODEL)),
                ocr_model=str(kw.get("ocr_model", DEFAULT_OCR_MODEL)),
                ocr_revision=str(kw.get("ocr_revision", "")),
                strategy_mode=str(kw.get("strategy_override") or "auto"),
                adapter_name=str(kw.get("adapter_name", "routing")),
                article_options=kw.get("article_options"),
                row_blocks=kw.get("row_blocks"),
                limit_seconds=float(kw.get("limit_seconds", DEFAULT_LIMIT_SECONDS)),
                reserve_seconds=kw.get("reserve_seconds"),
                prep_mode=item_prep_mode,
                max_prep_workers=item_mpw,
                chunks=int(kw.get("chunks", 1)),
                seed=int(kw.get("seed", 0)),
                scan_marks=item_sm,
                scan_marks_available=item_sma,
                freeze_binding=kw.get("freeze_binding"),
            )
            verify_holdout_guard(
                item["case_id"],
                item["doc_dir"],
                pilot_root=Path(kw.get("pilot_root", PILOT_DIR)),
                repo_root=Path(kw["repo_root"]) if kw.get("repo_root") is not None else None,
                freeze_manifest_path=Path(kw["freeze_manifest_path"]) if kw.get("freeze_manifest_path") is not None else None,
                frozen=is_frozen,
                expected_binding=startup_binding,
                allow_historical_freeze=bool(kw.get("allow_historical_freeze", False)),
            )

    def _prep_one(
        item: dict[str, Any],
        prep_submitted_at: float,
        prep_started_iso: str,
    ) -> tuple[tuple[dict[str, Any], Any, str] | BaseException, float, float, str]:
        kw = item["kwargs"]
        limit_s = float(kw.get("limit_seconds", DEFAULT_LIMIT_SECONDS))
        dest_dir = item["dest_dir"]
        dest_dir.mkdir(parents=True, exist_ok=True)
        work_dir = dest_dir / "work"
        try:
            pre_res: tuple[dict[str, Any], Any, str] | BaseException = _run_fresh_prep(
                input_pdf=item["doc_dir"] / "input.pdf",
                work_dir=work_dir,
                ocr_url=str(kw.get("ocr_url", DEFAULT_OCR_URL)),
                ocr_model=str(kw.get("ocr_model", DEFAULT_OCR_MODEL)),
                ocr_revision=str(kw.get("ocr_revision", "")),
                doc_deadline=prep_submitted_at + limit_s,
            )
        except Exception as exc:  # noqa: BLE001 - return failed prep to the case handler
            pre_res = exc
        prep_finished_at = time.monotonic()
        return pre_res, prep_submitted_at, prep_finished_at, prep_started_iso

    def _can_prefetch(item: dict[str, Any]) -> bool:
        return item["parse_dir"] is None

    batch_start = time.monotonic()
    results: list[dict[str, Any]] = []
    inflight_window = workers if workers > 1 else 0
    prep_futures: dict[int, concurrent.futures.Future] = {}

    with (
        _warm_docling_scope(enabled=warm_docling),
        concurrent.futures.ThreadPoolExecutor(max_workers=workers) as prep_pool,
    ):
        def _maybe_submit(idx: int) -> None:
            if idx < len(normalized) and idx not in prep_futures and _can_prefetch(normalized[idx]):
                prep_submitted_at = time.monotonic()
                prep_started_iso = datetime.now(UTC).isoformat()
                prep_futures[idx] = prep_pool.submit(
                    _prep_one, normalized[idx], prep_submitted_at, prep_started_iso
                )
        for init_idx in range(min(len(normalized), inflight_window)):
            _maybe_submit(init_idx)
        for idx, item in enumerate(normalized):
            if idx in prep_futures:
                pre_res, prep_submitted_at, prep_finished_at, prep_started_iso = prep_futures.pop(idx).result()
            else:
                pre_res, prep_submitted_at, prep_finished_at, prep_started_iso = None, None, None, None
            for look_ahead in range(idx + 1, min(len(normalized), idx + 1 + inflight_window)):
                _maybe_submit(look_ahead)
            info = run_case(
                case_id=item["case_id"],
                doc_dir=item["doc_dir"],
                dest_dir=item["dest_dir"],
                parse_dir=item["parse_dir"],
                run_prep=(item["parse_dir"] is None),
                precomputed_prep=pre_res,
                cache_mode_override=resolved_cache_mode if item["parse_dir"] is None else None,
                prep_submitted_at=prep_submitted_at,
                prep_finished_at=prep_finished_at,
                prep_started_iso=prep_started_iso,
                max_prep_workers=workers if item["parse_dir"] is None else 1,
                **item["kwargs"],
            )
            results.append(info)
    wall_seconds = round(time.monotonic() - batch_start, 4)
    effective_cache_modes = sorted({str(r["cache_mode"]) for r in results if r.get("cache_mode") is not None})
    summary_cache_mode = (
        resolved_cache_mode
        if not effective_cache_modes
        else (effective_cache_modes[0] if len(effective_cache_modes) == 1 else "mixed")
    )
    effective_scan_marks = sorted({str(r["scan_marks"]) for r in results if r.get("scan_marks") is not None})
    summary_scan_marks = (
        str(shared_kwargs.get("scan_marks", "off"))
        if not effective_scan_marks
        else (effective_scan_marks[0] if len(effective_scan_marks) == 1 else "mixed")
    )
    avail_values = sorted({
        bool(r["scan_marks_available"]) for r in results if r.get("scan_marks_available") is not None
    })
    if not avail_values:
        with _scan_marks_scope(str(shared_kwargs.get("scan_marks", "off"))):
            summary_scan_marks_available: bool | str = local_ocr.available()
    elif len(avail_values) == 1:
        summary_scan_marks_available = avail_values[0]
    else:
        summary_scan_marks_available = "mixed"
    return {
        "cache_mode": summary_cache_mode,
        "cache_modes": effective_cache_modes,
        "max_prep_workers": workers,
        "scan_marks": summary_scan_marks,
        "scan_marks_values": effective_scan_marks,
        "scan_marks_available": summary_scan_marks_available,
        "wall_seconds": wall_seconds,
        "docs_per_hour": round((len(results) / wall_seconds) * 3600.0, 4) if wall_seconds > 0 else 0.0,
        "results": results,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run pilot inference on one document or a batch manifest")
    parser.add_argument("--case", default=None)
    parser.add_argument("--doc-dir", type=Path, default=None)
    parser.add_argument("--dest-dir", type=Path, default=None)
    parser.add_argument("--batch-manifest", type=Path, default=None)
    parser.add_argument("--max-prep-workers", type=int, default=1)
    parser.add_argument("--warm-docling", action="store_true")
    parser.add_argument("--cache-mode", choices=["cold", "cold_overlapped", "warm_docling"], default=None)
    parser.add_argument("--parse-dir", type=Path, default=None)
    parser.add_argument(
        "--prep-dir",
        type=Path,
        default=None,
        help="Precomputed parse directory (single doc) or root containing <case>/ parse directories (batch)",
    )
    parser.add_argument("--run-prep", action="store_true")
    parser.add_argument("--server", default=DEFAULT_SERVER)
    parser.add_argument("--compatible-context-tokens", type=int,
                        help="Use a compatible Chat Completions server without /tokenize for unfrozen runs.")
    parser.add_argument("--ocr-url", default=DEFAULT_OCR_URL)
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--ocr-model", default=DEFAULT_OCR_MODEL)
    parser.add_argument("--ocr-revision", default="")
    parser.add_argument(
        "--ocr-dpi",
        type=int,
        default=None,
        help="Expected parse recipe DPI (defaults to 250 for PaddleOCR 3.x arms)",
    )
    parser.add_argument("--limit", type=float, default=DEFAULT_LIMIT_SECONDS)
    parser.add_argument("--reserve", type=float, default=None)
    parser.add_argument("--adapter", choices=["base", "constraints", "routing"], default="routing")
    parser.add_argument("--strategy", choices=["auto", "article", "catalog"], default="auto")
    parser.add_argument("--form-layout", choices=["spatial"], default=None)
    parser.add_argument("--field-localization", choices=["sections"], default=None)
    parser.add_argument("--reply-budget", choices=["context"], default=None)
    parser.add_argument("--row-blocks", choices=["auto"], default=None)
    parser.add_argument("--chunks", type=int, default=1)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument(
        "--scan-marks",
        choices=["off", "on"],
        default="off",
        help="Disable or enable RapidOCR word localization (default: off for 4A baseline parity)",
    )
    parser.add_argument("--frozen", action="store_true")
    parser.add_argument("--freeze-manifest", type=Path, default=None)
    parser.add_argument("--allow-historical-freeze", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--git-commit", default=None)
    parser.add_argument("--git-diff-sha256", default=None)
    args = parser.parse_args(argv)
    if args.allow_historical_freeze:
        parser.error("--allow-historical-freeze is for offline evaluation only")
    if sum((args.parse_dir is not None, args.prep_dir is not None, args.run_prep)) > 1:
        parser.error("Specify at most one of --parse-dir, --prep-dir or --run-prep")
    if args.batch_manifest is not None and args.parse_dir is not None:
        parser.error("--parse-dir is for one document. Use --prep-dir with --batch-manifest")

    article_opts: dict[str, Any] = {
        "grounding_overflow": "windows",
        "reading": "source_spans",
        "document_overflow": "batches",
        "batches_version": 2,
        "object_batches": "split",
    }
    if args.form_layout:
        article_opts["form_layout"] = args.form_layout
    if args.field_localization:
        article_opts["field_localization"] = args.field_localization
    if args.reply_budget:
        article_opts["reply_budget"] = args.reply_budget

    freeze_binding = {}
    if args.git_commit is not None:
        freeze_binding["git_commit"] = args.git_commit
    if args.git_diff_sha256 is not None:
        freeze_binding["git_diff_sha256"] = args.git_diff_sha256

    if args.batch_manifest is not None:
        manifest_cases = json.loads(args.batch_manifest.read_text(encoding="utf-8"))
        if args.run_prep and any(entry.get("parse_dir") is not None for entry in manifest_cases):
            parser.error("--run-prep conflicts with precomputed parse_dir in batch manifest")
        if args.prep_dir is not None:
            for entry in manifest_cases:
                if entry.get("parse_dir") is None:
                    cid = str(entry.get("case_id") or entry["case"])
                    entry["parse_dir"] = str(args.prep_dir / cid)
        try:
            summary = run_batch_cases(
                manifest_cases,
                max_prep_workers=args.max_prep_workers,
                warm_docling=args.warm_docling,
                cache_mode=args.cache_mode,
                server=args.server,
                compatible_context_tokens=args.compatible_context_tokens,
                ocr_url=args.ocr_url,
                model=args.model,
                ocr_model=args.ocr_model,
                ocr_revision=args.ocr_revision,
                expected_ocr_dpi=args.ocr_dpi,
                limit_seconds=args.limit,
                reserve_seconds=args.reserve,
                article_options=article_opts,
                row_blocks=args.row_blocks,
                adapter_name=args.adapter,
                strategy_override=args.strategy,
                chunks=args.chunks,
                seed=args.seed,
                scan_marks=args.scan_marks,
                frozen=args.frozen,
                freeze_manifest_path=args.freeze_manifest,
                allow_historical_freeze=args.allow_historical_freeze,
                freeze_binding=freeze_binding or None,
            )
        except ValueError as err:
            parser.error(str(err))
        return 0 if all(r["status"] in ("complete", "partial") for r in summary["results"]) else 1

    if args.max_prep_workers != 1 or args.warm_docling or args.cache_mode in ("cold_overlapped", "warm_docling"):
        parser.error("--max-prep-workers > 1, --warm-docling, and overlapped/warm cache modes require --batch-manifest")

    if not args.case or args.doc_dir is None or args.dest_dir is None:
        parser.error("--case, --doc-dir, and --dest-dir are required unless --batch-manifest is given")

    resolved_parse_dir = args.parse_dir
    if resolved_parse_dir is None and args.prep_dir is not None:
        resolved_parse_dir = args.prep_dir if (args.prep_dir / "result").is_dir() else (args.prep_dir / args.case)

    info = run_case(
        case_id=args.case,
        doc_dir=args.doc_dir,
        dest_dir=args.dest_dir,
        parse_dir=resolved_parse_dir,
        run_prep=args.run_prep,
        server=args.server,
        compatible_context_tokens=args.compatible_context_tokens,
        ocr_url=args.ocr_url,
        model=args.model,
        ocr_model=args.ocr_model,
        ocr_revision=args.ocr_revision,
        expected_ocr_dpi=args.ocr_dpi,
        limit_seconds=args.limit,
        reserve_seconds=args.reserve,
        article_options=article_opts,
        row_blocks=args.row_blocks,
        adapter_name=args.adapter,
        strategy_override=args.strategy,
        chunks=args.chunks,
        seed=args.seed,
        scan_marks=args.scan_marks,
        frozen=args.frozen,
        freeze_manifest_path=args.freeze_manifest,
        allow_historical_freeze=args.allow_historical_freeze,
        freeze_binding=freeze_binding or None,
        cache_mode_override=args.cache_mode,
    )
    return 0 if info["status"] in ("complete", "partial") else 1


if __name__ == "__main__":
    sys.exit(main())
