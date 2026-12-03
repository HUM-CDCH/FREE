"""Experimental Pi tools over the pinned Article Evidence. Python owns all text coordinates."""
from __future__ import annotations

from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field

from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.contexts import scalar_key
from kei_exp.kie.extract.durable import canonical, digest
from kei_exp.kie.extract.locate import _bounded, _whole_number, forms
from kei_exp.kie.extract.pi_strings import require_storable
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
    first: str = Field(description="First ID from read.parts[].segment.")
    last: str | None = Field(default=None, description="Last read segment ID, if different.")
    cell: str | None = None
    text: str | None = Field(default=None, description="Exact printed text in one segment or cell.")
    start: int | None = Field(default=None, ge=0, description="Inclusive raw offset in first.")
    end: int | None = Field(default=None, ge=0, description="Exclusive raw offset in last or first.")


class Propose(Arguments):
    field: str
    value: str | int | float | bool
    anchor: str | None = Field(default=None, min_length=1)
    segment: str | None = Field(default=None, min_length=1)
    ungroundedReason: str | None = Field(default=None, min_length=1)


class Finish(Arguments):
    absentFields: list[str] = Field(default_factory=list)


TOOLS = {
    "outline": (Outline, "List canonical landmarks and page starts."),
    "search": (Search, "Find text. Read the indicated segments before proposing a value."),
    "read": (Read, "Read consecutive segments and cells. Follow next. Offsets count Unicode code points."),
    "select_span": (SelectSpan, "Anchor read text. Offsets count Unicode code points. For a table cell, specify cell."),
    "propose": (Propose, "Save a scalar by field ID. For an exact string, pass its read segment ID and value. "
                          "Otherwise pass an anchor or ungroundedReason. Preserve alternatives for review."),
    "status": (Outline, "Page through fields, proposals and the next unread interval."),
    "finish": (Finish, "After reading and assessing the entire source, finish alone. List explicitly absent field IDs."),
}


MAX_READ_BYTES = 8192


def read_wire_size(value):
    # The OpenAI tool message carries the JSON result as a string, so the wire escapes it twice.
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
        return {"candidate": {"id": value["candidate"]["id"]}}
    if name == "finish":
        return {"finished": True}
    return value  # read, search, outline and status enforce their limit before the receipt is produced.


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
        self.source_incomplete = bool(any(p.text.strip() for p in evidence.withheld) or evidence.order_issues
                                 or not any(p.text.strip() for p in evidence.passages)
                                 or any(p.status != "ok" for p in evidence.passages))
        # A stable page width keeps cellCursor valid even when subsequent turns request different batch sizes.
        self.source = SourceTools(evidence, read_size=256, cells_per_read=8, table_read_size=128)
        self.source_ref = {"generation": evidence.generation, "sourceDigest": evidence.digest, "offsetUnit": "unicode-code-point"}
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
                raise ValueError('Copy a segment ID from read.parts[].segment into first and, if needed, last. '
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
            missing = {item["id"] for item in status["fields"] if not item["proposals"]}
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
            require_storable(part)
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
                matches = self.source.call({"op": "grep", "text": value}).get("matches", [])
                places = list(dict.fromkeys(span["segment"] for match in matches for span in match["spans"]
                                            if self.read_ends.get(span["segment"], 0) >= span["end"]
                                            and self.evidence.by_id(span["segment"]).text[span["start"]:span["end"]] == value))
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
            link = link_json(source_link((node.name,), {**selected, "value": raw, "cell": cell}, self.source,
                                         raw=True, allow_table_fragment=True))
        identity = digest([self.evidence.digest, node.id, value, anchor])
        if identity in self.candidates:
            return {"candidate": self.candidates[identity]}
        if link is not None and self.run_dir is not None:
            from kei_exp.kie.extract.value_mark import place_links
            place_links([link], self.evidence.passages, self.run_dir / "input.pdf")
        # For an unlocated reading these are the segments shown to the model, not Evidence anchors.
        read_in = (list(dict.fromkeys(span["segment"] for span in reference["spans"])) if reference else
                   [segment for segment, end in self.read_ends.items() if end > 0])
        if not read_in:
            raise ValueError("read the source before proposing an ungrounded reading")
        candidate = {"id": identity, "fieldId": node.id, "value": value, "anchor": anchor, "sourceRef": reference,
                     "evidence": link, "readIn": read_in,
                     "generation": self.evidence.generation, "producingCapture": capture, "ungroundedReason": reason}
        return {"candidate": candidate}

    def _status(self):
        next_read = next(({"segment": p.id, "offset": self.read_ends.get(p.id, 0)}
                          for p in self.evidence.passages if self.read_ends.get(p.id, 0) < len(p.text)), None)
        if next_read:
            cell = self.cell_cursors.get((next_read["segment"], next_read["offset"]))
            if cell:
                next_read["cellCursor"] = cell
        return {"record": self.schema.record_description, "nextUnread": next_read, "sourceIncomplete": self.source_incomplete,
                "fields": [{"id": n.id, "name": n.name, "type": n.type, "description": n.instruction_description,
                            "allowedValues": n.allowed_values,
                            "proposals": [c["value"] for c in self.candidates.values() if c["fieldId"] == n.id]}
                           for n in self.schema.nodes]}

    def provisional_values(self):
        return proposal_values(self.schema, self.candidates.values())

    def artifact(self):
        if not self.finished:
            raise ValueError("no accepted finish")
        result = self.provisional_values()
        return {"strategy": "article", "records": [result["fields"]], "evidence": result["links"],
                "disagreements": result["disagreements"],
                "piCandidates": list(self.candidates.values()), "completeness": {"processing": True}, "complete": False}

def proposal_values(schema, candidates):
    """Compile the same provisional projection from a live session or from its committed proposals alone."""
    fields, links, conflicts, produced = {}, [], [], set()
    for node in schema.nodes:
        alternatives = {}
        for candidate in candidates:
            if candidate["fieldId"] != node.id:
                continue
            produced.add(node.id)
            value = candidate["value"]
            group = alternatives.setdefault(scalar_key(value), {"value": value, "segments": {}})
            group["segments"].update(dict.fromkeys(candidate["readIn"]))
            if candidate["evidence"]:
                links.append(candidate["evidence"])
        readings = [{"value": a["value"], "segments": list(a["segments"])} for a in alternatives.values()]
        fields[node.name] = readings[0]["value"] if len(readings) == 1 else None
        if len(readings) > 1:
            conflicts.append({"path": [node.id], "names": [node.name], "alternatives": readings})
    return {"scope": "document", "fields": fields, "links": links, "disagreements": conflicts,
            "field_ids": produced, "complete": False}
