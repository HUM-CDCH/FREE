"""An optional system Tesseract for the standalone reader. Never resolve a
program, configuration, trained-data directory or working directory from a PDF,
the current directory, the user profile or PATH.
"""
from __future__ import annotations

import hashlib
import os
import re
import stat
import subprocess
import sys
from functools import cache
from pathlib import Path
from typing import NamedTuple

# The writer allows 120 seconds for the entire local reading round, including
# PDF rendering and replay. Meter the second OCR independently within that.
ROUND_SECONDS = 45
PROBE_SECONDS = 3

# Upstream tessdata_fast (Apache-2.0), Ubuntu 26.04 tesseract-lang
# 1:4.1.0-2build1. Only this set of language models is permitted.
TRAINED_DATA = {
    "eng": (4113088, "7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2"),
    "dan": (2580059, "acb1fd074487a31d1294fcdfd7d7c673467ffd8aeacb2ccd61ebcbf04eb4e2fa"),
    "deu": (1525436, "19d219bbb6672c869d20a9636c6816a81eb9a71796cb93ebe0cb1530e2cdb22d"),
    "fra": (1130365, "ced037562e8c80c13122dece28dd477d399af80911a28791a66a63ac1e3445ca"),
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
        environment = {"OMP_THREAD_LIMIT": "1", "LC_ALL": "C"}
        flags = 0
        if os.name == "nt":
            environment["SystemRoot"] = str(_windows_folder(0x24))
            flags = subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS
        result = subprocess.run(
            [str(self.executable), *args], input=image, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=seconds, shell=False, env=environment, cwd=self.executable.parent, creationflags=flags,
        )
        if result.returncode:
            raise OSError("local position reader failed")
        return result.stdout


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


def installed(languages: str) -> Installation | None:
    # Only the version/language probe is cached. Recheck consent, paths and
    # every weight digest before a crop is handed to the installed program.
    if not enabled() or languages != "+".join(TRAINED_DATA):
        return None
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
