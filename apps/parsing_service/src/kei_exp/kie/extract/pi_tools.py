"""Experimental Pi tools over the pinned Article Evidence. Python owns all text coordinates."""
from __future__ import annotations

from collections import Counter, defaultdict
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import canonical, digest
from kei_exp.kie.extract.pi_strings import require_storable
from kei_exp.kie.extract.pi_values import (
    OccurrenceEvidence,
    RepeatedPrinting,
    SchemaIndex,
    assemble_proposals,
    build_derived_link,
    build_span_link,
    evaluate_operands,
    materialize_from_span,
    register_occurrence,
    resolved_occurrence_keys,
    resolved_place,
)
from kei_exp.kie.extract.schema import Schema, typed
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
    anchor: Annotated[str, Field(min_length=1)] | SelectSpan | None = None
    segment: str | None = Field(default=None, min_length=1)
    operands: list[str] | None = Field(default=None, min_length=2, max_length=2)
    premises: list[str] | None = Field(default=None, min_length=1)
    ungroundedReason: str | None = Field(default=None, min_length=1)


class Propose(Arguments):
    items: list[ProposeItem] = Field(min_length=1, max_length=64)


class Status(Outline):
    field: str | None = None


class Finish(Arguments):
    outcome: Literal["complete", "partial", "failed"] = "complete"
    absentFields: list[str | list[str | int]] = Field(default_factory=list)
    completeLists: list[list[str | int]] = Field(default_factory=list)


TOOLS = {
    "outline": (Outline, "List canonical landmarks and page starts."),
    "search": (Search, "Find text. Read the indicated segments before proposing a value."),
    "read": (Read, "Read consecutive segments and cells. Follow next. Offsets count Unicode code points."),
    "select_span": (SelectSpan, "Anchor read text by first/last segment, cell, text, prefix/suffix, or code-point offsets."),
    "propose": (Propose, "Save items together. For literals, pass a select_span object or saved anchor ID and omit value."),
    "status": (Status, "Fields and coverage. Pass field for its paths and outcomes."),
    "finish": (Finish, "Finish alone. For complete, read all, name absent fields and close every list by path. If unable to finish, use partial with saved candidates or failed without any."),
}


MAX_READ_BYTES = 8192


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


class RejectedBatchItem(ValueError):
    def __init__(self, index, error):
        super().__init__(f"items[{index}]: {error}")
        self.index = index


def tool_failure(error):
    # A rejected batch committed nothing. Only its invalid members underwent a failed assessment.
    message = str(error)
    indexes = []
    if isinstance(error, RejectedBatchItem):
        indexes = [error.index]
    elif isinstance(error, ValidationError):
        failures = error.errors(include_input=False, include_context=False, include_url=False)
        message = "; ".join(f"{'.'.join(map(str, f['loc']))}: {f['msg']}" for f in failures)
        if any(f["type"] == "string_too_long" and f["loc"][-1:] in (("prefix",), ("suffix",)) for f in failures):
            message += ". Copy a short unique boundary from read. For a table value use its cell ID."
        indexes = sorted({loc[1] for failure in failures if
                          len(loc := failure["loc"]) > 1 and loc[0] == "items" and type(loc[1]) is int})
    cause = error.__cause__ if isinstance(error, RejectedBatchItem) else error
    printing = {"samePrintingAs": cause.previous, "repairReading": cause.reading} if isinstance(cause, RepeatedPrinting) else {}
    return {"ok": False, "error": message, **({"failedItems": indexes} if indexes else {}),
            **printing}


def tool_feedback(name, record, allowance):
    """Keep the complete receipt durable; avoid echoing large mutations or validation errors into the next turn."""
    value = record["value"] if record["ok"] else {"error": record["error"]}
    if not record["ok"]:
        return value if read_wire_size(value) <= allowance else {"error": "Retry alone with corrected arguments."}
    if name == "select_span":
        return {"anchor": value["anchor"]}
    if name == "propose":
        # No tool takes a candidate digest. Only a selected anchor is a reusable model-facing handle.
        return {"saved": len(value["candidates"]) if "candidates" in value else 1}
    if name == "finish":
        if "outcome" in value:
            return {"attemptOutcome": value["outcome"], "onRetry": "Resume extraction. Use status to find unread source and unresolved fields."}
        return {"finished": True}
    return value  # read, search, outline and status enforce their limit before the receipt is produced.


def _resolve_cell(evidence: Evidence, selected: dict):
    first = evidence.by_id(selected["spans"][0]["segment"])
    cell_id = selected["cell"]
    if cell_id is None:
        return None
    return next(c for c in first.table.cells if c.cell_id == cell_id)


def _dedupe_spans(spans_list: list[dict]) -> list[dict]:
    seen = []
    for item in spans_list:
        if item not in seen:
            seen.append(item)
    return seen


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
        self.occurrence_order = {}
        self.finished = False
        # Empty sets retain historical diagnostics. Each active refusal may identify a reading that repairs it.
        self.refusals: dict[tuple, set[tuple[str | None, str | None]]] = {}
        self.assessment: dict = {}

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
                    'For a string field you can directly propose({"items":[{"field":"<field ID>","segment":"<segment ID>",'
                    '"value":"<exact printed text>"}]}).')
        model = TOOLS[name][0]
        if name == "propose" and isinstance(arguments, dict) and "items" not in arguments:
            model = ProposeItem  # previously admitted single-item calls
        args = model.model_validate(arguments).model_dump(exclude_none=True)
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
            if self.index.filename_ids:
                result["sourceName"] = self.evidence.source_name
        elif name == "status":
            status = self._status(args.get("field"))
            key = "places" if "places" in status else "fields"
            cursor = args["cursor"]
            if cursor > len(status[key]):
                raise ValueError("cursor exceeds status")
            status[key] = status[key][cursor:]
            result = self._page(status, key, cursor, read_bytes)
        else:
            result = self._finish(args)
        result.update(self.source_ref)
        require_storable(result)
        self.restore(name, arguments, result)
        return result

    def restore(self, name: str, arguments: dict, result: dict):
        """Apply a successful committed result. Reapplying it is idempotent; failed calls have no effects."""
        if any(result.get(key) != value for key, value in self.source_ref.items()):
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
            submitted = set()
            for candidate in items:
                self.candidates.setdefault(candidate["id"], candidate)
                path = tuple(candidate.get("schemaPath") or [candidate["fieldId"]])
                target = self.index.by_id_path[path]
                keys = tuple(candidate.get("occurrences", ()))
                register_occurrence(self.occurrence_order, target, keys)
                if self.refusals:
                    place = target.place(keys)
                    submitted.update(place[:end] for end in range(1, len(place) + 1))
            # A valid member submission also corrects a malformed proposal addressed to its list.
            for refused, pending in self.refusals.items():
                if pending and resolved_place(self.index, self.occurrence_order, refused) in submitted:
                    pending.clear()
        elif name == "finish":
            self.finished = result["finished"]
            self.assessment = {key: result[key] for key in ("outcome", "nextUnread", "absentFields", "completeLists", "failedProposals", "failedPlaces") if key in result}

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
            elif key == "places":
                brief.pop("reuse", None)
            elif key == "fields":
                brief.pop("coverage", None)
            page = {**result, key: [brief], "nextCursor": start + 1 if len(rows) > 1 else result.get("nextCursor")}
            if read_wire_size({**self.source_ref, **page}) <= allowance:
                return page
            if key == "fields":
                brief.pop("description", None)
                if read_wire_size({**self.source_ref, **page}) <= allowance:
                    return page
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

    def _build_candidate(self, item: dict, capture: str, staged: dict[str, dict], order) -> tuple[dict, bool]:
        """Validate and construct one candidate without mutating `self`. Returns `(candidate, is_new)`."""
        target, occurrences = self.index.resolve_target(
            item.get("field"), item.get("path"), item.get("occurrence")
        )
        occurrences = resolved_occurrence_keys(order, target, occurrences)
        live_name_path = register_occurrence(order, target, occurrences)
        value = item.get("value")
        anchor = item.get("anchor")
        segment = item.get("segment")
        operands = item.get("operands")
        premises = item.get("premises")
        reason = item.get("ungroundedReason")
        reason = reason if reason and reason.strip() else None

        link = reference = None
        keep_evidence = target.top_node.value_source != "document" and target.policy != "unverified"
        selected = None
        context = []
        if operands is not None or target.leaf_node.calculation is not None:
            if target.leaf_node.calculation is None:
                raise ValueError("operands require a declared calculation")
            if operands is None or any(x is not None for x in (anchor, segment, reason)):
                raise ValueError("calculated fields require two operand anchors")
            left, right = (self._require_anchor(key) for key in operands)
            computed, context = evaluate_operands(target.leaf_node, left, right, self.evidence)
            if value is not None and (not typed(value, target.leaf_node) or scalar_key(value) != scalar_key(computed)):
                raise ValueError("proposed value differs from its calculated operands")
            value = computed
        else:
            refs = sum(bool(ref) for ref in (anchor, segment, premises, reason))
            if refs > 1 or (keep_evidence and not refs):
                raise ValueError("provide one anchor, segment, premises, or reason for ungrounded evidence")
            if premises and keep_evidence and target.policy != "derived":
                raise ValueError("premises are allowed only on derived or unverified fields")
            if segment:
                if not isinstance(value, str):
                    raise ValueError("use select_span for typed non-string values")
                selected = self._select_segment_literal(segment, value)
                anchor = selected["anchor"]
            elif anchor:
                selected = self._select(anchor) if isinstance(anchor, dict) else self._require_anchor(anchor)
                anchor = selected["anchor"]
            if selected:
                cell = _resolve_cell(self.evidence, selected)
                literal = keep_evidence and target.policy != "derived"
                if literal or value is None:
                    value, equivalent = materialize_from_span(target.leaf_node, selected, self.evidence, cell, value)
                if literal:
                    link = build_span_link(live_name_path, selected, self.source, cell, verbatim=equivalent, value=value)
                elif keep_evidence:
                    link = build_derived_link(live_name_path, selected["spans"], self.evidence)
                reference = {**self.source_ref, "spans": selected["spans"], "cell": selected["cell"]}
        if not typed(value, target.leaf_node):
            raise ValueError("proposal does not fit its schema field")
        if premises:
            context.extend(span for key in premises for span in self._require_anchor(key)["spans"])
        if context:
            spans = _dedupe_spans(context)
            reference = {**self.source_ref, "spans": spans, "cell": None}
            if keep_evidence:
                link = build_derived_link(live_name_path, spans, self.evidence)
        read_in = (list(dict.fromkeys(span["segment"] for span in reference["spans"]))
                   if reference else self._require_read_segments())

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
        raw_items = args["items"] if batch else [args]

        staged: dict[str, dict] = {}
        built: list[tuple[dict, bool]] = []
        order = {key: items.copy() for key, items in self.occurrence_order.items()}
        for index, item in enumerate(raw_items):
            try:
                candidate, is_new = self._build_candidate(item, capture, staged, order)
            except ValueError as error:
                if batch:
                    raise RejectedBatchItem(index, error) from error
                raise
            staged[candidate["id"]] = candidate
            built.append((candidate, is_new))

        if any(is_new and candidate.get("occurrences") for candidate, is_new in built):
            # All prospective sibling values can identify rows, including a later item in this atomic batch.
            checks = OccurrenceEvidence(self.evidence, self.anchors, self.index, self.candidates.values(), staged.values())
            for index, (candidate, is_new) in enumerate(built):
                if is_new:
                    try:
                        checks.admit(candidate)
                    except ValueError as error:
                        if batch:
                            raise RejectedBatchItem(index, error) from error
                        raise

        if self.run_dir is not None:
            links = [candidate["evidence"] for candidate, is_new in built if is_new and candidate["evidence"] is not None]
            if links:
                from kei_exp.kie.extract.value_mark import place_links
                place_links(links, self.evidence.passages, self.run_dir / "input.pdf")

        results = [candidate for candidate, _ in built]
        return {"candidates": results} if batch else {"candidate": results[0]}

    def _next_unread(self):
        next_read = next(
            ({"segment": p.id, "offset": self.read_ends.get(p.id, 0)}
             for p in self.evidence.passages if self.read_ends.get(p.id, 0) < len(p.text)),
            None,
        )
        if next_read:
            cell = self.cell_cursors.get((next_read["segment"], next_read["offset"]))
            if cell:
                next_read["cellCursor"] = cell
        return next_read

    def observe_failure(self, name, arguments, result, *, current_attempt=True):
        # Failed receipts have no value effects. Keep their addressable targets visible across replay.
        if name != "propose":
            return
        if not isinstance(arguments, dict):
            return
        batch = arguments.get("items")
        items = [arguments] if batch is None else []
        if isinstance(batch, list):
            items = [batch[index] for index in result.get("failedItems", ()) if 0 <= index < len(batch)]
        for item in items:
            if not isinstance(item, dict) or ("path" in item and not isinstance(item["path"], list)):
                continue
            try:
                target, occurrences = self.index.resolve_target(
                    item.get("field"), item.get("path"), item.get("occurrence"), allow_missing_occurrences=True)
            except (TypeError, ValueError):
                # Proposing an entire list of objects can still name a known list, even though it has no scalar target.
                path = item.get("path") if "path" in item else [item.get("field")]
                if (("path" in item and "field" in item) or not path or any(type(step) not in (str, int) for step in path)):
                    continue
                try:
                    path = resolved_place(self.index, self.occurrence_order, path, list_only=True,
                                          occurrence=item.get("occurrence"))
                except ValueError:
                    continue
                if path is None:
                    continue
            else:
                path = target.place(resolved_occurrence_keys(self.occurrence_order, target, occurrences))
            pending = self.refusals.setdefault(path, set())
            if current_attempt:
                pending.add((result.get("samePrintingAs"), result.get("repairReading")))

    def _places(self, refused=None):
        places = assemble_proposals(self.schema, self.candidates.values())["places"]
        if not any(self.refusals.values()):
            return places
        lists = {path for path, state in places.items() if state == "list"}
        # A committed reading at its original key can repair a different key without inventing a row.
        represented = self.candidates.keys()
        if any(reading for pending in self.refusals.values() for _, reading in pending):
            checks = OccurrenceEvidence(self.evidence, self.anchors, self.index, (), ())
            represented = represented | {checks.reading_id(c) for c in self.candidates.values() if c.get("sourceRef")}
        for refused_path, pending in self.refusals.items():
            path = resolved_place(self.index, self.occurrence_order, refused_path)
            if not pending or places.get(path) in ("saved", "disagreement"):
                continue
            if places.get(path) == "unprocessed" or path in lists:
                places[path] = "failed"
                continue
            unresolved = [(prior, reading) for prior, reading in pending if (reading or prior) not in represented]
            if not unresolved:
                continue
            for length in range(len(path) - 1, 0, -1):
                prefix = path[:length]
                if prefix in lists:
                    places[prefix] = "failed"
                    break
            if refused is not None:
                entry = {"path": list(path), "state": "refused"}
                prior_ids = {prior for prior, _ in unresolved}
                if len(prior_ids) == 1 and (previous := self.candidates.get(prior_ids.pop())):
                    target = self.index.by_id_path[tuple(previous.get("schemaPath") or [previous["fieldId"]])]
                    entry["reuse"] = list(target.place(previous.get("occurrences", ())))
                refused.append(entry)
        return places

    def _finish(self, args):
        outcome = args.pop("outcome")
        failed = [list(path) for path in sorted(self.refusals, key=canonical)]
        if outcome != "complete":
            if args["absentFields"] or args["completeLists"]:
                raise ValueError("an incomplete attempt cannot declare absences or close lists")
            if (outcome == "partial") != bool(self.candidates):
                raise ValueError("use partial when candidates were saved, or failed when none were saved")
            failed_places = [list(path) for path, state in self._places().items() if state == "failed"]
            return {"finished": True, "outcome": outcome, "nextUnread": self._next_unread(),
                    "failedProposals": failed, "failedPlaces": failed_places}
        if self._next_unread() is not None or self.source_incomplete:
            raise ValueError("source coverage is incomplete")
        places = self._places()
        if "failed" in places.values():
            raise ValueError("unresolved failed proposals; repair them or finish with outcome partial or failed")
        missing = {path for path, state in places.items() if state == "unprocessed"}
        lists = {path for path, state in places.items() if state == "list"}
        absent = set()
        for field in args["absentFields"]:
            prefix = (field,) if isinstance(field, str) else resolved_place(self.index, self.occurrence_order, field)
            covered = {path for path in places if path[:len(prefix)] == prefix}
            if not prefix or not covered or covered - (missing | lists) or covered & absent:
                raise ValueError("absentFields must name distinct absent fields or subtrees")
            absent.update(covered)
        closed = {resolved_place(self.index, self.occurrence_order, path) for path in args["completeLists"]}
        if missing - absent or closed != lists - absent or len(closed) != len(args["completeLists"]):
            raise ValueError("account for each field and close each list; use status(field) to inspect outstanding paths")
        return {"finished": True, **args, **({"failedProposals": failed} if failed else {})}

    def _status(self, field=None):
        refused = []
        places = self._places(refused if field is not None else None)
        if field is not None:
            if (field,) not in self.index.nodes:
                raise ValueError("use an extractable top-level field ID")
            rows = [{"path": list(path), "state": state} for path, state in places.items() if path[0] == field]
            return {"places": rows + [entry for entry in refused if entry["path"][0] == field]}
        counts = defaultdict(Counter)
        for path, state in places.items():
            counts[path[0]][state] += 1
        # SchemaIndex visits every node once in schema order. Page on these stable boundaries even
        # when a single object has more children than the entire tool feedback allowance.
        fields = []
        for path, node in self.index.nodes.items():
            entry = node.model_dump(by_alias=True, exclude_none=True, exclude={"children", "description", "description_source"})
            if node.instruction_description:
                entry["description"] = node.instruction_description
            if len(path) > 1:
                entry["parent"] = list(path[:-1])
            else:
                entry["coverage"] = dict(counts[node.id])
            fields.append(entry)
        status: dict[str, Any] = {
            "record": self.schema.record_description,
            "nextUnread": self._next_unread(),
            "sourceIncomplete": self.source_incomplete,
            "fields": fields,
        }
        if self.index.filename_ids:
            status["autoPopulatedFields"] = [
                {"id": node.id, "name": node.name, "valueSource": node.value_source}
                for node in self.schema.filename_nodes
            ]
        return status

    def artifact(self):
        if not self.finished:
            raise ValueError("no accepted finish")
        compiled = assemble_proposals(self.schema, self.candidates.values(), source_name=self.evidence.source_name)
        complete = "outcome" not in self.assessment
        fields = compiled["fields"]
        if not complete:
            # The retained compiler distinguishes an unanswered field from a declared absence by its presence.
            produced = compiled["record_field_ids"] | compiled["document_field_ids"]
            fields = {node.name: fields[node.name] for node in self.schema.nodes if node.id in produced}
        return {
            "strategy": "article",
            "records": [fields],
            "evidence": compiled["links"],
            "disagreements": compiled["disagreements"],
            "unverified": [node.name for node in self.schema.document_nodes],
            "piCandidates": list(self.candidates.values()),
            "completeness": {"processing": complete, **self.assessment},
            "complete": False,
            **(
                {"articleItemSegments": [[list(path), sorted(segs)] for path, segs in compiled["item_segments"].items()]}
                if compiled["item_segments"]
                else {}
            ),
        }


def proposal_values(compiled, *, scope: str) -> dict:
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
