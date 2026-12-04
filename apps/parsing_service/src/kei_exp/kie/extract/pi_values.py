"""Schema indexing, anchor-only materialization, and recursive assembly for Pi Article extraction."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, replace
from decimal import Decimal
import math
from os.path import commonprefix
import re
from typing import Any

from kei_exp.kie.blocks import Span
from kei_exp.kie.extract import calculation
from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import digest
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
    """One addressable scalar leaf in an Article schema."""
    schema_path: tuple[str, ...]
    name_path: tuple[str, ...]
    top_node: Node
    leaf_node: Node
    array_depths: tuple[int, ...]
    policy: EvidencePolicy

    def place(self, keys):
        """Return the addressable field or the first list whose key was omitted."""
        path, keys = [], iter(keys)
        for depth, node_id in enumerate(self.schema_path):
            path.append(node_id)
            if depth in self.array_depths:
                key = next(keys, None)
                if key is None:
                    break
                path.append(key)
        return tuple(path)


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
        self.nodes: dict[tuple[str, ...], Node] = {}
        self.filename_ids = {node.id for node in schema.filename_nodes}
        self.by_id_path: dict[tuple[str, ...], Target] = {}
        self.by_leaf_id: dict[str, list[Target]] = defaultdict(list)

        self._check_unique_ids(schema.nodes)
        for top in schema.nodes:
            if top.id not in self.filename_ids:
                self._collect(top, top, (top.id,), (top.name,), ())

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
        self.nodes[schema_path] = node
        if node.type == "array":
            array_depths = (*array_depths, len(schema_path) - 1)
        if node.children is not None:
            for child in node.children:
                self._collect(top, child, (*schema_path, child.id), (*name_path, child.name), array_depths)
            return
        leaf = node.model_copy(update={"type": node.item_type, "item_type": None}) if node.item_type else node
        target = Target(schema_path, name_path, top, leaf, array_depths, evidence_policy(self.schema.nodes, name_path))
        self.by_id_path[schema_path] = target
        self.by_leaf_id[leaf.id].append(target)

    def resolve_target(
        self,
        field: str | None,
        path: list[str | int] | None,
        occurrence: str | int | list[str | int] | None,
        *, allow_missing_occurrences: bool = False,
    ) -> tuple[Target, tuple[str | int, ...]]:
        if (field is not None) == (path is not None):
            raise ValueError("provide either field or path")
        explicit_occ = _normalize_occurrence(occurrence)

        if field is not None:
            if field in self.filename_ids:
                raise ValueError("source-filename fields are populated automatically by FREE")
            matches = self.by_leaf_id.get(field, ())
            if not matches:
                raise ValueError("proposal does not fit its schema field")
            if len(matches) > 1:
                raise ValueError("ambiguous leaf field ID; use path with schema node IDs")
            target, = matches
            occurrences = explicit_occ
        else:
            assert path is not None
            if not path:
                raise ValueError("proposal path cannot be empty")
            if type(path[0]) is str and path[0] in self.filename_ids:
                raise ValueError("source-filename fields are populated automatically by FREE")
            schema_path = []
            inline_occ = []
            steps = iter(path)
            for step in steps:
                if type(step) is not str:
                    raise ValueError("proposal path must address schema nodes by ID")
                schema_path.append(step)
                node = self.nodes.get(tuple(schema_path))
                if node is None:
                    raise ValueError("proposal does not fit its schema field")
                if node.type == "array" and not explicit_occ:
                    key = next(steps, None)
                    if key is not None:
                        inline_occ.append(_validate_occurrence_key(key))
            target = self.by_id_path.get(tuple(schema_path))
            if target is None:
                raise ValueError("proposal path must address a scalar schema field")
            occurrences = explicit_occ or tuple(inline_occ)

        if not target.array_depths and occurrences:
            raise ValueError("occurrence is allowed only for fields inside an array")
        if len(occurrences) > len(target.array_depths) or (not allow_missing_occurrences and len(occurrences) < len(target.array_depths)):
            raise ValueError(f"expected {len(target.array_depths)} occurrence key(s) for this array field")
        return target, occurrences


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


def _matching_transcription(raw: str, supplied: str) -> bool:
    """Compare the whole supplied quote, allowing a local typing error without searching for another source."""
    a, b = normalise(raw).text, normalise(supplied).text
    if a == b:
        return True
    if min(len(a), len(b)) < 5 or abs(len(a) - len(b)) > 2:
        return False
    start = len(commonprefix((a, b)))
    end = len(commonprefix((a[start:][::-1], b[start:][::-1])))
    return max(len(a), len(b)) - start - end <= 2


def materialize_from_span(
    leaf_node: Node,
    selected: dict,
    evidence: Evidence,
    cell: Any,
    explicit_value: Any,
) -> tuple[Any, bool]:
    """Materialize or verify a typed scalar value from a canonical span selection.

    The boolean indicates deterministic equivalence of the typed value to the selected text.
    It cannot establish that the agent attributed this printing to the correct field or occurrence.
    """
    raw = "\n".join(selected["raw"])
    span = selected["spans"][0]
    passage = evidence.by_id(span["segment"])
    text, base = (cell.text, cell.start) if cell is not None else (passage.text, 0)
    start, end = span["start"] - base, span["end"] - base
    whole = len(selected["spans"]) == 1 and _bounded(text, start, end)
    kind = leaf_node.type
    if explicit_value is not None and not typed(explicit_value, leaf_node):
        raise ValueError("proposal does not fit its schema field")

    if kind in {"verbatim-string", "string"} and leaf_node.allowed_values is None:
        if not typed(raw, leaf_node):
            raise ValueError("selected text is empty")
        if explicit_value is None or explicit_value == raw:
            return raw, True
        if kind == "verbatim-string":
            if _matching_transcription(raw, explicit_value):
                return raw, True
            raise ValueError("the supplied quote differs from this span; check the source and propose its anchor alone")
        return explicit_value, normalise(raw).text == normalise(explicit_value).text

    if kind == "string" and leaf_node.allowed_values is not None:
        choices = leaf_node.allowed_values
        normalized = normalise(raw).text
        matches = [raw] if raw in choices else [
            choice for choice in choices if normalise(choice).text == normalized]
        if explicit_value is not None:
            return explicit_value, matches == [explicit_value]
        if len(matches) == 1:
            return matches[0], True
        raise ValueError("selection does not uniquely match an allowedValues choice; pass value explicitly with anchor")

    if kind in {"integer", "number"}:
        readings, unambiguous = parse_number_readings(raw)
        intact = _whole_number(text, start, end, raw.startswith(tuple(SIGNS + "+")))
        if not whole or not intact:
            # A number next to a unit can support an explicit reading, without claiming a unit conversion.
            unit_suffix = (len(selected["spans"]) == 1 and text[end:end + 1].isalpha()
                           and not re.match(r"[eE][+\-−]?\d", text[end:]) and _bounded(text[:end], start, end))
            if intact and unit_suffix and explicit_value is None and unambiguous:
                # The selector identifies the printed magnitude; the unit and its interpretation remain contextual.
                return _to_json_number(next(iter(readings)), kind), False
            if explicit_value is not None and (not readings or intact and unit_suffix and Decimal(repr(explicit_value)) in readings):
                return explicit_value, False
            raise ValueError("the selection is a fragment of a printed value")
        if explicit_value is not None:
            if readings and Decimal(repr(explicit_value)) not in readings:
                raise ValueError("proposed value differs from its canonical text")
            return explicit_value, unambiguous and not calculation.scaled_or_parenthesized(text, start, end)
        if not readings:
            raise ValueError("selected text is not a valid number")
        if not unambiguous:
            raise ValueError("selected number is ambiguous; pass value explicitly with anchor")
        (reading,) = readings
        value = _to_json_number(reading, kind)
        return value, Decimal(repr(value)) == reading and not calculation.scaled_or_parenthesized(text, start, end)

    if kind in {"boolean", "date"}:
        if kind == "date":
            parsed = parse_supported_date(raw) if whole else None
            hint = "selected date cannot be unambiguously normalized"
        else:
            parsed = {"true": True, "false": False}.get(raw.casefold()) if whole else None
            hint = "selected text is not a literal boolean"
        if parsed is None:
            if explicit_value is not None:
                return explicit_value, False
            raise ValueError(hint + "; pass value explicitly with anchor")
        if explicit_value is not None and explicit_value != parsed:
            raise ValueError("proposed value differs from its canonical text")
        return parsed, True

    raise ValueError("proposal does not fit its schema field")


def evaluate_operands(
    leaf_node: Node,
    left_sel: dict,
    right_sel: dict,
    evidence: Evidence,
) -> tuple[int | float, list[dict]]:
    """Evaluate the declared operation on two canonical selections using the Article operand rules."""
    operands = []
    for selected in (left_sel, right_sel):
        if len(selected["spans"]) != 1:
            raise ValueError("operand must be a single contiguous numeric span")
        span = selected["spans"][0]
        passage = evidence.by_id(span["segment"])
        text, base = passage.text, 0
        if selected.get("cell") is not None:
            cell = next(cell for cell in passage.table.cells if cell.cell_id == selected["cell"])
            text, base = cell.text, cell.start
        value = calculation.operand_value(text, span["start"] - base, span["end"] - base, allow_grouped=True)
        operands.append((span, value))
    if operands[0][0] == operands[1][0]:
        raise ValueError("the operands repeat the same printing")
    return calculation.evaluate(leaf_node.calculation, operands, leaf_node.type), [span for span, _ in operands]


def build_span_link(
    name_path: tuple[str | int, ...],
    selected: dict,
    source_tools: SourceTools,
    cell: Any,
    *,
    verbatim: bool,
    value: Any,
) -> dict:
    """Build a Link dict conforming to `evidenceSchema` (`packages/extraction/src/kei-evidence.ts`)."""
    raw = "\n".join(selected["raw"])
    literal = raw == (str(value).lower() if isinstance(value, bool) else str(value))
    contextual = not verbatim or (not literal and len(selected["spans"]) > 1)
    link = source_link(name_path, {**selected, "value": raw, "cell": cell}, source_tools,
                       raw=True, allow_table_fragment=True, contextual=contextual)
    return link_json(replace(link, verbatim=link.verbatim and literal))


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


def _intersect(left, right):
    return any(s == t and a < d and c < b for s, a, b in left for t, c, d in right)


class RepeatedPrinting(ValueError):
    def __init__(self, previous, reading):
        super().__init__("This printing already belongs to another occurrence. Reuse its key, select another "
                         "printing, or identify both rows with distinct row evidence.")
        self.previous = previous
        self.reading = reading


class OccurrenceEvidence:
    """Compare canonical printings at one leaf and justify shared evidence at the first differing list level."""

    def __init__(self, evidence, anchors, index, committed, staged):
        self.evidence = evidence
        self.anchors = anchors
        self.index = index
        self.by_leaf = defaultdict(list)
        self.by_row = defaultdict(lambda: defaultdict(list))
        self.printings = {}
        for claim in committed:
            path, keys = _candidate_location(claim)
            if keys and claim.get("sourceRef"):
                self.by_leaf[path].append(claim)
        for claim in (*committed, *staged):
            path, keys = _candidate_location(claim)
            link = claim.get("evidence") or {}
            if keys and claim.get("sourceRef") and (
                link.get("location") or link.get("context") and claim.get("anchor") and self._printing(claim)[1]
            ):
                self.by_row[keys][path].append(claim)

    def _printing(self, claim):
        if claim["id"] not in self.printings:
            spans = []
            for source in claim["sourceRef"]["spans"]:
                seg, a, b = source["segment"], source["start"], source["end"]
                text = self.evidence.by_id(seg).text
                while a < b and text[a].isspace():
                    a += 1
                while b > a and text[b - 1].isspace():
                    b -= 1
                if a < b:
                    spans.append((seg, a, b))
            spans = tuple(spans)
            literal = False
            if claim.get("anchor") and spans:
                # A wider selection may contain the same word, or two selections may overlap only in their margins.
                parts = [(seg, self.evidence.by_id(seg).text, Span(segment_id=seg, start=a, end=b))
                         for seg, a, b in spans]
                block = BlockText.of(parts)
                forms_of_value = forms(claim["value"])
                if block.text in forms_of_value:
                    literal = True
                else:
                    numeric = type(claim["value"]) in (int, float)
                    found = {tuple((s.segment_id, s.start, s.end) for s in match)
                             for form in forms_of_value for match in locate(block, form, numeric=numeric)}
                    if len(found) == 1:
                        spans = found.pop()
                        literal = True
            self.printings[claim["id"]] = spans, literal
        return self.printings[claim["id"]]

    def reading_id(self, claim, at=None):
        """Identify this typed reading at a particular occurrence and normalized printing."""
        value = claim["value"]
        if type(value) in (float, int):
            value = Decimal(str(value)).as_integer_ratio()
        return digest([_candidate_location(at or claim), self._printing(claim)[0], value])

    def _same_printing(self, left, right):
        if not any(a["segment"] == b["segment"] and a["start"] < b["end"] and b["start"] < a["end"]
                   for a in left["sourceRef"]["spans"] for b in right["sourceRef"]["spans"]):
            return False
        a, a_literal = self._printing(left)
        b, b_literal = self._printing(right)
        equal_values = scalar_key(left["value"]) == scalar_key(right["value"])
        if a == b and a:
            if equal_values or a_literal and b_literal:
                return True
            # One ambiguous numeric or calendar token can support competing readings.
            # A common narrative or set of premises alone does not make two values one printing.
            if len(a) == 1 and left.get("anchor") and right.get("anchor"):
                segment, start, end = a[0]
                token = self.evidence.by_id(segment).text[start:end]
                values = (left["value"], right["value"])
                if all(type(value) in (int, float) for value in values):
                    readings, _ = parse_number_readings(token)
                    return all(Decimal(repr(value)) in readings for value in values)
                dates = [parse_supported_date(value) if isinstance(value, str) else None for value in values]
                if all(dates):
                    parts = token.replace("/", "-").replace(".", "-").split("-")
                    if len(parts) == 3 and all(0 < len(x) <= 4 and x.isascii() and x.isdigit() for x in parts):
                        printed = sorted(int(part) for part in parts)
                        return all(printed == sorted(map(int, date.split("-")))
                                   or date[2:4] in parts and printed == sorted(map(int, date[2:].split("-")))
                                   for date in dates)
            return False
        if a_literal and b_literal or not equal_values:
            return False
        # All parts of two contextual anchors must overlap. One common premise or operand is insufficient.
        return (bool(a) and len(a) == len(b) and (len(a) == 1 or left.get("anchor") and right.get("anchor"))
                and all(_intersect((x,), (y,)) for x, y in zip(a, b)))

    def _cell(self, ref):
        if not ref or len(ref["spans"]) != 1:
            return None
        span, = ref["spans"]
        passage = self.evidence.by_id(span["segment"])
        if passage.table:
            for cell in passage.table.cells:
                if cell.start <= span["start"] and span["end"] <= cell.end:
                    return cell
        return None

    def _table_rows(self, shared, left, right):
        header = self._cell(shared)
        if not header or not left or not right:
            return False
        segment = shared["spans"][0]["segment"]
        if any(len(ref["spans"]) != 1 or ref["spans"][0]["segment"] != segment for ref in (left, right)):
            return False
        rows = [self._cell(ref) for ref in (left, right)]
        if any(not cell or cell.role == "row_section" for cell in rows):
            return False
        first, last = sorted(rows, key=lambda cell: cell.row)
        if first.row + first.rowspan <= last.row:
            return all(cell.role != "column_header" for cell in rows) and (
                header.role in {"column_header", "row_section"} and header.row < first.row
                or header.row <= first.row and last.row < header.row + header.rowspan)
        # A transposed attribute can span both identified columns or label them on their row.
        first, last = sorted(rows, key=lambda cell: cell.column)
        if first.row != last.row or first.column + first.colspan > last.column:
            return False
        return (header.column <= first.column and last.column + last.colspan <= header.column + header.colspan
                or header.role == "row_header" and header.column + header.colspan <= first.column
                and header.row <= first.row < header.row + header.rowspan)

    def _whole_label(self, claim, spans):
        if type(claim["value"]) in (int, float) and self._printing(claim)[1]:
            return True  # A printed quantity can be immediately followed by its unit.
        first, start, _ = spans[0]
        last, _, end = spans[-1]
        opening = self.evidence.by_id(first).text
        closing = self.evidence.by_id(last).text
        return _bounded(opening, start, len(opening)) and _bounded(closing, 0, end)

    def _distinct_rows(self, path, level, left, right):
        _, keys = _candidate_location(left)
        _, other = _candidate_location(right)
        row, other_row = keys[:level + 1], other[:level + 1]
        shared = left["sourceRef"]
        if self._table_rows(shared, self.anchors.get(keys[level]), self.anchors.get(other[level])):
            return True
        # Require a printed sibling of the same schema leaf in BOTH rows, at exactly this list nesting level.
        list_depth = self.index.by_id_path[path].array_depths[level] + 1
        left_fields = self.by_row.get(row, {})
        right_fields = self.by_row.get(other_row, {})
        support = self._printing(left)[0] + self._printing(right)[0]
        for field in left_fields.keys() & right_fields.keys():
            if field == path or field[:list_depth] != path[:list_depth]:
                continue
            left_claims, right_claims = left_fields[field], right_fields[field]
            for a in left_claims:
                a_spans = self._printing(a)[0]
                if _intersect(a_spans, support) or any(_intersect(a_spans, self._printing(b)[0]) for b in right_claims):
                    continue
                for b in right_claims:
                    b_spans = self._printing(b)[0]
                    if _intersect(b_spans, support) or any(_intersect(b_spans, self._printing(c)[0]) for c in left_claims):
                        continue
                    if self._cell(shared) is None:
                        # Two arbitrary fragments of one printed word cannot establish two prose rows.
                        if (scalar_key(a["value"]) != scalar_key(b["value"])
                                and self._whole_label(a, a_spans) and self._whole_label(b, b_spans)):
                            return True
                    elif self._table_rows(shared, a["sourceRef"], b["sourceRef"]):
                        return True
        return False

    def admit(self, candidate):
        path, keys = _candidate_location(candidate)
        if not keys or not candidate.get("sourceRef"):
            return
        previous = self.by_leaf[path]
        for other in previous:
            _, other_keys = _candidate_location(other)
            if keys == other_keys or not self._same_printing(candidate, other):
                continue
            level = next(i for i, (a, b) in enumerate(zip(keys, other_keys)) if a != b)
            if not self._distinct_rows(path, level, candidate, other):
                raise RepeatedPrinting(other["id"], self.reading_id(candidate, at=other))
        previous.append(candidate)


def _stored_key(siblings, key):
    # A historical list may already contain both spellings: its exact keys always win.
    if key not in siblings:
        if type(key) is int and str(key) in siblings:
            return str(key)
        if isinstance(key, str) and len(key) <= 16 and key.isascii() and key.isdecimal():
            number = int(key)
            if number <= _MAX_SAFE_INT and str(number) == key:
                return number
    return key


def resolved_occurrence_keys(order, target, keys):
    resolved = []
    for depth, key in zip(target.array_depths, keys):
        siblings = order.get((target.schema_path[:depth + 1], tuple(resolved)), {})
        resolved.append(_stored_key(siblings, key))
    return tuple(resolved)


def resolved_place(index, order, path, *, list_only=False, occurrence=None):
    """Use the same occurrence key for a finish declaration. Numeric schema IDs remain ordinary IDs."""
    result, schema_path, parents = [], [], []
    steps = iter(path)
    explicit = _normalize_occurrence(occurrence)
    keys = iter(explicit) if explicit else steps
    for step in steps:
        result.append(step)
        schema_path.append(step)
        node = index.nodes.get(tuple(schema_path))
        if list_only and node is None:
            return None
        if node is not None and node.type == "array":
            key = next(keys, None)
            if key is None and list_only:
                return tuple(result) if next(steps, None) is None else None
            if key is not None:
                if list_only:
                    _validate_occurrence_key(key)
                key = _stored_key(order.get((tuple(schema_path), tuple(parents)), {}), key)
                result.append(key)
                parents.append(key)
    return None if list_only else tuple(result)


def register_occurrence(order, target, keys):
    """Assign each parent's keys stable first-seen indices and return this leaf's result path."""
    path = []
    level = 0
    for depth, name in enumerate(target.name_path):
        path.append(name)
        if depth in target.array_depths:
            siblings = order.setdefault((target.schema_path[:depth + 1], keys[:level]), {})
            path.append(siblings.setdefault(keys[level], len(siblings)))
            level += 1
    return tuple(path)


def assemble_proposals(
    schema: Schema,
    candidates: list[dict] | Any,
    *,
    source_name: str | None = None,
) -> dict[str, Any]:
    """Compile committed Pi candidates into the full Article tree, Evidence links, and disagreements."""
    grouped: dict[tuple[tuple[str, ...], tuple[str | int, ...]], list[dict]] = {}
    occurrence_order = {}
    targets = SchemaIndex(schema).by_id_path
    for candidate in candidates:
        schema_path, occurrences = _candidate_location(candidate)
        grouped.setdefault((schema_path, occurrences), []).append(candidate)
        register_occurrence(occurrence_order, targets[schema_path], occurrences)

    links: list[dict] = []
    record_disagreements: list[dict] = []
    document_disagreements: list[dict] = []
    record_field_ids: set[str] = set()
    document_field_ids: set[str] = set()
    item_segments: dict[tuple[str | int, ...], set[str]] = {}
    fields: dict[str, Any] = {}
    places: dict[tuple[str | int, ...], str] = {}

    def address(schema_path, name_path, occurrences):
        ids, keys = iter(schema_path), iter(occurrences)
        return tuple(next(keys) if isinstance(step, int) else next(ids) for step in name_path)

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
            places[address(schema_path, name_path, occurrences)] = "list"
            occ_keys = occurrence_order.get((schema_path, occurrences), [])
            if not occ_keys:
                return None, False, set()
            items: list[Any] = []
            all_segments = set()
            for index, occ_key in enumerate(occ_keys):
                elem_name_path = (*name_path, index)
                elem_occurrences = (*occurrences, occ_key)
                if node.item_type is not None:
                    item_val, _, item_segs = build_scalar(schema_path, elem_name_path, elem_occurrences, top_node)
                else:
                    row = node.model_copy(update={"type": "object"})
                    item_val, _, item_segs = build_node(row, schema_path, elem_name_path, elem_occurrences, top_node)
                if top_node.value_source is None and item_segs:
                    item_segments[("records", 0, *elem_name_path)] = item_segs
                items.append(item_val)
                all_segments.update(item_segs)
            return items, True, all_segments

        return build_scalar(schema_path, name_path, occurrences, top_node)

    def build_scalar(
        schema_path: tuple[str, ...],
        name_path: tuple[str | int, ...],
        occurrences: tuple[str | int, ...],
        top_node: Node,
    ) -> tuple[Any, bool, set[str]]:
        items = grouped.get((schema_path, occurrences), [])
        place = address(schema_path, name_path, occurrences)
        places[place] = "unprocessed"
        if not items:
            return None, False, set()
        alternatives: dict[Any, dict[str, Any]] = {}
        all_segments: set[str] = set()
        for candidate in items:
            value = candidate["value"]
            group = alternatives.setdefault(scalar_key(value), {"value": value, "segments": {}})
            group["segments"].update(dict.fromkeys(candidate["readIn"]))
            all_segments.update(candidate["readIn"])
        readings = [{"value": alt["value"], "segments": list(alt["segments"])} for alt in alternatives.values()]
        for candidate in items:
            if top_node.value_source is None and candidate.get("evidence"):
                link = {**candidate["evidence"], "path": ["records", 0, *name_path]}
                if len(readings) > 1:
                    link["alternativeValue"] = candidate["value"]
                links.append(link)
        places[place] = "saved" if len(readings) == 1 else "disagreement"
        if len(readings) == 1:
            return readings[0]["value"], True, all_segments
        path = list(address(schema_path, name_path, (str(step) for step in name_path if isinstance(step, int))))
        disagreement = {"path": path, "names": list(name_path), "alternatives": readings}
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
        "places": places,
    }
