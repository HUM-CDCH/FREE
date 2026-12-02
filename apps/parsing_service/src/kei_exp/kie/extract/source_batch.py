"""Read Article values as a batch of selections on a pinned source. A refused projection uses the literal reader."""
from __future__ import annotations

import re
from itertools import groupby

from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.schema import json_schema, notes
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.extract.stages import DOCUMENT, GUARDRAIL, Issue, Link, validated_reading
from kei_exp.kie.extract.token_lineage import CapturedAnswer, Reading, scalar_leaves

ROWS = "@rows"
POINTER = re.compile(r"@(\d+)(?:\.\.@?(\d+))?\Z")
NUMBER = re.compile(r"^\s*(?:\[(\d+)\]|\((\d+)\)|(\d+)[.)])\s+")
TEXT_TYPES = {"string", "verbatim-string"}
READ = """Each source segment has a local integer address. For a string that is precisely a whole segment,
write "@17" in place of its text. For the entire continuous value from segment 17 through 22 write "@17..22".
You are also choosing evidence: use a selection only when the passage supports that particular field and list
item. Page furniture is excluded between segments. Never round a partial value out to a segment: write the
literal string instead. Keep numbers, normalized values and short partial strings in their proper schema types.
Escape a literal starting with @ by doubling its first @. A section's content excludes its heading and ends
before the next heading. Use source selections wherever they faithfully reproduce lengthy text."""
LIST = """Decide whether ALL labelled rows in this batch belong to one homogeneous source list for the specified
document and schema. Read each row in full. Return its array field ONLY if the entire printed entry is the
requested string and the rows can be expanded into complete items without losing other requested information.
The sole optional integer may be a printed item label (number=prefix); if it is not printed, choose absent.
Never infer a number from the row addresses. Use null for the array if the mapping is uncertain, it requires
other fields, or the text also supplies other document-level fields. By choosing the array you attest that every
resulting item's text belongs to this field and its source intervals support it.
Normally each row starts one independent item. In joins list every row ID whose beginning CONTINUES the preceding
item. Compare the ending of the preceding row and the beginning of the next one, including at a page break.
In cuts give every additional start WITHIN a row as {row,before}, copying a short unique exact prefix of
the new item. Do not split at a sentence, a DOI or an author mentioned inside an entry. Return edits only for
rows in THIS BATCH. Neighbouring rows marked as context help you judge joins and are not edits themselves."""


def list_shapes(nodes):
    shapes = {}
    for node in nodes:
        if node.type != "array" or node.allowed_values is not None:
            continue
        if node.item_type in TEXT_TYPES:
            shapes[node.name] = (None, None)
        elif node.children:
            texts = [n for n in node.children if n.type in TEXT_TYPES and n.allowed_values is None]
            ints = [n for n in node.children if n.type == "integer"]
            if len(texts) == 1 and len(ints) <= 1 and len(node.children) == len(texts) + len(ints):
                shapes[node.name] = (texts[0].name, ints[0].name if ints else None)
    return shapes


def repeated_rows(evidence, tools):
    # A layout label proposes a list. Only the two readings can assign it to an array or interpret item boundaries.
    visible = ((i, p) for i, p in enumerate(evidence.passages, 1) if p.id not in tools.furniture)
    groups = (list(group) for is_list, group in groupby(visible, lambda pair: pair[1].label.lower() == "list-item")
              if is_list)
    longest = max(groups, key=len, default=[])
    return longest if len(longest) >= 12 else []


def choice_schema(names):
    cut = {"type": "object", "properties": {"row": {"type": "integer"}, "before": {"type": "string"}},
           "required": ["row", "before"], "additionalProperties": False}
    props = {"array": {"enum": [*names, None]}, "number": {"enum": ["absent", "prefix"]},
             "joins": {"type": "array", "items": {"type": "integer"}}, "cuts": {"type": "array", "items": cut}}
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def source_link(path, selection, tools):
    first = selection["spans"][0]
    p = tools.passages[tools.positions[first["segment"]]]
    location = {"spans": selection["spans"], "raw": "\n".join(selection["raw"])}
    return Link(("records", 0, *path), p.id, p.page, p.bbox_pt, True, "model", precision=p.precision,
                location=location if p.precision == "segment" else None)


def materialize(answer, nodes, tools, row_ids):
    selections = {}
    def expand(v, path):
        if isinstance(v, dict):
            return {k: expand(value, (*path, k)) for k, value in v.items()}
        if isinstance(v, list):
            return [expand(value, (*path, i)) for i, value in enumerate(v)]
        if not isinstance(v, str) or not v.startswith("@"):
            return v
        if v.startswith("@@"):
            return v[1:]
        if v == ROWS and len(path) == 1 and row_ids:
            return None
        match = POINTER.fullmatch(v)
        if not match:
            raise ValueError("unrecognized source selection")
        first, last = int(match[1]), int(match[2] or match[1])
        if not 1 <= first <= last <= len(tools.passages) or any(i in row_ids for i in range(first, last + 1)):
            raise ValueError("selection outside the offered body")
        selected = tools.extract(tools.passages[first-1].id, tools.passages[last-1].id)
        selections[path] = selected
        return selected["value"]
    expanded = expand(answer, ())
    if isinstance(answer, CapturedAnswer):
        expanded = Reading(expanded, {path: [answer.source(path, value)] for path, value in scalar_leaves(expanded)})
    root, issues = validated_reading(expanded, nodes, record=0)
    if issues:
        raise ValueError("batch reply did not conform to the extraction schema")
    return root, [source_link(path, sel, tools) for path, sel in selections.items()]


def read_items(rows, answers, shape, field, tools):
    joins, cuts = set(), {}
    number_modes = set()
    for chunk, answer in answers:
        if not isinstance(answer, dict) or answer.get("array") != field:
            raise ValueError("readers did not agree on the source list")
        ids = {i: p for i, p in chunk}
        mode = answer.get("number")
        if mode not in ("absent", "prefix") or (mode == "prefix" and not shape[1]):
            raise ValueError("unsupported numeric list field")
        number_modes.add(mode)
        merged, splits = answer.get("joins"), answer.get("cuts")
        if not isinstance(merged, list) or not isinstance(splits, list):
            raise ValueError("missing list boundaries")
        for i in merged:
            if type(i) is not int or i not in ids or i in joins:
                raise ValueError("invalid continuation")
            joins.add(i)
        for split in splits:
            i, anchor = split["row"], split["before"]
            if type(i) is not int or i not in ids or not isinstance(anchor, str) or not anchor:
                raise ValueError("invalid item boundary")
            text = ids[i].text
            at = text.find(anchor)
            if at <= 0 or text.find(anchor, at + 1) >= 0 or at in cuts.get(i, ()):
                raise ValueError("ambiguous item boundary")
            cuts.setdefault(i, []).append(at)
    if len(number_modes) != 1 or rows[0][0] in joins:
        raise ValueError("inconsistent list numbering or initial continuation")
    items, links, sources = [], [], {}
    starts = [(i, at) for i, p in rows for at in ([0] if i not in joins else []) + sorted(cuts.get(i, []))]
    previous = {b[0]: a for a, b in zip(rows, rows[1:])}
    last_id, last_p = rows[-1]
    for n, (i, start) in enumerate(starts):
        j, end = starts[n+1] if n+1 < len(starts) else (last_id, len(last_p.text))
        if end == 0:
            j, p = previous[j]
            end = len(p.text)
        first, last = tools.passages[i-1], tools.passages[j-1]
        while start < len(first.text) and first.text[start].isspace():
            start += 1
        while end and last.text[end-1].isspace():
            end -= 1
        path = (field, n)
        number = None
        if "prefix" in number_modes:
            match = NUMBER.match(first.text[start:])
            if not match:
                raise ValueError("missing printed list label")
            digits = next(k for k in range(1, 4) if match[k] is not None)
            label = tools.extract(first.id, start=start+match.start(digits), end=start+match.end(digits))
            number = int(match[digits])
            links.append(source_link((*path, shape[1]), label, tools))
            start += match.end()
        selected = tools.extract(first.id, last.id, start=start, end=end)
        text = selected["value"]
        items.append(({shape[0]: text, **({shape[1]: number} if shape[1] else {})} if shape[0] else text))
        links.append(source_link((*path, shape[0]) if shape[0] else path, selected, tools))
        sources[("records", 0, *path)] = {s["segment"] for s in selected["spans"]}
    return items, links, sources


def read_source_batch(evidence, schema, chat, counters, *, on_partial=None):
    """Plan independent bulk reads alongside the document root; keep determinate selections on their source revision."""
    calls = []
    def refused(reason=None):
        issues = [Issue("source_batch_fallback", reason, 0)] if reason else []
        return None, [], {}, calls, issues
    if not evidence.passages or evidence.withheld or evidence.order_issues:
        return refused()
    nodes = schema.record_nodes
    tools = SourceTools(evidence)
    shapes = list_shapes(nodes)
    rows = repeated_rows(evidence, tools) if shapes else []
    row_ids = {i for i, p in rows}
    render = lambda i, p: f"@{i} [page {p.page}, {p.label}] {p.text}"
    body = "\n".join(render(i, p) for i, p in enumerate(evidence.passages, 1) if i not in row_ids)
    request_schema = json_schema(nodes)
    instruction = "\n".join((DOCUMENT, GUARDRAIL, READ, f"Record: {schema.record_description}", *notes(nodes)))
    if rows:
        first, last = rows[0], rows[-1]
        body += (f"\nSeparately read list, @{first[0]} through @{last[0]}. "
                 f"First entry begins {first[1].text[:180]!r}; last begins {last[1].text[:180]!r}.")
        instruction += ("\nOne separately read list may supply an entire requested array. Put the string \"@rows\" "
                        "in exactly that array field only if its values are the printed entries in that list. All other "
                        "values must come from the supplied source. If unsure, return the ordinary array or null.")
        for name in shapes:
            original = request_schema["properties"][name]
            request_schema["properties"][name] = {"anyOf": [original, {"const": ROWS, "type": "string"}]}
    inputs = [("record", instruction, body, request_schema, None)]
    pick_schema = choice_schema(shapes)
    for start in range(0, len(rows), 24):
        chunk = rows[start:start+24]
        i = chunk[0][0]
        heading = next((p.text for p in reversed(evidence.passages[:i-1]) if p.label in ("SectionHeader","Title")), "")
        neighbours = [*rows[max(0,start-1):start], *rows[start+len(chunk):start+len(chunk)+1]]
        spec = ", ".join(f"{name} -> {shape}" for name, shape in shapes.items())
        text = (f"Document: {schema.record_description}\nArray mappings (text field, optional number): {spec}\n"
                + "\n".join(notes(nodes)) + f"\nHeading: {heading}\nContext only:\n"
                + "\n".join(render(idx,p) for idx,p in neighbours) + "\nTHIS BATCH:\n"
                + "\n".join(render(idx,p) for idx,p in chunk))
        inputs.append(("grounding", LIST, text, pick_schema, chunk))
    planned = []
    for stage, system, user, output, chunk in inputs:
        counter = counters["fields" if stage == "record" else "reasoning"]
        counted = counter.request_tokens(system, user, output)
        available = counter.context_tokens - counted
        if available < (4096 if chunk is None else 1024):
            return refused()
        planned.append((stage, system, user, output, chunk, counter, available if chunk is None else 1024))
    answers, body_answer, waiting = [], None, False
    for stage, system, user, output, chunk, counter, budget in planned:
        try:
            answer, attempts = complete(chat, stage=stage, record=0, system=system, user=user, schema=output,
                                        counter=counter, max_tokens=budget, minimum_reply_tokens=4096 if chunk is None else 1024,
                                        require_object=True,
                                        page=evidence.passages[0].page if chunk is None else chunk[0][1].page)
        except NeedsCall:
            waiting = True
            continue
        calls.extend(attempts)
        if not attempts[-1].ok or not isinstance(answer, dict):
            return refused("a batch was not answered")
        if chunk is None:
            body_answer = answer
        else:
            answers.append((chunk, answer))
    if waiting:
        raise NeedsCall()
    try:
        root, links = materialize(body_answer, nodes, tools, row_ids)
        segments = {}
        if rows:
            selected = [k for k in shapes if body_answer.get(k) == ROWS]
            if len(selected) != 1:
                return refused("document did not assign the separately read list")
            name = selected[0]
            root[name], item_links, segments = read_items(rows, answers, shapes[name], name, tools)
            links.extend(item_links)
        return root, links, segments, calls, []
    except (ValueError, KeyError, TypeError, IndexError) as error:
        return refused(str(error))
