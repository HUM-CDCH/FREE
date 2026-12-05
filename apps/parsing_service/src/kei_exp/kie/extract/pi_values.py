"""Schema indexing, anchor-only materialization, distinct-row checks, and assembly for Pi Article."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, replace
from decimal import Decimal
import math
import re
from typing import Any

from kei_exp.kie.blocks import Span
from kei_exp.kie.extract import calculation
from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.grounding import parse_number_readings, parse_supported_date
from kei_exp.kie.extract.locate import SIGNS, BlockText, _bounded, _whole_number, forms, locate, normalise
from kei_exp.kie.extract.schema import EvidencePolicy, Node, Schema, evidence_policy, typed
from kei_exp.kie.extract.source_batch import source_link
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.extract.stages import Link
from kei_exp.kie.passages import Evidence

_MAX_SAFE_INT = 2**53 - 1


@dataclass(frozen=True)
class Target:
    schema_path: tuple[str, ...]
    name_path: tuple[str, ...]
    top_node: Node
    leaf_node: Node
    array_depths: tuple[int, ...]
    policy: EvidencePolicy


class SchemaIndex:
    """Validates a document-scoped Article schema and resolves schema-ID/index paths."""

    def __init__(self, schema: Schema):
        if schema.record_scope != "document":
            raise ValueError("Pi Article requires document Record Scope")
        self.schema, self.nodes, self.by_id_path = schema, {}, {}
        self.filename_ids = {node.id for node in schema.filename_nodes}
        self._collect(schema.nodes, None, (), (), ())

    def _collect(self, nodes: list[Node], top: Node | None, sp: tuple[str, ...], np: tuple[str, ...], ad: tuple[int, ...]) -> None:
        if len({node.id for node in nodes}) != len(nodes):
            raise ValueError("Pi Article requires unique field IDs")
        for node in nodes:
            if top is None and node.id in self.filename_ids:
                continue
            root, path, names = top or node, (*sp, node.id), (*np, node.name)
            self.nodes[path] = node
            depths = (*ad, len(path) - 1) if node.type == "array" else ad
            if node.children is not None:
                self._collect(node.children, root, path, names, depths)
            else:
                leaf = node.model_copy(update={"type": node.item_type, "item_type": None}) if node.item_type else node
                self.by_id_path[path] = Target(path, names, root, leaf, depths, evidence_policy(self.schema.nodes, names))

    def resolve_path(self, path) -> tuple[tuple[str, ...], tuple[int, ...]]:
        if not isinstance(path, (list, tuple)) or not path:
            raise ValueError("a nonempty schema path is required")
        schema_path, occurrences, needs_index = [], [], False
        for step in path:
            if needs_index:
                if type(step) is not int or step < 0:
                    raise ValueError("array paths require nonnegative integer positions")
                occurrences.append(step)
                needs_index = False
            else:
                if type(step) is not str:
                    raise ValueError("paths address schema fields by ID")
                schema_path.append(step)
                node = self.nodes.get(tuple(schema_path))
                if node is None:
                    raise ValueError("proposal does not fit its schema field")
                needs_index = node.type == "array"
        return tuple(schema_path), tuple(occurrences)

    def resolve_target(self, path) -> tuple[Target, tuple[int, ...]]:
        schema_path, occurrences = self.resolve_path(path)
        target = self.by_id_path.get(schema_path)
        if target is None or len(occurrences) != len(target.array_depths):
            raise ValueError("proposal path must address one scalar occurrence")
        return target, occurrences


def _to_json_number(decimal_value: Decimal, kind: str) -> int | float:
    if decimal_value == decimal_value.to_integral_value() and abs(int(decimal_value)) <= _MAX_SAFE_INT:
        return int(decimal_value)
    if kind == "integer":
        raise ValueError("selected number is not a safe integer")
    number = float(decimal_value)
    if not math.isfinite(number):
        raise ValueError("selected number is not finite")
    return number


def materialize_from_span(leaf_node: Node, selected: dict, evidence: Evidence, cell: Any, explicit_value: Any) -> tuple[Any, bool]:
    """Materialize or verify a typed scalar value from a canonical span selection."""
    raw, span = "\n".join(selected["raw"]), selected["spans"][0]
    text, base = (cell.text, cell.start) if cell is not None else (evidence.by_id(span["segment"]).text, 0)
    start, end = span["start"] - base, span["end"] - base
    whole, kind = len(selected["spans"]) == 1 and _bounded(text, start, end), leaf_node.type
    if explicit_value is not None and not typed(explicit_value, leaf_node):
        raise ValueError("proposal does not fit its schema field")
    if kind in {"verbatim-string", "string"} and leaf_node.allowed_values is None:
        if not typed(raw, leaf_node):
            raise ValueError("selected text is empty")
        if explicit_value is None or explicit_value == raw:
            return raw, True
        if kind == "verbatim-string":
            raise ValueError("verbatim-string requires anchor alone without a differing value")
        return explicit_value, normalise(raw).text == normalise(explicit_value).text
    if kind == "string" and leaf_node.allowed_values is not None:
        normalized = normalise(raw).text
        matches = [raw] if raw in leaf_node.allowed_values else [c for c in leaf_node.allowed_values if normalise(c).text == normalized]
        if explicit_value is not None:
            return explicit_value, matches == [explicit_value]
        if len(matches) == 1:
            return matches[0], True
        raise ValueError("selection does not uniquely match an allowedValues choice; pass value explicitly with anchor")
    if kind in {"integer", "number"}:
        readings, unambiguous = parse_number_readings(raw)
        intact = _whole_number(text, start, end, raw.startswith(tuple(SIGNS + "+")))
        if not whole or not intact:
            unit_suffix = (len(selected["spans"]) == 1 and text[end:end + 1].isalpha()
                           and not re.match(r"[eE][+\-−]?\d", text[end:]) and _bounded(text[:end], start, end))
            if intact and unit_suffix and explicit_value is None and unambiguous:
                return _to_json_number(next(iter(readings)), kind), False
            if explicit_value is not None and intact and unit_suffix and Decimal(repr(explicit_value)) in readings:
                return explicit_value, False
            raise ValueError("the selection is a fragment of a printed value")
        if explicit_value is not None:
            if readings and Decimal(repr(explicit_value)) not in readings:
                raise ValueError("proposed value differs from its canonical text")
            return explicit_value, unambiguous and not calculation.scaled_or_parenthesized(text, start, end)
        if not readings or not unambiguous:
            raise ValueError("selected number is invalid or ambiguous; pass value explicitly with anchor")
        (reading,) = readings
        value = _to_json_number(reading, kind)
        return value, Decimal(repr(value)) == reading and not calculation.scaled_or_parenthesized(text, start, end)
    if kind in {"boolean", "date"}:
        parsed = (parse_supported_date(raw) if kind == "date" else {"true": True, "false": False}.get(raw.casefold())) if whole else None
        if parsed is None:
            if explicit_value is not None:
                return explicit_value, False
            raise ValueError("selected value cannot be unambiguously normalized; pass value explicitly with anchor")
        if explicit_value is not None and explicit_value != parsed:
            raise ValueError("proposed value differs from its canonical text")
        return parsed, True
    raise ValueError("proposal does not fit its schema field")


def evaluate_operands(leaf_node: Node, left_sel: dict, right_sel: dict, evidence: Evidence) -> tuple[int | float, list[dict]]:
    operands = []
    for selected in (left_sel, right_sel):
        if len(selected["spans"]) != 1:
            raise ValueError("operand must be a single contiguous numeric span")
        span = selected["spans"][0]
        passage = evidence.by_id(span["segment"])
        cell = next(c for c in passage.table.cells if c.cell_id == selected["cell"]) if selected.get("cell") is not None else None
        text, base = (cell.text, cell.start) if cell is not None else (passage.text, 0)
        operands.append((span, calculation.operand_value(text, span["start"] - base, span["end"] - base, allow_grouped=True)))
    if operands[0][0] == operands[1][0]:
        raise ValueError("the operands repeat the same printing")
    return calculation.evaluate(leaf_node.calculation, operands, leaf_node.type), [span for span, _ in operands]


def build_span_link(name_path: tuple[str | int, ...], selected: dict, source_tools: SourceTools, cell: Any, *, verbatim: bool, value: Any) -> dict:
    raw = "\n".join(selected["raw"])
    literal = raw == (str(value).lower() if isinstance(value, bool) else str(value))
    link = source_link(name_path, {**selected, "value": raw, "cell": cell}, source_tools, raw=True,
                       allow_table_fragment=True, contextual=not verbatim or (not literal and len(selected["spans"]) > 1))
    return link_json(replace(link, verbatim=link.verbatim and literal))


def build_derived_link(name_path: tuple[str | int, ...], context_spans: list[dict], evidence: Evidence) -> dict:
    primary = evidence.by_id(context_spans[0]["segment"])
    return link_json(Link(("records", 0, *name_path), primary.id, primary.page, primary.bbox_pt, False, "model", precision=primary.precision, context=tuple(context_spans)))


def _spans(evidence: Evidence, ref: dict) -> tuple[tuple[str, int, int], ...]:
    out = []
    for s in ref["spans"]:
        seg, a, b, text = s["segment"], s["start"], s["end"], evidence.by_id(s["segment"]).text
        while a < b and text[a].isspace():
            a += 1
        while b > a and text[b - 1].isspace():
            b -= 1
        if a < b:
            out.append((seg, a, b))
    return tuple(out)


def _intersect(left, right) -> bool:
    return any(s == t and a < d and c < b for s, a, b in left for t, c, d in right)


def _cell(evidence: Evidence, ref: dict | None):
    if not ref or len(ref["spans"]) != 1:
        return None
    span, passage = ref["spans"][0], evidence.by_id(ref["spans"][0]["segment"])
    return next((c for c in passage.table.cells if c.start <= span["start"] and span["end"] <= c.end), None) if passage.table else None


def _table_rows(evidence: Evidence, shared: dict, left: dict, right: dict) -> bool:
    header = _cell(evidence, shared)
    if not header or not left or not right or any(len(r["spans"]) != 1 or r["spans"][0]["segment"] != shared["spans"][0]["segment"] for r in (left, right)):
        return False
    rows = [_cell(evidence, r) for r in (left, right)]
    if any(not c or c.role == "row_section" for c in rows):
        return False
    first, last = sorted(rows, key=lambda c: c.row)
    if first.row + first.rowspan <= last.row:
        return all(c.role != "column_header" for c in rows) and (
            header.role in {"column_header", "row_section"} and header.row < first.row or header.row <= first.row and last.row < header.row + header.rowspan)
    first, last = sorted(rows, key=lambda c: c.column)
    return (first.row == last.row and first.column + first.colspan <= last.column
            and (header.column <= first.column and last.column + last.colspan <= header.column + header.colspan
                 or header.role == "row_header" and header.column + header.colspan <= first.column and header.row <= first.row < header.row + header.rowspan))


def _whole_span(evidence: Evidence, spans: tuple[tuple[str, int, int], ...], value: Any, literal: bool = False) -> bool:
    if type(value) in (int, float) and literal:
        return True
    opening, closing = evidence.by_id(spans[0][0]).text, evidence.by_id(spans[-1][0]).text
    return _bounded(opening, spans[0][1], len(opening)) and _bounded(closing, 0, spans[-1][2])


def _printing(evidence: Evidence, claim: dict, cache: dict) -> tuple[tuple[tuple[str, int, int], ...], bool]:
    cid = claim["id"]
    if cid not in cache:
        spans, literal = _spans(evidence, claim["sourceRef"]), False
        if claim.get("anchor") and spans:
            block = BlockText.of([(seg, evidence.by_id(seg).text, Span(segment_id=seg, start=a, end=b)) for seg, a, b in spans])
            forms_of_value = forms(claim["value"])
            if block.text in forms_of_value:
                literal = True
            else:
                found = {tuple((s.segment_id, s.start, s.end) for s in match)
                         for form in forms_of_value for match in locate(block, form, numeric=type(claim["value"]) in (int, float))}
                if len(found) == 1:
                    spans, literal = found.pop(), True
        cache[cid] = (spans, literal)
    return cache[cid]


def _ambiguous_single_token(evidence: Evidence, span: tuple[str, int, int], left: dict, right: dict) -> bool:
    segment, start, end = span
    text = evidence.by_id(segment).text
    while start < end and text[start].isspace():
        start += 1
    while end > start and text[end - 1].isspace():
        end -= 1
    if start >= end:
        return False
    token, values = text[start:end], (left["value"], right["value"])
    if all(type(v) in (int, float) for v in values):
        readings, _ = parse_number_readings(token)
        return all(Decimal(repr(v)) in readings for v in values)
    dates = [parse_supported_date(v) if isinstance(v, str) else None for v in values]
    if all(dates):
        parts = token.replace("/", "-").replace(".", "-").split("-")
        if len(parts) == 3 and all(0 < len(x) <= 4 and x.isascii() and x.isdigit() for x in parts):
            printed = sorted(int(part) for part in parts)
            return all(printed == sorted(map(int, d.split("-")))
                       or d[2:4] in parts and printed == sorted(map(int, d[2:].split("-")))
                       for d in dates)
    return False


def _same_printing(evidence: Evidence, left: dict, right: dict, cache: dict) -> bool:
    if not any(a["segment"] == b["segment"] and a["start"] < b["end"] and b["start"] < a["end"]
               for a in left["sourceRef"]["spans"] for b in right["sourceRef"]["spans"]):
        return False
    a, a_literal = _printing(evidence, left, cache)
    b, b_literal = _printing(evidence, right, cache)
    equal_values = scalar_key(left["value"]) == scalar_key(right["value"])
    if a == b and a:
        if equal_values or (a_literal and b_literal):
            return True
        if len(a) == 1 and left.get("anchor") and right.get("anchor"):
            return _ambiguous_single_token(evidence, a[0], left, right)
        return False
    if not equal_values:
        if (len(a) == 1 and len(b) == 1 and a[0][0] == b[0][0] and left.get("anchor") and right.get("anchor")
                and not (a_literal and b_literal)):
            overlap = (a[0][0], max(a[0][1], b[0][1]), min(a[0][2], b[0][2]))
            return overlap[1] < overlap[2] and _ambiguous_single_token(evidence, overlap, left, right)
        return False
    if a_literal and b_literal:
        return False
    return (bool(a) and len(a) == len(b) and (len(a) == 1 or bool(left.get("anchor") and right.get("anchor")))
            and all(_intersect((x,), (y,)) for x, y in zip(a, b)))


def _check_distinct_rows(evidence: Evidence, index: SchemaIndex, committed, built) -> list[tuple[int, ValueError]]:
    by_leaf, by_row, cache = defaultdict(list), defaultdict(lambda: defaultdict(list)), {}
    for claim in committed:
        sp, keys = index.resolve_path(claim["path"])
        if keys and claim.get("sourceRef"):
            by_leaf[sp].append(claim)
    for claim in (*committed, *(c for c, _ in built)):
        sp, keys = index.resolve_path(claim["path"])
        link = claim.get("evidence") or {}
        if keys and claim.get("sourceRef") and (link.get("location") or (link.get("context") and claim.get("anchor") and _printing(evidence, claim, cache)[1])):
            by_row[keys][sp].append(claim)

    def distinct(sp, level, cand, other, cand_sp, other_sp):
        shared, hcell = cand["sourceRef"], _cell(evidence, cand["sourceRef"])
        ls, rs = cand.get("occurrenceSources", ()), other.get("occurrenceSources", ())
        if len(ls) > level and len(rs) > level:
            if hcell is not None and _table_rows(evidence, shared, ls[level], rs[level]):
                return True
            if hcell is None:
                a, b = _spans(evidence, ls[level]), _spans(evidence, rs[level])
                if a and b and not _intersect(a, b) and not _intersect(a, cand_sp) and not _intersect(b, cand_sp) and _whole_span(evidence, a, None) and _whole_span(evidence, b, None):
                    return True
        keys = tuple(s for s in cand["path"] if type(s) is int)[:level + 1]
        okeys = tuple(s for s in other["path"] if type(s) is int)[:level + 1]
        depth, support = index.by_id_path[sp].array_depths[level] + 1, cand_sp + other_sp
        for field in by_row[keys].keys() & by_row[okeys].keys():
            if field == sp or field[:depth] != sp[:depth]:
                continue
            lc, rc = by_row[keys][field], by_row[okeys][field]
            for a in lc:
                asp, a_lit = _printing(evidence, a, cache)
                if _intersect(asp, support) or any(_intersect(asp, _printing(evidence, b, cache)[0]) for b in rc):
                    continue
                for b in rc:
                    bsp, b_lit = _printing(evidence, b, cache)
                    if not _intersect(bsp, support) and not any(_intersect(bsp, _printing(evidence, c, cache)[0]) for c in lc) and (
                        _table_rows(evidence, shared, a["sourceRef"], b["sourceRef"]) if hcell is not None
                        else _whole_span(evidence, asp, a["value"], a_lit) and _whole_span(evidence, bsp, b["value"], b_lit)
                    ):
                        return True
        return False

    errors = []
    for idx, (cand, is_new) in enumerate(built):
        if not is_new:
            continue
        sp, keys = index.resolve_path(cand["path"])
        if not keys or not cand.get("sourceRef"):
            continue
        cand_sp = _printing(evidence, cand, cache)[0]
        for other in by_leaf[sp]:
            _, okeys = index.resolve_path(other["path"])
            if keys == okeys or not _same_printing(evidence, cand, other, cache):
                continue
            other_sp = _printing(evidence, other, cache)[0]
            level = next(i for i, (a, b) in enumerate(zip(keys, okeys)) if a != b)
            if not distinct(sp, level, cand, other, cand_sp, other_sp):
                errors.append((idx, ValueError("This printing already belongs to another occurrence; select a distinct printing or identify both rows.")))
                break
        else:
            by_leaf[sp].append(cand)
    return errors


def register_occurrence(order: dict, target: Target, keys: tuple[int, ...]) -> tuple[str | int, ...]:
    path, level = [], 0
    for depth, name in enumerate(target.name_path):
        path.append(name)
        if depth in target.array_depths:
            siblings, pos = order.setdefault((target.schema_path[:depth + 1], keys[:level]), {}), keys[level]
            if type(pos) is not int or not 0 <= pos <= len(siblings):
                raise ValueError("use an existing occurrence position or the next consecutive position")
            path.append(siblings.setdefault(pos, pos))
            level += 1
    return tuple(path)


def assemble_proposals(schema: Schema, candidates, *, source_name=None, index: SchemaIndex | None = None) -> dict:
    index, order, grouped, produced = index or SchemaIndex(schema), {}, defaultdict(list), set()
    item_segments, record_ids, document_ids = defaultdict(set), set(), set()
    for c in candidates:
        path = tuple(c["path"])
        target, keys = index.resolve_target(path)
        names = register_occurrence(order, target, keys)
        grouped[path].append(c)
        produced.update(path[:end] for end in range(1, len(path) + 1))
        (document_ids if target.top_node.value_source == "document" else record_ids).add(path[0])
        if target.top_node.value_source is None:
            for depth, step in enumerate(names):
                if type(step) is int:
                    item_segments[("records", 0, *names[:depth + 1])].update(c["readIn"])

    links, disagreements, places = [], [], {}

    def scalar(path, names, top):
        items, places[path] = grouped.get(path, ()), "unprocessed"
        if not items:
            return None
        alts = {}
        for c in items:
            alts.setdefault(scalar_key(c["value"]), {"value": c["value"], "segments": {}})["segments"].update(dict.fromkeys(c["readIn"]))
        readings = [{"value": a["value"], "segments": list(a["segments"])} for a in alts.values()]
        for c in items:
            if top.value_source is None and c.get("evidence"):
                links.append({**c["evidence"], "path": ["records", 0, *names], **({"alternativeValue": c["value"]} if len(readings) > 1 else {})})
        places[path] = "saved" if len(readings) == 1 else "disagreement"
        if len(readings) == 1:
            return readings[0]["value"]
        disagreements.append({"path": [str(step) for step in path], "names": list(names), "alternatives": readings})
        return None

    def build(node, path, names, top):
        if node.type == "object":
            fields = {child.name: build(child, (*path, child.id), (*names, child.name), top) for child in node.children or ()}
            return fields if path in produced else None
        if node.type == "array":
            places[path] = "list"
            sp, parents = tuple(s for s in path if type(s) is str), tuple(s for s in path if type(s) is int)
            el = node.model_copy(update={"type": node.item_type or "object"})
            return [build(el, (*path, pos), (*names, pos), top) for pos in order.get((sp, parents), ())] or None
        return scalar(path, names, top)

    fields = {}
    for node in schema.nodes:
        if node.value_source == "source-filename":
            fields[node.name] = source_name if isinstance(source_name, str) and source_name.strip() else None
            if fields[node.name] is not None:
                document_ids.add(node.id)
        else:
            fields[node.name] = build(node, (node.id,), (node.name,), node)
    return {"fields": fields, "links": links, "disagreements": disagreements, "record_field_ids": record_ids,
            "document_field_ids": document_ids, "item_segments": dict(item_segments), "places": places}
