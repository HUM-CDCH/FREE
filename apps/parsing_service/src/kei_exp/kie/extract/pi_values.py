"""Schema indexing, anchor-only materialization, and recursive assembly for Pi Article extraction."""
from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import date
from decimal import Decimal
import math
import re
from typing import Any

from kei_exp.kie.extract import calculation
from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.grounding import _MONTHS, _NUMBER as _PRINTED_NUMBER, _JOINED
from kei_exp.kie.extract.locate import JOINERS, _after, _before, _bounded, _whole_number, forms, normalise
from kei_exp.kie.extract.schema import EvidencePolicy, Node, Schema, evidence_policy, typed
from kei_exp.kie.extract.source_batch import source_link
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.extract.stages import Link
from kei_exp.kie.passages import Evidence

_ISO_DATE = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})")
_DMY_DATE = re.compile(r"([0-9]{1,2})[ \u00a0\u202f]+([A-Za-z]+)[ \u00a0\u202f]+([0-9]{4})")
_MDY_DATE = re.compile(r"([A-Za-z]+)[ \u00a0\u202f]+([0-9]{1,2}),?[ \u00a0\u202f]+([0-9]{4})")
_ENGLISH_MONTHS = {name.casefold(): number for number, name in enumerate(_MONTHS[0], 1)}
_ALL_MONTHS = {
    **_ENGLISH_MONTHS,
    **{name.casefold(): number for number, name in enumerate(_MONTHS[1], 1)},
}
_OPERAND_NUMBER = re.compile(r"[+\-−]?[0-9]+(?:[.,][0-9]+)?")
_AMBIGUOUS_THOUSANDS = re.compile(r"[+\-−]?[0-9]{1,3}[.,][0-9]{3}")
_SIGNS = "+-\u2212\u2013"
_MAX_SAFE_INT = 2**53 - 1


@dataclass(frozen=True)
class Target:
    """One addressable scalar leaf in an Article schema."""
    schema_path: tuple[str, ...]
    name_path: tuple[str, ...]
    top_node: Node
    leaf_node: Node
    array_depths: tuple[int, ...]
    policy: EvidencePolicy
    value_source: str | None


def _validate_occurrence_key(key: Any) -> str | int:
    if type(key) is int and key >= 0:
        return key
    if type(key) is str and key.strip():
        return key
    raise ValueError("occurrence key must be a nonnegative integer or nonempty string")


def _normalize_occurrence(occurrence: Any) -> tuple[str | int, ...]:
    if occurrence is None:
        return ()
    if isinstance(occurrence, list):
        return tuple(_validate_occurrence_key(item) for item in occurrence)
    return (_validate_occurrence_key(occurrence),)


class SchemaIndex:
    """Validates a document-scoped Article schema and resolves field/path/occurrence proposals."""

    def __init__(self, schema: Schema):
        if schema.record_scope != "document":
            raise ValueError("the Pi Article pilot requires document Record Scope")
        self.schema = schema
        self.nodes = {node.id: node for node in schema.nodes}
        self.filename_ids: set[str] = set()
        self.filename_nodes: list[Node] = []
        self.targets: list[Target] = []
        self.by_id_path: dict[tuple[str, ...], Target] = {}
        self.by_unique_leaf_id: dict[str, Target] = {}
        self.ambiguous_leaf_ids: set[str] = set()
        self.top_extractable_ids: list[str] = []

        self._check_unique_ids(schema.nodes)
        for top in schema.nodes:
            if top.value_source == "source-filename":
                self.filename_ids.add(top.id)
                self.filename_nodes.append(top)
                continue
            before = len(self.targets)
            self._collect(top, top, (top.id,), (top.name,), ())
            if len(self.targets) > before:
                self.top_extractable_ids.append(top.id)

        counts: dict[str, int] = {}
        for target in self.targets:
            leaf_id = target.leaf_node.id
            counts[leaf_id] = counts.get(leaf_id, 0) + 1
        self.ambiguous_leaf_ids = {leaf_id for leaf_id, count in counts.items() if count > 1}
        self.by_unique_leaf_id = {
            target.leaf_node.id: target
            for target in self.targets
            if target.leaf_node.id not in self.ambiguous_leaf_ids
        }
        self.by_id_path = {target.schema_path: target for target in self.targets}

    @classmethod
    def _check_unique_ids(cls, nodes: list[Node]) -> None:
        if len({node.id for node in nodes}) != len(nodes):
            raise ValueError("Pi Article requires unique field IDs")
        for node in nodes:
            if node.children:
                cls._check_unique_ids(node.children)

    def _collect(
        self,
        top: Node,
        node: Node,
        schema_path: tuple[str, ...],
        name_path: tuple[str, ...],
        array_depths: tuple[int, ...],
    ) -> None:
        if node.type == "object":
            for child in node.children or ():
                self._collect(top, child, (*schema_path, child.id), (*name_path, child.name), array_depths)
            return
        if node.type == "array":
            next_depths = (*array_depths, len(schema_path) - 1)
            if node.item_type is not None:
                leaf = Node(
                    id=node.id,
                    name=node.name,
                    type=node.item_type,
                    **({"description": node.description} if node.description is not None else {}),
                    **({"description_source": node.description_source} if node.description_source is not None else {}),
                    **({"evidence_policy": node.evidence_policy} if node.evidence_policy is not None else {}),
                )
                policy = evidence_policy(self.schema.nodes, name_path)
                self.targets.append(
                    Target(schema_path, name_path, top, leaf, next_depths, policy, top.value_source)
                )
            else:
                for child in node.children or ():
                    self._collect(top, child, (*schema_path, child.id), (*name_path, child.name), next_depths)
            return
        policy = evidence_policy(self.schema.nodes, name_path)
        self.targets.append(Target(schema_path, name_path, top, node, array_depths, policy, top.value_source))

    def resolve_target(
        self,
        field: str | None,
        path: list[str | int] | None,
        occurrence: str | int | list[str | int] | None,
    ) -> tuple[Target, tuple[str | int, ...]]:
        if (field is not None) == (path is not None):
            raise ValueError("provide either field or path")
        explicit_occ = _normalize_occurrence(occurrence)

        if field is not None:
            if field in self.filename_ids:
                raise ValueError("source-filename fields are populated automatically by FREE")
            if field in self.ambiguous_leaf_ids:
                raise ValueError("ambiguous leaf field ID; use path with schema node IDs")
            target = self.by_unique_leaf_id.get(field)
            if target is None:
                raise ValueError("proposal does not fit its schema field")
            occurrences = explicit_occ
        else:
            assert path is not None
            if not path:
                raise ValueError("proposal path cannot be empty")
            if type(path[0]) is str and path[0] in self.filename_ids:
                raise ValueError("source-filename fields are populated automatically by FREE")
            schema_path: list[str] = []
            inline_occ: list[str | int] = []
            current_nodes = self.schema.nodes
            index = 0
            leaf_reached = False
            while index < len(path):
                if leaf_reached:
                    raise ValueError("proposal path extends past a scalar field")
                step = path[index]
                if type(step) is not str:
                    raise ValueError("proposal path must address schema nodes by ID")
                node = next((item for item in current_nodes if item.id == step), None)
                if node is None:
                    raise ValueError("proposal does not fit its schema field")
                schema_path.append(node.id)
                index += 1
                if node.type == "object":
                    current_nodes = node.children or []
                elif node.type == "array":
                    if node.item_type is not None:
                        leaf_reached = True
                        if index < len(path):
                            if explicit_occ:
                                raise ValueError("provide occurrence either in path or in occurrence, not both")
                            inline_occ.append(_validate_occurrence_key(path[index]))
                            index += 1
                    else:
                        if not explicit_occ:
                            if index >= len(path):
                                raise ValueError("proposal path ends at an object array without a leaf field")
                            inline_occ.append(_validate_occurrence_key(path[index]))
                            index += 1
                        current_nodes = node.children or []
                else:
                    leaf_reached = True
            target = self.by_id_path.get(tuple(schema_path))
            if target is None:
                raise ValueError("proposal path must address a scalar schema field")
            occurrences = explicit_occ if explicit_occ else tuple(inline_occ)

        if not target.array_depths and occurrences:
            raise ValueError("occurrence is allowed only for fields inside an array")
        if len(occurrences) != len(target.array_depths):
            raise ValueError(f"expected {len(target.array_depths)} occurrence key(s) for this array field")
        return target, occurrences


def parse_supported_date(raw: str) -> str | None:
    """Normalize ISO and unambiguous English/Italian full-month dates to YYYY-MM-DD."""
    iso = _ISO_DATE.fullmatch(raw)
    if iso:
        try:
            return date(int(iso[1]), int(iso[2]), int(iso[3])).isoformat()
        except ValueError:
            return None
    dmy = _DMY_DATE.fullmatch(raw)
    if dmy:
        month = _ALL_MONTHS.get(dmy[2].casefold())
        if month is None:
            return None
        try:
            return date(int(dmy[3]), month, int(dmy[1])).isoformat()
        except ValueError:
            return None
    mdy = _MDY_DATE.fullmatch(raw)
    if mdy:
        month = _ENGLISH_MONTHS.get(mdy[1].casefold())
        if month is None:
            return None
        try:
            return date(int(mdy[3]), month, int(mdy[2])).isoformat()
        except ValueError:
            return None
    return None


def parse_number_readings(raw: str) -> tuple[set[Decimal], bool]:
    """Parse a printed number into candidate Decimals and whether the reading is unambiguous."""
    if not raw:
        return set(), False
    negative = raw[0] in "-\u2212\u2013"
    unsigned = raw[1:] if raw[0] in _SIGNS else raw
    match = _PRINTED_NUMBER.fullmatch(unsigned)
    if not match or match["exponent"]:
        return set(), False
    number = match["number"]
    if any(joiner in number for joiner in JOINERS):
        return set(), False
    whole = re.sub(r"[\s'\u2019]", "", number)
    parts = _JOINED.split(number)
    separators = re.findall("[.,]", whole)
    groups = re.split("[.,]", whole)
    if not separators:
        readings = {Decimal(whole)}
    elif len(set(separators)) == 2:
        grouped = 1 <= len(groups[0]) <= 3 and all(len(group) == 3 for group in groups[1:-1])
        readings = (
            {Decimal("".join(groups[:-1]) + "." + groups[-1])}
            if grouped and separators.count(separators[-1]) == 1
            else set()
        )
    else:
        grouped = 1 <= len(groups[0]) <= 3 and all(len(group) == 3 for group in groups[1:-1])
        readings = {Decimal(whole.replace(",", "."))} if len(separators) == 1 else set()
        if grouped and len(groups[-1]) == 3:
            readings.add(Decimal("".join(groups)))
    if negative:
        readings = {-reading for reading in readings}
    return readings, len(readings) == 1 and len(parts) == 1


def _to_json_number(decimal_value: Decimal, kind: str) -> int | float:
    if kind == "integer":
        if decimal_value != decimal_value.to_integral_value():
            raise ValueError("selected number is not an integer")
        integer = int(decimal_value)
        if abs(integer) > _MAX_SAFE_INT:
            raise ValueError("selected integer exceeds safe JSON range")
        return integer
    if decimal_value == decimal_value.to_integral_value():
        integer = int(decimal_value)
        if abs(integer) <= _MAX_SAFE_INT:
            return integer
    number = float(decimal_value)
    if not math.isfinite(number):
        raise ValueError("selected number is not finite")
    return number


def materialize_from_span(
    leaf_node: Node,
    selected: dict,
    evidence: Evidence,
    cell: Any,
    explicit_value: Any,
) -> tuple[Any, bool]:
    """Materialize or verify a typed scalar value from a canonical span selection.

    Returns ``(value, verbatim)`` where ``verbatim`` indicates exact or unambiguously normalized
    source equivalence suitable for a verbatim evidence link.
    """
    raw = "\n".join(selected["raw"])
    first = evidence.by_id(selected["spans"][0]["segment"])
    span0 = selected["spans"][0]
    text, base = (cell.text, cell.start) if cell is not None else (first.text, 0)
    a, b = span0["start"] - base, span0["end"] - base
    kind = leaf_node.type

    if kind in {"verbatim-string", "string"} and leaf_node.allowed_values is None:
        if explicit_value is None:
            if not typed(raw, leaf_node):
                raise ValueError("selected text is empty")
            return raw, True
        if not typed(explicit_value, leaf_node):
            raise ValueError("proposal does not fit its schema field")
        if raw not in forms(explicit_value):
            raise ValueError("proposed value differs from its canonical text")
        return explicit_value, True

    if kind == "string" and leaf_node.allowed_values is not None:
        if explicit_value is None:
            if raw in leaf_node.allowed_values:
                return raw, True
            norm_raw = normalise(raw).text
            matches = [choice for choice in leaf_node.allowed_values if normalise(choice).text == norm_raw]
            if len(matches) == 1:
                return matches[0], raw == matches[0]
            raise ValueError("selection does not uniquely match an allowedValues choice; pass value explicitly with anchor")
        if not typed(explicit_value, leaf_node):
            raise ValueError("proposal does not fit its schema field")
        return explicit_value, raw in forms(explicit_value)

    if kind in {"integer", "number"}:
        if (
            len(selected["spans"]) != 1
            or not _bounded(text, a, b)
            or not _whole_number(text, a, b, raw.startswith(("+", "-", "\u2212", "\u2013")))
        ):
            raise ValueError("the selection is a fragment of a printed value")
        readings, unambiguous = parse_number_readings(raw)
        if explicit_value is None:
            if not readings:
                raise ValueError("selected text is not a valid number")
            if not unambiguous:
                raise ValueError("selected number is ambiguous; pass value explicitly with anchor")
            (decimal_value,) = readings
            return _to_json_number(decimal_value, kind), True
        if not typed(explicit_value, leaf_node):
            raise ValueError("proposal does not fit its schema field")
        if raw in forms(explicit_value):
            return explicit_value, True
        target_decimal = Decimal(repr(explicit_value))
        if target_decimal not in readings:
            raise ValueError("proposed value differs from its canonical text")
        return explicit_value, unambiguous

    if kind == "boolean":
        single_bounded = len(selected["spans"]) == 1 and _bounded(text, a, b)
        if explicit_value is None:
            if not single_bounded:
                raise ValueError("the selection is a fragment of a printed value")
            lowered = raw.casefold()
            if lowered == "true":
                return True, True
            if lowered == "false":
                return False, True
            raise ValueError("selected text is not a literal boolean; pass value explicitly with anchor")
        if not typed(explicit_value, leaf_node):
            raise ValueError("proposal does not fit its schema field")
        if raw in forms(explicit_value):
            if not single_bounded:
                raise ValueError("the selection is a fragment of a printed value")
            return explicit_value, True
        if single_bounded and raw.casefold() in ("true", "false"):
            raise ValueError("proposed value differs from its canonical text")
        return explicit_value, False

    if kind == "date":
        single_bounded = len(selected["spans"]) == 1 and _bounded(text, a, b)
        parsed = parse_supported_date(raw) if single_bounded else None
        if explicit_value is None:
            if parsed is None:
                raise ValueError("selected date cannot be unambiguously normalized; pass value explicitly with anchor")
            return parsed, True
        if not typed(explicit_value, leaf_node):
            raise ValueError("proposal does not fit its schema field")
        if raw == explicit_value:
            return explicit_value, True
        if parsed is not None:
            if parsed == explicit_value:
                return explicit_value, True
            raise ValueError("proposed value differs from its canonical text")
        return explicit_value, False

    raise ValueError("proposal does not fit its schema field")


def evaluate_operands(
    leaf_node: Node,
    left_sel: dict,
    right_sel: dict,
    evidence: Evidence,
) -> tuple[int | float, list[dict]]:
    """Verify two distinct numeric operand anchors and evaluate the field's declared calculation."""
    from fractions import Fraction

    operands: list[tuple[dict, Fraction]] = []
    for selected in (left_sel, right_sel):
        if len(selected["spans"]) != 1:
            raise ValueError("operand must be a single contiguous numeric span")
        span_dict = selected["spans"][0]
        raw = "\n".join(selected["raw"])
        if len(raw) > 64 or not _OPERAND_NUMBER.fullmatch(raw):
            raise ValueError("expected an ungrouped decimal operand")
        if _AMBIGUOUS_THOUSANDS.fullmatch(raw):
            raise ValueError("ambiguous decimal or thousands separator")
        passage = evidence.by_id(span_dict["segment"])
        cell_id = selected.get("cell")
        cell = next(c for c in passage.table.cells if c.cell_id == cell_id) if cell_id is not None else None
        text, base = (cell.text, cell.start) if cell is not None else (passage.text, 0)
        a, b = span_dict["start"] - base, span_dict["end"] - base
        if not _bounded(text, a, b) or not _whole_number(text, a, b, raw[0] in "+-−"):
            raise ValueError("operand is part of another number")
        before, after = _before(passage.text, span_dict["start"]), _after(passage.text, span_dict["end"])
        if after >= 0 and (
            passage.text[after] in "%‰"
            or (before >= 0 and passage.text[before] == "(" and passage.text[after] == ")")
        ):
            raise ValueError("ambiguous sign or scaled operand")
        operands.append((span_dict, Fraction(raw.replace("−", "-").replace(",", "."))))

    if operands[0][0] == operands[1][0]:
        raise ValueError("the operands repeat the same printing")
    value = calculation.evaluate(leaf_node.calculation, operands, leaf_node.type)
    return value, [operands[0][0], operands[1][0]]


def build_span_link(
    name_path: tuple[str | int, ...],
    selected: dict,
    source_tools: SourceTools,
    cell: Any,
    *,
    verbatim: bool,
) -> dict:
    """Build a Link dict conforming to `evidenceSchema` (`packages/extraction/src/kei-evidence.ts`)."""
    raw = "\n".join(selected["raw"])
    link = source_link(
        name_path,
        {**selected, "value": raw, "cell": cell},
        source_tools,
        raw=True,
        allow_table_fragment=True,
    )
    if not verbatim:
        if len(selected["spans"]) > 1:
            # Multi-span non-verbatim links must use context rather than location (kei-evidence.ts).
            link = replace(link, verbatim=False, location=None, context=tuple(selected["spans"]))
        else:
            link = replace(link, verbatim=False)
    return link_json(link)


def build_derived_link(
    name_path: tuple[str | int, ...],
    context_spans: list[dict],
    evidence: Evidence,
) -> dict:
    """Build a non-verbatim model Link carrying ordered premise/operand context spans."""
    primary = evidence.by_id(context_spans[0]["segment"])
    link = Link(
        ("records", 0, *name_path),
        primary.id,
        primary.page,
        primary.bbox_pt,
        False,
        "model",
        precision=primary.precision,
        context=tuple(context_spans),
    )
    return link_json(link)


def _candidate_location(candidate: dict) -> tuple[tuple[str, ...], tuple[str | int, ...]]:
    schema_path = tuple(candidate.get("schemaPath") or (candidate["fieldId"],))
    occurrences = tuple(candidate.get("occurrences") or ())
    return schema_path, occurrences


def assemble_proposals(
    schema: Schema,
    candidates: list[dict] | Any,
    *,
    source_name: str | None = None,
) -> dict[str, Any]:
    """Compile committed Pi candidates into the full Article tree, Evidence links, and disagreements."""
    grouped: dict[tuple[tuple[str, ...], tuple[str | int, ...]], list[dict]] = {}
    occurrence_order: dict[tuple[tuple[str, ...], tuple[str | int, ...]], list[str | int]] = {}
    for candidate in candidates:
        schema_path, occurrences = _candidate_location(candidate)
        grouped.setdefault((schema_path, occurrences), []).append(candidate)
        # Register each occurrence key at every enclosing array depth in first-appearance order.
        node_list = schema.nodes
        depth_occ_index = 0
        for depth, step in enumerate(schema_path):
            node = next(item for item in node_list if item.id == step)
            if node.type == "array":
                parent_occ = occurrences[:depth_occ_index]
                occ_key = occurrences[depth_occ_index]
                bucket = occurrence_order.setdefault((schema_path[: depth + 1], parent_occ), [])
                if occ_key not in bucket:
                    bucket.append(occ_key)
                depth_occ_index += 1
            node_list = node.children or []

    links: list[dict] = []
    record_disagreements: list[dict] = []
    document_disagreements: list[dict] = []
    record_field_ids: set[str] = set()
    document_field_ids: set[str] = set()
    item_segments: dict[tuple[str | int, ...], set[str]] = {}
    fields: dict[str, Any] = {}

    def build_node(
        node: Node,
        schema_path: tuple[str, ...],
        name_path: tuple[str | int, ...],
        occurrences: tuple[str | int, ...],
        top_node: Node,
    ) -> tuple[Any, bool, set[str]]:
        if node.type == "object":
            children_vals: dict[str, Any] = {}
            any_produced = False
            all_segments: set[str] = set()
            for child in node.children or ():
                val, child_produced, child_segs = build_node(
                    child,
                    (*schema_path, child.id),
                    (*name_path, child.name),
                    occurrences,
                    top_node,
                )
                children_vals[child.name] = val
                any_produced |= child_produced
                all_segments.update(child_segs)
            if not any_produced:
                return None, False, set()
            return children_vals, True, all_segments

        if node.type == "array":
            occ_keys = occurrence_order.get((schema_path, occurrences), [])
            if not occ_keys:
                return None, False, set()
            items: list[Any] = []
            all_segments = set()
            for index, occ_key in enumerate(occ_keys):
                elem_name_path = (*name_path, index)
                elem_occurrences = (*occurrences, occ_key)
                if node.item_type is not None:
                    leaf = Node(
                        id=node.id,
                        name=node.name,
                        type=node.item_type,
                        **({"evidence_policy": node.evidence_policy} if node.evidence_policy is not None else {}),
                    )
                    item_val, _, item_segs = build_scalar(
                        leaf, schema_path, elem_name_path, elem_occurrences, top_node, in_array=True
                    )
                else:
                    children_vals = {}
                    item_segs = set()
                    for child in node.children or ():
                        c_val, _, c_segs = build_node(
                            child,
                            (*schema_path, child.id),
                            (*elem_name_path, child.name),
                            elem_occurrences,
                            top_node,
                        )
                        children_vals[child.name] = c_val
                        item_segs.update(c_segs)
                    item_val = children_vals
                if top_node.value_source is None and item_segs:
                    item_segments[("records", 0, *elem_name_path)] = item_segs
                items.append(item_val)
                all_segments.update(item_segs)
            return items, True, all_segments

        return build_scalar(node, schema_path, name_path, occurrences, top_node, in_array=bool(occurrences))

    def build_scalar(
        node: Node,
        schema_path: tuple[str, ...],
        name_path: tuple[str | int, ...],
        occurrences: tuple[str | int, ...],
        top_node: Node,
        *,
        in_array: bool,
    ) -> tuple[Any, bool, set[str]]:
        items = grouped.get((schema_path, occurrences), [])
        if not items:
            return None, False, set()
        alternatives: dict[Any, dict[str, Any]] = {}
        all_segments: set[str] = set()
        for candidate in items:
            value = candidate["value"]
            group = alternatives.setdefault(scalar_key(value), {"value": value, "segments": {}})
            group["segments"].update(dict.fromkeys(candidate["readIn"]))
            all_segments.update(candidate["readIn"])
            if top_node.value_source is None and candidate.get("evidence"):
                links.append({**candidate["evidence"], "path": ["records", 0, *name_path]})
        readings = [{"value": alt["value"], "segments": list(alt["segments"])} for alt in alternatives.values()]
        if len(readings) == 1:
            return readings[0]["value"], True, all_segments
        if in_array:
            raise ValueError("array occurrences cannot hold conflicting scalar values")
        disagreement = {"path": list(schema_path), "names": list(name_path), "alternatives": readings}
        if top_node.value_source == "document":
            document_disagreements.append(disagreement)
        else:
            record_disagreements.append(disagreement)
        return None, True, all_segments

    for top in schema.nodes:
        if top.value_source == "source-filename":
            if isinstance(source_name, str) and source_name.strip():
                fields[top.name] = source_name
                document_field_ids.add(top.id)
            else:
                fields[top.name] = None
            continue
        val, produced, _ = build_node(top, (top.id,), (top.name,), (), top)
        fields[top.name] = val
        if produced:
            if top.value_source == "document":
                document_field_ids.add(top.id)
            else:
                record_field_ids.add(top.id)

    return {
        "fields": fields,
        "links": links,
        "record_disagreements": record_disagreements,
        "document_disagreements": document_disagreements,
        "disagreements": [*record_disagreements, *document_disagreements],
        "record_field_ids": record_field_ids,
        "document_field_ids": document_field_ids,
        "item_segments": item_segments,
    }
