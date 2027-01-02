"""Synthetic PDF layouts, independently specified logical records and scripted page readings."""

import io
import json
from collections import defaultdict
from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path

from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, StreamObject

from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.vision import ModelReply


@dataclass
class Case:
    pdf: bytes
    schema: Schema
    records: list[dict]
    pages: int
    # (gold record ordinal or None for document, *field path) -> [(page, PDF-point rectangle)]
    locations: dict = field(default_factory=lambda: defaultdict(list))
    document: dict = field(default_factory=dict)
    conflicts: dict = field(default_factory=dict)
    replies: list[tuple[tuple[int, ...], str, ModelReply]] = field(default_factory=list)
    unread: tuple[int, ...] = ()
    window_size: int = 1


def envelope(records, refs, document=None, cursor=None, *, continues=False):
    data = {"records": records}
    if document is not None:
        data["document"] = document
    return ModelReply(json.dumps({"data": data, "refs": refs, "more": cursor is not None, "cursor": cursor,
                                  "continues_prev": continues}), "stop")


def _pdf(pages, size):
    """Fixed-pitch ASCII tables. Layout defines gold geometry before PDFium sees the document."""
    writer = PdfWriter()
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"),
                             NameObject("/BaseFont"): NameObject("/Courier")})
    height = max(220, (max(map(len, pages)) + 3) * (size + 3))
    for lines in pages:
        page = writer.add_blank_page(width=470, height=height)
        fonts = DictionaryObject({NameObject("/F"): font})
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): fonts})
        content = StreamObject()
        content.set_data("".join(
            f"BT /F {size} Tf 16 {height - (i + 2) * (size + 3)} Td ({line}) Tj ET\n"
            for i, line in enumerate(lines)
        ).encode("ascii"))
        page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def row(key, title, year, *samples):
    data = {"record_id": key, "title": title, "year": year}
    if samples:
        data["observations"] = [{"sample_id": sample, "counts": values} for sample, values in samples]
    return data


def table(records, pages, *, editions=(), dense=False, continued=(), header="Record ID    Title              Year     "):
    """Pages contain (gold owner, printed fragment). A fragment can be incomplete or contradict another."""
    fields = [
        {"id": "key", "name": "record_id", "type": "string", "recordIdentity": True},
        {"id": "name", "name": "title", "type": "string"},
        {"id": "date", "name": "year", "type": "integer"},
    ]
    nested = any("observations" in rec for rec in records)
    if nested:
        fields.append({"id": "obs", "name": "observations", "type": "array", "children": [
            {"id": "sample", "name": "sample_id", "type": "string"},
            {"id": "counts", "name": "counts", "type": "array", "itemType": "integer"},
        ]})
    if editions:
        fields.extend({"id": key, "name": key, "type": kind, "valueSource": "document"}
                      for key, kind in [("collection", "string"), ("edition", "integer")])
    schema = Schema(recordScope="records", schemaNodes=fields, recordDescription=(
        "One inventory record per data row, including rows without a record ID. Blank cells are null. "
        "Repeated IDs identify fragments of one record, ignoring case. Headers are not records."
    ))
    case = Case(b"", schema, records, len(pages))
    size = 7 if dense else 11
    rendered = []
    for page, fragments in enumerate(pages, 1):
        lines = []
        rendered.append(lines)
        doc = None
        doc_refs = []
        if editions:
            doc = {"collection": "Minerals", "edition": editions[page - 1]}
            lines.append(f"Collection: Minerals   Edition: {doc['edition']}")
            doc_refs = [["document." + field, page, 1, 1] for field in doc]
            case.document = {"collection": "Minerals", "edition": None}
        if page in continued:
            lines.append("Previous entry continued below")
        lines.append(header + ("Sample    Counts" if nested else ""))

        def mark(owner, path, start, value, line):
            x = 16 + start * .6 * size
            y = (line + 1) * (size + 3)
            box = (x, y - size, x + len(str(value)) * .6 * size, y + size * .2)
            case.locations[owner, *path].append((page, box))

        for owner, fragment in fragments:
            columns = [(start, (key,), fragment[key]) for start, key in [(0, "record_id"), (13, "title"), (32, "year")]]
            if nested:
                [sample] = fragment["observations"]
                samples = records[owner]["observations"]
                # Identical samples are separate occurrences in print order.
                index = next((i for i, item in enumerate(samples) if item == sample
                              and (owner, "observations", i, "sample_id") not in case.locations), None)
                if index is None:
                    raise ValueError("printed sample lacks a matching gold occurrence")
                prefix = ("observations", index)
                columns.append((41, (*prefix, "sample_id"), sample["sample_id"]))
                columns.extend((51 + 4 * j, (*prefix, "counts", j), value) for j, value in enumerate(sample["counts"]))
            text = ""
            for start, path, value in columns:
                if value is not None:
                    text = text.ljust(start) + str(value)
                    mark(owner, path, start, value, len(lines) + 1)
            lines.append(text)
        if doc:
            for key, value in doc.items():
                mark(None, (key,), lines[0].index(str(value)), value, 1)
        for start in range(0, max(1, len(fragments)), 32):
            rows = [r for _, r in fragments[start:start + 32]]
            line = start + 2 + bool(editions) + (page in continued)
            refs = [[f"records[{i}]", page, line + i, line + i] for i in range(len(rows))]
            cursor = rows[-1]["record_id"] if start + 32 < len(fragments) else None
            reply = envelope(rows, refs + doc_refs, doc, cursor, continues=not start and page in continued)
            case.replies.append(((page,), "continue" if start else "extract", reply))
    case.pdf = _pdf(rendered, size)
    return case


def core():
    # Identical titles belong to different rows. Unnumbered rows remain distinct.
    rows = [row("K1", "Amber", 1910), row(None, "Amber", 1911), row("K2", "Amber", 1912),
            row(None, "Quartz", 1912)]
    yield table(rows, [[(0, row("K1", "Amber", None)), (1, rows[1])],
                       [(2, rows[2]), (3, rows[3]), (0, row("K1", None, 1910))]])
    # Case variants refer to one ID. Punctuation is significant.
    rows = [row("A-01", "Lapis", 1924), row("A01", "Lapis", 1916)]
    yield table(rows, [[(0, row("A-01", "Lapis", None)), (1, rows[1])], [(0, row("a-01", None, 1924))]])
    first, second = ("S1", [12, 12]), ("S2", [14, 16])
    yield table([row("N7", "Jade", 1904, first, second)],
                [[(0, row("N7", "Jade", 1904, first))], [(0, row("N7", None, None, second))]])
    case = table([row("P9", "Mica", None)],
                 [[(0, row("P9", "Mica", 1901))], [(0, row("P9", "Mica", 1902))]])
    case.conflicts[0, "date"] = [(1901, 1), (1902, 2)]
    yield case
    empty = table([], [[], []], editions=(3, 4))
    empty.conflicts[None, "edition"] = [(3, 1), (4, 2)]
    yield empty


def fragments():
    # One page break is marked as a continuation. The other starts a new unnumbered row.
    rows = [row("P1", "Calcite", 1923), row("P2", "Mica", 1924), row(None, "Zinc", 1925)]
    yield table(rows, [[(0, row("P1", "Calcite", None))],
                       [(0, row(None, None, 1923)), (1, rows[1])],
                       [(2, rows[2])]], continued=(2,))


def dense():
    rows = [row(f"D{i:03}", f"Specimen{i:03}", 1800 + i) for i in range(128)]
    yield table(rows, [list(enumerate(rows))], dense=True)


def numeric():
    # The same digits can identify one row and occur as another row's data.
    rows = [row(str(i + 1), f"Specimen{i:03}", 1 + i % 12) for i in range(128)]
    yield table(rows, [list(enumerate(rows))], dense=True, header="Inv. no.     Description        Dated")


def partial():
    case = next(core())
    case.unread = (2,)
    case.replies[-1] = ((2,), "extract", ModelReply("", error="synthetic interruption"))
    yield case


def reference():
    """Only these committed synthetic Catalog inputs may enter the benchmark, including live mode."""
    base = Path(__file__).resolve().parents[2] / "tests/fixtures/durable-replay"
    pins = json.loads((base / "inputs.json").read_bytes())["cases"]
    for name, pages, version in (("catalog-cross-page", 4, 5), ("scan", 3, 6)):
        root = base / name

        def read(file):
            data = (root / file).read_bytes()
            if sha256(data).hexdigest() != pins[name]["sha256"][file]:
                raise ValueError("fixture pin mismatch")
            return data

        truth = json.loads(read("truth.json"))
        case = Case(read("source.pdf"), Schema.model_validate_json(read("schema.json")), truth["items"],
                    pages, document=truth["metadata"], window_size=4)
        owners = {r["record_id"]: i for i, r in enumerate(case.records)}
        for mark in truth["annotations"]:
            owner = owners[mark["record_id"]] if mark["record_id"] is not None else None
            case.locations[owner, *mark["path"]].append((mark["page"], tuple(mark["bbox_pt"])))
        refs = []
        for (owner, *path), marks in case.locations.items():
            field = "document" if owner is None else f"records[{owner}]"
            field += "".join(f"[{k}]" if isinstance(k, int) else "." + k for k in path)
            refs.append([field, marks[0][0]])
        case.replies.append((tuple(range(1, case.pages + 1)), "extract", envelope(case.records, refs, case.document)))
        export = json.loads((root / "reference" / f"v{version}.json").read_bytes())
        yield case, export["records"], export["document"]
