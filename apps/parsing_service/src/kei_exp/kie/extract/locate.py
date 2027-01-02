"""Where a quoted value lies in a block's own text, as raw code-point spans of canonical segments (design §2, §8).

A block's text is its primary spans in order, joined by one separator character that belongs to no segment. Matching
runs on a case-folded NFKC view that collapses whitespace and removes OCR punctuation spacing and soft hyphens.
A hyphen at a line or span break joins to a following lowercase letter. Each character keeps its original raw range.
A match maps back to raw offsets and is split at separators, so a value that crosses
segments is a list of spans and no span ever covers a separator. The normalised view is never evidence text.
"""
from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from functools import cached_property, lru_cache

from ftfy import fix_text

from kei_exp.kie.blocks import Span

SEPARATOR = "\n"
GAP = "\x00"  # separates non-contiguous fragments of the same record; blocks cross-gap matching and hyphen joins
SOFT_HYPHEN = "­"
NEAR_PLACES = 8  # the most places `nearly` fits by edit distance


@dataclass(frozen=True)
class BlockText:
    text: str                                    # primary spans joined by SEPARATOR (or GAP between fragments)
    origins: tuple[tuple[str, int] | None, ...]  # per character: (segment id, raw offset), None for a separator

    @classmethod
    def of(cls, parts: list[tuple[str, str, Span]], breaks: frozenset[int] = frozenset()) -> BlockText:
        """From (segment id, segment text, span) triples in reading order.

        Indices in `breaks` mark the start of a non-contiguous fragment and are separated with `GAP` instead of
        `SEPARATOR` so normalise/locate never joins or matches text across intervening document sections.
        """
        chars: list[str] = []
        origins: list[tuple[str, int] | None] = []
        for number, (segment, text, span) in enumerate(parts):
            if number:
                chars.append(GAP if number in breaks else SEPARATOR)
                origins.append(None)
            chars.append(text[span.start:span.end])
            origins += [(segment, offset) for offset in range(span.start, span.end)]
        return cls("".join(chars), tuple(origins))

    @cached_property
    def _normal(self) -> _Normal:
        return normalise(self.text)

    @cached_property
    def _spaced(self) -> str:
        # A view space groups digits only where it stands for one grouping character (`1\t234` is two numbers).
        view = self._normal
        return "".join("\t" if char == " " and (end - start != 1 or self.text[start] not in GROUPING) else char
                       for char, (start, end) in zip(view.text, view.ranges))

    @cached_property
    def _runs(self) -> dict[str, list[tuple[int, int, int]]]:
        """Per segment, consecutive raw offsets [start, end) and the shift from raw to block position.

        A segment can recur, even at the same offsets. Keep every run, including in directly built cell pairs.
        """
        runs: dict[str, list[tuple[int, int, int]]] = {}
        index = 0
        while index < len(self.origins):
            origin = self.origins[index]
            if origin is None:
                index += 1
                continue
            segment, start = origin
            shift = index - start
            index += 1
            while index < len(self.origins) and self.origins[index] == (segment, index - shift):
                index += 1
            runs.setdefault(segment, []).append((start, index - shift, shift))
        return runs


@dataclass(frozen=True)
class _Normal:
    text: str
    ranges: tuple[tuple[int, int], ...]          # per normalised character: its raw [start, end)


@lru_cache(maxsize=4096)
def _fold(cluster: str) -> str:
    if cluster.isascii() and cluster.isprintable():
        return cluster.casefold()
    return fix_text(cluster, normalization="NFKC", uncurl_quotes=False).casefold()


def normalise(text: str) -> _Normal:
    out: list[str] = []
    ranges: list[tuple[int, int]] = []
    breaks: list[bool] = []                      # per normalised space: whether it replaced a line or span break
    index = 0
    while index < len(text):
        end = index + 1
        if text[index] == GAP:
            out.append(GAP)
            ranges.append((index, end))
            breaks.append(False)
            index = end
            continue
        while end < len(text) and unicodedata.combining(text[end]):
            end += 1
        cluster = text[index:end]
        if cluster == SOFT_HYPHEN:
            pass
        elif cluster.isspace():
            if out and out[-1] == " ":
                ranges[-1] = (ranges[-1][0], end)
                breaks[-1] = breaks[-1] or "\n" in cluster
            elif out:
                out.append(" ")
                ranges.append((index, end))
                breaks.append("\n" in cluster)
        else:
            for char in _fold(cluster):
                out.append(char)
                ranges.append((index, end))
                breaks.append(False)
        index = end
    # A hyphen at a break before a lowercase letter joins one word ("Groß-" / "steingrab"); an uppercase letter after
    # it keeps the hyphen, since "Nord-" / "Süd" is a compound, not a split word.
    joined_text: list[str] = []
    joined_ranges: list[tuple[int, int]] = []
    skip = 0
    for position, char in enumerate(out):
        if skip:
            skip -= 1
            continue
        after = position + 2
        if (char == "-" and position + 1 < len(out) and out[position + 1] == " " and breaks[position + 1]
                and after < len(out) and text[ranges[after][0]].islower()):
            skip = 1
            continue
        if char == " " and 0 < position < len(out) - 1:
            previous, following = out[position - 1], out[position + 1]
            # Keep "18 , 20" distinguishable from the list "18, 20" for whole-number matching.
            spaced_comma = (following == "," and previous.isdigit() and position + 3 < len(out)
                            and out[position + 2] == " " and out[position + 3].isdigit())
            if ((previous != GAP and following in ".,;:!?)]" and not spaced_comma)
                    or (previous in "([" and following != GAP)):
                continue
        joined_text.append(char)
        joined_ranges.append(ranges[position])
    while joined_text and joined_text[-1] == " ":
        joined_text.pop()
        joined_ranges.pop()
    return _Normal("".join(joined_text), tuple(joined_ranges))


def unspaced(char: str) -> bool:
    """A character of a script written without spaces between words, where no word boundary can be required."""
    return unicodedata.name(char, "").startswith(("CJK", "HIRAGANA", "KATAKANA", "THAI", "LAO", "KHMER", "MYANMAR",
                                                  "TIBETAN", "IDEOGRAPHIC"))


def _word(char: str) -> bool:
    """A letter or digit, or a combining mark, which belongs to the word it follows (`café` written with U+0301)."""
    return char.isalnum() or unicodedata.category(char).startswith("M")


def _bounded(haystack: str, start: int, end: int) -> bool:
    before = haystack[start - 1] if start > 0 else " "
    after = haystack[end] if end < len(haystack) else " "
    return not _word(before) and not _word(after)


SIGNS = "-\u2212\u2013"  # hyphen-minus, minus, en dash: a sign, or a range between numbers
JOINERS = "/\u2044\u2215"  # slash, fraction slash, division slash: between digits one token (`1/2`, `0,6/0,7`)
GROUPING = " '\u2019\u00a0\u202f\u2009"  # a digit, one of these, then exactly three digits: thousands, perhaps (`1 234`)
_GROUP = re.compile(r"\d{3}(?!\d)")
# A mantissa before `× 10^k` or `× 10¹`, the `10` itself, or the exponent after `^`. Exponent letters (`1.8e1`) are
# already word characters. shortcut: `normalise` reads a superscript as its digit (`× 10¹` is `× 101`), so `locate`
# still finds a mantissa before a superscript exponent; upgrade when a Catalog quote prints one.
_MANTISSA = re.compile(r"\s*[×xX·]\s*10(?:\s*\^|[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻])")
_EXPONENT = re.compile(r"10\s*\^\s*[+\-\u2212]?$")


def _before(haystack: str, index: int) -> int:
    """The position of the nearest non-space character before `index`, or -1."""
    index -= 1
    while index >= 0 and haystack[index].isspace():
        index -= 1
    return index


def _after(haystack: str, index: int) -> int:
    """The position of the nearest non-space character at or after `index`, or -1."""
    while index < len(haystack) and haystack[index].isspace():
        index += 1
    return index if index < len(haystack) else -1


def spaced_join(haystack: str, left: int, right: int) -> bool:
    """Whether the digits at `left` and `right`, with only spaces and one `.` or `,` between them, are one number as text
    extraction spaces it (`0 . 02`, `0 .02`, `0. 02`), or may be. A comma with a space after it only lists numbers
    (`18, 20`); with no space at all it is the unspaced number the callers already read."""
    sep = _after(haystack, left + 1)
    if not (left < sep < right and haystack[sep] in ".," and _after(haystack, sep + 1) == right):
        return False
    return sep > left + 1 or (right > sep + 1 and haystack[sep] == ".")


def _whole_number(haystack: str, start: int, end: int, signed: bool) -> bool:
    """A number printed at [start, end) is the whole number there: no decimal digits continue it, spaced or not; after a
    decimal separator it is a fraction unless a letter precedes the separator (an abbreviation: `Nr.2`); and an unsigned
    value has no sign before it, spaced or not. A hyphen, dash or plus is a range or a sum, not a sign, only after a
    number. A slash between digits joins them (`1/2`); a digit, a grouping space or apostrophe, then exactly three
    digits may be one grouped number (`1 234`, `1'234`), so neither side is whole; nor is a part of `1.8 × 10^1`."""
    if end + 1 < len(haystack) and haystack[end] in ".," + JOINERS and haystack[end + 1].isdigit():
        return False
    if start >= 1 and haystack[start - 1] in ".," and (start < 2 or not haystack[start - 2].isalpha()):
        return False
    if start >= 2 and haystack[start - 1] in JOINERS and haystack[start - 2].isdigit():
        return False
    if end < len(haystack) and haystack[end] in GROUPING and haystack[end - 1].isdigit() and _GROUP.match(haystack, end + 1):
        return False
    if start >= 2 and haystack[start - 1] in GROUPING and haystack[start - 2].isdigit() and _GROUP.match(haystack, start):
        return False
    following = _after(haystack, end)
    if _MANTISSA.match(haystack, end) or _EXPONENT.search(haystack, max(0, start - 12), start) or \
            following >= 0 and haystack[following] == "^":
        return False
    following = _after(haystack, following + 1) if following >= 0 else -1
    if following >= 0 and haystack[following].isdigit() and spaced_join(haystack, end - 1, following):
        return False
    preceding = _before(haystack, _before(haystack, start))
    if preceding >= 0 and haystack[preceding].isdigit() and spaced_join(haystack, preceding, start):
        return False
    if signed:
        return True
    sign = _before(haystack, start)
    if sign < 0 or haystack[sign] not in SIGNS + "+":
        return True
    prior = _before(haystack, sign)
    return prior >= 0 and haystack[prior].isdigit()


def _occurrences(haystack: str, needle: str, numeric: bool = False, spaced: str | None = None) -> list[int]:
    """`spaced`: the haystack as `_whole_number` reads it, when that differs."""
    found, start = [], haystack.find(needle)
    while start != -1:
        end = start + len(needle)
        if _bounded(haystack, start, end) and (not numeric or _whole_number(spaced or haystack, start, end,
                                                                            needle[0] in SIGNS)):
            found.append(start)
        start = haystack.find(needle, start + 1)
    return found


def _spans(block: BlockText, raw_start: int, raw_end: int) -> list[Span]:
    spans: list[Span] = []
    for origin in block.origins[raw_start:raw_end]:
        if origin is None:
            continue
        segment, offset = origin
        if spans and spans[-1].segment_id == segment and spans[-1].end == offset:
            spans[-1] = Span(segment_id=segment, start=spans[-1].start, end=offset + 1)
        else:
            spans.append(Span(segment_id=segment, start=offset, end=offset + 1))
    return spans


def locate(block: BlockText, quote: str, *, within: tuple[int, int] | None = None,
           numeric: bool = False) -> list[list[Span]]:
    """Every bounded occurrence of `quote` in the block, each as raw spans; `within` restricts the search to a raw
    range of the block text, and `numeric` requires the occurrence to be a whole printed number. Several occurrences
    are alternatives, never one value."""
    needle = normalise(quote).text
    if not needle:
        return []
    view = block._normal
    spaced = block._spaced if numeric else None
    found = []
    for start in _occurrences(view.text, needle, numeric, spaced):
        end = start + len(needle)
        if numeric and start >= 2 and view.text[start - 1] in ".,":
            # "Depth .2" is a fraction even though removing its space makes it look like "Nr.2".
            removed = block.text[view.ranges[start - 2][1]:view.ranges[start - 1][0]]
            if any(char.isspace() for char in removed):
                continue
        if (start > 0 and view.ranges[start - 1] == view.ranges[start]) or \
                (end < len(view.text) and view.ranges[end] == view.ranges[end - 1]):
            continue  # part of what one source character expands to (`½` reads `1⁄2`) is not that character
        raw_start, raw_end = view.ranges[start][0], view.ranges[end - 1][1]
        if GAP in block.text[raw_start:raw_end]:
            continue
        if within is None or (within[0] <= raw_start and raw_end <= within[1]):
            found.append(_spans(block, raw_start, raw_end))
    return found


def nearly(block: BlockText, quote: str, bound: int, *, within: tuple[int, int] | None = None) -> list[list[Span]]:
    """Each place where `quote` occurs with at most `bound` character edits (inserted, dropped or changed), compared
    as `locate` compares (word boundaries included), at its fewest edits; fits starting within `bound` of each other
    are one place. Seeded by exact pieces of the quote: of `bound + 1` disjoint pieces, at least one is unedited. Text
    so repetitive that the pieces seed more than `NEAR_PLACES` places gives none: one place could not be told apart."""
    needle, view = normalise(quote).text, block._normal
    size = len(needle) // (bound + 1)
    if size < 4:
        return []
    inside = [index for index, (start, end) in enumerate(view.ranges)
              if within is None or (within[0] <= start and end <= within[1])]
    if not inside:
        return []
    low, high = inside[0], inside[-1] + 1
    seeds: list[int] = []
    for piece in range(bound + 1):
        part, at = needle[piece * size:(piece + 1) * size], piece * size
        found = view.text.find(part, low, high)
        while found != -1:
            seeds.append(found - at)
            found = view.text.find(part, found + 1, high)
    groups: list[list[int]] = []  # seeds within `bound` of a group's first name one place, never chained further
    for start in sorted(seeds):
        if groups and start - groups[-1][0] <= bound:
            groups[-1].append(start)
        else:
            groups.append([start])
    if len(groups) > NEAR_PLACES:
        return []
    fits: list[tuple[int, int, int]] = []
    for group in groups:
        offset = max(low, max(set(group), key=group.count) - bound)
        fit = _fitted(needle, view.text, offset, min(high, offset + len(needle) + 2 * bound), bound,
                      lambda begin, end: begin < end and _bounded(view.text, begin, end) and
                      not (begin > 0 and view.ranges[begin - 1] == view.ranges[begin]) and
                      not (end < len(view.text) and view.ranges[end] == view.ranges[end - 1]) and
                      GAP not in block.text[view.ranges[begin][0]:view.ranges[end - 1][1]])
        if fit is not None:
            fits.append(fit)
    places: list[tuple[int, int, int]] = []
    for edits, begin, end in sorted(fits, key=lambda fit: fit[1]):
        if places and begin - places[-1][1] <= bound:  # the same place, fitted from two seeds
            places[-1] = min(places[-1], (edits, begin, end))
        else:
            places.append((edits, begin, end))
    return [_spans(block, view.ranges[begin][0], view.ranges[end - 1][1]) for _, begin, end in places]


def _fitted(needle: str, text: str, low: int, high: int, bound: int,
            whole: Callable[[int, int], bool]) -> tuple[int, int, int] | None:
    """The fewest edits (at most `bound`) turning `needle` into a substring of `text[low:high]` that starts within
    `2 * bound` of `low` and that `whole` accepts, preferring the substring nearest the needle's length: (edits, start,
    end) in `text`, or None. The table is banded: an alignment `bound` edits off never strays further from its row."""
    worst = len(needle) + high - low + 1
    width = high - low
    edits = [0 if column <= 2 * bound else worst for column in range(width + 1)]
    origin = list(range(width + 1))
    for row, char in enumerate(needle, 1):
        costs, starts = [worst] * (width + 1), [0] * (width + 1)
        for column in range(max(0, row - bound), min(width, row + 3 * bound) + 1):
            cost, start = edits[column] + 1, origin[column]
            if column:
                cost, start = min((cost, start), (edits[column - 1] + (char != text[low + column - 1]),
                                                  origin[column - 1]), (costs[column - 1] + 1, starts[column - 1]))
            costs[column], starts[column] = cost, start
        edits, origin = costs, starts
    fits = [(edits[end], abs(end - origin[end] - len(needle)), low + origin[end], low + end)
            for end in range(width + 1) if edits[end] <= bound and whole(low + origin[end], low + end)]
    return (min(fits)[0], min(fits)[2], min(fits)[3]) if fits else None


def printed(text: str) -> str:
    """Source text as `normalise` reads it, but not case folded: soft hyphens left out, a word hyphenated at a line
    break joined (before a lowercase letter), and every run of whitespace one space."""
    text = text.replace(SOFT_HYPHEN, "")
    joined = re.sub(r"-[^\S\n]*\n\s*(?=\w)", lambda match: "" if text[match.end()].islower() else match[0], text)
    return " ".join(joined.split())


def raw_range(block: BlockText, spans: list[Span]) -> tuple[int, int]:
    """The block-text range a located span list covers, separators included."""
    first, last = len(block.origins), 0
    for span in spans:
        for start, end, shift in block._runs.get(span.segment_id, ()):
            if end <= span.start or start >= span.end:
                continue
            first = min(first, max(start, span.start) + shift)
            last = max(last, min(end, span.end) + shift)
    if not last:
        raise IndexError("list index out of range")
    return first, last


MONTHS_EN = "January February March April May June July August September October November December".split()
MONTHS_IT = "gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre".split()


def date_printings(iso: str, *, flags: re.RegexFlag = re.NOFLAG) -> re.Pattern[str] | None:
    """Literal spellings of a complete ISO day in passages and PDF marks. Keep the four printed year digits."""
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", iso):
        return None
    try:
        day = date.fromisoformat(iso)
    except ValueError:
        return None
    en, it = MONTHS_EN[day.month - 1], MONTHS_IT[day.month - 1]
    number = f"0?{day.day}" if day.day < 10 else str(day.day)
    space = r"[ \u00a0\u202f]+"
    year = iso[:4]
    return re.compile(rf"{iso}|{number}{space}(?:{en}|{it}){space}{year}|"
                      rf"{en}{space}{number},?{space}{year}", re.IGNORECASE | flags)


def forms(value: object) -> list[str]:
    """How the source may print a typed value: a boolean as 'true' or 'false', an integral float as its integer, a
    decimal with comma or point."""
    if isinstance(value, bool):
        return [str(value).lower()]
    if isinstance(value, int):
        return [str(value)]
    if isinstance(value, float):
        if value.is_integer():
            return [str(int(value))]
        text = format(Decimal(repr(value)), "f")  # the shortest exact decimal, never in exponent form or rounded
        return [text, text.replace(".", ",")]
    return [str(value)]
