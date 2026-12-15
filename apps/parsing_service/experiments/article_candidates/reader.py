"""Experimental Article method. Read alternatives at their sources; resolve only by reference to validated readings."""
from __future__ import annotations

import hashlib
import json
import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime

from kei_exp.kie.blocks import Span
from kei_exp.kie.extract.assembly import artifact
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.contexts import Context, partition
from kei_exp.kie.extract.locate import BlockText, forms, locate
from kei_exp.kie.extract.method import LimitedCounter, REFERENCE
from kei_exp.kie.extract.models import as_router
from kei_exp.kie.extract.schema import Node, conform, json_schema, notes, typed
from kei_exp.kie.extract.stages import DOCUMENT, GUARDRAIL, REPLY_TOKENS, Issue, Link
from kei_exp.kie.passages import Evidence, Passage
from kei_exp.pagefile import TableCell

VERSION = "article-candidates-v3"
READ = (
    "Read each scalar as an array of alternatives. Each alternative gives the typed value, an exact contiguous "
    "quote supporting that value for this field, and as origin the bracketed tag, such as [p1_s4], that heads the "
    "passage holding the quote. Give [] when absent. Keep the source's list items distinct; their scalar leaves each "
    "have their own alternatives. Use a cell's tag for a quote in a specific table cell. The origin is never a "
    "printed field name, and a quote never includes a tag."
)
RESOLVE = (
    "Choose the document's own readings using their value, quote, source origin and original item path. Return "
    "the requested record shape, with one offered candidate ID (such as C1, never the value itself) for each "
    "supported scalar or null when undecided or unsupported. Keep the document's own list items in source order. "
    "Keep the fields of each original item together. Exclude other works' values and repeated readings of the same item."
)


def _choices(shape, offered, field=()):
    """AMENDMENT-04: a resolved scalar may name only an ID offered for its field, or null."""
    if "properties" in shape:
        return {**shape, "properties": {key: _choices(spec, offered, (*field, key))
                                        for key, spec in shape["properties"].items()}}
    if "items" in shape:
        return {**shape, "items": _choices(shape["items"], offered, field)}
    ids = [c["id"] for c in offered if tuple(p for p in c["path"] if not isinstance(p, int)) == field]
    return {**shape, "enum": [*ids, None]}


def _reply_schema(shape, *, reading):
    """Preserve FREE field, item and enum types. Only the scalar representation differs between the two calls."""
    if "properties" in shape:
        return {**shape, "properties": {key: _reply_schema(spec, reading=reading)
                                        for key, spec in shape["properties"].items()}}
    if "items" in shape:
        return {**shape, "items": _reply_schema(shape["items"], reading=reading)}
    if not reading:
        return {"type": ["string", "null"]}
    value = dict(shape)
    if isinstance(value["type"], list):
        value["type"] = next(t for t in value["type"] if t != "null")
    if "enum" in value:
        value["enum"] = [v for v in value["enum"] if v is not None]
    props = {"value": value, "quote": {"type": "string"}, "origin": {"type": "string"}}
    return {"type": "array", "items": {"type": "object", "properties": props,
                                       "required": list(props), "additionalProperties": False}}


@dataclass(frozen=True)
class Unit:
    passage: Passage
    cell: TableCell | None = None

    @property
    def label(self):
        return self.passage.id if self.cell is None else f"{self.passage.id}/{self.cell.cell_id}"

    @property
    def text(self):
        return self.passage.text if self.cell is None else self.cell.text


def _units(passages):
    for passage in passages:
        yield Unit(passage)
        if passage.table:
            for cell in passage.table.cells:
                if cell.text.strip():
                    yield Unit(passage, cell)


def _system(instruction, schema, nodes):
    return "\n".join([GUARDRAIL, instruction, f"A record is: {schema.record_description}", *notes(nodes)])


def _read_request(passages, schema):
    text = "\n\n".join(f"[{unit.label}]\n{unit.text}" for unit in _units(passages))
    return (_system(DOCUMENT + "\n" + READ, schema, schema.nodes), text,
            _reply_schema(json_schema(schema.nodes), reading=True))


def _contexts(evidence, schema, counters):
    def count(passages):
        return counters["fields"].request_tokens(*_read_request(passages, schema))

    if count(evidence.passages) + REPLY_TOKENS <= counters["fields"].context_tokens:
        return [Context(evidence.passages)], counters
    limit = min(counter.context_tokens for counter in counters.values())

    def fits(passages):
        counted = count(passages)
        return counted + max(counted, REPLY_TOKENS) <= limit

    groups = partition(evidence.passages, fits) or [Context(())]
    return groups, {role: LimitedCounter(counter, limit) for role, counter in counters.items()}


def _walk(nodes, answer, path, leaf, invalid):
    """Traverse both reply shapes by the declared fields and array item type; model keys never create schema paths."""
    if not isinstance(answer, dict):
        invalid(path, answer)
        answer = {}
    return {node.name: _field(node, answer.get(node.name), (*path, node.name), leaf, invalid) for node in nodes}


def _field(node, answer, path, leaf, invalid):
    if answer is None:
        return None
    if node.type == "object":
        return _walk(node.children, answer, path, leaf, invalid)
    if node.type != "array":
        return leaf(node, answer, path)
    if not isinstance(answer, list):
        invalid(path, answer)
        return None
    item = Node(id=node.id, name=node.name, type=node.item_type or "object", children=node.children)
    return [_field(item, value, (*path, i), leaf, invalid) for i, value in enumerate(answer)]


@dataclass(frozen=True)
class Candidate:
    id: str
    path: tuple
    context: int
    value: object
    quote: str
    unit: Unit

    def dumped(self):
        return {"id": self.id, "path": list(self.path), "context": self.context,
                "value": self.value, "quote": self.quote, "origin": self.unit.label}

    def evidence(self, path):
        """One checked quote. Repeated quotes in the unit have no invented occurrence or value location."""
        passage, cell = self.unit.passage, self.unit.cell
        proof = {"path": list(path), "segment": passage.id, "cell": cell.cell_id if cell else None,
                 "quote": self.quote, "attribution": "model_attested"}
        low, high = (cell.start, cell.end) if cell else (0, len(passage.text))
        start = passage.text.index(self.quote, low, high)
        end = start + len(self.quote)
        unique = passage.text.find(self.quote, start + 1, high) < 0
        if unique:
            proof.update(start=start, end=end)
        span = Span(segment_id=passage.id, start=0, end=len(passage.text))
        block = BlockText.of([(passage.id, passage.text, span)])
        matches = {(group[0].start, group[-1].end) for form in forms(self.value)
                   for group in locate(block, form, within=(start, end),
                                       numeric=type(self.value) in (int, float) or form.isdigit())}
        location = None
        if unique and len(matches) == 1 and (cell or not (passage.table or passage.label == "Table")):
            [(value_start, value_end)] = matches
            location = {"spans": [{"segment": passage.id, "start": value_start, "end": value_end}],
                        "raw": passage.text[value_start:value_end]}
        precise = cell is not None and cell.bbox_pt is not None
        link = Link(path, passage.id, passage.page, tuple(cell.bbox_pt) if precise else passage.bbox_pt,
                    bool(matches), "model", cell.cell_id if precise else None,
                    "cell" if precise else passage.precision, location)
        return link, proof


def _collect(nodes, reply, group, index, candidates, rejected):
    units = {unit.label: unit for unit in _units(group.passages)}

    def reject(path, answer, reason="invalid_shape"):
        rejected.append({"context": index, "path": list(path), "reading": answer, "reason": reason})

    def leaf(node, answers, path):
        if isinstance(answers, dict):
            answers = [answers]  # NuExtract returns a list member's single alternative without its list (pilot, v2).
        if not isinstance(answers, list):
            return reject(path, answers)
        for answer in answers:
            if not isinstance(answer, dict) or set(answer) != {"value", "origin", "quote"}:
                reject(path, answer)
                continue
            value, quote, origin = answer["value"], answer["quote"], answer["origin"]
            if isinstance(origin, str) and origin.startswith("[") and origin.endswith("]"):
                origin = origin[1:-1]  # The tag as the request prints it.
            unit = units.get(origin) if isinstance(origin, str) else None
            if node.type == "integer" and type(value) is float and value.is_integer():
                value = int(value)  # Same whole-number reading accepted by Article.
            if not typed(value, node):
                reject(path, answer, "invalid_value")
            elif unit is None:
                reject(path, answer, "invalid_origin")
            elif not isinstance(quote, str) or not quote.strip() or quote not in unit.text:
                reject(path, answer, "invalid_quote")
            else:
                label = f"C{len(candidates) + 1}"
                candidates[label] = Candidate(label, path, index, value, quote, unit)

    _walk(nodes, reply, (), leaf, reject)


def _resolve(schema, candidates, chat, counter, calls, issues):
    nodes = schema.nodes

    def request(fields):
        names = {node.name for node in fields}
        offered = [candidate.dumped() for candidate in candidates.values() if candidate.path[0] in names]
        return (_system(RESOLVE, schema, fields), json.dumps(offered, ensure_ascii=False),
                _choices(_reply_schema(json_schema(fields), reading=False), offered))

    # Split an oversized decision only at independent top-level fields. A single place too large to compare is
    # recorded as a refused call, never partially compared or silently truncated.
    combined = request(nodes)
    fits = counter.request_tokens(*combined) + REPLY_TOKENS <= counter.context_tokens
    batches = [nodes] if fits else [[node] for node in nodes]
    decisions = {}
    for fields in batches:
        system, user, shape = combined if fits else request(fields)
        counted = counter.request_tokens(system, user, shape)
        reply, attempts = complete(chat, stage="arbitration", record=0, system=system, user=user, schema=shape,
                                   counter=counter, max_tokens=max(REPLY_TOKENS, counter.context_tokens - counted))
        calls.extend(attempts)
        if not attempts[-1].ok:
            issues.append(Issue("call_failed", attempts[-1].error or "candidate resolution failed", 0))
        elif isinstance(reply, dict):
            decisions.update({field.name: reply.get(field.name) for field in fields})
            if any(field.name not in reply for field in fields):
                issues.append(Issue("invalid_resolution", "resolution omitted a field", 0))
        else:
            issues.append(Issue("invalid_resolution", "resolution must return an object", 0))
    return decisions


def _selected(nodes, decisions, candidates, issues):
    by_id = {}
    # Reordering arrays is legitimate. Each resolved item's members must come from a single observed item,
    # and one original item cannot be emitted as two. Neither a moved field nor a copied ID is a new reading.
    item_origins, item_destinations = {}, {}

    def invalid(path, answer):
        issues.append(Issue("invalid_resolution", f"invalid selection {answer!r}", 0, ("records", 0, *path)))

    def leaf(node, label, path):
        c = candidates.get(label) if isinstance(label, str) else None
        if not c or label in by_id or len(c.path) != len(path):
            return invalid(path, label)
        items = []
        for i, (source, target) in enumerate(zip(c.path, path)):
            if type(source) is int and type(target) is int:
                origin, dest = (c.context, c.path[:i + 1]), path[:i + 1]
                if item_origins.get(dest, origin) != origin or item_destinations.get(origin, dest) != dest:
                    return invalid(path, label)
                items.append((origin, dest))
            elif source != target:
                return invalid(path, label)
        for origin, dest in items:
            item_origins[dest], item_destinations[origin] = origin, dest
        by_id[label] = c
        return label

    # Conform the IDs first. Removing an empty array item must move its Evidence along with its value.
    root = conform(_walk(nodes, decisions, (), leaf, invalid), nodes)
    links, proofs = [], []

    def materialize(node, label, path):
        c = by_id[label]
        link, proof = c.evidence(("records", 0, *path))
        links.append(link)
        proofs.append(proof)
        return c.value

    return _walk(nodes, root, (), materialize, invalid), links, proofs, set(by_id)


def _unsettled(candidates, selected):
    # Outside lists the same schema path is the same claim in all contexts. A list index only identifies a reading's
    # local item; rivals for it must have been read in that same item.
    groups = defaultdict(list)
    for c in candidates.values():
        key = (c.path, c.context if any(isinstance(p, int) for p in c.path) else None)
        groups[key].append(c)
    unresolved = []
    for (path, _), group in groups.items():
        if any(c.id in selected for c in group) or len({json.dumps(c.value) for c in group}) < 2:
            continue
        unresolved.append({"names": list(path), "alternatives": [c.dumped() for c in group]})
    return unresolved


def extract(evidence: Evidence, request, chat, *, counter) -> dict:
    """Run only with the frozen full-source Article settings. The caller supplies both already pinned counters."""
    if request.options.strategy != "article" or request.options.article != REFERENCE or request.options.start_page:
        raise ValueError("the candidate experiment requires the default full-source Article with source-order reads")
    clock, started = time.monotonic(), datetime.now(UTC).isoformat()
    # An Article has one root. Every model-read field (including document metadata) follows its quote through
    # resolution. Only the declared source filename comes from the deterministic production merge.
    schema = request.schema_.model_copy(update={"nodes": [node for node in request.schema_.nodes
                                                         if node.value_source != "source-filename"]})
    chat = as_router(chat)
    groups, counters = _contexts(evidence, schema, counter) if schema.nodes else ([], counter)
    calls, issues = [], []
    candidates, rejected = {}, []
    answered = not schema.nodes
    for index, group in enumerate(groups):
        system, user, shape = _read_request(group.passages, schema)
        counted = counters["fields"].request_tokens(system, user, shape)
        reply, attempts = complete(chat, stage="record", record=0, system=system, user=user, schema=shape,
                                   counter=counters["fields"],
                                   max_tokens=max(REPLY_TOKENS, counters["fields"].context_tokens - counted))
        calls.extend(attempts)
        if attempts[-1].ok:
            _collect(schema.nodes, reply, group, index, candidates, rejected)
            answered |= isinstance(reply, dict)
        else:
            issues.append(Issue("call_failed", attempts[-1].error or "candidate read failed", 0))
    decisions = _resolve(schema, candidates, chat, counters["reasoning"], calls, issues) if candidates else {}
    root, links, proofs, selected = _selected(schema.nodes, decisions, candidates, issues)
    result = artifact(evidence, request, chat, started=started, clock=clock, fields=[root] if answered else [],
                      document=root,
                      links=links, calls=calls, issues=issues)
    result.update(experiment=VERSION, complete=False, terminal_failure=not answered,
                  contexts=[group.dumped() for group in groups],
                  candidates=[c.dumped() for c in candidates.values()], rejected=rejected,
                  selected_ids=sorted(selected), quoted_support=proofs, unverified=[],
                  disagreements=_unsettled(candidates, selected),
                  fingerprint=hashlib.sha256(f"{VERSION}:{result['fingerprint']}".encode()).hexdigest())
    return result
