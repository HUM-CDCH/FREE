"""Word boxes on the physical page, from PDF text or an independent OCR pass."""

from __future__ import annotations

import csv
import io
import os
import subprocess
import time
from ctypes import c_uint
from dataclasses import dataclass

from pypdfium2 import raw


@dataclass(frozen=True)
class Word:
    text: str
    left: float
    top: float
    right: float
    bottom: float

    @property
    def y(self):
        return (self.top + self.bottom) / 2

    @property
    def height(self):
        return self.bottom - self.top

    @property
    def box(self):
        return [self.left, self.top, self.right - self.left, self.bottom - self.top]


def bound(text, group):
    return Word(text, min(t.left for t in group), min(t.top for t in group),
                max(t.right for t in group), max(t.bottom for t in group))


def painted(text, index):
    """Skip invisible text and leave uncertain clipping to the optional rendered pass."""
    glyph = raw.FPDFText_GetTextObject(text, index)
    if not glyph:
        return False
    clip = raw.FPDFPageObj_GetClipPath(glyph)
    if clip and raw.FPDFClipPath_CountPaths(clip) > 0:
        return False
    mode = raw.FPDFTextObj_GetTextRenderMode(glyph)
    r, g, b, alpha = c_uint(), c_uint(), c_uint(), c_uint()
    if mode in (0, 2, 4, 6) and raw.FPDFText_GetFillColor(text, index, r, g, b, alpha) and alpha.value:
        return True
    if mode in (1, 2, 5, 6) and raw.FPDFText_GetStrokeColor(text, index, r, g, b, alpha) and alpha.value:
        return True
    return False


def native(page):
    """Retain the printed order, and map PDF user space into the displayed crop."""

    x0, y0, x1, y1 = page.get_bbox()
    rotation = (page.get_rotation() % 360) // 90
    width, height = x1 - x0, y1 - y0
    if width <= 0 or height <= 0:
        return []
    output = []
    letters = []

    def finish():
        # Group characters in PDF space before projecting the complete word onto the display.
        if letters:
            word = bound("".join(w.text for w in letters), letters)
            left, top, right, bottom = word.left, word.top, word.right, word.bottom
            for _ in range(rotation):
                left, top, right, bottom = 1 - bottom, left, 1 - top, right
            output.append(Word(word.text, left, top, right, bottom))
            letters.clear()

    text = page.get_textpage()
    try:
        for index in range(text.count_chars()):
            code = raw.FPDFText_GetUnicode(text, index)
            if not code or code > 0x10ffff or chr(code).isspace():
                finish()
                continue
            if not painted(text, index):
                finish()
                continue
            try:
                left, bottom, right, top = text.get_charbox(index)
            except RuntimeError:
                finish()
                continue
            x_min, y_min = (left - x0) / width, (y1 - top) / height
            x_max, y_max = (right - x0) / width, (y1 - bottom) / height
            if not (0 <= x_min < x_max <= 1 and 0 <= y_min < y_max <= 1):
                finish()
                continue
            word = Word(chr(code), x_min, y_min, x_max, y_max)
            if letters and (x_min - letters[-1].right > max(0.005, word.height * 0.6)
                            or x_max < letters[-1].left - 0.001
                            or abs(word.y - letters[-1].y) > 0.9 * max(word.height, letters[-1].height)):
                finish()
            letters.append(word)
        finish()
    finally:
        text.close()
    return output


def ocr(page, deadline, *, edge=2550):
    """OCR only a cited page, using pixel coordinates from this exact rendering."""
    scale = edge / max(page.get_size())
    bitmap = page.render(scale=scale, grayscale=True)
    try:
        return image_words(bitmap.to_pil(), deadline)
    finally:
        bitmap.close()


def image_words(image, deadline):
    """Retain coordinates in the supplied image. The caller handles inverse transforms."""
    width, height = image.size
    data = io.BytesIO()
    image.save(data, format="PPM")
    data = data.getvalue()
    timeout = min(45, deadline - time.monotonic())
    if timeout <= 0:
        raise TimeoutError("OCR deadline")
    try:
        run = subprocess.run(
            ["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "11", "tsv"],
            input=data, capture_output=True, check=True, timeout=timeout,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"},
        )
    except subprocess.TimeoutExpired as error:
        raise TimeoutError("OCR deadline") from error
    result = []
    stream = io.StringIO(run.stdout.decode(errors="replace"))
    for row in csv.DictReader(stream, delimiter="\t", quoting=csv.QUOTE_NONE):
        if row.get("level") != "5" or not row.get("text"):
            continue
        x, y = int(row["left"]), int(row["top"])
        w, h = int(row["width"]), int(row["height"])
        if w > 0 and h > 0 and 0 <= x < x + w <= width and 0 <= y < y + h <= height:
            result.append(Word(row["text"], x / width, y / height, (x + w) / width, (y + h) / height))
    return result
