"""Read-only JSON tools over one pinned Evidence. Offsets count Unicode code points.

outline() maps the pinned passages to heading sections and page starts. grep(text, cursor=0, section=None)
searches normalized substrings, including overlapping ones, within the supplied section or the document. Results follow body
flows, then running furniture. read(segment, offset=0, cellCursor=0) pages through canonical text and
its visible cells. extract(first, last=first, prefix?, suffix?, cell?, start?, end?, segments?) selects segment IDs
and literal boundary strings. Optional start/end are absolute half-open offsets from grep. If combined with
a boundary string the offset must agree with the anchor. A single fragment remains exact. Multiple fragments use the same
printed-text convention as the linker; raw slices always preserve the original text. An explicit ordered
segments list selects just those pieces. Every skipped segment is named in excluded and remains readable.
For an unspaced continuation, grep and extract accept join="tight": no separator is inserted between blocks.
Extract with join="script" suppresses the inserted separator between characters of unspaced scripts.
Tight extraction preserves even whitespace and punctuation inside the fragments. To select a short exact
literal in one segment or cell use extract(first, text=...). An optional offset disambiguates a repetition.
"""
from array import array
from bisect import bisect_right
from collections import defaultdict
from functools import cached_property
from itertools import islice, pairwise

from kei_exp.kie.extract.contexts import FURNITURE, HEADINGS
from kei_exp.kie.extract.grounding import running_footer_copies
from kei_exp.kie.extract.locate import normalise, printed, unspaced

READ_SIZE = 1200
MATCHES = 16
CELLS = 64


def index(value):
    if type(value) is not int or value < 0:
        raise ValueError("expected a nonnegative integer")
    return value


def separator(join):
    if join is not None and join != "tight":
        raise ValueError('join must be "tight" or omitted')
    return "" if join == "tight" else "\n"


def span(segment, start, end):
    return {"segment": segment, "start": start, "end": end}


def boundary(text, anchor, requested, base, *, end=False):
    if anchor is not None and (not isinstance(anchor, str) or not anchor):
        raise ValueError("expected a nonempty literal boundary")
    if requested is not None:
        pos = index(requested) - base
        if not 0 <= pos <= len(text):
            raise ValueError("offset outside segment or cell")
        if anchor is not None:
            agrees = text.endswith(anchor, 0, pos) if end else text.startswith(anchor, pos)
            if not agrees:
                raise ValueError("literal boundary disagrees with offset")
        return pos
    if anchor is None:
        return len(text) if end else 0
    found = text.find(anchor)
    if found < 0 or text.find(anchor, found + 1) >= 0:
        raise ValueError("boundary is absent or ambiguous")
    return found + (len(anchor) if end else 0)


def search_index(raw):
    """Keep offsets only where normalization changes the translation back to canonical code points."""
    changes, starts, ends = array("Q"), array("q"), array("q")
    chunks, at, size = [], 0, 0
    while at < len(raw):
        stop = min(at + 32768, len(raw))
        # Splitting inside an alphanumeric run preserves graphemes, whitespace and hyphen joins at the seam.
        while stop < len(raw) and not (raw[stop - 1].isalnum() and raw[stop].isalnum()):
            stop += 1
        view = normalise(raw[at:stop])
        for i, (a, b) in enumerate(view.ranges, size):
            left, right = at + a - i, at + b - i
            if not changes or (left, right) != (starts[-1], ends[-1]):
                changes.append(i)
                starts.append(left)
                ends.append(right)
        chunks.append(view.text)
        size += len(view.text)
        at = stop

    def bounds(i):
        j = bisect_right(changes, i) - 1
        return i + starts[j], i + ends[j]

    return "".join(chunks), bounds


def repeated_header_parts(passages):
    """Repeated text on the same baseline as an adjacent labelled header, at the same place in the top margin."""
    placements = defaultdict(list)
    for i, p in enumerate(passages):
        if (p.label.lower() != "text" or p.status != "ok" or p.precision != "segment" or p.table or p.boxes_pt
                or not p.page_height_pt or not p.text.strip()):
            continue
        _, top, _, bottom = p.bbox_pt
        if not 0 <= top < bottom <= p.page_height_pt * 0.1:
            continue
        neighbours = passages[max(i - 1, 0):i] + passages[i + 1:i + 2]
        if any(q.page == p.page and q.label == "PageHeader" and q.status == "ok" and q.precision == "segment"
               and q.bbox_pt[1] <= top < bottom <= q.bbox_pt[3] for q in neighbours):
            place = (p.text.strip(), tuple(round(point) for point in p.bbox_pt), round(p.page_height_pt))
            placements[place].append(p)
    return {p.id for copies in placements.values() if len({c.page for c in copies}) >= 2 for p in copies}


class SourceTools:
    def __init__(self, evidence):
        self.passages = evidence.passages
        self._indexes = {}
        self.positions = {p.id: i for i, p in enumerate(self.passages)}
        self.inferred = running_footer_copies(self.passages) | repeated_header_parts(self.passages)
        self.furniture = {p.id for p in self.passages if p.label in FURNITURE} | self.inferred
        self.inferred_positions = sorted(self.positions[segment] for segment in self.inferred)
        doubtful = set()
        for issue in evidence.order_issues:
            segment = issue.partition(" ")[0]
            if segment not in self.positions:
                doubtful.update(p.page for p in self.passages)
                break
            doubtful.add(self.passages[self.positions[segment]].page)
        withheld = sorted((p.page, p.index) for p in evidence.withheld)
        # A boundary before an index blocks cross-segment selection and search, even across ignored furniture.
        self.breaks = set()
        for i, (a, b) in enumerate(pairwise(self.passages), start=1):
            at = bisect_right(withheld, (a.page, a.index))
            if (not 0 <= b.page - a.page <= 1 or a.page in doubtful or b.page in doubtful
                    or at < len(withheld) and withheld[at] < (b.page, b.index)):
                self.breaks.add(i)

    def call(self, request):
        try:
            if not isinstance(request, dict):
                raise ValueError("expected an operation object")
            op = {"outline": self.outline, "grep": self.grep, "read": self.read, "extract": self.extract}[request["op"]]
            return op(**{k: v for k, v in request.items() if k != "op"})
        except (KeyError, ValueError, TypeError) as error:
            return {"error": str(error)}

    @cached_property
    def _sections(self):
        """A heading, or the first body block following a gap, through the last body block before the next."""
        sections = {}
        first = previous_page = None
        for i, p in enumerate(self.passages):
            if i in self.breaks or p.status != "ok":
                first = None
            if p.status != "ok" or p.id in self.furniture:
                continue
            if first is None or p.label in HEADINGS or p.page > previous_page + 1:
                first = i
            sections[self.passages[first].id] = first, i + 1
            previous_page = p.page
        return sections

    @cached_property
    def _landmarks(self):
        landmarks = []
        for section, (first, stop) in self._sections.items():
            previous_page = None
            for i in range(first, stop):
                p = self.passages[i]
                if p.id not in self.furniture and p.status == "ok" and p.page != previous_page:
                    landmarks.append((p, section))
                    previous_page = p.page
        return landmarks

    def outline(self, cursor=0):
        """Page starts and heading sections with inclusive canonical bounds, in reading order."""
        start = index(cursor)
        if start > len(self._landmarks):
            raise ValueError("cursor exceeds outline")
        stop = start + MATCHES
        entries = []
        for p, section in self._landmarks[start:stop]:
            first, after = self._sections[section]
            last = self.passages[after - 1]
            entries.append({"segment": p.id, "page": p.page, "label": p.label,
                            "section": section, "firstPage": self.passages[first].page,
                            "lastSegment": last.id, "lastPage": last.page,
                            **({"title": p.text[:96]} if p.label in HEADINGS else {})})
        return {"entries": entries, "nextCursor": stop if stop < len(self._landmarks) else None}

    def read(self, segment, offset=0, cellCursor=0, normalized=False):
        pos = self.positions[segment]
        p = self.passages[pos]
        start, item = index(offset), index(cellCursor)
        if type(normalized) is not bool:
            raise ValueError("normalized must be a boolean")
        if start > len(p.text):
            raise ValueError("offset exceeds segment")
        end = min(start + READ_SIZE, len(p.text))
        cells = [c for c in p.table.cells if
                 (c.start < end and start < c.end or c.start == c.end and start <= c.start <= end)] if p.table else []
        if item > len(cells):
            raise ValueError("cell cursor exceeds window")
        raw = p.text[start:end]
        return {"segment": p.id, "page": p.page, "label": p.label, "start": start, "end": end,
                "text": raw, **({"normalizedText": normalise(raw).text} if normalized else {}),
                "nextOffset": end if end < len(p.text) else None,
                "nextSegment": self.passages[pos + 1].id if pos + 1 < len(self.passages) else None,
                "runningFurniture": p.id in self.furniture, "inferredFurniture": p.id in self.inferred,
                **({"table": {"rows": p.table.rows, "columns": p.table.columns, "producer": p.table.producer}}
                   if p.table else {}),
                "cells": [{"id": c.cell_id, "row": c.row, "column": c.column, "start": c.start, "end": c.end,
                           **({"rowspan": c.rowspan} if c.rowspan != 1 else {}),
                           **({"colspan": c.colspan} if c.colspan != 1 else {}),
                           **({"role": c.role} if c.role else {})}
                          for c in cells[item:item + CELLS]],
                "nextCellCursor": item + CELLS if item + CELLS < len(cells) else None}

    def _flows(self, inferred, first, stop):
        flow = []
        furniture = []
        for i in range(first, stop):
            p = self.passages[i]
            if i in self.breaks or p.status != "ok" or p.table or p.label == "Table":
                if flow:
                    yield flow
                    flow = []
            if p.status != "ok":
                continue
            if p.label in FURNITURE or inferred and p.id in self.inferred:
                if not inferred:
                    furniture.append([(p, 0, p.text)])
            elif p.table:
                at = 0
                for c in sorted(p.table.cells, key=lambda cell: (cell.start, cell.end)):
                    if c.start < at or c.end > len(p.text) or p.text[c.start:c.end] != c.text:
                        raise ValueError("cell disagrees with source")
                    if at < c.start:
                        yield [(p, at, p.text[at:c.start])]
                    yield [(p, c.start, c.text)]
                    at = c.end
                if at < len(p.text):
                    yield [(p, at, p.text[at:])]
            elif p.label == "Table":
                yield [(p, 0, p.text)]
            else:
                if flow and p.page - flow[-1][0].page > 1:
                    yield flow
                    flow = []
                flow.append((p, 0, p.text))
        if flow:
            yield flow
        yield from furniture

    def _matches(self, needle, glue, bounds, inferred=False):
        for number, flow in enumerate(self._flows(inferred, *bounds)):
            key = bounds, inferred, glue, number
            if key not in self._indexes:
                raw = glue.join(part for _, _, part in flow)
                starts, at = [], 0
                for _, _, part in flow:
                    starts.append(at)
                    at += len(part) + len(glue)
                self._indexes[key] = raw, starts, *search_index(raw)
            raw, starts, folded, offsets = self._indexes[key]
            hit = folded.find(needle)
            while hit >= 0:
                stop = hit + len(needle)
                left, right = offsets(hit), offsets(stop - 1)
                # A normalized code point may expand, e.g. a ligature. Return only complete source characters.
                if ((hit == 0 or offsets(hit - 1) != left) and (stop == len(folded) or offsets(stop) != right)):
                    low, high = left[0], right[1]
                    spans = []
                    for j in range(bisect_right(starts, low) - 1, bisect_right(starts, high - 1)):
                        p, offset, part = flow[j]
                        a, b = max(0, low - starts[j]), min(len(part), high - starts[j])
                        if a < b:
                            spans.append(span(p.id, offset + a, offset + b))
                    if not inferred or self._bridges_inferred(spans):
                        yield {"spans": spans, "preview": raw[max(0, low - 48):min(high + 48, low + 160)]}
                hit = folded.find(needle, hit + 1)

    def _bridges_inferred(self, spans):
        if len(spans) < 2:
            return False
        at = bisect_right(self.inferred_positions, self.positions[spans[0]["segment"]])
        return at < len(self.inferred_positions) and self.inferred_positions[at] < self.positions[spans[-1]["segment"]]

    def grep(self, text, cursor=0, join=None, section=None):
        start, glue = index(cursor), separator(join)
        bounds = (0, len(self.passages)) if section is None else self._sections[section]
        if not isinstance(text, str) or not text.strip():
            raise ValueError("expected nonempty search text")
        needle = normalise(text).text
        if not needle.strip():
            raise ValueError("search text has no searchable characters")
        def matches():
            yield from self._matches(needle, glue, bounds)
            if self.inferred:
                yield from self._matches(needle, glue, bounds, inferred=True)

        found = list(islice(matches(), start, start + MATCHES + 1))
        return {"matches": found[:MATCHES], "nextCursor": start + MATCHES if len(found) > MATCHES else None}

    def _context(self, fragment, offset, step, cell):
        p, base, part = fragment
        low, high = base, base + len(part)
        if p.table and cell is None:  # a caption or other non-cell fragment
            low = max((c.end for c in p.table.cells if c.end <= offset), default=low)
            high = min((c.start for c in p.table.cells if c.start >= offset), default=high)
        text = p.text[low:offset] if step < 0 else p.text[offset:high]
        pos, origin_page = self.positions[p.id], p.page
        while not text.strip():
            following = pos + step
            if (p.table or p.label == "Table" or not 0 <= following < len(self.passages)
                    or max(pos, following) in self.breaks):
                return None
            pos, p = following, self.passages[following]
            if abs(p.page - origin_page) > 1 or p.status != "ok" or p.table or p.label == "Table":
                return None
            text = "" if p.id in self.furniture else p.text
        return {"segment": p.id, "text": text.rstrip()[-90:] if step < 0 else text.lstrip()[:90]}

    def extract(self, first, last=None, prefix=None, suffix=None, cell=None, start=None, end=None, segments=None,
                join=None, text=None):
        glue = separator(None if join == "script" else join)
        explicit = None
        if segments is not None:
            if not isinstance(segments, list) or not segments:
                raise ValueError("expected an ordered, nonempty segment list")
            order = [self.positions[s] for s in segments]
            if segments[0] != first or (last is not None and segments[-1] != last) or order != sorted(set(order)):
                raise ValueError("explicit segments must be ordered and agree with the endpoints")
            last, explicit = segments[-1], set(segments)
        low, high = self.positions[first], self.positions[first if last is None else last]
        if text is not None:
            if not isinstance(text, str) or not text or low != high or prefix is not None or suffix is not None:
                raise ValueError("use text alone in one segment or cell, with optional offsets")
            prefix = suffix = text
            if start is not None:
                expected_end = index(start) + len(text)
                if end is not None and index(end) != expected_end:
                    raise ValueError("literal length disagrees with offsets")
                end = expected_end
            elif end is not None:
                start = index(end) - len(text)
        if high < low or any(i in self.breaks for i in range(low + 1, high + 1)):
            raise ValueError("range crosses missing or uncertain reading order")
        if explicit is None and low != high and (first in self.furniture or last in self.furniture):
            raise ValueError("select running furniture separately")
        passages = self.passages[low:high + 1]
        if any(p.status != "ok" for p in passages):
            raise ValueError("range crosses unreadable text")
        if explicit is None:
            excluded = {p.id for p in passages if low != high and p.id in self.furniture}
        else:
            excluded = {p.id for p in passages if p.id not in explicit}
        selected = [(p, 0, p.text) for p in passages if p.id not in excluded]
        if explicit is None and any(b[0].page - a[0].page > 1 for a, b in pairwise(selected)):
            raise ValueError("implicit selection skips a whole intervening page")
        if cell is not None:
            p = passages[0]
            if low != high or not p.table:
                raise ValueError("a cell must belong to one table")
            cells = [c for c in p.table.cells if c.cell_id == cell]
            if len(cells) != 1:
                raise ValueError("unknown or ambiguous cell")
            c = cells[0]
            if p.text[c.start:c.end] != c.text:
                raise ValueError("cell disagrees with source")
            selected = [(p, c.start, c.text)]
        elif any(p.table or p.label == "Table" for p in passages):
            if text is not None and start is None:
                start = boundary(passages[0].text, text, None, 0)
                end = start + len(text)
            if low != high or start is None or end is None:
                raise ValueError("select a canonical cell or the exact text or offsets of a non-cell table fragment")
            table = passages[0].table
            if table and any(index(start) < c.end and c.start < index(end) for c in table.cells):
                raise ValueError("range overlaps a table cell; name that cell explicitly")
        spans, raw = [], []
        for i, (p, offset, text) in enumerate(selected):
            a = boundary(text, prefix, start, offset) if i == 0 else 0
            b = boundary(text, suffix, end, offset, end=True) if i == len(selected) - 1 else len(text)
            if (a >= b or i == 0 and prefix and a + len(prefix) > b
                    or i == len(selected) - 1 and suffix and b - len(suffix) < a):
                raise ValueError("empty, reversed or incomplete boundaries")
            spans.append(span(p.id, offset + a, offset + b))
            raw.append(text[a:b])
        if join == "script" and len(raw) > 1:
            value = printed(raw[0] + "".join(("" if unspaced(a[-1]) and unspaced(b[0]) else "\n") + b
                                             for a, b in pairwise(raw)))
        else:
            value = glue.join(raw)
            if glue and len(raw) > 1:
                value = printed(value)
        return {"value": value, "raw": raw, "spans": spans,
                "excluded": [p.id for p in passages if p.id in excluded],
                "before": self._context(selected[0], spans[0]["start"], -1, cell),
                "after": self._context(selected[-1], spans[-1]["end"], 1, cell)}

    def _citation_scopes(self, citation):
        """Yield (passage, base_abs, text, cell_or_None) exact search scopes for one validated citation."""
        table_passage = citation.get("table_passage")
        if table_passage is not None:
            if table_passage.status != "ok":
                raise ValueError("cited table is unreadable")
            if table_passage.table is None:
                yield table_passage, 0, table_passage.text, None
                return
            at = 0
            for cell in sorted(table_passage.table.cells, key=lambda c: (c.start, c.end)):
                if cell.start < at or cell.end > len(table_passage.text) or table_passage.text[cell.start:cell.end] != cell.text:
                    raise ValueError("cell disagrees with source")
                if at < cell.start:
                    yield table_passage, at, table_passage.text[at:cell.start], None
                yield table_passage, cell.start, cell.text, cell
                at = cell.end
            if at < len(table_passage.text):
                yield table_passage, at, table_passage.text[at:], None
            return
        cell = citation.get("cell")
        if cell is not None:
            sp = citation["spans"][0]
            passage = self.passages[self.positions[sp["segment"]]]
            yield passage, sp["start"], cell.text[sp["start"] - cell.start:sp["end"] - cell.start], cell
            return
        for sp in citation["spans"]:
            passage = self.passages[self.positions[sp["segment"]]]
            yield passage, sp["start"], passage.text[sp["start"]:sp["end"]], None

    def resolve_exact(self, literal, citations):
        """Locate one unique exact verbatim substring across validated citations, returning (extracted, cell_or_None)."""
        if not isinstance(literal, str) or not literal:
            raise ValueError("verbatim-string literal must be non-empty")
        candidates = {}

        def record(extracted, cell):
            key = (tuple((s["segment"], s["start"], s["end"]) for s in extracted["spans"]), cell.cell_id if cell else None)
            candidates[key] = (extracted, cell)

        for citation in citations:
            for passage, base_abs, scope_text, cell in self._citation_scopes(citation):
                pos = scope_text.find(literal)
                while pos >= 0:
                    abs_start = base_abs + pos
                    abs_end = abs_start + len(literal)
                    extracted = self.extract(
                        passage.id,
                        passage.id,
                        cell=cell.cell_id if cell is not None else None,
                        start=abs_start,
                        end=abs_end,
                        join="tight",
                    )
                    record(extracted, cell)
                    pos = scope_text.find(literal, pos + 1)

        if "\n" in literal:
            span_lists = [
                c["spans"] for c in citations
                if c.get("table_passage") is None and c.get("cell") is None and len(c["spans"]) > 1
            ]
            if len(citations) > 1 and all(c.get("table_passage") is None and c.get("cell") is None for c in citations):
                combined = [sp for c in citations for sp in c["spans"]]
                if len(combined) > 1:
                    span_lists.append(combined)
            for spans in span_lists:
                pieces, offsets, cursor = [], [], 0
                for sp in spans:
                    piece = self.passages[self.positions[sp["segment"]]].text[sp["start"]:sp["end"]]
                    offsets.append((cursor, cursor + len(piece), sp))
                    pieces.append(piece)
                    cursor += len(piece) + 1
                joined = "\n".join(pieces)
                pos = joined.find(literal)
                while pos >= 0:
                    end_idx = pos + len(literal)
                    first_entry = next((e for e in offsets if e[0] <= pos < e[1]), None)
                    last_entry = next((e for e in offsets if e[0] < end_idx <= e[1]), None)
                    if first_entry is not None and last_entry is not None:
                        first_span, last_span = first_entry[2], last_entry[2]
                        try:
                            extracted = self.extract(
                                first_span["segment"],
                                last_span["segment"],
                                start=first_span["start"] + (pos - first_entry[0]),
                                end=last_span["start"] + (end_idx - last_entry[0]),
                                join="tight",
                            )
                        except ValueError:
                            extracted = None
                        if extracted is not None and "\n".join(extracted["raw"]) == literal:
                            record(extracted, None)
                    pos = joined.find(literal, pos + 1)

        if not candidates:
            raise ValueError(
                f"verbatim-string value {literal!r} not found verbatim in cited source(s) — "
                "copy the exact substring from the block or pass a @N / @N..M pointer."
            )
        if len(candidates) > 1:
            cell_ids = sorted({cell.cell_id for _, cell in candidates.values() if cell is not None})
            if cell_ids:
                raise ValueError(
                    f"verbatim-string value {literal!r} is ambiguous across multiple table cells ({', '.join(cell_ids[:4])}) — "
                    "disambiguate with an explicit cell pointer like @N/r{row}_c{col}."
                )
            raise ValueError(
                f"verbatim-string value {literal!r} appears multiple times in cited source(s) — "
                "disambiguate with @N|prefix|suffix or @N[start:end]."
            )
        return next(iter(candidates.values()))
