"""Value marks on a scan (docs/adr/0031, "Scanned pages from the page image"): where no text layer places a value in
a block the OCR model read, the block's crop of the rendered page is read once more, by Tesseract, only to learn
where its words print. Canonical text stays the only text: the second reading never changes a value, a span or a
link's anchor, and where the two readings disagree at the value the link keeps its block mark.

Each occurrence is placed only where widening its surroundings uniquely in the reading allows every alignment of the
two readings within one edit of the best to map it and its surroundings, unchanged, to the same words, and then on
those words' own measured boxes: whole printed words, one box each. No box is interpolated, split or joined, and no
swapped or partial reading is chosen by position.
"""
from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import subprocess
import threading
import time
from bisect import bisect_left
from collections import OrderedDict
from functools import cache
from itertools import accumulate, pairwise
from typing import NamedTuple

import numpy as np
from PIL import Image

from kei_exp.kie.extract import desktop_tesseract
from kei_exp.kie.extract.value_mark import CONTEXT, SCALE, folded

logger = logging.getLogger(__name__)

Pixels = tuple[int, int, int, int]

SLACK = 1             # every alignment within this many edits of the best must place the value alike
MARGIN_PX = 6         # the crop reaches this far beyond the block's box
PAD_PX = 48           # the crop's border, in its own paper tone: a white one on a grey page reads as one blot
GROW_PX = 1           # a word's box grows by this on each side: Tesseract's boxes shave the outermost ink
NARROWER = 0.9        # the marks' areas together stay under this share of the crop's
MARKS = 64            # the most boxes a link carries (Studio's contract)
LONGEST = 4000        # folded characters of a block, or of its reading, that are aligned
LANGUAGES = "eng+dan+deu+fra"
SECONDS = 30          # one reading's limit; none starts with less left of its call's allowance
SHORTEST = 5          # on Desktop none starts with less left of its round, and one gets at most what is left
KEPT = 512            # readings kept, the least recently used dropped first


class Word(NamedTuple):
    text: str
    box: Pixels             # in the crop's pixels
    line: tuple[int, ...]   # the reader's own line identity


def _disorder(words: list[Word], size: tuple[int, int]) -> str | None:
    """Why `words` are not in the order of their places, left to right along each line and line under line, or None.
    Middles are compared, not edges: the boxes of neighbouring words and lines often touch or nest, and a value beside
    such a touch is refused on its own (`Scan.place`), not its whole block. Two columns read row by row pass: nothing
    here shows that the block is one column, so `Scan._words` never relies on it."""
    width, height = size
    lines: list[list[Word]] = []
    seen = set()
    for word in words:
        x0, y0, x1, y1 = word.box
        if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height):
            return "word outside the crop"
        if not lines or word.line != lines[-1][0].line:
            if word.line in seen:
                return "lines out of order"
            seen.add(word.line)
            lines.append([])
        lines[-1].append(word)
    lowest = None
    for line in lines:
        if any(b.box[0] + b.box[2] <= a.box[0] + a.box[2] for a, b in pairwise(line)) \
                or max(word.box[1] for word in line) >= min(word.box[3] for word in line):
            return "words out of order"
        middles = [word.box[1] + word.box[3] for word in line]
        if lowest is not None and min(middles) <= lowest:
            return "lines out of order"
        lowest = max(middles)
    return None


def _distances(a: str, b: np.ndarray) -> np.ndarray:
    """The edit distance of every prefix of `a` to every prefix of `b` (code points), at unit costs. No distance
    passes LONGEST, so sixteen bits hold every sum of two."""
    reach = np.arange(len(b) + 1, dtype=np.int16)
    rows = np.empty((len(a) + 1, len(b) + 1), dtype=np.int16)
    rows[0] = reach
    for i, char in enumerate(a, 1):
        row = rows[i]
        row[0] = i
        np.minimum(rows[i - 1, 1:] + 1, rows[i - 1, :-1] + (b != ord(char)), out=row[1:])
        np.minimum.accumulate(row - reach, out=row)  # a run of insertions: row[j] = min over k <= j of row[k] + j - k
        row += reach
    return rows


def _spelled(texts: list[str]) -> tuple[str, list[int], list[int]]:
    """The folded spelling of `texts` joined, and where each of them starts and ends in it."""
    each = [folded(text)[0] for text in texts]
    ends = list(accumulate(map(len, each)))
    return "".join(each), [end - len(one) for end, one in zip(ends, each)], ends


class Scan:
    """A block's canonical `text` beside the `words` a reader placed on its crop of `size` pixels."""

    def __init__(self, text: str, words: list[Word], size: tuple[int, int]):
        self.text, self.words, self.size = text, words, size
        self.seg, self.owner = folded(text)
        self.ocr, self.starts, self.ends = _spelled([word.text for word in words])
        self._tables: tuple[np.ndarray, np.ndarray, np.ndarray] | None = None
        if not words or not self.seg or not self.ocr:
            self.refusal: str | None = "nothing read"
        elif max(len(self.seg), len(self.ocr)) > LONGEST:
            self.refusal = "block too long"
        else:
            self.refusal = _disorder(words, size)

    def _aligned(self, left: int, right: int) -> int | str:
        """Where `seg[left:right]` starts in the reading, when every alignment of the two texts within SLACK edits
        of the best maps each of its characters, unchanged, to the same character of the reading; else why not. An
        edit is allowed on a path when the best prefix before it and the best suffix after it stay within the budget,
        so no path is enumerated."""
        seg, n, m = self.seg, len(self.seg), len(self.ocr)
        if self._tables is None:
            codes = np.array([ord(char) for char in self.ocr], dtype=np.int32)
            self._tables = codes, _distances(seg, codes), _distances(seg[::-1], codes[::-1])[::-1, ::-1]
        codes, before, after = self._tables  # after[i, j]: seg[i:] against ocr[j:]
        budget = int(before[n, m]) + SLACK
        mapped: list[int] = []
        for i in range(left, right + 1):
            if (left < i < right or i == 0 == left or i == n == right) \
                    and (before[i, :-1] + 1 + after[i, 1:] <= budget).any():
                return "read differently"  # something else is read inside it, or before or after a text edge
            if i == right:
                break
            if (before[i] + 1 + after[i + 1] <= budget).any():
                return "read differently"  # a character of it can go unread
            same = codes == ord(seg[i])
            onto = np.flatnonzero(before[i, :-1] + ~same + after[i + 1, 1:] <= budget)
            if len(onto) != 1 or not same[onto[0]]:
                return "read differently"
            mapped.append(int(onto[0]))
        if mapped != list(range(mapped[0], mapped[0] + right - left)):
            return "read differently"
        if (left == 0 and mapped[0] != 0) or (right == n and mapped[-1] != m - 1):
            return "edge not anchored"
        return mapped[0]

    def _words(self, start: int, end: int) -> list[int] | str:
        """The words that print `text[start:end]`, or why they are not known. Whole printed words only, matched
        after widening `CONTEXT` until unique in `self.ocr` (or the whole reading) so repeated words align
        unambiguously in reading order while swapped two-column or substring matches remain refused."""
        if not 0 <= start < end <= len(self.text):
            return "empty"
        lo, hi = bisect_left(self.owner, start), bisect_left(self.owner, end)
        if lo == hi:
            return "empty"
        context = CONTEXT
        while True:
            left, right = max(0, lo - context), min(len(self.seg), hi + context)
            needle = self.seg[left:right]
            at = self.ocr.find(needle)
            if (at < 0 or self.ocr.find(needle, at + 1) < 0) or (left == 0 and right == len(self.seg)):
                break
            context *= 2
        at = self._aligned(left, right)
        if isinstance(at, str):
            return at
        first = at + lo - left
        last = first + hi - lo
        chosen = [index for index, (begin, finish) in enumerate(zip(self.starts, self.ends))
                  if begin < last and finish > first]
        # Whole printed words only: a word's box says nothing of where a comma or a syllable inside it ends.
        tokens = [token for token in re.finditer(r"\S+", self.text) if token.start() < end and token.end() > start]
        if not chosen or self.starts[chosen[0]] != first or self.ends[chosen[-1]] != last \
                or tokens[0].start() != start or tokens[-1].end() != end \
                or "".join(self.text[start:end].split()) != "".join(self.words[index].text for index in chosen):
            return "not whole words"
        return chosen

    def place(self, spans: list[tuple[int, int]]) -> list[Pixels] | str:
        """One box per printed word of the value, in the crop's pixels, or the reason there is none: each word's
        own box grown by GROW_PX, inside the crop, clear of every other word's box, their areas together under
        NARROWER of the crop's."""
        if self.refusal is not None:
            return self.refusal
        chosen: list[int] = []
        for start, end in spans:
            found = self._words(start, end)
            if isinstance(found, str):
                return found
            chosen += found
        if len(set(chosen)) != len(chosen):
            return "spans overlap"
        if len(chosen) > MARKS:
            return "too many words"
        width, height = self.size
        boxes: list[Pixels] = []
        for index in chosen:
            x0, y0, x1, y1 = self.words[index].box
            x0, y0, x1, y1 = box = (x0 - GROW_PX, y0 - GROW_PX, x1 + GROW_PX, y1 + GROW_PX)
            if x0 < 0 or y0 < 0 or x1 > width or y1 > height:
                return "at the crop's edge"
            if any(other not in chosen and max(x0, a) < min(x1, c) and max(y0, b) < min(y1, d)
                   for other, (_, (a, b, c, d), _) in enumerate(self.words)):
                return "touches another word"
            boxes.append(box)
        if sum((x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in boxes) >= NARROWER * width * height:
            return "not narrower than its block"
        return boxes


_DISABLE_SCAN_MARKS = frozenset({"0", "false", "no", "off"})
_ENABLE_SCAN_MARKS = frozenset({"1", "true", "yes", "on"})


def _service_disabled() -> bool:
    """Whether non-desktop scan marks are turned off via FREE_SCAN_MARKS (fail-closed on unrecognized values)."""
    raw = os.environ.get("FREE_SCAN_MARKS")
    if raw is None:
        return False
    normalized = raw.strip().lower()
    if normalized in _ENABLE_SCAN_MARKS:
        return False
    if normalized in _DISABLE_SCAN_MARKS:
        return True
    logger.warning("Unrecognized FREE_SCAN_MARKS setting, disabling scan marks")
    return True


def available(*, desktop: bool = False) -> bool:
    """Recheck Desktop consent and models, or service toggle and Tesseract availability, before reading a crop."""
    if desktop or os.environ.get("FREE_DESKTOP") == "1":
        return desktop_tesseract.installed(LANGUAGES) is not None
    if _service_disabled():
        return False
    return _service_available()


@cache
def _service_available() -> bool:
    try:
        listed = subprocess.run(["tesseract", "--list-langs"], capture_output=True, text=True, timeout=SECONDS,
                                check=False)
    except (OSError, subprocess.TimeoutExpired):
        return False
    missing = set(LANGUAGES.split("+")) - set(listed.stdout.split())
    if missing:
        logger.warning("Tesseract lacks %s: values on scans keep their block marks", sorted(missing))
    return not missing


def read(crop: np.ndarray, *, desktop: bool = False, seconds: float = SECONDS) -> list[Word] | None:
    """The words Tesseract reads on the grey image `crop`, in its order, or None when it fails or takes more than
    SECONDS (on Desktop, `seconds`). The crop gets a border in its own paper tone (the lower median of its outermost
    ring)."""
    is_desktop = desktop or os.environ.get("FREE_DESKTOP") == "1"
    if not is_desktop and _service_disabled():
        return None
    try:
        ring = np.concatenate([crop[0], crop[-1], crop[1:-1, 0], crop[1:-1, -1]])
        tone = int(np.sort(ring)[(len(ring) - 1) // 2])
        png = io.BytesIO()
        Image.fromarray(np.pad(crop, PAD_PX, constant_values=tone)).save(png, format="PNG")
        args = ["stdin", "stdout", "--oem", "1", "--psm", "6", "-l", LANGUAGES, "--dpi", str(72 * SCALE)]
        if is_desktop:
            installed = desktop_tesseract.installed(LANGUAGES)
            if installed is None:
                return None
            # Set the TSV switch directly so a configuration file is never searched for.
            output = installed.run([*args, "--tessdata-dir", str(installed.data), "-c", "tessedit_create_tsv=1"],
                                   seconds, png.getvalue())
        else:
            done = subprocess.run(
                ["nice", "-n", "10", "tesseract", *args, "tsv"], input=png.getvalue(), capture_output=True,
                timeout=SECONDS, check=False, env={**os.environ, "OMP_THREAD_LIMIT": "1"})
            if done.returncode:
                raise OSError(done.stderr.decode("utf-8", "replace")[-200:])
            output = done.stdout
        crop_height, crop_width = crop.shape[:2]
        words = []
        for row in output.decode("utf-8").splitlines()[1:]:
            cells = row.split("\t")
            if cells[0] == "5" and cells[11].strip():  # a word; its box is left, top, width, height
                left, top, width, height = (int(cell) for cell in cells[6:10])
                wx0, wy0, wx1, wy1 = left - PAD_PX, top - PAD_PX, left + width - PAD_PX, top + height - PAD_PX
                if wx1 <= 0 or wy1 <= 0 or wx0 >= crop_width or wy0 >= crop_height:
                    continue
                cx0, cy0, cx1, cy1 = max(0, wx0), max(0, wy0), min(crop_width, wx1), min(crop_height, wy1)
                if cx0 < cx1 and cy0 < cy1:
                    words.append(Word(cells[11], (cx0, cy0, cx1, cy1), tuple(int(cell) for cell in cells[1:5])))
        return words
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError) as error:
        # OCR text and host paths must not enter Desktop diagnostics.
        if is_desktop:
            logger.warning("Tesseract did not read a block: %s", type(error).__name__)
        else:
            logger.warning("Tesseract did not read a block: %r", error)
        return None


# What Tesseract read on a crop, by the crop's own pixels: a block is read once for an extraction's partial and final
# placements, on whichever thread asks first or again; a reading that failed is kept too, and not tried again.
_READINGS: OrderedDict[tuple, list[Word] | None] = OrderedDict()
_LOCK = threading.Lock()


class Page:
    """One rendered page: its blocks are read at most once each, and none is begun with less than SECONDS left
    before `deadline` (`time.monotonic`). The alignment tables of one block at a time are held.

    On Desktop `deadline` closes a shorter round (`desktop_tesseract.ROUND_SECONDS`), and keeping SECONDS in hand
    would let readings begin only in its first ROUND_SECONDS - SECONDS. There a reading begins while SHORTEST are
    left, limited to what is left, so none still runs after `deadline` either; one cut short by it is not kept."""

    def __init__(self, image: np.ndarray, deadline: float, *, desktop: bool = False):
        self.desktop = desktop
        self.image, self.deadline = image, deadline
        self.scans: dict[tuple[Pixels, str], Scan | str] = {}
        self.last: Scan | None = None

    def _scan(self, text: str, anchor: tuple[float, float, float, float]) -> tuple[Pixels, Scan | str]:
        x0, y0, x1, y1 = (round(value * SCALE) for value in anchor)
        height, width = self.image.shape
        crop = (max(0, x0 - MARGIN_PX), max(0, y0 - MARGIN_PX), min(width, x1 + MARGIN_PX), min(height, y1 + MARGIN_PX))
        if (crop, text) not in self.scans:
            words = None
            if crop[0] < crop[2] and crop[1] < crop[3]:
                pixels = self.image[crop[1]:crop[3], crop[0]:crop[2]]
                key = (self.desktop, pixels.shape, hashlib.blake2b(pixels.tobytes(), digest_size=16).digest())
                with _LOCK:
                    known = key in _READINGS
                    if known:
                        _READINGS.move_to_end(key)
                        words = _READINGS[key]
                if not known:
                    left = self.deadline - time.monotonic()
                    if left < (SHORTEST if self.desktop else SECONDS):
                        return crop, "out of time"  # not remembered: a later placement may have time
                    if self.desktop:
                        words = read(pixels, desktop=True, seconds=min(SECONDS, left))
                        if words is None and left < SECONDS and time.monotonic() >= self.deadline:
                            return crop, "out of time"  # the round's end may have cut it short: not remembered
                    else:
                        words = read(pixels)
                    with _LOCK:
                        _READINGS[key] = words
                        while len(_READINGS) > KEPT:
                            _READINGS.popitem(last=False)
            self.scans[crop, text] = "not read" if words is None else Scan(
                text, words, (crop[2] - crop[0], crop[3] - crop[1]))
        scan = self.scans[crop, text]
        if self.last is not None and self.last is not scan:
            self.last._tables = None  # megabytes for a long block: recomputed if a later link returns to it
        self.last = scan if isinstance(scan, Scan) else None
        return crop, scan

    def place(self, text: str, spans: list[tuple[int, int]],
              anchor: tuple[float, float, float, float]) -> list[list[float]] | str:
        """The value's boxes in page points, rounded as every value mark's are, or the reason there is none."""
        crop, scan = self._scan(text, anchor)
        boxes = scan if isinstance(scan, str) else scan.place(spans)
        if isinstance(boxes, str):
            return boxes
        return [[round((crop[0] + x0) / SCALE, 2), round((crop[1] + y0) / SCALE, 2),
                 round((crop[0] + x1) / SCALE, 2), round((crop[1] + y1) / SCALE, 2)] for x0, y0, x1, y1 in boxes]
