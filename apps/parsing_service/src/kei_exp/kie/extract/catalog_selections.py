"""Verbatim fields selected inside a Catalog window, with offsets in the original canonical passages."""
from __future__ import annotations

from bisect import bisect_left, bisect_right
from functools import cache
from itertools import accumulate
import re

from kei_exp.kie.blocks import Span
from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT, POINTER, archive_fields, select_pointer


READ = """For a verbatim-string whose reply has only a quote property, select printed text by its address.
Return {"quote":"@17"} for one whole canonical block, {"quote":"@17..22"} for continuous blocks,
or add |short exact text, or |unique first words|unique last words, for part of a block or range.
For a table cell use @17/r2_c1, optionally with the same exact boundaries. A list item's value continuing
in the aligned cell on the next page can select @17/r2_c1..18/r0_c1. For a repeated substring use absolute
half-open Unicode offsets in one block or cell, e.g. @17/r2_c1[120:133]. Each text anchor is at most 96 characters.
Addresses are metadata. Select only text shown for this record and field. Use null when the source does not supply the value.
Keep the other fields in their indicated types with their source quotes."""
CELL = re.compile(r"@(\d+)/(r\d+_c\d+)(?:\.\.@?(\d+)/(r\d+_c\d+))?\Z")
OFFSETS = re.compile(r"(.+)\[(\d+):(\d+)\]\Z")


def fields(nodes):
    return {tuple(step for step in path if isinstance(step, str)) for path in archive_fields(nodes)}


def apply_schema(spec, paths):
    for path in paths:
        leaf = spec
        for name in path:
            leaf = leaf.get("items", leaf)["properties"][name]
        leaf = leaf.get("items", leaf)
        del leaf["properties"]["value"]
        leaf["required"] = ["quote"]


def source_labels(tools):
    """Build the interval index for each table once per run, including overlapping cell ranges."""
    @cache
    def cell_ranges(segment):
        passage = tools.passages[tools.positions[segment]]
        cells = sorted(passage.table.cells, key=lambda c: c.start) if passage.table else []
        return cells, [c.start for c in cells], list(accumulate((c.end for c in cells), max))

    def label(unit):
        cells, starts, ends = cell_ranges(unit.segment)
        overlaps = cells[bisect_right(ends, unit.start):bisect_left(starts, unit.end)]
        names = ",".join(c.cell_id for c in overlaps if c.end > unit.start)
        at = f"@{tools.positions[unit.segment] + 1} [{unit.start}:{unit.end}]"
        return at + (" cells " + names if names else "")
    return label


def covers(spans, units, tools):
    for span in spans:
        text = tools.passages[tools.positions[span.segment_id]].text
        parts = [u for u in units if u.segment == span.segment_id and u.start < span.end and span.start < u.end]
        if not parts:
            return False
        cursor = span.start
        for unit in sorted(parts, key=lambda u: u.start):
            if cursor < unit.start and text[cursor:unit.start].strip():
                return False
            cursor = max(cursor, unit.end)
        if cursor < span.end and text[cursor:span.end].strip():
            return False
    return True


def select(pointer, tools, window, *, allow_heading, allow_table_continuation):
    if not isinstance(pointer, str):
        raise ValueError("expected a source address")
    address, separator, bounds = pointer.partition("|")
    if any(len(part) > ANCHOR_LIMIT for part in bounds.split("|", 1)):
        raise ValueError("use short boundary anchors for a verbatim field")
    offsets = OFFSETS.fullmatch(address)
    if offsets:
        address = offsets[1]
    cell = CELL.fullmatch(address)
    match = cell or POINTER.fullmatch(address)
    if not match:
        raise ValueError("invalid source address")
    first = int(match[1])
    last = int((cell[3] if cell else match[2]) or first)
    owned = (*window.before, *window.primary, *window.after)
    offered = {tools.positions[u.segment] + 1 for u in (*owned, *(window.heading if allow_heading else ()))}
    if first not in offered or last not in offered or first > last:
        raise ValueError("address outside offered record window")
    if any(n not in offered and tools.passages[n - 1].id not in tools.furniture for n in range(first + 1, last)):
        raise ValueError("selection crosses a block outside the window")
    start = tools.passages[first - 1]
    if offsets:
        if first != last or (cell and cell[3]) or separator:
            raise ValueError("offsets select one block or cell")
        selection = tools.extract(start.id, cell=cell[2] if cell else None, start=int(offsets[2]), end=int(offsets[3]))
    elif cell and cell[3]:
        if (not allow_table_continuation or first >= last or any(first <= cut < last for cut in tools.breaks)
                or any(tools.passages[n - 1].id not in tools.furniture for n in range(first + 1, last))):
            raise ValueError("no continuous table item at this selection")
        prefix, middle, suffix = bounds.partition("|")
        if separator and not middle:
            raise ValueError("select both boundaries of the table continuation")
        initial = tools.extract(start.id, cell=cell[2], prefix=prefix if separator else None)
        final = tools.extract(tools.passages[last - 1].id, cell=cell[4], suffix=suffix if separator else None)
        selection = {"spans": initial["spans"] + final["spans"], "raw": initial["raw"] + final["raw"]}
    elif cell:
        opts = {"cell": cell[2]}
        if separator:
            target = next((c for c in start.table.cells if c.cell_id == cell[2]), None) if start.table else None
            if target is None:
                raise ValueError("unknown cell")
            if bounds in target.text or "|" not in bounds:
                opts["text"] = bounds
            else:
                opts["prefix"], _, opts["suffix"] = bounds.partition("|")
        selection = tools.extract(start.id, **opts)
    else:
        selection = select_pointer(pointer, tools, (), raw=True)
    spans = [Span(segment_id=s["segment"], start=s["start"], end=s["end"]) for s in selection["spans"]]
    record = covers(spans, owned, tools)
    if not record and not (allow_heading and covers(spans, window.heading, tools)):
        raise ValueError("selection contains text outside the record or its admitted context")
    value = "\n".join(selection["raw"])
    if not value.strip():
        raise ValueError("selection contains only whitespace")
    return value, spans, record
