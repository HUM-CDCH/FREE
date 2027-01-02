"""Generated Article values require cited premises and an independent check."""
from __future__ import annotations

import json
import re
from dataclasses import replace

from kei_exp.kie.extract import calculation
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.grounding import _enclosing
from kei_exp.kie.extract.schema import evidence_policy, json_schema, notes, typed
from kei_exp.kie.extract.source_tools import span
from kei_exp.kie.extract.stages import Issue, Link
from kei_exp.kie.extract.token_lineage import Reading


GENERATE = """For a derived field, answer the question in its description: calculate or synthesize the requested
typed value from the source. Return {"value": <answer>, "sources": [<integer segment IDs>]} or null if the
document does not establish an answer. Cite all necessary premises, including both operands of a calculation.
Do not use a source pointer in place of a derived answer. Use the requested units, precision and scope."""
CHECK = """Answer each field question independently using only its numbered source blocks. Identify the precise
subject or population the question asks about and the one each premise actually describes. An item label is
a proposed identity to check. Findings for another subject cannot establish the answer. Return null if any
required information is missing or contradictory. Silence about a subject does not establish a negative answer.
Keep basis to one short sentence or a labelled calculation. For a number reconstruct the calculation from the relevant
rows, periods and units. Distinguish a level, a difference, a rate and a projection. Give the operands with
their labels and formula in basis before writing your own numeric result. For a synthesis give the supported
subject and reasoning in basis, then your own answer to the entire question. Cite the smallest set of numbered
lines or sentences that establishes the result, including needed headings. Return their string IDs, e.g.
["3.1","3.4","5.2"]. Give a whole block ID, e.g. "3", only when the complete block is required."""
COMPARE = """Compare two independently written answers to the question using only the supplied excerpts.
Does the proposed answer address the requested subject, population, dates, and scope and agree with the
independent answer in substance? Every substantive assertion of the proposed answer must follow from its
own cited excerpts. Related statements about someone else, unsupported additions, or different conclusions
require false. Wording and concise paraphrases may differ. Return one boolean per question."""


SELECT = """Read this source window and return the requested JSON object. For the derived fields, collect premises in this window.
Return a collection report for EVERY derived field. Use state "selected" and the integer block IDs of the relevant
passages, including partial facts, qualifications, contradictions and explicitly stated totals. A passage may help
even if the question cannot yet be answered. Use state "none" and an empty sources array when this window contains
no relevant passage. Use state "uncertain" and an empty sources array only when this window cannot be judged or more
than eight blocks are necessary. Never count the selected mentions or treat silence as evidence of absence.
Do not answer these fields or return a null report."""
REDUCE = """Answer the field from the selected source blocks. Identify the source IDs first. Use only the supplied
passages. Use scope local only when the cited passages establish a positive claim or explicitly state the requested
answer. A count of mentions, a negative inferred from silence, or any result requiring the omitted material is
out of scope. Return null for those questions and when the evidence is incomplete or contradictory."""


def collection_schema():
    return {"type": "object", "additionalProperties": False, "required": ["state", "sources"], "properties": {
        "state": {"type": "string", "enum": ["selected", "none", "uncertain"]},
        "sources": {"type": "array", "items": {"type": "integer"}, "maxItems": 8},
    }}


def selection(reply, offered):
    """One explicit, bounded report for a derived field, scoped to this request."""
    state = reply.get("state") if isinstance(reply, dict) else None
    ids = reply.get("sources") if isinstance(reply, dict) else None
    if (state in ("selected", "none", "uncertain") and isinstance(ids, list) and len(ids) <= 8
            and bool(ids) == (state == "selected") and all(type(i) is int and i in offered for i in ids)):
        return state, list(dict.fromkeys(ids))
    return "invalid", []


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
    for path, node in fields.items():
        parent = spec
        for step in path[:-1]:
            parent = parent["items"] if type(step) is int else parent["properties"][step]
        if type(path[-1]) is int:
            slot, key = parent, "items"
        else:
            slot, key = parent["properties"], path[-1]
        values = {"left": calculation.OPERAND, "right": calculation.OPERAND} if node.calculation else {"value": slot[key]}
        props = {**values, "sources": {"type": "array", "items": {"type": "integer"}}}
        slot[key] = {"type": ["object", "null"], "additionalProperties": False, "required": list(props), "properties": props}


def project(values, fields, derived, origins=None, *, keep_positions=False):
    """Project schema leaves while tracking their input paths if null list members move subsequent occurrences."""
    def visit(v, path, dest, shape):
        if shape in fields:
            v = derived(path, dest, fields[shape], v)
            if origins is not None:
                origins[dest] = None if fields[shape].calculation else (*path, "value")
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


def checked_values(answer, fields, schema, tools, chat, counter, calls, issues, item_fields, *, collected=(), audit=None):
    proposals, operands = {}, {}
    def usable(i):
        if type(i) is not int or not 1 <= i <= len(tools.passages):
            return False
        p = tools.passages[i-1]
        return p.status == "ok" and p.id not in tools.furniture and p.text.strip()

    def propose(path, _dest, node, reply):
        if audit is not None:
            audit[path] = {"index": 0, "state": "none" if reply is None else "invalid", "segments": []}
        if reply is None:
            return None
        if isinstance(reply, dict):
            ids = reply.get("sources")
            if isinstance(ids, list) and ids and all(usable(i) for i in ids):
                if audit is not None:
                    audit[path] = {"index": 0, "state": "selected", "segments": [tools.passages[i-1].id for i in dict.fromkeys(ids)]}
                value = reply.get("value")
                if node.calculation:
                    try:
                        pair = calculation.select(reply, ids, tools)
                        value = calculation.evaluate(node.calculation, pair, node.type)
                    except ValueError as error:
                        issues.append(Issue("invalid_calculation", str(error), 0, ("records", 0, *path)))
                        return None
                    operands[path] = [location for location, _ in pair]
                if typed(value, node):
                    proposals[path] = (value, list(dict.fromkeys(collected or ids)), node)
                    return value
        issues.append(Issue("derived_without_premises", "a typed answer needs valid cited source passages", 0,
                            ("records", 0, *path)))
        return None

    project(answer, fields, propose)
    if audit is not None:
        for path in fields:
            if len(path) == 1:
                audit.setdefault(path, {"index": 0, "state": "invalid", "segments": []})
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
    accepted, paraphrases = {}, {}

    def check(group, *, compare=False):
        if not group:
            return
        claims, premises, properties = {}, {}, {}
        for n, path in enumerate(group):
            key = str(n)
            value, ids, node = proposals[path]
            claim = {"field": list(path), "question": node.instruction_description or node.name,
                     "item": _enclosing(item_fields, path)}
            if compare:
                reference, fragments = paraphrases[path]
                claim.update(proposed=value, independent=reference, sources=list(fragments))
                for label, fragment in fragments.items():
                    p = tools.passages[tools.positions[fragment["segment"]]]
                    premises[label] = p.text[fragment["start"]:fragment["end"]]
                properties[key] = {"type": "boolean"}
            else:
                claim["sources"] = ids
                premises.update({i: blocks[i] for i in ids})
                result = json_schema([node])["properties"][node.name]
                values = {"value": result}
                if node.calculation:
                    claim["operation"] = node.calculation
                    values = {"left": calculation.OPERAND, "right": calculation.OPERAND}
                sources = {"type": "array", "items": {"type": "string"}}
                props = ({"sources": sources, "basis": {"type": "string"}, "local": {"type": "boolean"}, **values}
                         if collected else {"basis": {"type": "string"}, **values, "sources": sources})
                properties[key] = {"type": ["object", "null"], "additionalProperties": False,
                                   "required": list(props), "properties": props}
            claims[key] = claim
        system = COMPARE if compare else CHECK
        if collected:
            system += ("\nThese passages are a selection. Confirm local support only for claims directly established "
                       "by the excerpts. Cite the supporting IDs and describe the relevant fact briefly. A count of "
                       "mentions, a negative inferred from silence or any conclusion depending on omitted source is unsupported.")
        if not compare and any(path in operands for path in group):
            system += "\n" + calculation.INSTRUCTION + " For sources cite numbered fragment IDs; operand.source is the integer block ID."
        user = json.dumps({"document": schema.record_description, "fields": notes(schema.record_nodes),
                           "claims": claims, "passages": premises}, ensure_ascii=False)
        reply = {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}
        reserve = (max(128, 12 * len(group)) if compare else
                   max(512, sum(192 + len(str(proposals[path][0]).encode("utf-8")) for path in group)))
        available = counter.context_tokens - counter.request_tokens(system, user, reply)
        def split():
            middle = len(group) // 2
            pending = False
            for half in (group[:middle], group[middle:]):
                try:
                    check(half, compare=compare)
                except NeedsCall:
                    pending = True
            if pending:
                raise NeedsCall()

        if reserve > available and len(group) > 1:
            return split()
        if available < (128 if compare else 256):
            return
        checked, attempts = complete(chat, stage="arbitration", record=0, system=system, user=user, schema=reply,
                                     counter=counter, max_tokens=min(reserve, available), require_object=True, source_only=True)
        if not attempts[-1].ok:
            # Article arbitration can fail without halting other fields. Preserve the refusal when abstaining.
            calls.extend(replace(call, recovered=True) if not call.ok else call for call in attempts)
            if attempts[-1].finish == "length" and len(group) > 1:
                return split()
            issues.extend(Issue("derived_verification_failed", "the independent verification call failed",
                                0, ("records", 0, *path)) for path in group)
            return
        calls.extend(attempts)
        if not isinstance(checked, dict):
            return
        for n, path in enumerate(group):
            verdict = checked.get(str(n))
            if compare:
                if verdict is True:
                    accepted[path] = tuple(paraphrases[path][1].values())
                continue
            value, ids, node = proposals[path]
            if (not isinstance(verdict, dict) or (collected and verdict.get("local") is not True) or not isinstance(verdict.get("basis"), str)
                    or not verdict["basis"].strip() or (not node.calculation and not typed(verdict.get("value"), node))):
                continue
            cited, reference = verdict.get("sources"), verdict.get("value")
            allowed = {k: v for i in ids for k, v in addresses[i].items()}
            if not isinstance(cited, list) or not cited or not all(isinstance(k, str) and k in allowed for k in cited):
                continue
            fragments = {k: allowed[k] for k in cited if "." not in k or k.split(".", 1)[0] not in cited}
            if node.calculation:
                try:
                    independently_read = [location for location, _ in calculation.select(verdict, ids, tools)]
                except ValueError:
                    continue
                chosen = operands[path]
                if independently_read != chosen and not (node.calculation in ("sum", "product") and independently_read == chosen[::-1]):
                    continue
                context = tuple(fragments.values())
                if all(any(s["segment"] == p["segment"] and s["start"] <= p["start"] and p["end"] <= s["end"]
                           for s in context) for p in chosen):
                    accepted[path] = (*chosen, *(s for s in context if s not in chosen))
            elif value == reference:
                accepted[path] = tuple(fragments.values())
            elif node.type in ("string", "verbatim-string") and node.allowed_values is None:
                paraphrases[path] = reference, fragments

    check(list(proposals))
    check(list(paraphrases), compare=True)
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
