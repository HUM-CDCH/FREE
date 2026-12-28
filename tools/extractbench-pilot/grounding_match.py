"""Locate printed scalars on one cited page. Ambiguous matches remain unboxed."""

from __future__ import annotations

import re
import unicodedata
from collections import defaultdict
from decimal import Decimal

from grounding_words import bound


def text_key(value):
    return " ".join(unicodedata.normalize("NFC", value).casefold().split())


def number(text):
    """Match printed decimal amounts without dropping signs or accepting broken grouping."""
    raw = text.replace("−", "-")
    if len(raw) > 64 or sum(raw.count(c) for c in "$€£¥") > 1:
        return None
    if raw.startswith(("$", "€", "£", "¥")):
        raw = raw[1:]
    if raw.startswith("(") and raw.endswith(")"):
        raw = "-" + raw[1:-1]
    if raw.endswith("-"):
        raw = "-" + raw[:-1]
    if not re.fullmatch(r"[+-]?[$€£¥]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)", raw):
        return None
    return Decimal(raw.translate(str.maketrans("", "", ",$€£¥")))


def same_line(a, b):
    return abs(a.y - b.y) <= max(a.height, b.height) * 0.55


def lines_by_position(words):
    lines = []
    for word in sorted(words, key=lambda w: (w.y, w.left)):
        if not lines or not same_line(lines[-1][0], word):
            lines.append([word])
        else:
            lines[-1].append(word)
    for line in lines:
        yield sorted(line, key=lambda w: w.left)


SWAP_SEPARATORS = str.maketrans(".,", ",.")
NUMERIC_PART = re.compile(r"[\d$€£¥()+−–—%.,/:_-]+")


def join_numeric_parts(words):
    """Treat adjacent numeric fragments on one line as a unit, including dates and ranges."""
    stream = []
    i = 0
    while i < len(words):
        first = words[i]
        i += 1
        if not NUMERIC_PART.fullmatch(first.text):
            stream.append(first)
            continue
        group = [first]
        while i < len(words):
            following = words[i]
            if not -.003 < following.left - group[-1].right < .018 or not NUMERIC_PART.fullmatch(following.text):
                break
            group.append(following)
            i += 1
        # Keep a space between two digit groups. Joining "1 001" would invent "1001".
        raw = " ".join(w.text for w in group)
        stream.append(bound(re.sub(r"(?<!\d) | (?!\d)", "", raw), group))
    return stream


def ocr_magnitudes(value):
    """Either decimal convention can veto a second reading. Use number() directly for numeric matches."""
    if not isinstance(value, str):
        yield Decimal(str(value)).copy_abs()
        return
    compact = "".join(value.split())
    for form in {compact, compact.translate(SWAP_SEPARATORS)}:
        if (amount := number(form)) is not None:
            yield amount.copy_abs()


def magnitudes(text):
    """A lossy OCR pass can drop a sign, detach a fragment or split off the cents."""
    yield from ocr_magnitudes(text)
    for token in re.findall(r"\d+(?:,\d{3})*(?:\.\d+)?|\.\d+", text):
        whole, dot, fraction = token.partition(".")
        for piece in {token, whole, dot + fraction, fraction}:
            if piece and (amount := number(piece)) is not None:
                yield amount


def page_label(stream, index):
    if not index or not stream[index].text.isdecimal():
        return False
    word, previous = stream[index], stream[index - 1]
    if not same_line(previous, word):
        return False
    if previous.text.lower().rstrip(".:") in {"page", "pg"} and word.left - previous.right <= .06:
        return True
    return (index >= 3 and previous.text.lower() == "of" and stream[index - 3].text.lower() == "page"
            and same_line(stream[index - 3], word))


def occurrences(words, values):
    """Index only requested whole words and short contiguous phrases on this page."""
    strings = {text_key(v) for v in values if isinstance(v, str)}
    prefixes = set()
    for text in strings:
        parts = text.split()
        prefixes.update(" ".join(parts[:i]) for i in range(1, len(parts)))
    index = defaultdict(list)
    printed = set()
    stream = [word for line in lines_by_position(words) for word in join_numeric_parts(line)]
    for i, first in enumerate(stream):
        if NUMERIC_PART.fullmatch(first.text.replace(" ", "")):
            printed.update(magnitudes(first.text))
        if page_label(stream, i):
            continue
        amount = number(first.text)
        if amount is not None:
            index[amount].append(first)
        phrase = text_key(first.text)
        if phrase in strings:
            index[phrase].append(first)
        for j in range(i + 1, min(i + 32, len(stream))):
            if phrase not in prefixes:
                break
            previous, following = stream[j - 1], stream[j]
            if not same_line(previous, following) or following.left - previous.right > .04:
                break
            phrase += " " + text_key(following.text)
            if phrase in strings:
                index[phrase].append(bound(phrase, stream[i:j + 1]))
    return index, printed


def record(path):
    match = re.match(r"^(.*\[\d+\])\.", path)
    return match[1] if match else None


def eligible(path, value):
    if path.rsplit(".", 1)[-1] in {"source_page", "pdf_page"}:
        return False
    if re.fullmatch(r"checks\[\d+\]\.line_no", path):
        return False
    if isinstance(value, str):
        return 0 < len(value) <= 320 and any(c.isalnum() for c in value)
    return type(value) in (int, float)


def locate(values, words, anchors):
    """Repeated printings need a unique match on the row of a known sibling."""
    index, printed = occurrences(words, values.values())
    options = {path: index.get(text_key(v) if isinstance(v, str) else Decimal(str(v)), [])
               for path, v in values.items()}
    rows = defaultdict(list)
    for path, word in anchors.items():
        if key := record(path):
            rows[key].append(word)
    for path, group in options.items():
        if len(group) == 1 and (key := record(path)):
            rows[key].append(group[0])

    matches = {}
    for path, group in options.items():
        siblings = rows.get(record(path))
        if siblings:
            group = [w for w in group if all(same_line(w, sibling) for sibling in siblings)]
        if len(group) == 1:
            matches[path] = group[0]
    # Only request OCR for missing text, never for a conflicting printed amount.
    missing = set()
    for path, group in options.items():
        if group:
            continue
        if printed.isdisjoint(ocr_magnitudes(values[path])):
            missing.add(path)
    return matches, missing
