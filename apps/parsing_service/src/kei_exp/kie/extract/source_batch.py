"""Read Article values as a batch of selections on a pinned source. A refused projection uses the literal reader."""
from __future__ import annotations

import json
import re
from dataclasses import replace
from decimal import Decimal, InvalidOperation
from itertools import groupby

from kei_exp.kie.extract import derived, discovery
from kei_exp.kie.extract.calls import complete
from kei_exp.kie.extract.contexts import HEADINGS
from kei_exp.kie.extract.durable import NeedsCall
from kei_exp.kie.extract.locate import _bounded, _whole_number, normalise
from kei_exp.kie.extract.method import stop_requested
from kei_exp.kie.extract.rendering import _bands_overlap, _is_form_band_candidate, spatial_source
from kei_exp.kie.extract.schema import conform, evidence_policy, json_schema, notes
from kei_exp.kie.extract.source_tools import SourceTools, boundary
from kei_exp.kie.extract.stages import DOCUMENT, GUARDRAIL, SPATIAL_FORM_GUIDANCE, Issue, Link, record_request, validated_reading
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


def render_block(i, p, *, cells=False, spatial_forms=False):
    addresses = ""
    if cells and p.table:
        addresses = " cells " + " ".join(f"{c.cell_id}[{c.start}:{c.end}]" for c in p.table.cells)
    body_text = spatial_source([p]) if (spatial_forms and p.table is None) else p.text
    return f"@{i} [page {p.page}, {p.label}{addresses}] {body_text}"


def _render_spatial_body(offered, *, cells=False):
    """Render offered passages with `spatial_source` band ordering across passages while preserving `@N` IDs."""
    if not offered:
        return ""
    pages = []
    for item in offered:
        if pages and pages[-1][0] == item[1].page:
            pages[-1][1].append(item)
        else:
            pages.append((item[1].page, [item]))
    out = []
    for _, page_items in pages:
        short_run = []

        def flush_short():
            if not short_run:
                return
            bands = []
            for idx_p in short_run:
                _, p = idx_p
                placed = False
                for band in reversed(bands):
                    if any(_bands_overlap(existing[1], p) for existing in band):
                        band.append(idx_p)
                        placed = True
                        break
                if not placed:
                    bands.append([idx_p])
            bands.sort(key=lambda b: (min(q.bbox_pt[1] for _, q in b), min(q.bbox_pt[0] for _, q in b)))
            for band in bands:
                ordered = sorted(band, key=lambda iq: (iq[1].bbox_pt[0], iq[1].page, iq[1].index))
                out.append(" | ".join(render_block(idx, q, cells=cells, spatial_forms=True) for idx, q in ordered))
            short_run.clear()

        for idx, p in page_items:
            if p.table is None and _is_form_band_candidate(p):
                short_run.append((idx, p))
            else:
                flush_short()
                out.append(render_block(idx, p, cells=cells, spatial_forms=(p.table is None)))
        flush_short()
    return "\n".join(out)


_SUMMARY_ROW_RE = re.compile(
    r"^(?:grand\s+total|sub[-\s]*total|total(?:\s+(?:due|amount|balance))?|amount\s+due|balance\s+due|net\s+total)\s*:?$",
    re.IGNORECASE,
)
_SUMMARY_NUM_CELL_RE = re.compile(r"^[\s$€£¥+\-\u2212().,%\d]+$")


def _trim_trailing_summary_rows(analysis):
    """Strip trailing total/summary rows from `analysis.raw_rows` and return their passage IDs."""
    rows = list(analysis.raw_rows)
    summary_pids = set()
    while rows:
        last = rows[-1]
        nonempty = [c.text.strip() for c in last.cells if c.text.strip()]
        if not nonempty:
            break
        first_txt = nonempty[0]
        rest_are_numeric_or_empty = all(
            bool(_SUMMARY_NUM_CELL_RE.fullmatch(txt) and re.search(r"\d", txt))
            for txt in nonempty[1:]
        )
        if _SUMMARY_ROW_RE.match(first_txt) and rest_are_numeric_or_empty:
            summary_pids.update(part.passage.id for part in last.parts)
            rows.pop()
            continue
        break
    if not summary_pids:
        return analysis, set()
    if not rows:
        return None, summary_pids
    return replace(analysis, raw_rows=tuple(rows)), summary_pids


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


def materialize(answer, nodes, tools, row_ids, *, captured=None, origins=None, archive=(), allow_long_literal=False, allow_rows=None):
    selections = {}
    def select(pointer, path):
        if not isinstance(pointer, str):
            raise ValueError("expected a source address")
        selections[path] = selected = select_pointer(
            pointer, tools, row_ids, raw=shape(path) in archive, allow_long_literal=allow_long_literal)
        return selected["value"]
    expanded = expand_selections(answer, json_schema(nodes), select, bool(row_ids) if allow_rows is None else allow_rows, archive=archive)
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


def select_regular_array_tables(evidence, nodes, scheduler=None):
    """Select schema-compatible regular multi-column table groups matching `read_source_batch`."""
    array_tables = {}
    table_shapes = table_list_shapes(nodes)
    summary_table_pids = set()
    if not table_shapes:
        return array_tables, table_shapes, summary_table_pids
    all_arr_children = [c for n in table_shapes.values() for c in (n.children or ())]
    has_scalar_root = any(n.type != "array" for n in nodes)
    groups = (
        scheduler.memo(
            ("regular_table_groups", id(evidence), tuple(c.id for c in all_arr_children)),
            lambda: discovery.extract_regular_table_groups(evidence, schema_nodes=all_arr_children),
        )
        if scheduler is not None
        else discovery.extract_regular_table_groups(evidence, schema_nodes=all_arr_children)
    )
    for grp in groups:
        if len(table_shapes) == 1:
            target_arr = next(iter(table_shapes))
        else:
            scored = [
                (discovery._schema_match_score(grp.table_passages, arr_node.children or ()), arr_name)
                for arr_name, arr_node in table_shapes.items()
            ]
            scored.sort(key=lambda item: item[0], reverse=True)
            best_score, target_arr = scored[0]
            if best_score[0] <= 0 or (len(scored) > 1 and scored[1][0] == best_score):
                continue
        if has_scalar_root:
            trimmed_grp, s_pids = _trim_trailing_summary_rows(grp)
            if trimmed_grp is not None:
                array_tables.setdefault(target_arr, []).append(trimmed_grp)
                summary_table_pids.update(s_pids)
        else:
            array_tables.setdefault(target_arr, []).append(grp)
    for arr_name, grps in list(array_tables.items()):
        arr_children = table_shapes[arr_name].children or ()
        if discovery.has_interrupted_regular_tables(evidence, grps, schema_nodes=arr_children):
            del array_tables[arr_name]
    if not array_tables:
        table_shapes = {}
    return array_tables, table_shapes, summary_table_pids


def read_source_batch(evidence, schema, chat, counters, *, archive=(), premise_audit=None,
                      value_only_prompt=False, allow_long_literal=False, row_blocks=False,
                      spatial_forms=False, expand_reply=False, should_stop=None):
    """Plan independent bulk reads alongside the document root; keep determinate selections on their source revision."""
    calls = []
    def refused(reason=None, code="source_batch_fallback"):
        issues = [Issue(code, reason, 0)] if reason else []
        return None, [], {}, calls, issues
    if not evidence.passages or evidence.order_issues or any(p.text.strip() for p in evidence.withheld):
        return refused()
    from kei_exp.kie.extract.scheduler import active_scheduler
    scheduler = active_scheduler(chat)
    if stop_requested(should_stop) and not (scheduler is not None and scheduler.has_cached_results):
        return refused("Cooperative deadline reached before source_batch extraction.", "deadline_partial")
    nodes = schema.record_nodes
    generated = derived.derived_fields(nodes)
    if generated and getattr(getattr(chat, "runtime", None), "historical_source_masked", False):
        return refused("previously completed source was masked; a document-wide inference needs a full reread")
    # A calculation or synthesis may need premises in any part of the list.
    shapes = {} if generated else list_shapes(nodes)
    def _get_tools():
        return (
            scheduler.memo(("source_tools", id(evidence)), lambda: SourceTools(evidence))
            if scheduler is not None
            else SourceTools(evidence)
        )
    tools = _get_tools() if shapes else None
    rows = (
        (
            scheduler.memo(("repeated_rows", id(evidence)), lambda: repeated_rows(evidence, tools))
            if scheduler is not None
            else repeated_rows(evidence, tools)
        )
        if shapes
        else []
    )
    array_tables = {}
    table_shapes = {}
    summary_table_pids = set()
    if row_blocks and not generated and not rows:
        array_tables, table_shapes, summary_table_pids = select_regular_array_tables(
            evidence, nodes, scheduler=scheduler,
        )
    if array_tables:
        table_ids = {p.id for grps in array_tables.values() for a in grps for p in a.table_passages} - summary_table_pids
        row_ids = {i for i, p in enumerate(evidence.passages, 1) if p.id in table_ids}
        if tools is None:
            tools = _get_tools()
    else:
        row_ids = {i for i, p in rows}
    def render(i, p):
        return render_block(i, p, cells=bool(archive), spatial_forms=spatial_forms)

    offered = [(i, p) for i, p in enumerate(evidence.passages, 1) if i not in row_ids]
    body = _render_spatial_body(offered, cells=bool(archive)) if spatial_forms else "\n".join(render(i, p) for i, p in offered)
    request_schema = json_schema(nodes)
    body_prompt = BODY_PROMPT_V2 if value_only_prompt else BODY_PROMPT
    instruction_parts = [body_prompt, f"Record: {schema.record_description}", *notes(nodes)]
    if spatial_forms:
        instruction_parts.append(SPATIAL_FORM_GUIDANCE)
    instruction = "\n".join(instruction_parts)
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
    elif array_tables:
        previews = []
        for arr_name, grps in array_tables.items():
            for a in grps:
                first_p, last_p = a.table_passages[0], a.table_passages[-1]
                hdr_preview = " | ".join(a.headers)
                previews.append(f"{arr_name}: {first_p.id} through {last_p.id}, {len(a.raw_rows)} raw rows; Headers: {hdr_preview}")
        body += "\nSeparately read table(s): " + " ; ".join(previews) + "."
        instruction += ("\nOne separately read table may supply an entire requested array. Put the string \"@rows\" "
                        "in that array field only if its values are the rows of its matching table. All other values must "
                        "come from the supplied source. If the array has items outside that table, or you are unsure, "
                        "return the ordinary array or null.")
        for name in array_tables:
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
    compact = (rows and len(shapes) == 1 and all(n.type not in ("array", "object") or n.name in shapes for n in nodes)) or (
        bool(array_tables) and len(array_tables) == 1
        and all(n.type not in ("array", "object") or n.name in array_tables for n in nodes)
    )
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
        is_cached = (
            scheduler is not None
            and scheduler.is_cached(
                chat.for_stage(stage) if hasattr(chat, "for_stage") else chat,
                stage=stage,
                record=0,
                system=system,
                user=user,
                schema=output,
                max_tokens=budget,
            )
        )
        if not is_cached and stop_requested(should_stop):
            return refused("Cooperative deadline reached during source_batch extraction.", "deadline_partial")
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
        tools = _get_tools()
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
                                  archive=archive, allow_long_literal=allow_long_literal,
                                  allow_rows=bool(row_ids or array_tables))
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
        elif array_tables:
            selected = [name for name in array_tables if body_answer.get(name) == ROWS]
            fallback_reason = None
            if selected and set(selected) == set(array_tables):
                for idx_name, name in enumerate(selected):
                    try:
                        arr_items, item_links, arr_segments = _read_table_row_blocks_batch(
                            evidence, array_tables[name], table_shapes[name], name, schema, chat, counters, calls, issues,
                            should_stop=should_stop,
                        )
                        root[name] = arr_items
                        links.extend(item_links)
                        segments.update(arr_segments)
                    except TimeoutError as error:
                        for unread_name in selected[idx_name:]:
                            if root.get(unread_name) == ROWS:
                                root[unread_name] = None
                            issues.append(Issue("table_unread", f"Table for '{unread_name}' stopped before completion.", 0))
                        issues.append(Issue("deadline_partial", str(error), 0))
                        has_partial = idx_name > 0 or any(
                            v is not None and v != [] for v in root.values()
                        )
                        if has_partial:
                            return root, links, segments, calls, issues
                        return None, [], {}, calls, issues
                    except (ValueError, KeyError, TypeError, IndexError) as error:
                        fallback_reason = str(error)
                        break
            else:
                fallback_reason = "document did not assign '@rows' for every separately read table"

            if fallback_reason is not None:
                # Never leave an excluded table dropped from the body pass: reread with full tables included,
                # or surface an explicit `table_unread` issue if the fallback body pass refuses.
                fb_root, fb_links, fb_segments, fb_calls, fb_issues = read_source_batch(
                    evidence, schema, chat, counters,
                    archive=archive, premise_audit=premise_audit,
                    value_only_prompt=value_only_prompt, allow_long_literal=allow_long_literal,
                    row_blocks=False, spatial_forms=spatial_forms, expand_reply=expand_reply,
                    should_stop=should_stop,
                )
                all_calls = [*calls, *fb_calls]
                if fb_root is not None:
                    return fb_root, fb_links, fb_segments, all_calls, [*issues, *fb_issues]
                return None, [], {}, all_calls, [*fb_issues, Issue("table_unread", fallback_reason, 0)]

            # #5: Recover any non-array scalar fields (e.g., invoice_id) that remained None because they were
            # printed solely inside `@rows` table passages excluded from `body`. Costs 0 calls when all scalars matched.
            scalar_nodes = [n for n in nodes if n.type != "array" and n.name not in generated]
            def _has_none_leaf(val, node):
                if val is None:
                    return True
                if node.type == "object" and isinstance(val, dict):
                    return any(_has_none_leaf(val.get(c.name), c) for c in (node.children or ()))
                return False
            missing_scalar_nodes = [n for n in scalar_nodes if _has_none_leaf(root.get(n.name), n)]
            if missing_scalar_nodes and row_ids and not stop_requested(should_stop):
                excl_passages = [(i, p) for i, p in enumerate(evidence.passages, 1) if i in row_ids]
                excl_body = "\n".join(render_block(i, p, cells=True, spatial_forms=False) for i, p in excl_passages)
                rec_schema = json_schema(missing_scalar_nodes)
                rec_inst = "\n".join([
                    BODY_PROMPT_V2 if value_only_prompt else BODY_PROMPT,
                    f"Record: {schema.record_description}",
                    *notes(missing_scalar_nodes),
                ])
                if archive:
                    rec_inst += "\n" + archive_instruction(
                        rec_schema, archive, cells=True, value_only_prompt=value_only_prompt,
                    )
                fields_counter = counters["fields"]
                rec_avail = fields_counter.context_tokens - fields_counter.request_tokens(rec_inst, excl_body, rec_schema)
                if rec_avail >= 256 and not stop_requested(should_stop):
                    rec_ans, rec_attempts = complete(
                        chat, stage="record", record=0, system=rec_inst, user=excl_body, schema=rec_schema,
                        counter=fields_counter, max_tokens=min(2048, rec_avail), minimum_reply_tokens=256,
                        require_object=True, page=excl_passages[0][1].page,
                    )
                    calls.extend(rec_attempts)
                    if rec_attempts[-1].ok and isinstance(rec_ans, dict):
                        non_excl_ids = {i for i in range(1, len(evidence.passages) + 1) if i not in row_ids}
                        rec_selections = {}
                        def _rec_select(pointer, path):
                            if not isinstance(pointer, str):
                                raise ValueError("expected a source address")
                            use_raw = shape(path) in archive or (pointer.startswith("@") and "/" in pointer.partition("|")[0])
                            sel = select_pointer(
                                pointer, tools, non_excl_ids,
                                raw=use_raw, allow_long_literal=allow_long_literal,
                            )
                            if sel.get("cell") is None and sel.get("spans"):
                                first_sp = sel["spans"][0]
                                seg_p = tools.passages[tools.positions[first_sp["segment"]]]
                                if seg_p.table and all(s["segment"] == seg_p.id for s in sel["spans"]):
                                    matched_cells = [
                                        c for c in seg_p.table.cells
                                        if all(c.start <= s["start"] <= s["end"] <= c.end for s in sel["spans"])
                                    ]
                                    if len(matched_cells) == 1:
                                        sel["cell"] = matched_cells[0]
                            rec_selections[path] = sel
                            return sel["value"]
                        try:
                            rec_expanded = expand_selections(rec_ans, rec_schema, _rec_select, False, archive=archive)
                            rec_root, rec_issues = validated_reading(rec_expanded, missing_scalar_nodes, record=0)
                            if not rec_issues:
                                rec_scalars = dict(scalar_leaves(rec_root))
                                def _merge_missing(target, rec_val, node, prefix=()):
                                    if node.type == "object" and isinstance(rec_val, dict):
                                        if target.get(node.name) is None:
                                            target[node.name] = rec_val
                                        elif isinstance(target.get(node.name), dict):
                                            for ch in (node.children or ()):
                                                _merge_missing(target[node.name], rec_val.get(ch.name), ch, (*prefix, node.name))
                                    elif target.get(node.name) is None and rec_val is not None:
                                        target[node.name] = rec_val
                                        full_path = (*prefix, node.name)
                                        if full_path in rec_selections and rec_scalars.get(full_path) == rec_selections[full_path]["value"]:
                                            sel = rec_selections[full_path]
                                            if sel.get("cell") is not None or not any(
                                                tools.passages[tools.positions[s["segment"]]].table for s in sel["spans"]
                                            ):
                                                links.append(source_link(full_path, sel, tools, raw=full_path in archive))
                                                if isinstance(root, Reading):
                                                    root.sources.pop(full_path, None)
                                for node in missing_scalar_nodes:
                                    _merge_missing(root, rec_root.get(node.name), node)
                                    # Also emit links for nested recovered leaves under an object node
                                    if node.type == "object" and isinstance(root.get(node.name), dict):
                                        for lpath, lval in scalar_leaves({node.name: rec_root.get(node.name)}):
                                            if lpath in rec_selections and lval is not None and rec_scalars.get(lpath) == rec_selections[lpath]["value"]:
                                                if not any(lnk.path == ("records", 0, *lpath) for lnk in links):
                                                    sel = rec_selections[lpath]
                                                    if sel.get("cell") is not None or not any(
                                                        tools.passages[tools.positions[s["segment"]]].table for s in sel["spans"]
                                                    ):
                                                        links.append(source_link(lpath, sel, tools, raw=lpath in archive))
                        except (ValueError, KeyError, TypeError, IndexError):
                            pass
        if stop_requested(should_stop):
            issues.append(Issue("deadline_partial", "Cooperative deadline reached before missing-text arbitration.", 0))
        else:
            check_missing_text(root, nodes, body, schema, tools, row_ids, chat, counters["reasoning"], calls, links, issues,
                               archive=archive, allow_long_literal=allow_long_literal)
        return root, links, segments, calls, issues
    except (ValueError, KeyError, TypeError, IndexError) as error:
        return refused(str(error))


def table_list_shapes(nodes):
    """Top-level object-array fields eligible for gated multi-column table row-block reading."""
    return {
        node.name: node
        for node in nodes
        if node.type == "array" and node.children and node.allowed_values is None
    }


def _read_table_row_blocks_batch(evidence, analyses, array_node, field_name, schema, chat, counters, calls, issues,
                                 *, should_stop=None):
    """Map columns, verify candidate cross-page splits, batch rows, and link every extracted cell."""
    from kei_exp.kie.extract.unified import (
        _clear_record_path,
        _column_map_keys,
        _deterministic_column_map,
        _format_row_line,
        _match_leaf_in_row,
        _row_schema_leaves,
        _validate_row_fields,
        _walk_conformed_leaves,
    )

    if isinstance(analyses, discovery.RegularTableAnalysis):
        analyses = [analyses]
    item_nodes = array_node.children or []
    leaves = _row_schema_leaves(item_nodes)
    path_strs = _column_map_keys(leaves)

    from kei_exp.kie.extract.scheduler import active_scheduler
    scheduler = active_scheduler(chat)
    needs_call_mode = getattr(chat, "runtime", None) is not None or scheduler is not None
    stage_chat_fields = chat.for_stage("record") if hasattr(chat, "for_stage") else chat
    stage_chat_reason = chat.for_stage("arbitration") if hasattr(chat, "for_stage") else chat

    # Phase 1: Map columns concurrently across all table groups (`analyses`) via NeedsCall.
    map_requests: list[tuple[int, object, dict, list[str], list[int], dict | None]] = []
    map_results: dict[int, tuple[dict, list[Call]]] = {}
    map_waiting = False
    map_timeout: TimeoutError | None = None
    for grp_idx, analysis in enumerate(analyses):
        fallback_map, exact_1to1 = _deterministic_column_map(leaves, analysis.headers)
        col_map = fallback_map
        key_cols = [0]
        if not (exact_1to1 and analysis.has_explicit_headers):
            col_labels = [f"C{c}" for c in range(analysis.columns)]
            field_lines = [
                f"- {p_str} ({node.type}): {node.instruction_description or 'no description'}"
                for (path, node), p_str in zip(leaves, path_strs, strict=True)
            ]
            header_line = " | ".join(f"C{c}: {hdr}" for c, hdr in enumerate(analysis.headers))
            sample_lines = [_format_row_line(row, analysis.columns) for row in analysis.raw_rows[:3]]
            map_sys = (
                "Map the columns of a regular table to the schema fields of one row object.\n"
                "For each field return its source column ID(s), or [] if absent.\n"
                "In \"key_columns\", list the column ID(s) that hold each row's primary identifier."
            )
            if not analysis.has_explicit_headers:
                map_sys += "\nAlso answer \"first_row_is_header\": true if [R0] is a column-header row, else false."
            map_user = "\n".join([
                f"Record: {schema.record_description} -> {field_name}",
                "Item fields:", *field_lines,
                f"\nTable headers: {header_line}",
                *(["Sample rows:", *sample_lines] if sample_lines else ["(No data rows)"]),
            ])
            col_arr = {"type": "array", "items": {"type": "string", "enum": col_labels}}
            props = {
                "columns": {"type": "object", "properties": {p: col_arr for p in path_strs},
                            "required": path_strs, "additionalProperties": False},
                "key_columns": col_arr,
            }
            req = ["columns", "key_columns"]
            if not analysis.has_explicit_headers:
                props["first_row_is_header"] = {"type": "boolean"}
                req.append("first_row_is_header")
            map_schema = {"type": "object", "properties": props, "required": req, "additionalProperties": False}
            fields_counter = counters["fields"]
            avail = fields_counter.context_tokens - fields_counter.request_tokens(map_sys, map_user, map_schema)
            if avail >= 256:
                map_max = min(1024, avail)
                is_cached = (
                    scheduler is not None
                    and scheduler.is_cached(
                        stage_chat_fields, stage="record", record=0,
                        system=map_sys, user=map_user, schema=map_schema, max_tokens=map_max,
                    )
                )
                if not is_cached and stop_requested(should_stop):
                    if map_timeout is None:
                        map_timeout = TimeoutError("Cooperative deadline reached before column mapping.")
                    if not needs_call_mode:
                        break
                    map_requests.append((grp_idx, analysis, col_map, key_cols, col_labels, None))
                    continue
                try:
                    ans, attempts = complete(
                        chat, stage="record", record=0, system=map_sys, user=map_user, schema=map_schema,
                        counter=fields_counter, max_tokens=map_max, minimum_reply_tokens=256, require_object=True,
                    )
                    if (attempts and len(attempts) == 1 and not attempts[0].ok
                            and attempts[0].error == "cooperative deadline reached"):
                        if map_timeout is None:
                            map_timeout = TimeoutError("Cooperative deadline reached before column mapping.")
                    else:
                        map_results[grp_idx] = (ans, attempts)
                except NeedsCall:
                    map_waiting = True
                map_requests.append((grp_idx, analysis, col_map, key_cols, col_labels, {"labels": col_labels}))
                continue
        map_requests.append((grp_idx, analysis, col_map, key_cols, [], None))

    if map_waiting:
        raise NeedsCall()
    if map_timeout is not None:
        for grp_idx in sorted(map_results):
            calls.extend(map_results[grp_idx][1])
        raise map_timeout

    mapped_groups: list[tuple[int, object, dict, list[int], list[Call]]] = []
    for grp_idx, analysis, col_map, key_cols, col_labels, has_req in map_requests:
        grp_map_calls: list[Call] = []
        if has_req is not None and grp_idx in map_results:
            ans, attempts = map_results[grp_idx]
            grp_map_calls = list(attempts)
            if attempts[-1].ok and isinstance(ans, dict):
                if not analysis.has_explicit_headers and ans.get("first_row_is_header") is True:
                    analysis = discovery.promote_row0_as_header(analysis)
                raw_cols = ans.get("columns") if isinstance(ans.get("columns"), dict) else {}
                for (path, _), p_str in zip(leaves, path_strs, strict=True):
                    picked = raw_cols.get(p_str)
                    if isinstance(picked, list):
                        col_map[path] = [int(lbl[1:]) for lbl in picked if isinstance(lbl, str) and lbl in col_labels]
                raw_keys = ans.get("key_columns") if isinstance(ans.get("key_columns"), list) else []
                parsed_keys = [int(lbl[1:]) for lbl in raw_keys if isinstance(lbl, str) and lbl in col_labels]
                if parsed_keys:
                    key_cols = parsed_keys
        mapped_groups.append((grp_idx, analysis, col_map, key_cols, grp_map_calls))

    # Phase 2: Verify candidate continuation boundaries concurrently across all groups & chunks via NeedsCall.
    ver_plan: list[tuple[int, int, list[int], list[str], str, str, dict, int]] = []
    candidates_by_grp: dict[int, list[int]] = {}
    for grp_idx, analysis, _col_map, key_cols, _grp_map_calls in mapped_groups:
        raw_rows = analysis.raw_rows
        key_set = set(key_cols)
        candidates = []
        for i in range(1, len(raw_rows)):
            prev_row, curr_row = raw_rows[i - 1], raw_rows[i]
            keys_blank = not any(c.text.strip() for col in key_set for c in curr_row.cells_by_col.get(col, ()))
            non_key_nonempty = any(c.text.strip() for col, cells in curr_row.cells_by_col.items()
                                   if col not in key_set for c in cells)
            if not (keys_blank and non_key_nonempty):
                continue
            cross_page = curr_row.parts[0].passage.id != prev_row.parts[-1].passage.id
            nonempty_cols = {col for col, cells in curr_row.cells_by_col.items() if any(c.text.strip() for c in cells)}
            if cross_page or len(nonempty_cols) <= max(1, analysis.columns // 2):
                candidates.append(i)
        candidates_by_grp[grp_idx] = candidates
        if candidates:
            reason_counter = counters["reasoning"]
            ver_sys = ("Decide whether Row 2 in each boundary pair is a 'continuation' (wrapped cell text from Row 1) "
                       "or a 'new_row' (a separate record).")
            header_line = " | ".join(f"C{c}: {hdr}" for c, hdr in enumerate(analysis.headers))
            for start in range(0, len(candidates), 20):
                chunk = candidates[start:start + 20]
                labels = [f"B{k}" for k in range(len(chunk))]
                blocks = [
                    f"{lbl}:\n  Row 1: {_format_row_line(raw_rows[idx - 1], analysis.columns)}\n"
                    f"  Row 2: {_format_row_line(raw_rows[idx], analysis.columns)}"
                    for lbl, idx in zip(labels, chunk, strict=True)
                ]
                ver_user = "\n".join([f"Headers: {header_line}", *blocks])
                ver_schema = {
                    "type": "object",
                    "properties": {lbl: {"type": "string", "enum": ["continuation", "new_row"]} for lbl in labels},
                    "required": labels, "additionalProperties": False,
                }
                avail = reason_counter.context_tokens - reason_counter.request_tokens(ver_sys, ver_user, ver_schema)
                if avail >= 128:
                    ver_plan.append((grp_idx, start, chunk, labels, ver_sys, ver_user, ver_schema, min(512, avail)))

    ver_results: dict[tuple[int, int], tuple[dict | None, list[Call]]] = {}
    ver_waiting = False
    ver_timeout: TimeoutError | None = None
    reason_counter = counters["reasoning"]
    for grp_idx, start, _chunk, _labels, ver_sys, ver_user, ver_schema, ver_max in ver_plan:
        is_cached = (
            scheduler is not None
            and scheduler.is_cached(
                stage_chat_reason, stage="arbitration", record=0,
                system=ver_sys, user=ver_user, schema=ver_schema, max_tokens=ver_max,
            )
        )
        if not is_cached and stop_requested(should_stop):
            if ver_timeout is None:
                ver_timeout = TimeoutError("Cooperative deadline reached during table continuation verification.")
            if not needs_call_mode:
                break
            continue
        try:
            ans, attempts = complete(
                chat, stage="arbitration", record=0, system=ver_sys, user=ver_user, schema=ver_schema,
                counter=reason_counter, max_tokens=ver_max, minimum_reply_tokens=128, require_object=True,
            )
            if (attempts and len(attempts) == 1 and not attempts[0].ok
                    and attempts[0].error == "cooperative deadline reached"):
                if ver_timeout is None:
                    ver_timeout = TimeoutError("Cooperative deadline reached during table continuation verification.")
            else:
                ver_results[(grp_idx, start)] = (ans, attempts)
        except NeedsCall:
            ver_waiting = True

    if ver_waiting:
        raise NeedsCall()
    if ver_timeout is not None:
        for grp_idx, _, _, _, grp_map_calls in mapped_groups:
            calls.extend(grp_map_calls)
            for (g_i, _s), (_ans, v_att) in sorted(ver_results.items()):
                if g_i == grp_idx:
                    calls.extend(v_att)
        raise ver_timeout

    group_analyses = []
    group_col_maps = []
    row_group = {}
    logical_rows = []
    for grp_idx, analysis, col_map, _key_cols, grp_map_calls in mapped_groups:
        calls.extend(grp_map_calls)
        candidates = candidates_by_grp[grp_idx]
        confirmed = set()
        verified_candidates = set()
        for p_grp, _start, chunk, labels, *_ in ver_plan:
            if p_grp != grp_idx:
                continue
            res = ver_results.get((grp_idx, _start))
            if res is None:
                continue
            ans, attempts = res
            calls.extend(attempts)
            if attempts[-1].ok and isinstance(ans, dict):
                for lbl, idx in zip(labels, chunk, strict=True):
                    verdict = ans.get(lbl)
                    if verdict in ("continuation", "new_row"):
                        verified_candidates.add(idx)
                    if verdict == "continuation":
                        confirmed.add(idx)
        if candidates:
            unverified = [idx for idx in candidates if idx not in verified_candidates]
            if unverified:
                issues.append(Issue(
                    "unverified_continuation_boundary",
                    f"Continuation boundary at row(s) {unverified} could not be verified.",
                    0,
                ))
        grp_rows = discovery.merge_table_continuations(analysis.raw_rows, confirmed)
        group_analyses.append(analysis)
        group_col_maps.append(col_map)
        for lrow in grp_rows:
            gidx = len(logical_rows)
            row_group[gidx] = grp_idx
            logical_rows.append(replace(lrow, index=gidx))

    if not logical_rows:
        return [], [], {}

    base_row_schema = json_schema(item_nodes)
    index_key = "__row_idx__"
    while index_key in base_row_schema["properties"]:
        index_key = f"_{index_key}_"
    row_obj_schema = {
        "type": "object",
        "properties": {index_key: {"type": "integer"}, **base_row_schema["properties"]},
        "required": [index_key, *base_row_schema["required"]],
        "additionalProperties": False,
    }
    batch_schema = {
        "type": "object",
        "properties": {"rows": {"type": "array", "items": row_obj_schema}},
        "required": ["rows"], "additionalProperties": False,
    }
    sys_prompt = (
        f"Extract rows for array '{field_name}' from consecutive table rows.\n"
        f"Record: {schema.record_description}\n"
        + "\n".join(notes(item_nodes))
        + f'\nReturn one object in "rows" for EVERY input row [R<index>] in exact order with its exact "{index_key}". '
        "Never skip, merge, or deduplicate identical rows. Return null for blank/unsupported fields."
    )
    fields_counter = counters["fields"]
    est_per_row = max(48, 18 * max(1, len(leaves)))
    target_output = min(8192, max(2048, fields_counter.context_tokens // 4))
    max_rows_cap = max(1, min(40, target_output // est_per_row))

    def render(batch):
        grp_analysis = group_analyses[row_group[batch[0].index]]
        grp_header_line = " | ".join(f"C{c}: {hdr}" for c, hdr in enumerate(grp_analysis.headers))
        return (f"### TABLE HEADERS\n{grp_header_line}\n\n### ROWS\n"
                + "\n".join(_format_row_line(r, grp_analysis.columns) for r in batch))

    def fits(batch):
        u = render(batch)
        c = fields_counter.request_tokens(sys_prompt, u, batch_schema)
        return c + len(batch) * est_per_row <= fields_counter.context_tokens

    items_out = []
    links_out = []
    segments_out = {}
    texts = {p.id: p.text for p in evidence.passages}
    passages_by_id = {p.id: p for p in evidence.passages}

    schema_prop_names = set(base_row_schema["properties"])
    schema_req_names = tuple(base_row_schema.get("required") or ())

    def _validate_sub_rows(batch, rows_out):
        if not isinstance(rows_out, list) or len(rows_out) != len(batch):
            return False, None, []
        cleaned_rows = []
        val_issues = []
        all_ok = True
        for row_obj, item in zip(batch, rows_out, strict=True):
            if not isinstance(item, dict) or item.get(index_key) != row_obj.index:
                return False, None, []
            if any(k not in item for k in schema_req_names):
                return False, None, []
            if schema_prop_names and not any(k in item for k in schema_prop_names):
                return False, None, []
            cleaned, row_issues = _validate_row_fields(item, item_nodes, 0)
            cleaned_rows.append(cleaned)
            if row_issues:
                all_ok = False
                val_issues.extend(row_issues)
        return all_ok, cleaned_rows, val_issues

    class _PartialRowBatchTimeout(TimeoutError):
        def __init__(self, pairs, calls_acc=(), issues_acc=(), message="Cooperative deadline reached during row-block split."):
            super().__init__(message)
            self.pairs = list(pairs)
            self.calls = list(calls_acc)
            self.issues = list(issues_acc)

    class _SubBatchError(Exception):
        def __init__(self, exc: BaseException, calls_acc=(), issues_acc=()):
            super().__init__(str(exc))
            self.exc = exc
            self.calls = list(calls_acc)
            self.issues = list(issues_acc)

    def run_sub(batch, depth=0):
        user = render(batch)
        counted = fields_counter.request_tokens(sys_prompt, user, batch_schema)
        avail = fields_counter.context_tokens - counted
        if avail < 128:
            raise _SubBatchError(ValueError("row-block batch exceeds served context"))
        is_cached = (
            scheduler is not None
            and scheduler.is_cached(
                stage_chat_fields, stage="record", record=0,
                system=sys_prompt, user=user, schema=batch_schema, max_tokens=avail,
            )
        )
        if not is_cached and stop_requested(should_stop):
            raise TimeoutError("Cooperative deadline reached during row-block extraction.")
        from kei_exp.kie.extract.scheduler import estimate_inflight_tokens, scheduling_hint
        group_idx = row_group[batch[0].index] if batch else 0
        est_tokens = estimate_inflight_tokens(counted, min(avail, max(256, len(batch) * est_per_row)))
        with scheduling_hint(group_idx=group_idx, est_tokens=est_tokens):
            ans, attempts = complete(
                chat, stage="record", record=0, system=sys_prompt, user=user, schema=batch_schema,
                counter=fields_counter, max_tokens=avail, minimum_reply_tokens=min(avail, max(256, len(batch) * est_per_row)),
                require_object=True, page=batch[0].parts[0].passage.page,
            )
        if (attempts and len(attempts) == 1 and not attempts[0].ok
                and attempts[0].error == "cooperative deadline reached"):
            raise TimeoutError("Cooperative deadline reached during row-block extraction.")
        local_calls = list(attempts)
        rows_out = ans.get("rows") if attempts[-1].ok and isinstance(ans, dict) else None
        valid, cleaned_rows, val_issues = _validate_sub_rows(batch, rows_out)
        if not valid:
            if len(batch) > 1 and depth < 6 and not stop_requested(should_stop):
                mid = len(batch) // 2
                split_waiting = False
                left_res = right_res = None
                left_err: BaseException | None = None
                right_err: BaseException | None = None
                try:
                    left_res = run_sub(batch[:mid], depth + 1)
                except NeedsCall:
                    split_waiting = True
                except _PartialRowBatchTimeout as err:
                    left_err = err
                except TimeoutError as err:
                    left_err = _PartialRowBatchTimeout([], [], [], str(err))
                except _SubBatchError as err:
                    left_err = err
                except Exception as err:
                    left_err = _SubBatchError(err)

                run_right = needs_call_mode or (left_err is None and not split_waiting)
                if not needs_call_mode and left_err is not None:
                    run_right = False
                elif needs_call_mode and isinstance(left_err, _PartialRowBatchTimeout):
                    # Replay already-completed right half if cached, otherwise do not admit uncached work after timeout.
                    run_right = scheduler is not None and scheduler.has_cached_results

                if run_right:
                    try:
                        right_res = run_sub(batch[mid:], depth + 1)
                    except NeedsCall:
                        split_waiting = True
                    except _PartialRowBatchTimeout as err:
                        right_err = err
                    except TimeoutError as err:
                        right_err = _PartialRowBatchTimeout([], [], [], str(err))
                    except _SubBatchError as err:
                        right_err = err
                    except Exception as err:
                        right_err = _SubBatchError(err)

                if split_waiting:
                    raise NeedsCall()

                left_calls = (
                    left_res[1] if left_res is not None
                    else (left_err.calls if isinstance(left_err, (_PartialRowBatchTimeout, _SubBatchError)) else [])
                )
                left_issues = (
                    left_res[2] if left_res is not None
                    else (left_err.issues if isinstance(left_err, (_PartialRowBatchTimeout, _SubBatchError)) else [])
                )
                right_calls = (
                    right_res[1] if right_res is not None
                    else (right_err.calls if isinstance(right_err, (_PartialRowBatchTimeout, _SubBatchError)) else [])
                )
                right_issues = (
                    right_res[2] if right_res is not None
                    else (right_err.issues if isinstance(right_err, (_PartialRowBatchTimeout, _SubBatchError)) else [])
                )

                if left_err is None and right_err is None:
                    recovered_parent = [replace(c, recovered=True) if not c.ok else c for c in local_calls]
                    return (
                        [*left_res[0], *right_res[0]],
                        [*recovered_parent, *left_calls, *right_calls],
                        [*left_issues, *right_issues],
                    )

                all_calls = [*local_calls, *left_calls, *right_calls]
                all_issues = [*left_issues, *right_issues]
                if isinstance(left_err, _PartialRowBatchTimeout) or isinstance(right_err, _PartialRowBatchTimeout):
                    partial_pairs: list = []
                    if left_res is not None:
                        partial_pairs.extend(left_res[0])
                        if isinstance(right_err, _PartialRowBatchTimeout):
                            partial_pairs.extend(right_err.pairs)
                    elif isinstance(left_err, _PartialRowBatchTimeout):
                        partial_pairs.extend(left_err.pairs)
                    raise _PartialRowBatchTimeout(partial_pairs, all_calls, all_issues)
                root_exc = (
                    left_err.exc if isinstance(left_err, _SubBatchError)
                    else left_err if left_err is not None
                    else right_err.exc if isinstance(right_err, _SubBatchError)
                    else right_err
                )
                raise _SubBatchError(root_exc, all_calls, all_issues)

            if cleaned_rows is not None and len(batch) == 1 and any(v is not None for v in cleaned_rows[0].values()):
                return list(zip(batch, cleaned_rows, strict=True)), local_calls, list(val_issues)
            if len(batch) > 1 and depth < 6 and stop_requested(should_stop):
                raise _PartialRowBatchTimeout(
                    [], local_calls, [], "Cooperative deadline reached before row-block split."
                )
            raise _SubBatchError(ValueError("row-block table extraction failed"), local_calls, [])
        return list(zip(batch, cleaned_rows, strict=True)), local_calls, []

    def _emit_sub_pairs(sub_pairs):
        for logical_row, conformed in sub_pairs:
            idx = len(items_out)
            col_map = group_col_maps[row_group[logical_row.index]]
            items_out.append(conformed)
            segments_out[("records", 0, field_name, idx)] = {part.passage.id for part in logical_row.parts}
            cell_segment = {id(c): part.passage.id for part in logical_row.parts for c in part.cells}
            for path, node, val, _ in _walk_conformed_leaves(conformed, item_nodes):
                field_path = tuple(step for step in path if isinstance(step, str))
                policy = evidence_policy(item_nodes, field_path)
                alts = []
                match = _match_leaf_in_row(
                    val, node, field_path, logical_row, cell_segment, col_map, texts,
                    policy=policy, alternatives_out=alts,
                )
                if node.type == "verbatim-string" and policy == "quoted" and node.allowed_values is None:
                    if match is None or match[1] != "literal":
                        _clear_record_path(conformed, path)
                        issues.append(Issue(
                            "ungrounded_verbatim",
                            f"Unmatched verbatim-string value at {field_name}[{idx}].{'.'.join(str(p) for p in path)}",
                            0,
                        ))
                        continue
                if match is None:
                    continue
                spans, support = match
                is_verbatim = support == "literal"
                seg_order = {pid: pos_i for pos_i, pid in enumerate(p_obj.id for p_obj in evidence.passages)}
                raw_spans = sorted(
                    (s for s in spans if s.start < s.end),
                    key=lambda s: (seg_order.get(s.segment_id, len(seg_order)), s.start, s.end),
                )
                ordered_spans = []
                for s in raw_spans:
                    if ordered_spans and ordered_spans[-1].segment_id == s.segment_id and s.start < ordered_spans[-1].end:
                        continue
                    ordered_spans.append(s)
                if not ordered_spans:
                    continue
                first_span = ordered_spans[0]
                p = passages_by_id[first_span.segment_id]
                cells = [c for c in p.table.cells if c.bbox_pt is not None
                         and all(s.segment_id == p.id and c.start <= s.start < s.end <= c.end for s in ordered_spans)] if p.table else []
                cell = cells[0] if len(cells) == 1 else None
                # packages/extraction/src/kei-evidence.ts:68 forbids location.spans.length > 1 when
                # !verbatim, cell is set, or precision == "input". Under those conditions omit any truncated
                # Link here so `article.ground_records` performs full verification across all contexts.
                multi_span = len(ordered_spans) > 1 or len({s.segment_id for s in ordered_spans}) > 1
                if multi_span and (not is_verbatim or cell is not None or p.precision == "input"):
                    continue
                measured = cell is not None and cell.bbox_pt is not None
                raw_loc = "\n".join(texts[s.segment_id][s.start:s.end] for s in ordered_spans)
                location = None
                if (measured or p.precision == "segment") and raw_loc:
                    location = {
                        "spans": [{"segment": s.segment_id, "start": s.start, "end": s.end} for s in ordered_spans],
                        "raw": raw_loc,
                    }
                    valid_alts = []
                    for alt in alts:
                        alt_sorted = sorted(
                            (s for s in alt if s.start < s.end),
                            key=lambda s: (seg_order.get(s.segment_id, len(seg_order)), s.start, s.end),
                        )
                        alt_clean = []
                        for s in alt_sorted:
                            if alt_clean and alt_clean[-1].segment_id == s.segment_id and s.start < alt_clean[-1].end:
                                continue
                            alt_clean.append(s)
                        if alt_clean:
                            valid_alts.append(
                                [{"segment": s.segment_id, "start": s.start, "end": s.end} for s in alt_clean]
                            )
                    if valid_alts:
                        location["alternatives"] = valid_alts
                links_out.append(Link(
                    ("records", 0, field_name, idx, *path),
                    p.id, p.page, cell.bbox_pt if measured else p.bbox_pt, is_verbatim, "model",
                    cell=cell.cell_id if measured else None,
                    precision="cell" if measured else p.precision,
                    location=location,
                ))

    # Pre-plan all row-block batches upfront in canonical logical_rows order.
    planned_batches: list[tuple[int, list]] = []
    pos = 0
    while pos < len(logical_rows):
        curr_grp = row_group[logical_rows[pos].index]
        grp_end = pos + 1
        while grp_end < len(logical_rows) and row_group[logical_rows[grp_end].index] == curr_grp and (grp_end - pos) < max_rows_cap:
            grp_end += 1
        end = discovery._longest(pos, grp_end, lambda hi, start=pos: fits(logical_rows[start:hi]))
        if end == pos:
            end = pos + 1
        planned_batches.append((len(planned_batches), logical_rows[pos:end]))
        pos = end

    batch_results: dict[int, tuple[list, list[Call], list[Issue]]] = {}
    batch_timeouts: dict[int, _PartialRowBatchTimeout] = {}
    batch_errors: dict[int, _SubBatchError] = {}
    batch_waiting = False
    for batch_idx, batch in planned_batches:
        try:
            batch_results[batch_idx] = run_sub(batch)
        except NeedsCall:
            batch_waiting = True
        except _PartialRowBatchTimeout as partial_err:
            batch_timeouts[batch_idx] = partial_err
            if not needs_call_mode:
                break
        except TimeoutError as timeout_err:
            batch_timeouts[batch_idx] = _PartialRowBatchTimeout([], [], [], str(timeout_err))
            if not needs_call_mode:
                break
        except _SubBatchError as sub_err:
            batch_errors[batch_idx] = sub_err
            if not needs_call_mode:
                break

    if batch_waiting:
        raise NeedsCall()

    if batch_errors:
        for batch_idx in range(len(planned_batches)):
            if batch_idx in batch_results:
                _, b_calls, b_issues = batch_results[batch_idx]
                calls.extend(b_calls)
                issues.extend(b_issues)
            elif batch_idx in batch_timeouts:
                t_err = batch_timeouts[batch_idx]
                calls.extend(t_err.calls)
                issues.extend(t_err.issues)
            elif batch_idx in batch_errors:
                e_err = batch_errors[batch_idx]
                calls.extend(e_err.calls)
                issues.extend(e_err.issues)
        raise batch_errors[min(batch_errors)].exc

    contiguous_end = 0
    while contiguous_end < len(planned_batches) and contiguous_end in batch_results:
        contiguous_end += 1

    for batch_idx in range(contiguous_end):
        sub_pairs, b_calls, b_issues = batch_results[batch_idx]
        calls.extend(b_calls)
        issues.extend(b_issues)
        _emit_sub_pairs(sorted(sub_pairs, key=lambda pair: pair[0].index))

    if contiguous_end < len(planned_batches):
        for batch_idx in range(contiguous_end, len(planned_batches)):
            if batch_idx == contiguous_end and batch_idx in batch_timeouts:
                t_err = batch_timeouts[batch_idx]
                calls.extend(t_err.calls)
                issues.extend(t_err.issues)
                if t_err.pairs:
                    _emit_sub_pairs(sorted(t_err.pairs, key=lambda pair: pair[0].index))
            elif batch_idx in batch_results:
                _, b_calls, b_issues = batch_results[batch_idx]
                calls.extend(b_calls)
                issues.extend(b_issues)
            elif batch_idx in batch_timeouts:
                t_err = batch_timeouts[batch_idx]
                calls.extend(t_err.calls)
                issues.extend(t_err.issues)
        if items_out:
            issues.append(Issue(
                "table_unread",
                f"Table '{field_name}' stopped after {len(items_out)}/{len(logical_rows)} rows.",
                0,
            ))
            issues.append(Issue(
                "deadline_partial",
                f"Cooperative deadline reached after {len(items_out)}/{len(logical_rows)} table rows.",
                0,
            ))
            return items_out, links_out, segments_out
        first_to = batch_timeouts.get(min(batch_timeouts)) if batch_timeouts else None
        raise TimeoutError(str(first_to) if first_to else "Cooperative deadline reached before row-block batch.")

    return items_out, links_out, segments_out
