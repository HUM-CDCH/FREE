"""An installed word-position reader is optional, local and independent of web PATH resolution."""
from collections import OrderedDict
import hashlib
from pathlib import Path
import subprocess
import time

import numpy as np
import pytest

from kei_exp.kie.extract import desktop_tesseract, scan_mark
from kei_exp.kie.extract.value_mark import place_links
from tests.test_scan_mark import HEADER, ROWS, scan_run
from tests.test_value_mark import PARAGRAPH, assert_at, located


@pytest.fixture
def desktop(monkeypatch, tmp_path):
    monkeypatch.setenv("FREE_DESKTOP", "1")
    monkeypatch.setenv("FREE_SCAN_MARKS", "1")
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("TESSDATA_PREFIX", str(tmp_path))
    monkeypatch.setenv("TEST_SECRET", "not-for-the-reader")
    monkeypatch.setattr(scan_mark, "_READINGS", OrderedDict())
    desktop_tesseract._probe.cache_clear()
    yield
    desktop_tesseract._probe.cache_clear()


@pytest.mark.parametrize("version, languages, allowed", [
    ("4.1", "eng dan deu fra", False), ("5.4", "eng dan fra", False), ("5.4", "eng dan deu fra", True),
])
def test_local_runtime_is_isolated_and_requires_all_languages(desktop, monkeypatch, tmp_path,
                                                             version, languages, allowed):
    # Only the trusted installation locator is substituted. No program runs.
    executable = tmp_path / "system" / "tesseract.exe"
    data = executable.parent / "tessdata"
    data.mkdir(parents=True)
    for language in desktop_tesseract.TRAINED_DATA:
        weight = language.encode()
        (data / f"{language}.traineddata").write_bytes(weight)
        monkeypatch.setitem(desktop_tesseract.TRAINED_DATA, language, (len(weight), hashlib.sha256(weight).hexdigest()))
    trusted = {executable, *(data / f"{language}.traineddata" for language in scan_mark.LANGUAGES.split("+"))}
    monkeypatch.setattr(desktop_tesseract, "_installations", lambda: [(executable, data)])
    monkeypatch.setattr(desktop_tesseract, "_trusted_file", trusted.__contains__)
    monkeypatch.setattr(desktop_tesseract.os, "access", lambda p, _mode: p == executable)
    calls = []

    def run(command, **kwargs):
        calls.append(command)
        assert command[0] == str(executable) and kwargs["cwd"] == executable.parent
        assert kwargs["shell"] is False and kwargs["stderr"] == subprocess.DEVNULL
        assert set(kwargs["env"]) <= {"OMP_THREAD_LIMIT", "LC_ALL", "SystemRoot"}
        assert kwargs["env"]["OMP_THREAD_LIMIT"] == "1"
        if command[1] == "--version":
            output = f"tesseract {version}\n"
        elif command[1] == "--list-langs":
            assert command[2:] == ["--tessdata-dir", str(data)]
            output = languages.replace(" ", "\n")
        else:
            assert command[1:3] == ["stdin", "stdout"]
            assert command[-4:] == ["--tessdata-dir", str(data), "-c", "tessedit_create_tsv=1"]
            assert kwargs["input"].startswith(b"\x89PNG") and kwargs["timeout"] == scan_mark.SECONDS
            output = HEADER + ROWS
        return subprocess.CompletedProcess(command, 0, stdout=output.encode())

    monkeypatch.setattr(subprocess, "run", run)
    assert scan_mark.available() is allowed
    result = scan_mark.read(np.full((100, 200), 255, dtype=np.uint8))
    assert ([word.text for word in result] if result is not None else None) == (["Found", "1962,"] if allowed else None)
    assert sum(command[1] == "--version" for command in calls) == 1
    assert sum(command[1] == "stdin" for command in calls) == int(allowed)
    if allowed:
        # Even with a cached successful probe a same-size alteration fails closed.
        (data / "dan.traineddata").write_bytes(b"bad")
        assert not scan_mark.available()
        assert scan_mark.read(np.full((100, 200), 255, dtype=np.uint8)) is None
        assert sum(command[1] == "stdin" for command in calls) == 1


@pytest.mark.parametrize("name", ["FREE_SCAN_MARKS", "FREE_DESKTOP"])
def test_no_probe_or_ocr_without_explicit_desktop_consent(desktop, monkeypatch, name):
    monkeypatch.delenv(name)
    monkeypatch.setattr(desktop_tesseract, "_installations", lambda: pytest.fail("no installation discovery"))
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("no execution"))
    assert not scan_mark.available(desktop=True)
    assert scan_mark.read(np.ones((10, 10), dtype=np.uint8), desktop=True) is None


def test_missing_installation_and_expired_round_use_only_the_original_anchor(desktop, monkeypatch, tmp_path):
    monkeypatch.setattr(desktop_tesseract, "_installations", lambda: [])
    monkeypatch.setattr(subprocess, "run", lambda *_args, **_kwargs: pytest.fail("no PATH search or OCR"))
    pdf, passage, _ = scan_run(tmp_path, PARAGRAPH)
    link = located(passage, "1962")
    assert not scan_mark.available()
    assert place_links([link], [passage], pdf, desktop_deadline=time.monotonic() + 100)["placed"] == 0
    monkeypatch.setattr(scan_mark, "available", lambda **_: True)
    result = place_links([link], [passage], pdf, desktop_deadline=time.monotonic() + scan_mark.SECONDS - 1)
    assert result["scan: out of time"] == 1
    assert link == located(passage, "1962")


def test_system_reader_rejects_nonabsolute_and_indirect_paths(desktop, tmp_path):
    assert not desktop_tesseract._trusted_file(Path("bin/tesseract"))
    binary = tmp_path / "reader"
    binary.write_bytes(b"fixture")
    alias = tmp_path / "alias"
    try:
        alias.symlink_to(binary)
    except OSError:
        # Windows developer mode is optional.
        assert not desktop_tesseract._trusted_file(tmp_path)
    else:
        assert not desktop_tesseract._trusted_file(alias)


@pytest.mark.slow
def test_desktop_system_reader_places_words_like_studio_on_a_real_scan(desktop, tmp_path):
    if not scan_mark.available(desktop=True):
        pytest.skip("No trusted system Tesseract 5 with the four language models")
    pdf, passage, _ = scan_run(tmp_path, PARAGRAPH)
    year, partial = located(passage, "1962"), located(passage, "Ostia")
    result = place_links([year, partial], [passage], pdf,
                         desktop_deadline=time.monotonic() + desktop_tesseract.ROUND_SECONDS)
    assert result["placed"] == result["scan"] == 1
    box, = year["value_boxes_pt"]
    assert_at(box, 72, 142, 5, 9)
    assert "value_boxes_pt" not in partial
