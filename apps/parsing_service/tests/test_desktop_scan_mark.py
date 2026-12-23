"""An installed word-position reader is optional, local and independent of web PATH resolution."""
from collections import OrderedDict
import hashlib
from io import BytesIO
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import time
import zipfile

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
    # Private copies go to this test's own temporary directory, and only it is swept.
    (tmp_path / "temp").mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path / "temp"))
    monkeypatch.setattr(desktop_tesseract, "_COPY", None)
    monkeypatch.setattr(desktop_tesseract, "_HELD", {})
    monkeypatch.setattr(desktop_tesseract, "_SWEPT", False)
    desktop_tesseract._probe.cache_clear()
    yield
    desktop_tesseract._remove_copies()
    desktop_tesseract._probe.cache_clear()


managed_python = pytest.mark.skipif(sys.version_info[:2] != (3, 13), reason="Desktop ships Python 3.13")


@pytest.fixture
def download(desktop, monkeypatch, tmp_path):
    """A downloaded reader whose pins are its own bytes, counting every verification, every unpacking and every
    child started, with the bytes it was started from."""
    folder = tmp_path / "download"
    folder.mkdir()
    monkeypatch.setenv("FREE_TESSERACT_DIR", str(folder))
    monkeypatch.setattr(desktop_tesseract, "_installations", lambda: [])
    # This synthetic wheel targets a supported Desktop CPU even when pytest runs on Linux ARM.
    monkeypatch.setattr(platform, "machine", lambda: "arm64" if sys.platform == "darwin" else "x86_64")
    archive = BytesIO()
    with zipfile.ZipFile(archive, "w") as data:
        data.writestr("tesserocr/__init__.py", b"# verified")
        data.writestr("tesserocr.libs/native.dll", b"\x00native")
    wheel = archive.getvalue()
    (folder / "test.whl").write_bytes(wheel)
    monkeypatch.setitem(desktop_tesseract._MANIFEST["wheels"], sys.platform, {
        "name": "test.whl", "size": len(wheel), "sha256": hashlib.sha256(wheel).hexdigest()})
    for name in desktop_tesseract.TRAINED_DATA:
        weight = name.encode() * 3
        (folder / f"{name}.traineddata").write_bytes(weight)
        monkeypatch.setitem(desktop_tesseract.TRAINED_DATA, name, (len(weight), hashlib.sha256(weight).hexdigest()))

    class Download:
        path = folder
        verified: list[str] = []
        unpacked: list[Path] = []
        started: list[tuple[Path, bytes, bytes]] = []

    checked, unpack = desktop_tesseract._checked_bytes, desktop_tesseract._unpack

    def counted_check(path, size, digest):
        Download.verified.append(path.name)
        return checked(path, size, digest)

    def counted_unpack(*args):
        private, files = unpack(*args)
        Download.unpacked.append(private)
        return private, files

    def run(command, **kwargs):
        private = Path(kwargs["cwd"])
        assert command[:4] == [sys.executable, "-I", "-B", "-c"] and not kwargs["shell"]
        Download.started.append((private, (private / "tesserocr/__init__.py").read_bytes(),
                                 (private / "dan.traineddata").read_bytes()))
        return subprocess.CompletedProcess(command, 0, stdout=(HEADER + ROWS).encode())

    monkeypatch.setattr(desktop_tesseract, "_checked_bytes", counted_check)
    monkeypatch.setattr(desktop_tesseract, "_unpack", counted_unpack)
    monkeypatch.setattr(subprocess, "run", run)
    return Download


def crops(count: int) -> list[np.ndarray]:
    return [np.full((100, 200), 200 + index, dtype=np.uint8) for index in range(count)]


def rewrite(path: Path, content: bytes) -> None:
    """Writes `content` and moves the modification time on, as any later write does on a coarser clock too."""
    before = path.stat().st_mtime_ns
    path.write_bytes(content)
    os.utime(path, ns=(before + 10**9, before + 10**9))


@managed_python
def test_the_download_is_verified_and_unpacked_once_for_every_reading_of_the_process(download):
    pins = 1 + len(desktop_tesseract.TRAINED_DATA)
    assert scan_mark.available(desktop=True)
    for crop in crops(4):
        assert [word.text for word in scan_mark.read(crop, desktop=True)] == ["Found", "1962,"]
    assert scan_mark.available(desktop=True)
    assert len(download.verified) == pins and len(download.unpacked) == 1
    private, = download.unpacked
    assert private.parent.parent == desktop_tesseract._copies_root(create=False)
    assert private.parent.parent.parent == Path(tempfile.gettempdir())
    assert private.parent.name.startswith(desktop_tesseract._PREFIX)
    assert download.started == [(private, b"# verified", b"dan" * 3)] * 4
    assert sorted(path.name for path in private.iterdir()) == sorted(
        ["tesserocr", "tesserocr.libs", *(f"{name}.traineddata" for name in desktop_tesseract.TRAINED_DATA)])
    # The copy lives until the process exits, then goes.
    desktop_tesseract._remove_copies()
    assert not private.parent.exists()


@managed_python
@pytest.mark.parametrize("name", ["test.whl", "eng.traineddata"])
def test_a_download_changed_after_verification_is_verified_again_and_refused(download, name):
    pins = 1 + len(desktop_tesseract.TRAINED_DATA)
    assert scan_mark.read(crops(1)[0], desktop=True)
    first, = download.unpacked
    path = download.path / name
    original = path.read_bytes()
    rewrite(path, b"X" + original[1:])  # same size
    assert not scan_mark.available(desktop=True)
    assert scan_mark.read(crops(1)[0], desktop=True) is None
    assert len(download.started) == 1 and not first.exists()  # the verified copy is gone with its source
    assert len(download.verified) > pins
    rewrite(path, original + b"X")  # longer
    assert not scan_mark.available(desktop=True)
    assert scan_mark.read(crops(1)[0], desktop=True) is None
    rewrite(path, original)
    verified = len(download.verified)
    assert scan_mark.read(crops(1)[0], desktop=True)
    assert len(download.verified) == verified + pins and len(download.unpacked) == 2
    assert [started[0] for started in download.started] == download.unpacked and download.unpacked[1] != first


@managed_python
@pytest.mark.parametrize("change", ["rewrite", "add", "remove"])
def test_a_private_copy_changed_after_unpacking_never_runs(download, change):
    assert scan_mark.read(crops(1)[0], desktop=True)
    first, = download.unpacked
    module = first / "tesserocr/__init__.py"
    if change == "rewrite":
        rewrite(module, b"# altered!")  # same size
    elif change == "add":
        (first / "tesserocr/extra.py").write_bytes(b"# planted")
    else:
        (first / "tesserocr.libs/native.dll").unlink()
    assert scan_mark.read(crops(1)[0], desktop=True)
    second = download.unpacked[-1]
    assert len(download.unpacked) == 2 and second != first and not first.exists()
    assert download.started == [(first, b"# verified", b"dan" * 3), (second, b"# verified", b"dan" * 3)]


@managed_python
def test_copies_left_by_killed_readers_are_swept_but_not_live_or_young_ones(download, tmp_path):
    temp = Path(tempfile.gettempdir())
    parent = temp / desktop_tesseract._PARENT
    parent.mkdir(mode=0o700, exist_ok=True)
    old = time.time() - 2 * desktop_tesseract._ABANDONED

    def copy(name, *, owner=desktop_tesseract._OWNER_MAGIC, age=old, root=parent):
        directory = root / (desktop_tesseract._PREFIX + name)
        (directory / "reader").mkdir(parents=True)
        (directory / "reader/eng.traineddata").write_bytes(b"left")
        if owner is not None:
            (directory / desktop_tesseract._OWNER).write_bytes(owner)
        os.utime(directory, (age, age))
        return directory

    killed = copy("killed")
    unfinished = copy("unfinished", owner=None)
    forged = copy("forged", owner=b"not-free-owner")
    young = copy("young", age=time.time())
    unrelated_temp = copy("debug", owner=None, root=temp)
    live = parent / (desktop_tesseract._PREFIX + "live")
    live.mkdir()
    held = desktop_tesseract._hold(live / desktop_tesseract._OWNER)
    os.utime(live, (old, old))
    unrelated = copy("x")
    unrelated.rename(temp / "other-x")
    try:
        assert scan_mark.read(crops(1)[0], desktop=True)
        mine, = download.unpacked
        assert not killed.exists()
        # Unmarked, forged, young, live, and unrelated temporary folders must never be deleted.
        assert unfinished.exists() and forged.exists() and unrelated_temp.exists()
        assert young.exists() and live.exists() and (temp / "other-x").exists() and mine.exists()
    finally:
        held.close()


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
    result = place_links([link], [passage], pdf, desktop_deadline=time.monotonic() + scan_mark.SHORTEST - 1)
    assert result["scan: out of time"] == 1
    assert link == located(passage, "1962")


def test_a_desktop_round_begins_readings_until_its_last_seconds_and_none_outlives_it(desktop, monkeypatch):
    limits, image, anchor = [], np.full((90, 300), 255, dtype=np.uint8), (10.0, 10.0, 60.0, 20.0)

    def read(crop, *, desktop=False, seconds=scan_mark.SECONDS):
        assert desktop
        limits.append(seconds)
        return []
    monkeypatch.setattr(scan_mark, "read", read)
    # Most of the round is left: a whole reading's limit.
    assert scan_mark.Page(image, time.monotonic() + desktop_tesseract.ROUND_SECONDS, desktop=True).place(
        "amber", [(0, 5)], anchor) == "nothing read"
    # Past the round's first ROUND_SECONDS - SECONDS, less than a whole limit is left: the reading still begins,
    # limited to what is left.
    scan_mark._READINGS.clear()
    left = desktop_tesseract.ROUND_SECONDS - scan_mark.SECONDS - 5
    assert scan_mark.Page(image, time.monotonic() + left, desktop=True).place(
        "amber", [(0, 5)], anchor) == "nothing read"
    scan_mark._READINGS.clear()
    assert scan_mark.Page(image, time.monotonic() + scan_mark.SHORTEST - 0.5, desktop=True).place(
        "amber", [(0, 5)], anchor) == "out of time"
    assert limits[0] == scan_mark.SECONDS and left - 1 < limits[1] <= left and len(limits) == 2


def test_a_desktop_reading_cut_short_by_its_round_is_not_kept(desktop, monkeypatch):
    calls, image, anchor = [], np.full((90, 300), 255, dtype=np.uint8), (10.0, 10.0, 60.0, 20.0)
    monkeypatch.setattr(scan_mark, "SHORTEST", 0.05)

    def read(crop, *, desktop=False, seconds=scan_mark.SECONDS):
        calls.append(seconds)
        if seconds < scan_mark.SECONDS:
            time.sleep(seconds + 0.01)  # Tesseract is stopped at its limit, the round's end
        return None
    monkeypatch.setattr(scan_mark, "read", read)
    assert scan_mark.Page(image, time.monotonic() + 0.1, desktop=True).place(
        "amber", [(0, 5)], anchor) == "out of time"
    assert not scan_mark._READINGS
    # A later round reads it again; a reading that fails with its whole limit is kept and not tried again.
    for _ in range(2):
        assert scan_mark.Page(image, time.monotonic() + desktop_tesseract.ROUND_SECONDS, desktop=True).place(
            "amber", [(0, 5)], anchor) == "not read"
    assert len(calls) == 2 and calls[1] == scan_mark.SECONDS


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


@managed_python
@pytest.mark.parametrize("machine", ["riscv64", "x86_64" if sys.platform == "darwin" else "aarch64"])
def test_managed_tesseract_rejects_unsupported_cpu_architecture(download, monkeypatch, machine):
    with monkeypatch.context() as unsupported:
        unsupported.setattr(platform, "machine", lambda: machine)
        assert not scan_mark.available(desktop=True)
        assert scan_mark.read(crops(1)[0], desktop=True) is None
        assert not download.verified and not download.unpacked and not download.started
    # The same files pass on the wheel's target CPU.
    assert scan_mark.available(desktop=True)
