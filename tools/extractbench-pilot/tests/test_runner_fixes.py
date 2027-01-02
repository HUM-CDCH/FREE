"""ExtractBench runner isolation, OCR recipe validation and batch parity."""
from __future__ import annotations

import copy
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, uuid5

import adapter_base
import adapter_constraints
import adapter_routing
import infer_base
import infer_pilot
import prep_pp_structurev3 as pps
import pypdfium2 as pdfium
import pytest
from kei_exp.kie import local_ocr

PILOT_DIR = Path(__file__).resolve().parents[1]

HEX64_A = "a" * 64
HEX64_B = "b" * 64
SHA40_A = "5" * 40


def test_compatible_pilot_uses_local_count_and_refuses_unpinned_frozen_runs(tmp_path):
    chat = infer_pilot.Local(compatible_context_tokens=32768, seed=7)
    payload = chat.request_body(system="S", user="É", schema=None)
    assert "chat_template_kwargs" not in payload and payload["seed"] == 7
    counter = infer_pilot.TimedTokenCounter(infer_pilot.tokens.CompatibleCounter(chat))
    assert counter.upper_bound and counter.context_tokens == 32768
    assert counter.request_tokens("S", "É") > 1024
    with pytest.raises(PermissionError, match="original tokenizer"):
        infer_pilot.run_case(case_id="holdout", doc_dir=tmp_path, dest_dir=tmp_path / "out",
                             compatible_context_tokens=32768)
    with pytest.raises(PermissionError, match="original tokenizer"):
        infer_pilot.run_batch_cases([{"case_id": "holdout", "doc_dir": tmp_path, "dest_dir": tmp_path / "out"}],
                                     compatible_context_tokens=32768)


def _make_blind_doc(doc_dir: Path) -> Path:
    doc_dir.mkdir(parents=True, exist_ok=True)
    pdf_path = doc_dir / "input.pdf"
    pdf_doc = pdfium.PdfDocument.new()
    try:
        pdf_doc.new_page(612.0, 792.0)
        pdf_doc.save(str(pdf_path))
    finally:
        pdf_doc.close()
    (doc_dir / "schema.json").write_text(
        json.dumps({"type": "object", "properties": {"title": {"type": "string"}}}),
        encoding="utf-8",
    )
    return pdf_path


def _make_pps_parse(pdf_path: Path, parse_dir: Path) -> None:
    pps.prepare_pdf_with_runner(
        pdf_path=pdf_path,
        parse_dir=parse_dir,
        config=pps.PPStructureConfig(dpi=250, device="cpu"),
        predict_page=lambda _img: [
            {"parsing_res_list": [{"block_label": "doc_title", "block_content": "Synthetic Title", "block_bbox": [50, 50, 800, 140]}]}
        ],
        rendered_pages=(1, [(1, (612.0, 792.0), (2125, 2750), "img1", None)]),
        versions={"paddleocr": "3.8.0", "paddlex": "3.8.0", "paddlepaddle": "3.4.0", "python": "3.12.0"},
        model_hashes={"PP-DocLayout_plus-L/weights.pdiparams": HEX64_A},
        models_meta={},
    )


@pytest.mark.parametrize("module_name", ["infer_pilot", "infer_base"])
def test_runners_set_kei_no_dotenv_not_free_desktop_on_import(module_name: str) -> None:
    env = {k: v for k, v in os.environ.items() if k not in ("FREE_DESKTOP", "KEI_NO_DOTENV", "FREE_SCAN_MARKS")}
    env["KEI_NO_DOTENV"] = "0"
    src_dir = PILOT_DIR.parents[1] / "apps" / "parsing_service" / "src"
    code = (
        "import os, sys; "
        f"sys.path.insert(0, {str(src_dir)!r}); "
        f"sys.path.insert(0, {str(PILOT_DIR)!r}); "
        f"import {module_name}; "
        "assert os.environ.get('KEI_NO_DOTENV') == '1', os.environ.get('KEI_NO_DOTENV'); "
        "assert 'FREE_DESKTOP' not in os.environ, os.environ.get('FREE_DESKTOP'); "
        "assert 'FREE_SCAN_MARKS' not in os.environ, os.environ.get('FREE_SCAN_MARKS')"
    )
    proc = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, check=False)
    assert proc.returncode == 0, f"stderr={proc.stderr}\nstdout={proc.stdout}"


@pytest.mark.parametrize("runner_mod", [infer_pilot, infer_base])
def test_runner_scan_marks_scope_binds_and_restores_env(runner_mod: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    with runner_mod._scan_marks_scope("off"):
        assert os.environ.get("FREE_SCAN_MARKS") == "0"
    assert "FREE_SCAN_MARKS" not in os.environ

    monkeypatch.setenv("FREE_SCAN_MARKS", "original")
    with pytest.raises(RuntimeError), runner_mod._scan_marks_scope("on"):
        assert os.environ.get("FREE_SCAN_MARKS") == "1"
        raise RuntimeError("boom")
    assert os.environ.get("FREE_SCAN_MARKS") == "original"

    with pytest.raises(ValueError, match="scan_marks"), runner_mod._scan_marks_scope("maybe"):
        pass


# ---------------------------------------------------------------------------
# 3. Fail-closed _validate_recipe_ocr across all transcribers
# ---------------------------------------------------------------------------


def _valid_rapidocr_recipe() -> dict[str, Any]:
    return {
        "transcriber": "rapidocr",
        "model": "PP-OCRv5-Small",
        "repo": "RapidAI/RapidOCR",
        "dpi": 180,
        "crop_dpi": 180,
        "page_source": "pdf",
        "versions": {"rapidocr": "3.4.0", "onnxruntime": "1.20.1"},
        "model_hashes": {"det.onnx": HEX64_A, "rec.onnx": HEX64_B},
        "ocr_revision": "rapidocr-rev-1",
    }


def _valid_pp_structurev3_recipe() -> dict[str, Any]:
    return {
        "result_version": 5,
        "source_sha256": HEX64_A,
        "transcriber": "pp_structurev3",
        "model": "PP-StructureV3",
        "repo": "PaddlePaddle/PP-StructureV3",
        "dpi": 250,
        "crop_dpi": 250,
        "cut": "none",
        "layout_model": "PP-DocLayout_plus-L",
        "page_source": "pdf",
        "config": {"dpi": 250},
        "models": {"pipeline": {"id": "PP-StructureV3"}},
        "model_hashes": {"PP-DocLayout_plus-L/inference.pdiparams": HEX64_A},
        "versions": {"paddleocr": "3.8.0", "paddlex": "3.8.0", "paddlepaddle-gpu": "3.4.0"},
        "ocr_revision": f"sha256:{HEX64_B}",
        "text_rules": 1,
    }


def _valid_paddleocr_vl_recipe(*, cut: str = "pp_doclayout") -> dict[str, Any]:
    return {
        "result_version": 5,
        "source_sha256": HEX64_A,
        "transcriber": "paddleocr_vl",
        "model": "PaddleOCR-VL-1.8",
        "repo": "PaddlePaddle/PaddleOCR-VL-1.8",
        "dpi": 250,
        "crop_dpi": 250,
        "cut": cut,
        "layout_model": "PP-DocLayoutV4" if cut == "pp_doclayout" else None,
        "page_source": "pdf",
        "config": {"mode": "layout" if cut == "pp_doclayout" else "spotting"},
        "models": {"vlm": {"model_id": "PaddlePaddle/PaddleOCR-VL-1.8"}},
        "model_hashes": {},
        "versions": {"vllm": "0.35.0", "python": "3.13.0"},
        "ocr_revision": SHA40_A,
        "text_rules": 1,
    }


def test_validate_recipe_ocr_valid_cases_all_supported_transcribers_including_vlm() -> None:
    infer_pilot._validate_recipe_ocr({"transcriber": "native", "model": None}, ocr_model="surya", ocr_revision="rev1")
    infer_pilot._validate_recipe_ocr(
        {"transcriber": "surya", "repo": "datalab-to/surya-ocr-2", "model": "surya", "ocr_revision": "rev1"},
        ocr_model="datalab-to/surya-ocr-2",
        ocr_revision="rev1",
    )
    infer_pilot._validate_recipe_ocr(
        {"transcriber": "hybrid", "repo": "datalab-to/surya-ocr-2", "model": "surya", "ocr_revision": "rev1"},
        ocr_model="surya",
        ocr_revision="rev1",
    )
    # vlm (e.g. Granite Docling) supported without regression
    infer_pilot._validate_recipe_ocr(
        {
            "transcriber": "vlm",
            "model": "granite_docling_v2_2b",
            "repo": "ibm-granite/granite-docling-v2-2b",
            "ocr_revision": "granite-rev-1",
        },
        ocr_model="ibm-granite/granite-docling-v2-2b",
        ocr_revision="granite-rev-1",
    )
    infer_pilot._validate_recipe_ocr(_valid_rapidocr_recipe(), ocr_model="PP-OCRv5-Small", ocr_revision="rapidocr-rev-1")
    infer_pilot._validate_recipe_ocr(
        _valid_pp_structurev3_recipe(), ocr_model="PaddlePaddle/PP-StructureV3", ocr_revision=f"sha256:{HEX64_B}"
    )
    infer_pilot._validate_recipe_ocr(
        _valid_paddleocr_vl_recipe(cut="pp_doclayout"),
        ocr_model="PaddlePaddle/PaddleOCR-VL-1.8",
        ocr_revision=SHA40_A,
    )
    infer_pilot._validate_recipe_ocr(
        _valid_paddleocr_vl_recipe(cut="none"),
        ocr_model="PaddleOCR-VL-1.8",
        ocr_revision=SHA40_A,
    )


@pytest.mark.parametrize(
    "bad_recipe, ocr_model, ocr_revision",
    [
        ("not-a-dict", "", ""),
        ({}, "", ""),
        ({"transcriber": ""}, "", ""),
        ({"transcriber": "mystery_ocr", "model": "x"}, "", ""),
        ({"transcriber": "native", "model": "surya"}, "", ""),
        ({"transcriber": "surya", "repo": "other", "model": "other"}, "datalab-to/surya-ocr-2", ""),
        ({"transcriber": "hybrid", "repo": "datalab-to/surya-ocr-2", "ocr_revision": "wrong"}, "datalab-to/surya-ocr-2", "expected"),
        # vlm missing model or repo or mismatched model/revision
        ({"transcriber": "vlm", "model": "", "repo": "ibm-granite/granite-docling-v2-2b"}, "", ""),
        ({"transcriber": "vlm", "model": "granite_docling_v2_2b", "repo": ""}, "", ""),
        ({"transcriber": "vlm", "model": "granite_docling_v2_2b", "repo": "ibm-granite/granite-docling-v2-2b"}, "other/model", ""),
    ],
)
def test_validate_recipe_ocr_rejects_unknown_native_surya_hybrid_vlm_tampering(
    bad_recipe: Any, ocr_model: str, ocr_revision: str
) -> None:
    with pytest.raises(ValueError if isinstance(bad_recipe, dict) else TypeError):
        infer_pilot._validate_recipe_ocr(bad_recipe, ocr_model=ocr_model, ocr_revision=ocr_revision)


@pytest.mark.parametrize(
    "mutator",
    [
        lambda r: r.pop("dpi"),
        lambda r: r.__setitem__("dpi", 0),
        lambda r: r.__setitem__("dpi", True),
        lambda r: r.__setitem__("crop_dpi", 300),
        lambda r: r.__setitem__("model", ""),
        lambda r: r.__setitem__("versions", {}),
        lambda r: r["versions"].__setitem__("rapidocr", None),
        lambda r: r["versions"].__setitem__("onnxruntime", "unknown"),  # placeholder
        lambda r: r["versions"].pop("onnxruntime"),
        lambda r: r["versions"].pop("rapidocr"),
        lambda r: r["model_hashes"].__setitem__("det.onnx", "not-a-sha256"),
        lambda r: (r.pop("model_hashes"), r.pop("ocr_revision")),
    ],
)
def test_validate_recipe_ocr_rejects_tampered_rapidocr(mutator: Any) -> None:
    recipe = copy.deepcopy(_valid_rapidocr_recipe())
    mutator(recipe)
    with pytest.raises(ValueError):
        infer_pilot._validate_recipe_ocr(recipe, ocr_model="", ocr_revision="")


@pytest.mark.parametrize(
    "mutator",
    [
        lambda r: r.__setitem__("result_version", 4),
        lambda r: (r.__setitem__("dpi", 300), r.__setitem__("crop_dpi", 300)),  # pinned dpi=250
        lambda r: r.__setitem__("page_source", "book"),  # page_source=pdf
        lambda r: r.pop("repo"),
        lambda r: r.pop("layout_model"),
        lambda r: r.pop("config"),
        lambda r: r.pop("models"),
        lambda r: r.__setitem__("text_rules", 0),
        lambda r: r["versions"].pop("paddlepaddle-gpu"),
        lambda r: (r["versions"].pop("paddleocr"), r["versions"].pop("paddlex")),
        lambda r: r["versions"].__setitem__("paddleocr", ""),
        lambda r: r.pop("model_hashes"),
        lambda r: r.__setitem__("model_hashes", {}),  # pseudo-repo without model hashes rejected
        lambda r: r["model_hashes"].__setitem__("bad", "deadbeef"),
        lambda r: r.__setitem__("ocr_revision", "paddleocr-unknown"),  # placeholder
    ],
)
def test_validate_recipe_ocr_rejects_tampered_pp_structurev3(mutator: Any) -> None:
    recipe = copy.deepcopy(_valid_pp_structurev3_recipe())
    mutator(recipe)
    with pytest.raises(ValueError):
        infer_pilot._validate_recipe_ocr(recipe, ocr_model="", ocr_revision="")


@pytest.mark.parametrize(
    "mutator",
    [
        lambda r: r.__setitem__("layout_model", None),
        lambda r: r.__setitem__("result_version", 4),
        lambda r: (r.__setitem__("dpi", 180), r.__setitem__("crop_dpi", 180)),  # dpi=250
        lambda r: r["config"].__setitem__("mode", "invalid_mode"),  # mode validation
        lambda r: r.__setitem__("cut", "none"),  # layout mode requires cut=pp_doclayout
        lambda r: r["versions"].pop("vllm"),
        lambda r: r["versions"].__setitem__("vllm", "openai-compatible"),  # placeholder
        lambda r: r["versions"].__setitem__("vllm", None),
        lambda r: r.pop("model_hashes"),
        lambda r: r["model_hashes"].__setitem__("vlm/model.safetensors", "xyz"),
        lambda r: r.__setitem__("ocr_revision", "PaddlePaddle/PaddleOCR-VL-1.8@main"),  # @main
        lambda r: r.__setitem__("ocr_revision", "main"),  # mutable ref
        lambda r: (r.__setitem__("model_hashes", {"layout/w.pdiparams": HEX64_A}), r.pop("ocr_revision")),  # layout-only digest rejected!
        lambda r: r.__setitem__("ocr_revision", ""),
    ],
)
def test_validate_recipe_ocr_rejects_tampered_paddleocr_vl(mutator: Any) -> None:
    recipe = copy.deepcopy(_valid_paddleocr_vl_recipe(cut="pp_doclayout"))
    mutator(recipe)
    with pytest.raises(ValueError):
        infer_pilot._validate_recipe_ocr(recipe, ocr_model="", ocr_revision="")


# ---------------------------------------------------------------------------
# Freeze bindings and batch summaries
# ---------------------------------------------------------------------------


def test_freeze_bindings_and_control_provenance_include_scan_marks_and_files() -> None:
    assert "scan_marks" in infer_pilot.OPTIONAL_FREEZE_CONFIG_KEYS
    assert "scan_marks" in infer_base.OPTIONAL_FREEZE_CONFIG_KEYS
    assert "files.py" in infer_base.CONTROL_PROVENANCE_MODULES
    assert "apps/parsing_service/src/kei_exp/files.py" in infer_pilot.CRITICAL_V4_REPO_FILES
    assert "paddle_result.py" in infer_pilot.CRITICAL_V4_PILOT_FILES
    for module in ("kie/local_ocr.py", "kie/vision/rapid.py", "kie/vision/desktop_rapidocr.json"):
        assert module in infer_base.CONTROL_PROVENANCE_MODULES
        assert f"apps/parsing_service/src/kei_exp/{module}" in infer_pilot.CRITICAL_V4_REPO_FILES

    _, _, _, base_binding, startup_binding = infer_pilot._build_startup_binding(
        model="Qwen/Qwen4-35B-A3B-FP8",
        ocr_model="PaddlePaddle/PP-StructureV3",
        ocr_revision="",
        strategy_mode="auto",
        adapter_name="routing",
        article_options={},
        row_blocks="auto",
        limit_seconds=300.0,
        reserve_seconds=10.0,
        prep_mode="warm_shared_prep",
        max_prep_workers=1,
        chunks=1,
        seed=0,
        scan_marks="on",
    )
    assert base_binding["scan_marks"] == "on"
    assert startup_binding["scan_marks"] == "on"
    assert startup_binding["unified_options"] == {
        **infer_pilot.run.historical_options("catalog")["unified"], "row_blocks": "auto",
    }


@pytest.mark.parametrize("adapter", [adapter_base, adapter_constraints, adapter_routing])
@pytest.mark.parametrize("with_rows", [False, True])
def test_document_citations_project_once_with_or_without_rows(adapter, with_rows):
    name = "__free_meta__title"
    title_id = str(uuid5(NAMESPACE_URL, json.dumps(("title",))))
    result = {
        "records": [{"title": "Row", name: "Header"}] if with_rows else [],
        "schema": {"schemaNodes": [
            {"id": title_id, "name": name, "valueSource": "document"},
            {"id": "row", "name": "title"},
        ]},
        "document_values": {name: "Header"},
        "evidence": [
            {"path": ["document_values", name], "page": 2, "bbox_pt": [10, 20, 90, 50]},
            {"path": ["document_values", "title"], "page": 3},
            {"path": ["records", 0, "title"], "page": 1},
        ],
    }
    sizes = {2: (100, 100)}
    projected = adapter.project("rows", result, sizes)
    assert projected["extracted_data"] == {"title": "Header", "rows": [{"title": "Row"}] if with_rows else []}
    assert projected["field_citations"] == [
        {"field_path": "title", "page": 2, "bbox": [0.1, 0.2, 0.8, 0.3]},
        *([{"field_path": "rows[0].title", "page": 1, "bbox": None}] if with_rows else []),
    ]
    if adapter is adapter_routing:
        replaced = adapter.project("rows", result, sizes, metadata_result={"records": [{"title": "Other"}]})
        assert all(link["field_path"] != "title" for link in replaced["field_citations"])


def test_infer_pilot_cli_prep_dir_single_and_batch_with_mixed_scan_marks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)

    doc1 = tmp_path / "corpus" / "case_1"
    doc2 = tmp_path / "corpus" / "case_2"
    pdf1 = _make_blind_doc(doc1)
    pdf2 = _make_blind_doc(doc2)

    prep_root = tmp_path / "parses"
    _make_pps_parse(pdf1, prep_root / "case_1")
    _make_pps_parse(pdf2, prep_root / "case_2")

    observed_modes: list[tuple[str, str | None, bool]] = []

    class _DummyChat:
        def __init__(self, **_kw: Any) -> None:
            self.end = float("inf")
            self.max_tokens = 8192
            self.tally: list[Any] = []
            self.llm_seconds = 0.0

        def llm_wall_seconds(self) -> float:
            return 0.0

        def close(self) -> None:
            pass

    class _DummyCounter:
        context_tokens = 32768
        upper_bound = False
        _serving = b"\x01\x02"

        def request_tokens(self, *_args: Any, **_kwargs: Any) -> int:
            return 100

        def identity(self) -> dict[str, Any]:
            return {"source": "dummy"}

    def _fake_dispatch(_run_dir, ev, req, _chat, **_kwargs):
        observed_modes.append((ev.passages[0].id, os.environ.get("FREE_SCAN_MARKS"), local_ocr.available()))
        return {
            "schema": req.schema_.model_dump(mode="json") if hasattr(req, "schema_") else req.schema,
            "records": [{"title": "Synthetic Title"}],
            "evidence": [
                {
                    "path": ["records", 0, "title"],
                    "record": 0,
                    "value": "Synthetic Title",
                    "page": 1,
                    "segment": ev.passages[0].id,
                    "bbox_pt": list(ev.passages[0].bbox_pt),
                }
            ],
            "issues": [],
            "complete": True,
        }

    monkeypatch.setattr(infer_pilot, "Local", _DummyChat)
    monkeypatch.setattr(infer_pilot.tokens, "counter_for", lambda _chat, **_kw: _DummyCounter())
    monkeypatch.setattr(infer_pilot.run, "dispatch", _fake_dispatch)

    # 1) Single-doc CLI with --prep-dir pointing to root (resolves <prep-dir>/<case>) and --scan-marks on
    single_dest = tmp_path / "out_single"
    rc = infer_pilot.main([
        "--case", "case_1",
        "--doc-dir", str(doc1),
        "--dest-dir", str(single_dest),
        "--prep-dir", str(prep_root),
        "--ocr-model", "PaddlePaddle/PP-StructureV3",
        "--adapter", "constraints",
        "--strategy", "article",
        "--scan-marks", "on",
    ])
    assert rc == 0
    single_run = json.loads((single_dest / "run.json").read_text(encoding="utf-8"))
    assert single_run["status"] == "complete"
    assert single_run["scan_marks"] == "on"
    assert single_run["scan_marks_available"] is True
    assert observed_modes[-1][1:] == ("1", True)
    assert "FREE_SCAN_MARKS" not in os.environ

    # 2) Batch CLI with --batch-manifest + --prep-dir + per-case mixed scan_marks
    batch_dest1 = tmp_path / "out_batch" / "case_1"
    batch_dest2 = tmp_path / "out_batch" / "case_2"
    manifest_path = tmp_path / "batch_manifest.json"
    manifest_path.write_text(
        json.dumps([
            {"case": "case_1", "doc_dir": str(doc1), "dest_dir": str(batch_dest1), "scan_marks": "off"},
            {"case": "case_2", "doc_dir": str(doc2), "dest_dir": str(batch_dest2), "scan_marks": "on"},
        ]),
        encoding="utf-8",
    )
    summary = infer_pilot.run_batch_cases(
        [
            {"case": "case_1", "doc_dir": str(doc1), "dest_dir": str(batch_dest1), "parse_dir": str(prep_root / "case_1"), "scan_marks": "off"},
            {"case": "case_2", "doc_dir": str(doc2), "dest_dir": str(batch_dest2), "parse_dir": str(prep_root / "case_2"), "scan_marks": "on"},
        ],
        ocr_model="PaddlePaddle/PP-StructureV3",
        adapter_name="constraints",
        strategy_override="article",
        scan_marks="off",
    )
    assert summary["scan_marks"] == "mixed"
    assert summary["scan_marks_values"] == ["off", "on"]
    assert summary["scan_marks_available"] == "mixed"
    assert summary["cache_mode"] == "warm_shared_prep"
    assert [r["scan_marks"] for r in summary["results"]] == ["off", "on"]

    # Also exercise main() with --batch-manifest + --prep-dir directly
    batch_cli_dest1 = tmp_path / "out_batch_cli" / "case_1"
    manifest_cli = tmp_path / "batch_cli_manifest.json"
    manifest_cli.write_text(
        json.dumps([{"case": "case_1", "doc_dir": str(doc1), "dest_dir": str(batch_cli_dest1)}]),
        encoding="utf-8",
    )
    rc_batch = infer_pilot.main([
        "--batch-manifest", str(manifest_cli),
        "--prep-dir", str(prep_root),
        "--ocr-model", "PaddlePaddle/PP-StructureV3",
        "--adapter", "constraints",
        "--strategy", "article",
        "--scan-marks", "off",
    ])
    assert rc_batch == 0
    cli_run = json.loads((batch_cli_dest1 / "run.json").read_text(encoding="utf-8"))
    assert cli_run["status"] == "complete"
    assert cli_run["scan_marks"] == "off"
    assert cli_run["scan_marks_available"] is False
