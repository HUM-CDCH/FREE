"""Generated Article values require cited premises and an independent check."""
from __future__ import annotations

import json
import re

from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.grounding import _enclosing
from kei_exp.kie.extract.schema import evidence_policy, notes, typed
from kei_exp.kie.extract.source_tools import span
from kei_exp.kie.extract.stages import Issue, Link
from kei_exp.kie.extract.token_lineage import Reading


GENERATE = """For a derived field, answer the question in its description: calculate or synthesize the requested
typed value from the source. Return {"value": <answer>, "sources": [<integer segment IDs>]} or null if the
document does not establish an answer. Cite all necessary premises, including both operands of a calculation.
Do not use a source pointer in place of a derived answer. Use the requested units, precision and scope."""
CHECK = """Check each proposed derived answer independently against its cited source passages. Recompute arithmetic
and check units, dates and attribution to the specific item. Treat the item labels as proposed identifiers and use
only the cited source blocks as evidence for attribution and each substantive assertion.
Return null if the answer is wrong, a premise is missing, or the cited blocks contradict the claim.
Otherwise name the smallest set of numbered lines or sentences in the cited blocks that jointly establish the
whole answer. Include table rows and headings needed to interpret numbers. Return their string IDs, e.g.
["3.1","3.4","5.2"]. Give a whole block ID, e.g. "3", only when the complete block is required."""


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
                     "properties": {"value": slot[key], "sources": {"type": "array", "items": {"type": "integer"}}}}


def project(values, fields, derived, origins=None, *, keep_positions=False):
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
                if keep_positions or (item is not None and not (isinstance(item, str) and not item.strip())):
                    items.append(item)
            return items or None
        if origins is not None and path != dest:
            origins[dest] = path
        return v
    return visit(values, (), (), ())


def without_derived(values, fields, *, keep_positions=False):
    masked = project(values, fields, lambda *_: None, keep_positions=keep_positions)
    return Reading(masked, values.sources) if isinstance(values, Reading) else masked


def checked_values(answer, fields, schema, tools, chat, counter, calls, issues, item_fields):
    proposals = {}
    def usable(i):
        if type(i) is not int or not 1 <= i <= len(tools.passages):
            return False
        p = tools.passages[i-1]
        return p.status == "ok" and p.id not in tools.furniture and p.text.strip()

    def propose(path, _dest, node, reply):
        if reply is None:
            return None
        if isinstance(reply, dict) and typed(reply.get("value"), node):
            ids = reply.get("sources")
            if isinstance(ids, list) and ids and all(usable(i) for i in ids):
                proposals[path] = (reply["value"], list(dict.fromkeys(ids)), node)
                return reply["value"]
        issues.append(Issue("derived_without_premises", "a typed answer needs valid cited source passages", 0,
                            ("records", 0, *path)))
        return None

    project(answer, fields, propose)
    # Only the verifier needs fragment IDs. The generating model sees the complete, unchanged document.
    blocks, addresses = {}, {}
    for _, ids, _ in proposals.values():
        for i in ids:
            if i in blocks:
                continue
            p = tools.passages[i-1]
            whole = str(i)
            available = {whole: span(p.id, 0, len(p.text))}
            lines = []
            for match in re.finditer(r"\S.*?(?:(?<=[.!?])(?=\s)|(?<=[。！？])|$)", p.text, re.MULTILINE):
                label = f"{i}.{len(lines)+1}"
                text = match.group().rstrip()
                available[label] = span(p.id, match.start(), match.start()+len(text))
                lines.append(f"{label} {text}")
            blocks[i] = "\n".join(lines)
            addresses[i] = available
    accepted = {}

    def check(group):
        if not group:
            return
        claims = {}
        premises = {}
        for n, path in enumerate(group):
            value, ids, node = proposals[path]
            claims[str(n)] = {"field": list(path), "question": node.instruction_description or node.name,
                "value": value, "sources": ids, "item": _enclosing(item_fields, path)}
            premises.update({i: blocks[i] for i in ids})
        user = json.dumps({"document": schema.record_description, "fields": notes(schema.record_nodes),
                           "claims": claims, "passages": premises}, ensure_ascii=False)
        reply = {"type": "object", "properties": {k: {"type": ["array", "null"], "items": {"type": "string"}} for k in claims},
                 "required": list(claims), "additionalProperties": False}
        reserve = max(256, 64 * len(group))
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
            for n, path in enumerate(group):
                cited = checked.get(str(n))
                allowed = {k: v for i in proposals[path][1] for k, v in addresses[i].items()}
                if isinstance(cited, list) and cited and all(isinstance(k, str) and k in allowed for k in cited):
                    selected = dict.fromkeys(cited)
                    accepted[path] = tuple(allowed[k] for k in selected
                                           if "." not in k or k.split(".", 1)[0] not in selected)

    check(list(proposals))
    links, origins = [], {}
    def publish(path, dest, node, _reply):
        if path not in accepted:
            if path in proposals:
                issues.append(Issue("derived_unsupported", "the cited premises did not establish the proposed answer",
                                    0, ("records", 0, *path)))
            return None
        value, _, _ = proposals[path]
        context = accepted[path]
        primary = tools.passages[tools.positions[context[0]["segment"]]]
        links.append(Link(("records", 0, *dest), primary.id, primary.page, primary.bbox_pt, False, "model",
                          precision=primary.precision, context=context))
        if node.type in ("string", "verbatim-string") and node.allowed_values is None and value.startswith("@"):
            return "@" + value
        return value

    return project(answer, fields, publish, origins), links, origins
