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
    if len(raw) > 64 or sum(raw.count(c) for c in "$€£") > 1:
        return None
    if raw.startswith(("$", "€", "£")):
        raw = raw[1:]
    if raw.startswith("(") and raw.endswith(")"):
        raw = "-" + raw[1:-1]
    if raw.endswith("-"):
        raw = "-" + raw[:-1]
    if not re.fullmatch(r"[+-]?[$€£]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)", raw):
        return None
    return Decimal(raw.translate(str.maketrans("", "", ",$€£")))


def same_line(a, b):
    return abs(a.y - b.y) <= max(a.height, b.height) * 0.55


def by_position(words):
    lines = []
    for word in sorted(words, key=lambda w: (w.y, w.left)):
        if not lines or not same_line(lines[-1][0], word):
            lines.append([word])
        else:
            lines[-1].append(word)
    return [word for line in lines for word in sorted(line, key=lambda w: w.left)]


def join_signs(words):
    """Keep adjacent signs and accounting parentheses attached even when split by OCR."""
    stream = []
    i = 0
    while i < len(words):
        group = [words[i]]
        i += 1
        while i < len(words) and len(group) < 5:
            following = words[i]
            last = group[-1]
            if not same_line(last, following) or not -.003 < following.left - last.right < .018:
                break
            raw = "".join(w.text for w in group)
            prefix = re.fullmatch(r"[($€£+−-]+", raw)
            # Do not let a split thousands separator or a range prove either endpoint.
            punctuation = following.text.startswith((")", "-", "−", "%", ",", "."))
            continuation = raw.endswith((",", ".", "-", "−")) and following.text[:1].isdecimal()
            if not (prefix or continuation or (punctuation and any(c.isdigit() for c in raw))):
                break
            group.append(following)
            i += 1
        stream.append(bound("".join(w.text for w in group), group))
    return stream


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
    stream = join_signs(by_position(words))
    for i, first in enumerate(stream):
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
    return index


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
    index = occurrences(words, values.values())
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
    # A missing sign in an OCR pass must not turn a printed debit into a credit.
    missing = {path for path, group in options.items() if not group and
               (isinstance(values[path], str) or Decimal(str(values[path])).copy_negate() not in index)}
    return matches, missing
