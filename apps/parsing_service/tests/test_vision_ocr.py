"""The scan index is optional evidence. No network, provider secrets or OCR diagnostics."""
from collections import OrderedDict
import hashlib
import io
import json
import os
import tomllib
import zipfile
from pathlib import Path
import subprocess
from types import SimpleNamespace

import numpy as np
import pytest

from kei_exp.kie import local_ocr
from kei_exp.kie.vision import page_index, rapid


@pytest.fixture
def ink(monkeypatch):
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    monkeypatch.setattr(page_index, "_OCR_PAGE_CACHE", OrderedDict())
    image = np.full((32, 32), 255, dtype=np.uint8)
    image[2:6, 2:6] = 0
    return image


def test_isolated_scan_excludes_environment_and_respects_consent_before_cache(ink, monkeypatch):
    calls = []
    monkeypatch.setenv("MODEL_API_KEY", "synthetic")
    monkeypatch.setenv("PYTHONPATH", "synthetic")

    def read(command, **kw):
        calls.append(command)
        assert command[1:] == ["-I", "-B", str(Path(rapid.__file__))]
        assert kw["input"].startswith(b"P5") and kw["check"] and 0 < kw["timeout"] <= 45
        assert kw["stderr"] == subprocess.DEVNULL
        assert "MODEL_API_KEY" not in kw["env"] and "PYTHONPATH" not in kw["env"]
        return SimpleNamespace(stdout=(
            b'[["outside",0,0,35,10,1,0.9],["invalid",0,0,10,10,1,NaN],'
            b'["blank",20,20,30,30,1,0.9],["valid",0,0,10,10,1,0.9]]'
        ))

    monkeypatch.setattr(local_ocr.subprocess, "run", read)
    for _ in range(2):
        words = page_index.read_page_words(ink)
        assert [w.text for w in words] == ["valid"]
    for disabled in ("0", "unknown"):
        monkeypatch.setenv("FREE_SCAN_MARKS", disabled)
        assert not page_index.read_page_words(ink)
    monkeypatch.delenv("FREE_SCAN_MARKS")
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.delenv("FREE_RAPIDOCR_DIR", raising=False)
    assert not page_index.read_page_words(ink)
    assert len(calls) == 1


def test_queued_pdf_pages_get_their_full_read_budget_without_extending_crop_deadlines(ink, monkeypatch):
    elapsed = 0.0
    reads = []

    class Slot:
        def acquire(self, timeout):
            nonlocal elapsed
            # Simulate the fourth page behind three 12-second reads.
            elapsed += 36
            return timeout == -1 or timeout >= 36

        def release(self):
            pass

    def run(*args, **kwargs):
        nonlocal elapsed
        reads.append(kwargs["timeout"])
        if kwargs["timeout"] < 12:
            raise subprocess.TimeoutExpired("ocr", kwargs["timeout"])
        elapsed += 12
        return SimpleNamespace(stdout=b'[["valid",0,0,10,10,1,0.9]]')

    monkeypatch.setattr(local_ocr, "_SLOT", Slot())
    monkeypatch.setattr(local_ocr, "time", SimpleNamespace(monotonic=lambda: elapsed))
    monkeypatch.setattr(local_ocr.subprocess, "run", run)
    assert [w.text for w in page_index.read_page_words(ink)] == ["valid"]
    assert elapsed == 48 and reads == [45]
    assert local_ocr.read_words(ink, seconds=45) is None
    assert reads == [45, 9]


def test_timeouts_are_redacted_and_not_cached(ink, monkeypatch, caplog):
    calls = []

    def timeout(*args, **kw):
        calls.append(kw["timeout"])
        raise subprocess.TimeoutExpired("synthetic-secret", 1, stderr=b"synthetic-secret")

    monkeypatch.setattr(local_ocr.subprocess, "run", timeout)
    for _ in range(2):
        assert page_index.read_page_words(ink, seconds=1) is None
    assert len(calls) == 2 and all(0 < seconds <= 1 for seconds in calls)
    assert "TimeoutExpired" in caplog.text and "synthetic-secret" not in caplog.text


def test_direct_cli_reports_ocr_failure_without_changing_json_or_image_success(ink, tmp_path, monkeypatch, capsys):
    from kei_exp.kie.extract import llm, run
    from kei_exp.kie.extract.models import Router
    from tests.test_vision_phase0 import _make_scan_pdf

    path = tmp_path / "input.pdf"
    path.write_bytes(_make_scan_pdf())
    schema = tmp_path / "schema.json"
    schema.write_text(json.dumps({"recordDescription": "City", "recordScope": "document", "schemaNodes": [
        {"id": "c", "name": "city", "type": "string"},
    ]}), encoding="utf-8")

    def complete(**kwargs):
        assert kwargs["images"]
        return llm.Reply('{"data":{"city":"Rome"}}', 100, 8, "stop", 0.1)

    model = SimpleNamespace(model="fixture", complete=complete)
    monkeypatch.setattr(run, "chats_for", lambda _: Router(model, model))
    for recovered in (None, []):
        monkeypatch.setattr(page_index, "read_page_words", lambda _: recovered)
        assert run.main([str(path), str(schema)]) == 0
        out, err = capsys.readouterr()
        result = json.loads(out)
        assert result["records"] == [{"city": "Rome"}] and result["completeness"]["processing"]
        assert result["issues"] == ([{"code": "ocr_failed", "pages": [1]}] if recovered is None else [])
        assert ("Local OCR failed" in err) == (recovered is None)
        if recovered is None:
            assert "page 1" in err and "Rome" not in err


def test_cli_summarizes_reader_warnings_without_printing_diagnostics(capsys):
    from kei_exp.kie.extract.run import _warn_pdf_issues

    codes = ["continuation_limit", "possible_repeated_prefix", "missing_fields", "derived_unverified"]
    _warn_pdf_issues([{"code": code, "path": ["private"], "pages": [1, 2]} for code in codes * 2 + ["private"]])
    out, err = capsys.readouterr()
    assert not out and "private" not in err and err.count("pages 1, 2") == 4
    assert all(text in err for text in ["Continuation limit", "repeat earlier", "unanswered", "independent check"])


def test_failed_scan_does_not_pin_or_cache_a_degraded_index(ink, tmp_path, monkeypatch):
    from tests.test_vision_phase0 import _make_scan_pdf

    path = tmp_path / "input.pdf"
    path.write_bytes(_make_scan_pdf())
    monkeypatch.setattr(page_index, "_DURABLE_INDEXES", OrderedDict())
    monkeypatch.setattr(page_index.DocumentIndex, "_render_grayscale", lambda *a, **k: ink)
    calls = []

    def read(*args, **kwargs):
        calls.append(True)
        if len(calls) == 1:
            raise subprocess.TimeoutExpired("synthetic", 1)
        return SimpleNamespace(stdout=b'[["valid",0,0,10,10,1,0.95]]')

    monkeypatch.setattr(local_ocr.subprocess, "run", read)
    with pytest.raises(RuntimeError, match="word recovery failed"):
        page_index.durable_index(path, ocr_words=True)
    assert not page_index._DURABLE_INDEXES
    retry = page_index.durable_index(path, ocr_words=True)
    assert retry.pages[0].word_source == "ocr"
    assert retry is page_index.durable_index(path, ocr_words=True)
    assert len(calls) == 2

    monkeypatch.setenv("FREE_SCAN_MARKS", "")
    disabled = page_index.durable_index(path, ocr_words=True)
    assert not disabled.ocr_failed and disabled.pages[0].word_source == "none"
    assert len(calls) == 2


def test_index_reuses_one_pdf_and_releases_native_lock_for_checks_and_ocr(monkeypatch):
    from tests.test_vision_phase0 import _make_scan_pdf

    pdf = _make_scan_pdf()
    open_document = page_index.pdfium.PdfDocument
    opened, recovered = [], []

    def open_once(*args, **kwargs):
        opened.append(open_document(*args, **kwargs))
        return opened[-1]

    def unlocked():
        assert page_index.pdfium_lock.acquire(blocking=False)
        page_index.pdfium_lock.release()

    def read(gray, **_):
        unlocked()
        recovered.append(gray.shape)
        return ()

    monkeypatch.setattr(page_index.pdfium, "PdfDocument", open_once)
    monkeypatch.setattr(page_index, "read_page_words", read)
    doc = page_index.index_pdf(pdf, check=unlocked)
    assert not doc.error and len(recovered) == doc.num_pages == 1
    assert len(opened) == 1 and not opened[0].raw

    def cancel_after_open():
        unlocked()
        if len(opened) == 2:
            raise InterruptedError()

    with pytest.raises(InterruptedError):
        page_index.index_pdf(pdf, check=cancel_after_open)
    assert not opened[-1].raw and len(recovered) == 1


def test_ocr_keeps_the_last_pixel_within_the_worker_limit(monkeypatch):
    from pypdf import PdfWriter

    assert local_ocr.MAX_EDGE == rapid.MAX_EDGE
    writer = PdfWriter()
    # 610 * (2550 / 610) rounds just above 2550. PDFium rounds the pixel count up.
    writer.add_blank_page(width=610, height=300)
    buffer = io.BytesIO()
    writer.write(buffer)
    sizes = []
    monkeypatch.setattr(page_index, "read_page_words", lambda image: sizes.append(max(image.shape)) or ())
    doc = page_index.index_pdf(buffer.getvalue())
    assert not doc.error and sizes == [local_ocr.MAX_EDGE]


def test_verifies_packaged_models_before_initializing_ocr(tmp_path, monkeypatch):
    monkeypatch.setattr(rapid, "find_spec", lambda name: None)
    with pytest.raises(ImportError):
        rapid.model_paths()
    monkeypatch.setattr(rapid, "find_spec", lambda name: SimpleNamespace(origin=tmp_path / "__init__.py"))
    models = tmp_path / "models"
    models.mkdir()
    with pytest.raises(FileNotFoundError):
        rapid.model_paths()
    for name, _ in rapid._MODELS.values():
        (models / name).write_bytes(b"synthetic")
    with pytest.raises(ValueError, match="unexpected OCR model"):
        rapid.model_paths()
    digest = hashlib.sha256(b"synthetic").hexdigest()
    monkeypatch.setattr(rapid, "_MODELS", {"Rec": ("sample.onnx", digest)})
    path = models / "sample.onnx"
    path.write_bytes(b"synthetic")
    assert rapid.model_paths() == {"Rec.model_path": str(path)}


@pytest.mark.parametrize("event", ["socket.getaddrinfo", "socket.connect"])
def test_worker_blocks_network_at_the_python_runtime(event):
    with pytest.raises(PermissionError):
        rapid._offline(event, ())


def test_desktop_manifest_matches_both_frozen_projects():
    root = Path(__file__).resolve().parents[2]
    for name in ("parsing_service", "desktop/python"):
        path = root / name / "uv.lock"
        packages = {p["name"]: p for p in tomllib.loads(path.read_text(encoding="utf-8"))["package"]}
        model, = packages["rapidocr"]["wheels"]
        assert local_ocr._MANIFEST == {
            "url": model["url"], "sha256": model["hash"].removeprefix("sha256:"),
            "name": model["url"].rsplit("/", 1)[1], "size": model["size"],
        }
        assert packages["onnxruntime"]["version"] == "1.32.0"


def _pack(tmp_path, monkeypatch, files):
    wheel = io.BytesIO()
    with zipfile.ZipFile(wheel, "w") as archive:
        for name, body in files.items():
            archive.writestr("rapidocr/models/" + name, body)
        archive.writestr("rapidocr/__init__.py", 'raise RuntimeError("untrusted package")')
        archive.writestr("../unexpected", "untrusted")
    data = wheel.getvalue()
    path = tmp_path.resolve() / local_ocr._MANIFEST["name"]
    path.write_bytes(data)
    monkeypatch.setattr(local_ocr, "_MANIFEST", {
        "name": path.name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(),
    })
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_RAPIDOCR_DIR", str(path.parent))
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    return path


@pytest.fixture
def pack(tmp_path, monkeypatch):
    return _pack(tmp_path, monkeypatch, {name: b"synthetic" for name, _ in rapid._MODELS.values()})


def test_desktop_checks_pack_once_per_page_use_and_never_for_image_only_hydration(ink, pack, tmp_path, monkeypatch):
    from kei_exp.kie.extract.captured_provider import render_vision_images
    from tests.test_vision_phase0 import _make_scan_pdf

    checks = []
    verify = local_ocr._desktop_archive
    monkeypatch.setattr(local_ocr, "_desktop_archive", lambda: checks.append(1) or verify())
    monkeypatch.setattr(local_ocr.subprocess, "run", lambda *a, **k: SimpleNamespace(
        stdout=b'[["word",0,0,10,10,1,0.95]]'))
    assert [w.text for w in page_index.read_page_words(ink)] == ["word"]
    assert len(checks) == 1
    assert [w.text for w in page_index.read_page_words(ink)] == ["word"]
    assert len(checks) == 2
    path = tmp_path / "input.pdf"
    path.write_bytes(_make_scan_pdf())
    monkeypatch.setattr(page_index, "_DURABLE_INDEXES", OrderedDict())
    monkeypatch.setattr(page_index.DocumentIndex, "_render_grayscale", lambda *a, **k: ink)
    doc = page_index.durable_index(path, ocr_words=True)
    assert doc.pages[0].word_source == "ocr"
    image, width, height, sha = doc.render_page(1, dpi=72, image_format="JPEG")
    ref = dict(page=1, dpi=72, format="jpeg", crop_norm=None, width_px=width, height_px=height, sha256=sha)
    checks.clear()
    pack.unlink()
    for warm in (True, False):
        if not warm:
            page_index._DURABLE_INDEXES.clear()
        assert render_vision_images([ref], path) == [("image/jpeg", image)]
        with pytest.raises(ValueError, match="digest mismatch"):
            render_vision_images([{**ref, "sha256": "0" * 64}], path)
        assert checks == []
    assert not page_index.read_page_words(ink)
    assert page_index.durable_index(path, ocr_words=True).pages[0].word_source == "none"


def test_desktop_rechecks_consent_and_the_download_before_cache(ink, pack, tmp_path, monkeypatch):
    from tests.test_vision_phase0 import _make_scan_pdf

    monkeypatch.setattr(page_index, "_DURABLE_INDEXES", OrderedDict())
    monkeypatch.setattr(page_index.DocumentIndex, "_render_grayscale", lambda *a, **k: ink)
    pdf = tmp_path / "input.pdf"
    pdf.write_bytes(_make_scan_pdf())
    copies = []

    def read(command, **kw):
        assert command[1:5] == ["-I", "-B", str(Path(rapid.__file__)), "--models"]
        copy = Path(command[5])
        copies.append(copy)
        assert sorted(f.name for f in copy.iterdir()) == sorted(name for name, _ in rapid._MODELS.values())
        assert all(f.read_bytes() == b"synthetic" for f in copy.iterdir())
        assert str(pack.parent) not in command and "FREE_RAPIDOCR_DIR" not in kw["env"]
        return SimpleNamespace(stdout=b'[["valid",0,0,10,10,1,0.95]]')

    monkeypatch.setattr(local_ocr.subprocess, "run", read)
    for value in ("true", "yes", "on", "", "0", "unknown"):
        monkeypatch.setenv("FREE_SCAN_MARKS", value)
        assert not local_ocr.available()
        assert not page_index.read_page_words(ink)
    assert not copies
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    doc = page_index.durable_index(pdf, ocr_words=True)
    assert doc.pages[0].word_source == "ocr"
    assert doc is page_index.durable_index(pdf, ocr_words=True)
    assert len(copies) == 1 and not copies[0].exists()
    data = pack.read_bytes()
    pack.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
    assert not local_ocr.available()
    assert not page_index.read_page_words(ink)
    assert page_index.durable_index(pdf, ocr_words=True).pages[0].word_source == "none"
    pack.write_bytes(data)
    assert local_ocr.available()
    monkeypatch.delenv("FREE_SCAN_MARKS")
    assert not page_index.read_page_words(ink)
    assert page_index.durable_index(pdf, ocr_words=True).pages[0].word_source == "none"
    assert len(copies) == 1


def test_desktop_rejects_missing_relative_and_linked_assets(pack, tmp_path, monkeypatch):
    assert local_ocr.available(desktop=True)
    with monkeypatch.context() as ctx:
        ctx.delenv("FREE_DESKTOP")
        assert not local_ocr.available(desktop=True)
    with monkeypatch.context() as ctx:
        ctx.chdir(pack.parent)
        ctx.setenv("FREE_RAPIDOCR_DIR", ".")
        assert not local_ocr.available()
    alias = tmp_path / "alias"
    os.link(pack, alias)
    assert not local_ocr.available()
    pack.unlink()
    assert not local_ocr.available()
    if os.name != "nt":
        pack.symlink_to(alias)
        assert not local_ocr.available()
        pack.unlink()
        alias.rename(pack)
        alias.symlink_to(pack.parent, target_is_directory=True)
        monkeypatch.setenv("FREE_RAPIDOCR_DIR", str(alias))
        assert not local_ocr.available()


def test_desktop_cleans_up_after_timeout_and_never_uses_missing_models(ink, pack, monkeypatch):
    copies = []

    def timeout(command, **kw):
        copies.append(Path(command[-1]))
        raise subprocess.TimeoutExpired("synthetic", 1)

    monkeypatch.setattr(local_ocr.subprocess, "run", timeout)
    assert local_ocr.read_words(ink) is None
    assert len(copies) == 1 and not copies[0].exists()
    pack.unlink()
    assert local_ocr.read_words(ink) == []
    assert len(copies) == 1


def test_ocr_protocol_preserves_line_identity_and_rejects_invalid_coordinates(ink):
    ink[20, 20] = 255 - local_ocr.MIN_CONTRAST + 1
    rows = [["ok", 0, 0, 10, 10, 3, 0.9], ["next", 0, 0, 10, 10, 4, 0.8],
            ["too faint on the original", 18, 18, 23, 23, 3, 0.99],
            ["bad", True, 0, 10, 10, 1, 0.9], ["off", 0, -1, 10, 10, 1, 1],
            ["bad", 0, 0, 10, 10, 1, 0], ["missing", 0, 0, 10, 10, 1, None]]
    assert local_ocr._words(json.dumps(rows).encode(), ink) == [
        local_ocr.Word("ok", (0, 0, 10, 10), (3,)), local_ocr.Word("next", (0, 0, 10, 10), (4,)),
    ]


@pytest.mark.parametrize("data", [b"", b"{}", b"null", b"[1]", b"[" + b"[]," * 10_000 + b"[]]"])
def test_failed_response_does_not_cache_empty_index(data, ink, monkeypatch):
    monkeypatch.setattr(local_ocr.subprocess, "run", lambda *a, **k: SimpleNamespace(stdout=data))
    assert page_index.read_page_words(ink) is None
    assert not page_index._OCR_PAGE_CACHE


@pytest.mark.slow
def test_faint_print_is_read_at_full_page_resolution(ink):
    from PIL import Image, ImageDraw, ImageFont

    image = Image.new("L", (1794, 2550), 222)
    ImageDraw.Draw(image).text((93, 93), "Inventory 1951", font=ImageFont.load_default(size=93), fill=168)
    scan = np.asarray(image) + np.random.default_rng(42).normal(0, 6, (2550, 1794))
    pixels = np.clip(scan, 0, 255).astype(np.uint8)
    words = local_ocr.read_words(pixels)
    assert words and [w.text.casefold() for w in words] == ["inventory", "1951"]
    assert all(np.ptp(pixels[t:b, l:r]) >= local_ocr.MIN_CONTRAST for _, (l, t, r, b), _ in words)


@pytest.mark.slow
def test_desktop_isolated_worker_reads_models_only_from_the_verified_archive(ink, tmp_path, monkeypatch):
    from PIL import Image, ImageDraw, ImageFont

    models = {Path(p).name: Path(p).read_bytes() for p in rapid.model_paths().values()}
    _pack(tmp_path, monkeypatch, models)
    image = Image.new("L", (780, 160), 255)
    ImageDraw.Draw(image).text((40, 35), "TOTAL 4250", font=ImageFont.load_default(size=66), fill=0)
    words = local_ocr.read_words(image)
    assert words and "4250" in "".join(w.text for w in words)
    models[next(iter(models))] = b"unexpected"
    _pack(tmp_path, monkeypatch, models)
    assert local_ocr.read_words(image) is None
