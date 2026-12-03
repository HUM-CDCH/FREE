"""Experimental Pi tools over the pinned Article Evidence. Python owns all text coordinates."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import canonical, digest
from kei_exp.kie.extract.pi_strings import require_storable
from kei_exp.kie.extract.pi_values import (
    SchemaIndex,
    assemble_proposals,
    build_derived_link,
    build_span_link,
    evaluate_operands,
    materialize_from_span,
)
from kei_exp.kie.extract.schema import Node, Schema, typed
from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.passages import Evidence


class Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Outline(Arguments):
    cursor: int = Field(default=0, ge=0)


class Search(Outline):
    text: str = Field(min_length=1)


class Read(Arguments):
    segment: str
    offset: int = Field(default=0, ge=0)
    cellCursor: int = Field(default=0, ge=0)


class SelectSpan(Arguments):
    first: str
    last: str | None = None
    cell: str | None = None
    text: str | None = None
    prefix: str | None = Field(default=None, min_length=1, max_length=ANCHOR_LIMIT)
    suffix: str | None = Field(default=None, min_length=1, max_length=ANCHOR_LIMIT)
    start: int | None = Field(default=None, ge=0)
    end: int | None = Field(default=None, ge=0)


class ProposeItem(Arguments):
    field: str | None = Field(default=None, min_length=1)
    path: list[str | int] | None = Field(default=None, min_length=1)
    occurrence: str | int | list[str | int] | None = None
    value: str | int | float | bool | None = None
    anchor: str | None = Field(default=None, min_length=1)
    segment: str | None = Field(default=None, min_length=1)
    operands: list[str] | None = Field(default=None, min_length=2, max_length=2)
    premises: list[str] | None = Field(default=None, min_length=1)
    ungroundedReason: str | None = Field(default=None, min_length=1)


class Propose(ProposeItem):
    items: list[ProposeItem] | None = Field(default=None, min_length=1, max_length=64)


class Finish(Arguments):
    absentFields: list[str] = Field(default_factory=list)


TOOLS = {
    "outline": (Outline, "List canonical landmarks and page starts."),
    "search": (Search, "Find text. Read the indicated segments before proposing a value."),
    "read": (Read, "Read consecutive segments and cells. Follow next. Offsets count Unicode code points."),
    "select_span": (SelectSpan, "Anchor read text by first/last segment, cell, text, prefix/suffix, or code-point offsets."),
    "propose": (Propose, "Save scalar or batch items by field/path and occurrence; omit value for anchor-only, pass operands/premises when derived."),
    "status": (Outline, "Page through fields, proposals and the next unread interval."),
    "finish": (Finish, "After reading and assessing the entire source, finish alone. List explicitly absent field IDs."),
}


MAX_READ_BYTES = 8192
_SINGLE_PROPOSE_KEYS = (
    "field", "path", "occurrence", "value", "anchor", "segment", "operands", "premises", "ungroundedReason",
)


def _compact_schema(schema_dict: dict) -> dict:
    """Inline $defs and strip decorative Pydantic keys so tool definitions fit small-context turns."""
    defs = schema_dict.get("$defs", {})

    def simplify(node: Any) -> Any:
        if isinstance(node, list):
            return [simplify(item) for item in node]
        if not isinstance(node, dict):
            return node
        if "$ref" in node:
            ref = node["$ref"]
            prefix = "#/$defs/"
            if isinstance(ref, str) and ref.startswith(prefix):
                target = defs[ref[len(prefix):]]
                merged = {**target, **{k: v for k, v in node.items() if k != "$ref"}}
                return simplify(merged)
        out: dict[str, Any] = {}
        for key, val in node.items():
            if key in {"$defs", "title", "default", "minLength"}:
                continue
            out[key] = simplify(val)
        if "anyOf" in out and isinstance(out["anyOf"], list):
            non_null = [branch for branch in out["anyOf"] if branch != {"type": "null"}]
            if len(non_null) == 1 and isinstance(non_null[0], dict):
                rest = {k: v for k, v in out.items() if k != "anyOf"}
                out = {**non_null[0], **rest}
            elif non_null and all(isinstance(b, dict) and set(b) == {"type"} and isinstance(b["type"], str) for b in non_null):
                rest = {k: v for k, v in out.items() if k != "anyOf"}
                out = {"type": [b["type"] for b in non_null], **rest}
            elif len(non_null) < len(out["anyOf"]):
                out["anyOf"] = non_null
        return out

    return simplify(schema_dict)


def read_wire_size(value):
    # The OpenAI tool message carries the JSON result as a string, so the wire escapes it twice.
    require_storable(value)
    return len(canonical(canonical(value)).encode("utf-8"))


def tool_feedback(name, record, allowance):
    """Keep the complete receipt durable; avoid echoing large mutations or validation errors into the next turn."""
    value = record["value"] if record["ok"] else {"error": record["error"]}
    if read_wire_size(value) <= allowance:
        return value
    if not record["ok"]:
        return {"error": "Tool failed; retry this call alone with corrected arguments."}
    if name == "select_span":
        return {"anchor": value["anchor"]}
    if name == "propose":
        if "candidates" in value:
            compact = {"candidates": [{"id": c["id"]} for c in value["candidates"]]}
            return compact if read_wire_size(compact) <= allowance else {"saved": len(value["candidates"])}
        return {"candidate": {"id": value["candidate"]["id"]}}
    if name == "finish":
        return {"finished": True}
    return value  # read, search, outline and status enforce their limit before the receipt is produced.


def _resolve_cell(evidence: Evidence, selected: dict):
    first = evidence.by_id(selected["spans"][0]["segment"])
    cell_id = selected["cell"]
    if cell_id is None:
        return None
    return next(c for c in first.table.cells if c.cell_id == cell_id)


def _reference_from_selected(evidence: Evidence, selected: dict) -> dict:
    return {
        "generation": evidence.generation,
        "sourceDigest": evidence.digest,
        "spans": selected["spans"],
        "cell": selected["cell"],
        "offsetUnit": "unicode-code-point",
    }


def _dedupe_spans(spans_list: list[dict]) -> list[dict]:
    seen = []
    for item in spans_list:
        if item not in seen:
            seen.append(item)
    return seen


def _compact_node_status(node: Node, proposals: list[Any] | None = None) -> dict:
    entry: dict[str, Any] = {"id": node.id, "name": node.name, "type": node.type}
    if node.instruction_description:
        entry["description"] = node.instruction_description
    if node.allowed_values is not None:
        entry["allowedValues"] = node.allowed_values
    if node.evidence_policy is not None:
        entry["evidencePolicy"] = node.evidence_policy
    if node.calculation is not None:
        entry["calculation"] = node.calculation
    if node.value_source is not None:
        entry["valueSource"] = node.value_source
    if node.item_type is not None:
        entry["itemType"] = node.item_type
    if node.children is not None:
        entry["children"] = [_compact_node_status(child) for child in node.children]
    if proposals is not None:
        entry["proposals"] = proposals
    return entry


def _strip_descriptions(entry: Any) -> Any:
    if isinstance(entry, dict):
        return {k: _strip_descriptions(v) for k, v in entry.items() if k != "description"}
    if isinstance(entry, list):
        return [_strip_descriptions(item) for item in entry]
    return entry


class ArticlePiTools:
    """One generation and schema. Rebuild local state in ledger order with restore before another turn."""

    definitions = [
        {"name": name, "description": desc, "parameters": _compact_schema(model.model_json_schema())}
        for name, (model, desc) in TOOLS.items()
    ]

    def __init__(self, evidence: Evidence, schema: Schema, *, run_dir: Path | None = None):
        self.index = SchemaIndex(schema)
        self.run_dir = run_dir
        self.schema = schema
        self.nodes = self.index.nodes
        self.evidence = evidence
        self.source_incomplete = bool(
            any(p.text.strip() for p in evidence.withheld)
            or evidence.order_issues
            or not any(p.text.strip() for p in evidence.passages)
            or any(p.status != "ok" for p in evidence.passages)
        )
        # A stable page width keeps cellCursor valid even when subsequent turns request different batch sizes.
        self.source = SourceTools(evidence, read_size=256, cells_per_read=8, table_read_size=128)
        self.source_ref = {
            "generation": evidence.generation,
            "sourceDigest": evidence.digest,
            "offsetUnit": "unicode-code-point",
        }
        self.read_ends: dict[str, int] = {}
        self.cell_cursors: dict[tuple[str, int], int] = {}
        self.anchors: dict[str, dict] = {}
        self.candidates: dict[str, dict] = {}
        self.finished = False

    def execute(self, name: str, arguments: dict, *, capture_id: str | None = None, read_bytes: int = MAX_READ_BYTES) -> dict:
        if self.finished:
            raise ValueError("this Article has already finished")
        if name not in TOOLS:
            raise ValueError(f"unsupported Pi Article tool: {name}")
        if name == "select_span" and isinstance(arguments, dict):
            endpoints = (arguments.get("first"), arguments.get("last"))
            if "segment" in arguments or any(isinstance(v, str) and v not in self.source.positions for v in endpoints):
                raise ValueError(
                    'Copy a segment ID from read.parts[].segment into first and, if needed, last. '
                    'For one segment use select_span({"first":"<segment ID>","text":"<exact printed text>"}). '
                    'For a string field you can directly propose({"field":"<field ID>","segment":"<segment ID>",'
                    '"value":"<exact printed text>"}).')
        args = TOOLS[name][0].model_validate(arguments).model_dump(exclude_none=True)
        if name == "read":
            result = self._read(args, read_bytes)
        elif name in {"outline", "search"}:
            result = self.source.call({"op": "grep" if name == "search" else name, **args})
            if "error" in result:
                raise ValueError(result["error"])
            result = self._page(result, "matches" if name == "search" else "entries", args["cursor"], read_bytes)
        elif name == "select_span":
            result = self._select(args)
        elif name == "propose":
            result = self._propose(args, capture_id)
        elif name == "status":
            status = self._status()
            cursor = args["cursor"]
            if cursor > len(status["fields"]):
                raise ValueError("cursor exceeds status")
            status["fields"] = status["fields"][cursor:]
            result = self._page(status, "fields", cursor, read_bytes)
        else:
            status = self._status()
            if status["nextUnread"] is not None or status["sourceIncomplete"]:
                raise ValueError("source coverage is incomplete")
            produced = {c["fieldId"] for c in self.candidates.values()}
            missing = {fid for fid in self.index.top_extractable_ids if fid not in produced}
            absent = args["absentFields"]
            if len(set(absent)) != len(absent) or missing != set(absent):
                raise ValueError("account for each field with a proposal or one explicit absent field ID")
            result = {"finished": True, "absentFields": absent}
        result.update(self.source_ref)
        require_storable(result)
        self.restore(name, arguments, result)
        return result

    def restore(self, name: str, arguments: dict, result: dict):
        """Apply a successful committed result. Reapplying it is idempotent; failed calls have no effects."""
        if (
            result.get("generation") != self.evidence.generation
            or result.get("sourceDigest") != self.evidence.digest
            or result.get("offsetUnit") != "unicode-code-point"
        ):
            raise ValueError("tool result does not belong to this Source Representation")
        if name == "read":
            for part in result["parts"]:
                segment = part["segment"]
                key = segment, part["start"]
                if self.read_ends.get(segment, -1) >= part["end"]:
                    continue
                if "nextCellCursor" in part:
                    self.cell_cursors[key] = max(part["nextCellCursor"], self.cell_cursors.get(key, 0))
                else:
                    self.cell_cursors.pop(key, None)
                    self.read_ends[segment] = part["end"]
        elif name == "select_span":
            self.anchors[result["anchor"]] = result
        elif name == "propose":
            items = result["candidates"] if "candidates" in result else [result["candidate"]]
            for candidate in items:
                self.candidates.setdefault(candidate["id"], candidate)
        elif name == "finish":
            self.finished = result["finished"]

    def _page(self, result, key, start, allowance):
        rows = result[key]
        # Page at complete source/field boundaries. The absolute cursor addresses the first omitted item.
        for count in range(min(len(rows), 16), -1, -1):
            if not count and rows:
                break
            page = {**result, key: rows[:count]}
            if count < len(rows):
                page["nextCursor"] = start + count
            if read_wire_size({**self.source_ref, **page}) <= allowance:
                return page
        # Drop optional display details before refusing a singleton. Canonical addresses and field identity stay intact.
        if rows:
            brief = {**rows[0]}
            if key == "matches":
                brief.pop("preview", None)
            elif key == "entries":
                brief.pop("title", None)
            else:
                brief["proposalCount"] = len(brief.pop("proposals"))
            page = {**result, key: [brief], "nextCursor": start + 1 if len(rows) > 1 else result.get("nextCursor")}
            if read_wire_size({**self.source_ref, **page}) <= allowance:
                return page
            if key == "fields":
                minimal = {**result, key: [_strip_descriptions(brief)], "nextCursor": page.get("nextCursor")}
                if read_wire_size({**self.source_ref, **minimal}) <= allowance:
                    return minimal
        raise ValueError("tool result exceeds its share of this batch; call it alone with a narrower query or schema")

    def _read(self, args, read_bytes):
        segment, offset = args["segment"], args["offset"]
        if offset > self.read_ends.get(segment, 0) or args["cellCursor"] > self.cell_cursors.get((segment, offset), 0):
            raise ValueError("read the preceding interval before this offset or cell cursor")
        parts, size, cells = [], 0, 0
        cursor = args
        while cursor and size < 3000 and len(parts) < 48 and cells < 64:
            # Keep each table window stable across retries at different batch sizes. The cell cursor
            # indexes this canonical window; fewer cells may be sent without skipping the rest.
            page = self.source.call({"op": "read", **cursor})
            if "error" in page:
                raise ValueError(page["error"])
            part = {key: page[key] for key in ("segment", "page", "label", "start", "end", "text")}
            visible = page["cells"]
            for count in (range(len(visible), 0, -1) if visible else (0,)):
                cell_cursor = cursor.get("cellCursor", 0) + count if count < len(visible) else page["nextCellCursor"]
                if count:
                    part["cells"] = visible[:count]
                if cell_cursor is not None:
                    part["nextCellCursor"] = cell_cursor
                    following = {"segment": page["segment"], "offset": page["start"], "cellCursor": cell_cursor}
                elif page["nextOffset"] is not None:
                    following = {"segment": page["segment"], "offset": page["nextOffset"]}
                elif page["nextSegment"] is not None:
                    following = {"segment": page["nextSegment"], "offset": 0}
                else:
                    following = None
                if read_wire_size({**self.source_ref, "parts": [*parts, part], "next": following}) <= read_bytes:
                    break
            else:
                if not parts:
                    raise ValueError("the read batch has too little space for this page; call read alone")
                break
            size += len(part["text"])
            cells += count
            parts.append(part)
            cursor = following
        return {"parts": parts, "next": cursor}

    def _select(self, args):
        result = self.source.call({"op": "extract", **args})
        if "error" in result:
            raise ValueError(result["error"])
        if any(s["end"] > self.read_ends.get(s["segment"], 0) for s in result["spans"]):
            raise ValueError("read all selected source intervals before anchoring")
        cell = args.get("cell")
        identity = digest([self.evidence.generation, self.evidence.digest, result["spans"], cell])
        return {"anchor": identity, "spans": result["spans"], "raw": result["raw"], "cell": cell}

    def _select_segment_literal(self, segment: str, value: str) -> dict:
        try:
            return self._select({"first": segment, "text": value})
        except ValueError as error:
            # A bad address must never relocate evidence. Give the agent the same
            # bounded search hints it could request, for an explicit new proposal.
            matches = self.source.call({"op": "grep", "text": value}).get("matches", [])
            places = list(
                dict.fromkeys(
                    span["segment"]
                    for match in matches
                    for span in match["spans"]
                    if self.read_ends.get(span["segment"], 0) >= span["end"]
                    and self.evidence.by_id(span["segment"]).text[span["start"]:span["end"]] == value
                )
            )
            hint = f" Matching read segments: {', '.join(places)}." if places else ""
            raise ValueError(f"{error}. Check the selected segment or use search.{hint}") from error

    def _live_name_path(self, target, occurrences: tuple[str | int, ...], staged: dict[str, dict]) -> tuple[str | int, ...]:
        if not occurrences:
            return target.name_path
        array_positions = set(target.array_depths)
        name_path: list[str | int] = []
        occ_pos = 0
        for depth, (node_id, name) in enumerate(zip(target.schema_path, target.name_path)):
            name_path.append(name)
            if depth in array_positions:
                prefix = target.schema_path[:depth + 1]
                parent_occ = occurrences[:occ_pos]
                target_occ = occurrences[occ_pos]
                seen: list[str | int] = []
                for existing in (*self.candidates.values(), *staged.values()):
                    c_path = tuple(existing.get("schemaPath") or (existing["fieldId"],))
                    c_occ = tuple(existing.get("occurrences") or ())
                    if len(c_path) >= len(prefix) and c_path[:len(prefix)] == prefix and c_occ[:occ_pos] == parent_occ:
                        key = c_occ[occ_pos]
                        if key not in seen:
                            seen.append(key)
                idx = seen.index(target_occ) if target_occ in seen else len(seen)
                name_path.append(idx)
                occ_pos += 1
        return tuple(name_path)

    def _require_anchor(self, anchor_id: str) -> dict:
        selected = self.anchors.get(anchor_id)
        if selected is None:
            raise ValueError("unknown anchor in this selection")
        return selected

    def _require_read_segments(self) -> list[str]:
        read_in = [segment for segment, end in self.read_ends.items() if end > 0]
        if not read_in:
            raise ValueError("read the source before proposing an ungrounded reading")
        return read_in

    def _build_candidate(self, item: dict, capture: str, staged: dict[str, dict]) -> tuple[dict, bool]:
        """Validate and construct one candidate without mutating `self`. Returns `(candidate, is_new)`."""
        target, occurrences = self.index.resolve_target(
            item.get("field"), item.get("path"), item.get("occurrence")
        )
        live_name_path = self._live_name_path(target, occurrences, staged)
        value = item.get("value")
        anchor = item.get("anchor")
        segment = item.get("segment")
        operands = item.get("operands")
        premises = item.get("premises")
        reason = item.get("ungroundedReason")
        reason = reason if reason and reason.strip() else None

        link: dict | None = None
        reference: dict | None = None

        if target.leaf_node.calculation is not None:
            if operands is None or len(operands) != 2:
                raise ValueError("calculated fields require two operand anchors")
            if any(x is not None for x in (anchor, segment, reason)):
                raise ValueError("calculated fields take operands and optional premises, not anchor, segment, or ungroundedReason")
            left_sel = self._require_anchor(operands[0])
            right_sel = self._require_anchor(operands[1])
            computed, operand_spans = evaluate_operands(target.leaf_node, left_sel, right_sel, self.evidence)
            if value is not None and (not typed(value, target.leaf_node) or scalar_key(value) != scalar_key(computed)):
                raise ValueError("proposed value differs from its calculated operands")
            value = computed
            extra_spans = [span for pid in (premises or []) for span in self._require_anchor(pid)["spans"]]
            context_spans = _dedupe_spans([*operand_spans, *extra_spans])
            link = build_derived_link(live_name_path, context_spans, self.evidence)
            reference = {
                "generation": self.evidence.generation,
                "sourceDigest": self.evidence.digest,
                "spans": context_spans,
                "cell": None,
                "offsetUnit": "unicode-code-point",
            }
            read_in = list(dict.fromkeys(span["segment"] for span in context_spans))
        elif operands is not None:
            raise ValueError("operands are allowed only on fields with a declared calculation")
        elif target.value_source == "document" or target.policy == "unverified":
            if sum(bool(x) for x in (anchor, segment, premises)) > 1:
                raise ValueError("provide at most one source reference")
            if anchor:
                selected = self._require_anchor(anchor)
                cell = _resolve_cell(self.evidence, selected)
                if value is None:
                    value, _ = materialize_from_span(target.leaf_node, selected, self.evidence, cell, None)
                elif not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                reference = _reference_from_selected(self.evidence, selected)
                read_in = list(dict.fromkeys(span["segment"] for span in reference["spans"]))
            elif segment:
                if not isinstance(value, str):
                    raise ValueError("use select_span for typed non-string values")
                if not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                selected = self._select_segment_literal(segment, value)
                anchor = selected["anchor"]
                reference = _reference_from_selected(self.evidence, selected)
                read_in = list(dict.fromkeys(span["segment"] for span in reference["spans"]))
            else:
                if value is None or not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                if premises:
                    spans = _dedupe_spans([span for pid in premises for span in self._require_anchor(pid)["spans"]])
                    reference = {
                        "generation": self.evidence.generation,
                        "sourceDigest": self.evidence.digest,
                        "spans": spans,
                        "cell": None,
                        "offsetUnit": "unicode-code-point",
                    }
                    read_in = list(dict.fromkeys(span["segment"] for span in spans))
                else:
                    read_in = self._require_read_segments()
        elif target.policy == "derived":
            if sum(bool(ref) for ref in (anchor, segment, premises, reason)) != 1:
                raise ValueError("provide one anchor, premises, segment, or ungroundedReason")
            if premises:
                if value is None or not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                context_spans = _dedupe_spans([span for pid in premises for span in self._require_anchor(pid)["spans"]])
                link = build_derived_link(live_name_path, context_spans, self.evidence)
                reference = {
                    "generation": self.evidence.generation,
                    "sourceDigest": self.evidence.digest,
                    "spans": context_spans,
                    "cell": None,
                    "offsetUnit": "unicode-code-point",
                }
                read_in = list(dict.fromkeys(span["segment"] for span in context_spans))
            elif anchor:
                selected = self._require_anchor(anchor)
                cell = _resolve_cell(self.evidence, selected)
                if value is None:
                    value, _ = materialize_from_span(target.leaf_node, selected, self.evidence, cell, None)
                elif not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                link = build_derived_link(live_name_path, selected["spans"], self.evidence)
                reference = _reference_from_selected(self.evidence, selected)
                read_in = list(dict.fromkeys(span["segment"] for span in reference["spans"]))
            elif segment:
                if not isinstance(value, str):
                    raise ValueError("use select_span for typed non-string values")
                if not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                selected = self._select_segment_literal(segment, value)
                anchor = selected["anchor"]
                link = build_derived_link(live_name_path, selected["spans"], self.evidence)
                reference = _reference_from_selected(self.evidence, selected)
                read_in = list(dict.fromkeys(span["segment"] for span in reference["spans"]))
            else:
                if value is None or not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                read_in = self._require_read_segments()
        else:
            if premises is not None:
                raise ValueError("premises are allowed only on derived or unverified fields")
            if sum(bool(ref) for ref in (anchor, segment, reason)) != 1:
                raise ValueError("provide one anchor, one segment for a literal, or a reason for ungrounded evidence")
            if segment:
                if not isinstance(value, str):
                    raise ValueError("use select_span for typed non-string values")
                if not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                selected = self._select_segment_literal(segment, value)
                anchor = selected["anchor"]
                cell = _resolve_cell(self.evidence, selected)
                link = build_span_link(live_name_path, selected, self.source, cell, verbatim=True)
                reference = _reference_from_selected(self.evidence, selected)
                read_in = list(dict.fromkeys(span["segment"] for span in reference["spans"]))
            elif anchor:
                selected = self._require_anchor(anchor)
                cell = _resolve_cell(self.evidence, selected)
                value, is_verbatim = materialize_from_span(target.leaf_node, selected, self.evidence, cell, value)
                link = build_span_link(live_name_path, selected, self.source, cell, verbatim=is_verbatim)
                reference = _reference_from_selected(self.evidence, selected)
                read_in = list(dict.fromkeys(span["segment"] for span in reference["spans"]))
            else:
                if value is None or not typed(value, target.leaf_node):
                    raise ValueError("proposal does not fit its schema field")
                read_in = self._require_read_segments()

        if occurrences:
            for existing in (*self.candidates.values(), *staged.values()):
                c_path = tuple(existing.get("schemaPath") or (existing["fieldId"],))
                c_occ = tuple(existing.get("occurrences") or ())
                if c_path == target.schema_path and c_occ == occurrences:
                    if scalar_key(existing["value"]) != scalar_key(value):
                        raise ValueError(
                            "conflicting value already proposed for this array occurrence; "
                            "use a distinct occurrence key for another item"
                        )

        if len(target.schema_path) == 1 and not occurrences and not operands and not premises:
            identity = digest([self.evidence.digest, target.top_node.id, value, anchor])
        else:
            identity = digest([
                self.evidence.digest, list(target.schema_path), list(occurrences), value, anchor, operands, premises,
            ])

        if identity in self.candidates:
            return self.candidates[identity], False
        if identity in staged:
            return staged[identity], False

        candidate = {
            "id": identity,
            "fieldId": target.top_node.id,
            "schemaPath": list(target.schema_path),
            "value": value,
            "anchor": anchor,
            "sourceRef": reference,
            "evidence": link,
            "readIn": read_in,
            "generation": self.evidence.generation,
            "producingCapture": capture,
            "ungroundedReason": reason,
            **({"occurrences": list(occurrences)} if occurrences else {}),
            **({"operands": operands} if operands else {}),
            **({"premises": premises} if premises else {}),
        }
        return candidate, True

    def _propose(self, args, capture):
        if not capture:
            raise ValueError("propose requires its producing capture")
        batch = "items" in args
        if batch:
            if any(key in args for key in _SINGLE_PROPOSE_KEYS):
                raise ValueError("pass either items for a batch or one proposal's fields, not both")
            raw_items = args["items"]
        else:
            raw_items = [args]

        staged: dict[str, dict] = {}
        built: list[tuple[dict, bool]] = []
        for item in raw_items:
            candidate, is_new = self._build_candidate(item, capture, staged)
            staged[candidate["id"]] = candidate
            built.append((candidate, is_new))

        if self.run_dir is not None:
            links = [candidate["evidence"] for candidate, is_new in built if is_new and candidate["evidence"] is not None]
            if links:
                from kei_exp.kie.extract.value_mark import place_links
                place_links(links, self.evidence.passages, self.run_dir / "input.pdf")

        results = [candidate for candidate, _ in built]
        return {"candidates": results} if batch else {"candidate": results[0]}

    def _status(self):
        next_read = next(
            ({"segment": p.id, "offset": self.read_ends.get(p.id, 0)}
             for p in self.evidence.passages if self.read_ends.get(p.id, 0) < len(p.text)),
            None,
        )
        if next_read:
            cell = self.cell_cursors.get((next_read["segment"], next_read["offset"]))
            if cell:
                next_read["cellCursor"] = cell
        fields = [
            _compact_node_status(
                self.nodes[fid],
                proposals=[
                    c["value"] if len(c.get("schemaPath") or (c["fieldId"],)) == 1 and not c.get("occurrences")
                    else {
                        "path": c.get("schemaPath", [c["fieldId"]]),
                        **({"occurrence": c["occurrences"]} if c.get("occurrences") else {}),
                        "value": c["value"],
                    }
                    for c in self.candidates.values() if c["fieldId"] == fid
                ],
            )
            for fid in self.index.top_extractable_ids
        ]
        status: dict[str, Any] = {
            "record": self.schema.record_description,
            "nextUnread": next_read,
            "sourceIncomplete": self.source_incomplete,
            "fields": fields,
        }
        if self.index.filename_nodes:
            status["autoPopulatedFields"] = [
                {"id": node.id, "name": node.name, "valueSource": node.value_source}
                for node in self.index.filename_nodes
            ]
        return status

    def provisional_values(self):
        return proposal_values(self.schema, self.candidates.values())

    def artifact(self):
        if not self.finished:
            raise ValueError("no accepted finish")
        compiled = assemble_proposals(self.schema, self.candidates.values(), source_name=self.evidence.source_name)
        return {
            "strategy": "article",
            "records": [compiled["fields"]],
            "evidence": compiled["links"],
            "disagreements": compiled["disagreements"],
            "unverified": [node.name for node in self.schema.document_nodes],
            "piCandidates": list(self.candidates.values()),
            "completeness": {"processing": True},
            "complete": False,
            **(
                {"articleItemSegments": [[list(path), sorted(segs)] for path, segs in compiled["item_segments"].items()]}
                if compiled["item_segments"]
                else {}
            ),
        }


def proposal_values(schema: Schema, candidates, *, scope: str = "document", source_name: str | None = None) -> dict:
    """Compile the same provisional projection from a live session or from its committed proposals alone."""
    compiled = assemble_proposals(schema, candidates, source_name=source_name)
    if scope == "document-fields":
        return {
            "scope": "document-fields",
            "fields": compiled["fields"],
            "links": (),
            "disagreements": compiled["document_disagreements"],
            "field_ids": compiled["document_field_ids"],
            "complete": False,
        }
    return {
        "scope": "document",
        "fields": compiled["fields"],
        "links": compiled["links"],
        "disagreements": compiled["record_disagreements"],
        "field_ids": compiled["record_field_ids"],
        "item_segments": compiled["item_segments"],
        "complete": False,
    }
