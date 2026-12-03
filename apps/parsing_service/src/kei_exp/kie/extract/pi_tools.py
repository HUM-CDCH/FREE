"""Experimental Pi tools over the pinned Article Evidence. Python owns all text coordinates."""
from __future__ import annotations

from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field

from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.contexts import value_disagreements
from kei_exp.kie.extract.durable import digest
from kei_exp.kie.extract.locate import _bounded, _whole_number, forms
from kei_exp.kie.extract.schema import Schema, typed
from kei_exp.kie.extract.source_batch import source_link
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
    start: int | None = Field(default=None, ge=0)
    end: int | None = Field(default=None, ge=0)


class Propose(Arguments):
    field: str
    value: str | int | float | bool
    anchor: str | None = None
    segment: str | None = None
    ungroundedReason: str | None = Field(default=None, min_length=1)


class Finish(Arguments):
    absentFields: list[str] = Field(default_factory=list)


TOOLS = {
    "outline": (Outline, "List canonical landmarks and page starts."),
    "search": (Search, "Find text. Read the indicated segments before proposing a value."),
    "read": (Read, "Read a window of consecutive raw segments and cells. Use next for the following window. Offsets count Unicode code points."),
    "select_span": (SelectSpan, "Anchor a literal in read text by exact text or half-open code point offsets. "
                                  "Name the cell in a table. Use first and last for a selection across segments."),
    "propose": (Propose, "Save one typed scalar by field ID. For an exact string, pass the read segment ID with value. "
                          "Alternatively pass an anchor from select_span or explain why the value is ungrounded. "
                          "Preserve alternative readings. The researcher reviews candidates."),
    "status": (Arguments, "Show requested fields, proposals and the next unread source interval."),
    "finish": (Finish, "After reading and assessing the entire source, finish alone. List explicitly absent field IDs."),
}


class ArticlePiTools:
    """One generation and schema. Rebuild local state in ledger order with restore before another turn."""

    definitions = [{"name": name, "description": desc, "parameters": model.model_json_schema()}
                   for name, (model, desc) in TOOLS.items()]

    def __init__(self, evidence: Evidence, schema: Schema, *, run_dir: Path | None = None):
        if schema.record_scope != "document":
            raise ValueError("the Pi Article pilot requires document Record Scope")
        for node in schema.nodes:
            if (node.type not in {"verbatim-string", "string", "integer", "number", "boolean"}
                    or node.evidence_policy not in (None, "quoted") or node.value_source is not None):
                raise ValueError(f"unsupported Pi Article field: {node.name}; expected a quoted record scalar")
        self.run_dir = run_dir
        self.schema = schema
        self.nodes = {node.id: node for node in schema.nodes}
        if len(self.nodes) != len(schema.nodes):
            raise ValueError("Pi Article requires unique field IDs")
        self.evidence = evidence
        self.source = SourceTools(evidence)
        self.read_ends: dict[str, int] = {}
        self.cell_cursors: dict[tuple[str, int], int] = {}
        self.anchors: dict[str, dict] = {}
        self.candidates: dict[str, dict] = {}
        self.finished = False

    def execute(self, name: str, arguments: dict, *, capture_id: str | None = None) -> dict:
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
        elif name == "select_span":
            result = self._select(args)
        elif name == "propose":
            result = self._propose(args, capture_id)
        elif name == "status":
            result = self._status()
        else:
            status = self._status()
            if status["nextUnread"] is not None or status["sourceIncomplete"]:
                raise ValueError("source coverage is incomplete")
            missing = {item["id"] for item in status["fields"] if not item["proposals"]}
            absent = args["absentFields"]
            if len(set(absent)) != len(absent) or missing != set(absent):
                raise ValueError("account for each field with a proposal or one explicit absent field ID")
            result = {"finished": True, "absentFields": absent}
        result.update(generation=self.evidence.generation, sourceDigest=self.evidence.digest, offsetUnit="unicode-code-point")
        self.restore(name, arguments, result)
        return result

    def restore(self, name: str, arguments: dict, result: dict):
        """Apply a successful committed result. Reapplying it is idempotent; failed calls have no effects."""
        if (result.get("generation") != self.evidence.generation or result.get("sourceDigest") != self.evidence.digest
                or result.get("offsetUnit") != "unicode-code-point"):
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
            candidate = result["candidate"]
            self.candidates.setdefault(candidate["id"], candidate)
        elif name == "finish":
            self.finished = result["finished"]

    def _read(self, args):
        segment, offset = args["segment"], args["offset"]
        if offset > self.read_ends.get(segment, 0) or args["cellCursor"] > self.cell_cursors.get((segment, offset), 0):
            raise ValueError("read the preceding interval before this offset or cell cursor")
        parts, size, cells = [], 0, 0
        cursor = args
        # SourceTools emits up to 1,200 code points or 64 cells per read.
        while cursor and size < 3000 and len(parts) < 48 and cells < 64:
            page = self.source.call({"op": "read", **cursor})
            if "error" in page:
                raise ValueError(page["error"])
            part = {key: page[key] for key in ("segment", "page", "label", "start", "end", "text")}
            size += len(part["text"])
            if page["cells"]:
                part["cells"] = page["cells"]
                cells += len(page["cells"])
            if page["nextCellCursor"] is not None:
                part["nextCellCursor"] = page["nextCellCursor"]
                cursor = {"segment": page["segment"], "offset": page["start"], "cellCursor": page["nextCellCursor"]}
            elif page["nextOffset"] is not None:
                cursor = {"segment": page["segment"], "offset": page["nextOffset"]}
            elif page["nextSegment"] is not None:
                cursor = {"segment": page["nextSegment"], "offset": 0}
            else:
                cursor = None
            parts.append(part)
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

    def _propose(self, args, capture):
        if not capture:
            raise ValueError("propose requires its producing capture")
        node = self.nodes.get(args["field"])
        value, anchor, reason = args["value"], args.get("anchor"), args.get("ungroundedReason")
        if node is None or not typed(value, node):
            raise ValueError("proposal does not fit its schema field")
        segment = args.get("segment")
        if sum(bool(ref) for ref in (anchor, segment, reason and reason.strip())) != 1:
            raise ValueError("provide one anchor, one segment for a literal, or a reason for ungrounded evidence")
        selected = None
        if segment:
            if not isinstance(value, str):
                raise ValueError("use select_span for typed non-string values")
            try:
                selected = self._select({"first": segment, "text": value})
            except ValueError as error:
                # A bad address must never relocate evidence. Give the agent the same
                # bounded search hints it could request, for an explicit new proposal.
                matches = self.source.grep(value)["matches"]
                places = list(dict.fromkeys(span["segment"] for match in matches for span in match["spans"]
                                            if self.read_ends.get(span["segment"], 0) >= span["end"]))
                hint = f" Matching read segments: {', '.join(places)}." if places else ""
                raise ValueError(f"{error}. Check the selected segment or use search.{hint}") from error
            anchor = selected["anchor"]
        elif anchor:
            if anchor not in self.anchors:
                raise ValueError("unknown anchor in this selection")
            selected = self.anchors[anchor]
        link = reference = None
        if selected:
            reference = {"generation": self.evidence.generation, "sourceDigest": self.evidence.digest,
                         "spans": selected["spans"], "cell": selected["cell"], "offsetUnit": "unicode-code-point"}
            raw = "\n".join(selected["raw"])
            if raw not in forms(value):
                raise ValueError("proposed value differs from its canonical text")
            first = self.evidence.by_id(selected["spans"][0]["segment"])
            cell = selected["cell"]
            if cell is not None:
                cell = next(c for c in first.table.cells if c.cell_id == cell)
            if node.type in {"integer", "number", "boolean"}:
                span = selected["spans"][0]
                text, base = (cell.text, cell.start) if cell is not None else (first.text, 0)
                a, b = span["start"] - base, span["end"] - base
                if len(selected["spans"]) != 1 or not _bounded(text, a, b) or (
                        node.type != "boolean" and not _whole_number(text, a, b, raw.startswith(("-", "+")))):
                    raise ValueError("the selection is a fragment of a printed value")
            link = link_json(source_link((node.name,), {**selected, "value": raw, "cell": cell}, self.source, raw=True))
        identity = digest([self.evidence.digest, node.id, value, anchor])
        if identity in self.candidates:
            return {"candidate": self.candidates[identity]}
        if link is not None and self.run_dir is not None:
            from kei_exp.kie.extract.value_mark import place_links
            place_links([link], self.evidence.passages, self.run_dir / "input.pdf")
        candidate = {"id": identity, "fieldId": node.id, "value": value, "anchor": anchor, "sourceRef": reference,
                     "evidence": link,
                     "generation": self.evidence.generation, "producingCapture": capture, "ungroundedReason": reason}
        return {"candidate": candidate}

    def _status(self):
        next_read = next(({"segment": p.id, "offset": self.read_ends.get(p.id, 0)}
                          for p in self.evidence.passages if self.read_ends.get(p.id, 0) < len(p.text)), None)
        if next_read:
            cell = self.cell_cursors.get((next_read["segment"], next_read["offset"]))
            if cell:
                next_read["cellCursor"] = cell
        source_incomplete = bool(any(p.text.strip() for p in self.evidence.withheld) or self.evidence.order_issues
                                 or not any(p.text.strip() for p in self.evidence.passages)
                                 or any(p.status != "ok" for p in self.evidence.passages))
        return {"record": self.schema.record_description, "nextUnread": next_read, "sourceIncomplete": source_incomplete,
                "fields": [{"id": n.id, "name": n.name, "type": n.type, "description": n.instruction_description,
                            "allowedValues": n.allowed_values,
                            "proposals": [c["value"] for c in self.candidates.values() if c["fieldId"] == n.id]}
                           for n in self.schema.nodes]}

    def _values(self):
        candidates = list(self.candidates.values())
        readings = [{self.nodes[c["fieldId"]].name: c["value"]} for c in candidates]
        fields, conflicts, links = {}, [], []
        for field in self._status()["fields"]:
            values = list(dict.fromkeys(field["proposals"]))
            name = field["name"]
            fields[name] = values[0] if len(values) == 1 else None
            if len(values) > 1:
                conflicts.append({"path": [name]})
            else:
                links.extend(c["evidence"] for c in candidates if c["fieldId"] == field["id"] and c["evidence"])
        return fields, links, value_disagreements(readings, conflicts, self.schema.nodes)

    def provisional_values(self):
        """Arguments for retained.publish_values after a committed proposal."""
        fields, links, disagreements = self._values()
        return {"scope": "document", "fields": fields, "links": links, "disagreements": disagreements,
                "field_ids": {c["fieldId"] for c in self.candidates.values()}, "complete": False}

    def artifact(self):
        if not self.finished:
            raise ValueError("no accepted finish")
        fields, links, disagreements = self._values()
        return {"strategy": "article", "records": [fields], "evidence": links, "disagreements": disagreements,
                "piCandidates": list(self.candidates.values()), "completeness": {"processing": True}, "complete": False}
