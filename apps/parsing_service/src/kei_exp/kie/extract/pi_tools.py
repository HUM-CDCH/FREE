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
    legacy_proposals,
    register_occurrence,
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
    path: list[str | int] = Field(min_length=1)
    occurrenceSources: list[str] | None = None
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
    absentFields: list[list[str | int]] = Field(default_factory=list)
    completeLists: list[list[str | int]] = Field(default_factory=list)


TOOLS = {
    "outline": (Outline, "List canonical landmarks and page starts."),
    "search": (Search, "Find text. Read the indicated segments before proposing a value."),
    "read": (Read, "Read consecutive segments and cells. Follow next. Offsets count Unicode code points."),
    "select_span": (SelectSpan, "Anchor read text by first/last segment, cell, text, prefix/suffix, or code-point offsets."),
    "propose": (Propose, "Save items at schema-ID paths with zero-based list positions. For literals pass an anchor and omit value. occurrenceSources can identify enclosing list rows sharing a value."),
    "status": (Status, "Fields and coverage. Pass field for its paths and outcomes."),
    "finish": (Finish, "Finish alone. For complete, read all, name absent fields and close every list by path. If unable to finish, use partial with saved candidates or failed without any."),
}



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


def tool_feedback(name, record):
    """Keep the complete receipt durable; avoid echoing large mutations or validation errors into the next turn."""
    value = record["value"] if record["ok"] else {"error": record["error"]}
    if not record["ok"]:
        return value
    if name == "select_span":
        return {"anchor": value["anchor"]}
    if name == "propose":
        # No tool takes a candidate digest. Only a selected anchor is a reusable model-facing handle.
        return {"saved": len(value["candidates"])}
    if name == "finish":
        if "outcome" in value:
            return {"attemptOutcome": value["outcome"], "onRetry": "Resume extraction. Use status to find unread source and unresolved fields."}
        return {"finished": True}
    return value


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
    """Domain state for one pinned source and schema; Pi owns the agent session."""

    definitions = [
        {"name": name, "description": desc, "parameters": model.model_json_schema()}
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
        self.source = SourceTools(evidence)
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

    def execute(self, name: str, arguments: dict, *, attempt_id: str | None = None) -> dict:
        if self.finished:
            raise ValueError("this Article has already finished")
        if name not in TOOLS:
            raise ValueError(f"unsupported Pi Article tool: {name}")
        model = TOOLS[name][0]
        args = model.model_validate(arguments).model_dump(exclude_none=True)
        if name == "read":
            result = self._read(args)
        elif name in {"outline", "search"}:
            result = self.source.call({"op": "grep" if name == "search" else name, **args})
            if "error" in result:
                raise ValueError(result["error"])
        elif name == "select_span":
            result = self._select(args)
        elif name == "propose":
            result = self._propose(args, attempt_id)
            if self.index.filename_ids:
                result["sourceName"] = self.evidence.source_name
        elif name == "status":
            status = self._status(args.get("field"))
            key = "places" if "places" in status else "fields"
            cursor = args["cursor"]
            if cursor > len(status[key]):
                raise ValueError("cursor exceeds status")
            status[key] = status[key][cursor:]
            result = {**status, key: status[key][:16]}
            if len(status[key]) > 16:
                result["nextCursor"] = cursor + 16
        else:
            result = self._finish(args)
        result.update(self.source_ref)
        require_storable(result)
        self.restore(name, arguments, result)
        return result

    def dump_state(self):
        """Only application progress is durable here; Pi persists its own conversation."""
        return {"sourceRef": self.source_ref, "schemaDigest": digest(self.schema.model_dump()),
                "readEnds": self.read_ends,
                "cellCursors": [[segment, offset, cursor] for (segment, offset), cursor in self.cell_cursors.items()],
                "anchors": self.anchors, "candidates": list(self.candidates.values()),
                "refusals": [[list(path), [list(pair) for pair in sorted(pending, key=canonical)]] for path, pending in self.refusals.items()],
                "finished": self.finished, "assessment": self.assessment}

    def restore_state(self, state):
        if state["sourceRef"] != self.source_ref or state["schemaDigest"] != digest(self.schema.model_dump()):
            raise ValueError("progress does not belong to this Source Representation and schema")
        self.read_ends = dict(state["readEnds"])
        self.cell_cursors = {(segment, offset): cursor for segment, offset, cursor in state["cellCursors"]}
        self.anchors = dict(state["anchors"])
        self.candidates = {candidate["id"]: candidate for candidate in state["candidates"]}
        self.occurrence_order = {}
        for candidate in self.candidates.values():
            target, keys = self.index.resolve_target(candidate["path"])
            register_occurrence(self.occurrence_order, target, keys)
        self.refusals = {tuple(path): {tuple(pair) for pair in pending} for path, pending in state["refusals"]}
        self.finished, self.assessment = state["finished"], dict(state["assessment"])

    def import_proposals(self, receipts):
        """Preserve real saved pilot values while retiring its arbitrary occurrence keys."""
        if any(receipt.get(key) != value for receipt in receipts for key, value in self.source_ref.items()):
            raise ValueError("tool result does not belong to this Source Representation")
        self.restore("propose", {}, {**self.source_ref, "candidates": legacy_proposals(self.schema, receipts)})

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
            items = result["candidates"]
            submitted = set()
            for candidate in items:
                self.candidates.setdefault(candidate["id"], candidate)
                target, keys = self.index.resolve_target(candidate["path"])
                register_occurrence(self.occurrence_order, target, keys)
                if self.refusals:
                    place = target.place(keys)
                    submitted.update(place[:end] for end in range(1, len(place) + 1))
            # A valid member submission also corrects a malformed proposal addressed to its list.
            for refused, pending in self.refusals.items():
                if pending and refused in submitted:
                    pending.clear()
        elif name == "finish":
            self.finished = result["finished"]
            self.assessment = {key: result[key] for key in ("outcome", "nextUnread", "absentFields", "completeLists", "failedProposals", "failedPlaces") if key in result}

    def _read(self, args):
        segment, offset = args["segment"], args["offset"]
        if offset > self.read_ends.get(segment, 0) or args["cellCursor"] > self.cell_cursors.get((segment, offset), 0):
            raise ValueError("read the preceding interval before this offset or cell cursor")
        page = self.source.call({"op": "read", **args})
        if "error" in page:
            raise ValueError(page["error"])
        following = None
        if page["nextCellCursor"] is not None:
            following = {"segment": segment, "offset": offset, "cellCursor": page["nextCellCursor"]}
        elif page["nextOffset"] is not None:
            following = {"segment": segment, "offset": page["nextOffset"]}
        elif page["nextSegment"] is not None:
            following = {"segment": page["nextSegment"], "offset": 0}
        part = {key: page[key] for key in ("segment", "page", "label", "start", "end", "text", "cells")}
        if page["nextCellCursor"] is not None:
            part["nextCellCursor"] = page["nextCellCursor"]
        return {"parts": [part], "next": following}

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
        return self._select({"first": segment, "text": value})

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

    def _build_candidate(self, item: dict, attempt: str, staged: dict[str, dict], order) -> tuple[dict, bool]:
        """Validate and construct one candidate without mutating `self`. Returns `(candidate, is_new)`."""
        target, occurrences = self.index.resolve_target(item["path"])
        live_name_path = register_occurrence(order, target, occurrences)
        occurrence_sources = [self._require_anchor(key) for key in item.get("occurrenceSources", ())]
        if occurrence_sources and len(occurrence_sources) != len(occurrences):
            raise ValueError("occurrenceSources must identify every enclosing list occurrence")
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

        identity = digest([self.evidence.digest, item["path"], value, anchor,
                           operands, premises, occurrence_sources])

        if identity in self.candidates:
            return self.candidates[identity], False
        if identity in staged:
            return staged[identity], False

        candidate = {
            "id": identity,
            "path": item["path"],
            "value": value,
            "anchor": anchor,
            "sourceRef": reference,
            "evidence": link,
            "readIn": read_in,
            "generation": self.evidence.generation,
            "producingAttempt": attempt,
            "ungroundedReason": reason,
            **({"occurrenceSources": occurrence_sources} if occurrence_sources else {}),
            **({"operands": operands} if operands else {}),
            **({"premises": premises} if premises else {}),
        }
        return candidate, True

    def _propose(self, args, attempt):
        if not attempt:
            raise ValueError("propose requires its producing attempt")
        raw_items = args["items"]

        staged: dict[str, dict] = {}
        built: list[tuple[dict, bool]] = []
        order = {key: items.copy() for key, items in self.occurrence_order.items()}
        for index, item in enumerate(raw_items):
            try:
                candidate, is_new = self._build_candidate(item, attempt, staged, order)
            except ValueError as error:
                raise RejectedBatchItem(index, error) from error
            staged[candidate["id"]] = candidate
            built.append((candidate, is_new))

        if any(is_new and any(type(step) is int for step in candidate["path"]) for candidate, is_new in built):
            # All prospective sibling values can identify rows, including a later item in this atomic batch.
            checks = OccurrenceEvidence(self.evidence, self.index, self.candidates.values(), staged.values())
            for index, (candidate, is_new) in enumerate(built):
                if is_new:
                    try:
                        checks.admit(candidate)
                    except ValueError as error:
                        raise RejectedBatchItem(index, error) from error

        if self.run_dir is not None:
            links = [candidate["evidence"] for candidate, is_new in built if is_new and candidate["evidence"] is not None]
            if links:
                from kei_exp.kie.extract.value_mark import place_links
                place_links(links, self.evidence.passages, self.run_dir / "input.pdf")

        results = [candidate for candidate, _ in built]
        return {"candidates": results}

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
        if name != "propose" or not isinstance(arguments, dict):
            return
        items = arguments.get("items", ())
        for index in result.get("failedItems", ()):
            if not isinstance(items, list) or not 0 <= index < len(items) or not isinstance(items[index], dict):
                continue
            path = items[index].get("path")
            try:
                self.index.resolve_path(path)
            except ValueError:
                continue
            pending = self.refusals.setdefault(tuple(path), set())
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
            checks = OccurrenceEvidence(self.evidence, self.index, (), ())
            represented = represented | {checks.reading_id(c) for c in self.candidates.values() if c.get("sourceRef")}
        for refused_path, pending in self.refusals.items():
            path = refused_path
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
                    entry["reuse"] = previous["path"]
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
            self.index.resolve_path(field)
            prefix = tuple(field)
            covered = {path for path in places if path[:len(prefix)] == prefix}
            if not prefix or not covered or covered - (missing | lists) or covered & absent:
                raise ValueError("absentFields must name distinct absent fields or subtrees")
            absent.update(covered)
        for path in args["completeLists"]:
            self.index.resolve_path(path)
        closed = {tuple(path) for path in args["completeLists"]}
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
