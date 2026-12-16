"""Read Article values as a batch of selections on a pinned source. A refused projection uses the literal reader."""
from __future__ import annotations

import json
import re
from dataclasses import replace
from itertools import groupby

from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.contexts import HEADINGS
from kei_exp.kie.extract import derived
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.locate import _bounded, _whole_number
from kei_exp.kie.extract.schema import evidence_policy, json_schema, notes
from kei_exp.kie.extract.source_tools import SourceTools, boundary
from kei_exp.kie.extract.stages import DOCUMENT, GUARDRAIL, Issue, Link, record_request, validated_reading
from kei_exp.kie.extract.token_lineage import CapturedAnswer, Reading, scalar_leaves

ROWS = "@rows"
POINTER = re.compile(r"@(\d+)(?:\.\.@?(\d+))?\Z")
NUMBER = re.compile(r"^\s*(?:\[(\d+)\]|\((\d+)\)|(\d+)[.)])\s+")
TEXT_TYPES = {"string", "verbatim-string"}
READ = """Each source segment has a local integer address. For a string that is precisely a whole segment,
write "@17" in place of its text. For the entire continuous value from segment 17 through 22 write "@17..22".
You are also choosing evidence: use a selection only when the passage supports that particular field and list
item. Page furniture is excluded between segments. Obey each field's scope: a field asking for one person,
organization or fact takes only that value even if a segment lists several. A segment that holds a title and
prose is too broad for the title; a byline with several people is too broad for one name. Use "@17|exact text"
for the short value inside segment 17, or "@17..22|first words|last words" for a longer partial span.
Both boundaries must be unique, exact and include all requested characters. You can also give the literal value.
Check the document's initial information for requested metadata before returning null. Use the bare @address
only if the ENTIRE segment is the requested value. Keep numbers and normalized values in their proper types.
In free-text fields escape a literal starting with @ by doubling its first @. Return enum labels unchanged. A section's content excludes its heading and ends
before the next heading. Use source selections wherever they faithfully reproduce lengthy text."""
READ_V2 = READ.replace(
    "only if the ENTIRE segment is the requested value.",
    "only if the ENTIRE segment is the requested value; if a segment opens with a printed label or heading before the value,\n"
    "select only the value with @N|exact text.",
    1,
)
BODY_PROMPT = "\n".join((DOCUMENT, GUARDRAIL, READ))
BODY_PROMPT_V2 = "\n".join((DOCUMENT, GUARDRAIL, READ_V2))

ARCHIVE = """For the verbatim fields listed below, return ONLY a source address or null. Use @N for a whole
block (including its original spacing), @N..M for a continuous range, or add short exact boundary anchors
with @N|exact words or @N..M|first words|last words. The runtime copies the selected OCR characters. Do not copy a passage into an anchor."""
ARCHIVE_V2 = """For the verbatim fields listed below, return ONLY a source address or null. Use @N only when the entire
block (including its original spacing) is the requested value, @N..M for a continuous range, or add short exact
boundary anchors with @N|exact words or @N..M|first words|last words. Never include a printed label or field-name
prefix (such as "Label: ") in @N; select only the value with @N|exact words. The runtime copies the selected OCR characters. Do not copy a passage into an anchor."""
ANCHOR_LIMIT = 96


def archive_fields(nodes):
    fields = {}
    def visit(node, path):
        if node.type == "array":
            path = (*path, 0)
        if node.children:
            for child in node.children:
                visit(child, (*path, child.name))
        elif (node.item_type or node.type) == "verbatim-string" and node.allowed_values is None:
            if evidence_policy(nodes, path) == "quoted":
                fields[path] = node
    for node in nodes:
        visit(node, (node.name,))
    return fields


def shape(path):
    return tuple(0 if type(step) is int else step for step in path)


def archive_instruction(spec, fields, *, cells=False, value_only_prompt=False):
    for path in fields:
        leaf = spec
        for step in path:
            leaf = leaf["items"] if type(step) is int else leaf["properties"][step]
        extra = "|/r[0-9]+_c[0-9]+" if cells else ""
        leaf["pattern"] = rf"^@[1-9][0-9]*(\.\.@?[1-9][0-9]*{extra})?(\|([^\n]|\n)+)?$"
    names = ", ".join(".".join("[]" if type(k) is int else k for k in path) for path in fields)
    table = " For a listed table cell use @N/r2_c1 with optional boundaries inside that cell." if cells else ""
    return (ARCHIVE_V2 if value_only_prompt else ARCHIVE) + table + "\nVerbatim fields: " + names

LIST = """Decide whether ALL labelled rows in this batch belong to one homogeneous source list for the specified
document and schema. Read each row in full. Return its array field ONLY if the entire printed entry is the
requested string and the rows can be expanded into complete items without losing other requested information.
Use number=prefix only if the chosen field has an integer member and its printed label supplies that integer.
Otherwise choose absent and keep the printed entry as a string, including any label.
Never infer a number from the row addresses. Use null for the array if the mapping is uncertain, it requires
other fields, or the text also supplies other document-level fields. By choosing the array you attest that every
resulting item's text belongs to this field and its source intervals support it.
Normally each row starts one independent item. For a row opening that continues the preceding item, give a join
{row,through}: copy the short unique exact ending of the continuation within this row, including punctuation.
Identify where the previous item actually ENDS. The rest of the row, if any, starts a new item. This is common
at page and column breaks. In cuts give other starts WITHIN a row as {row,before}, copying a short unique
exact prefix of the new item. Do not split at a sentence, a DOI or an author mentioned inside an entry. Return edits only for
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


def numbered_rows(rows, target):
    # A complete consecutive printed sequence gives stronger start boundaries than layout labels alone.
    numbered = {}
    for i, p in rows:
        match = NUMBER.match(p.text) if p.label.lower() == "list-item" else None
        if match:
            number = int(next(digits for digits in match.groups() if digits is not None))
            if number == 1:
                if target in numbered:
                    break
                numbered = {}
            if number == len(numbered) + 1:
                numbered[i] = p
            elif target in numbered:
                return {}
            else:
                numbered = {}
    return numbered if target in numbered and len(numbered) >= 12 else {}


def repeated_rows(evidence, tools):
    # A layout label proposes a list. Only the two readings can assign it to an array or interpret item boundaries.
    visible = [(i, p) for i, p in enumerate(evidence.passages, 1) if p.id not in tools.furniture]
    candidates = []
    for heading, group in groupby(visible, lambda pair: pair[1].label in HEADINGS):
        if heading:
            continue
        section = list(group)
        labels = [p.label.lower() for _, p in section]
        if "list-item" not in labels:
            continue
        first = labels.index("list-item")
        # Text at the end of a section may be the final item or a last-page continuation.
        if all(label in {"list-item", "text"} for label in labels[first:]):
            candidates.append(section[first:])
    eligible = (part for part in candidates if sum(p.label.lower() == "list-item" for _, p in part) >= 12)
    rows = max(eligible, key=len, default=[])
    if not rows or not NUMBER.match(rows[0][1].text):
        return rows
    numbered = numbered_rows(visible, rows[0][0])
    if rows[0][0] not in numbered:
        return []  # No proven beginning: read the entire source with the ordinary pointer protocol.
    # Each earlier numbered run brings its Text continuations too, right up to its following heading.
    combined = {i: p for part in candidates if part[0][0] in numbered for i, p in part}
    # An unoffered body passage between anchors may be part of the preceding item.
    first, last = min(numbered), max(numbered)
    if any(i not in combined and p.label not in HEADINGS for i, p in visible if first < i < last):
        return []
    return sorted(combined.items()) if numbered.keys() <= combined.keys() else []


def choice_schema(shapes):
    def edit(anchor):
        props = {"row": {"type": "integer"}, anchor: {"type": "string"}}
        return {"type": "array", "items": {"type": "object", "properties": props, "required": list(props),
                                         "additionalProperties": False}}

    modes = ["absent", "prefix"] if any(number for _, number in shapes.values()) else ["absent"]
    props = {"array": {"enum": [*shapes, None]}, "number": {"enum": modes},
             "joins": edit("through"), "cuts": edit("before")}
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def source_link(path, selection, tools, *, raw=False):
    spans = selection["spans"]
    first = spans[0]
    passages = [tools.passages[tools.positions[s["segment"]]] for s in spans]
    p = passages[0]
    cell = selection.get("cell")
    if cell is None and any(part.table or part.label == "Table" for part in passages):
        raise ValueError("table evidence needs the cell-aware verifier")
    coarse = next((part for part in passages if part.precision != "segment"), None)
    if len(spans) > 1 and coarse is not None and not raw:
        raise ValueError("a continued printing needs segment precision throughout")
    text, base = (cell.text, cell.start) if cell else (p.text, 0)
    a, b = first["start"] - base, first["end"] - base
    if selection["value"].isdigit() and (len(spans) != 1 or not _bounded(text, a, b) or not _whole_number(text, a, b, False)):
        raise ValueError("a numeric selection must cover the entire printed number")
    location = {"spans": selection["spans"], "raw": "\n".join(selection["raw"])}
    if raw and len(spans) > 1 and coarse is not None:
        # The text offsets are exact. Only the coarse input's own box can represent the primary anchor.
        return Link(("records", 0, *path), coarse.id, coarse.page, coarse.bbox_pt, True, "model",
                    precision=coarse.precision, context=tuple(spans))
    measured = cell is not None and cell.bbox_pt is not None
    return Link(("records", 0, *path), p.id, p.page, cell.bbox_pt if measured else p.bbox_pt, True, "model",
                cell=cell.cell_id if measured else None, precision="cell" if measured else p.precision,
                location=location if measured or p.precision == "segment" else None,
                context=tuple(spans) if raw and not measured and p.precision != "segment" else ())


def pointer_end(first, last, bounds):
    """Resolve an address suffix, or leave ordinary text anchors to SourceTools."""
    match = POINTER.fullmatch(bounds)
    if match:
        start, end = int(match[1]), int(match[2] or match[1])
        if end >= last and (start == first or (first == last and start == end)):
            return end
        raise ValueError("inconsistent source addresses")
    pair = re.fullmatch(r"@(\d+)\|@(\d+)", bounds)
    if pair:
        start, end = map(int, pair.groups())
        if start == first and (end == last or (first == last and end >= last)):
            return end
        raise ValueError("inconsistent source addresses")
    return None


def select_pointer(value, tools, row_ids, *, raw=False, offered=None, allow_long_literal=False):
    address, separator, bounds = value.partition("|")
    block, slash, cell_id = address.partition("/") if raw else (address, "", "")
    match = POINTER.fullmatch(block)
    if not match:
        raise ValueError("unrecognized source selection")
    first, last = int(match[1]), int(match[2] or match[1])

    def check_range(end):
        if not 1 <= first <= end <= len(tools.passages) or any(i in row_ids for i in range(first, end + 1)):
            raise ValueError("selection outside the offered body")
        if offered is not None and any(i not in offered for i in range(first, end + 1)):
            raise ValueError("selection outside the offered window")

    check_range(last)
    p = tools.passages[first - 1]
    cell = None
    if slash:
        if first != last or p.table is None:
            raise ValueError("a cell must belong to one offered table")
        cell = next((c for c in p.table.cells if c.cell_id == cell_id), None)
        if cell is None:
            raise ValueError("unknown source cell")

    def finalize(selected):
        if cell:
            selected["cell"] = cell
        if raw:
            selected["value"] = "\n".join(selected["raw"])
        return selected

    options = {}
    exact_single = False
    if separator:
        # A literal substring can itself contain addresses and pipes.
        if first == last and bounds in (cell.text if cell else p.text):
            options = {"text": bounds}
            exact_single = allow_long_literal
        elif bounds != address:
            end = None if slash else pointer_end(first, last, bounds)
            if end is not None:
                check_range(end)
                last = end
            else:
                prefix, ends, suffix = bounds.partition("|")
                options = {"prefix": prefix, "suffix": suffix} if ends else {"text": bounds}
                # Under Article v2, validate multi-block range integrity first and never recover from an ambiguous
                # or invalid boundary interpretation. Only when the explicit range is intact (non-table) and endpoint
                # anchors do not both exist (boundary interpretation absent), allow narrowing to a unique
                # single-passage literal occurrence.
                if allow_long_literal and first != last and not slash:
                    range_passages, _, range_selected = tools.validate_range(p.id, tools.passages[last - 1].id)
                    if any(q.table or q.label == "Table" for q in range_passages):
                        raise ValueError("select a canonical cell or the exact text or offsets of a non-cell table fragment")
                    first_text, last_text = range_selected[0][2], range_selected[-1][2]
                    prefix_ambiguous = (
                        bool(ends) and bool(prefix)
                        and (pos := first_text.find(prefix)) >= 0
                        and first_text.find(prefix, pos + 1) >= 0
                    )
                    suffix_ambiguous = (
                        bool(ends) and bool(suffix)
                        and (pos := last_text.find(suffix)) >= 0
                        and last_text.find(suffix, pos + 1) >= 0
                    )
                    has_boundary_anchors = (
                        bool(ends) and bool(prefix) and bool(suffix)
                        and prefix in first_text and suffix in last_text
                    )
                    if not has_boundary_anchors and not prefix_ambiguous and not suffix_ambiguous:
                        hits = [q for q, _, _ in range_selected if bounds in q.text]
                        if len(hits) == 1:
                            p = hits[0]
                            first = last = tools.positions[p.id] + 1
                            options = {"text": bounds}
                            exact_single = True
        if raw and not exact_single and any(len(anchor) > ANCHOR_LIMIT for anchor in options.values()):
            raise ValueError("use short boundary anchors for a verbatim field")
    selected = tools.extract(p.id, tools.passages[last - 1].id, cell=cell_id or None,
                             join="tight" if raw else "script", **options)
    return finalize(selected)


def render_block(i, p, *, cells=False):
    addresses = ""
    if cells and p.table:
        addresses = " cells " + " ".join(f"{c.cell_id}[{c.start}:{c.end}]" for c in p.table.cells)
    return f"@{i} [page {p.page}, {p.label}{addresses}] {p.text}"


class ArchiveWindows:
    """Read verbatim leaves by global address even when the full root is refused or exceeds its budget."""
    def __init__(self, evidence, schema, fields, *, value_only_prompt=False, allow_long_literal=False):
        self.tools = SourceTools(evidence)
        self.nodes = schema.record_nodes
        self.fields = fields
        self.allow_long_literal = allow_long_literal
        system, _, self.spec = record_request("", schema)
        self.system = system + "\n" + archive_instruction(
            self.spec, fields, cells=any(p.table for p in evidence.passages), value_only_prompt=value_only_prompt)
        self.selections = {}

    def request(self, passages):
        body = "\n".join(render_block(self.tools.positions[p.id] + 1, p, cells=True) for p in passages)
        return self.system, body, self.spec

    def materialize(self, answer, group):
        input_paths = {}
        values, issues = validated_reading(answer, self.nodes, record=0, input_paths=input_paths)
        offered = {self.tools.positions[p.id] + 1 for p in group.passages}
        selections = {}
        def hydrate(path, dest, node, value):
            if value is None:
                return None
            try:
                selected = select_pointer(value, self.tools, (), raw=True, offered=offered,
                                          allow_long_literal=self.allow_long_literal)
                selections[dest] = source_link(dest, selected, self.tools, raw=True)
                return selected["value"]
            except (KeyError, ValueError) as error:
                original = input_paths.get(path, path)
                issues.append(Issue("invalid_source_selection", str(error), 0, ("records", 0, *original)))
                return None
        origins = {}
        root = derived.project(values, self.fields, hydrate, origins)
        if isinstance(values, Reading):
            sources = {}
            for dest, value in scalar_leaves(root):
                original = origins.get(dest, dest)
                if dest in selections:
                    sources[dest] = [answer.source(None, value)]
                else:
                    sources[dest] = values.sources.get(original, [])
            root = Reading(root, sources)
        self.selections[tuple(p.id for p in group.passages)] = selections
        return root, issues

    def links(self, origins, groups):
        windows = [self.selections.get(tuple(p.id for p in group.passages), {}) for group in groups]
        links = []
        for origin in origins:
            for source in origin["sources"]:
                link = windows[source["unit"]].get(tuple(source["path"]))
                if link is not None:
                    links.append(replace(link, path=("records", 0, *origin["path"])))
                    break
        return links


def expand_selections(value, spec, select, has_rows, path=(), *, archive=()):
    if value == ROWS and len(path) == 1 and has_rows and "items" in spec:
        return None
    if shape(path) in archive:
        return None if value is None else select(value, path)
    if isinstance(value, dict):
        return {k: expand_selections(v, spec["properties"][k], select, has_rows, (*path, k), archive=archive) for k, v in value.items()}
    if isinstance(value, list):
        return [expand_selections(v, spec["items"], select, has_rows, (*path, i), archive=archive) for i, v in enumerate(value)]
    if not isinstance(value, str) or not value.startswith("@") or spec.get("x-free-type") not in TEXT_TYPES:
        return value
    return value[1:] if value.startswith("@@") else select(value, path)


def source_preview(nodes, load_evidence, *, archive=(), allow_long_literal=False):
    """Expand closed selections on the same admitted passages as the final reader for Studio's existing text preview."""
    from functools import cache

    @cache
    def source():
        evidence = load_evidence()
        tools = SourceTools(evidence)
        rows = repeated_rows(evidence, tools) if not generated and list_shapes(nodes) else []
        return tools, {i for i, _ in rows}

    @cache
    def printed(pointer, raw):
        try:
            return select_pointer(pointer, *source(), raw=raw, allow_long_literal=allow_long_literal)["value"]
        except Exception:
            # Preview is display-only, including when its pinned source is unavailable.
            return None

    spec = json_schema(nodes)
    generated = derived.derived_fields(nodes)

    def project(preview):
        writing = {tuple(path) for path in preview["open"]}
        def select(pointer, path):
            return None if path in writing or not isinstance(pointer, str) else printed(pointer, shape(path) in archive)
        try:
            raw = derived.without_derived(preview["values"], generated, keep_positions=True) if generated else preview["values"]
            values = expand_selections(raw, spec, select, True, archive=archive)
            # The compact list marker can arrive a character at a time in a field that ultimately holds an array.
            for name in values:
                if isinstance(values[name], str) and "items" in spec["properties"][name]:
                    values[name] = None
        except (KeyError, TypeError, RecursionError):
            values = {}
        return {**preview, "values": values}

    return project


def materialize(answer, nodes, tools, row_ids, *, captured=None, origins=None, archive=(), allow_long_literal=False):
    selections = {}
    def select(pointer, path):
        if not isinstance(pointer, str):
            raise ValueError("expected a source address")
        selections[path] = selected = select_pointer(
            pointer, tools, row_ids, raw=shape(path) in archive, allow_long_literal=allow_long_literal)
        return selected["value"]
    expanded = expand_selections(answer, json_schema(nodes), select, bool(row_ids), archive=archive)
    original = answer if captured is None else captured
    if isinstance(original, CapturedAnswer):
        expanded = Reading(expanded, {path: [original.source((origins or {}).get(path, path), value)]
                                      for path, value in scalar_leaves(expanded)})
    root, issues = validated_reading(expanded, nodes, record=0)
    scalars = dict(scalar_leaves(root))
    if issues or any(scalars.get(path) != sel["value"] for path, sel in selections.items()):
        raise ValueError("batch reply did not conform to the extraction schema")
    return root, [source_link(path, sel, tools, raw=shape(path) in archive) for path, sel in selections.items()]


def check_missing_text(root, nodes, body, schema, tools, row_ids, chat, counter, calls, links, issues, *,
                       archive=(), allow_long_literal=False):
    fields = [n for n in nodes if n.type in TEXT_TYPES and n.allowed_values is None
              and n.evidence_policy != "derived" and (root.get(n.name) is None
              or isinstance(root[n.name], str) and len(root[n.name]) <= 512)]
    missing = [n.name for n in fields if root.get(n.name) is None]
    if not missing:
        return
    known = {n.name: root[n.name] for n in fields if n.name not in missing}
    # Re-read the surrounding source independently of the first reader's proposed values.
    requested = [n for n in fields if n.name in missing or n.instruction_description]
    instruction = "\n".join((json.dumps({n.name: n.instruction_description or n.type for n in requested}, ensure_ascii=False),
        "Resolve the relationships requested by the field descriptions using the supplied document. First "
        "identify the specific people, objects or entities meant by the descriptions, respecting their scope. "
        "Inspect any explicit statement about shared status. Then trace the "
        "printed linking markers from each identified subject to its requested values. Distinguish an absent "
        "value from an ambiguous choice between supported values. For each subject report its individual "
        "values for every affected field, including the field identifying the subject. Use @N for a whole "
        "segment or @N|exact unique substring for part of it. Never combine several subjects in one pointer. "
        "Group equally eligible subjects only if a source statement establishes their shared role. Cite that "
        "statement in basis and explain its significance. For an unambiguous recovery use one subject. "
        "Omit fields unsupported by the source.", "Missing: " + ", ".join(missing)))

    def obj(**props):
        return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}

    value_spec = obj(field={"enum": [n.name for n in requested]}, source={"type": "string"})
    subject = obj(name={"type": "string"}, values={"type": "array", "items": value_spec})
    group = obj(subjects={"type": "array", "items": subject}, basis={"type": ["string", "null"]},
                explanation={"type": "string"})
    output = obj(groups={"type": "array", "items": group})
    budget = min(1024, counter.context_tokens - counter.request_tokens(instruction, body, output))
    if budget < 128:
        return
    answer, attempts = complete(chat, stage="arbitration", record=0, system=instruction, user=body, schema=output,
                                counter=counter, max_tokens=budget, minimum_reply_tokens=128, require_object=True)
    calls.extend(replace(call, recovered=True) if not call.ok else call for call in attempts)
    decisions = {}
    try:
        if not attempts[-1].ok or not isinstance(answer, dict) or not isinstance(answer.get("groups"), list):
            raise ValueError
        groups = answer["groups"]
        for i, group in enumerate(groups):
            if not isinstance(group["subjects"], list) or not isinstance(group["explanation"], str):
                raise ValueError
            for j, member in enumerate(group["subjects"]):
                if not isinstance(member["name"], str) or not isinstance(member["values"], list):
                    raise ValueError
                for k, item in enumerate(member["values"]):
                    if not isinstance(item["source"], str):
                        raise ValueError
                    decisions.setdefault(item["field"], []).append((i, j, k, item["source"]))
    except (KeyError, TypeError, ValueError):
        issues.append(Issue("text_review_incomplete", "The optional source check could not finish.", 0))
        return
    for node in requested:
        name = node.name
        choices = decisions.get(name, [])
        if not choices or len({i for i, j, k, pointer in choices}) != 1:
            continue
        path = ("records", 0, name)
        try:
            candidates = [select_pointer(pointer, tools, row_ids, raw=(name,) in archive,
                                         allow_long_literal=allow_long_literal) for _, _, _, pointer in choices]
            replacements = [source_link((name,), selected, tools, raw=(name,) in archive) for selected in candidates]
            values = [selected["value"] for selected in candidates]
            if name in known and not all(value in known[name] for value in values):
                continue
            i, j, k, _ = choices[0]
            value = values[0]
            if len(choices) > 1:
                group = groups[i]
                if (not isinstance(group.get("basis"), str) or not group["explanation"].strip()
                        or len({j for _, j, _, _ in choices}) != len(group["subjects"]) or len(set(values)) < 2):
                    continue
                basis = select_pointer(group["basis"], tools, row_ids, allow_long_literal=allow_long_literal)["spans"]
                spans = sorted((s["segment"], s["start"], s["end"]) for selected in candidates for s in selected["spans"])
                if (any(basis == c["spans"] for c in candidates)
                        or any(a[0] == b[0] and a[2] > b[1] for a, b in zip(spans, spans[1:]))):
                    continue
                refs = ", ".join(f"{seg}[{start}:{end}]" for seg, start, end in spans)
                why = ", ".join(f"{s['segment']}[{s['start']}:{s['end']}]" for s in basis)
                issues.append(Issue("ambiguous_scalar", f"{group['explanation'].strip()} "
                                    f"Alternatives in {refs}. Supporting statement in {why}.", 0, path))
                value, replacements = None, []
            elif len(groups[i]["subjects"]) != 1 or value == known.get(name):
                continue
        except (KeyError, TypeError, ValueError):
            continue
        links[:] = [link for link in links if link.path != path]
        links.extend(replacements)
        root[name] = value
        if isinstance(root, Reading):
            root.sources.pop((name,), None)
            if value is not None and isinstance(answer, CapturedAnswer):
                root.sources[(name,)] = [answer.source(("groups", i, "subjects", j, "values", k, "source"), value)]


def list_boundaries(rows, answers, shape, field):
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
        for join in merged:
            i, anchor = join["row"], join["through"]
            if type(i) is not int or i not in ids or i in joins or not anchor:
                raise ValueError("invalid continuation")
            joins.add(i)
            text = ids[i].text
            at = boundary(text, anchor, None, 0, end=True)
            at += len(text[at:]) - len(text[at:].lstrip())
            if at < len(text):
                cuts[i] = {at}
        for split in splits:
            i, anchor = split["row"], split["before"]
            if type(i) is not int or i not in ids or not isinstance(anchor, str) or not anchor:
                raise ValueError("invalid item boundary")
            text = ids[i].text
            at = boundary(text, anchor, None, 0)
            if at == 0:
                raise ValueError("an internal boundary must follow the start of the row")
            cuts.setdefault(i, set()).add(at)
    if len(number_modes) != 1 or rows[0][0] in joins:
        raise ValueError("inconsistent list numbering or initial continuation")
    return joins, cuts, number_modes == {"prefix"}


def check_boundaries(rows, joins, cuts, field, schema, chat, counter, calls):
    """Check both sides of each exceptional row against complete nearby entries before accepting the split."""
    previous = {b[0]: a[1] for a, b in zip(rows, rows[1:])}
    following = {a[0]: b[1] for a, b in zip(rows, rows[1:])}
    cases, keys = [], {}
    for i, current in rows:
        if i not in cuts and i not in joins:
            continue
        offsets = [0, *sorted(cuts.get(i, [])), len(current.text)]
        fragments = []
        for start, end in zip(offsets, offsets[1:]):
            key = f"{i}_{start}"
            keys[key] = (i, start)
            fragments.append(f"Fragment {key}: {current.text[start:end]}")
        cases.extend([f"Previous row: {previous[i].text if i in previous else '(start of list)'}",
                      *fragments, f"Next row: {following[i].text if i in following else '(end of list)'}", ""])
    if not keys:
        return
    system = ("Printed list entries can cross blocks or pages, and several entries may share a block. "
              "For EVERY labelled fragment decide if it begins a NEW item or CONTINUES the preceding item. "
              "Compare its content with the adjacent fragments and rows in reading order. An item heading, name "
              "or description may begin a new item. A trailing publication, locator, number, or sentence fragment "
              "often completes the preceding item. The proposed fragment breaks are only possibilities. "
              "If the boundary cannot be decided use 'uncertain'.")
    user = "\n".join([schema.record_description, f"List: {field}", *notes(schema.record_nodes), *cases])
    props = {k: {"enum": ["new", "continuation", "uncertain"]} for k in keys}
    output = {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}
    reserve = max(128, 12 * len(keys))
    if counter.request_tokens(system, user, output) + reserve > counter.context_tokens:
        raise ValueError("the list boundary check exceeds the served context")
    answer, attempts = complete(chat, stage="arbitration", record=0, system=system, user=user, schema=output,
                                counter=counter, max_tokens=reserve, minimum_reply_tokens=reserve, require_object=True)
    calls.extend(attempts)
    if not attempts[-1].ok or not isinstance(answer, dict) or set(answer) != set(keys):
        raise ValueError("list boundaries were not checked")
    for key, (i, at) in keys.items():
        verdict = answer[key]
        if verdict not in ("new", "continuation") or (i not in previous and at == 0 and verdict != "new"):
            raise ValueError("uncertain list boundary")
        if at == 0:
            (joins.add if verdict == "continuation" else joins.discard)(i)
        elif verdict == "continuation":
            cuts[i].discard(at)


def read_items(rows, shape, field, tools, joins, cuts, numbered, *, raw=False):
    labelled = numbered_rows(rows, rows[0][0])
    if joins.intersection(labelled):
        raise ValueError("the proposed grouping disagrees with printed row numbers")
    if labelled and any(cuts.values()):
        # Splitting a numbered series inside an item needs a missing printed label. A complete sequence has none.
        raise ValueError("unresolved internal division in a consecutively numbered list")
    row_ids = {i for i, _ in rows}
    items, links, sources = [], [], {}
    starts = [(i, at) for i, p in rows for at in ([0] if i not in joins else []) + sorted(cuts.get(i, []))]
    previous = {b[0]: a for a, b in zip(rows, rows[1:])}
    last_id, last_p = rows[-1]
    for n, (i, start) in enumerate(starts):
        j, end = starts[n+1] if n+1 < len(starts) else (last_id, len(last_p.text))
        if end == 0:
            j, p = previous[j]
            end = len(p.text)
        if any(k not in row_ids and tools.passages[k - 1].id not in tools.furniture for k in range(i + 1, j)):
            raise ValueError("continued item crosses a passage outside the proposed list")
        first, last = tools.passages[i-1], tools.passages[j-1]
        while not raw and start < len(first.text) and first.text[start].isspace():
            start += 1
        while not raw and end and last.text[end-1].isspace():
            end -= 1
        path = (field, n)
        number = None
        if numbered:
            match = NUMBER.match(first.text[start:])
            if not match:
                raise ValueError("missing printed list label")
            digits = next(k for k in range(1, 4) if match[k] is not None)
            label = tools.extract(first.id, start=start+match.start(digits), end=start+match.end(digits))
            number = int(match[digits])
            links.append(source_link((*path, shape[1]), label, tools))
            start += match.end()
        selected = tools.extract(first.id, last.id, start=start, end=end, join="tight" if raw else "script")
        text = "\n".join(selected["raw"]) if raw else selected["value"]
        items.append(({shape[0]: text, **({shape[1]: number} if shape[1] else {})} if shape[0] else text))
        links.append(source_link((*path, shape[0]) if shape[0] else path, selected, tools, raw=raw))
        sources[("records", 0, *path)] = {s["segment"] for s in selected["spans"]}
    return items, links, sources


def read_source_batch(evidence, schema, chat, counters, *, archive=(), premise_audit=None,
                      value_only_prompt=False, allow_long_literal=False):
    """Plan independent bulk reads alongside the document root; keep determinate selections on their source revision."""
    calls = []
    def refused(reason=None):
        issues = [Issue("source_batch_fallback", reason, 0)] if reason else []
        return None, [], {}, calls, issues
    if not evidence.passages or evidence.order_issues or any(p.text.strip() for p in evidence.withheld):
        return refused()
    nodes = schema.record_nodes
    generated = derived.derived_fields(nodes)
    if generated and getattr(getattr(chat, "runtime", None), "historical_source_masked", False):
        return refused("previously completed source was masked; a document-wide inference needs a full reread")
    # A calculation or synthesis may need premises in any part of the list.
    shapes = {} if generated else list_shapes(nodes)
    tools = SourceTools(evidence) if shapes else None
    rows = repeated_rows(evidence, tools) if shapes else []
    row_ids = {i for i, p in rows}
    def render(i, p):
        return render_block(i, p, cells=bool(archive))

    body = "\n".join(render(i, p) for i, p in enumerate(evidence.passages, 1) if i not in row_ids)
    request_schema = json_schema(nodes)
    body_prompt = BODY_PROMPT_V2 if value_only_prompt else BODY_PROMPT
    instruction = "\n".join((body_prompt, f"Record: {schema.record_description}", *notes(nodes)))
    if archive:
        instruction += "\n" + archive_instruction(
            request_schema, archive, cells=any(p.table for p in evidence.passages), value_only_prompt=value_only_prompt)
    if generated:
        derived.with_premises(request_schema, generated)
        instruction += "\n" + derived.GENERATE
        if any(node.calculation for node in generated.values()):
            instruction += "\n" + derived.calculation.INSTRUCTION
    if rows:
        first, last = rows[0], rows[-1]
        body += (f"\nSeparately read list, @{first[0]} through @{last[0]}. "
                 f"First entry begins {first[1].text[:180]!r}; last begins {last[1].text[:180]!r}.")
        instruction += ("\nOne separately read list may supply an entire requested array. Put the string \"@rows\" "
                        "in exactly that array field only if its values are the printed entries in that list. All other "
                        "values must come from the supplied source. If the same array also has items outside that list, "
                        "or you are unsure, return the ordinary array or null.")
        for name in shapes:
            original = request_schema["properties"][name]
            request_schema["properties"][name] = {"anyOf": [original, {"const": ROWS, "type": "string"}]}
    inputs = [("record", instruction, body, request_schema, None)]
    pick_schema = choice_schema(shapes)
    for start in range(0, len(rows), 24):
        chunk = rows[start:start+24]
        i = chunk[0][0]
        heading = next((p.text for p in reversed(evidence.passages[:i-1]) if p.label in HEADINGS), "")
        neighbours = [*rows[max(0,start-1):start], *rows[start+len(chunk):start+len(chunk)+1]]
        spec = ", ".join(f"{name} -> {shape}" for name, shape in shapes.items())
        text = (f"Document: {schema.record_description}\nArray mappings (text field, optional number): {spec}\n"
                + "\n".join(notes(nodes, include_undescribed=True)) + f"\nHeading: {heading}\nContext only:\n"
                + "\n".join(render(idx,p) for idx,p in neighbours) + "\nTHIS BATCH:\n"
                + "\n".join(render(idx,p) for idx,p in chunk))
        inputs.append(("arbitration", LIST, text, pick_schema, chunk))
    # One bulk list needs only its marker beside scalar fields; give the root all remaining output space.
    compact = rows and len(shapes) == 1 and all(n.type not in ("array", "object") or n.name in shapes for n in nodes)
    root_reserve = 512 if compact else 4096
    planned = []
    for stage, system, user, output, chunk in inputs:
        counter = counters["fields" if stage == "record" else "reasoning"]
        counted = counter.request_tokens(system, user, output)
        available = counter.context_tokens - counted
        if available < (root_reserve if chunk is None else 1024):
            return refused()
        planned.append((stage, system, user, output, chunk, counter, available if chunk is None else 1024))
    answers, body_answer, waiting, failed = [], None, False, False
    for stage, system, user, output, chunk, counter, budget in planned:
        try:
            answer, attempts = complete(chat, stage=stage, record=0, system=system, user=user, schema=output,
                                        counter=counter, max_tokens=budget, minimum_reply_tokens=root_reserve if chunk is None else 1024,
                                        require_object=True,
                                        page=evidence.passages[0].page if chunk is None else chunk[0][1].page)
        except NeedsCall:
            waiting = True
            continue
        calls.extend(attempts)
        if not attempts[-1].ok or not isinstance(answer, dict):
            failed = True
            continue
        if chunk is None:
            body_answer = answer
        else:
            answers.append((chunk, answer))
    if waiting:
        raise NeedsCall()
    if failed:
        return refused("a batch was not answered")
    if tools is None:
        tools = SourceTools(evidence)
    try:
        answer, generated_links, origins, issues = body_answer, [], {}, []
        if generated:
            # Show the verifier the actual printed item labels, preserving the original row indices.
            visible = derived.without_derived(body_answer, generated, keep_positions=True)
            item_fields = expand_selections(visible, json_schema(nodes),
                lambda pointer, path: select_pointer(pointer, tools, row_ids, raw=shape(path) in archive,
                                                     allow_long_literal=allow_long_literal)["value"], False)
            answer, generated_links, origins = derived.checked_values(
                body_answer, generated, schema, tools, chat, counters["reasoning"], calls, issues, item_fields, audit=premise_audit)
        root, links = materialize(answer, nodes, tools, row_ids, captured=body_answer, origins=origins,
                                  archive=archive, allow_long_literal=allow_long_literal)
        links.extend(generated_links)
        segments = {}
        if rows:
            selected = [n.name for n in nodes if n.type == "array" and body_answer.get(n.name) == ROWS]
            if len(selected) != 1 or selected[0] not in shapes:
                return refused("document did not assign the separately read list")
            name = selected[0]
            joins, cuts, numbered = list_boundaries(rows, answers, shapes[name], name)
            check_boundaries(rows, joins, cuts, name, schema, chat, counters["reasoning"], calls)
            path = (name, 0, shapes[name][0]) if shapes[name][0] else (name, 0)
            root[name], item_links, segments = read_items(rows, shapes[name], name, tools, joins, cuts, numbered,
                                                         raw=path in archive)
            links.extend(item_links)
        check_missing_text(root, nodes, body, schema, tools, row_ids, chat, counters["reasoning"], calls, links, issues,
                           archive=archive, allow_long_literal=allow_long_literal)
        return root, links, segments, calls, issues
    except (ValueError, KeyError, TypeError, IndexError) as error:
        return refused(str(error))
