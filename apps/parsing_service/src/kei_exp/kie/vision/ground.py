"""Deterministic multi-signal word/line grounder emitting direct FREE box Evidence links.

Grounds extracted scalar values strictly against verified printed words from DocumentIndex (either PDFium text
or locally recognized words). Model-drawn 0..1000 boxes are explicitly dropped and never accepted as Evidence.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any

from kei_exp.kie.extract.locate import MONTHS_EN, MONTHS_IT
from kei_exp.kie.extract.schema import Schema, identity_key
from kei_exp.kie.vision.page_index import DocumentIndex, line_fragments
from kei_exp.kie.vision.protocol import BBox, BoxLink, BoxPt, PageIndex, ParsedRef, VisualLine, WordSpan
from kei_exp.kie.vision.reply import effective_ref, join_field_path, parse_refs, printed_matches

_EDGES = " :;,.-()[]\"'`"
_WS_RE = re.compile(r"\s+")
_CODE = r"(?:USD|EUR|GBP|CHF|DKK|SEK|NOK|JPY|CAD|AUD|CNY)"
_SYMBOL = r"(?:US\$|[€$£¥])"
_CURRENCY_RE = re.compile(rf"{_SYMBOL}|(?<![A-Za-z])(?:{_CODE}|kr\.?)(?![A-Za-z])", re.IGNORECASE)
_CURRENCY_PART_RE = re.compile(rf"{_SYMBOL}|(?:{_CODE}|kr)(?![A-Za-z])", re.IGNORECASE)
_CURRENCY_LEAD_RE = re.compile(
    rf"^(?:{_SYMBOL}|kr\s*\.?(?![A-Za-z])|{_CODE}(?![A-Za-z])(?:\s*\.(?!\d))?)", re.IGNORECASE,
)
_CURRENCY_TRAIL_RE = re.compile(
    rf"(?:{_SYMBOL}|(?<![A-Za-z])kr\s*\.?|(?<![A-Za-z]){_CODE}(?:\s*\.)?)$", re.IGNORECASE,
)
_KR_NO_DOT_END_RE = re.compile(r"(?<![A-Za-z])kr$", re.IGNORECASE)
_UNSIGNED_NUMBER_RE = re.compile(r"^(?:\d+(?:[.,]\d+)*|\.\d+)(?:[eE][+-]?\d+)?$", re.ASCII)
_EU_THOUSANDS_RE = re.compile(r"^\d{1,3}(?:\.\d{3})+$", re.ASCII)
_US_THOUSANDS_RE = re.compile(r"^\d{1,3}(?:,\d{3})+$", re.ASCII)
_SPACED_DECIMAL_SEP_RE = re.compile(r"[.,]\s+\d|\d\s+[.,]")
_RANGE_LEFT_LABEL_RE = re.compile(r"^(?:[A-Za-z]{1,4}[-/]?)?\d+(?:[/.-]\d+)*$", re.ASCII)


def _ends_with_unit(tok: str) -> bool:
    s = tok.strip().rstrip(".,;:")
    if not s:
        return False
    if s.endswith("%"):
        return True
    return any(m.end() == len(s) for m in _CURRENCY_RE.finditer(s))


_SPACE_GROUP_HEAD_RE = re.compile(r"^\d{1,3}$", re.ASCII)
_SPACE_GROUP_TAIL_RE = re.compile(r"^\d{3}(?:[.,]\d+)?$", re.ASCII)
_KEY_SPLIT_RE = re.compile(r"[^a-z0-9]+")
_MAX_BOXES = 64

_MONTH_NUMBER = {
    spelling.lower(): number
    for number, (en, it) in enumerate(zip(MONTHS_EN, MONTHS_IT), 1)
    for spelling in (en, en[:3], it)
}


@dataclass(frozen=True)
class _MatchCandidate:
    line_ids: tuple[int, ...]
    word_ids: tuple[int, ...]
    words: tuple[WordSpan, ...]
    bbox: BBox
    quality: float
    in_exact_span: bool

    @property
    def primary_line(self) -> int:
        return self.line_ids[0]


def _norm_text(s: str) -> str:
    s = s.replace("\u00a0", " ").replace("-\n", "").replace("\n", " ")
    s = _WS_RE.sub(" ", s).strip().lower()
    return s.strip(_EDGES)


def _key_tokens(field_name: str) -> set[str]:
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", field_name)
    raw = _KEY_SPLIT_RE.split(spaced.lower())
    stop = {"id", "no", "num", "val", "value", "field", "item", "row", "line", "the", "of"}
    toks = {t for t in raw if len(t) >= 2 and t not in stop}
    return toks or {t for t in raw if len(t) >= 2}


def _without_trailing_units(text: str) -> str:
    while True:
        if text.endswith("%"):
            text = text.rstrip("%").strip()
        elif unit := _CURRENCY_TRAIL_RE.search(text):
            text = text[:unit.start()].strip()
        else:
            return text


def _parse_decimal(text: str) -> Decimal | None:
    s = text.strip().replace("−", "-").replace("–", "-")
    # Accounting parentheses may enclose the currency or just the amount.
    if "(" in s and ")" in s:
        if s.endswith((").", "),", ");", "):")):
            s = s[:-1]
        if s[-1] in ".,;:":
            s = s[:-1].strip()
        while unit := _CURRENCY_LEAD_RE.match(s):
            s = s[unit.end():].strip()
        s = _without_trailing_units(s)

    negative = s.startswith("(") and s.endswith(")")
    if negative:
        s = s[1:-1].strip()
    signed = False
    while s:
        if unit := _CURRENCY_LEAD_RE.match(s):
            s = s[unit.end():].strip()
        elif s[0] in "+-":
            if signed or (negative and s[0] == "+"):
                return None
            negative, signed = s[0] == "-", True
            s = s[1:].strip()
        else:
            break

    s = s.rstrip(".,;:").strip()
    amount = _without_trailing_units(s)
    if amount != s:
        s = amount.rstrip(".,;:").strip()
    if _SPACED_DECIMAL_SEP_RE.search(s):
        return None
    s = s.replace(" ", "").replace("\u00a0", "")
    if not _UNSIGNED_NUMBER_RE.fullmatch(s):
        return None
    if "," in s and "." in s:
        # The last separator starts the fraction. Require groups of three before it.
        mark, grouping = (",", _EU_THOUSANDS_RE) if s.rfind(",") > s.rfind(".") else (".", _US_THOUSANDS_RE)
        whole, _, fraction = s.partition(mark)
        if mark in fraction or not grouping.fullmatch(whole):
            return None
        s = whole.replace(",", "").replace(".", "") + "." + fraction
    elif "," in s:
        parts = s.split(",")
        s = "".join(parts) if all(len(part) == 3 for part in parts[1:]) else s.replace(",", ".")
    try:
        value = Decimal(s)
        if not value.is_finite():
            return None
        return value.copy_negate() if negative else value
    except InvalidOperation:
        return None


def _parse_date(text: str) -> date | None:
    """One unambiguous date, independent of the worker's locale. Literal support is stricter."""
    s = _WS_RE.sub(" ", text.strip()).rstrip(".,;:")
    if not 6 <= len(s) <= 32:
        return None
    if match := re.fullmatch(r"([0-9]{4})([-/])([0-9]{1,2})\2([0-9]{1,2})", s):
        year, month, day = int(match[1]), int(match[3]), int(match[4])
    elif match := re.fullmatch(r"([0-9]{1,2})[./-]([0-9]{1,2})[./-]([0-9]{4})", s):
        a, b, year = map(int, match.groups())
        if a <= 12 and b <= 12:
            return None
        month, day = min(a, b), max(a, b)
    elif match := re.fullmatch(r"(?:([0-9]{1,2}) ([a-z]+)|([a-z]+) ([0-9]{1,2}),?) ([0-9]{4})", s.lower()):
        month = _MONTH_NUMBER.get(match[2] or match[3], 0)
        day, year = int(match[1] or match[4]), int(match[5])
    else:
        return None
    try:
        return date(year, month, day)
    except ValueError:
        return None


def _merge_word_bboxes(words: list[WordSpan] | tuple[WordSpan, ...]) -> BBox:
    x0 = min(w.bbox[0] for w in words)
    y0 = min(w.bbox[1] for w in words)
    x1 = max(w.bbox[0] + w.bbox[2] for w in words)
    y1 = max(w.bbox[1] + w.bbox[3] for w in words)
    return (x0, y0, max(x1 - x0, 1e-6), max(y1 - y0, 1e-6))


def _line_boxes_pt(page_geom: PageIndex, words: tuple[WordSpan, ...]) -> tuple[BoxPt, ...]:
    """Merge matched words into one PDF-point box per printed line (up to _MAX_BOXES)."""
    if not words:
        return ()
    ordered = sorted(words, key=lambda w: (w.y_center, w.bbox[0]))
    groups: list[list[WordSpan]] = [[ordered[0]]]
    for word in ordered[1:]:
        cur = groups[-1]
        cur_y = sum(w.y_center for w in cur) / len(cur)
        cur_h = max(w.bbox[3] for w in cur)
        if abs(word.y_center - cur_y) <= max(0.006, 0.55 * max(cur_h, word.bbox[3])):
            cur.append(word)
        else:
            groups.append([word])
    if len(groups) > _MAX_BOXES:
        return ()
    return tuple(page_geom.norm_to_pt(_merge_word_bboxes(group)) for group in groups)


def _is_unit_token(tok: str) -> bool:
    s = tok.strip().rstrip(".,;:")
    return bool(s) and (s == "%" or _CURRENCY_RE.fullmatch(s) is not None)


def _scan_wrapper_parts(tok: str) -> tuple[str, ...] | None:
    """Decompose a neighbor token strictly into '(', ')', '-', '+', 'U' (unit), and 'P' (punctuation)."""
    # Repeated ASCII dashes are table leaders. A single dash can change the sign.
    if re.fullmatch(r"-{2,}", tok.strip()):
        return None
    s = tok.strip().replace("−", "-").replace("–", "-").replace("—", "-")
    if s.endswith("(") and s[0].isalpha() and not _CURRENCY_PART_RE.match(s):
        return ("(",)
    if s.startswith(")"):
        s = s.rstrip("*†‡")
    parts: list[str] = []
    pos = 0
    n = len(s)
    while pos < n:
        ch = s[pos]
        if ch.isspace():
            pos += 1
            continue
        if ch in ("(", ")", "-", "+"):
            parts.append(ch)
            pos += 1
            continue
        if ch == "%":
            parts.append("U")
            pos += 1
            continue
        if ch in ".,;:":
            parts.append("P")
            pos += 1
            continue
        m_cur = _CURRENCY_PART_RE.match(s, pos)
        if m_cur:
            parts.append("U")
            pos = m_cur.end()
            continue
        return None
    return tuple(parts) if parts else None


def _is_space_group_pair(left_tok: str, right_tok: str, *, left_after_kr: bool = False) -> bool:
    left_core = left_tok.strip().replace("\u2212", "-").replace("\u2013", "-")
    if left_after_kr and left_core.startswith("."):
        left_core = left_core[1:].strip()
    while True:
        stripped = left_core.lstrip("(-+").strip()
        if stripped != left_core:
            left_core = stripped
            continue
        m_cur = _CURRENCY_RE.match(left_core)
        if m_cur:
            left_core = left_core[m_cur.end() :].strip()
            continue
        break
    right_core = right_tok.strip().replace("\u2212", "-").replace("\u2013", "-")
    while True:
        stripped = right_core.rstrip(".,;:)%-+").strip()
        if stripped != right_core:
            right_core = stripped
            continue
        changed = False
        for m_cur in _CURRENCY_RE.finditer(right_core):
            if m_cur.end() == len(right_core):
                right_core = right_core[: m_cur.start()].strip()
                changed = True
                break
        if changed:
            continue
        break
    return bool(
        _SPACE_GROUP_HEAD_RE.fullmatch(left_core) and _SPACE_GROUP_TAIL_RE.fullmatch(right_core)
    )


@dataclass(frozen=True)
class _NumberLine:
    """A number can span several adjacent tokens. Its sign or digits cannot be left out."""

    words: tuple[WordSpan, ...]
    width: float
    height: float

    def adjacent(self, i: int, *, tight: bool = False) -> bool:
        """Check the boundary immediately before word i, in displayed page points."""
        if not 0 < i < len(self.words):
            return False
        a, b = self.words[i - 1], self.words[i]
        x, y, w, h = a.bbox
        right, top, _, other = b.bbox
        if min(y + h, top + other) - max(y, top) < 0.3 * min(h, other):
            return False
        gap = (right - (x + w)) * (self.width if self.width > 0 else 612.0)
        size = max(h, other, 1e-4) * (self.height if self.height > 0 else 792.0)
        return -0.35 * size <= gap <= (0.9 if tight else 1.5) * size

    def text(self, i: int) -> str:
        return self.words[i].text.strip()

    def bare_kr(self, i: int) -> bool:
        return (self.text(i).startswith(".") and self.adjacent(i)
                and _KR_NO_DOT_END_RE.search(self.text(i - 1)) is not None)

    def group(self, i: int) -> bool:
        return self.adjacent(i, tight=True) and _is_space_group_pair(
            self.text(i - 1), self.text(i), left_after_kr=self.bare_kr(i - 1)
        )

    def range_dash(self, i: int) -> bool:
        """An amount or range label before a separate dash, as in '100 USD - 200 USD'."""
        if self.text(i) not in ("-", "−", "–") or not self.adjacent(i + 1):
            return False
        units = 0
        while self.adjacent(i):
            i -= 1
            text = self.text(i)
            if text == "." and self.adjacent(i) and _ends_with_unit(self.text(i - 1)):
                continue
            if units < 2 and _is_unit_token(text):
                units += 1
                continue
            return _parse_decimal(text) is not None or bool(_RANGE_LEFT_LABEL_RE.fullmatch(text.strip("()[].,;:")))
        return False

    def has_sign_outside(self, start: int, end: int, text: str) -> bool:
        """Refuse a substring of a signed amount or conflicting wrappers around the same amount."""
        text = text.replace("−", "-").replace("–", "-")
        digits = [i for i, c in enumerate(text) if c.isdigit()]
        prefix = text[:digits[0]]
        parens = "(" in text and ")" in text
        signed = parens or "-" in prefix or "+" in prefix
        plus = int("+" in prefix)
        opening = not parens and "(" in prefix
        closing = not parens and ")" in text[digits[-1] + 1:]
        for i in range(start - 1, max(-1, start - 7), -1):
            if not self.adjacent(i + 1):
                break
            parts = _scan_wrapper_parts(self.text(i))
            if not parts or ")" in parts or (not signed and parts == ("-",) and self.range_dash(i)):
                break
            plus += parts.count("+")
            if "-" in parts or plus > 1 or (signed and "+" in parts):
                return True
            opening |= "(" in parts

        trailing_minus = False
        units = 0
        for i in range(end, min(len(self.words), end + 6)):
            if not self.adjacent(i):
                break
            parts = _scan_wrapper_parts(self.text(i))
            if not parts:
                # A following number makes this a range, not a trailing accounting minus.
                if any(c.isdigit() for c in self.text(i)):
                    trailing_minus = False
                break
            if "(" in parts:
                break
            closing |= ")" in parts
            if signed and opening and "+" in parts:
                return True
            if trailing_minus:
                after_unit = self.text(i) == "." and _ends_with_unit(self.text(i - 1))
                if after_unit:
                    continue
                if units >= 2 or not (all(p == "U" for p in parts) or
                        (parts == ("U", "P") and self.text(i).endswith(".") and _ends_with_unit(self.text(i)))):
                    return True
                units += 1
            elif "-" in parts:
                trailing_minus = True
                if any(p != "U" for p in parts[parts.index("-") + 1:]):
                    return True
        return trailing_minus or (opening and closing and (not signed or ("+" in prefix and not parens)))

    def matches(self, start: int, end: int, text: str, amount: Decimal) -> bool:
        if _parse_decimal(text) != amount:
            return False
        span = range(start, end)
        if any(not self.words[i].upright for i in span) or self.bare_kr(start):
            return False
        if end - start > 1:
            if any(not self.adjacent(i) for i in range(start + 1, end)) or any(self.range_dash(i) for i in span):
                return False
        digits = [i for i in span if any(c.isdigit() for c in self.text(i))]
        if any(b != a + 1 or not self.group(b) for a, b in zip(digits, digits[1:])):
            return False
        if (digits[0] == start and self.group(start)) or (digits[-1] == end - 1 and self.group(end)):
            return False
        return amount == 0 or not self.has_sign_outside(start, end, text)


def _candidates(page: PageIndex, value, field_type, lines, span=None) -> list[_MatchCandidate]:
    """Parse the requested value once, then compare it with the eligible lines."""
    if not lines or value is None or isinstance(value, (dict, list)):
        return []
    if isinstance(value, bool):
        targets = {"true", "yes", "checked"} if value else {"false", "no", "unchecked"}
        matches = []
        for line in lines:
            exact = bool(span and span[0] <= line.line_id <= span[1])
            for word in line.words:
                # "Invoice No. 123" is not a negative answer.
                if not value and word.text.strip().lower().startswith("no."):
                    continue
                if _norm_text(word.text) in targets:
                    matches.append(_MatchCandidate((line.line_id,), (word.word_id,), (word,), word.bbox, 0.85, exact))
        return matches

    text = str(value)
    normal = _norm_text(text)
    calendar_day = _parse_date(value) if isinstance(value, str) else None
    if (isinstance(value, str) and len(normal.split()) >= 2
            and field_type not in ("date", "number", "integer") and calendar_day is None):
        line_ids = {word.word_id: line.line_id for line in lines for word in line.words}
        return _phrase_matches(value, lines, line_ids, span)

    numeric = isinstance(value, (int, float, Decimal)) or field_type in ("number", "integer")
    target = value if isinstance(value, Decimal) else _parse_decimal(text) if numeric else None
    limit = 6 if target is not None else len(normal.split()) + 3
    matches = []
    for line in lines:
        words = line.words
        exact = bool(span and span[0] <= line.line_id <= span[1])
        geometry = _NumberLine(words, page.width_pt, page.height_pt)
        hits = []
        for start in range(len(words)):
            for end in range(start + 1, min(len(words), start + limit) + 1):
                group = words[start:end]
                printed = " ".join(w.text for w in group)
                if target is not None:
                    if not geometry.matches(start, end, printed, target):
                        continue
                    quality = 0.96 if len(group) == 1 else 0.90
                elif normal and _norm_text(printed) == normal:
                    quality = 1.0
                elif len(group) == 1 and normal and ":" in printed and _norm_text(printed.split(":", 1)[1]) == normal:
                    quality = 0.92
                elif calendar_day and len(group) <= 4 and calendar_day == _parse_date(printed):
                    quality = 0.93
                else:
                    continue
                ids = tuple(w.word_id for w in group)
                hits.append(_MatchCandidate((line.line_id,), ids, group, _merge_word_bboxes(group), quality, exact))

        # Prefer the smallest complete printing over the same amount with currency or punctuation.
        if target is not None and len(hits) > 1:
            sets = [set(hit.word_ids) for hit in hits]
            hits = [hit for hit, ids in zip(hits, sets) if not any(other < ids for other in sets)]
        matches.extend(hits)
    return matches


def _aligned(a, b):
    return (a[-1].bbox[0] + a[-1].bbox[2] > b[0].bbox[0]
            and b[-1].bbox[0] + b[-1].bbox[2] > a[0].bbox[0])


def _column_runs(lines):
    """Continue only across adjacent lines with a unique overlapping column in both directions."""
    def overlaps(a, b):
        left, right = a[0], b[0]
        return _aligned(a, b) and abs(left.y_center - right.y_center) <= 3.5 * max(left.bbox[3], right.bbox[3])

    active, previous, last = [], [], None
    for line in lines:
        fragments = list(line_fragments(line))
        runs = [[] for _ in fragments]
        if last == line.line_id - 1:
            pairs = [(i, j) for i, a in enumerate(previous) for j, b in enumerate(fragments) if overlaps(a, b)]
            for i, j in pairs:
                if sum(a == i or b == j for a, b in pairs) == 1:
                    runs[j], active[i] = active[i], []
        yield from filter(bool, active)
        for run, part in zip(runs, fragments, strict=True):
            run.extend(part)
        previous, active, last = fragments, runs, line.line_id
    yield from active


def _phrase_matches(value, lines, line_ids, exact_range):
    """Search whole words once per column, including phrases longer than two lines."""
    target = _norm_text(value)
    wrap = any(c.isalpha() for c in value)
    matches = []
    for run in _column_runs(lines):
        starts, ends, tokens = {}, {}, []
        offset = 0
        for index, word in enumerate(run):
            token = " ".join(word.text.lower().split())
            tokens.append(token)
            starts[offset + len(token) - len(token.lstrip(_EDGES))] = index
            ends[offset + len(token.rstrip(_EDGES))] = index + 1
            offset += len(token) + 1
        text = " ".join(tokens)
        pos = text.find(target)
        while pos >= 0:
            end = pos + len(target)
            if pos in starts and end in ends:
                span = tuple(run[starts[pos]:ends[end]])
                ids = tuple(w.word_id for w in span)
                rows = tuple(dict.fromkeys(line_ids[i] for i in ids))
                exact = bool(exact_range and exact_range[0] <= rows[0] and rows[-1] <= exact_range[1])
                if len(rows) == 1 or (wrap and len(rows) <= _MAX_BOXES and (not exact_range or exact)):
                    matches.append(_MatchCandidate(rows, ids, span, _merge_word_bboxes(span), 1.0, exact))
            pos = text.find(target, pos + 1)
    return matches


def line_prints_number(value, page: PageIndex, line: VisualLine) -> bool:
    """Apply the same sign, unit, grouping and adjacency checks to a selected numeric premise."""
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return False
    return bool(_candidates(page, value, None, (line,)))


def _list_cells(page, span, name, values):
    """Use printed order only for a complete row of literals under one matching header."""
    if not span or span[0] != span[1] or span[0] < 2:
        return ()
    row = page.line_by_id(span[0])
    if not row:
        return ()
    # Cross a data row only while its words and numeric columns remain aligned.
    # A section break, another heading or a shifted column ends the table.
    previous = row
    for i in range(span[0] - 2, -1, -1):
        above = page.lines[i]
        if previous.bbox[1] - above.bbox[1] > 3.5 * max(previous.bbox[3], above.bbox[3]):
            return ()
        headers = [w for w in above.words if w.upright and _norm_text(w.text) == _norm_text(name)]
        if headers:
            break
        if not (row.column_gaps and row.column_gaps == above.column_gaps and len(row.words) == len(above.words)
                and any(w.text.isdecimal() for w in above.words)
                and all(a.upright and _aligned((a,), (b,)) and a.text.isdecimal() == b.text.isdecimal()
                        for a, b in zip(above.words, row.words))):
            return ()
        previous = above
    else:
        return ()
    if len(headers) != 1:
        return ()
    left, _, width, _ = headers[0].bbox
    cells = [w for w in row.words if left <= w.bbox[0] + w.bbox[2] / 2 <= left + width]
    if len(cells) != len(values) or not all(w.upright and printed_matches(v, w.text) for v, w in zip(values, cells)):
        return ()
    return cells


def _column_header_alignment_score(page_geom: PageIndex, cand: _MatchCandidate, field_name: str) -> float:
    tokens = _key_tokens(field_name)
    if not tokens:
        return 0.0
    cx0, cy0, cw, _ = cand.bbox
    cx_mid = cx0 + cw * 0.5
    best = 0.0
    for ln in page_geom.lines:
        if ln.line_id >= cand.primary_line:
            break
        if ln.bbox[1] >= cy0:
            continue
        for w in ln.words:
            wx0, _, ww, _ = w.bbox
            wx_mid = wx0 + ww * 0.5
            horiz_dist = abs(wx_mid - cx_mid)
            if horiz_dist <= max(0.09, cw * 1.4, ww * 1.4) and (tokens & _key_tokens(w.text)):
                v_dist = max(0.01, cy0 - ln.bbox[1])
                score = 3.0 if v_dist < 0.35 else 2.2
                score -= min(1.0, horiz_dist * 5.0)
                best = max(best, score)
    return best


def _left_label_alignment_score(page_geom: PageIndex, cand: _MatchCandidate, field_name: str) -> float:
    tokens = _key_tokens(field_name)
    if not tokens:
        return 0.0
    ln = page_geom.line_by_id(cand.primary_line)
    if ln is None:
        return 0.0
    cx0 = cand.bbox[0]
    left_words = [w for w in ln.words if w.word_id not in cand.word_ids and (w.bbox[0] + w.bbox[2]) <= cx0 + 1e-4]
    left_words.sort(key=lambda w: w.bbox[0], reverse=True)
    best = 0.0
    seen_colon = False
    for rank, w in enumerate(left_words[:3]):
        dist = cx0 - (w.bbox[0] + w.bbox[2])
        if dist > 0.16:
            break
        if rank > 0 and seen_colon and w.text.endswith(":"):
            break
        if w.text.endswith(":"):
            seen_colon = True
        if tokens & _key_tokens(w.text):
            best = max(best, 3.0 - min(1.0, dist * 5.0) - 0.15 * rank)
    return best


def _field_specificity_rank(value: Any) -> tuple[int, int]:
    if isinstance(value, str):
        is_num = _parse_decimal(value) is not None
        return (0 if not is_num and len(value.strip()) >= 5 else 1, -len(value.strip()))
    if isinstance(value, bool) or value is None:
        return (3, 0)
    return (2, -len(str(value)))


def _table_rows(lines, schema):
    """Associate cells with printed field names without assuming column order.

    Yield the line number, labelled cells and whether the table has an ID
    column. A header can exclude a row even if the model omitted it.
    """
    def heading(text):
        return re.sub(r"[\W_]", "", text.casefold())

    names = defaultdict(list)
    for node in schema.record_nodes:
        names[heading(node.name)].append(node.name)
    key = schema.identity_node.name if schema.identity_node else None
    if key and "id" not in names and re.search(r"[_ -][Ii][Dd]$|[a-z]I[Dd]$", key):
        names["id"].append(key)
    fields = {k: v[0] for k, v in names.items() if k and len(v) == 1}
    columns, previous = [], None
    for line in lines:
        if columns and line.bbox[1] - previous[1] > 3.5 * max(line.bbox[3], previous[3]):
            columns = []
        previous = line.bbox
        if not line.column_gaps:
            continue
        cells = [(" ".join(w.text for w in words), words) for words in line_fragments(line)
                 if all(w.upright for w in words)]
        labels = [fields.get(heading(s)) for s, _ in cells]
        known = [label for label in labels if label]
        # An ID header can stand between headings in another language.
        only_id = known == [key] and len(cells) >= 3 and all(s.replace(" ", "").isalpha() for s, _ in cells)
        if any(s.endswith(":") for s, _ in cells) or len(known) != len(set(known)):
            columns = []  # Repeated labels can be parallel cards.
        elif (len(known) >= 2 or only_id) and all(
                label or not any(c.isdigit() for c in s) for label, (s, _) in zip(labels, cells)):
            columns = list(zip(labels, (cell for _, cell in cells)))
            yield line.line_id, [], False
            continue

        pairs = [(i, j) for i, (_, head) in enumerate(columns)
                 for j, (_, cell) in enumerate(cells) if _aligned(cell, head)]
        named = {j: columns[i][0] for i, j in pairs}
        # Require at least two matches and a one-to-one alignment in both directions.
        if len(pairs) < 2 or len(named) != len(pairs) or len({i for i, _ in pairs}) != len(pairs):
            named.clear()
        explicit = bool(named and key and any(k == key for k, _ in columns))
        yield line.line_id, [(s, cell, named.get(j)) for j, (s, cell) in enumerate(cells)], explicit


def _number_column(lines, cells):
    """Only one contiguous column may print every candidate ID exactly once."""
    keys = {key for _, key, _ in cells.values()}
    if len(keys) < 2:
        return ()
    found = ()
    for run in _column_runs(lines):
        column = [cells[w.word_id] for w in run if w.word_id in cells]
        if len(column) == len(keys) and {key for _, key, _ in column} == keys:
            if found:
                return ()  # Two permutations are indistinguishable without a header.
            found = column
    return found


def _labelled_rows(rows, fields, printed):
    """Only unique aligned text cells can distinguish rows without printed identifiers."""
    owners = defaultdict(set)
    unmatched = set()
    for field in fields:
        labels = defaultdict(list)
        for key, row in rows:
            value = row.get(field)
            if value and any(c.isalpha() for c in value):
                labels[identity_key(value)].append(key)
        column = [(keys[0], *printed[label][0]) for label, keys in labels.items()
                  if len(keys) == 1 and len(printed.get(label, ())) == 1]
        if not column or any(name and name != field for *_, name in column):
            continue
        if len({line for _, line, *_ in column}) < 2 and column[0][-1] != field:
            continue
        left = max(x for _, _, x, _, _ in column)
        right = min(x for _, _, _, x, _ in column)
        if left >= right:
            continue
        for key, line, *_ in column:
            owners[line].add(key)
        # Another distinct label in the same column can belong to an omitted row.
        missing = any(not row.get(field) for _, row in rows)
        for label, places in printed.items():
            if label not in labels and len(places) == 1:
                line, x0, x1, name = places[0]
                if (not name or name == field) and x0 < right and left < x1:
                    if missing:
                        unmatched.add(line)
                    else:
                        owners[line].add(None)
    return owners, unmatched


def _corroborated_rows(rows, labels, fields, printed, table, owners, minimum):
    """A repeated label alone cannot distinguish rows whose ID the reply omitted.

    Require all the other quoted scalar cells on one unassigned table row,
    a distinct cell for each field, and no competing reply for that row.
    """
    assigned = {key for keys in owners.values() for key in keys}
    choices, claims = {}, Counter()
    for key, row in rows:
        if key[0] != "anonymous" or key in assigned:
            continue
        values = {name: row[name] for name in fields if row.get(name) is not None}
        labels_in_print = [printed.get(identity_key(values[name]), ()) for name in labels if name in values]
        if len(values) < minimum or not labels_in_print:
            continue
        matches = []
        # Start with the least frequent text. Only check lines that print it.
        for line, *_ in min(labels_in_print, key=len):
            if line in owners or line not in table:
                continue
            cells = table[line]
            pairs = [(field, i) for field, value in values.items() for i, (text, _, name) in enumerate(cells)
                     if (not name or name == field) and printed_matches(value, text)]
            if len(pairs) == len(values) == len(dict(pairs)) == len({i for _, i in pairs}):
                matches.append(line)
        claims.update(matches)
        if len(matches) == 1:
            choices[matches[0]] = {key}
    return {line: keys for line, keys in choices.items() if claims[line] == 1}


class BoxGrounder:
    """Grounds extracted JSON structures onto verified PDFium or OCR word boxes."""

    def __init__(self, doc: DocumentIndex, *, drift_tolerance: int = 2, catalog: bool = False) -> None:
        self.doc = doc
        self.drift_tolerance = drift_tolerance
        self.catalog = catalog
        self._claims: dict[tuple[int, tuple[int, ...]], str] = {}
        self._reply = 0
        self._identity: str | None = None
        self._columns: dict[tuple[int, int], tuple[str | None, set[str]]] = {}
        self._row_owners: dict[int, dict[int, set[tuple]]] = {}
        self._owned_lines: dict[tuple[int, tuple], list[VisualLine]] = defaultdict(list)
        self._ambiguous_ids: set[tuple[int, tuple]] = set()

    def _row_key(self, row, reply, index):
        # Local to this read. Never use a label to join records or as a durable identity.
        return identity_key(row.get(self._identity)) or ("anonymous", reply, index)

    def index_record_rows(self, schema: Schema, windows: Iterable[tuple[tuple[int, ...], list[dict]]]) -> None:
        """Find printed table rows before a neighbouring record can claim their cells.

        Include continuations of the same window. Printed identifiers take
        precedence over labels. Parallel cards cannot establish ownership.
        """
        identity = schema.identity_node
        self._identity = identity.name if identity else None
        numeric = identity and identity.type in ("integer", "number")
        labels = [n.name for n in schema.record_nodes if n.type in ("string", "verbatim-string")
                  and not n.record_identity and not n.allowed_values and n.evidence_policy in (None, "quoted")]
        known = defaultdict(list)
        for reply, (pages, rows) in enumerate(windows, 1):
            keyed = [(self._row_key(row, reply, i), row) for i, row in enumerate(rows)]
            for page in pages:
                known[page].extend(keyed)
        for page, rows in known.items():
            keys = {key for key, _ in rows}
            if not keys:
                continue
            anonymous = {key for key in keys if key[0] == "anonymous"}
            candidates, printed, owners = defaultdict(set), defaultdict(list), {}
            unnumbered = set()
            numbers, table = {}, {}
            lines = self.doc.get_page(page).lines
            for line, cells, explicit in _table_rows(lines, schema):
                if not cells:  # Headers never supply a record value.
                    owners[line] = set()
                    continue
                fields = {name for _, _, name in cells if name}
                if anonymous and not explicit:
                    table[line] = cells
                if explicit and self._identity not in fields:
                    unnumbered.add(line)
                for text, cell, name in cells:
                    if fields or identity:
                        for word in cell:
                            self._columns[page, word.word_id] = (name, fields)
                    if anonymous and any(c.isalpha() for c in text):
                        right = cell[-1].bbox[0] + cell[-1].bbox[2]
                        printed[identity_key(text)].append((line, cell[0].bbox[0], right, name))
                    if not identity or ((explicit or name) and name != self._identity):
                        continue
                    value = _parse_decimal(text) if numeric else text
                    key = identity_key(value)
                    if numeric and not printed_matches(value, text):
                        key = None
                    if explicit:
                        owners[line] = {key} if key else set()
                    elif key in keys:
                        candidates[line].add(key)
                        if text.isdecimal():
                            numbers[cell[0].word_id] = (line, key, cell)

            # Without a named column, a repeated ID among competing columns is ambiguous.
            repeated = Counter(key for ids in candidates.values() if len(ids) > 1 for key in ids)
            anchors = {key for ids in candidates.values() if len(ids) == 1 for key in ids}
            for line, matches in candidates.items():
                if len(matches) == 1 and len(anchors) >= 2:
                    owners[line] = matches
                elif len(matches) > 1 and any(repeated[key] > 1 for key in matches):
                    owners[line] = set()
            # A quantity can look like an ID, including on the very same row.
            number_rows = {line for line, _, _ in numbers.values()}
            quantity_only = set()
            if len(number_rows) < len(numbers):
                # Even a single match can be a quantity in an omitted row.
                for line in number_rows:
                    owners[line] = set()
                column = _number_column(lines, numbers)
                if column:
                    quantity_only = number_rows - {line for line, _, _ in column}
                else:
                    # The only row left over may be one the reply omitted.
                    self._ambiguous_ids.update((page, key) for _, key, _ in numbers.values())
                for line, key, cell in column:
                    owners[line] = {key}
                    fields = self._columns[page, cell[0].word_id][1]
                    fields.add(self._identity)
                    for word in cell:
                        self._columns[page, word.word_id] = (self._identity, fields)
            if anonymous:
                labelled, unmatched = _labelled_rows(rows, labels, printed)
                for line, matches in labelled.items():
                    if line in quantity_only and len(matches) == 1 and matches <= anonymous:
                        # The confirmed ID column rules out the apparent ID in a quantity cell.
                        owners[line] = matches
                    elif len(matches) == 1 and line not in candidates:
                        owners.setdefault(line, matches - {None})
                if table and (not identity or len(anchors) >= 2):
                    quoted = [n.name for n in schema.record_nodes
                              if n.type in ("string", "verbatim-string", "integer", "number")
                              and not n.allowed_values and n.evidence_policy in (None, "quoted")]
                    owners.update(_corroborated_rows(rows, labels, quoted, printed, table, owners,
                                                     minimum=2 if identity else 3))
                # Only exclude unclaimed labels after checking the other columns.
                for line in unmatched:
                    owners.setdefault(line, set())
            for line in unnumbered:
                owners[line] = owners.get(line, anonymous) & anonymous
            if owners:
                self._row_owners[page] = owners
                for line, matches in owners.items():
                    if len(matches) == 1:
                        self._owned_lines[page, next(iter(matches))].append(lines[line - 1])

    def _matches_column(self, page, hit, field):
        for word in hit.word_ids:
            name, fields = self._columns.get((page, word), (None, ()))
            if (name and name != field) or (not name and field in fields):
                return False
        return True

    def ground(
        self,
        data: Any,
        refs: dict[str, ParsedRef],
        window_pages: list[int] | None = None,
        field_types: dict[tuple[str | int, ...], str] | None = None,
        field_policies: dict[tuple[str | int, ...], str] | None = None,
        skip_derived: bool = False,
    ) -> list[BoxLink]:
        allowed = tuple(sorted(set(window_pages))) if window_pages is not None else None
        if allowed is not None:
            refs = {k: v for k, v in refs.items() if v.page in allowed}
        default = allowed[0] if allowed and len(allowed) == 1 else None
        # Only Catalog reserves a printing across continuations. Row numbers restart at zero.
        self._reply += 1
        if not self.catalog:
            self._claims.clear()
        last_line, ties = {}, {}
        links: list[BoxLink] = []
        record_keys = ([self._row_key(row, self._reply, i) for i, row in enumerate(data["records"])]
                       if self._row_owners else [])

        def scalar(value, path, ref, owner, array, siblings, cell=None):
            names = tuple(k for k in path if isinstance(k, str))
            policy = (field_policies or {}).get(names)
            if value is None or policy == "unverified" or (skip_derived and policy == "derived"):
                return
            page = ref.page if ref else default
            record_key = record_keys[path[1]] if record_keys and path[0] == "records" else None
            field_type = (field_types or {}).get(names)
            span = ref.line_span if ref else None
            # Recover a missing or displaced row citation only from a single
            # identified printing in this window. A continued cell may cite
            # its own page, and the saved record scope still uses the reply.
            if record_key and allowed and len(allowed) > 1 and cell is None:
                locations = [(p, line) for p in allowed for line in self._owned_lines.get((p, record_key), ())]
                row_ref = not ref or ref.path in ("records", f"records[{path[1]}]")
                other_row = span and span[0] == span[1] and self._row_owners.get(page, {}).get(span[0])
                if len(locations) == 1 and locations[0][0] != page and (row_ref or other_row):
                    target, row = locations[0]
                    hits = _candidates(self.doc.get_page(target), value, field_type, [row])
                    if any(self._matches_column(target, hit, path[2]) for hit in hits):
                        page, span = target, None
            if page is None or not 1 <= page <= self.doc.num_pages:
                return
            lines = siblings.setdefault(page, [])
            link, line = self._ground_scalar(
                value=value, tokens=path, field_name=names[-1] if names else "value",
                page_geom=self.doc.get_page(page), exact_range=span,
                sibling_lines=lines, previous=last_line.get((array, page), 0), owner_record_path=f"{self._reply}:{owner}",
                field_type=field_type, field_policy=policy,
                allowed_pages=allowed, ties=ties, cell=cell, record_key=record_key,
            )
            links.append(link)
            if line is not None:
                lines.append(line)

        def walk(value, path=(), key="", inherited=None, array=None, cell=None):
            ref = effective_ref(refs, key, inherited)
            if isinstance(value, list):
                cells = ()
                if (self.catalog and ref and 1 <= ref.page <= self.doc.num_pages and len(value) > 1
                        and len(path) >= 3 and path[0] == "records" and isinstance(path[-1], str)
                        and not isinstance(value[0], (dict, list))):
                    cells = _list_cells(self.doc.get_page(ref.page), ref.line_span, path[-1], value)
                for i, item in enumerate(value):
                    child_key = join_field_path(key, i)
                    child_ref = effective_ref(refs, child_key, ref)
                    same_line = cells and (ref.page, ref.line_span) == (child_ref.page, child_ref.line_span)
                    walk(item, (*path, i), child_key, ref, key or "<root>", cells[i] if same_line else None)
                return

            siblings, nested = {}, []
            if isinstance(value, dict):
                # Match distinctive scalar fields first. Only neighbours on the same page can
                # disambiguate a row; a nested object has its own set of neighbours.
                fields = []
                for name, child in value.items():
                    (nested if isinstance(child, (dict, list)) else fields).append((name, child))
                for name, child in sorted(fields, key=lambda pair: _field_specificity_rank(pair[1])):
                    child_key = join_field_path(key, name)
                    scalar(child, (*path, name), effective_ref(refs, child_key, ref), key or child_key, array, siblings)
            else:
                scalar(value, path, ref, key, array, siblings, cell)

            if array is not None:
                for page, lines in siblings.items():
                    if lines:
                        pos = (array, page)
                        last_line[pos] = max(last_line.get(pos, 0), min(lines))
            for name, child in nested:
                walk(child, (*path, name), join_field_path(key, name), ref)

        walk(data)
        if ties:
            self._resolve_columns(links, ties)
        return links

    def _resolve_columns(self, links, ties):
        """Resolve identical printings in parallel cards only with independent layout evidence.

        Require both records to cite the same pair of literal candidates. Two different named
        fields on separate lines must independently show the same horizontal translation.
        Neither the response order nor a model-supplied rectangle establishes a column.
        """
        anchors, pairs = {}, {}
        for i, link in enumerate(links):
            path = link.path
            if path in ties:
                pair = ties[path]
                key = (link.page, path[2:], tuple(hit.word_ids for hit in pair))
                pairs.setdefault(key, []).append(i)
            elif (len(path) == 3 and path[0] == "records" and link.support == "literal"
                  and link.boxes_pt and len(link.boxes_pt) == 1):
                anchors.setdefault((link.page, path[1]), {})[path[2]] = link

        for (page, _, spans), indices in pairs.items():
            if len(indices) != 2 or any((page, ids) in self._claims for ids in spans):
                continue
            a, b = indices
            first, second = (anchors.get((page, links[i].path[1]), {}) for i in indices)
            left, right = ties[links[a].path]
            x = left.boxes_pt[0][0]
            gap = right.boxes_pt[0][0] - x
            if gap < self.doc.get_page(page).width_pt / 4:
                continue
            votes = {}
            for name in first.keys() & second.keys():
                one, two = first[name], second[name]
                if one.line_span != two.line_span or one.text == two.text:
                    continue
                x1, x2 = one.boxes_pt[0][0], two.boxes_pt[0][0]
                if abs(abs(x1 - x2) - gap) > gap * 0.1 or abs(min(x1, x2) - x) > gap * 0.45:
                    break
                if votes.setdefault(one.line_span, x1 < x2) != (x1 < x2):
                    break
            else:
                if len(votes) >= 2 and len(set(votes.values())) == 1:
                    if not next(iter(votes.values())):
                        a, b = b, a
                    links[a], links[b] = ties[links[a].path][0], ties[links[b].path][1]
                    for ids in spans:
                        self._claims[page, ids] = "paired"

    def _select_candidate_lines(self, page: PageIndex, span, siblings) -> tuple[VisualLine, ...]:
        """Prefer the cited rows, then nearby fields from the same item, then the whole page."""
        for rows in (span, siblings):
            if rows:
                lo = max(1, min(rows) - self.drift_tolerance)
                hi = min(len(page.lines), max(rows) + self.drift_tolerance)
                if lo <= hi:
                    return page.lines[lo - 1:hi]
        return page.lines

    def _location_score(self, hit: _MatchCandidate, span, siblings) -> float:
        score = 2.0 * hit.quality
        if hit.in_exact_span:
            score += 3.0
        elif span:
            distance = min(abs(hit.primary_line - row) for row in span)
            if distance <= self.drift_tolerance:
                score += max(0.5, 2.0 - 0.5 * distance)
        if siblings:
            nearest = min(abs(hit.primary_line - row) for row in siblings)
            score += {0: 4.0, 1: 2.0, 2: 0.75}.get(nearest, 0.0)
        return score

    def _ground_scalar(
        self,
        *,
        value: Any,
        tokens: tuple[str | int, ...],
        field_name: str,
        page_geom: PageIndex,
        exact_range: tuple[int, int] | None,
        sibling_lines: list[int],
        previous: int,
        owner_record_path: str,
        ties: dict,
        record_key: tuple | None = None,
        cell: WordSpan | None = None,
        field_type: str | None = None,
        field_policy: str | None = None,
        allowed_pages: tuple[int, ...] | None = None,
    ) -> tuple[BoxLink, int | None]:
        page_no = page_geom.page
        item = any(isinstance(token, int) for token in tokens)
        record = self.catalog and len(tokens) >= 3 and tokens[0] == "records" and isinstance(tokens[1], int)

        def abstain(reason):
            return BoxLink(
                path=tokens, page=page_no, boxes_pt=None, text="", support="supporting",
                source="ocr" if page_geom.word_source == "ocr" else "pdf", abstention_reason=reason,
            ), None

        def match(page, candidate, *, claim=True):
            if claim:
                self._claims[(page.page, candidate.word_ids)] = owner_record_path
            boxes = _line_boxes_pt(page, candidate.words)
            printed = " ".join(w.text for w in candidate.words)
            literal = boxes and field_policy != "derived" and printed_matches(value, printed, field_type=field_type)
            return BoxLink(
                path=tokens, page=page.page, boxes_pt=boxes or None, text=printed if boxes else "",
                source="ocr" if page.word_source == "ocr" else "pdf", support="literal" if literal else "supporting",
                line_span=(candidate.line_ids[0], candidate.line_ids[-1]), word_ids=candidate.word_ids,
            )

        def find(lines):
            # Reject other records before searching. A gap still breaks a multi-line phrase.
            if record_key is not None and (owners := self._row_owners.get(page_no)):
                # A rejected row may be corrected by another identified row, never by a footnote.
                conflict = (page_no, record_key) in self._ambiguous_ids or (
                    exact_range and exact_range[0] == exact_range[1] and exact_range[0] in owners
                    and record_key not in owners[exact_range[0]]
                )
                lines = [row for row in lines if (not conflict and row.line_id not in owners)
                         or record_key in owners.get(row.line_id, ())]
            hits = _candidates(page_geom, value, field_type, lines, exact_range)
            if record_key is not None and record:
                hits = [hit for hit in hits if self._matches_column(page_no, hit, tokens[2])]
            return hits

        # A citation can land on an omitted row outside the known IDs. Look
        # for the value on the record's own row before trusting proximity.
        owned = self._owned_lines.get((page_no, record_key))
        candidates = find(owned) if owned else []
        if not candidates:
            lines = self._select_candidate_lines(page_geom, exact_range, sibling_lines)
            candidates = find(lines)
            if not candidates and len(lines) < len(page_geom.lines):
                candidates = find(page_geom.lines)

        def ranked(page: PageIndex, hits: list[_MatchCandidate], require_anchor: bool):
            local = page.page == page_no
            # No layout tie to break on the cited page. Boolean answers still need an anchor.
            if local and len(hits) == 1 and not require_anchor:
                yield 0.0, page, hits[0]
                return
            for hit in hits:
                header = _column_header_alignment_score(page, hit, field_name)
                label = _left_label_alignment_score(page, hit, field_name)
                if require_anchor and not hit.in_exact_span and header <= 0.0 and label <= 0.0:
                    continue
                score = self._location_score(hit, exact_range, sibling_lines) if local else 2.0 * hit.quality
                score += header
                score += label
                if local and previous:
                    score += 1.2 if hit.primary_line >= previous else -1.2
                if self._claims.get((page.page, hit.word_ids), owner_record_path) != owner_record_path:
                    score -= 2.8
                yield score, page, hit

        # A match on a different page cannot identify the owner of a repeated record or list item.
        if not candidates and not item and allowed_pages and len(allowed_pages) > 1:
            needs_anchor = (
                isinstance(value, (bool, int, float, Decimal)) or field_type in ("number", "integer", "date")
                or (isinstance(value, str) and (len(_norm_text(value)) < 6 or _parse_date(value) is not None))
            )
            cross = []
            for other_page in allowed_pages:
                if other_page == page_no or not 1 <= other_page <= self.doc.num_pages:
                    continue
                other = self.doc.get_page(other_page)
                hits = _candidates(other, value, field_type, other.lines)
                cross.extend(ranked(other, hits, needs_anchor))
            if cross:
                cross.sort(key=lambda result: result[0], reverse=True)
                score, other, winner = cross[0]
                if len(cross) == 1:
                    return match(other, winner), None
                second, page, alt = cross[1]
                distinct = (other.page, winner.word_ids) != (page.page, alt.word_ids)
                if other.word_source != "ocr" and distinct and score - second >= 0.5:
                    return match(other, winner), None

        if not candidates:
            if not page_geom.lines:
                return abstain("no_word_layer")
            if page_geom.word_source == "ocr":
                return abstain("ocr_mismatch_abstained")
            return abstain("visual_only_boolean" if isinstance(value, bool) else "not_found_in_word_layer")

        # Prefer the cited row over nearby repetitions, even if they look like column labels.
        if exact_range and exact_range[0] == exact_range[1]:
            candidates = [hit for hit in candidates if hit.in_exact_span] or candidates
        if cell is not None:
            candidates = [hit for hit in candidates if hit.word_ids == (cell.word_id,)]
            if not candidates:
                return abstain("not_found_in_word_layer")
        scored = sorted(ranked(page_geom, candidates, isinstance(value, bool)), key=lambda result: result[0], reverse=True)
        if not scored:
            return abstain("unanchored_boolean")
        best_score, _, best_cand = scored[0]
        if len(scored) > 1:
            second_score, _, second_cand = scored[1]
            if second_cand.word_ids != best_cand.word_ids and (best_score - second_score) < 0.5:
                if (record and len(scored) == 2 and len(best_cand.line_ids) == 1
                        and best_cand.line_ids == second_cand.line_ids):
                    pair = sorted((best_cand, second_cand), key=lambda c: c.bbox[0])
                    options = tuple(match(page_geom, c, claim=False) for c in pair)
                    if (options[0].text == options[1].text
                            and all(o.support == "literal" and len(o.boxes_pt) == 1 for o in options)):
                        ties[tokens] = options
                return abstain("ambiguous_duplicate")

        if page_geom.word_source == "ocr" and not best_cand.in_exact_span and not sibling_lines and len(scored) > 1:
            return abstain("ocr_unanchored_abstained")
        # Article lists can cite one printed heading or datum for several observations.
        # A Catalog row needs its own cell. Keep a second row's page citation only.
        if record and self._claims.get((page_no, best_cand.word_ids), owner_record_path) != owner_record_path:
            return abstain("already_claimed")
        return match(page_geom, best_cand), best_cand.primary_line


def ground_document(
    doc: DocumentIndex,
    data: Any,
    raw_refs: Any = None,
    *,
    window_pages: list[int] | None = None,
    drift_tolerance: int = 2,
    field_types: dict[tuple[str | int, ...], str] | None = None,
    field_policies: dict[tuple[str | int, ...], str] | None = None,
) -> list[BoxLink]:
    """Convenience entry point: parse envelope refs (dropping VLM boxes) and ground `data`."""
    refs = raw_refs if isinstance(raw_refs, dict) else parse_refs(raw_refs, doc.num_pages)
    catalog = isinstance(data, dict) and isinstance(data.get("records"), list)
    return BoxGrounder(doc, drift_tolerance=drift_tolerance, catalog=catalog).ground(
        data, refs, window_pages=window_pages, field_types=field_types, field_policies=field_policies
    )
