"""Synthetic PaddleOCR-VL preparation checks without live models or network requests."""
from __future__ import annotations

import hashlib
import io
import itertools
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


def _reply(content: str, reason: str = "stop") -> vl.VlmReply:
    return vl.VlmReply(content, reason, 10, 100, 1.0)


def _read_page(boxes: list[dict], recognize, **config) -> tuple[vl.pr.PageDraft, int]:
    """Read a white 120x120 page with text rows at y=36..43 and y=76..83, inside the even thirds of the page."""
    image = Image.new("RGB", (120, 120), "white")
    for top in (36, 76):
        image.paste("black", (10, top, 110, top + 8))
    detector = Mock(spec=vl.DocLayoutClient)
    detector.detect.return_value = {"boxes": boxes}
    client = Mock(spec=vl.VllmClient)
    client.recognize.side_effect = recognize
    page, following = vl.process_page_image(
        page_number=1, page_image=image, size_pt=(60, 60), vllm=client, doclayout=detector,
        config=vl.PrepConfig(**config), next_crop_ordinal=5,
    )
    detector.detect.assert_called_once()
    assert detector.detect.call_args.kwargs["threshold"] == vl.DEFAULT_LAYOUT_THRESHOLD == 0.3
    return page, following


def test_skipped_weak_image_recovers_only_disjoint_readings_in_place() -> None:
    def region(label, box, score=0.8):
        return {"label": label, "coordinate": box, "score": score}

    head = region("text", [0, 0, 120, 10])
    foot = region("text", [0, 110, 120, 120])
    image = region("image", [0, 8, 80, 110], 0.4)
    table = region("table", [0, 10, 70, 60])
    caption = region("text", [0, 60, 70, 80])
    detector = Mock(spec=vl.DocLayoutClient)
    detector.detect.side_effect = [
        {"boxes": [head, image, image, foot]},
        {"boxes": [
            head, region("text", [0, 5, 65, 50]),  # overlaps an existing reading
            table, table, caption, region("image", [0, 80, 60, 90]),
            region("text", [85, 10, 100, 30]), foot,  # outside the skipped image
        ], "warnings": ["detector note"]},
    ]
    client = Mock(spec=vl.VllmClient)
    client.recognize.side_effect = [_reply("top"), _reply("<fcel>T<nl>"), _reply("caption"), _reply("bottom")]
    page, following = vl.process_page_image(
        page_number=1, page_image=Image.new("RGB", (120, 120)), size_pt=(60, 60),
        vllm=client, doclayout=detector, config=vl.PrepConfig(concurrency=1, layout_unclip_ratio=1.1),
        next_crop_ordinal=5,
    )
    first, retry = detector.detect.call_args_list
    assert first.kwargs["threshold"] == 0.3
    assert retry.kwargs == {**first.kwargs, "threshold": 0.5}
    assert [call.kwargs["task"] for call in client.recognize.call_args_list] == ["ocr", "table", "ocr", "ocr"]
    assert page.complete and following == 9
    assert "detector note" in page.warnings
    assert [s.text for s in page.segments] == ["top", "T", "caption", "bottom"]
    assert [c.crop for c in page.crops] == [5, 6, 7, 8]
    assert page.crops[1].source_px == (0, 10, 70, 60)
    assert page.crops[1].origin_pt == (0, 5)


def test_recovery_checks_membership_before_padding_and_overlap_after_padding() -> None:
    text = {"label": "text", "bbox": [0, 0, 180, 10]}
    image = {"label": "image", "bbox": [20, 40, 90, 120], "score": 0.4}
    outside = {"label": "text", "bbox": [91, 52, 105, 63]}
    overlaps = {"label": "text", "bbox": [30, 21, 60, 65]}
    inside = {"label": "table", "bbox": [21, 85, 60, 100]}
    retry = Mock(return_value={"boxes": [outside, overlaps, inside]})
    config = vl.PrepConfig(crop_padding_px=10)
    assert vl._recover_layout_regions([text, image], (180, 180), config, retry, []) == [text, inside]

    # A subpixel box can still yield a real crop after padding. It must reserve that space.
    thin = {"label": "text", "bbox": [40, 50, 40.4, 80]}
    retry = Mock(return_value={"boxes": [{"label": "text", "bbox": [34, 48, 57, 79]}]})
    assert vl._recover_layout_regions([text, thin, image], (180, 180), config, retry, []) == [text, thin, image]
    retry.assert_called_once_with(0.5)


@pytest.mark.parametrize(("mode", "expected"), [("layout", "ocr"), ("layout-spotting", "spotting")])
def test_merged_column_keeps_outer_lines_in_one_reading(mode: str, expected: str) -> None:
    merged = {"label": "text", "bbox": [20, 20, 90, 100], "score": 0.4}
    detector = Mock(spec=vl.DocLayoutClient)
    detector.detect.side_effect = [
        {"boxes": [merged]},
        {"boxes": [
            {"label": "text", "coordinate": [18, 14, 89, 46]},
            {"label": "text", "coordinate": [21, 65, 92, 110]},
        ]},
    ]
    client = Mock(spec=vl.VllmClient)
    quad = "".join(f"<|LOC_{i}|>" for i in [0, 0, 200, 0, 200, 200, 0, 200])
    client.recognize.return_value = _reply("column" if mode == "layout" else "column" + quad)
    page, following = vl.process_page_image(
        page_number=1, page_image=Image.new("RGB", (120, 120)), size_pt=(60, 60),
        vllm=client, doclayout=detector, config=vl.PrepConfig(mode=mode), next_crop_ordinal=5,
    )
    assert [c.kwargs["threshold"] for c in detector.detect.call_args_list] == [0.3, 0.5]
    client.recognize.assert_called_once()
    assert client.recognize.call_args.kwargs["task"] == expected
    assert client.recognize.call_args.args[0].size == (74, 96)
    assert page.complete and following == 6 and len(page.crops) == 1
    assert page.crops[0].source_px == (18, 14, 92, 110)
    assert page.crops[0].bbox_pt == (9, 7, 46, 55)
    assert "coordinate" not in merged and merged["bbox"] == [20, 20, 90, 100]


def test_margin_recovery_respects_padding_reading_order_and_recovered_figures() -> None:
    header = {"label": "header", "bbox": [10, 0, 100, 15]}
    table = {"label": "table", "bbox": [20, 30, 95, 90], "score": 0.35}
    figure = {"label": "image", "bbox": [0, 96, 120, 120], "score": 0.4}
    caption = {"label": "text", "bbox": [10, 105, 100, 110]}
    retry = Mock(return_value={"boxes": [
        {"label": "text", "bbox": [12, 19, 50, 50]},
        {"label": "table", "bbox": [25, 52, 101, 102]},
        caption,
    ]})
    config = vl.PrepConfig(crop_padding_px=3)
    result = vl._recover_layout_regions([header, table, figure], (120, 120), config, retry, [])
    retry.assert_called_once_with(0.5)
    assert result == [header, {**table, "coordinate": [12, 21, 101, 99]}, caption]
    assert vl._crop_rect(result[1]["coordinate"], (120, 120), 3) == (9, 18, 104, 102)


def test_secondary_table_extends_a_retained_table_without_a_duplicate_reading() -> None:
    title = {"label": "header", "bbox": [0, 0, 50, 12], "score": 0.3}
    table = {"label": "table", "bbox": [10, 20, 90, 85], "score": 0.8}
    retry = Mock(return_value={"boxes": [table, {"label": "table", "bbox": [50, 63, 85, 100]}]})
    assert vl._recover_layout_regions([title, table], (120, 120), vl.PrepConfig(), retry, []) == [
        title, {**table, "coordinate": [10, 20, 90, 100]},
    ]


def test_margin_match_requires_a_unique_original_majority_and_preserves_neighbours() -> None:
    text = {"label": "text", "bbox": [20, 20, 80, 80], "score": 0.4}
    other = {"label": "text", "bbox": [50, 20, 100, 80], "score": 0.4}
    seal = {"label": "seal", "bbox": [18, 45, 28, 50]}
    retry = Mock(return_value={"boxes": [
        {"label": "text", "bbox": [12, 38, 40, 58]},  # would engulf the seal
        {"label": "text", "bbox": [55, 10, 75, 35]},  # ambiguous
        {"label": "text", "bbox": [25, 60, 40, 100]},  # only half inside
        {"label": "formula", "bbox": [25, 55, 40, 85]},
    ]})
    boxes = [text, other, seal]
    assert vl._recover_layout_regions(boxes, (120, 120), vl.PrepConfig(), retry, []) == boxes


def test_margin_recovery_never_matches_against_an_already_expanded_crop() -> None:
    text = {"label": "text", "bbox": [20, 20, 80, 80], "score": 0.4}
    retry = Mock(return_value={"boxes": [
        {"label": "text", "bbox": [20, 10, 80, 40]},
        {"label": "text", "bbox": [20, 5, 80, 21]},
        {"label": "text", "bbox": [0, 20, 110, 80]},  # would more than double the original area
    ]})
    assert vl._recover_layout_regions([text], (120, 120), vl.PrepConfig(), retry, []) == [
        {**text, "coordinate": [20, 10, 80, 80]},
    ]


def test_failed_second_layout_keeps_current_text_but_cannot_claim_completion() -> None:
    detector = Mock(spec=vl.DocLayoutClient)
    detector.detect.side_effect = [
        {"boxes": [
            {"label": "text", "bbox": [0, 0, 10, 5]},
            {"label": "figure", "bbox": [0, 6, 10, 10], "score": 0.35},
        ]},
        RuntimeError("layout unavailable"),
    ]
    client = Mock(spec=vl.VllmClient)
    client.recognize.return_value = _reply("kept")
    page, following = vl.process_page_image(
        page_number=1, page_image=Image.new("RGB", (10, 10)), size_pt=(5, 5),
        vllm=client, doclayout=detector, config=vl.PrepConfig(), next_crop_ordinal=3,
    )
    assert not page.complete and following == 4
    assert [s.text for s in page.segments] == ["kept"]
    assert any("layout recovery failed" in w for w in page.warnings)


def test_figure_recovery_does_not_replace_whole_page_fallback_or_explicit_readings() -> None:
    image = {"label": "image", "bbox": [1, 1, 110, 100], "score": 0.35}
    page, _ = _read_page([image], lambda *args, **kwargs: _reply("entire page"))
    assert page.crops[0].source_px == (0, 0, 120, 120)
    text = {"label": "text", "bbox": [0, 100, 120, 120]}
    page, _ = _read_page([image, text], lambda *args, **kwargs: _reply("part"), ocr_figures=True)
    assert len(page.crops) == 2
    for score in (0.5, None):
        page, _ = _read_page([{**image, "score": score}, text], lambda *args, **kwargs: _reply("text"))
        assert len(page.crops) == 1
    detector = Mock()
    boxes = [text, image]
    config = vl.PrepConfig(layout_threshold=0.5)
    assert vl._recover_layout_regions(boxes, (120, 120), config, detector, []) == boxes
    detector.assert_not_called()


TABLE_BETWEEN_TEXTS = [
    {"label": "text", "coordinate": [0, 0, 120, 10]},
    {"label": "table", "coordinate": [0, 0, 120, 120], "score": 0.9},
    {"label": "text", "coordinate": [0, 110, 120, 120]},
]


def test_truncated_table_is_read_in_bands_that_keep_order_boxes_and_cost() -> None:
    bands: list[Image.Image] = []

    def recognize(image, *, task, max_tokens=None):
        if task == "ocr":
            return _reply("text")
        if image.height == 120:
            return _reply("<fcel>A" + "<lcel>" * 50, "length")
        bands.append(image)
        return _reply(f"<fcel>band {len(bands)}<nl>")

    page, following = _read_page(TABLE_BETWEEN_TEXTS, recognize)

    assert page.complete and following == 10
    assert [c.crop for c in page.crops] == [5, 6, 7, 8, 9] and [c.order for c in page.crops] == [0, 1, 2, 3, 4]
    assert [s.text for s in page.segments] == ["text", "band 1", "band 2", "band 3", "text"]
    tables = page.crops[1:4]
    assert tables[0].source_px[1] == 0 and tables[2].source_px[3] == 120
    for above, below in itertools.pairwise(tables):
        cut = above.source_px[3]
        assert cut == below.source_px[1]
        assert not any(top <= cut < top + 8 for top in (36, 76)), "a band cuts through a text row"
        assert above.bbox_pt[3] == below.bbox_pt[1] == below.origin_pt[1] == cut / 2
    # The truncated reply is part of the page's cost.
    assert [c.output_tokens for c in tables] == [200, 100, 100]
    assert any("crops 6-8 (table) were read in bands" in w for w in page.warnings)


@pytest.mark.parametrize(("bad", "cause"), [
    (_reply("<fcel>B<fcel>C<nl><fcel>D<nl>"), "malformed OTSL"),
    (_reply("<fcel>B", "length"), "finish_reason=length"),
    (_reply("", "error"), "finish_reason=error"),
    (_reply(""), "table recognition output contained neither HTML table nor OTSL"),
    (RuntimeError("down"), "RuntimeError: down"),
])
def test_failed_band_keeps_the_table_incomplete(bad, cause: str) -> None:
    replies = iter([_reply("<fcel>A", "length"), _reply("<fcel>A<nl>"), bad])
    page, following = _read_page([TABLE_BETWEEN_TEXTS[1]], lambda *a, **k: _next(replies))
    assert not page.complete and following == 6
    assert len(page.crops) == 1 and "truncated" in page.crops[0].incomplete
    assert f"band 2/3 failed: {cause}" in page.crops[0].incomplete
    assert page.crops[0].incomplete in page.warnings
    assert page.crops[0].output_tokens == (200 if isinstance(bad, Exception) else 300)


def test_first_band_failure_is_reported_even_without_a_reply() -> None:
    replies = iter([_reply("<fcel>A", "length"), RuntimeError("down")])
    page, _ = _read_page([TABLE_BETWEEN_TEXTS[1]], lambda *a, **k: _next(replies))
    assert not page.complete and "band 1/3 failed: RuntimeError: down" in page.crops[0].incomplete
    assert page.crops[0].output_tokens == 100


def test_empty_bands_cannot_erase_a_partial_reading_or_its_cost() -> None:
    replies = iter([_reply("<fcel>useful<nl>", "length")] + [_reply("<ecel><nl>"), _reply("")] * 3)
    page, following = _read_page(
        [TABLE_BETWEEN_TEXTS[1]], lambda *a, **k: _next(replies), mode="layout-spotting", table_spotting=True,
    )
    assert not page.complete and following == 6
    assert [s.text for s in page.segments] == ["useful"]
    crop, = page.crops
    assert crop.capped and crop.stop == "length" and "all 3 bands were empty" in crop.incomplete
    assert (crop.input_tokens, crop.output_tokens, crop.seconds) == (70, 700, 7.0)


def test_one_empty_band_does_not_invalidate_the_other_bands() -> None:
    replies = iter([_reply("<fcel>A", "length"), _reply("<fcel>A<nl>"), _reply("<ecel><nl>"), _reply("<fcel>B<nl>")])
    page, following = _read_page([TABLE_BETWEEN_TEXTS[1]], lambda *a, **k: _next(replies))
    assert page.complete and following == 8
    assert [s.text for s in page.segments] == ["A", "", "B"]


def _next(replies):
    reply = next(replies)
    if isinstance(reply, Exception):
        raise reply
    return reply


@pytest.mark.parametrize(("label", "bands"), [("table", 0), ("table", 1), ("table", 31), ("text", 3)])
def test_bands_can_be_disabled_and_only_apply_to_tables(label: str, bands: int) -> None:
    replies = iter([_reply("<fcel>A", "length")])
    page, _ = _read_page(
        [{"label": label, "coordinate": [0, 0, 120, 120]}], lambda *a, **k: _next(replies), table_bands=bands,
    )
    assert not page.complete and len(page.crops) == 1


@pytest.mark.parametrize("wrapped", [False, True])
def test_flat_line_box_keeps_text_and_spans_the_region(wrapped: bool) -> None:
    def line(text: str, x0: int, y0: int, x1: int, y1: int) -> str:
        quad = "".join(f"<|LOC_{n}|>" for n in (x0, y0, x1, y0, x1, y1, x0, y1))
        return f"<|TEXT_START|>{text}<|TEXT_END|><|LOC_BEGIN|>{quad}<|LOC_END|>" if wrapped else text + quad

    raw = line("low line", 100, 1000, 900, 1000) + line("normal", 0, 0, 500, 500)
    box = {"label": "text", "coordinate": [20, 40, 120, 60]}
    page, _ = _read_page([box], lambda *a, **k: _reply(raw), mode="layout-spotting")
    assert page.complete and [s.text for s in page.segments] == ["low line", "normal"]
    assert page.segments[0].bbox_pt == (15, 20, 55, 30)
    assert page.segments[1].bbox_pt == (10, 20, 35, 25)
    assert any("widened to the region" in w for w in page.warnings)

    # A box that must identify one table cell is never widened.
    lines, warnings, _ = vl.parse_spotting_output(raw, (100, 20))
    assert [spotted.text for spotted in lines] == ["normal"] and warnings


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
    assert recipe["text_rules"] == 6
    assert recipe["config"]["layout_threshold"] == 0.3 and recipe["config"]["table_bands"] == 3
    assert recipe["config"]["layout_merge_bboxes_mode"] == layout.DEFAULT_LAYOUT_MERGE_BBOXES_MODE
    assert recipe["config"]["layout_unclip_ratio"] == layout.DEFAULT_LAYOUT_UNCLIP_RATIO
    assert vl.main(batch) == 0
    assert json.loads((out / "prep_summary.json").read_text())["cases"][0]["status"] == "skipped_existing"
    for override in (["--spotting"], ["--layout-model", "other"], ["--ocr-revision", "b" * 40], ["--dpi", "300"],
                     ["--layout-threshold", "0.5"], ["--table-bands", "0"]):
        assert vl.main(batch + override) == 1
        assert json.loads((out / "prep_summary.json").read_text())["failed_cases"] == 1


@pytest.mark.parametrize("old_version", [3, 4, 5])
def test_skip_rejects_previous_recovery_rules(batch: list[str], tmp_path: Path, monkeypatch, old_version: int) -> None:
    with monkeypatch.context() as patch:
        patch.setattr(vl, "TEXT_RULES_VERSION", old_version)
        assert vl.main(batch) == 0
    result = tmp_path / "out/good/result/result.json"
    previous = result.read_bytes()
    assert vl.main(batch) == 1
    assert result.read_bytes() == previous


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
