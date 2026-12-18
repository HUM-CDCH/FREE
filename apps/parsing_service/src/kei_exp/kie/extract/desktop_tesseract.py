"""Verified Desktop word positioning from an optional download or system Tesseract."""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import zipfile
from functools import cache
from pathlib import Path
from typing import NamedTuple

# The writer allows 120 seconds for the entire local reading round, including
# PDF rendering and replay. Meter the second OCR independently within that.
ROUND_SECONDS = 45
PROBE_SECONDS = 3

# The sidecar and the reader ship the same pins. Never load a manifest from the cache.
_MANIFEST = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
TRAINED_DATA = {
    lang: (file["size"], file["sha256"]) for lang, file in _MANIFEST["languages"].items()
}


def enabled() -> bool:
    return os.environ.get("FREE_DESKTOP") == "1" and os.environ.get("FREE_SCAN_MARKS") == "1"


def _windows_folder(identifier: int) -> Path:
    from ctypes import WinDLL, create_unicode_buffer

    # CSIDL_PROGRAM_FILES or CSIDL_WINDOWS via the system Shell, not environment
    # variables inherited by the parent process.
    result = create_unicode_buffer(260)
    shell = WinDLL("shell32.dll", winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    if shell.SHGetFolderPathW(None, identifier, None, 0, result) or not result.value:
        raise OSError("system directory unavailable")
    return Path(result.value)


def _installations():
    if sys.platform == "win32":
        root = _windows_folder(0x26) / "Tesseract-OCR"
        yield root / "tesseract.exe", root / "tessdata"
    elif sys.platform == "darwin":
        for prefix in (Path("/opt/local"), Path("/usr/local"), Path("/opt/homebrew")):
            yield prefix / "bin/tesseract", prefix / "share/tessdata"
    elif sys.platform == "linux":
        for data in ("tesseract-ocr/5/tessdata", "tessdata", "tesseract/tessdata"):
            yield Path("/usr/bin/tesseract"), Path("/usr/share") / data


def _trusted_file(path: Path) -> bool:
    if not path.is_absolute():
        return False
    for part in (*reversed(path.parents), path):
        info = part.lstat()
        if part == path:
            if not stat.S_ISREG(info.st_mode) or info.st_size == 0:
                return False
        elif not stat.S_ISDIR(info.st_mode):
            return False
        if os.name == "nt":
            if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                return False
        elif info.st_uid != 0 or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
            return False
    return True


class Installation(NamedTuple):
    executable: Path
    data: Path

    def run(self, args: list[str], seconds: int, image: bytes = b"") -> bytes:
        return _run([str(self.executable), *args], self.executable.parent, seconds, image)


def _run(command: list[str], cwd: Path, seconds: int, image: bytes) -> bytes:
    environment = {"OMP_THREAD_LIMIT": "1", "LC_ALL": "C"}
    flags = 0
    if os.name == "nt":
        environment["SystemRoot"] = str(_windows_folder(0x24))
        flags = subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS
    result = subprocess.run(
        command, input=image, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=seconds, shell=False, env=environment, cwd=cwd, creationflags=flags,
    )
    if result.returncode:
        raise OSError("local position reader failed")
    return result.stdout


# Run the pinned native extension in a short-lived child, with the same timeout
# and minimal environment as system Tesseract. Crops only travel over stdin.
_CROP_READER = r"""
import io, os, sys
from PIL import Image

sys.path.insert(0, os.getcwd())
from tesserocr import PyTessBaseAPI, tesseract_version

if not tesseract_version().startswith("tesseract 5."):
    sys.exit(1)
image = Image.open(io.BytesIO(sys.stdin.buffer.read())).convert("L")
with PyTessBaseAPI(path=os.getcwd(), lang=sys.argv[1], oem=1, psm=6) as api:
    api.SetImageBytes(image.tobytes(), image.width, image.height, 1, image.width)
    api.SetSourceResolution(int(sys.argv[2]))
    sys.stdout.buffer.write(b"level\n" + api.GetTSVText(0).encode("utf-8"))
"""


class ManagedInstallation(NamedTuple):
    data: Path
    wheel: bytes
    weights: dict[str, bytes]

    def run(self, args: list[str], seconds: int, image: bytes = b"") -> bytes:
        # Never put the writable download cache on sys.path. Materialize only
        # the bytes just authenticated, and remove them after the DLLs unload.
        with tempfile.TemporaryDirectory(prefix="free-scan-") as directory:
            folder = Path(directory)
            with zipfile.ZipFile(io.BytesIO(self.wheel)) as archive:
                archive.extractall(folder)
            for name, content in self.weights.items():
                (folder / name).write_bytes(content)
            dpi = args[args.index("--dpi") + 1]
            return _run([sys.executable, "-I", "-B", "-c", _CROP_READER, "+".join(TRAINED_DATA), dpi],
                        folder, seconds, image)


def _checked_bytes(path: Path, size: int, digest: str) -> bytes:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != size:
        raise ValueError("invalid component file")
    with path.open("rb") as stream:
        content = stream.read(size + 1)
    if len(content) != size or hashlib.sha256(content).hexdigest() != digest:
        raise ValueError("invalid component digest")
    return content


def _managed(folder: Path) -> ManagedInstallation | None:
    wheel = _MANIFEST["wheels"].get(sys.platform)
    if not wheel or sys.version_info[:2] != (3, 13) or not folder.is_absolute():
        return None
    for part in (*reversed(folder.parents), folder):
        info = part.lstat()
        if not stat.S_ISDIR(info.st_mode) or (os.name == "nt" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            return None
    names = {language + ".traineddata" for language in TRAINED_DATA}
    if set(os.listdir(folder)) != names | {wheel["name"]}:
        return None
    weights = {lang + ".traineddata": _checked_bytes(folder / (lang + ".traineddata"), *pin)
               for lang, pin in TRAINED_DATA.items()}
    content = _checked_bytes(folder / wheel["name"], wheel["size"], wheel["sha256"])
    return ManagedInstallation(folder, content, weights)


def _verified_data(data: Path) -> bool:
    for language, (size, digest) in TRAINED_DATA.items():
        path = data / (language + ".traineddata")
        if not _trusted_file(path) or path.stat().st_size != size:
            return False
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                return False
    return True


@cache
def _probe(reader: Installation) -> bool:
    if not re.match(rb"^tesseract 5\.", reader.run(["--version"], PROBE_SECONDS)):
        return False
    listing = reader.run(["--list-langs", "--tessdata-dir", str(reader.data)], PROBE_SECONDS)
    return set(TRAINED_DATA).issubset(listing.decode("utf-8").splitlines())


def installed(languages: str) -> Installation | ManagedInstallation | None:
    # Only the version/language probe is cached. Recheck paths and all digests
    # every time, including before reusing a cached crop reading.
    if not enabled() or languages != "+".join(TRAINED_DATA):
        return None
    if folder := os.environ.get("FREE_TESSERACT_DIR"):
        try:
            if managed := _managed(Path(folder)):
                return managed
        except (OSError, ValueError):
            pass
    try:
        for executable, data in _installations():
            try:
                if not _trusted_file(executable) or not os.access(executable, os.X_OK):
                    continue
                reader = Installation(executable, data)
                if _verified_data(data) and _probe(reader):
                    return reader
            except (OSError, ValueError, subprocess.SubprocessError):
                continue
    except OSError:
        pass
    return None


if __name__ == "__main__":
    sys.exit(0 if installed("eng+dan+deu+fra") is not None else 1)
