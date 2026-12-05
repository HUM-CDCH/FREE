"""Domain tools over pinned Article Evidence; Pi owns the agent session."""
from __future__ import annotations

from collections import Counter, defaultdict
from pathlib import Path
import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import canonical, digest
from kei_exp.kie.extract.pi_values import (
    SchemaIndex, _check_distinct_rows, assemble_proposals, build_derived_link,
    build_span_link, evaluate_operands, materialize_from_span, register_occurrence,
)
from kei_exp.kie.extract.schema import Schema, typed
from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.passages import Evidence

_UNSTORABLE = re.compile(r"[\x00\ud800-\udfff]")


def require_storable(value: Any) -> None:
    if isinstance(value, str) and _UNSTORABLE.search(value):
        raise ValueError("Pi text contains NUL or a lone surrogate")
    if isinstance(value, dict):
        for k, v in value.items():
            require_storable(k)
            require_storable(v)
    elif isinstance(value, (list, tuple)):
        for v in value:
            require_storable(v)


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
    occurrenceSources: list[SelectSpan] | None = None
    value: str | int | float | bool | None = None
    anchor: SelectSpan | None = None
    operands: list[SelectSpan] | None = Field(default=None, min_length=2, max_length=2)
    premises: list[SelectSpan] | None = Field(default=None, min_length=1)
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
    "propose": (Propose, "Save items at schema-ID paths with zero-based list positions. Select read text inline by first/last segment, cell, text, prefix/suffix or code-point offsets. For literals pass anchor and omit value. occurrenceSources identifies enclosing list rows sharing a value."),
    "status": (Status, "Fields and coverage. Pass field for its paths and outcomes."),
    "finish": (Finish, "Finish alone. For complete, read all, name absent fields and close every list by path. If unable to finish, use partial with saved candidates or failed without any."),
}


class RejectedBatchItem(ValueError):
    def __init__(self, index: int, error: Exception, *, distinct_row: bool = False):
        super().__init__(f"items[{index}]: {error}")
        self.index = index
        self.distinct_row = distinct_row


def tool_failure(error: Exception) -> dict:
    message, indexes = str(error), []
    if isinstance(error, RejectedBatchItem):
        indexes = [error.index]
    elif isinstance(error, ValidationError):
        failures = error.errors(include_input=False, include_context=False, include_url=False)
        message = "; ".join(f"{'.'.join(map(str, f['loc']))}: {f['msg']}" for f in failures)
        if any(f["type"] == "string_too_long" and f["loc"][-1:] in (("prefix",), ("suffix",)) for f in failures):
            message += ". Copy a short unique boundary from read. For a table value use its cell ID."
        indexes = sorted({loc[1] for f in failures if len(loc := f["loc"]) > 1 and loc[0] == "items" and type(loc[1]) is int})
    distinct_row = isinstance(error, RejectedBatchItem) and error.distinct_row
    return {"ok": False, "error": message, **({"failedItems": indexes} if indexes else {}),
            **({"distinctRow": True} if distinct_row else {})}


def tool_feedback(name: str, record: dict) -> dict:
    if not record["ok"]:
        return {"error": record["error"]}
    value = record["value"]
    if name == "propose":
        return {"saved": len(value["candidates"])}
    if name == "finish":
        if "outcome" in value:
            return {"attemptOutcome": value["outcome"], "onRetry": "Resume extraction. Use status to find unread source and unresolved fields."}
        return {"finished": True}
    return value


class ArticlePiTools:
    """Domain state for one pinned source and schema; Pi owns the agent session."""

    definitions = [{"name": n, "description": d, "parameters": m.model_json_schema()} for n, (m, d) in TOOLS.items()]

    def __init__(self, evidence: Evidence, schema: Schema, *, run_dir: Path | None = None):
        self.index, self.run_dir, self.schema, self.evidence = SchemaIndex(schema), run_dir, schema, evidence
        self.source_incomplete = bool(
            any(p.text.strip() for p in evidence.withheld) or evidence.order_issues
            or not any(p.text.strip() for p in evidence.passages) or any(p.status != "ok" for p in evidence.passages)
        )
        self.source = SourceTools(evidence)
        self.source_ref = {"generation": evidence.generation, "sourceDigest": evidence.digest, "offsetUnit": "unicode-code-point"}
        self.read_ends: dict[str, int] = {}
        self.cell_cursors: dict[tuple[str, int], int] = {}
        self.candidates: dict[str, dict] = {}
        self.occurrence_order: dict = {}
        self.failed_paths: dict[tuple[str | int, ...], bool] = {}
        self.finished, self.assessment = False, {}

    def execute(self, name: str, arguments: dict) -> dict:
        if self.finished:
            raise ValueError("this Article has already finished")
        if name not in TOOLS:
            raise ValueError(f"unsupported Pi Article tool: {name}")
        args = TOOLS[name][0].model_validate(arguments).model_dump(exclude_none=True)
        if name == "read":
            result = self._read(args)
        elif name in {"outline", "search"}:
            result = self.source.call({"op": "grep" if name == "search" else name, **args})
            if "error" in result:
                raise ValueError(result["error"])
        elif name == "propose":
            result = self._propose(args)
        elif name == "status":
            status = self._status(args.get("field"))
            key, cursor = ("places" if "places" in status else "fields"), args["cursor"]
            if cursor > len(status[key]):
                raise ValueError("cursor exceeds status")
            items = status[key][cursor:]
            result = {**status, key: items[:16], **({"nextCursor": cursor + 16} if len(items) > 16 else {})}
        else:
            result = self._finish(args)
        result.update(self.source_ref)
        return result

    def dump_state(self) -> dict:
        return {
            "sourceRef": self.source_ref, "schemaDigest": digest(self.schema.model_dump()),
            "readEnds": self.read_ends,
            "cellCursors": [[seg, off, cur] for (seg, off), cur in self.cell_cursors.items()],
            "candidates": list(self.candidates.values()),
            "failedPaths": [list(p) for p in sorted(self.failed_paths, key=canonical)],
            "distinctFailedPaths": [list(p) for p, d in sorted(self.failed_paths.items(), key=lambda kv: canonical(kv[0])) if d],
            "finished": self.finished, "assessment": self.assessment,
        }

    def restore_state(self, state: dict) -> None:
        if state["sourceRef"] != self.source_ref or state["schemaDigest"] != digest(self.schema.model_dump()):
            raise ValueError("progress does not belong to this Source Representation and schema")
        self.read_ends = dict(state["readEnds"])
        self.cell_cursors = {(seg, off): cur for seg, off, cur in state["cellCursors"]}
        self.candidates = {c["id"]: c for c in state["candidates"]}
        self.occurrence_order = {}
        for c in self.candidates.values():
            target, keys = self.index.resolve_target(c["path"])
            register_occurrence(self.occurrence_order, target, keys)
        distinct = {tuple(p) for p in state.get("distinctFailedPaths", ())}
        self.failed_paths = {tuple(p): tuple(p) in distinct for p in state.get("failedPaths", ())}
        self.finished, self.assessment = state["finished"], dict(state["assessment"])

    def _read(self, args: dict) -> dict:
        segment, offset = args["segment"], args["offset"]
        if offset > self.read_ends.get(segment, 0) or args["cellCursor"] > self.cell_cursors.get((segment, offset), 0):
            raise ValueError("read the preceding interval before this offset or cell cursor")
        page = self.source.call({"op": "read", **args})
        if "error" in page:
            raise ValueError(page["error"])
        following = (
            {"segment": segment, "offset": offset, "cellCursor": page["nextCellCursor"]} if page["nextCellCursor"] is not None
            else {"segment": segment, "offset": page["nextOffset"]} if page["nextOffset"] is not None
            else {"segment": page["nextSegment"], "offset": 0} if page["nextSegment"] is not None else None
        )
        part = {k: page[k] for k in ("segment", "page", "label", "start", "end", "text", "cells")}
        if page["nextCellCursor"] is not None:
            part["nextCellCursor"] = page["nextCellCursor"]
        result = {"parts": [part], "next": following}
        require_storable(result)
        if self.read_ends.get(segment, -1) < part["end"]:
            if "nextCellCursor" in part:
                self.cell_cursors[segment, part["start"]] = max(part["nextCellCursor"], self.cell_cursors.get((segment, part["start"]), 0))
            else:
                self.cell_cursors.pop((segment, part["start"]), None)
                self.read_ends[segment] = part["end"]
        return result

    def _select(self, args: dict) -> dict:
        result = self.source.call({"op": "extract", **args})
        if "error" in result:
            raise ValueError(result["error"])
        if any(s["end"] > self.read_ends.get(s["segment"], 0) for s in result["spans"]):
            raise ValueError("read all selected source intervals before anchoring")
        cell = args.get("cell")
        return {"anchor": digest([self.evidence.generation, self.evidence.digest, result["spans"], cell]),
                "spans": result["spans"], "raw": result["raw"], "cell": cell}

    def _build_candidate(self, item: dict, staged: dict[str, dict], order: dict) -> tuple[dict, bool]:
        target, occurrences = self.index.resolve_target(item["path"])
        live_names = register_occurrence(order, target, occurrences)
        occ_sources = [self._select(s) for s in item.get("occurrenceSources", ())]
        if occ_sources and len(occ_sources) != len(occurrences):
            raise ValueError("occurrenceSources must identify every enclosing list occurrence")
        value, anchor, operands = item.get("value"), item.get("anchor"), item.get("operands")
        premises = [self._select(s) for s in item.get("premises", ())]
        reason = r if (r := item.get("ungroundedReason")) and r.strip() else None
        link = reference = None
        keep_ev = target.top_node.value_source != "document" and target.policy != "unverified"
        context: list[dict] = []
        if operands is not None or target.leaf_node.calculation is not None:
            if target.leaf_node.calculation is None or operands is None or any(x is not None for x in (anchor, reason)):
                raise ValueError("calculated fields require a declared calculation and two operand anchors")
            left, right = (self._select(s) for s in operands)
            operands = [left["anchor"], right["anchor"]]
            computed, context = evaluate_operands(target.leaf_node, left, right, self.evidence)
            if value is not None and (not typed(value, target.leaf_node) or scalar_key(value) != scalar_key(computed)):
                raise ValueError("proposed value differs from its calculated operands")
            value = computed
        else:
            refs = sum(bool(r) for r in (anchor, premises, reason))
            if refs > 1 or (keep_ev and not refs) or (premises and keep_ev and target.policy != "derived"):
                raise ValueError("provide one anchor, premises (for derived/unverified), or ungroundedReason")
            if anchor:
                sel = self._select(anchor)
                anchor = sel["anchor"]
                first = self.evidence.by_id(sel["spans"][0]["segment"])
                cell = next(c for c in first.table.cells if c.cell_id == sel["cell"]) if sel["cell"] is not None else None
                literal = keep_ev and target.policy != "derived"
                if literal or value is None:
                    value, eq = materialize_from_span(target.leaf_node, sel, self.evidence, cell, value)
                if literal:
                    link = build_span_link(live_names, sel, self.source, cell, verbatim=eq, value=value)
                elif keep_ev:
                    link = build_derived_link(live_names, sel["spans"], self.evidence)
                reference = {**self.source_ref, "spans": sel["spans"], "cell": sel["cell"]}
        if not typed(value, target.leaf_node):
            raise ValueError("proposal does not fit its schema field")
        if premises:
            context.extend(s for sel in premises for s in sel["spans"])
        premises = [sel["anchor"] for sel in premises] or None
        if context:
            spans = list({canonical(s): s for s in context}.values())
            reference = {**self.source_ref, "spans": spans, "cell": None}
            if keep_ev:
                link = build_derived_link(live_names, spans, self.evidence)
        read_in = (list(dict.fromkeys(s["segment"] for s in reference["spans"])) if reference
                   else [seg for seg, end in self.read_ends.items() if end > 0])
        if not read_in:
            raise ValueError("read the source before proposing an ungrounded reading")
        identity = digest([self.evidence.digest, item["path"], value, anchor, operands, premises, occ_sources])
        if identity in self.candidates:
            return self.candidates[identity], False
        if identity in staged:
            return staged[identity], False
        return {"id": identity, "path": item["path"], "value": value, "anchor": anchor, "sourceRef": reference,
                "evidence": link, "readIn": read_in, "ungroundedReason": reason,
                **({"occurrenceSources": occ_sources} if occ_sources else {}),
                **({"operands": operands} if operands else {}), **({"premises": premises} if premises else {})}, True

    def _propose(self, args: dict) -> dict:
        staged, built, order = {}, [], {k: v.copy() for k, v in self.occurrence_order.items()}
        for index, item in enumerate(args["items"]):
            try:
                candidate, is_new = self._build_candidate(item, staged, order)
            except ValueError as error:
                raise RejectedBatchItem(index, error) from error
            staged[candidate["id"]] = candidate
            built.append((candidate, is_new))
        if any(is_new and any(type(step) is int for step in c["path"]) for c, is_new in built):
            for idx, err in _check_distinct_rows(self.evidence, self.index, self.candidates.values(), built):
                raise RejectedBatchItem(idx, err, distinct_row=True) from err
        if self.run_dir is not None:
            if links := [c["evidence"] for c, is_new in built if is_new and c["evidence"] is not None]:
                from kei_exp.kie.extract.value_mark import place_links
                place_links(links, self.evidence.passages, self.run_dir / "input.pdf")
        candidates = [c for c, _ in built]
        require_storable(candidates)
        for c in candidates:
            path = tuple(c["path"])
            self.candidates.setdefault(c["id"], c)
            target, keys = self.index.resolve_target(path)
            register_occurrence(self.occurrence_order, target, keys)
            for end in range(1, len(path) + 1):
                self.failed_paths.pop(path[:end], None)
            for depth, step in enumerate(path):
                if type(step) is int:
                    prefix = path[:depth]
                    n = len(self.occurrence_order.get((tuple(s for s in prefix if type(s) is str), tuple(s for s in prefix if type(s) is int)), ()))
                    for fp in [fp for fp, is_distinct in self.failed_paths.items()
                               if is_distinct and fp[:depth] == prefix and len(fp) > depth and type(fp[depth]) is int and fp[depth] >= n]:
                        self.failed_paths.pop(fp, None)
        return {"candidates": candidates}

    def _next_unread(self) -> dict | None:
        nxt = next(({"segment": p.id, "offset": self.read_ends.get(p.id, 0)}
                    for p in self.evidence.passages if self.read_ends.get(p.id, 0) < len(p.text)), None)
        if nxt and (cell := self.cell_cursors.get((nxt["segment"], nxt["offset"]))):
            nxt["cellCursor"] = cell
        return nxt

    def observe_failure(self, name: str, arguments: dict, result: dict) -> None:
        if name != "propose" or not isinstance(arguments, dict):
            return
        items = arguments.get("items", ())
        if not isinstance(items, list):
            return
        failed = set(result.get("failedItems", ()))
        distinct_row = bool(result.get("distinctRow"))
        for index, item in enumerate(items):
            if not isinstance(item, dict):
                continue
            try:
                self.index.resolve_path(item.get("path"))
            except ValueError:
                continue
            self.failed_paths[tuple(item["path"])] = distinct_row if index in failed else False

    def _places(self, refused: list | None = None) -> dict:
        places = assemble_proposals(self.schema, self.candidates.values(), index=self.index)["places"]
        lists = {path for path, state in places.items() if state == "list"}
        for path in sorted(self.failed_paths, key=canonical):
            if places.get(path) in ("saved", "disagreement"):
                continue
            if places.get(path) == "unprocessed" or path in lists:
                places[path] = "failed"
                continue
            for length in range(len(path) - 1, 0, -1):
                if path[:length] in lists:
                    places[path[:length]] = "failed"
                    break
            else:
                places[(path[0],)] = "failed"
            if refused is not None:
                refused.append({"path": list(path), "state": "refused"})
        return places

    def _finish(self, args: dict) -> dict:
        outcome, failed = args.pop("outcome"), [list(p) for p in sorted(self.failed_paths, key=canonical)]
        if outcome != "complete":
            if args["absentFields"] or args["completeLists"] or (outcome == "partial") != bool(self.candidates):
                raise ValueError("incomplete finish requires matching candidate presence and no absences/closed lists")
            result = {"finished": True, "outcome": outcome, "nextUnread": self._next_unread(),
                      "failedProposals": failed, "failedPlaces": [list(p) for p, s in self._places().items() if s == "failed"]}
        else:
            if self._next_unread() is not None or self.source_incomplete:
                raise ValueError("source coverage is incomplete")
            places = self._places()
            if "failed" in places.values():
                raise ValueError("unresolved failed proposals; repair them or finish with outcome partial or failed")
            missing, lists, absent = {p for p, s in places.items() if s == "unprocessed"}, {p for p, s in places.items() if s == "list"}, set()
            for field in args["absentFields"]:
                self.index.resolve_path(field)
                prefix = tuple(field)
                covered = {p for p in places if p[:len(prefix)] == prefix}
                if not prefix or not covered or covered - (missing | lists) or covered & absent:
                    raise ValueError("absentFields must name distinct absent fields or subtrees")
                absent.update(covered)
            for path in args["completeLists"]:
                self.index.resolve_path(path)
            closed = {tuple(path) for path in args["completeLists"]}
            if missing - absent or closed != lists - absent or len(closed) != len(args["completeLists"]):
                raise ValueError("account for each field and close each list; use status(field) to inspect outstanding paths")
            result = {"finished": True, **args, **({"failedProposals": failed} if failed else {})}
        self.finished = True
        self.assessment = {k: result[k] for k in ("outcome", "nextUnread", "absentFields", "completeLists", "failedProposals", "failedPlaces") if k in result}
        return result

    def _status(self, field: str | None = None) -> dict:
        refused: list = []
        places = self._places(refused if field is not None else None)
        if field is not None:
            if (field,) not in self.index.nodes:
                raise ValueError("use an extractable top-level field ID")
            rows = [{"path": list(path), "state": state} for path, state in places.items() if path[0] == field]
            return {"places": rows + [e for e in refused if e["path"][0] == field]}
        counts = defaultdict(Counter)
        for path, state in places.items():
            counts[path[0]][state] += 1
        fields = []
        for path, node in self.index.nodes.items():
            entry = node.model_dump(by_alias=True, exclude_none=True, exclude={"children", "description", "description_source"})
            if node.instruction_description:
                entry["description"] = node.instruction_description
            entry["parent" if len(path) > 1 else "coverage"] = list(path[:-1]) if len(path) > 1 else dict(counts[node.id])
            fields.append(entry)
        return {
            "record": self.schema.record_description, "nextUnread": self._next_unread(),
            "sourceIncomplete": self.source_incomplete, "fields": fields,
            **({"autoPopulatedFields": [{"id": n.id, "name": n.name, "valueSource": n.value_source}
                                        for n in self.schema.filename_nodes]} if self.index.filename_ids else {}),
        }

    def artifact(self, *, final: bool = True) -> dict:
        if final and not self.finished:
            raise ValueError("no accepted finish")
        compiled = assemble_proposals(self.schema, self.candidates.values(), source_name=self.evidence.source_name, index=self.index)
        complete, fields = final and "outcome" not in self.assessment, compiled["fields"]
        if not complete:
            produced = compiled["record_field_ids"] | compiled["document_field_ids"]
            fields = {node.name: fields[node.name] for node in self.schema.nodes if node.id in produced}
        return {
            "strategy": "article", "records": [fields], "evidence": compiled["links"],
            "disagreements": compiled["disagreements"], "unverified": [n.name for n in self.schema.document_nodes],
            "completeness": {"processing": complete, **self.assessment}, "complete": False,
            **({"articleItemSegments": [[list(p), sorted(s)] for p, s in compiled["item_segments"].items()]} if compiled["item_segments"] else {}),
        }
