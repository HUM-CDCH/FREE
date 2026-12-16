"""The unified Catalog's source units, counted windows and general record discovery with its source ledger.

The admitted canonical text is cut into units: its nonblank source lines, as raw code-point ranges of their segments
(only Unicode White_Space is blank); page furniture (a running head or folio) is left out, so it never ends a record,
and is ledgered `other`. `plan` groups consecutive units into windows whose rendered request fits a
stage's budget, with disjoint primary text and up to `overlap` units of context on each side; a unit too long for any
window is cut at whitespace, then at code points (`windows.windows_of`), keeping its raw offsets. Supplementary
context that does not fit is dropped and named, never primary text. With enclosing-record context, `plan` fixes the
primary windows and overlap before selecting whole heading excerpts newest first, skipping those that do not fit.
A WINDOW line's label names its layout kind when ingestion gave its segment one (a heading or a table row). Measured
on one 6-page excavation report (7 records; Qwen3.8-27B-NVFP4 at temperature 0, 13 October 2026, page windows under
12 to 24 concurrent requests): without kinds, one record's heading was missed in up to 12 of 12 identical requests,
as the server's batching decided; with kinds, 48 of 48 windows were read right.

Each discovery reply names, by line label and the exact text where it starts, every place in its window's primary
text where a record or record-free text ("other": front matter, headings, an index) begins, and says whether the
window begins and ends inside a record. A place counts only where that text occurs exactly once in the named line;
when `nearby` is enabled, a record start missing from its named line can be placed at a unique nearby match.
An unplaceable boundary leaves the text unresolved up to the next place. A `record` and an `other` place at
one spot are a record start, its printed label kept. A window's opening text continues the open record only when the
earlier window says it ends inside a record and the later one says it begins inside one; then an unlabelled place
(`other`, or a `record` without a located label) or a `record` with the open record's own printed label (compared as
`locate` compares text) at the start of the later window is ignored and the record continues there, while a `record`
with another printed label there begins a new record and ends the open one cleanly: two printed labels mark the
boundary between them. Silence, disagreement or a failed window leaves the affected text unresolved, never the
preceding record's. A record never directly follows itself: a `record` place with the printed label of the record just
before it, inside a window or at a window's start whatever the edge flags, continues that record (a paragraph that
opens with its grave's own number is not another grave), and any record-free or unresolved text between them keeps
its own disposition. A missing label never matches, nor does a bare mark without a letter or digit (a bullet may be
printed on every record), so numbering that restarts after other records stays apart. A record
the last window says continues after it is cut by the end of the supplied source (an excerpt): its end is
`source_end`, as settled as a `validated` one, when no nonblank withheld text follows it in reading order, since then
nothing after it was left unread; when withheld text does follow, the record may continue there and its end is
`unresolved`. A window without a valid reply can be retried on its two halves, up to the configured split depth.
The failed calls and their issues are retained. A valid reply with an unplaceable boundary leaves that range unresolved.

The ledger gives every nonblank canonical range one disposition: `entry` (a record's own text), `other`,
`unresolved` or `withheld`. A disposition is a recorded decision, not a measure of recall. Nothing here knows a
recipe, a language, a numbering convention or a field name.
"""
from __future__ import annotations

import json
import re
import threading
import unicodedata
from bisect import bisect_left, bisect_right
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from itertools import accumulate, groupby, pairwise

from kei_exp.kie.extract.contexts import FURNITURE, HEADINGS, repeated_section_headers
from kei_exp.kie.extract.locate import normalise
from kei_exp.kie.extract.stages import Issue
from kei_exp.kie.extract.windows import Unit, windows_of
from kei_exp.kie.passages import Evidence, Passage

VERSION = 12  # 2: a record the last window says continues ends at the source end, not beyond scope; 3: unless nonblank
# withheld text follows it, where it may continue: then its end is unresolved; 4: page furniture is left out of the
# windows, so a record continues past a running head or folio; 5: an unlabelled place at a window's start is ignored
# when both edge flags say the record continues; 6: a WINDOW line's label names its layout kind (`kinds_of`); 7: when
# both edge flags say the record continues, a record start at the window's start with the open record's own printed
# label is ignored too, and one with another printed label ends the open record cleanly; 8: a `record` and an `other`
# place at one spot are a record start (`_observe`), and a record start with the printed label of the record just
# before it continues that record anywhere
# 9 (defaults 7): clarify record starts and retain all preceding record-free context, selected within counted budgets.
# 10 (defaults 7): bounded split recovery for unplaceable boundaries, retaining superseded replies' calls and issues.
# 11 (defaults 8): a record start found nowhere in its named line is placed where it occurs once nearby (`_nearby`);
# one more reading carves records printed inside the discovered records out of them (`children`), never one that
# repeats its record's printed label; its failed windows count as failed discovery processing. Pinned for defaults 8.
# 12 (defaults 9): distinguish primary table entries, indices and enclosing records; explicitly identify shared
# table qualifications so following notes can inform field interpretation without becoming record text.
# Unicode White_Space, the only characters that are blank: every other character, punctuation included, is source.
WHITE_SPACE = ("\t\n\v\f\r \x85\xa0            "
               "    　")
CANDIDATES = 32  # default ceiling on individually measured heading excerpts per window
CONTEXT_UNITS = 3  # the record-free lines before an entry kept as its context references
DISCOVERY = (
    "You find where records begin in a source document. A record is: {description}\n"
    "The WINDOW lists source lines, each after a label such as [L1]. Report, in source order, every place in the "
    "WINDOW where a record begins (\"record\") and where text that belongs to no record begins (\"other\": front "
    "matter, a heading between records, an index or a bibliography). A record may begin in the middle of a line and "
    "one line may hold several records. Give each place as a list: the label of its line; \"record\" or \"other\"; "
    "the record's printed number or label when it has one, else null; and, only when the place begins after the "
    "start of its line, a fourth item: the exact characters where it begins, copied from that line (a few words). "
    "Answer "
    "\"begins_inside_record\": true when the first WINDOW line continues a record that began before the WINDOW, false "
    "when it does not, null when you cannot tell; and \"ends_inside_record\": true when the last record in the WINDOW "
    "continues after it, false when it does not, null when you cannot tell. A WINDOW line's label may name its "
    "layout kind (heading or table row); a kind is a hint, never text of the line. CONTEXT lines are shown for "
    "orientation "
    "only: never report a place in them. Return only the JSON object, on one line, without indentation.")
DISCOVERY_V13 = (
    "You find where records begin in a source document. A record is: {description}\n"
    "The WINDOW lists source lines, each after a label such as [L1]. Report, in source order, every place in the "
    "WINDOW where a record begins — or where a record resumes with its own printed label after record-free text — "
    "(\"record\") and where text that belongs to no record begins (\"other\": front matter, a heading between records, "
    "an index or a bibliography). Do not report an uninterrupted continuation line without a reprinted record label as "
    "a new \"record\" place. A record may begin in the middle of a line and one line may hold several records. Give "
    "each place as a list: its line label; \"record\" or \"other\"; the record's printed number or label when it has "
    "one, else null; and, only when the place begins after the start of its line, a fourth item: the exact characters "
    "where it begins, copied from that line (a few words). Answer \"begins_inside_record\": true when the first "
    "WINDOW line continues a record begun before the WINDOW, false when it does not, null when you cannot tell; and "
    "\"ends_inside_record\": true when the last record in WINDOW continues after it, false when not, null when you "
    "cannot tell. A WINDOW line's label may name its layout kind (heading or table row); a kind is a hint, never text "
    "of the line. CONTEXT lines are shown for orientation only: never report a place in them. Return only the JSON "
    "object, on one line, without indentation.")


# Defaults 9: qualifiers are explicitly identified; their ledger disposition remains record-free.
SHARED_CONTEXT = ("\nUse context instead of other for shared qualifications outside records: units, abbreviation "
                  "definitions, table notes and reference-marker meanings that apply to the preceding table's entries. "
                  "Mark where context begins and where ordinary other text resumes. Narrative paragraphs, indices and "
                  "bibliographies are other, not context merely because they follow a table. Context never starts "
                  "a record and never belongs to a record's own text.")
# Defaults 8: one more reading over the discovered records finds records printed inside them (`children`).
CHILDREN = (
    "You list the records printed inside other records of a source document. A record is: {description}\n"
    "Each RECORD section lists the source lines of one record already found, each after a label such as [L1]. Inside "
    "a RECORD, other entities may be separately identified, each with its own printed number or name: in a table "
    "row, a list item or lines of their own. List, in source order, every such entity that itself meets the record "
    "definition, as a list: the label of its first line, the label of its last line, and its printed number or name, "
    "else null. Its lines are its own description and continuation lines only, never later statements about the "
    "enclosing record. A table header, a caption, a property or measurement of the enclosing record, a citation or a "
    "mention of a record described elsewhere is not one, and the enclosing record's own first line never is. Never "
    "list one line twice. A line's label may name its layout kind (heading or table row); a kind is a hint, never "
    "text of the line. Return only the JSON object, on one line, without indentation.")
# Measured on one excavation report's 7 graves (the discovery model of 1 November 2026, temperature 0): asked for "child
# records" with an explicit empty answer, the model listed none of its 74 numbered finds; asked to list the
# separately identified entities inside each record, all 74.


@dataclass(frozen=True)
class Window:
    """Consecutive primary units with the context shown beside them; `omitted` names context left out to fit."""
    primary: tuple[Unit, ...]
    before: tuple[Unit, ...] = ()
    after: tuple[Unit, ...] = ()
    heading: tuple[Unit, ...] = ()
    omitted: tuple[tuple[str, Unit], ...] = ()

    def dropped(self, kind: str) -> tuple[Unit, ...]:
        return tuple(unit for each, unit in self.omitted if each == kind)


def _masked_by_segment(
    masked_ranges: Sequence[tuple[str, int, int, int, int]],
) -> dict[str, list[tuple[int, int]]]:
    """Merge half-open masked intervals per segment in ascending offset order."""
    grouped: dict[str, list[tuple[int, int]]] = {}
    for seg, _, _, start, end in masked_ranges:
        if end > start:
            grouped.setdefault(seg, []).append((start, end))
    merged: dict[str, list[tuple[int, int]]] = {}
    for seg, spans in grouped.items():
        spans.sort()
        out: list[tuple[int, int]] = []
        for start, end in spans:
            if out and start <= out[-1][1]:
                out[-1] = (out[-1][0], max(out[-1][1], end))
            else:
                out.append((start, end))
        merged[seg] = out
    return merged


def _has_mask_between(masked: Sequence[tuple[int, int]], prev_end: int, next_start: int) -> bool:
    """Whether any masked interval lies in or overlaps the open gap (prev_end, next_start)."""
    return any(m_start < next_start and m_end > prev_end for m_start, m_end in masked)


def split_unmasked(segment: str, text: str, start: int, end: int,
                   masked: Sequence[tuple[int, int]]) -> list[Unit]:
    """Split [start, end) around masked intervals and trim each unmasked piece."""
    if not masked:
        return trimmed(segment, text, start, end)
    pieces: list[Unit] = []
    pos = start
    for m_start, m_end in masked:
        if m_end <= pos:
            continue
        if m_start >= end:
            break
        if m_start > pos:
            pieces.extend(trimmed(segment, text, pos, min(m_start, end)))
        pos = max(pos, m_end)
        if pos >= end:
            break
    if pos < end:
        pieces.extend(trimmed(segment, text, pos, end))
    return pieces


def trimmed(segment: str, text: str, start: int, end: int) -> list[Unit]:
    """[start, end) of the segment's text without leading and trailing White_Space, or nothing when it is blank."""
    while start < end and text[start] in WHITE_SPACE:
        start += 1
    while end > start and text[end - 1] in WHITE_SPACE:
        end -= 1
    return [Unit(segment, start, end)] if end > start else []


def units_of(passages: Sequence[Passage], *,
             masked_ranges: Sequence[tuple[str, int, int, int, int]] = ()) -> list[Unit]:
    """Every nonblank source line of the passages in reading order, optionally split at masked intervals."""
    by_seg = _masked_by_segment(masked_ranges) if masked_ranges else {}
    found: list[Unit] = []
    for passage in passages:
        masked = by_seg.get(passage.id, ())
        position = 0
        for line in passage.text.split("\n"):
            if masked:
                found += split_unmasked(passage.id, passage.text, position, position + len(line), masked)
            else:
                found += trimmed(passage.id, passage.text, position, position + len(line))
            position += len(line) + 1
    return found


def plan(units: Sequence[Unit], texts: dict[str, str], fits: Callable[[Window], bool], *, overlap: int,
         lead: Sequence[Unit] = (), trail: Sequence[Unit] = (), heading: Sequence[Unit] = (),
         candidates: int = CANDIDATES, heading_context: bool = False) -> list[Window] | None:
    """Consecutive windows over `units`; `lead` and `trail` are the units just outside. With enclosing-record context,
    fix primary windows and overlap before selecting whole headings newest first. At most `candidates` are measured
    individually. Return None when even one code point cannot fit beside the instructions."""
    if heading and heading_context:
        windows = plan(units, texts, fits, overlap=overlap, lead=lead, trail=trail)
        if windows is None:
            return None
        selected = []
        for window in windows:
            complete = replace(window, heading=tuple(heading))
            if fits(complete):
                selected.append(complete)
                continue
            omitted = []
            for position, unit in enumerate(reversed(heading)):
                if position >= candidates:  # the rest are omitted unmeasured, so planning stays bounded
                    omitted += [("heading", each) for each in reversed(heading[:len(heading) - position])]
                    break
                candidate = replace(window, heading=(unit, *window.heading))
                if fits(candidate):
                    window = candidate
                else:
                    omitted.append(("heading", unit))
            selected.append(replace(window, omitted=(*window.omitted, *reversed(omitted))))
        return selected
    pieces = list(units)
    windows: list[Window] = []
    start = 0
    while start < len(pieces):
        if not fits(Window((pieces[start],))):
            cut = windows_of([pieces[start]], texts, lambda part: fits(Window(tuple(part))), overlap=False)
            if cut is None:
                return None
            pieces[start:start + 1] = [piece for part in cut for piece in part]

        def window(end: int, dropped: tuple[str, ...] = (), start=start) -> Window:
            shown = {"before": tuple((*lead, *pieces[:start])[-overlap:]) if overlap else (),
                     "after": tuple((*pieces[end:], *trail)[:overlap]) if overlap else (), "heading": tuple(heading)}
            kept = {kind: () if kind in dropped else units for kind, units in shown.items()}
            return Window(tuple(pieces[start:end]), kept["before"], kept["after"], kept["heading"],
                          tuple((kind, unit) for kind in dropped for unit in shown[kind]))

        end = _longest(start, len(pieces), lambda end: fits(window(end)))
        if end > start:
            windows.append(window(end))
        else:  # the unit fits alone: drop supplementary context until it fits with the unit
            end = start + 1
            windows.append(next(each for dropped in (("heading",), ("heading", "after"), ("heading", "after", "before"))
                                if fits(each := window(end, dropped))))
        start = end
    return windows


def _longest(start: int, total: int, fits_end: Callable[[int], bool]) -> int:
    """The largest end in (start, total] whose window fits, by galloping then bisecting; `start` when none does."""
    good, probe = start, start + 1
    while probe <= total and fits_end(probe):
        good, probe = probe, start + 2 * (probe - start)
    bad = min(probe, total + 1)
    while bad - good > 1:
        middle = (good + bad) // 2
        if fits_end(middle):
            good = middle
        else:
            bad = middle
    return good


def split(window: Window, texts: dict[str, str], fits: Callable[[Window], bool], *, overlap: int,
          candidates: int = CANDIDATES, heading_context: bool = False) -> list[Window]:
    """A window of several units as the windows of its two halves, each with its context re-fitted."""
    before = window.before or window.dropped("before")
    after = window.after or window.dropped("after")
    heading = window.heading or window.dropped("heading")
    if heading_context:
        # Canonical passage order, not lexical segment IDs; reconsider both kept and omitted excerpts.
        order = {segment: index for index, segment in enumerate(texts)}
        heading = tuple(sorted(set((*window.heading, *window.dropped("heading"))),
                               key=lambda unit: (order[unit.segment], unit.start, unit.end)))
    middle = len(window.primary) // 2
    first, second = window.primary[:middle], window.primary[middle:]
    return [*plan(first, texts, fits, overlap=overlap, lead=before, trail=(*second, *after), heading=heading,
                  candidates=candidates, heading_context=heading_context),
            *plan(second, texts, fits, overlap=overlap, lead=(*before, *first), trail=after, heading=heading,
                  candidates=candidates, heading_context=heading_context)]


def text_of(units: Sequence[Unit], texts: dict[str, str], labels: Sequence[str] | None = None) -> str:
    return "\n".join((f"[{label}] " if labels else "") + texts[unit.segment][unit.start:unit.end]
                     for label, unit in zip(labels or [None] * len(units), units, strict=True))


def ranges_json(units: Sequence[Unit]) -> list[dict]:
    return [{"segment": unit.segment, "start": unit.start, "end": unit.end} for unit in units]


# --- discovery -----------------------------------------------------------------------------------------------------

@dataclass
class _Seen:
    window: Window
    ok: bool
    places: list[tuple[int, int, str, str | None]]  # (primary unit index, raw offset, record|other|unresolved, label)
    begins: bool | None = None
    ends: bool | None = None


def kinds_of(passages: Sequence[Passage]) -> dict[str, str]:
    """The layout kind a segment's lines are shown with: `heading` or `table row` (a table's lines are its rows)."""
    return {passage.id: "heading" if passage.label in HEADINGS else "table row" for passage in passages
            if passage.label in HEADINGS or passage.label == "Table" or passage.table is not None}


def window_text(units: Sequence[Unit], texts: dict[str, str], kinds: dict[str, str]) -> str:
    """The WINDOW's lines as the model reads them: `[L1] …`, the label naming the line's layout kind when it has one."""
    return text_of(units, texts, [f"L{number} {kinds[unit.segment]}" if unit.segment in kinds else f"L{number}"
                                  for number, unit in enumerate(units, 1)])


def _render(window: Window, texts: dict[str, str], kinds: dict[str, str]) -> tuple[str, list[str]]:
    labels = [f"L{number}" for number in range(1, len(window.primary) + 1)]
    parts = ([f"### CONTEXT BEFORE\n{text_of(window.before, texts)}"] if window.before else []) + \
        [f"### WINDOW\n{window_text(window.primary, texts, kinds)}"] + \
        ([f"### CONTEXT AFTER\n{text_of(window.after, texts)}"] if window.after else [])
    return "\n\n".join(parts) + "\n\nReturn the JSON object now.", labels


def _kinds(shared_context: bool) -> list[str]:
    return ["record", "other", "context"] if shared_context else ["record", "other"]


def _reply(labels: list[str], *, shared_context: bool = False) -> dict:
    place = {"type": "array", "prefixItems": [{"type": "string", "enum": labels},
                                              {"type": "string", "enum": _kinds(shared_context)},
                                              {"type": ["string", "null"]}, {"type": "string"}],
             "items": False, "minItems": 3, "maxItems": 4}
    return {"type": "object", "properties": {
        "places": {"type": "array", "items": place},
        "begins_inside_record": {"type": ["boolean", "null"]}, "ends_inside_record": {"type": ["boolean", "null"]}},
        "required": ["places", "begins_inside_record", "ends_inside_record"], "additionalProperties": False}


def occurrences(haystack: str, needle: str) -> list[tuple[int, int]]:
    """The raw ranges of `haystack` where `needle` occurs, compared as `locate` compares text (NFKC, case folded,
    whitespace collapsed) but without requiring word boundaries; overlapping occurrences count apart."""
    view, wanted = normalise(haystack), normalise(needle).text
    found, at = [], view.text.find(wanted) if wanted else -1
    while at != -1:
        found.append((view.ranges[at][0], view.ranges[at + len(wanted) - 1][1]))
        at = view.text.find(wanted, at + 1)
    return found


def _nearby(window: Window, texts: dict[str, str], index: int, text: str, *,
            masked_by_seg: dict[str, list[tuple[int, int]]] | None = None) -> tuple[int, int, str] | None:
    """Where a copied record start found nowhere in its named line lies, when the window's primary text holds exactly
    one such place: in a neighbouring line (its label off by one), or running from the named line onto the next line
    of the same segment. The primary index, the start offset in that line and the text its printed label is sought in.
    """
    units = window.primary
    lines = [texts[unit.segment][unit.start:unit.end] for unit in units]
    hits = {(other, start): lines[other][start:] for other in (index - 1, index + 1) if 0 <= other < len(lines)
            for start, _ in occurrences(lines[other], text)}
    if (index + 1 < len(lines) and units[index].segment == units[index + 1].segment
            and not texts[units[index].segment][units[index].end:units[index + 1].start].strip(WHITE_SPACE)
            and not _has_mask_between((masked_by_seg or {}).get(units[index].segment, ()),
                                      units[index].end, units[index + 1].start)):
        joined, seam = f"{lines[index]} {lines[index + 1]}", len(lines[index])
        hits |= {(index, start): joined[start:] for start, end in occurrences(joined, text) if start < seam < end}
    return (*next(iter(hits)), next(iter(hits.values()))) if len(hits) == 1 else None


def _observe(answer: dict, window: Window, texts: dict[str, str], labels: list[str],
             issues: list[Issue], *, nearby: bool = False, shared_context: bool = False,
             masked_by_seg: dict[str, list[tuple[int, int]]] | None = None) -> _Seen | None:
    """The window's places located in its own lines, or None when the reply is not the requested shape. With
    `nearby` (defaults 8), a start found nowhere in its named line is placed where `_nearby` finds it once."""
    places, begins, ends = (answer.get(key) for key in ("places", "begins_inside_record", "ends_inside_record"))
    if not isinstance(places, list) or begins not in (True, False, None) or ends not in (True, False, None):
        return None
    found: dict[int, list[tuple[int, str, str | None]]] = {}
    unplaced: set[int] = set()
    for place in places:
        if not isinstance(place, list) or len(place) not in (3, 4) or place[0] not in labels or \
                place[1] not in _kinds(shared_context):
            return None
        line_label, kind, label, text = (*place, None)[:4]
        index = labels.index(line_label)
        unit = window.primary[index]
        line = texts[unit.segment][unit.start:unit.end]
        starts = [0] if not isinstance(text, str) or not text.strip() else [a for a, _ in occurrences(line, text)]
        if nearby and kind == "record" and not starts and (
            moved := _nearby(window, texts, index, text, masked_by_seg=masked_by_seg)
        ) is not None:
            issues.append(Issue("boundary_relocated", f"a record start {text!r} named {line_label} was found once "
                                f"nearby, in {window.primary[moved[0]].segment} at {window.primary[moved[0]].start + moved[1]}"))
            index, start, rest = moved
            unit = window.primary[index]
            line, starts = " " * start + rest, [start]  # the label is sought from the start on, across the join
        if len(starts) != 1:
            issues.append(Issue("boundary_unplaced", f"a {kind} start {text!r} occurs {len(starts)} times in "
                                f"{unit.segment} [{unit.start}:{unit.end}]"))
            unplaced.add(index)
            continue
        if isinstance(label, str) and label.strip() and not occurrences(line[starts[0]:], label):
            issues.append(Issue("label_not_in_source", f"printed label {label!r} is not in {unit.segment} after "
                                f"offset {unit.start + starts[0]}"))
            label = None
        found.setdefault(index, []).append((unit.start + starts[0], kind,
                                            label if isinstance(label, str) and label.strip() else None))
    located: list[tuple[int, int, str, str | None]] = []
    for index in sorted({*found, *unplaced}):
        if index in unplaced:  # where in the line the unplaced start lies is unknown, so the line is
            located.append((index, window.primary[index].start, "unresolved", None))
            continue
        for offset in sorted({offset for offset, _, _ in found[index]}):
            same = {(kind, label) for at, kind, label in found[index] if at == offset}
            kinds = {kind for kind, _ in same}
            labels_at = {label for _, label in same if label is not None}
            # a record and an `other` at one spot are the record: a heading read as both begins it rather than
            # leaving it unresolved
            kind = "record" if "record" in kinds else "context" if "context" in kinds else "other"
            located.append((index, offset, kind, labels_at.pop() if len(labels_at) == 1 else None))
    return _Seen(window, True, located, begins, ends)


def groups_of(units: Sequence[Unit], passages: Sequence[Passage], by: str) -> list[list[Unit]]:
    """The units in consecutive runs that share a printed page (`page`: a PDF page's book page) or one of its columns
    (`column`); `budget` is one run, cut by the budget alone."""
    if by == "budget":
        return [list(units)] if units else []
    where = {passage.id: (passage.page, passage.unit, passage.crop if by == "column" else None) for passage in passages}
    return [list(run) for _, run in groupby(units, key=lambda unit: where[unit.segment])]


def discover(evidence: Evidence, description: str, fits_budget: Callable[[str, str, dict], bool],
             ask: Callable[..., dict | None], *, overlap: int, splits: int, by: str = "budget", workers: int = 1,
             progress: Callable[[list[dict], list[dict]], None] | None = None, frontier: bool = False,
             unanswered: tuple[type[BaseException], ...] = (),
             nearby: bool = False, shared_context: bool = False, unique_labels: bool = False,
             exclude_repeated_headers: bool = False, continuation_prompt: bool = False,
             repeated_headers: frozenset[str] | None = None, respect_masks: bool = False) -> dict | None:
    """The discovery body: entries, ledger, windows, issues and calls (as `Call`s), or None when not even one code
    point fits a discovery request. `fits_budget(system, user, schema)` counts a request against the stage's budget;
    `ask(record, system, user, schema, calls, issues)` makes one counted call. Windows never cross a `groups_of(by)`
    boundary; context does. Before each call and after each valid reply, `progress` receives the record starts found
    so far in source order and the window's labelled lines.

    Unified Catalog uses `frontier`: a failed window's halves are requested as soon as it fails. Durable planning
    visits windows in source order on one thread. It catches `unanswered` exceptions from calls awaiting saved replies
    and stops after `workers` windows are waiting. Until the body is `complete`, it contains only the fully read
    prefix, including split windows, and the entries whose end that prefix settles (`_assemble`). With `frontier`
    and no `unanswered` exceptions, up to `workers` windows run concurrently and the first error in source order is
    raised after the workers stop. With `frontier` disabled, windows run in groups of up to `workers` before split
    retries are attempted."""
    texts = {passage.id: passage.text for passage in evidence.passages}
    kinds = kinds_of(evidence.passages)
    system = (DISCOVERY_V13 if continuation_prompt else DISCOVERY).format(description=description)
    if shared_context:
        system += SHARED_CONTEXT

    def fits(window: Window) -> bool:
        user, labels = _render(window, texts, kinds)
        return fits_budget(system, user, _reply(labels, shared_context=shared_context))
    repeated = (repeated_headers if repeated_headers is not None
                else (repeated_section_headers(evidence.canonical_passages or evidence.passages) if exclude_repeated_headers else frozenset()))
    furniture = {each.id for each in evidence.passages if each.label in FURNITURE} | repeated
    masked = evidence.masked_ranges if respect_masks else ()
    masked_by_seg = _masked_by_segment(masked) if masked else None
    units = units_of([each for each in evidence.passages if each.id not in furniture], masked_ranges=masked)
    windows, at = [], 0
    for group in groups_of(units, evidence.passages, by):
        planned = plan(group, texts, fits, overlap=overlap, lead=units[max(0, at - overlap):at],
                       trail=units[at + len(group):at + len(group) + overlap])
        if planned is None:
            return None
        windows += planned
        at += len(group)
    rank = {passage.id: number for number, passage in enumerate(evidence.passages)}
    done: list[_Seen] = []
    lock = threading.Lock()

    def report(window: Window) -> None:
        # Called under the lock: a slower peer must never publish an older snapshot over a completed window.
        if progress is not None:
            found = record_starts(sorted(done, key=lambda each: (rank[each.window.primary[0].segment],
                                                                each.window.primary[0].start)))
            progress(found, ranges_json(window.primary))

    def one(window: Window, depth: int) -> tuple[_Seen | None, list, list[Issue]]:
        user, labels = _render(window, texts, kinds)
        with lock:
            report(window)
        calls: list = []
        issues: list[Issue] = []
        answer = ask(None, system, user, _reply(labels, shared_context=shared_context), calls, issues)
        observed = _observe(answer, window, texts, labels, issues, nearby=nearby,
                            shared_context=shared_context, masked_by_seg=masked_by_seg) if answer is not None else None
        if observed is not None:
            with lock:
                done.append(observed)
                report(window)
        return observed, calls, issues

    def read(batch: list[Window], depth: int) -> list[list[tuple[_Seen | None, list, list[Issue]]]]:
        """Per window of `batch`, in order: its reading, then its halves' when it failed and may still be halved."""
        size, results = max(1, workers), []
        with ThreadPoolExecutor(max_workers=size, thread_name_prefix="discovery") as pool:
            for at in range(0, len(batch), size):
                futures = [pool.submit(one, window, depth) for window in batch[at:at + size]]
                for future in futures:
                    if (error := future.exception()) is not None:
                        raise error
                results += [future.result() for future in futures]
        cut = [split(window, texts, fits, overlap=overlap) if observed is None and len(window.primary) > 1
               and depth < splits else [] for window, (observed, _, _) in zip(batch, results, strict=True)]
        halves = iter(read([half for each in cut for half in each], depth + 1) if any(cut) else ())
        readings = []
        for window, (observed, calls, issues), each in zip(batch, results, cut, strict=True):
            if each:
                readings.append([(None, calls, issues), *[item for _ in each for item in next(halves)]])
                continue
            if observed is None:
                issues.append(Issue("discovery_window_failed", f"no valid discovery reply for {_where(window)}"))
            readings.append([(observed or _Seen(window, False, []), calls, issues)])
        return readings

    def resolve(window: Window, depth: int) -> list | None:
        """The window's reading, then its halves' when it failed and may still be halved, each half once the one
        before it is read; None once one of them is unanswered."""
        try:
            observed, calls, issues = one(window, depth)
        except unanswered:
            return None
        if observed is None and len(window.primary) > 1 and depth < splits:
            readings = [(None, calls, issues)]
            for half in split(window, texts, fits, overlap=overlap):
                if (more := resolve(half, depth + 1)) is None:
                    return None
                readings += more
            return readings
        elif observed is None:
            issues.append(Issue("discovery_window_failed", f"no valid discovery reply for {_where(window)}"))
        return [(observed or _Seen(window, False, []), calls, issues)]

    if frontier:
        resolved, waiting = [], 0
        if unanswered:
            for window in windows:
                resolved.append(each := resolve(window, 0))
                waiting += each is None
                if waiting == max(1, workers):
                    break
        else:
            halt = threading.Event()

            def turn(window: Window) -> list:
                if halt.is_set():
                    return []
                try:
                    return resolve(window, 0)
                except BaseException:
                    halt.set()
                    raise
            with ThreadPoolExecutor(max_workers=max(1, workers), thread_name_prefix="discovery") as pool:
                futures = [pool.submit(turn, window) for window in windows]
            for future in futures:  # the first error in source order, once every window has stopped
                if (error := future.exception()) is not None:
                    raise error
            resolved = [future.result() for future in futures]
        complete = None not in resolved
        readings = [item for each in resolved[:None if complete else resolved.index(None)] for item in each]
    else:
        readings, complete = [item for each in read(windows, 0) for item in each], True
    seen = [observed for observed, _, _ in readings if observed is not None]
    assembled = _assemble(seen, evidence, texts, prefix=not complete, unique_labels=unique_labels,
                          furniture=furniture, masked_ranges=masked)
    return {**assembled, "windows": [_window_json(each) for each in seen],
            "issues": [*(Issue("reading_order", detail) for detail in evidence.order_issues),
                       *(issue for _, _, issues in readings for issue in issues)],
            "calls": [call for _, calls, _ in readings for call in calls]} | ({"complete": complete} if frontier else {})


def duplicate_label_issues(entries: Sequence[dict]) -> list[Issue]:
    """Non-mutating diagnostics when non-adjacent final source-ordered entries share a normalised printed label."""
    seen_labels: dict[str, tuple[str, int]] = {}
    issues: list[Issue] = []
    for idx, entry in enumerate(entries):
        key = _label_key(entry.get("label"))
        if key is None:
            continue
        if key in seen_labels:
            first_id, last_idx = seen_labels[key]
            if idx > last_idx + 1:
                issues.append(Issue(
                    "possible_duplicate_record_label",
                    f"non-adjacent record {entry['id']} repeats printed label {entry['label']!r} from {first_id}",
                    idx,
                ))
            seen_labels[key] = (first_id, idx)
        else:
            seen_labels[key] = (entry["id"], idx)
    return issues


def children(body: dict, evidence: Evidence, description: str, fits_budget: Callable[[str, str, dict], bool],
             ask: Callable[..., dict | None], *,
             progress: Callable[[list[dict], list[dict]], None] | None = None, cuts: Sequence[int] | None = None,
             unanswered: tuple[type[BaseException], ...] = (),
             exclude_repeated_headers: bool = False,
             repeated_headers: frozenset[str] | None = None,
             canonical_withheld_order: bool = False) -> dict:
    """Defaults 8: the completed discovery body with the records printed inside its records (a numbered find in a
    grave's list) carved out of them, read top to bottom: (1) which entry owns each of the entries' lines; (2) counted
    windows over those lines, shown under their record's heading; (3) one call per window lists the entities inside
    each record, and a listed child is kept only as whole lines of one entry after its first line, apart from other
    children, without the entry's own printed label; (4) each kept child becomes an entry owning its lines and naming
    its enclosing entry as `parent`, whose remaining ranges are the child's `context`; the parent's ranges and the
    ledger rows are cut to match. A failed reply is an issue and a failed window, never retried. Before each call,
    `progress` is given the discovered record starts and the lines the window labels, as in `discover`.

    Defaults 10 carves while discovery still reads, so nothing found later may change a window already asked: no
    window crosses one of `cuts`, the body's entry counts after each discovery window (`_assemble`), which are the
    same however many windows are read. The entries after the last cut of a body that is not `complete` (a prefix,
    `discover`) wait for the window that settles them; the complete body's last window settles the rest, so a
    source read in one discovery window is carved as under defaults 9. `unanswered` are the exceptions an `ask` raises for a call
    whose reply is not there yet (as in `discover`): none is raised, and every window is still asked, so their calls
    run at once. While an entry waits or a window is not read, the body is not `complete` and holds only the entries
    whose children are all known, final as the complete body's: those before the entry owning the first line not
    read."""
    texts = {passage.id: passage.text for passage in evidence.passages}
    kinds = kinds_of(evidence.passages)
    system = CHILDREN.format(description=description)
    entries = body["entries"]

    # (1) The entries' lines in source order, and per segment by start, the entry owning each.
    owned = [(Unit(each["segment"], each["start"], each["end"]), number)
             for number, entry in enumerate(entries) for each in entry["ranges"]]
    by_segment: dict[str, list[tuple[Unit, int]]] = {}
    for unit, number in owned:
        by_segment.setdefault(unit.segment, []).append((unit, number))
    for lines in by_segment.values():
        lines.sort(key=lambda pair: pair[0].start)
    starts = {segment: [unit.start for unit, _ in lines] for segment, lines in by_segment.items()}

    def owner(unit: Unit) -> int:  # a planned piece of a line too long for one window is owned like the line
        line, number = by_segment[unit.segment][bisect_right(starts[unit.segment], unit.start) - 1]
        assert line.start <= unit.start and unit.end <= line.end, unit
        return number

    # (2) Counted windows; each request shows its lines under their record's heading and names them in its reply.
    def render(window: Window) -> tuple[str, list[str], dict]:
        labels, shown, current = [], [], None
        for number, unit in enumerate(window.primary, 1):
            if owner(unit) != current:
                current = owner(unit)
                label = entries[current]["label"]
                shown.append(f"### RECORD {current + 1}" + (f" (printed label {label})" if label else ""))
            labels.append(f"L{number}")
            kind = f" {kinds[unit.segment]}" if unit.segment in kinds else ""
            shown.append(f"[L{number}{kind}] {texts[unit.segment][unit.start:unit.end]}")
        child = {"type": "array", "prefixItems": [{"type": "string", "enum": labels}, {"type": "string", "enum": labels},
                                                  {"type": ["string", "null"]}], "items": False, "minItems": 3,
                 "maxItems": 3}
        reply = {"type": "object", "properties": {"children": {"type": "array", "items": child}},
                 "required": ["children"], "additionalProperties": False}
        return "\n".join(shown) + "\n\nReturn the JSON object now.", labels, reply

    def fits(window: Window) -> bool:
        user, _, reply = render(window)
        return fits_budget(system, user, reply)
    whole = body.get("complete", True)  # no prefix ends with the last window, so its cut is none: the rest is one batch
    bounds = [len(entries)] if cuts is None else sorted(
        {cut for cut in (cuts[:-1] if whole else cuts) if 0 < cut <= len(entries)} | ({len(entries)} if whole else set()))
    begins = [0, *accumulate(len(entry["ranges"]) for entry in entries)]  # each entry's first line in `owned`
    windows, calls, issues, found, failed, claimed = [], [], [], [], 0, set()
    for first, last in pairwise([0, *bounds]):
        batch = plan([unit for unit, _ in owned[begins[first]:begins[last]]], texts, fits, overlap=0) \
            if begins[last] > begins[first] else []
        if batch is None:  # a line that fit a discovery request beside its longer instructions fits this one
            issues.append(Issue("children_window_failed", "a record line fits no children request"))
            batch, failed = [], failed + 1
        windows += batch

    # (3) Ask each window; keep each listed child that is whole lines of one record after its first line.
    repeated = (repeated_headers if repeated_headers is not None
                else (repeated_section_headers(evidence.canonical_passages or evidence.passages) if exclude_repeated_headers else frozenset()))
    break_index = _ledger_rows(body["ledger"], evidence, repeated, canonical_withheld_order=canonical_withheld_order)
    break_ranges: dict[int, tuple[tuple[str, int, int], ...]] = {}
    for number, entry in enumerate(entries):
        entry_units = [Unit(each["segment"], each["start"], each["end"]) for each in entry["ranges"]]
        breaks = _breaks_in(entry["id"], entry_units, break_index)
        if breaks:
            break_ranges[number] = tuple(
                (entry_units[idx].segment, entry_units[idx].start, entry_units[idx].end) for idx in sorted(breaks)
            )
    ids = {entry["id"] for entry in entries}
    record_starts_ = [{"segment": entry["ranges"][0]["segment"], "label": entry["label"],
                       "ranges": _spans(entry["ranges"])} for entry in entries]
    read = len(windows)  # the windows read from the start on: the entries are carved in source order
    for number, window in enumerate(windows):
        user, labels, reply = render(window)
        if progress is not None:
            progress(record_starts_, ranges_json(window.primary))
        try:
            answer = ask(None, system, user, reply, calls, issues)
        except unanswered:
            read = min(read, number)
            continue
        if number > read:
            continue
        rows = answer.get("children") if isinstance(answer, dict) else None
        if not isinstance(rows, list):
            issues.append(Issue("children_window_failed", f"no valid children reply for {_where(window)}"))
            failed += 1
            continue
        for row in rows:
            first, last = (labels.index(row[0]), labels.index(row[1])) if isinstance(row, list) and len(row) == 3 \
                and row[0] in labels and row[1] in labels else (None, None)
            lines = window.primary[first:last + 1] if first is not None and first <= last else ()
            parents = {owner(unit) for unit in lines}
            parent = parents.pop() if len(parents) == 1 else None
            first_line = entries[parent]["ranges"][0] if parent is not None else None
            bridges_gap = parent is not None and any(
                unit.segment == seg and bs <= unit.start < be
                for unit in lines[1:]
                for seg, bs, be in break_ranges.get(parent, ())
            )
            if parent is None or (lines[0].segment, lines[0].start) == (first_line["segment"], first_line["start"]) \
                    or f"{lines[0].segment}@{lines[0].start}" in ids or claimed.intersection(lines) or bridges_gap:
                issues.append(Issue("child_dropped", f"child {row!r} is not whole lines of one record after its "
                                    "first line, apart from other children"))
                continue
            label = row[2] if isinstance(row[2], str) and row[2].strip() and any(
                occurrences(texts[unit.segment][unit.start:unit.end], row[2]) for unit in lines) else None
            if _same_label(label, entries[parent]["label"]):  # the record itself, listed again
                issues.append(Issue("child_dropped", f"child {row!r} repeats its record's printed label"))
                continue
            claimed.update(lines)
            found.append((parent, lines, label))

    known = owner(windows[read].primary[0]) if read < len(windows) else bounds[-1] if bounds else 0
    if known < len(entries):
        body = {**body, "complete": False}
        entries = entries[:known]
        found = [each for each in found if each[0] < known]

    # (4) Carve: each child owns its lines; its parent's ranges and the ledger rows are cut around them.
    carved = [dict(entry) for entry in entries]
    taken: dict[Unit, str] = {}
    for parent, lines, label in found:
        child = {"id": f"{lines[0].segment}@{lines[0].start}", "label": label, "ranges": ranges_json(lines),
                 "context": [], "end": "validated", "parent": entries[parent]["id"]}
        carved.append(child)
        taken |= dict.fromkeys(lines, child["id"])
    cuts = {segment: [(unit.start, unit.end, child) for unit, child in group] for segment, group in groupby(
        sorted(taken.items(), key=lambda pair: (pair[0].segment, pair[0].start)), key=lambda pair: pair[0].segment)}
    cut_starts = {segment: [start for start, _, _ in each] for segment, each in cuts.items()}

    def pieces(row: dict) -> list[tuple[Unit, str | None]]:  # `row` cut around the child lines inside it
        within = cuts.get(row["segment"], [])
        at, cut = row["start"], []
        for start, end, child in within[bisect_right(cut_starts.get(row["segment"], []), row["start"] - 1):]:
            if end > row["end"]:
                break
            cut += [(unit, None) for unit in trimmed(row["segment"], texts[row["segment"]], at, start)]
            cut += [(Unit(row["segment"], start, end), child)]
            at = end
        return cut + [(unit, None) for unit in trimmed(row["segment"], texts[row["segment"]], at, row["end"])]
    for entry in carved:
        if "parent" not in entry:
            entry["ranges"] = ranges_json([unit for each in entry["ranges"] for unit, child in pieces(each) if not child])
    by_id = {entry["id"]: entry for entry in carved}
    for entry in carved:
        if "parent" in entry:
            entry["context"] = list(by_id[entry["parent"]]["ranges"])
    ledger = [{**row, "start": unit.start, "end": unit.end} | ({"entry": child} if child else {})
              for row in body["ledger"] for unit, child in (
                  pieces(row) if row["disposition"] == "entry" else [(Unit(row["segment"], row["start"], row["end"]), None)])]
    rank = {passage.id: number for number, passage in enumerate(evidence.passages)}
    carved.sort(key=lambda entry: (rank[entry["ranges"][0]["segment"]], entry["ranges"][0]["start"])
                if entry["ranges"] else (len(rank), 0))
    return {**body, "entries": [entry for entry in carved if entry["ranges"]], "ledger": ledger,
            "calls": [*body["calls"], *calls], "issues": [*body["issues"], *issues],
            "children": {"windows": len(windows), "failed": failed}}


def record_starts(seen: Sequence[_Seen]) -> list[dict]:
    """The record starts the windows read so far found, each by its segment and printed label, with the text up to
    its window's next place: a preview of the record, whose end a later window or the children pass may still move."""
    found = []
    for each in seen:
        units = each.window.primary
        for at, (index, offset, kind, label) in enumerate(each.places):
            last, stop = each.places[at + 1][:2] if at + 1 < len(each.places) else (len(units) - 1, units[-1].end)
            if kind == "record":
                found.append({"segment": units[index].segment, "label": label, "ranges": _spans(ranges_json(
                    [Unit(unit.segment, offset if number == index else unit.start, stop if number == last else unit.end)
                     for number, unit in enumerate(units[index:last + 1], index)]))})
    return found


def _spans(ranges: Sequence[dict]) -> list[dict]:
    """Preserve canonical order and disjoint ownership for display, omitting empty ranges."""
    return [dict(each) for each in ranges if each["end"] > each["start"]]


def table_notes(body: dict, evidence: Evidence, complete: bool = True, *,
                exclude_repeated_headers: bool = False,
                repeated_headers: frozenset[str] | None = None,
                canonical_order: bool = False) -> dict:
    """Share following record-free table qualifications with its entries, without making them record text.

    Headers precede entries, while units, abbreviations and reference-marker definitions often follow them.
    Only ranges explicitly classified as shared qualifications are eligible; a heading, another table, a record
    or ordinary record-free text ends following notes. The counted request budget bounds what the field call can
    read. Child records retain their separately defined parent context.

    A body that is not `complete` (a prefix, `discover`) keeps only the entries before the first one of a table whose
    notes are not all read: its context could still grow, so it is not final yet. The last segment read may be read
    in part, so it counts as not read.
    """
    by_segment = {}
    for row in body['ledger']:
        by_segment.setdefault(row['segment'], []).append(row)
    repeated = (repeated_headers if repeated_headers is not None
                else (repeated_section_headers(evidence.canonical_passages or evidence.passages) if exclude_repeated_headers else frozenset()))
    edge = None if complete else max((index for index, passage in enumerate(evidence.passages)
                                      if passage.id in by_segment and passage.label not in FURNITURE
                                      and passage.id not in repeated), default=-1)
    unsettled = set()

    def reference(row):
        return {k: row[k] for k in ('segment', 'start', 'end')}

    notes = {}
    passages = evidence.passages
    total_passages = len(passages)
    for index, passage in enumerate(passages):
        if passage.label != 'Table':
            continue
        following = [reference(row) for row in by_segment.get(passage.id, []) if row.get('shared_context')]
        if edge is not None and index >= edge:
            unsettled.add(passage.id)
        for position in range(index + 1, total_passages):
            after = passages[position]
            if after.label in FURNITURE or after.id in repeated:
                continue
            if after.label in HEADINGS or after.label == 'Table':
                break
            rows = sorted(by_segment.get(after.id, []), key=lambda row: row['start'])
            for row in rows:
                if not row.get('shared_context'):
                    break
                following.append(reference(row))
            if any(not row.get('shared_context') for row in rows):
                break
            if edge is not None and position >= edge:  # more notes may follow what is read of it
                unsettled.add(passage.id)
            if not rows or passage.id in unsettled:
                break
        notes[passage.id] = following
    order = {passage.id: idx for idx, passage in enumerate(passages)} if canonical_order else None
    entries = []
    for entry in body['entries']:
        segments = {r['segment'] for r in entry['ranges']}
        table = next(iter(segments)) if len(segments) == 1 and 'parent' not in entry else None
        if table in unsettled:
            break
        extra = notes.get(table, [])
        # a note inside the table may already precede the entry, one range per line of the merged ledger row
        held = [c for c in entry['context'] if not any(
            c['segment'] == r['segment'] and r['start'] <= c['start'] and c['end'] <= r['end'] for r in extra)]
        combined = [*held, *extra] if extra else entry['context']
        if canonical_order and 'parent' not in entry and len(combined) > 1 and order is not None:
            combined = ranges_json(canonical_context_units(
                [Unit(c['segment'], c['start'], c['end']) for c in combined], order
            ))
            entries.append({**entry, 'context': combined})
        else:
            entries.append({**entry, 'context': combined} if extra else entry)
    return {**body, 'entries': entries}


class StreamedPlaces:
    """The places a discovery reply has completed while it is still generated, for display only: discovery reads
    the saved reply alone (`_observe`). A place is complete once its list closes; nothing is repaired."""

    def __init__(self) -> None:
        self.text, self.at, self.places = "", None, []
        self._decoder = json.JSONDecoder(strict=False)  # source lines may hold control characters, as `parse_json`

    def feed(self, delta: str) -> bool:
        """Whether `delta` completed another place."""
        self.text += delta
        if self.at is None:
            start = re.search(r'"places"\s*:\s*\[', self.text)
            if start is None:
                return False
            self.at = start.end()
        before = len(self.places)
        while True:
            at = self.at
            while at < len(self.text) and self.text[at] in " \t\r\n,":
                at += 1
            if at >= len(self.text) or self.text[at] == "]":
                break
            try:
                place, self.at = self._decoder.raw_decode(self.text, at)
            except json.JSONDecodeError:
                break
            self.places.append(place)
        return len(self.places) > before


def _where(window: Window) -> str:
    first, last = window.primary[0], window.primary[-1]
    return f"{first.segment} [{first.start}:] to {last.segment} [:{last.end}]"


def _window_json(seen: _Seen) -> dict:
    return {"primary": ranges_json(seen.window.primary[:1] + seen.window.primary[-1:]), "ok": seen.ok,
            "begins_inside_record": seen.begins, "ends_inside_record": seen.ends, "places": len(seen.places),
            "context_omitted": [{"kind": kind, **ranges_json([unit])[0]} for kind, unit in seen.window.omitted]}


def _assemble(seen: list[_Seen], evidence: Evidence, texts: dict[str, str], *, prefix: bool = False,
              unique_labels: bool = False, furniture: frozenset[str] = frozenset(),
              masked_ranges: Sequence[tuple[str, int, int, int, int]] = ()) -> dict:
    """Regions from the windows' places and their explicit continuation observations; then entries and the ledger.

    A `prefix` is the windows read so far from the start of the source: a later window only adds entries after them,
    so every entry here is final (number, ranges, context, end) except the last, when it is still open at the prefix's
    end (the next window decides its end) or a later record start could still continue it (its printed label names a
    record); it is left out. When `unique_labels` is true (schema declares a `recordIdentity` field), non-adjacent
    occurrences with the same normalised printed label merge into the first entry seen for that label, so `settled()`
    defers publication until discovery completes. `cuts` are the entries a prefix ending with each window would hold:
    the entries each window settles, the same however many windows follow (`children` asks no window across one)."""
    units: list[Unit] = [unit for each in seen for unit in each.window.primary]
    cuts: list[int] = []
    regions: list[list] = []  # [kind, entry index or None, (unit index, offset)]
    entries: list[dict] = []
    by_label: dict[str, int] = {}
    open_entry: int | None = None
    previous: _Seen | None = None
    first = 0

    def close(end: str) -> None:
        if open_entry is not None and not (unique_labels and entries[open_entry]["end"] == "unresolved"):
            entries[open_entry]["end"] = end

    def settled() -> int:  # without the last entry while it is open or a later record start could continue it
        if unique_labels:
            return 0
        return len(entries) - (open_entry is not None or bool(entries) and _names(entries[-1]["label"]))

    for each in seen:
        start = (first, units[first].start)
        first += len(each.window.primary)
        places = [((first - len(each.window.primary) + index, offset), kind, label)
                  for index, offset, kind, label in each.places]
        if not each.ok:
            close("unresolved")
            regions.append(["unresolved", None, start])
            open_entry, previous = None, each
            cuts.append(settled())
            continue
        closed_cleanly = previous is not None and previous.ok and previous.ends is False
        joins = (previous is not None and previous.ok and previous.ends is True and each.begins is True
                 and open_entry is not None)
        if (joins and places and places[0][0] == start
                and (places[0][1] == "other" or places[0][1:] == ("record", None)
                     or (places[0][1] == "record" and _same_label(places[0][2], entries[open_entry]["label"])))):
            places = places[1:]  # both flags say the record continues: an unlabelled place, or the open record's own
            # label reprinted (a continued heading), at the start does not end it
        if not places or places[0][0] != start:  # the head: text before the window's first place
            if not joins:
                close("validated" if closed_cleanly else "unresolved")
                head = "other" if each.begins is False and (previous is None or closed_cleanly) else "unresolved"
                regions.append([head, None, start])
                open_entry = None
        else:
            # both flags say the record continues, but a record with another printed label begins the window: the two
            # labels mark the boundary, so the open record ends where the new one begins
            switches = (joins and places[0][1] == "record" and places[0][2] is not None
                        and entries[open_entry]["label"] is not None)
            close("validated" if (closed_cleanly and each.begins is False) or switches else "unresolved")
            open_entry = None
        for position, kind, label in places:
            key = _label_key(label) if unique_labels and kind == "record" else None
            match = by_label.get(key) if key is not None else None
            if match is None and kind == "record" and bool(entries) and _names(label) and _same_label(label, entries[-1]["label"]):
                match = len(entries) - 1
            if match is not None and open_entry == match:
                continue  # the open record's own label again, directly after its text: the record goes on
            close("unresolved" if kind == "unresolved" else "validated")
            open_entry = None
            if match is not None:  # after record-free, unresolved, or another record's text: the record goes on
                open_entry = match
            elif kind == "record":
                entries.append({"id": f"{units[position[0]].segment}@{position[1]}", "label": label, "ranges": [],
                                "context": [], "end": "validated"})
                open_entry = len(entries) - 1
                if key is not None:
                    by_label[key] = open_entry
            regions.append([kind, open_entry, position])
        previous = each
        cuts.append(settled())
    if prefix:
        body = _ledger(regions, units, entries, evidence, texts, furniture=furniture, masked_ranges=masked_ranges)
        return {**body, "entries": entries[:settled()], "cuts": cuts}
    if previous is not None and previous.ok:
        close({False: "validated", True: "unresolved" if _unread_after(units[-1], evidence) else "source_end",
               None: "unresolved"}[previous.ends])
    return {**_ledger(regions, units, entries, evidence, texts, furniture=furniture, masked_ranges=masked_ranges),
            "cuts": cuts}


def _same_label(one: str | None, other: str | None) -> bool:
    """Whether two printed labels are the same one, compared as `locate` compares text (NFKC, case folded, whitespace
    collapsed); a missing label or a bare mark never names the same record."""
    return (one is not None and other is not None and any(char.isalnum() for char in one)
            and normalise(one.strip()).text == normalise(other.strip()).text)


def _label_key(label: str | None) -> str | None:
    """Canonical normalised key for a printed record label; None when absent or a bare mark."""
    return normalise(label.strip()).text if _names(label) else None


def _ledger_rows(ledger: Sequence[dict], evidence: Evidence,
                 repeated_headers: frozenset[str] = frozenset(), *,
                 canonical_withheld_order: bool = False
                 ) -> tuple[dict[str, int], list[tuple[int, int]], list[str | None], list[str]]:
    if canonical_withheld_order:
        # Canonical order across admitted passages, withheld passages, and any historically masked intervals
        # (including passages wholly masked out of `evidence.passages`).
        positions: dict[str, tuple[int, int]] = {}
        for passage in (*evidence.passages, *evidence.withheld):
            positions.setdefault(passage.id, (passage.page, passage.index))
        for seg, page, idx, _, _ in evidence.masked_ranges:
            positions.setdefault(seg, (page, idx))
        ordered_ids = [seg for seg, _ in sorted(positions.items(), key=lambda item: item[1])]
        order = {seg: number for number, seg in enumerate(ordered_ids)}
        # Exclude only admitted furniture; nonblank withheld passages and explicit historical masks always isolate
        # fragments regardless of label.
        furniture = {passage.id for passage in evidence.passages if passage.label in FURNITURE} | repeated_headers
        raw_rows = [
            (order[row["segment"]], row["start"], row.get("entry"), row.get("disposition", "other"))
            for row in ledger
            if row["end"] > row["start"] and row["segment"] in order and row["segment"] not in furniture
        ]
        for seg, _, _, start, end in evidence.masked_ranges:
            if end > start and seg in order:
                raw_rows.append((order[seg], start, None, "masked"))
        rows = sorted(raw_rows, key=lambda item: (item[0], item[1]))
    else:
        all_passages = (*evidence.passages, *evidence.withheld)
        order = {passage.id: number for number, passage in enumerate(all_passages)}
        furniture = {passage.id for passage in all_passages if passage.label in FURNITURE} | repeated_headers
        rows = sorted(
            ((order[row["segment"]], row["start"], row.get("entry"), row.get("disposition", "other"))
             for row in ledger
             if row["end"] > row["start"] and row["segment"] in order and row["segment"] not in furniture),
            key=lambda item: (item[0], item[1]),
        )
    return (order, [(seg_idx, start) for seg_idx, start, _, _ in rows],
            [owner for _, _, owner, _ in rows], [disp for _, _, _, disp in rows])


def _breaks_in(entry_id: str, units: Sequence[Unit],
               index_data: tuple[dict[str, int], list[tuple[int, int]], list[str | None], list[str]]) -> frozenset[int]:
    order, keys, owners, _ = index_data
    if len(units) < 2 or not keys:
        return frozenset()
    breaks: set[int] = set()
    for index in range(1, len(units)):
        prev, curr = units[index - 1], units[index]
        prev_pos = (order[prev.segment], prev.end)
        curr_pos = (order[curr.segment], curr.start)
        if curr_pos < prev_pos:
            breaks.add(index)
            continue
        lo = bisect_right(keys, (prev_pos[0], prev_pos[1] - 1))
        hi = bisect_left(keys, curr_pos)
        if any(owners[pos] != entry_id for pos in range(lo, hi)):
            breaks.add(index)
    return frozenset(breaks)


def canonical_context_units(units: Sequence[Unit], order: dict[str, int]) -> list[Unit]:
    """Deduplicate and order admitted context units in canonical source order."""
    seen: set[Unit] = set()
    unique = [u for u in units if u.segment in order and u not in seen and not seen.add(u)]
    unique.sort(key=lambda u: (order[u.segment], u.start, u.end))
    return unique


def gap_breaks_in(units: Sequence[Unit],
                  index_data: tuple[dict[str, int], list[tuple[int, int]], list[str | None], list[str]],
                  texts: dict[str, str]) -> frozenset[int]:
    """Indices `i >= 1` in `units` separated by reverse order, overlap, intervening nonblank text, or any intervening
    non-furniture ledger/withheld/masked range."""
    order, keys, _, _ = index_data
    if len(units) < 2:
        return frozenset()
    breaks: set[int] = set()
    for index in range(1, len(units)):
        prev, curr = units[index - 1], units[index]
        if prev.segment not in order or curr.segment not in order:
            breaks.add(index)
            continue
        prev_end = (order[prev.segment], prev.end)
        curr_start = (order[curr.segment], curr.start)
        if curr_start < prev_end:
            breaks.add(index)
            continue
        if prev.segment == curr.segment and texts.get(prev.segment, "")[prev.end:curr.start].strip():
            breaks.add(index)
            continue
        if keys:
            lo = bisect_right(keys, (prev_end[0], prev_end[1] - 1))
            hi = bisect_left(keys, curr_start)
            if lo < hi:
                breaks.add(index)
    return frozenset(breaks)


def _context_breaks_in(units: Sequence[Unit],
                       index_data: tuple[dict[str, int], list[tuple[int, int]], list[str | None], list[str]],
                       texts: dict[str, str] | None = None) -> frozenset[int]:
    """Indices `i >= 1` in canonical admitted context separated by gaps, overlap, reverse order, or intervening ranges."""
    return gap_breaks_in(units, index_data, texts or {})


def all_context_breaks(entries: Sequence[dict], ledger: Sequence[dict], evidence: Evidence,
                       *, exclude_repeated_headers: bool = False,
                       repeated_headers: frozenset[str] | None = None,
                       canonical_withheld_order: bool = False) -> dict[str, frozenset[int]]:
    """Canonical fragment breaks on canonicalized non-parent admitted context ranges."""
    repeated = (repeated_headers if repeated_headers is not None
                else (repeated_section_headers(evidence.canonical_passages or evidence.passages) if exclude_repeated_headers else frozenset()))
    break_index = _ledger_rows(ledger, evidence, repeated, canonical_withheld_order=canonical_withheld_order)
    order = break_index[0]
    texts = {passage.id: passage.text for passage in evidence.passages}
    out: dict[str, frozenset[int]] = {}
    for entry in entries:
        if entry.get("parent") is not None or len(entry.get("context", ())) < 2:
            continue
        ctx_units = canonical_context_units(
            [Unit(each["segment"], each["start"], each["end"]) for each in entry["context"]],
            order,
        )
        breaks = _context_breaks_in(ctx_units, break_index, texts)
        if breaks:
            out[entry["id"]] = breaks
    return out


def all_fragment_breaks(entries: Sequence[dict], ledger: Sequence[dict], evidence: Evidence,
                        *, exclude_repeated_headers: bool = False,
                        repeated_headers: frozenset[str] | None = None,
                        canonical_withheld_order: bool = False) -> dict[str, frozenset[int]]:
    repeated = (repeated_headers if repeated_headers is not None
                else (repeated_section_headers(evidence.canonical_passages or evidence.passages) if exclude_repeated_headers else frozenset()))
    break_index = _ledger_rows(ledger, evidence, repeated, canonical_withheld_order=canonical_withheld_order)
    out: dict[str, frozenset[int]] = {}
    for entry in entries:
        entry_units = [Unit(each["segment"], each["start"], each["end"]) for each in entry["ranges"]]
        breaks = _breaks_in(entry["id"], entry_units, break_index)
        if breaks:
            out[entry["id"]] = breaks
    return out


def fragment_breaks(entry_id: str, units: Sequence[Unit], ledger: Sequence[dict],
                    evidence: Evidence, *, exclude_repeated_headers: bool = False,
                    repeated_headers: frozenset[str] | None = None,
                    canonical_withheld_order: bool = False) -> frozenset[int]:
    """Indices `i >= 1` in `units` where non-furniture source owned elsewhere lies between `units[i - 1]`
    and `units[i]`, separating non-contiguous fragments joined onto one record."""
    if len(units) < 2:
        return frozenset()
    repeated = (repeated_headers if repeated_headers is not None
                else (repeated_section_headers(evidence.canonical_passages or evidence.passages) if exclude_repeated_headers else frozenset()))
    return _breaks_in(entry_id, units, _ledger_rows(ledger, evidence, repeated,
                                                    canonical_withheld_order=canonical_withheld_order))


def _names(label: str | None) -> bool:
    """Whether a printed label can name one record: it holds a letter or digit. A bare mark (a bullet, a dash) may be
    printed on every record, so it names none."""
    return label is not None and any(unicodedata.category(char)[0] in "LN" for char in label)


def _unread_after(last: Unit, evidence: Evidence) -> bool:
    """Whether nonblank withheld text follows `last` in reading order (page, then index): a record the last window
    says continues may continue there. A blank withheld segment, such as a skipped picture, has no text to continue
    it."""
    order = {passage.id: (passage.page, passage.index) for passage in (*evidence.passages, *evidence.withheld)}
    return any(order[unit.segment] > order[last.segment] for unit in units_of(evidence.withheld))


def _ledger(regions: list[list], units: list[Unit], entries: list[dict], evidence: Evidence,
            texts: dict[str, str], *, furniture: frozenset[str] = frozenset(),
            masked_ranges: Sequence[tuple[str, int, int, int, int]] = ()) -> dict:
    by_seg = _masked_by_segment(masked_ranges) if masked_ranges else {}
    ledger: list[dict] = []
    others: list[dict] = []
    begun: set[int] = set()  # an entry continued after other text owns several regions; its context is its first's
    ends = [region[2] for region in regions[1:]] + [(len(units), 0)] * bool(regions)
    for (kind, entry, (first, offset)), (last, stop) in zip(regions, ends, strict=True):
        owned = [piece for index in range(first, min(last, len(units) - 1) + 1)
                 for piece in (
                     split_unmasked(units[index].segment, texts[units[index].segment],
                                    offset if index == first else units[index].start,
                                    stop if index == last else units[index].end,
                                    by_seg.get(units[index].segment, ()))
                     if by_seg
                     else trimmed(units[index].segment, texts[units[index].segment],
                                  offset if index == first else units[index].start,
                                  stop if index == last else units[index].end)
                 )]
        if entry is not None:
            if entry not in begun:
                begun.add(entry)
                # Range dictionaries stay read-only; share them without sharing the growing prefix list.
                entries[entry]["context"] = others[-CONTEXT_UNITS:]
            entries[entry]["ranges"] += ranges_json(owned)
        elif kind in ("other", "context"):
            others += ranges_json(owned)
        for piece in owned:
            row = {"segment": piece.segment, "start": piece.start, "end": piece.end,
                   "disposition": "entry" if entry is not None else "other" if kind == "context" else kind,
                   "entry": entries[entry]["id"] if entry is not None else None}
            if kind == "context":
                row["shared_context"] = True
            if (ledger and {**ledger[-1], "start": 0, "end": 0} == {**row, "start": 0, "end": 0}
                    and not _has_mask_between(by_seg.get(piece.segment, ()), ledger[-1]["end"], piece.start)):
                ledger[-1]["end"] = piece.end  # the same region's next line of one segment: only White_Space between
            else:
                ledger.append(row)
    excluded = furniture | {each.id for each in evidence.passages if each.label in FURNITURE}
    ledger += [{**row, "disposition": "other", "entry": None}
               for row in ranges_json(units_of([each for each in evidence.passages if each.id in excluded],
                                               masked_ranges=masked_ranges))]
    ledger += [{"segment": unit.segment, "start": unit.start, "end": unit.end, "disposition": "withheld", "entry": None}
               for unit in units_of(evidence.withheld)]
    return {"entries": entries, "ledger": ledger}
