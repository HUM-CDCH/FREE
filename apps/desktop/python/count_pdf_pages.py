"""Best-effort page counts for staged Desktop PDFs. No rendering, model loading or conversion."""
import json
import stat
import sys
from pathlib import Path

from pypdfium2 import PdfDocument


def count(path: Path) -> int | None:
    try:
        if not stat.S_ISDIR(path.parent.lstat().st_mode):
            return None
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not 5 <= info.st_size <= 100 * 1024 * 1024:
            return None
        with PdfDocument(path) as document:
            pages = len(document)
            return pages if 1 <= pages <= 2000 else None
    except Exception:
        return None


if __name__ == "__main__":
    print(json.dumps([count(Path(path)) for path in json.load(sys.stdin)]))
