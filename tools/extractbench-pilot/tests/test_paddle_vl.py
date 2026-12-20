"""Synthetic PaddleOCR-VL preparation checks without live models or network requests."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
from unittest.mock import Mock

import paddle_doclayout_server as layout
import prep_paddleocr_vl as vl
import pypdfium2 as pdfium
import pytest
from PIL import Image


def test_model_alias_uses_loaded_processor_and_requires_exact_root() -> None:
    client = vl.VllmClient(model="alias", model_id=vl.DEFAULT_MODEL_ID)
    body = client.build_request_body(Image.new("RGB", (40, 40)), task="table")
    assert body["model"] == "alias"
    assert body["skip_special_tokens"] is False
    assert "size" in body["mm_processor_kwargs"]
    with pytest.raises(ValueError, match="root"):
        vl.verify_served_model(
            {"vllm_version": "0.35.0", "models": [{"id": "alias", "root": "other/" + vl.DEFAULT_MODEL_ID}]},
            served_model="alias", model_id=vl.DEFAULT_MODEL_ID,
        )


def test_layout_hashes_use_exact_model_and_refuse_truncation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (layout.DEFAULT_MODEL, layout.DEFAULT_MODEL + "-old"):
        folder = tmp_path / "official_models" / name
        folder.mkdir(parents=True)
        (folder / "inference.pdiparams").write_bytes(name.encode())
    assert layout.discover_model_hashes(layout.DEFAULT_MODEL, [tmp_path]) == {
        f"{layout.DEFAULT_MODEL}/inference.pdiparams": hashlib.sha256(layout.DEFAULT_MODEL.encode()).hexdigest(),
    }
    monkeypatch.setattr(layout, "MAX_HASHED_FILES", 0)
    with pytest.raises(ValueError, match="partial"):
        layout.discover_model_hashes(layout.DEFAULT_MODEL, [tmp_path])


def _table_page(*replies: vl.VlmReply) -> vl.pr.PageDraft:
    detector = Mock(spec=vl.DocLayoutClient)
    detector.detect.return_value = {"boxes": [{"label": "table", "coordinate": [0, 0, 100, 100]}]}
    client = Mock(spec=vl.VllmClient)
    client.recognize.side_effect = replies
    page, _ = vl.process_page_image(
        page_number=1, page_image=Image.new("RGB", (100, 100)), size_pt=(100, 100),
        vllm=client, doclayout=detector, config=vl.PrepConfig(mode="layout-spotting", table_spotting=len(replies) == 2),
    )
    return page


def test_incomplete_table_spotting_cannot_prove_unique_geometry() -> None:
    quad = "".join(f"<|LOC_{i}|>" for i in [0, 0, 200, 0, 200, 200, 0, 200])
    primary = vl.VlmReply("<fcel>A<nl>", "stop", 1, 1, 0.1)
    for partial, reason in (("A" + quad, "length"), ("A" + quad + "A", "stop")):
        page = _table_page(primary, vl.VlmReply(partial, reason, 1, 1, 0.1))
        assert page.complete and page.segments[0].table.cells[0].text == "A"
        assert page.segments[0].table.cells[0].bbox_pt is None
        assert any("spotting ignored" in msg for msg in page.warnings)


def test_failed_primary_or_malformed_otsl_prevents_completion() -> None:
    for reason in ("error", None):
        assert not _table_page(vl.VlmReply("", reason, 0, 0, 0.1)).complete
    page = _table_page(vl.VlmReply("<fcel>A<fcel>B<nl><fcel>C<nl>", "stop", 1, 1, 0.1))
    assert not page.complete and "malformed OTSL" in page.crops[0].incomplete


@pytest.fixture
def batch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    case = tmp_path / "cases" / "good"
    case.mkdir(parents=True)
    doc = pdfium.PdfDocument.new()
    try:
        doc.new_page(60, 60)
        doc.save(str(case / "input.pdf"))
    finally:
        doc.close()

    service = layout.LayoutService()
    info = service.info()
    info.update(ready=True, model_files_sha256={"inference.pdiparams": "1" * 64})
    monkeypatch.setattr(vl.DocLayoutClient, "info", lambda self: info)
    monkeypatch.setattr(vl.DocLayoutClient, "detect", lambda *args, **kwargs: {"boxes": []})
    monkeypatch.setattr(vl.VllmClient, "probe_server_info", lambda self: {
        "vllm_version": "0.35.0", "models": [{"id": self.model, "root": self.model_id}],
    })
    monkeypatch.setattr(vl.VllmClient, "recognize", lambda *args, **kwargs: vl.VlmReply("A", "stop", 1, 1, 0.1))
    return [
        "--corpus-dir", str(case.parent), "--out-root", str(tmp_path / "out"), "--skip-existing",
        "--model", vl.DEFAULT_MODEL_ID, "--layout-model", layout.DEFAULT_MODEL, "--ocr-revision", "a" * 40,
    ]


def test_skip_requires_exact_recipe(batch: list[str], tmp_path: Path) -> None:
    out = tmp_path / "out"
    assert vl.main(batch) == 0
    recipe = json.loads((out / "good/result/result.json").read_text())["recipe"]
    assert recipe["config"]["skip_special_tokens_structured"] is False
    assert recipe["config"]["layout_merge_bboxes_mode"] == layout.DEFAULT_LAYOUT_MERGE_BBOXES_MODE
    assert recipe["config"]["layout_unclip_ratio"] == layout.DEFAULT_LAYOUT_UNCLIP_RATIO
    assert vl.main(batch) == 0
    assert json.loads((out / "prep_summary.json").read_text())["cases"][0]["status"] == "skipped_existing"
    for override in (["--spotting"], ["--layout-model", "other"], ["--ocr-revision", "b" * 40], ["--dpi", "300"]):
        assert vl.main(batch + override) == 1
        assert json.loads((out / "prep_summary.json").read_text())["failed_cases"] == 1


def test_manifests_isolate_missing_input_and_protect_destinations(batch: list[str], tmp_path: Path) -> None:
    manifest = tmp_path / "cases.json"
    argv = batch + ["--manifest", str(manifest)]
    manifest.write_text(json.dumps([{"case": "missing"}, {"case": "good"}]))
    assert vl.main(argv) == 1
    rows = json.loads((tmp_path / "out/prep_summary.json").read_text())["cases"]
    assert [row["status"] for row in rows] == ["error", "success"]
    for duplicate in ("good", "../other"):
        manifest.write_text(json.dumps([{"case": "good"}, {"case": duplicate}]))
        with pytest.raises(ValueError, match="Duplicate|Invalid"):
            vl.main(argv + ["--overwrite"])


def test_layout_keeps_temporary_page_until_prediction_finishes():
    service = layout.LayoutService()
    paths = []

    def predict(path, **kwargs):
        paths.append(Path(path))
        assert paths[-1].is_file()
        assert kwargs["layout_nms"] is True
        yield {"boxes": [{"label": "text", "coordinate": [0, 0, 2, 2]}]}

    service._ready = True
    service._predictor = Mock(predict=predict)
    with io.BytesIO() as data:
        Image.new("RGB", (4, 4)).save(data, format="PNG")
        result = service.predict_image_bytes(data.getvalue())
    assert result["boxes"][0]["label"] == "text"
    assert not paths[0].exists()
