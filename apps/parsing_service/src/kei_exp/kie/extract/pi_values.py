"""Schema indexing, Pi pointer selection, pure per-leaf compilation, and ArticleCompiler."""
from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass, field, replace
from decimal import Decimal
from itertools import pairwise
import json
import math
import re
from typing import Any

from kei_exp.kie.extract import calculation
from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.contexts import HEADINGS
from kei_exp.kie.extract.durable import canonical
from kei_exp.kie.extract.grounding import parse_number_readings, parse_supported_date
from kei_exp.kie.extract.locate import SIGNS, _bounded, _whole_number, normalise, printed, unspaced
from kei_exp.kie.extract.schema import Node, Schema, evidence_policy, typed
from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT, NUMBER, POINTER, TEXT_TYPES, source_link
from kei_exp.kie.extract.source_tools import SourceTools, boundary
from kei_exp.kie.extract.stages import Link
from kei_exp.kie.passages import Evidence

_MAX_SAFE_INT = 2**53 - 1
_UNSTORABLE = re.compile(r"[\x00\ud800-\udfff]")
_ARRAY_INDEX = re.compile(r"0|[1-9][0-9]*")
_BLOCK_REF = re.compile(r"@([1-9][0-9]*)\Z")
_SINGLE_SLICE = re.compile(r"@(\d+)\[(\d*):(\d*)\]\Z")
_RANGE_SLICE = re.compile(r"@(\d+)(?:\[(\d+):\])?\.\.@?(\d+)(?:\[:(\d+)\])?\Z")
_POINTER_LIKE = re.compile(r"^@[1-9]\d*(?:$|\.\.|\[|/|\|)")
_RANGE_KEYS = frozenset({
    "from", "to", "field", "joins", "cuts", "exclude", "keepWhole", "replace", "number", "numberField",
})
_URL_DOI_PREFIX_RE = re.compile(r"^(?:https?://|doi:|www\.)", re.IGNORECASE)
_SENTENCE_NEW_ENTRY_RE = re.compile(r"\.\s+[A-Z]")
_INTERNAL_URL_DOI_RE = re.compile(r"(?:https?://|doi:)\S+", re.IGNORECASE)
_NEW_ENTRY_AFTER_URL_RE = re.compile(r"(?:[〉>]\s*)?\.\s+([^\W\d_][\w'`-]{2,})")
_INTERNAL_SENTENCE_BREAK_RE = re.compile(r"(?:[^\d]|\d{4})\.\s+\S")


def _canonical_key(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def compute_hanging_indents(source_tools: SourceTools) -> dict[str, int]:
    """Compute generic per-page, per-column hanging-indent offsets (+5..+36pt) from bbox_pt[0]."""
    indents: dict[str, int] = {}
    by_page: dict[int, list[Any]] = {}
    for p in source_tools.passages:
        if (
            p.precision != "segment"
            or p.id in source_tools.furniture
            or p.table is not None
            or p.label == "Table"
            or p.label in HEADINGS
            or not p.bbox_pt
            or len(p.bbox_pt) != 4
            or p.bbox_pt[2] <= p.bbox_pt[0]
        ):
            continue
        by_page.setdefault(p.page, []).append(p)

    for page_blocks in by_page.values():
        ordered = sorted(page_blocks, key=lambda b: b.bbox_pt[0])
        clusters: list[list[Any]] = []
        for blk in ordered:
            if not clusters or blk.bbox_pt[0] - clusters[-1][-1].bbox_pt[0] > 36.0:
                clusters.append([blk])
            else:
                clusters[-1].append(blk)
        for cluster in clusters:
            if len(cluster) < 3:
                continue
            x0s = [b.bbox_pt[0] for b in cluster]
            candidates = sorted({round(x) for x in x0s})
            best_r = max(candidates, key=lambda r: (sum(1 for x in x0s if abs(x - r) <= 2.0), -r))
            near = sorted(x for x in x0s if abs(x - best_r) <= 2.0)
            baseline = near[len(near) // 2]
            for blk in cluster:
                dx = blk.bbox_pt[0] - baseline
                if 5.0 <= dx <= 36.0:
                    indents[blk.id] = round(dx)
    return indents


def _joined_string(parts: list[str]) -> str:
    if len(parts) <= 1:
        return "\n".join(parts)
    return printed(
        parts[0]
        + "".join(("" if a and b and unspaced(a[-1]) and unspaced(b[0]) else "\n") + b for a, b in pairwise(parts))
    )


def _block_preview(text: str, limit: int = 240) -> str:
    compact = " ".join(text.split())
    if len(compact) <= limit:
        return json.dumps(compact, ensure_ascii=False)
    half = (limit - 5) // 2
    return json.dumps(compact[:half] + " ... " + compact[-half:], ensure_ascii=False)


def _fragment_end_hint(fragment: str) -> str:
    if len(fragment) <= 64:
        return fragment
    tail = fragment[-36:]
    sp = tail.find(" ")
    return tail[sp + 1 :] if 0 <= sp < len(tail) - 8 else tail


def _entry_start_hint(text: str, start: int) -> str:
    for max_len in (32, 48, 64):
        end = min(len(text), start + max_len)
        snippet = text[start:end]
        if end < len(text) and not text[end].isspace():
            sp = snippet.rfind(" ")
            if sp >= 16:
                snippet = snippet[:sp]
        snippet = snippet.strip()
        if snippet and text.count(snippet) == 1:
            return snippet
    return text[start : min(len(text), start + 48)].strip()


def _find_internal_url_merged_entry(text: str) -> int | None:
    """Detect a second entry merged after an internal URL/DOI using language-agnostic punctuation structure."""
    if len(text) < 120:
        return None
    for url_match in _INTERNAL_URL_DOI_RE.finditer(text):
        if url_match.start() < 40:
            continue
        window = text[url_match.start() : min(len(text), url_match.start() + 200)]
        for split_match in _NEW_ENTRY_AFTER_URL_RE.finditer(window):
            word = split_match.group(1)
            if not word[0].isupper():
                continue
            entry2_start = url_match.start() + split_match.start(1)
            tail = text[entry2_start:].strip()
            if len(tail) >= 30 and _INTERNAL_SENTENCE_BREAK_RE.search(tail.rstrip(".!?")):
                return entry2_start
    return None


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


def _parse_pi_pointer_block(block: str) -> tuple[int, int, int | None, int | None, bool]:
    if match := POINTER.fullmatch(block):
        return int(match[1]), int(match[2] or match[1]), None, None, False
    if match := _SINGLE_SLICE.fullmatch(block):
        if not match[2] and not match[3]:
            raise ValueError("unrecognized source selection")
        first = int(match[1])
        return first, first, int(match[2]) if match[2] else None, int(match[3]) if match[3] else None, True
    if match := _RANGE_SLICE.fullmatch(block):
        return (
            int(match[1]),
            int(match[3]),
            int(match[2]) if match[2] else None,
            int(match[4]) if match[4] else None,
            True,
        )
    raise ValueError("unrecognized source selection")


def select_pi_pointer(value: str, tools: SourceTools) -> dict[str, Any]:
    """Parse and extract a Pi Article pointer (@N, @N..M, @N[a:b], @N/rR_cC, @N|bounds) via SourceTools."""
    address, separator, bounds = value.partition("|")
    block, slash, cell_id = address.partition("/")
    first, last, start, end, sliced = _parse_pi_pointer_block(block)
    if sliced and (slash or separator):
        raise ValueError("cannot combine offset slices with boundary anchors or table cells")
    if not 1 <= first <= last <= len(tools.passages):
        raise ValueError("selection outside the offered body")
    p, end_id = tools.passages[first - 1], tools.passages[last - 1].id
    cell = None
    if slash:
        if first != last or not p.table:
            raise ValueError("a cell must belong to one table")
        cell = next((c for c in p.table.cells if c.cell_id == cell_id), None)
        if cell is None:
            raise ValueError("unknown source cell")
    options: dict[str, Any] = {}
    if start is not None:
        options["start"] = start
    if end is not None:
        options["end"] = end
    if separator:
        if not bounds:
            raise ValueError("expected a nonempty literal boundary")
        prefix, ends, suffix = bounds.partition("|")
        if ends and not prefix and not suffix:
            raise ValueError("boundary anchors cannot both be empty")
        if not ends or (first == last and bounds in (cell.text if cell else p.text)):
            options["text"] = bounds
        else:
            if prefix:
                options["prefix"] = prefix
            if suffix:
                options["suffix"] = suffix
        if any(isinstance(anchor, str) and len(anchor) > ANCHOR_LIMIT for anchor in options.values()):
            raise ValueError("use short boundary anchors for a verbatim field")
    selected = tools.extract(p.id, end_id, cell=cell_id or None, join="tight", **options)
    if cell is not None:
        selected["cell"] = cell
    selected["value"] = "\n".join(selected["raw"])
    return selected


def _validate_sources(sources: Any, *, msg: str = "sources must be a non-empty list of @N pointers") -> list[str]:
    if not isinstance(sources, list) or not sources:
        raise ValueError(msg)
    for ptr in sources:
        if not isinstance(ptr, str) or not ptr.startswith("@") or ptr.startswith("@@"):
            raise ValueError("each source must be a @N pointer")
    return sources


def _resolve_citations(sources: list[str], tools: SourceTools) -> list[dict[str, Any]]:
    """Validate and resolve every cited pointer, preserving bare @N table citations for exact grounding."""
    citations: list[dict[str, Any]] = []
    total = len(tools.passages)
    for ptr in sources:
        if blk_match := _BLOCK_REF.fullmatch(ptr):
            blk_num = int(blk_match[1])
            if not 1 <= blk_num <= total:
                raise ValueError("selection outside the offered body")
            passage = tools.passages[blk_num - 1]
            if passage.table is not None or passage.label == "Table":
                if passage.status != "ok":
                    raise ValueError("cited table is unreadable")
                citations.append({"table_passage": passage})
                continue
        citations.append(select_pi_pointer(ptr, tools))
    return citations


def parse_name_path(text: str) -> tuple[str | int, ...]:
    """Parse a strict dotted/bracketed field path (supporting \\., \\[, \\], \\\\ escapes for literal names)."""
    if not isinstance(text, str) or not text or text != text.strip():
        raise ValueError("path must be a non-empty field path")
    steps: list[str | int] = []
    pos, length = 0, len(text)
    expect_name = True
    while pos < length:
        if expect_name:
            if text[pos] in ".[]":
                raise ValueError(f"invalid path syntax at {text!r}")
            chars: list[str] = []
            while pos < length and text[pos] not in ".[]":
                if text[pos] == "\\" and pos + 1 < length and text[pos + 1] in ".[]\\":
                    chars.append(text[pos + 1])
                    pos += 2
                else:
                    chars.append(text[pos])
                    pos += 1
            name = "".join(chars)
            if not name or not name.strip():
                raise ValueError(f"empty field name in path {text!r}")
            steps.append(name)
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
            raw_index = text[pos + 1 : close]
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
        else:
            escaped = step.replace("\\", "\\\\").replace(".", "\\.").replace("[", "\\[").replace("]", "\\]")
            parts.append(escaped if not parts else f".{escaped}")
    return "".join(parts)


class SchemaIndex:
    """Validates a document-scoped Article schema and indexes nodes by name path."""

    def __init__(self, schema: Schema):
        if schema.record_scope != "document":
            raise ValueError("Pi Article requires document Record Scope")
        self.schema = schema
        self.nodes_by_name: dict[tuple[str, ...], Node] = {}
        self.filename_ids = {node.id for node in schema.filename_nodes}
        self.filename_names = {node.name for node in schema.filename_nodes}
        self._collect(schema.nodes, (), is_top=True)

    def _collect(self, nodes: list[Node], np: tuple[str, ...], *, is_top: bool) -> None:
        if len({node.id for node in nodes}) != len(nodes):
            raise ValueError("Pi Article requires unique field IDs")
        for node in nodes:
            if is_top and node.id in self.filename_ids:
                continue
            names = (*np, node.name)
            self.nodes_by_name[names] = node
            if node.children is not None:
                self._collect(node.children, names, is_top=False)

    def parse_path(self, path: str | list[str | int]) -> tuple[str | int, ...]:
        """Parse a path string (respecting literal top-level dotted names) or validated step sequence."""
        if isinstance(path, str):
            if (path,) in self.nodes_by_name:
                return (path,)
            return parse_name_path(path)
        if isinstance(path, (list, tuple)) and path and all(
            (isinstance(s, str) and s.strip()) or (type(s) is int and s >= 0) for s in path
        ):
            return tuple(path)
        raise ValueError("path must be a non-empty field path")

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
    parts = selected["raw"]
    raw, span = "\n".join(parts), selected["spans"][0]
    text, base = (cell.text, cell.start) if cell is not None else (evidence.by_id(span["segment"]).text, 0)
    start, end = span["start"] - base, span["end"] - base
    whole, kind = len(selected["spans"]) == 1 and _bounded(text, start, end), leaf_node.type
    if explicit_value is not None and not typed(explicit_value, leaf_node):
        raise ValueError("proposal does not fit its schema field")
    if kind in {"verbatim-string", "string"} and leaf_node.allowed_values is None:
        target = _joined_string(parts) if kind == "string" and len(parts) > 1 else raw
        if not typed(target, leaf_node):
            raise ValueError("selected text is empty")
        if explicit_value is None or explicit_value == target:
            return target, True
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
            unit_suffix = (len(selected["spans"]) == 1 and text[end : end + 1].isalpha()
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


def build_span_link(
    name_path: tuple[str | int, ...],
    selected: dict,
    source_tools: SourceTools,
    cell: Any,
    *,
    verbatim: bool,
    value: Any,
    exact_materialized: bool = False,
) -> dict:
    raw = "\n".join(selected["raw"])
    literal = exact_materialized or raw == (str(value).lower() if isinstance(value, bool) else str(value))
    link = source_link(
        name_path,
        {**selected, "value": raw, "cell": cell},
        source_tools,
        raw=True,
        allow_table_fragment=True,
        contextual=not verbatim or (not literal and len(selected["spans"]) > 1),
    )
    return link_json(replace(link, verbatim=link.verbatim and literal))


def build_derived_link(name_path: tuple[str | int, ...], context_spans: list[dict], evidence: Evidence) -> dict:
    primary = evidence.by_id(context_spans[0]["segment"])
    return link_json(
        Link(
            ("records", 0, *name_path),
            primary.id,
            primary.page,
            primary.bbox_pt,
            False,
            "model",
            precision=primary.precision,
            context=tuple(context_spans),
        )
    )


@dataclass
class CompileOutcome:
    fields: dict[str, Any]
    links: list[dict]
    leaf_errors: list[tuple[tuple[str | int, ...], str]]
    record_field_ids: set[str]
    document_field_ids: set[str]
    item_segments: dict[tuple[str | int, ...], set[str]]
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SaveBatch:
    raw: dict[str, Any]
    compiled: CompileOutcome
    ok: list[tuple[int, str, tuple[str | int, ...], str]]
    errors: dict[int, tuple[str, str]]
    changed: bool


def any_saved_value(compiled: CompileOutcome, schema: Schema) -> bool:
    """True when at least one model-authored field (excluding source-filename) has a non-null value."""
    filename_ids = {node.id for node in schema.filename_nodes}
    return bool(compiled.record_field_ids or (compiled.document_field_ids - filename_ids))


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
        selected = select_pi_pointer(operand, source_tools)
        if len(selected["spans"]) != 1:
            raise ValueError("operand must be a single contiguous numeric span")
        loc = selected["spans"][0]
        passage = evidence.by_id(loc["segment"])
        cell = selected.get("cell")
        text, base = (cell.text, cell.start) if cell is not None else (passage.text, 0)
        frac = calculation.operand_value(text, loc["start"] - base, loc["end"] - base, allow_grouped=True)
        return loc, frac
    raise ValueError("calculation operand must be a @N pointer or {source, quote, number}")


def _is_legacy_unanchored_verbatim(raw_val: Any) -> bool:
    """True for unanchored verbatim-string forms admitted by pinned HEAD v3 checkpoints."""
    if isinstance(raw_val, str):
        return not raw_val.startswith("@") or raw_val.startswith("@@")
    return isinstance(raw_val, dict) and set(raw_val) == {"value"} and isinstance(raw_val["value"], str)


def compile_leaf(
    raw_val: Any,
    leaf_node: Node,
    top_node: Node,
    schema: Schema,
    schema_names: tuple[str, ...],
    link_path: tuple[str | int, ...],
    evidence: Evidence,
    source_tools: SourceTools,
    *,
    allow_legacy_verbatim: bool = False,
    legacy_verbatim: dict[tuple[str, ...], set[str]] | None = None,
    legacy_collector: dict[tuple[str, ...], set[str]] | None = None,
    legacy_blocked: bool = False,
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
        return value, build_derived_link(link_path, spans, evidence), [s["segment"] for s in spans]

    policy = evidence_policy(schema.nodes, schema_names)
    require_grounded_verbatim = (
        leaf_node.type == "verbatim-string"
        and leaf_node.allowed_values is None
        and policy == "quoted"
    )
    if require_grounded_verbatim:
        is_legacy = _is_legacy_unanchored_verbatim(raw_val)
        if is_legacy and (
            allow_legacy_verbatim
            or (
                not legacy_blocked
                and legacy_verbatim is not None
                and _canonical_key(raw_val) in legacy_verbatim.get(schema_names, ())
            )
        ):
            literal = raw_val["value"] if isinstance(raw_val, dict) else (raw_val[1:] if raw_val.startswith("@@") else raw_val)
            if not typed(literal, leaf_node):
                raise ValueError("value does not fit its schema field")
            if legacy_collector is not None:
                legacy_collector.setdefault(schema_names, set()).add(_canonical_key(raw_val))
            return literal, None, []
        if isinstance(raw_val, dict):
            if set(raw_val) != {"value", "sources"}:
                raise ValueError(
                    "verbatim-string requires a @N source pointer or {\"value\": \"<exact substring>\", \"sources\": [\"@N\"]}"
                )
            literal = raw_val["value"]
            if not isinstance(literal, str) or not typed(literal, leaf_node):
                raise ValueError("value does not fit its schema field")
            if _POINTER_LIKE.match(literal):
                raise ValueError("pass @N pointers directly as value without wrapping in {value, sources}")
            sources = _validate_sources(raw_val["sources"])
            extracted, cell = source_tools.resolve_exact(literal, _resolve_citations(sources, source_tools))
            link = (
                build_derived_link(link_path, extracted["spans"], evidence)
                if top_node.value_source == "document"
                else build_span_link(
                    link_path, extracted, source_tools, cell, verbatim=True, value=literal, exact_materialized=True
                )
            )
            return literal, link, [s["segment"] for s in extracted["spans"]]
        if not isinstance(raw_val, str) or not raw_val.startswith("@") or raw_val.startswith("@@"):
            raise ValueError(
                "verbatim-string requires a @N source pointer or {\"value\": \"<exact substring>\", \"sources\": [\"@N\"]}"
            )

    if isinstance(raw_val, dict):
        if "value" not in raw_val or not set(raw_val) <= {"value", "sources"}:
            raise ValueError("object at scalar field must have {\"value\", optional \"sources\"}")
        literal = raw_val["value"]
        if literal is None:
            raise ValueError("null value cannot carry sources; use null directly")
        if not typed(literal, leaf_node):
            raise ValueError("value does not fit its schema field")
        if "sources" not in raw_val:
            return literal, None, []
        sources = _validate_sources(raw_val["sources"], msg="sources must be omitted or non-empty")
        if policy == "derived" or top_node.value_source == "document" or len(sources) > 1:
            selections = [select_pi_pointer(ptr, source_tools) for ptr in sources]
            merged_spans = list({canonical(s): s for sel in selections for s in sel["spans"]}.values())
            return literal, build_derived_link(link_path, merged_spans, evidence), [s["segment"] for s in merged_spans]
        sel = select_pi_pointer(sources[0], source_tools)
        cell = sel.get("cell")
        val, eq = materialize_from_span(leaf_node, sel, evidence, cell, literal)
        exact_mat = (
            eq and leaf_node.type == "string" and leaf_node.allowed_values is None
            and len(sel["raw"]) > 1 and val == _joined_string(sel["raw"])
        )
        link = build_span_link(link_path, sel, source_tools, cell, verbatim=eq, value=val, exact_materialized=exact_mat)
        return val, link, [s["segment"] for s in sel["spans"]]

    if isinstance(raw_val, str) and raw_val.startswith("@"):
        if raw_val.startswith("@@"):
            val = raw_val[1:]
            if not typed(val, leaf_node):
                raise ValueError("value does not fit its schema field")
            return val, None, []
        sel = select_pi_pointer(raw_val, source_tools)
        cell = sel.get("cell")
        val, eq = materialize_from_span(leaf_node, sel, evidence, cell, None)
        if policy == "derived" or top_node.value_source == "document":
            link = build_derived_link(link_path, sel["spans"], evidence)
        else:
            exact_mat = eq and leaf_node.type == "string" and leaf_node.allowed_values is None and len(sel["raw"]) > 1
            link = build_span_link(link_path, sel, source_tools, cell, verbatim=eq, value=val, exact_materialized=exact_mat)
        return val, link, [s["segment"] for s in sel["spans"]]

    if not typed(raw_val, leaf_node):
        raise ValueError("value does not fit its schema field")
    return raw_val, None, []


def _parse_block_ref(value: Any, total: int, label: str) -> int:
    if type(value) is int:
        num = value
    elif isinstance(value, str):
        match = _BLOCK_REF.fullmatch(value)
        if not match:
            raise ValueError(f"{label} must be a positive block integer or '@N' pointer")
        num = int(match[1])
    else:
        raise ValueError(f"{label} must be a positive block integer or '@N' pointer")
    if not 1 <= num <= total:
        raise ValueError(f"{label} block @{num} is out of range (1..{total})")
    return num


def _parse_block_ref_list(raw: Any, total: int, field_name: str) -> set[int]:
    if raw is None:
        return set()
    if not isinstance(raw, list):
        raise ValueError(f"range.{field_name} must be an array of block references")
    return {_parse_block_ref(ref, total, f"range.{field_name}[{idx}]") for idx, ref in enumerate(raw)}


def _format_span_pointer(start_blk: int, start_off: int, end_blk: int, end_off: int, source_tools: SourceTools) -> str:
    start_len = len(source_tools.passages[start_blk - 1].text)
    end_len = len(source_tools.passages[end_blk - 1].text)
    if start_blk == end_blk:
        if start_off == 0 and end_off == start_len:
            return f"@{start_blk}"
        return f"@{start_blk}[{start_off}:{end_off}]"
    left = f"@{start_blk}[{start_off}:]" if start_off > 0 else f"@{start_blk}"
    right = f"{end_blk}[:{end_off}]" if end_off < end_len else f"{end_blk}"
    return f"{left}..{right}"


def _resolve_range_fields(range_spec: dict[str, Any], array_node: Node) -> tuple[str | None, str | None, bool]:
    if array_node.type != "array" or array_node.allowed_values is not None:
        raise ValueError("range requires a non-enum array field")
    number_mode = range_spec.get("number", "absent")
    if number_mode not in ("absent", "prefix"):
        raise ValueError("range 'number' must be 'absent' or 'prefix'")
    requested_field = range_spec.get("field")
    requested_num_field = range_spec.get("numberField")

    if array_node.item_type is not None:
        if array_node.item_type not in TEXT_TYPES:
            raise ValueError("range requires a text array or an object array with a text field")
        if requested_field is not None:
            raise ValueError("range 'field' is only valid for object arrays")
        if number_mode != "absent" or requested_num_field is not None:
            raise ValueError("range numbering is only valid for object arrays with an integer field")
        return None, None, False

    children = array_node.children or []
    text_children = [c for c in children if c.type in TEXT_TYPES and c.allowed_values is None]
    int_children = [c for c in children if c.type == "integer" and c.allowed_values is None]
    if requested_field is not None:
        if not isinstance(requested_field, str) or not any(c.name == requested_field for c in text_children):
            raise ValueError(f"range 'field' {requested_field!r} is not a non-enum text child of {array_node.name!r}")
        text_field = requested_field
    elif len(text_children) == 1:
        text_field = text_children[0].name
    else:
        raise ValueError(f"range on {array_node.name!r} requires 'field' naming the target text child")

    num_field: str | None = None
    if requested_num_field is not None:
        if not isinstance(requested_num_field, str) or not any(c.name == requested_num_field for c in int_children):
            raise ValueError(
                f"range 'numberField' {requested_num_field!r} is not an integer child of {array_node.name!r}"
            )
        num_field = requested_num_field
    if number_mode == "prefix":
        if num_field is None:
            if len(int_children) == 1:
                num_field = int_children[0].name
            else:
                raise ValueError(
                    f"range with number='prefix' on {array_node.name!r} requires 'numberField' naming an integer child"
                )
        return text_field, num_field, True
    return text_field, None, False


def _resolve_existing_item_selection(
    item: Any,
    text_field: str | None,
    source_tools: SourceTools,
    *,
    exact_only: bool = False,
) -> dict[str, Any] | None:
    """Resolve an existing array item's canonical selection, handling both @pointers and {value, sources}."""
    raw = (item.get(text_field) if isinstance(item, dict) else None) if text_field is not None else item
    if isinstance(raw, str) and raw.startswith("@") and not raw.startswith("@@"):
        return select_pi_pointer(raw, source_tools)
    if isinstance(raw, dict) and isinstance(raw.get("value"), str) and isinstance(raw.get("sources"), list) and raw["sources"]:
        sources = _validate_sources(raw["sources"])
        citations = _resolve_citations(sources, source_tools)
        try:
            extracted, cell = source_tools.resolve_exact(raw["value"], citations)
            return {**extracted, "cell": cell}
        except ValueError:
            if exact_only:
                return None
            spans = [
                sp
                for c in citations
                for sp in (
                    [{"segment": c["table_passage"].id, "start": 0, "end": len(c["table_passage"].text)}]
                    if c.get("table_passage") is not None
                    else c["spans"]
                )
            ]
            return {"spans": spans, "cell": None} if spans else None
    return None


def _check_join_bridge(prev_blk: int, prev_end: int, blk: int, source_tools: SourceTools) -> None:
    prev_passage = source_tools.passages[prev_blk - 1]
    cur_passage = source_tools.passages[blk - 1]
    if prev_end != len(prev_passage.text):
        raise ValueError(f"cannot join @{blk}: preceding item ended mid-block in @{prev_blk}")
    if prev_blk >= blk:
        raise ValueError(f"cannot join @{blk}: must follow @{prev_blk}")
    for k in range(prev_blk + 1, blk):
        if source_tools.passages[k - 1].id not in source_tools.furniture:
            raise ValueError(f"cannot join @{blk} across non-furniture block @{k}")
    if any(pos in source_tools.breaks for pos in range(prev_blk, blk)):
        raise ValueError(f"cannot join @{blk} across a reading-order break after @{prev_blk}")
    if cur_passage.page - prev_passage.page > 1:
        raise ValueError(f"cannot join @{blk}: skips an intervening page after @{prev_blk}")


def _not_continuation_hint(blk: int) -> str:
    return (
        f"If @{blk} starts a new item (not a continuation of the previous item), "
        f"REMOVE @{blk} from joins and keep only cuts: [{{\"block\": {blk}, \"before\": \"<exact start of 2nd item>\"}}]."
    )


def expand_block_range(
    range_spec: dict[str, Any],
    array_node: Node,
    existing_items: list[Any],
    source_tools: SourceTools,
    *,
    indents: dict[str, int] | None = None,
    opened_pages: set[int] | None = None,
    page_to_file: dict[int, str] | None = None,
) -> list[Any]:
    """Expand a declarative block-range specification into canonical pointer array entries."""
    if not isinstance(range_spec, dict):
        raise ValueError("range must be an object")
    unknown = set(range_spec) - _RANGE_KEYS
    if unknown:
        raise ValueError(f"range contains unexpected keys: {', '.join(sorted(unknown))}")
    if "from" not in range_spec or "to" not in range_spec:
        raise ValueError("range requires 'from' and 'to'")
    replace_existing = range_spec.get("replace", False)
    if type(replace_existing) is not bool:
        raise ValueError("range 'replace' must be a boolean")

    text_field, num_field, numbered = _resolve_range_fields(range_spec, array_node)
    total = len(source_tools.passages)
    from_blk = _parse_block_ref(range_spec["from"], total, "range.from")
    to_blk = _parse_block_ref(range_spec["to"], total, "range.to")
    if from_blk > to_blk:
        raise ValueError(f"range.from (@{from_blk}) exceeds range.to (@{to_blk})")

    exclude_set = _parse_block_ref_list(range_spec.get("exclude"), total, "exclude")
    keep_whole_set = _parse_block_ref_list(range_spec.get("keepWhole"), total, "keepWhole")

    rows = [
        (i, source_tools.passages[i - 1])
        for i in range(from_blk, to_blk + 1)
        if source_tools.passages[i - 1].id not in source_tools.furniture and i not in exclude_set
    ]
    if not rows:
        raise ValueError(f"range @{from_blk}..{to_blk} has no non-furniture, non-excluded blocks")
    if opened_pages is not None:
        unread_pages = sorted({p.page for _, p in rows if p.page not in opened_pages})
        if unread_pages:
            unread_files = sorted({page_to_file[p] for p in unread_pages if page_to_file and p in page_to_file})
            target_desc = (
                ", ".join(unread_files)
                if unread_files
                else f"page(s) {', '.join(str(p) for p in unread_pages)}"
            )
            raise ValueError(
                f"range @{from_blk}..@{to_blk} spans unread file(s) {target_desc} — "
                "call read on those file(s) first to inspect continuations (+Npt) and merged-entry splits before saving range."
            )
    row_map = {i: p for i, p in rows}
    row_ids = set(row_map)

    existing_copy = [deepcopy(item) for item in existing_items if item is not None] if not replace_existing else []
    if existing_copy:
        covered_blocks: set[int] = set()
        for item in existing_copy:
            try:
                sel = _resolve_existing_item_selection(item, text_field, source_tools)
            except ValueError:
                continue
            if sel is None:
                continue
            for span in sel["spans"]:
                covered_blocks.add(source_tools.positions[span["segment"]] + 1)
        overlap = sorted(covered_blocks & row_ids)
        if overlap:
            raise ValueError(
                f"range @{from_blk}..{to_blk} overlaps already-saved blocks (starting at @{overlap[0]}); "
                "omit already-saved blocks or pass replace: true"
            )

    def _active_block(raw_ref: Any, label: str) -> int:
        blk = _parse_block_ref(raw_ref, total, f"{label}.block")
        if blk not in row_map:
            raise ValueError(f"{label}: block @{blk} is not an active block in @{from_blk}..{to_blk}")
        return blk

    joins_map: dict[int, int | None] = {}
    joins_through: dict[int, str] = {}
    whole_joins: set[int] = set()
    raw_joins = range_spec.get("joins")
    if raw_joins is not None:
        if not isinstance(raw_joins, list):
            raise ValueError("range.joins must be an array")
        for idx, entry in enumerate(raw_joins):
            if not isinstance(entry, dict) or "block" not in entry or not set(entry) <= {"block", "through", "whole"}:
                raise ValueError(f"range.joins[{idx}] requires 'block' and optional 'through' or 'whole'")
            blk = _active_block(entry["block"], f"range.joins[{idx}]")
            if blk in joins_map:
                raise ValueError(f"duplicate join for block @{blk}")
            whole_flag = entry.get("whole", False)
            if type(whole_flag) is not bool:
                raise ValueError(f"range.joins[{idx}].whole must be a boolean")
            through = entry.get("through")
            if whole_flag and through is not None:
                raise ValueError(f"range.joins[{idx}]: cannot combine 'whole' and 'through'")
            if whole_flag:
                whole_joins.add(blk)
            if through is not None:
                if not isinstance(through, str) or not through:
                    raise ValueError(f"range.joins[{idx}].through must be a non-empty string")
                try:
                    joins_map[blk] = boundary(row_map[blk].text, through, None, 0, end=True)
                except ValueError as err:
                    raise ValueError(f"join on @{blk}: {err}") from None
                joins_through[blk] = through
            else:
                joins_map[blk] = None

    cuts_map: dict[int, set[int]] = {}
    cuts_before: dict[tuple[int, int], str] = {}
    raw_cuts = range_spec.get("cuts")
    if raw_cuts is not None:
        if not isinstance(raw_cuts, list):
            raise ValueError("range.cuts must be an array")
        for idx, entry in enumerate(raw_cuts):
            if not isinstance(entry, dict) or set(entry) != {"block", "before"}:
                raise ValueError(f"range.cuts[{idx}] requires exact keys 'block' and 'before'")
            blk = _active_block(entry["block"], f"range.cuts[{idx}]")
            before = entry["before"]
            if not isinstance(before, str) or not before:
                raise ValueError(f"range.cuts[{idx}].before must be a non-empty string")
            try:
                cut_at = boundary(row_map[blk].text, before, None, 0)
            except ValueError as err:
                raise ValueError(f"cut on @{blk}: {err}") from None
            if cut_at == 0:
                hint = f" {_not_continuation_hint(blk)}" if blk in joins_map else ""
                raise ValueError(
                    f"cut on @{blk}: 'before' matches start of block; use cuts only for internal splits.{hint}"
                )
            block_cuts = cuts_map.setdefault(blk, set())
            if cut_at in block_cuts:
                raise ValueError(f"duplicate cut at offset {cut_at} on block @{blk}")
            block_cuts.add(cut_at)
            cuts_before[(blk, cut_at)] = before

    intervals: list[list[int]] = []
    extended_existing = False
    first_row_blk = rows[0][0]
    if first_row_blk in joins_map:
        if replace_existing:
            raise ValueError(f"cannot join first block @{first_row_blk} when replace is true")
        if not existing_copy:
            raise ValueError(f"cannot join first block @{first_row_blk}: no preceding saved item in {array_node.name!r}")
        prev_sel = _resolve_existing_item_selection(existing_copy[-1], text_field, source_tools, exact_only=True)
        if prev_sel is None:
            raise ValueError(
                f"cannot join first block @{first_row_blk}: previous saved item in {array_node.name!r} is not a @pointer"
            )
        if prev_sel.get("cell") is not None:
            raise ValueError(f"cannot join first block @{first_row_blk}: previous saved item is a table cell")
        prev_first_span, prev_last_span = prev_sel["spans"][0], prev_sel["spans"][-1]
        prev_first_blk = source_tools.positions[prev_first_span["segment"]] + 1
        prev_last_blk = source_tools.positions[prev_last_span["segment"]] + 1
        _check_join_bridge(prev_last_blk, prev_last_span["end"], first_row_blk, source_tools)
        intervals.append([prev_first_blk, prev_first_span["start"], prev_last_blk, prev_last_span["end"]])
        extended_existing = True

    def trim_left(text: str, pos: int) -> int:
        n = len(text)
        while pos < n and text[pos].isspace():
            pos += 1
        return pos

    def trim_right(text: str, pos: int, floor: int) -> int:
        while pos > floor and text[pos - 1].isspace():
            pos -= 1
        return pos

    def emit_splits(blk: int, text: str, starts: list[int]) -> None:
        n = len(text)
        for pos_idx, start_off in enumerate(starts):
            end_off = trim_right(text, starts[pos_idx + 1], start_off) if pos_idx + 1 < len(starts) else n
            if start_off >= end_off:
                raise ValueError(f"empty item slice in block @{blk}")
            intervals.append([blk, start_off, blk, end_off])

    has_unguarded_bare_join = any(
        join_end is None and blk not in whole_joins and blk not in cuts_map
        for blk, join_end in joins_map.items()
    )
    if has_unguarded_bare_join:
        indent_map = indents if indents is not None else compute_hanging_indents(source_tools)
        indented_blocks = {i for i, p in enumerate(source_tools.passages, 1) if p.id in indent_map}
        range_has_indented = any(b in indented_blocks for b, _ in rows)
    else:
        indented_blocks = set()
        range_has_indented = False
    bare_join_errors: list[str] = []

    for blk, passage in rows:
        text = passage.text
        n = len(text)
        block_cuts = sorted(cuts_map.get(blk, ()))
        if blk in joins_map:
            prev = intervals[-1]
            _check_join_bridge(prev[2], prev[3], blk, source_tools)
            join_end = joins_map[blk]
            if join_end is not None:
                prev[2], prev[3] = blk, join_end
                next_start = trim_left(text, join_end)
                if next_start < n:
                    if block_cuts and block_cuts[0] <= next_start:
                        raise ValueError(f"cut on @{blk} must follow the partial join ending. {_not_continuation_hint(blk)}")
                    emit_splits(blk, text, [next_start, *block_cuts])
                elif block_cuts:
                    raise ValueError(f"cut on @{blk} has no text remaining after partial join. {_not_continuation_hint(blk)}")
                else:
                    through_val = joins_through[blk]
                    raise ValueError(
                        f"partial join on @{blk} ('through': {through_val!r}) reaches the end of the block (0 chars remain) — "
                        f"end 'through' at the end of the continuation fragment BEFORE the next entry starts "
                        f"(or use {{\"block\": {blk}, \"whole\": true}} if no new entry starts inside @{blk})."
                    )
            elif not block_cuts:
                if blk not in whole_joins and blk not in indented_blocks:
                    stripped = text.strip()
                    prev_text = source_tools.passages[prev[2] - 1].text[: prev[3]]
                    if len(stripped) >= 100 and (_URL_DOI_PREFIX_RE.match(stripped) or stripped[0].islower()):
                        sent_match = _SENTENCE_NEW_ENTRY_RE.search(stripped)
                        if sent_match is not None and len(stripped) - (sent_match.end() - 1) >= 40:
                            end_hint = _fragment_end_hint(stripped[: sent_match.start() + 1].strip())
                            bare_join_errors.append(
                                f"bare join on @{blk} looks like a partial continuation followed by a new entry "
                                f"({_block_preview(stripped)}); use partial join "
                                f"joins: [{{\"block\": {blk}, \"through\": {json.dumps(end_hint, ensure_ascii=False)}}}] "
                                f"(or add \"whole\": true if @{blk} is genuinely one unbroken continuation)"
                            )
                    elif (
                        len(stripped) >= 80
                        and (stripped[0].isupper() or stripped[0].isdigit())
                        and prev_text.rstrip().endswith((".", "?", "!"))
                        and (range_has_indented or prev[2] > prev[0])
                    ):
                        bare_join_errors.append(
                            f"bare join on unindented @{blk} follows terminal punctuation and looks like a new entry "
                            f"({_block_preview(stripped)}); remove @{blk} from joins and use "
                            f"cuts: [{{\"block\": {blk}, \"before\": \"<exact start of 2nd entry>\"}}] if @{blk} merges two entries "
                            f"(or add \"whole\": true in joins if @{blk} is genuinely one unbroken continuation)"
                        )
                prev[2], prev[3] = blk, n
            else:
                cont_end = trim_right(text, block_cuts[0], 0)
                if cont_end <= 0:
                    raise ValueError(f"empty continuation before cut on @{blk}")
                prev[2], prev[3] = blk, cont_end
                emit_splits(blk, text, block_cuts)
        else:
            if block_cuts and (intervals or existing_copy):
                first_cut = block_cuts[0]
                left = text[:first_cut].strip()
                if (
                    left
                    and not (numbered and NUMBER.match(left))
                    and (_URL_DOI_PREFIX_RE.match(left) or left[0].islower() or left[0] in "(,;)]")
                ):
                    before_str = cuts_before[(blk, first_cut)]
                    end_hint = _fragment_end_hint(left)
                    bare_join_errors.append(
                        f"block @{blk} cut before {before_str!r} leaves a continuation fragment {_block_preview(left, limit=120)} as an orphan item — "
                        f"replace this cut with partial join joins: [{{\"block\": {blk}, \"through\": {json.dumps(end_hint, ensure_ascii=False)}}}] "
                        f"so the fragment attaches to the previous item and {before_str!r} starts the next item. "
                        "Keep all other valid cuts unchanged; do NOT add any other block to joins."
                    )
            elif not block_cuts and blk not in keep_whole_set:
                stripped = text.strip()
                if (intervals or existing_copy) and len(stripped) >= 100 and _URL_DOI_PREFIX_RE.match(stripped):
                    sent_match = _SENTENCE_NEW_ENTRY_RE.search(stripped)
                    if sent_match is not None and len(stripped) - (sent_match.end() - 1) >= 30:
                        end_hint = _fragment_end_hint(stripped[: sent_match.start() + 1].strip())
                        bare_join_errors.append(
                            f"block @{blk} starts with a URL/DOI continuation followed by a new entry "
                            f"({_block_preview(stripped)}) — use partial join "
                            f"joins: [{{\"block\": {blk}, \"through\": {json.dumps(end_hint, ensure_ascii=False)}}}] "
                            f"(or add \"keepWhole\": [{blk}] if @{blk} is genuinely one unbroken item)"
                        )
                elif (merged_at := _find_internal_url_merged_entry(text)) is not None:
                    before_hint = _entry_start_hint(text, merged_at)
                    bare_join_errors.append(
                        f"block @{blk} appears to merge two entries after an internal URL/DOI "
                        f"({_block_preview(stripped)}) — split with "
                        f"cuts: [{{\"block\": {blk}, \"before\": {json.dumps(before_hint, ensure_ascii=False)}}}] "
                        f"(or add \"keepWhole\": [{blk}] if @{blk} is genuinely one unbroken item)"
                    )
            emit_splits(blk, text, [0, *block_cuts])

    if numbered:
        check_intervals = intervals[1:] if extended_existing else intervals
        if check_intervals:
            missing_prefix = [
                iv for iv in check_intervals
                if not NUMBER.match(source_tools.passages[iv[0] - 1].text[iv[1] :])
            ]
            if missing_prefix and (
                missing_prefix[0] is check_intervals[0]
                or len(missing_prefix) * 2 >= len(check_intervals)
            ):
                bare_join_errors.insert(
                    0,
                    "range has number='prefix' but blocks have no leading numeric labels — "
                    "use number='absent' (or omit 'number')",
                )

    if bare_join_errors:
        raise ValueError("; ".join(bare_join_errors) + " Keep all other valid joins and cuts unchanged.")

    if extended_existing:
        ext_start_blk, ext_start_off, ext_end_blk, ext_end_off = intervals.pop(0)
        extended_ptr = _format_span_pointer(ext_start_blk, ext_start_off, ext_end_blk, ext_end_off, source_tools)
        if text_field is not None:
            existing_copy[-1][text_field] = extended_ptr
        else:
            existing_copy[-1] = extended_ptr

    new_entries: list[Any] = []
    for start_blk, start_off, end_blk, end_off in intervals:
        num_ptr: str | None = None
        if numbered:
            first_text = source_tools.passages[start_blk - 1].text
            match = NUMBER.match(first_text[start_off:])
            if not match:
                raise ValueError(f"missing printed list label at @{start_blk}")
            digits = next(k for k in range(1, 4) if match[k] is not None)
            num_ptr = f"@{start_blk}[{start_off + match.start(digits)}:{start_off + match.end(digits)}]"
            start_off += match.end()
            if start_blk == end_blk and start_off >= end_off:
                raise ValueError(f"empty item text after list label at @{start_blk}")
        ptr = _format_span_pointer(start_blk, start_off, end_blk, end_off, source_tools)
        if text_field is not None:
            entry: dict[str, Any] = {text_field: ptr}
            if num_field is not None and num_ptr is not None:
                entry[num_field] = num_ptr
            new_entries.append(entry)
        else:
            new_entries.append(ptr)

    return new_entries if replace_existing else [*existing_copy, *new_entries]


def compile_record(
    raw_record: dict,
    schema: Schema,
    evidence: Evidence,
    *,
    source_name: str | None = None,
    source_tools: SourceTools | None = None,
    allow_legacy_verbatim: bool = False,
    legacy_verbatim: dict[tuple[str, ...], set[str]] | None = None,
    legacy_collector: dict[tuple[str, ...], set[str]] | None = None,
    written_prefixes: set[tuple[str | int, ...]] | None = None,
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

        try:
            blocked = bool(written_prefixes and any(err_path[: len(p)] == p for p in written_prefixes))
            val, link, segs = compile_leaf(
                raw_val,
                node,
                top,
                schema,
                schema_names,
                link_path,
                evidence,
                tools,
                allow_legacy_verbatim=allow_legacy_verbatim,
                legacy_verbatim=legacy_verbatim,
                legacy_collector=legacy_collector,
                legacy_blocked=blocked,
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


class ArticleCompiler:
    """Deep module owning schema lookup, checkpoint restoration, transactional save staging, and compilation."""

    def __init__(
        self,
        schema: Schema,
        evidence: Evidence,
        *,
        source_tools: SourceTools | None = None,
        indents: dict[str, int] | None = None,
    ):
        self.schema = schema
        self.evidence = evidence
        self.index = SchemaIndex(schema)
        self.source_tools = source_tools or SourceTools(evidence)
        self.indents = indents
        self._legacy_verbatim: dict[tuple[str, ...], set[str]] = {}

    def restore(self, seed_raw: dict[str, Any]) -> CompileOutcome:
        """Restore a persisted v3 checkpoint without erasing legacy unanchored verbatim-string values."""
        collected: dict[tuple[str, ...], set[str]] = {}
        outcome = compile_record(
            seed_raw,
            self.schema,
            self.evidence,
            source_name=self.evidence.source_name,
            source_tools=self.source_tools,
            allow_legacy_verbatim=True,
            legacy_collector=collected,
        )
        self._legacy_verbatim = collected
        return outcome

    def _compile(
        self,
        candidate: dict[str, Any],
        *,
        written_prefixes: set[tuple[str | int, ...]] | None = None,
    ) -> CompileOutcome:
        return compile_record(
            candidate,
            self.schema,
            self.evidence,
            source_name=self.evidence.source_name,
            source_tools=self.source_tools,
            legacy_verbatim=self._legacy_verbatim or None,
            written_prefixes=written_prefixes,
        )

    def _stage_item(
        self,
        candidate: dict[str, Any],
        item: Any,
        *,
        opened_pages: set[int] | None = None,
        page_to_file: dict[int, str] | None = None,
    ) -> tuple[tuple[str | int, ...], str, set[tuple[str | int, ...]]]:
        if not isinstance(item, dict) or "path" not in item:
            raise ValueError("each save item requires 'path' and one of 'value', 'append', or 'range'")
        has_value, has_append, has_range = "value" in item, "append" in item, "range" in item
        if sum((has_value, has_append, has_range)) != 1:
            raise ValueError("each save item requires 'path' and exactly one of 'value', 'append', or 'range'")
        if has_value:
            if not set(item) <= {"path", "value", "sources"}:
                raise ValueError("save item contains unexpected keys")
            mode = "value"
        elif has_append:
            if not set(item) <= {"path", "append", "sources"} or (
                "sources" in item and item["sources"] not in (None, [])
            ):
                raise ValueError(
                    "append save item only accepts 'path' and 'append' (put @N pointers directly inside append entries)"
                )
            mode = "append"
        else:
            if set(item) != {"path", "range"}:
                raise ValueError("range save item only accepts 'path' and 'range'")
            mode = "range"

        steps = self.index.parse_path(item["path"])
        if steps[0] in self.index.filename_names:
            raise ValueError("source-filename is populated automatically")
        target_node, is_element = self.index.resolve_name_steps(steps)

        if mode == "value":
            raw_sources = item.get("sources")
            if raw_sources is not None:
                is_pointer_val = (
                    isinstance(item["value"], str)
                    and item["value"].startswith("@")
                    and not item["value"].startswith("@@")
                )
                is_scalar = target_node.type not in ("object", "array") or (is_element and target_node.item_type is not None)
                if raw_sources == [] and (is_pointer_val or not is_scalar):
                    entry: Any = item["value"]
                else:
                    if not is_scalar:
                        raise ValueError("sources can only be attached to a scalar field")
                    entry = {"value": item["value"], "sources": raw_sources}
            else:
                entry = item["value"]
            require_storable(entry)
        elif mode == "append":
            if target_node.type != "array" or is_element:
                raise ValueError("append requires an array path")
            if not isinstance(item["append"], list) or not item["append"]:
                raise ValueError("append requires a non-empty array")
            require_storable(item["append"])
            entry = None
        else:
            if target_node.type != "array" or is_element:
                raise ValueError("range requires an array path")
            if not isinstance(item["range"], dict):
                raise ValueError("range must be an object")
            require_storable(item["range"])
            entry = None

        cur: Any = candidate
        nodes_so_far: list[str] = []
        for pos, step in enumerate(steps[:-1]):
            next_step = steps[pos + 1]
            if type(step) is str:
                if not isinstance(cur, dict):
                    raise ValueError(f"cannot access field {step!r} on non-object value")
                nodes_so_far.append(step)
                node = self.index.nodes_by_name[tuple(nodes_so_far)]
                default_container: Any = [] if node.type == "array" else {}
                if cur.get(step) is None or type(cur[step]) is not type(default_container):
                    cur[step] = default_container
                cur = cur[step]
            else:
                if not isinstance(cur, list) or step > len(cur):
                    raise ValueError(
                        f"array index {step} out of range (current length {len(cur) if isinstance(cur, list) else 0})"
                    )
                expected: Any = [] if type(next_step) is int else {}
                if step == len(cur):
                    cur.append(expected)
                elif cur[step] is None or type(cur[step]) is not type(expected):
                    raise ValueError(f"array element [{step}] is not a valid container")
                cur = cur[step]

        last = steps[-1]
        written: set[tuple[str | int, ...]] = {steps}
        if mode == "value":
            if type(last) is str:
                if not isinstance(cur, dict):
                    raise ValueError(f"cannot set field {last!r} on non-object value")
                cur[last] = deepcopy(entry)
            else:
                if not isinstance(cur, list) or last > len(cur):
                    raise ValueError(
                        f"array index {last} out of range (current length {len(cur) if isinstance(cur, list) else 0})"
                    )
                if last == len(cur):
                    cur.append(deepcopy(entry))
                else:
                    cur[last] = deepcopy(entry)
        else:
            if type(last) is not str or not isinstance(cur, dict):
                raise ValueError(f"{mode} requires a named array field")
            existing = cur.get(last)
            if existing is None:
                existing_list: list[Any] = []
            elif isinstance(existing, list):
                existing_list = existing
            else:
                raise ValueError("target array path does not hold a list")
            if mode == "append":
                old_len = len(existing_list)
                cur[last] = [*existing_list, *deepcopy(item["append"])]
                written = {(*steps, i) for i in range(old_len, len(cur[last]))}
            else:
                old_len = sum(1 for x in existing_list if x is not None)
                cur[last] = expand_block_range(
                    item["range"],
                    target_node,
                    existing_list,
                    self.source_tools,
                    indents=self.indents,
                    opened_pages=opened_pages,
                    page_to_file=page_to_file,
                )
                if not item["range"].get("replace", False):
                    written = {(*steps, i) for i in range(old_len, len(cur[last]))}
        return steps, mode, written

    def apply(
        self,
        raw_state: dict[str, Any],
        current_compiled: CompileOutcome,
        items: list[Any],
        *,
        opened_pages: set[int] | None = None,
        page_to_file: dict[int, str] | None = None,
    ) -> SaveBatch:
        """Apply save items with deterministic sequential per-item semantics and disjoint-field fast path."""
        def item_label(idx: int, item: Any) -> str:
            if isinstance(item, dict) and isinstance(item.get("path"), str):
                return item["path"]
            return f"items[{idx}]"

        # Fast path is provably identical to sequential per-item semantics iff staged top-level fields are pairwise disjoint.
        staged = deepcopy(raw_state)
        fast_ok: list[tuple[int, str, tuple[str | int, ...], str]] = []
        fast_errors: dict[int, tuple[str, str]] = {}
        touched_top: set[str] = set()
        fast_written: set[tuple[str | int, ...]] = set()
        disjoint = True

        for idx, item in enumerate(items):
            label = item_label(idx, item)
            top_key: str | None = None
            backup_present = False
            backup_val: Any = None
            try:
                if isinstance(item, dict) and "path" in item:
                    parsed = self.index.parse_path(item["path"])
                    top_key = str(parsed[0])
                    if top_key in touched_top:
                        disjoint = False
                        break
                    backup_present = top_key in staged
                    if backup_present:
                        backup_val = deepcopy(staged[top_key])
                steps, mode, written = self._stage_item(
                    staged, item, opened_pages=opened_pages, page_to_file=page_to_file
                )
                touched_top.add(str(steps[0]))
                fast_written.update(written)
                fast_ok.append((idx, label, steps, mode))
            except ValueError as err:
                if top_key is not None:
                    if backup_present:
                        staged[top_key] = backup_val
                    else:
                        staged.pop(top_key, None)
                fast_errors[idx] = (label, str(err))

        if disjoint:
            if not fast_ok:
                return SaveBatch(raw_state, current_compiled, [], fast_errors, changed=False)
            outcome = self._compile(staged, written_prefixes=fast_written)
            if not outcome.leaf_errors:
                return SaveBatch(outcome.raw, outcome, fast_ok, fast_errors, changed=outcome.raw != raw_state)

        # Canonical sequential per-item application with clean rollback on failure.
        working = raw_state
        working_compiled = current_compiled
        verified_ok: list[tuple[int, str, tuple[str | int, ...], str]] = []
        verified_errors: dict[int, tuple[str, str]] = {}
        for idx, item in enumerate(items):
            label = item_label(idx, item)
            try:
                candidate = deepcopy(working)
                steps, mode, written = self._stage_item(
                    candidate, item, opened_pages=opened_pages, page_to_file=page_to_file
                )
                outcome = self._compile(candidate, written_prefixes=written)
                if outcome.leaf_errors:
                    raise ValueError("; ".join(f"{format_name_path(p)}: {msg}" for p, msg in outcome.leaf_errors))
                working = outcome.raw
                working_compiled = outcome
                verified_ok.append((idx, label, steps, mode))
            except ValueError as err:
                verified_errors[idx] = (label, str(err))
        return SaveBatch(working, working_compiled, verified_ok, verified_errors, changed=working != raw_state)
