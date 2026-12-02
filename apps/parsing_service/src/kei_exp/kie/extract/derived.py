"""Generated Article values require cited premises and an independent check."""
from __future__ import annotations

import json

from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.grounding import _enclosing
from kei_exp.kie.extract.schema import evidence_policy, notes, typed
from kei_exp.kie.extract.stages import Issue, Link
from kei_exp.kie.extract.token_lineage import Reading


GENERATE = """For a derived field, answer the question in its description: calculate or synthesize the requested
typed value from the source. Return {"value": <answer>, "sources": [<source selections>]} or null when
the document does not establish an answer. For each premise cite the shortest complete sentence, paragraph
or table row that establishes it: "@17|exact quote" or "@17..22|first words|last words". Give an integer ID
only when the whole block is a premise. A whole page containing the right sentence is too broad. For numeric
questions locate the requested row, periods, units and every operand, then calculate the requested quantity.
Include labels and the relevant column heading in your cited premises. Write the answer itself in its required type."""
CHECK = """Check each proposed derived answer independently against its cited source passages. Recompute arithmetic
and check units, dates and attribution to the specific item. For a synthesis check every substantive assertion.
Return true only when the cited passages are jointly sufficient, consistent, and entail the entire proposed answer
to the given field question. A contradiction, missing premise, or mere topical similarity must return false."""


def derived_fields(nodes):
    fields = {}
    def visit(node, path):
        if node.type == "array":
            path = (*path, 0)
        if node.children:
            for child in node.children:
                visit(child, (*path, child.name))
        elif evidence_policy(nodes, path) == "derived":
            fields[path] = node.model_copy(update={"type": node.item_type}) if node.type == "array" else node
    for node in nodes:
        visit(node, (node.name,))
    return fields


def with_premises(spec, fields):
    for path in fields:
        parent = spec
        for step in path[:-1]:
            parent = parent["items"] if type(step) is int else parent["properties"][step]
        if type(path[-1]) is int:
            slot, key = parent, "items"
        else:
            slot, key = parent["properties"], path[-1]
        slot[key] = {"type": ["object", "null"], "additionalProperties": False, "required": ["value", "sources"],
                     "properties": {"value": slot[key], "sources": {"type": "array", "items": {"type": ["integer", "string"]}}}}


def project(values, fields, derived, origins=None):
    """Project schema leaves while tracking their input paths if null list members move subsequent occurrences."""
    def visit(v, path, dest, shape):
        if shape in fields:
            v = derived(path, dest, fields[shape], v)
            if origins is not None:
                origins[dest] = (*path, "value")
            return v
        if isinstance(v, dict):
            return {k: visit(child, (*path, k), (*dest, k), (*shape, k)) for k, child in v.items()}
        if isinstance(v, list):
            items = []
            for i, child in enumerate(v):
                item = visit(child, (*path, i), (*dest, len(items)), (*shape, 0))
                if item is not None:
                    items.append(item)
            return items or None
        if origins is not None and path != dest:
            origins[dest] = path
        return v
    return visit(values, (), (), ())


def without_derived(values, fields):
    masked = project(values, fields, lambda *_: None)
    return Reading(masked, values.sources) if isinstance(values, Reading) else masked


def checked_values(answer, fields, schema, tools, chat, counter, calls, issues, read_pointer):
    proposals, passages, labels = {}, {}, {}

    def premise(address):
        if type(address) is int:
            if not 1 <= address <= len(tools.passages):
                raise ValueError("unoffered source address")
            p = tools.passages[address - 1]
            if not p.text.strip() or p.id in tools.furniture:
                raise ValueError("empty or page furniture")
            spans, raw = [{"segment": p.id, "start": 0, "end": len(p.text)}], [p.text]
        elif isinstance(address, str):
            selected = read_pointer(address)
            spans, raw = selected["spans"], selected["raw"]
        else:
            raise ValueError("expected a source selection")
        identity = tuple((span["segment"], span["start"], span["end"]) for span in spans)
        label = labels.setdefault(identity, f"P{len(labels)+1}")
        passages[label] = (spans, "\n".join(raw))
        return label

    def propose(path, _dest, node, reply):
        if reply is None:
            return None
        if isinstance(reply, dict) and typed(reply.get("value"), node):
            sources = reply.get("sources")
            if isinstance(sources, list) and sources:
                try:
                    ids = list(dict.fromkeys(premise(address) for address in sources))
                except (KeyError, TypeError, ValueError):
                    pass
                else:
                    proposals[path] = (reply["value"], ids, node)
                    return reply["value"]
        issues.append(Issue("derived_without_premises", "a typed answer needs valid cited source passages", 0,
                            ("records", 0, *path)))
        return None

    project(answer, fields, propose)
    accepted = set()

    def check(group):
        if not group:
            return
        claims = {}
        premises = {}
        for n, path in enumerate(group):
            value, ids, node = proposals[path]
            claims[str(n)] = {"field": list(path), "question": node.instruction_description or node.name,
                "value": value, "sources": ids, "item": _enclosing(answer, path)}
            premises.update({label: passages[label][1] for label in ids})
        user = json.dumps({"document": schema.record_description, "fields": notes(schema.record_nodes),
                           "claims": claims, "passages": premises}, ensure_ascii=False)
        reply = {"type": "object", "properties": {k: {"type": "boolean"} for k in claims},
                 "required": list(claims), "additionalProperties": False}
        reserve = max(128, 12 * len(group))
        if counter.request_tokens(CHECK, user, reply) + reserve > counter.context_tokens:
            if len(group) == 1:
                return
            middle = len(group) // 2
            pending = False
            for half in (group[:middle], group[middle:]):
                try:
                    check(half)
                except NeedsCall:
                    pending = True
            if pending:
                raise NeedsCall()
            return
        checked, attempts = complete(chat, stage="grounding", record=0, system=CHECK, user=user, schema=reply,
                                     counter=counter, max_tokens=reserve, require_object=True)
        calls.extend(attempts)
        if attempts[-1].ok and isinstance(checked, dict):
            accepted.update(path for n, path in enumerate(group) if checked.get(str(n)) is True)

    check(list(proposals))
    links, origins = [], {}
    def publish(path, dest, node, _reply):
        if path not in accepted:
            if path in proposals:
                issues.append(Issue("derived_unsupported", "the cited premises did not establish the proposed answer",
                                    0, ("records", 0, *path)))
            return None
        value, ids, _ = proposals[path]
        context = tuple(span for label in ids for span in passages[label][0])
        primary = tools.passages[tools.positions[context[0]["segment"]]]
        links.append(Link(("records", 0, *dest), primary.id, primary.page, primary.bbox_pt, False, "model",
                          precision=primary.precision, context=context))
        if node.type in ("string", "verbatim-string") and node.allowed_values is None and value.startswith("@"):
            return "@" + value
        return value

    return project(answer, fields, publish, origins), links, origins
