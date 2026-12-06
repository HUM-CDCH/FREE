"""Schema indexing, pure per-leaf compiler, and value materialization for Pi Article."""
from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass, field
from decimal import Decimal
import math
import re
from typing import Any

from kei_exp.kie.extract import calculation
from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.durable import canonical
from kei_exp.kie.extract.grounding import parse_number_readings, parse_supported_date
from kei_exp.kie.extract.locate import SIGNS, _bounded, _whole_number, normalise
from kei_exp.kie.extract.schema import EvidencePolicy, Node, Schema, evidence_policy, typed
from kei_exp.kie.extract.source_batch import select_pointer, source_link
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.extract.stages import Link
from kei_exp.kie.passages import Evidence

_MAX_SAFE_INT = 2**53 - 1
_UNSTORABLE = re.compile(r"[\x00\ud800-\udfff]")
_ARRAY_INDEX = re.compile(r"0|[1-9][0-9]*")


def require_storable(value: Any) -> None:
    """Reject NUL bytes, lone surrogates, non-finite floats, and unsafe JSON integers."""
    if isinstance(value, str):
        if _UNSTORABLE.search(value):
            raise ValueError("Pi text contains NUL or a lone surrogate")
        return
    if type(value) is int:
        if abs(value) > _MAX_SAFE_INT:
            raise ValueError("integer exceeds safe JSON range")
        return
    if type(value) is float:
        if not math.isfinite(value):
            raise ValueError("float value is not finite")
        return
    if isinstance(value, dict):
        for k, v in value.items():
            require_storable(k)
            require_storable(v)
    elif isinstance(value, (list, tuple)):
        for v in value:
            require_storable(v)


def parse_name_path(text: str) -> tuple[str | int, ...]:
    """Parse a strict dotted/bracketed field name path such as 'authors[0].name'."""
    if not isinstance(text, str) or not text or text != text.strip():
        raise ValueError("path must be a non-empty field path")
    steps: list[str | int] = []
    pos, length = 0, len(text)
    expect_name = True
    while pos < length:
        if expect_name:
            if text[pos] in ".[]":
                raise ValueError(f"invalid path syntax at {text!r}")
            end = pos
            while end < length and text[end] not in ".[]":
                end += 1
            name = text[pos:end]
            if not name or not name.strip():
                raise ValueError(f"empty field name in path {text!r}")
            steps.append(name)
            pos = end
            expect_name = False
        elif text[pos] == ".":
            pos += 1
            if pos >= length:
                raise ValueError(f"trailing '.' in path {text!r}")
            expect_name = True
        elif text[pos] == "[":
            close = text.find("]", pos + 1)
            if close < 0:
                raise ValueError(f"unclosed '[' in path {text!r}")
            raw_index = text[pos + 1:close]
            if not _ARRAY_INDEX.fullmatch(raw_index):
                raise ValueError(f"invalid array index {raw_index!r} in path {text!r}")
            steps.append(int(raw_index))
            pos = close + 1
            if pos < length and text[pos] not in ".[":
                raise ValueError(f"unexpected character after ']' in path {text!r}")
        else:
            raise ValueError(f"invalid path syntax at {text!r}")
    return tuple(steps)


def format_name_path(steps: tuple[str | int, ...]) -> str:
    """Format a tuple of field names and integer indices back to dotted/bracketed syntax."""
    parts: list[str] = []
    for step in steps:
        if type(step) is int:
            parts.append(f"[{step}]")
        elif not parts:
            parts.append(step)
        else:
            parts.append(f".{step}")
    return "".join(parts)


@dataclass(frozen=True)
class Target:
    schema_path: tuple[str, ...]
    name_path: tuple[str, ...]
    top_node: Node
    leaf_node: Node
    array_depths: tuple[int, ...]
    policy: EvidencePolicy


class SchemaIndex:
    """Validates a document-scoped Article schema and indexes nodes by ID and name path."""

    def __init__(self, schema: Schema):
        if schema.record_scope != "document":
            raise ValueError("Pi Article requires document Record Scope")
        self.schema = schema
        self.nodes: dict[tuple[str, ...], Node] = {}
        self.by_id_path: dict[tuple[str, ...], Target] = {}
        self.nodes_by_name: dict[tuple[str, ...], Node] = {}
        self.by_name_path: dict[tuple[str, ...], Target] = {}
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
            self.nodes_by_name[names] = node
            depths = (*ad, len(path) - 1) if node.type == "array" else ad
            if node.children is not None:
                self._collect(node.children, root, path, names, depths)
            else:
                leaf = node.model_copy(update={"type": node.item_type, "item_type": None}) if node.item_type else node
                target = Target(path, names, root, leaf, depths, evidence_policy(self.schema.nodes, names))
                self.by_id_path[path] = target
                self.by_name_path[names] = target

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

    def resolve_name_steps(self, steps: tuple[str | int, ...]) -> tuple[Node, bool]:
        """Resolve a parsed name path, returning (node, is_array_element)."""
        if not steps:
            raise ValueError("a nonempty field path is required")
        schema_names: list[str] = []
        needs_index = False
        current_node: Node | None = None
        for step in steps:
            if needs_index:
                if type(step) is not int or step < 0:
                    raise ValueError("array paths require nonnegative integer positions")
                needs_index = False
                if current_node is not None and current_node.item_type is not None:
                    current_node = current_node.model_copy(
                        update={"type": current_node.item_type, "item_type": None}
                    )
            else:
                if type(step) is not str:
                    raise ValueError("unexpected array index in field path")
                if current_node is not None and current_node.type in ("object", "array") and current_node.children is None:
                    raise ValueError(f"field {format_name_path(steps)!r} has no child {step!r}")
                schema_names.append(step)
                current_node = self.nodes_by_name.get(tuple(schema_names))
                if current_node is None:
                    raise ValueError(f"unknown schema field {'.'.join(schema_names)!r}")
                needs_index = current_node.type == "array"
        if current_node is None:
            raise ValueError("path does not address a schema node")
        # For an array-of-objects indexed element (e.g. finds[0]), needs_index is False and node.type == "array".
        is_element = current_node.type == "array" and not needs_index
        return current_node, is_element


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
    return link_json(replace_verbatim(link, link.verbatim and literal))


def replace_verbatim(link: Link, verbatim: bool) -> Link:
    return Link(link.path, link.segment, link.page, link.bbox_pt, verbatim, link.linked_by,
                cell=link.cell, precision=link.precision, location=link.location, context=link.context)


def build_derived_link(name_path: tuple[str | int, ...], context_spans: list[dict], evidence: Evidence) -> dict:
    primary = evidence.by_id(context_spans[0]["segment"])
    return link_json(Link(("records", 0, *name_path), primary.id, primary.page, primary.bbox_pt, False, "model", precision=primary.precision, context=tuple(context_spans)))


@dataclass
class CompileOutcome:
    fields: dict[str, Any]
    links: list[dict]
    leaf_errors: list[tuple[tuple[str | int, ...], str]]
    record_field_ids: set[str]
    document_field_ids: set[str]
    item_segments: dict[tuple[str | int, ...], set[str]]
    raw: dict[str, Any] = field(default_factory=dict)


def any_saved_value(compiled: CompileOutcome, schema: Schema) -> bool:
    """True when at least one model-authored field (excluding source-filename) has a non-null value."""
    filename_ids = {node.id for node in schema.filename_nodes}
    return bool(compiled.record_field_ids or (compiled.document_field_ids - filename_ids))


def _selected_cell(selected: dict, evidence: Evidence) -> Any:
    cell = selected.get("cell")
    if cell is None or not isinstance(cell, str):
        return cell
    passage = evidence.by_id(selected["spans"][0]["segment"])
    return next(c for c in passage.table.cells if c.cell_id == cell)


def _resolve_calc_operand(operand: Any, evidence: Evidence, source_tools: SourceTools) -> tuple[dict, Any]:
    if isinstance(operand, dict):
        if set(operand) != {"source", "quote", "number"}:
            raise ValueError("operand object must have exact keys {source, quote, number}")
        src, quote, number = operand["source"], operand["quote"], operand["number"]
        if type(src) is not int or not 1 <= src <= len(source_tools.passages):
            raise ValueError("operand source was not offered")
        if not isinstance(quote, str) or not quote:
            raise ValueError("operand needs a printed quote")
        if not isinstance(number, str) or not number:
            raise ValueError("expected a decimal operand")
        passage = source_tools.passages[src - 1]
        offset = calculation.boundary(passage.text, quote, None, 0)
        start = offset + calculation.boundary(quote, number, None, 0)
        end = start + len(number)
        loc = calculation.span(passage.id, start, end)
        frac = calculation.operand_value(passage.text, start, end, allow_grouped=True)
        return loc, frac
    if isinstance(operand, str) and operand.startswith("@") and not operand.startswith("@@"):
        selected = select_pointer(operand, source_tools, set(), raw=True)
        if len(selected["spans"]) != 1:
            raise ValueError("operand must be a single contiguous numeric span")
        loc = selected["spans"][0]
        passage = evidence.by_id(loc["segment"])
        cell = _selected_cell(selected, evidence)
        text, base = (cell.text, cell.start) if cell is not None else (passage.text, 0)
        frac = calculation.operand_value(text, loc["start"] - base, loc["end"] - base, allow_grouped=True)
        return loc, frac
    raise ValueError("calculation operand must be a @N pointer or {source, quote, number}")


def compile_leaf(
    raw_val: Any,
    leaf_node: Node,
    top_node: Node,
    schema: Schema,
    schema_names: tuple[str, ...],
    link_path: tuple[str | int, ...],
    evidence: Evidence,
    source_tools: SourceTools,
) -> tuple[Any, dict | None, list[str]]:
    """Compile a single non-null leaf input value into (typed_value, link_or_None, segment_ids)."""
    require_storable(raw_val)
    if leaf_node.calculation is not None:
        if not isinstance(raw_val, dict) or set(raw_val) != {"left", "right"}:
            raise ValueError("calculated field requires exact keys {left, right}")
        operands = [
            _resolve_calc_operand(raw_val["left"], evidence, source_tools),
            _resolve_calc_operand(raw_val["right"], evidence, source_tools),
        ]
        if operands[0][0] == operands[1][0]:
            raise ValueError("the operands repeat the same printing")
        value = calculation.evaluate(leaf_node.calculation, operands, leaf_node.type)
        spans = [operands[0][0], operands[1][0]]
        link = build_derived_link(link_path, spans, evidence)
        return value, link, [s["segment"] for s in spans]

    if isinstance(raw_val, dict):
        if "value" not in raw_val or not set(raw_val) <= {"value", "sources"}:
            raise ValueError("object at scalar field must have {\"value\", optional \"sources\"}")
        literal = raw_val["value"]
        if literal is None:
            raise ValueError("null value cannot carry sources; use null directly")
        require_storable(literal)
        if not typed(literal, leaf_node):
            raise ValueError("value does not fit its schema field")
        if "sources" not in raw_val:
            return literal, None, []
        sources = raw_val["sources"]
        if not isinstance(sources, list) or not sources:
            raise ValueError("sources must be omitted or non-empty")
        for ptr in sources:
            if not isinstance(ptr, str) or not ptr.startswith("@") or ptr.startswith("@@"):
                raise ValueError("each source must be a @N pointer")
        policy = evidence_policy(schema.nodes, schema_names)
        if policy == "derived" or top_node.value_source == "document" or len(sources) > 1:
            selections = [select_pointer(ptr, source_tools, set(), raw=True) for ptr in sources]
            merged_spans = list({canonical(s): s for sel in selections for s in sel["spans"]}.values())
            link = build_derived_link(link_path, merged_spans, evidence)
            return literal, link, [s["segment"] for s in merged_spans]
        sel = select_pointer(sources[0], source_tools, set(), raw=True)
        cell = _selected_cell(sel, evidence)
        val, eq = materialize_from_span(leaf_node, sel, evidence, cell, literal)
        link = build_span_link(link_path, sel, source_tools, cell, verbatim=eq, value=val)
        return val, link, [s["segment"] for s in sel["spans"]]

    if isinstance(raw_val, str) and raw_val.startswith("@"):
        if raw_val.startswith("@@"):
            val = raw_val[1:]
            if not typed(val, leaf_node):
                raise ValueError("value does not fit its schema field")
            return val, None, []
        sel = select_pointer(raw_val, source_tools, set(), raw=True)
        cell = _selected_cell(sel, evidence)
        val, eq = materialize_from_span(leaf_node, sel, evidence, cell, None)
        policy = evidence_policy(schema.nodes, schema_names)
        if policy == "derived" or top_node.value_source == "document":
            link = build_derived_link(link_path, sel["spans"], evidence)
        else:
            link = build_span_link(link_path, sel, source_tools, cell, verbatim=eq, value=val)
        return val, link, [s["segment"] for s in sel["spans"]]

    if not typed(raw_val, leaf_node):
        raise ValueError("value does not fit its schema field")
    return raw_val, None, []


def compile_record(
    raw_record: dict,
    schema: Schema,
    evidence: Evidence,
    *,
    source_name: str | None = None,
    source_tools: SourceTools | None = None,
) -> CompileOutcome:
    """Pure per-leaf compilation of a raw input record against schema and canonical Evidence."""
    if not isinstance(raw_record, dict):
        raise ValueError("record must be a JSON object")
    tools = source_tools or SourceTools(evidence)
    links: list[dict] = []
    leaf_errors: list[tuple[tuple[str | int, ...], str]] = []
    record_field_ids: set[str] = set()
    document_field_ids: set[str] = set()
    item_segments: dict[tuple[str | int, ...], set[str]] = defaultdict(set)

    known_top = {node.name for node in schema.nodes}
    for key in raw_record:
        if key not in known_top:
            leaf_errors.append(((key,), f"unknown field: {key}"))

    def compile_node(
        raw_val: Any,
        node: Node,
        top: Node,
        schema_names: tuple[str, ...],
        link_path: tuple[str | int, ...],
        err_path: tuple[str | int, ...],
        array_prefixes: tuple[tuple[str | int, ...], ...],
    ) -> tuple[Any, Any]:
        if raw_val is None:
            return None, None
        if node.type == "object":
            if not isinstance(raw_val, dict):
                leaf_errors.append((err_path, "expected an object"))
                return None, None
            children = node.children or []
            known_children = {c.name for c in children}
            for k in raw_val:
                if k not in known_children:
                    leaf_errors.append(((*err_path, k), f"unknown field: {k}"))
            compiled_obj: dict[str, Any] = {}
            raw_obj: dict[str, Any] = {}
            any_populated = False
            for child in children:
                c_compiled, c_raw = compile_node(
                    raw_val.get(child.name),
                    child,
                    top,
                    (*schema_names, child.name),
                    (*link_path, child.name),
                    (*err_path, child.name),
                    array_prefixes,
                )
                compiled_obj[child.name] = c_compiled
                if c_compiled is not None:
                    any_populated = True
                if c_raw is not None:
                    raw_obj[child.name] = c_raw
            if not any_populated:
                return None, None
            return compiled_obj, raw_obj

        if node.type == "array":
            if not isinstance(raw_val, list):
                leaf_errors.append((err_path, "expected an array"))
                return None, None
            kept_compiled: list[Any] = []
            kept_raw: list[Any] = []
            elem_node = (
                node.model_copy(update={"type": node.item_type, "item_type": None})
                if node.item_type
                else Node(id=node.id, name=node.name, type="object", children=node.children)
            )
            for old_idx, elem in enumerate(raw_val):
                if elem is None:
                    continue
                new_idx = len(kept_compiled)
                next_link = (*link_path, new_idx)
                next_err = (*err_path, old_idx)
                next_prefixes = (*array_prefixes, next_link) if top.value_source is None else array_prefixes
                c_elem, r_elem = compile_node(
                    elem,
                    elem_node,
                    top,
                    schema_names,
                    next_link,
                    next_err,
                    next_prefixes,
                )
                if c_elem is not None:
                    kept_compiled.append(c_elem)
                    kept_raw.append(r_elem)
            if not kept_compiled:
                return None, None
            return kept_compiled, kept_raw

        # Scalar leaf
        try:
            val, link, segs = compile_leaf(
                raw_val, node, top, schema, schema_names, link_path, evidence, tools
            )
        except ValueError as err:
            leaf_errors.append((err_path, str(err)))
            return None, None
        if link is not None:
            links.append(link)
        if top.value_source is None and segs:
            for prefix in array_prefixes:
                item_segments[("records", 0, *prefix)].update(segs)
        return val, deepcopy(raw_val)

    fields: dict[str, Any] = {}
    compacted_raw: dict[str, Any] = {}
    for node in schema.nodes:
        if node.value_source == "source-filename":
            val = source_name if isinstance(source_name, str) and source_name.strip() else None
            fields[node.name] = val
            if val is not None:
                document_field_ids.add(node.id)
            if node.name in raw_record and raw_record[node.name] is not None:
                leaf_errors.append(((node.name,), "source-filename is populated automatically"))
            continue
        c_val, r_val = compile_node(
            raw_record.get(node.name),
            node,
            node,
            (node.name,),
            (node.name,),
            (node.name,),
            (),
        )
        fields[node.name] = c_val
        if c_val is not None:
            (document_field_ids if node.value_source == "document" else record_field_ids).add(node.id)
        if r_val is not None:
            compacted_raw[node.name] = r_val

    return CompileOutcome(
        fields=fields,
        links=links,
        leaf_errors=leaf_errors,
        record_field_ids=record_field_ids,
        document_field_ids=document_field_ids,
        item_segments=dict(item_segments),
        raw=compacted_raw,
    )
