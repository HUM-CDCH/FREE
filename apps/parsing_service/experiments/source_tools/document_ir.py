"""Export the parser's verified page files as a document addressed by canonical segment ID."""
import re
from datetime import date

from kei_exp.kie.extract.contexts import FURNITURE, HEADINGS
from kei_exp.kie.extract.locate import normalise
from kei_exp.kie.extract.source_tools import SourceTools
from kei_exp.kie.passages import project
from kei_exp.pagefile import load_result, segment_id


# These lexical hints only route later inspection. No tag changes a value or suppresses a source block.
DECIMAL = r"[0-9]+(?:[.,][0-9]+)?"
PRINTED = re.compile(
    rf"(?<!\w)(?:(?P<date>[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}})"
    rf"|(?P<price>(?:[\u20ac$\u00a3]|(?:EUR|USD|GBP)\s+)\s*{DECIMAL}|{DECIMAL}\s*(?:EUR|USD|GBP|[\u20ac$\u00a3]))"
    rf"|(?P<measurement>{DECIMAL}(?:\s*[\u00d7x]\s*{DECIMAL})*\s*(?:mm|cm|km|m|mg|kg|g|ml|mL|L)))(?!\w)"
)


def pre_tags(text):
    tags = []
    for match in PRINTED.finditer(text):
        if match.lastgroup == "date":
            try:
                date.fromisoformat(match.group())
            except ValueError:
                continue
        tags.append({"type": match.lastgroup, "start": match.start(), "end": match.end()})
    return tags


def continuation_hints(tools, blocks):
    """A printed hyphen at a page break is a navigation hint. It never joins the stored text."""
    previous = None
    for i, current in enumerate(tools.passages):
        if i in tools.breaks:
            previous = None
        if current.id in tools.furniture:
            continue
        if (previous is not None and current.page == previous.page + 1 and
                current.label.lower() in {"text", "paragraph"} and previous.label.lower() in {"text", "paragraph"} and
                current.precision == previous.precision == "segment" and
                previous.text.rstrip().endswith(("-", "\u00ad")) and current.text.lstrip()[:1].islower()):
            blocks[current.id]["possible_continuation_of"] = previous.id
        previous = current


def document_ir(run):
    loaded = load_result(run / "result", require_complete=True)
    evidence = project(run, loaded)
    tools = SourceTools(evidence)
    blocks, tables = {}, {}
    cursor = 0
    for number, page in sorted(loaded.pages.items()):
        for i, segment in enumerate(page.segments):
            key = segment_id(number, i)
            end = cursor + len(segment.text)
            blocks[key] = {"raw_text": segment.text, "norm_text": normalise(segment.text).text,
                           "type": segment.label, "page": number, "bbox_pt": segment.bbox_pt,
                           "extent": segment.extent, "unit": segment.unit, "crop": segment.crop,
                           "char_interval": [cursor, end], "status": segment.status,
                           "artifact": key in tools.furniture or segment.label in FURNITURE,
                           "pre_tags": pre_tags(segment.text) if segment.status == "ok" else []}
            if segment.boxes_pt:
                blocks[key]["boxes_pt"] = segment.boxes_pt
            cursor = end + 1
            if segment.table is not None or segment.label.lower() == "table":
                table = segment.table.model_dump(mode="json") if segment.table is not None else {}
                tables[key] = {**table, "html": segment.html}
    continuation_hints(tools, blocks)
    children, offset = [], 0
    while offset is not None:
        chunk = tools.outline(offset)
        for entry in chunk["entries"]:
            if entry["section"] == entry["segment"]:
                title = blocks[entry["section"]]["raw_text"] if entry["label"] in HEADINGS else None
                children.append({"id": entry["section"], "title": title,
                                 "end": entry["lastSegment"], "first_page": entry["firstPage"],
                                 "last_page": entry["lastPage"]})
        offset = chunk["nextCursor"]
    return {"version": 1, "run": evidence.run_id, "generation": evidence.generation, "digest": evidence.digest,
            "pages": evidence.page_count, "blocks": blocks, "tree": {"children": children}, "tables": tables,
            "order_issues": list(evidence.order_issues)}
