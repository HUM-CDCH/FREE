"""Environment controls for automatic dotenv discovery and Tesseract crop readings."""

import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from kei_exp import files as kei_files
from kei_exp.kie.extract import desktop_tesseract, scan_mark, value_mark


@pytest.mark.parametrize("flag_val", ["1", "true", "TRUE", "yes", "Yes"])
def test_load_dotenv_skips_auto_discovery_with_kei_no_dotenv_without_free_desktop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_val: str
) -> None:
    (tmp_path / ".env").write_text("SHOULD_NOT_LOAD=explicit_value\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.setenv("SHOULD_NOT_LOAD", "sentinel")
    monkeypatch.delenv("SHOULD_NOT_LOAD")
    monkeypatch.setenv("KEI_NO_DOTENV", flag_val)

    try:
        kei_files.load_dotenv()
        assert "SHOULD_NOT_LOAD" not in os.environ

        # Explicit path still loads even when KEI_NO_DOTENV is set
        kei_files.load_dotenv(tmp_path / ".env")
        assert os.environ.get("SHOULD_NOT_LOAD") == "explicit_value"
    finally:
        os.environ.pop("SHOULD_NOT_LOAD", None)


def test_load_dotenv_preserves_free_desktop_skip_and_default_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / ".env").write_text("TEST_DOTENV_KEY=from_dotenv\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("KEI_NO_DOTENV", raising=False)
    monkeypatch.delenv("TEST_DOTENV_KEY", raising=False)

    try:
        monkeypatch.setenv("FREE_DESKTOP", "1")
        kei_files.load_dotenv()
        assert "TEST_DOTENV_KEY" not in os.environ

        monkeypatch.delenv("FREE_DESKTOP", raising=False)
        kei_files.load_dotenv()
        assert os.environ.get("TEST_DOTENV_KEY") == "from_dotenv"
    finally:
        os.environ.pop("TEST_DOTENV_KEY", None)


def test_scan_mark_service_toggle_rejects_unknown_values(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    monkeypatch.setenv("KEI_NO_DOTENV", "1")
    monkeypatch.setattr(scan_mark, "_service_available", lambda: True)

    assert scan_mark.available() is True

    # Explicit disable values AND unrecognized values must fail closed without calling tesseract
    monkeypatch.setattr(subprocess, "run", lambda *_a, **_kw: pytest.fail("disabled scan_mark must not invoke tesseract"))
    for off_val in ("0", "off", "OFF", "false", "no", "disabled", "bogus", "2", "", "  "):
        monkeypatch.setenv("FREE_SCAN_MARKS", off_val)
        assert scan_mark.available() is False, f"expected fail-closed for FREE_SCAN_MARKS={off_val!r}"
        assert scan_mark.read(np.full((40, 80), 255, dtype=np.uint8)) is None

    assert "Unrecognized FREE_SCAN_MARKS" in caplog.text
    assert "bogus" not in caplog.text
    for on_val in ("1", "on", "ON", "true", "yes", " yes "):
        monkeypatch.setenv("FREE_SCAN_MARKS", on_val)
        assert scan_mark.available() is True


def test_scan_mark_desktop_opt_in_preserved_and_isolated_from_service(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    monkeypatch.setattr(scan_mark, "_service_available", lambda: pytest.fail("Desktop must never use service PATH tesseract"))
    monkeypatch.delenv("FREE_TESSERACT_DIR", raising=False)
    monkeypatch.setattr(desktop_tesseract, "_installations", list)

    assert scan_mark.available() is False
    assert scan_mark.available(desktop=True) is False

    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    assert scan_mark.available() is False
    assert scan_mark.read(np.full((40, 80), 255, dtype=np.uint8)) is None


def test_service_scan_budget_starts_before_collecting_links(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FREE_DESKTOP", raising=False)
    monkeypatch.delenv("FREE_SCAN_MARKS", raising=False)
    monkeypatch.setattr(scan_mark, "_service_available", lambda: True)
    events = []

    def start():
        events.append("budget")
        return 0.0

    def links():
        events.append("links")
        yield from ()

    monkeypatch.setattr(value_mark, "time", SimpleNamespace(monotonic=start))
    pdf = tmp_path / "input.pdf"
    value_mark.place_links(links(), [], pdf)
    assert events == ["budget", "links"]

    events.clear()
    monkeypatch.setenv("FREE_SCAN_MARKS", "off")
    value_mark.place_links(links(), [], pdf)
    value_mark.place_links(links(), [], pdf, desktop_deadline=60.0)
    assert events == ["links", "links"]
