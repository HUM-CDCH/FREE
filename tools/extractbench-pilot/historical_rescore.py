"""Re-score historical 370 ExtractBench runs with pinned scorer 09a83a2f (zero new inference)."""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from collections import Counter
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

PINNED_SCORER_COMMIT = "09a83a2f010123c9f4b34d89520a625f2c1b8308"
HISTORICAL_DATASET_REV = "1a4a8f34cfd9f352d76682be32836e1769163300"
TARGET_V12_REV = "d56cdd69b8baa247d18b6db592309cdb7e3dadfd"


def verify_scorer_repo(eval_repo: Path) -> str:
    commit = subprocess.check_output(
        ["git", "-C", str(eval_repo), "rev-parse", "HEAD"], text=True
    ).strip()
    if commit != PINNED_SCORER_COMMIT:
        raise RuntimeError(
            f"Scorer repo {eval_repo} at {commit}, expected {PINNED_SCORER_COMMIT}"
        )
    status = subprocess.check_output(
        ["git", "-C", str(eval_repo), "status", "--porcelain"], text=True
    ).strip()
    if status:
        raise RuntimeError(f"Scorer repo {eval_repo} has uncommitted modifications:\n{status}")
    return commit


def read_json(path: Path) -> Any:
    return json.loads(path.read_bytes())


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def extract_f1_metrics(values: dict[str, Any]) -> dict[str, float]:
    return {
        k: v
        for k, v in values.items()
        if k.startswith("avg_extract_unified_") and "_f1@" in k
    }


def check_v12_dataset_equivalence(hist_rev: str, target_rev: str) -> dict[str, Any]:
    """Dynamically compare HuggingFace dataset root/tree blobs between historical and v1.2 revisions."""
    try:
        from huggingface_hub import HfApi

        api = HfApi()
        hist_entries = {
            p.path: getattr(p, "blob_id", getattr(p, "tree_id", None))
            for p in api.list_repo_tree("llamaindex/ExtractBench", repo_type="dataset", revision=hist_rev, recursive=False)
        }
        v12_entries = {
            p.path: getattr(p, "blob_id", getattr(p, "tree_id", None))
            for p in api.list_repo_tree("llamaindex/ExtractBench", repo_type="dataset", revision=target_rev, recursive=False)
        }
        diffs = {
            k: {"historical": hist_entries.get(k), "v1_2": v12_entries.get(k)}
            for k in sorted(set(hist_entries) | set(v12_entries))
            if hist_entries.get(k) != v12_entries.get(k)
        }
        return {
            "verified_online": True,
            "historical_revision": hist_rev,
            "target_v12_revision": target_rev,
            "root_tree_entries": hist_entries,
            "root_tree_diffs": diffs,
            "identical_root_tree": len(diffs) == 0,
        }
    except Exception as exc:
        return {
            "verified_online": False,
            "historical_revision": hist_rev,
            "target_v12_revision": target_rev,
            "error": f"{type(exc).__name__}: {exc}",
        }


def verify_v12_annotations(
    all_ids: list[str],
    ref_data: Path,
    target_rev: str,
    allow_offline: bool,
) -> dict[str, Any]:
    """Compare every local .test.json annotation hash against pinned HuggingFace v1.2 JSONL rows (#19)."""
    from extract_bench.data.pro_names import canonical_pro_tag
    from huggingface_hub import hf_hub_download

    v12_canonical_hashes: dict[str, str] = {}
    try:
        for split in ("short", "medium", "long"):
            jsonl_path = Path(
                hf_hub_download(
                    repo_id="llamaindex/ExtractBench",
                    filename=f"{split}.jsonl",
                    repo_type="dataset",
                    revision=target_rev,
                )
            )
            for line in jsonl_path.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                row = json.loads(line)
                pdf_rel = row["pdf"]  # e.g. docs/short/<stem>.pdf
                doc_key = f"{split}/{Path(pdf_rel).stem}"
                sidecar: dict[str, Any] = {
                    "tags": [canonical_pro_tag(t) for t in row.get("tags") or []],
                    "data_schema": json.loads(row["data_schema"]),
                    "expected_output": json.loads(row["expected_output"]),
                }
                rules = json.loads(row.get("field_rules") or "{}")
                if isinstance(rules, dict) and rules:
                    sidecar["_field_rules"] = rules
                elif isinstance(rules, list) and rules:
                    sidecar["test_rules"] = rules
                v12_canonical_hashes[doc_key] = hashlib.sha256(
                    json.dumps(sidecar, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
    except (OSError, ConnectionError, TimeoutError) as exc:
        if allow_offline:
            return {"verified_against_v12_jsonl": False, "error": f"{type(exc).__name__}: {exc}"}
        raise

    mismatches = []
    for doc in all_ids:
        tj_raw = read_json(ref_data / "score" / f"{doc}.test.json")
        local_canon = hashlib.sha256(
            json.dumps(tj_raw, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        exp_canon = v12_canonical_hashes.get(doc)
        if exp_canon is None or local_canon != exp_canon:
            mismatches.append({"doc": doc, "local": local_canon, "v12": exp_canon})
    if mismatches:
        raise RuntimeError(f"Annotation hash mismatch vs v1.2 on {len(mismatches)} docs: {mismatches[:5]}")
    return {
        "verified_against_v12_jsonl": True,
        "verified_docs": len(all_ids),
        "mismatches": 0,
    }


def load_proven_parse_failures(hist_root: Path, manifest_docs: dict[str, dict[str, str]]) -> dict[str, dict[str, Any]]:
    """Verify P4 Docling parse failures against parse-retry.log (distinguishing proven vs missing runs)."""
    log_path = hist_root / "parse-retry.log"
    if not log_path.is_file():
        return {}
    lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
    proven: dict[str, dict[str, Any]] = {}
    for doc, meta in manifest_docs.items():
        marker = f"failed {doc} RuntimeError"
        err_prefix = f"RuntimeError: Docling layout failed: docling-parse could not load document {meta['hash']}"
        matched_lines = [
            i + 1
            for i, line in enumerate(lines)
            if line == marker and any(msg.startswith(err_prefix) for msg in lines[i + 1 : i + 18])
        ]
        if matched_lines:
            proven[doc] = {
                "log": log_path.name,
                "lines": matched_lines,
                "error_type": "DoclingLayout",
                "pdf_sha256": meta["hash"],
            }
    return proven


def load_retry_overrides(hist_root: Path) -> dict[str, Path]:
    """Read the exact 31 paired retry overrides from qa-final-1536/all-FINAL.json + sources."""
    all_final = read_json(hist_root / "qa-final-1536/all-FINAL.json")
    sources = read_json(hist_root / "qa-final-1536/sources.json")
    extra_map = {
        "native-1036": "article-retry-20261215T1645Z/native-extra-1036/bench/data",
        "native-1208": "article-retry-20261215T1645Z/native-extra-1208/bench/data",
        "native-1330": "article-retry-20261215T1645Z/native-extra-1330/bench/data",
        "native-1435": "article-retry-20261215T1645Z/native-extra-1435/bench/data",
        "native-1508": "article-retry-20261215T1645Z/native-extra-1508/bench/data",
    }
    series_dirs = {**sources, **extra_map}
    overrides: dict[str, Path] = {}
    for item in all_final.get("replacements", []):
        doc = item["doc"]
        series = item["series"]
        if series not in series_dirs:
            raise KeyError(f"Unknown retry series {series!r} for {doc!r}")
        overrides[doc] = hist_root / series_dirs[series]
    return overrides


def score_dataset(
    runner: Any,
    evaluator: Any,
    ref_data: Path,
    manifest_docs: dict[str, dict[str, str]],
    doc_ids: list[str],
    proven_parse_failures: dict[str, dict[str, Any]],
    overrides: dict[str, Path] | None = None,
) -> dict[str, Any]:
    from extract_bench.evaluation.score_case import load_extract_test_case
    from extract_bench.schemas.evaluation import EvaluationResult
    from extract_bench.schemas.extract_output import ExtractOutput
    from extract_bench.schemas.pipeline_io import InferenceRequest, InferenceResult
    from extract_bench.schemas.product import ProductType

    cases: dict[str, Any] = {}
    predicted: list[Any] = []
    failed: list[dict[str, Any]] = []
    status_counts: Counter[str] = Counter()
    doc_records: list[dict[str, Any]] = []

    for doc in doc_ids:
        meta = manifest_docs[doc]
        pdf = ref_data / "score" / f"{doc}.pdf"
        test_json = ref_data / "score" / f"{doc}.test.json"
        if sha256_file(pdf) != meta["hash"]:
            raise ValueError(f"PDF hash mismatch for {doc}")

        case = load_extract_test_case(test_json, source_file=pdf)
        key = case.test_id
        if key in cases:
            raise ValueError(f"Duplicate test_id {key}")
        cases[key] = case

        src_data = overrides.get(doc, ref_data) if overrides else ref_data
        is_retry_override = bool(overrides and doc in overrides)
        if is_retry_override:
            # Verify BOTH score/ and inputs/<doc>/{input.pdf,schema.json} in retry dir (#26, #15, #23).
            for retry_pdf in (src_data / "score" / f"{doc}.pdf", src_data / "inputs" / doc / "input.pdf"):
                if retry_pdf.is_file() and sha256_file(retry_pdf) != meta["hash"]:
                    raise ValueError(f"Retry PDF hash mismatch for {doc}: {retry_pdf}")
            base_schema_sha = hashlib.sha256(
                json.dumps(read_json(test_json).get("data_schema", {}), sort_keys=True, separators=(",", ":")).encode("utf-8")
            ).hexdigest()
            retry_tj = src_data / "score" / f"{doc}.test.json"
            if retry_tj.is_file():
                retry_schema_sha = hashlib.sha256(
                    json.dumps(read_json(retry_tj).get("data_schema", {}), sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
                if retry_schema_sha != base_schema_sha:
                    raise ValueError(f"Retry schema hash mismatch for {doc}: {retry_tj}")
            retry_input_schema = src_data / "inputs" / doc / "schema.json"
            if retry_input_schema.is_file():
                base_input_schema = ref_data / "inputs" / doc / "schema.json"
                if base_input_schema.is_file() and sha256_file(retry_input_schema) != sha256_file(base_input_schema):
                    raise ValueError(f"Retry input schema.json SHA-256 mismatch for {doc}: {retry_input_schema}")
                retry_in_canon = hashlib.sha256(
                    json.dumps(read_json(retry_input_schema), sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
                if retry_in_canon != base_schema_sha:
                    raise ValueError(
                        f"Retry input schema.json canonical mismatch vs test.json for {doc}: {retry_input_schema}"
                    )

        out_dir = src_data / "outputs" / doc
        run_path = out_dir / "run.json"
        pred_path = out_dir / "prediction.json"

        if not run_path.is_file():
            if doc in proven_parse_failures:
                status_counts["parse_error_proven_log"] += 1
                failed.append(
                    {
                        "example_id": key,
                        "error": "DoclingLayout",
                        "latency_ms": None,
                        "_failure_metadata": {"parse_failed": True, "error_type": "DoclingLayout"},
                    }
                )
                doc_records.append(
                    {
                        "doc": doc,
                        "status": "parse_error_proven_log",
                        "proof": proven_parse_failures[doc],
                        "source_series": "original",
                        "has_prediction": False,
                    }
                )
            else:
                status_counts["missing_run_no_log"] += 1
                failed.append(
                    {
                        "example_id": key,
                        "error": "missing_run_no_log",
                        "latency_ms": None,
                    }
                )
                doc_records.append(
                    {
                        "doc": doc,
                        "status": "missing_run_no_log",
                        "source_series": "original",
                        "has_prediction": False,
                    }
                )
            continue

        run_info = read_json(run_path)
        if is_retry_override:
            if run_info.get("pdf_sha256") and run_info["pdf_sha256"] != meta["hash"]:
                raise ValueError(f"Retry run.json PDF hash mismatch for {doc}")
            if run_info.get("schema_sha256"):
                base_schema_sha = hashlib.sha256(
                    json.dumps(read_json(test_json).get("data_schema", {}), sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
                if run_info["schema_sha256"] != base_schema_sha:
                    raise ValueError(f"Retry run.json schema hash mismatch for {doc}")
        status = run_info["status"]
        has_pred = pred_path.is_file() and status in ("complete", "partial")
        status_counts[status] += 1
        latency_ms = round(1000 * (run_info["pre"]["seconds"] + run_info["inference"]))

        if not has_pred:
            err = str(run_info.get("error") or "missing")
            failed.append(
                {
                    "example_id": key,
                    "error": err,
                    "latency_ms": latency_ms,
                }
            )
            doc_records.append(
                {
                    "doc": doc,
                    "status": status,
                    "error": err,
                    "calls": len(run_info.get("calls", [])),
                    "latency_ms": latency_ms,
                    "source_series": "retry" if (overrides and doc in overrides) else "original",
                    "has_prediction": False,
                }
            )
            continue

        pred = read_json(pred_path)
        now = datetime.now(UTC)
        item = InferenceResult(
            request=InferenceRequest(
                example_id=key,
                source_file_path=str(pdf),
                product_type=ProductType.EXTRACT,
            ),
            pipeline_name="FREE",
            product_type=ProductType.EXTRACT,
            raw_output={},
            output=ExtractOutput(example_id=key, pipeline_name="FREE", **pred),
            started_at=now - timedelta(milliseconds=latency_ms),
            completed_at=now,
            latency_in_ms=latency_ms,
        )
        bundle = evaluator.compute_metrics(item, case)
        predicted.append(
            EvaluationResult(
                test_id=key,
                example_id=key,
                pipeline_name="FREE",
                product_type="extract",
                success=True,
                metrics=bundle.metrics,
            )
        )
        scores = {
            m.metric_name: m.value
            for m in bundle.metrics
            if m.metric_name.startswith("extract_unified_") and "_f1@" in m.metric_name
        }
        doc_records.append(
            {
                "doc": doc,
                "status": status,
                "calls": len(run_info.get("calls", [])),
                "latency_ms": latency_ms,
                "source_series": "retry" if (overrides and doc in overrides) else "original",
                "has_prediction": True,
                "scores": scores,
            }
        )

    zeros = runner._synthesize_failure_results(
        failure_entries=failed,
        evaluated_result_keys={("FREE", r.test_id) for r in predicted},
        test_cases_dict=cases,
        successful_results=predicted,
        pipeline_name="FREE",
        product_type="extract",
    )
    assert len(zeros) == len(failed) and len(zeros) + len(predicted) == len(doc_ids)
    all_agg = extract_f1_metrics(runner._aggregate_metrics(predicted + zeros))
    pred_agg = extract_f1_metrics(runner._aggregate_metrics(predicted)) if predicted else {}
    return {
        "docs": len(doc_ids),
        "predictions": len(predicted),
        "penalties": len(zeros),
        "status_counts": dict(status_counts),
        "all_attempts": all_agg,
        "predictions_only_diagnostic": pred_agg,
        "cases": doc_records,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Historical ExtractBench re-score with pinned scorer 09a83a2f")
    parser.add_argument("--hist-root", type=Path, default=Path.home() / "free-extractbench-20261215-1505")
    parser.add_argument("--eval-repo", type=Path, default=Path.home() / "extractbench-pilot-20261216/eval/ExtractBench")
    parser.add_argument(
        "--out",
        type=Path,
        default=Path.home() / "extractbench-pilot-20261216/historical-rescore/rescore_summary.json",
    )
    parser.add_argument(
        "--allow-offline",
        action="store_true",
        help="Allow running if HuggingFace Hub is unreachable (otherwise online v1.2 tree check is mandatory).",
    )
    args = parser.parse_args()

    # Verify pinned scorer commit BEFORE importing extract_bench
    scorer_commit = verify_scorer_repo(args.eval_repo)
    eval_src = str(args.eval_repo / "src")
    if eval_src not in sys.path:
        sys.path.insert(0, eval_src)

    from extract_bench.evaluation.evaluators.extract import ExtractEvaluator
    from extract_bench.evaluation.runner import EvaluationRunner

    ref_data = args.hist_root / ".scratch/bench/data"
    manifest = read_json(ref_data / "manifest.json")
    manifest_docs: dict[str, dict[str, str]] = manifest["docs"]
    all_ids = sorted(manifest_docs.keys())
    assert len(all_ids) == 370, f"Expected 370 docs, got {len(all_ids)}"

    v12_check = check_v12_dataset_equivalence(manifest["revision"], TARGET_V12_REV)
    if not v12_check.get("verified_online"):
        if not args.allow_offline:
            raise RuntimeError(f"v1.2 dataset online verification failed: {v12_check}")
    elif not v12_check.get("identical_root_tree"):
        raise RuntimeError(f"v1.2 dataset root tree mismatch vs historical: {v12_check['root_tree_diffs']}")

    proven_parse = load_proven_parse_failures(args.hist_root, manifest_docs)

    pdf_hashes = {}
    schema_hashes = {}
    test_json_hashes = {}
    for doc in all_ids:
        pdf_path = ref_data / "score" / f"{doc}.pdf"
        in_pdf = ref_data / "inputs" / doc / "input.pdf"
        schema_path = ref_data / "inputs" / doc / "schema.json"
        tj_path = ref_data / "score" / f"{doc}.test.json"
        h_pdf = sha256_file(pdf_path)
        assert h_pdf == manifest_docs[doc]["hash"], f"score pdf mismatch {doc}"
        if not in_pdf.is_file():
            raise FileNotFoundError(f"Missing input PDF for {doc}: {in_pdf}")
        assert sha256_file(in_pdf) == h_pdf, f"input pdf mismatch {doc}"
        if not schema_path.is_file():
            raise FileNotFoundError(f"Missing schema.json for {doc}: {schema_path}")
        h_sch = sha256_file(schema_path)
        assert h_sch == manifest_docs[doc]["schema"], f"schema mismatch {doc}"
        schema_hashes[doc] = h_sch
        pdf_hashes[doc] = h_pdf
        test_json_hashes[doc] = sha256_file(tj_path)
    assert len(schema_hashes) == 370, f"Expected 370 verified schemas, got {len(schema_hashes)}"

    ann_v12_check = verify_v12_annotations(all_ids, ref_data, TARGET_V12_REV, args.allow_offline)

    overrides = load_retry_overrides(args.hist_root)
    assert len(overrides) == 31, f"Expected 31 paired overrides, got {len(overrides)}"

    evaluator = ExtractEvaluator()
    with tempfile.TemporaryDirectory() as work, contextlib.redirect_stdout(sys.stderr):
        runner = EvaluationRunner(output_dir=Path(work))

        orig_all = score_dataset(runner, evaluator, ref_data, manifest_docs, all_ids, proven_parse, overrides=None)
        orig_by_split = {
            split: score_dataset(
                runner,
                evaluator,
                ref_data,
                manifest_docs,
                [d for d in all_ids if d.startswith(f"{split}/")],
                proven_parse,
                overrides=None,
            )
            for split in ("short", "medium", "long")
        }

        paired_all = score_dataset(runner, evaluator, ref_data, manifest_docs, all_ids, proven_parse, overrides=overrides)
        paired_by_split = {
            split: score_dataset(
                runner,
                evaluator,
                ref_data,
                manifest_docs,
                [d for d in all_ids if d.startswith(f"{split}/")],
                proven_parse,
                overrides=overrides,
            )
            for split in ("short", "medium", "long")
        }

    def compact(res: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in res.items() if k != "cases"}

    summary = {
        "generated_at": datetime.now(UTC).isoformat(),
        "scorer_commit": scorer_commit,
        "historical_dataset_revision": manifest["revision"],
        "v12_dataset_comparison": v12_check,
        "proven_parse_failures_count": len(proven_parse),
        "zero_new_inference": True,
        "input_integrity": {
            "total_docs": len(all_ids),
            "pdf_sha256_digest_of_sorted_map": hashlib.sha256(
                json.dumps(pdf_hashes, sort_keys=True).encode()
            ).hexdigest(),
            "schema_sha256_digest_of_sorted_map": hashlib.sha256(
                json.dumps(schema_hashes, sort_keys=True).encode()
            ).hexdigest(),
            "test_json_sha256_digest_of_sorted_map": hashlib.sha256(
                json.dumps(test_json_hashes, sort_keys=True).encode()
            ).hexdigest(),
            "annotations_v12_check": ann_v12_check,
        },
        "initial_370": {
            "all": compact(orig_all),
            "by_split": {k: compact(v) for k, v in orig_by_split.items()},
        },
        "paired_31_substitutions_diagnostic_only": {
            "note": "Diagnostic only: substitutes 31 RootUnanswered zero-call retries onto the 370 baseline.",
            "substitutions": len(overrides),
            "all": compact(paired_all),
            "by_split": {k: compact(v) for k, v in paired_by_split.items()},
        },
        "cases_initial": orig_all["cases"],
        "cases_paired": paired_all["cases"],
    }

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(
        json.dumps(
            {
                "scorer_commit": scorer_commit,
                "v12_dataset_comparison": v12_check,
                "proven_parse_failures_count": len(proven_parse),
                "initial_370": summary["initial_370"],
                "paired_31_diagnostic": summary["paired_31_substitutions_diagnostic_only"],
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
