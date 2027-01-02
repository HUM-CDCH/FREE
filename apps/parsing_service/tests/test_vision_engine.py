"""Offline unit tests for the slim `M` vision-first engine (`prompt`, `reply`, `engine`)."""

from __future__ import annotations

import ast
import io
import json
from decimal import Decimal
from pathlib import Path

from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, StreamObject

from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.vision import (
    CallSpec,
    ModelReply,
    VisionOptions,
    ground_document,
    index_pdf,
    parse_model_reply,
    printed_matches,
    run_vision,
)


def _pdf_escape(text: str) -> bytes:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)").encode("latin-1")


def _make_multipage_pdf(pages_lines: list[list[str]]) -> bytes:
    writer = PdfWriter()
    for lines in pages_lines:
        page = writer.add_blank_page(width=400, height=300)
        font = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }
        )
        font_ref = writer._add_object(font)
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})})
        cmds: list[bytes] = []
        y = 260
        for line in lines:
            cmds.append(b"BT /F1 12 Tf 40 %d Td (%s) Tj ET\n" % (y, _pdf_escape(line)))
            y -= 24
        content = StreamObject()
        content._data = b"".join(cmds)
        page[NameObject("/Contents")] = writer._add_object(content)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def test_zero_relative_imports_all_vision_modules() -> None:
    vision_dir = Path(__file__).resolve().parents[1] / "src" / "kei_exp" / "kie" / "vision"
    for path in sorted(vision_dir.glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                assert node.level == 0, f"Relative import forbidden in {path.name}"


def test_printed_matches_mirrors_desktop_citations() -> None:
    assert printed_matches("2026-03-08", "08 marzo 2026", field_type="date")
    assert printed_matches("2026-03-08", "March 8, 2026", field_type="date")
    assert printed_matches("2026-03-08", "2026-03-08", field_type="date")
    assert not printed_matches("2026-03-08", "03/08/2026", field_type="date")
    assert printed_matches("0400-05-01", "1 maggio 0400", field_type="date")
    assert printed_matches("0400-05-01", "May 01, 0400", field_type="date")
    assert not printed_matches("0400-05-01", "May 1, 400", field_type="date")
    assert not printed_matches("0400-05-01", "May 1, 0400\n", field_type="date")
    assert not printed_matches("2026-09-01", "\u017feptember 1, 2026", field_type="date")
    assert printed_matches(Decimal("42.50"), "42,50")
    assert not printed_matches(Decimal("1234.50"), "1.234,50")  # thousands separator -> supporting
    assert not printed_matches(Decimal("42.50"), "$42.50")       # currency symbol -> supporting
    assert printed_matches("Acme Corp", "  acme\u00ad   corp ")
    assert printed_matches(True, "TRUE")
    assert not printed_matches(True, "Yes")


def test_full_month_dates_ground_like_desktop_even_without_a_comma() -> None:
    for printed in ("May 1 0400", "01 maggio 0400", "May 1, 0400", "0400-05-01"):
        doc = index_pdf(_make_multipage_pdf([["Issued: " + printed]]), ocr_words=False)
        link, = ground_document(doc, {"issued": "0400-05-01"}, [["issued", 1, 1, 1]],
                                field_types={("issued",): "date"})
        assert link.boxes_pt and link.text == printed and link.support == "literal"


def test_reply_parser_decimal_and_truncated_salvage() -> None:
    env = parse_model_reply('{"data": {"total": 12.30, "n": 2}, "refs": [["total", 1, 1, 1]]}')
    assert env.ok and isinstance(env.data["total"], Decimal) and env.data["total"] == Decimal("12.30")

    truncated = '{"data": {"records": [{"id": "A", "amt": 10.50}, {"id": "B", "amt": 20'
    salvaged = parse_model_reply(truncated, expected_root="object", finish="length")
    assert salvaged.ok and salvaged.salvaged and salvaged.more
    assert salvaged.data == {"records": [{"id": "A", "amt": Decimal("10.50")}]}


def test_inherited_list_and_document_citations_survive_projection_and_determine_the_catalog_scope():
    from kei_exp.kie.vision.reply import continuation_digest, parse_refs, reference_positions

    doc = index_pdf(_make_multipage_pdf([["Note", "City"], ["City", "City", "Book"]]), ocr_words=False)
    schema = Schema(recordDescription="Places", recordScope="records", schemaNodes=[
        {"id": "p", "name": "places", "type": "array", "children": [
            {"id": "name", "name": "city.name", "type": "string"},
        ]},
        {"id": "n", "name": "note", "type": "string"},
        {"id": "t", "name": "title", "type": "string", "valueSource": "document"},
    ])
    row = {"places": [{"city.name": "City"}], "note": None}
    data = {"records": [row], "document": {"title": "Book"}}
    key = 'records[0].places[0]["city.name"]'
    base = [["records", 2, 2], ["document", 2, 3]]
    redundant = [*base, ["records[0]", 2], ["records[0].places", 2], [key, 2], ["document.title", 2]]
    limits = {1: 2, 2: 3}

    def read(refs):
        text = json.dumps({"data": data, "refs": refs})
        mark = continuation_digest(parse_model_reply(text), limits, catalog=True)
        done = run_vision(doc, schema, lambda _: ModelReply(text))
        return mark, done

    mark, done = read(base)
    assert done.record_scopes == {0: {"page": 2, "line": 2, "row": 0}}
    assert [(link["page"], link["text"]) for link in done.links] == [(2, "Book"), (2, "City")]
    assert done.links[1]["boxes_pt"][0][1] > 45
    same, copy = read(redundant)
    assert (same, copy.record_scopes, copy.links) == (mark, done.record_scopes, done.links)
    assert reference_positions(row, parse_refs(redundant, 2), "records[0]") == {key: (2, (2, 2))}

    other, distinct = read([*base, [key, 1]])
    assert other != mark and distinct.record_scopes[0]["page"] == 1
    assert distinct.links[1]["page"] == 1 and distinct.links[1]["text"] == "City"
    precise, earlier = read([*base, [key, 2, 1]])
    assert precise != mark and earlier.record_scopes[0]["line"] == 1
    assert earlier.links[1]["boxes_pt"][0][1] < 45


def test_only_the_budget_check_splits_a_logical_window():
    schema = Schema.model_validate({
        "recordDescription": "Inventory", "recordScope": "records",
        "schemaNodes": [{"id": "code", "name": "code", "type": "string"}],
    })
    doc = index_pdf(_make_multipage_pdf([["Header"]] * 5), ocr_words=False)
    planned, sent = [], []

    def check(spec):
        planned.append(spec.pages)
        return len(spec.pages) <= 2

    def complete(spec):
        sent.append(spec.pages)
        return ModelReply('{"data":{"records":[]}}')

    for context in (8192, 32768):
        planned.clear()
        sent.clear()
        done = run_vision(doc, schema, complete, VisionOptions(context_tokens=context), budget_check=check)
        assert planned == [(1, 2, 3, 4), (1, 2), (3, 4), (5,)]
        assert sent == [(1, 2), (3, 4), (5,)]
        assert done.completeness["processing"]


def test_article_cross_window_disagreement_and_support_classification() -> None:
    pdf = _make_multipage_pdf(
        [
            ["Vendor: Acme Corp", "Total: $1,234.50", "Date: 08 marzo 2026"],
            ["Vendor: Acme Corp", "Total: $1,299.00", "Date: 08 marzo 2026"],
        ]
    )
    doc = index_pdf(pdf, ocr_words=False)
    schema = Schema.model_validate(
        {
            "recordDescription": "Invoice summary",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_vendor", "name": "vendor", "type": "string"},
                {"id": "f_total", "name": "total", "type": "number"},
                {"id": "f_date", "name": "date", "type": "date"},
            ],
        }
    )
    replies = [
        ModelReply(
            text=json.dumps(
                {
                    "data": {"vendor": "Acme Corp", "total": 1234.5, "date": "2026-03-08"},
                    "refs": [["vendor", 1, 1, 1], ["total", 1, 2, 2], ["date", 1, 3, 3]],
                }
            ),
            finish="stop",
        ),
        ModelReply(
            text=json.dumps(
                {
                    "data": {"vendor": "Acme Corp", "total": 1299.0, "date": "2026-03-08"},
                    "refs": [["vendor", 2, 1, 1], ["total", 2, 2, 2], ["date", 2, 3, 3]],
                }
            ),
            finish="stop",
        ),
    ]
    seen_calls: list[CallSpec] = []

    def fake_call(spec: CallSpec) -> ModelReply:
        seen_calls.append(spec)
        return replies[len(seen_calls) - 1]

    done = run_vision(doc, schema, fake_call, VisionOptions(max_pages_per_window=1))
    assert len(seen_calls) == 2
    assert done.record_scopes == {0: "document"}
    assert done.records[0]["vendor"] == "Acme Corp"
    assert done.records[0]["date"] == "2026-03-08"
    # Conflicting value across independent windows becomes null with Value Disagreement.
    assert done.records[0]["total"] is None
    assert len(done.disagreements) == 1
    assert done.disagreements[0]["path"] == ["f_total"]
    assert {tuple(a["segments"]) for a in done.disagreements[0]["alternatives"]} == {("p1",), ("p2",)}
    assert {a["value"] for a in done.disagreements[0]["alternatives"]} == {1234.5, 1299}
    # Formatted number "1,234.50" (not plain) becomes supporting, whereas date "08 marzo 2026" is literal.
    # Disputed null leaf ("total") has its ordinary links pruned in favor of the Value Disagreement.
    date_links = [lk for lk in done.links if lk["path"] == ["records", 0, "date"]]
    total_links = [lk for lk in done.links if lk["path"] == ["records", 0, "total"]]
    assert date_links and all(lk["support"] == "literal" for lk in date_links)
    assert total_links == []
    assert done.completeness["processing"] is True


def test_catalog_identity_merge_document_and_filename_fields() -> None:
    pdf = _make_multipage_pdf(
        [
            ["Batch: B-99", "Code: A1", "Label: Widget One"],
            ["Code: A1", "Qty: 5", "Code: B2", "Label: Widget Two"],
        ]
    )
    doc = index_pdf(pdf, ocr_words=False)
    schema = Schema.model_validate(
        {
            "recordDescription": "Catalog items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_code", "name": "code", "type": "string", "recordIdentity": True},
                {"id": "f_label", "name": "label", "type": "string"},
                {"id": "f_qty", "name": "qty", "type": "integer"},
                {"id": "f_batch", "name": "batch", "type": "string", "valueSource": "document"},
                {"id": "f_file", "name": "filename", "type": "string", "valueSource": "source-filename"},
            ],
        }
    )
    replies = [
        ModelReply(
            text=json.dumps(
                {
                    "data": {
                        "records": [{"code": "A1", "label": "Widget One", "qty": None}],
                        "document": {"batch": "B-99"},
                    },
                    "refs": [["document.batch", 1, 1, 1], ["records[0].code", 1, 2, 2], ["records[0].label", 1, 3, 3]],
                }
            ),
            finish="stop",
        ),
        ModelReply(
            text=json.dumps(
                {
                    "data": {
                        "records": [
                            {"code": "A1", "label": None, "qty": 5},
                            {"code": "B2", "label": "Widget Two", "qty": None},
                        ],
                        "document": {"batch": "B-99"},
                    },
                    "refs": [
                        ["records[0].code", 2, 1, 1],
                        ["records[0].qty", 2, 2, 2],
                        ["records[1].code", 2, 3, 3],
                        ["records[1].label", 2, 4, 4],
                    ],
                }
            ),
            finish="stop",
        ),
    ]
    idx = 0

    def fake_call(_spec: CallSpec) -> ModelReply:
        nonlocal idx
        out = replies[idx]
        idx += 1
        return out

    done = run_vision(
        doc,
        schema,
        fake_call,
        VisionOptions(max_pages_per_window=1),
        source_name="items.pdf",
    )
    assert idx == 2
    assert len(done.records) == 2
    assert done.records[0]["code"] == "A1" and done.records[0]["label"] == "Widget One" and done.records[0]["qty"] == 5
    assert done.document_values == {"batch": "B-99", "filename": "items.pdf"}
    assert any(lk["path"] == ["document_values", "batch"] for lk in done.links)
    assert done.record_scopes[0] == {"page": 1, "line": 2, "row": 0}
    assert done.record_scopes[1] == {"page": 2, "line": 3, "row": 0}
    assert done.completeness["read_pages"] == list(range(1, doc.num_pages + 1))


def test_truncation_split_and_single_page_continuation() -> None:
    pdf = _make_multipage_pdf([["Item: Alpha"], ["Item: Beta"]])
    doc = index_pdf(pdf, ocr_words=False)
    schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [{"id": "f_item", "name": "item", "type": "string"}],
        }
    )
    calls: list[CallSpec] = []

    def fake_call(spec: CallSpec) -> ModelReply:
        calls.append(spec)
        if len(calls) == 1:
            assert spec.pages == (1, 2)
            return ModelReply(text='{"data": {"records": [{"item": "A', finish="length")
        if spec.pages == (1,) and spec.stage == "extract":
            # Truncated single page with one closed item -> salvage + continuation
            return ModelReply(text='{"data": {"records": [{"item": "Alpha"}, {"item": "cut', finish="length")
        if spec.pages == (1,) and spec.stage == "continue":
            return ModelReply(text='{"data": {"records": []}, "refs": [], "more": false}', finish="stop")
        return ModelReply(
            text='{"data": {"records": [{"item": "Beta"}]}, "refs": [["records[0].item", 2, 1, 1]], "more": false}',
            finish="stop",
        )

    done = run_vision(doc, schema, fake_call, VisionOptions(max_pages_per_window=4))
    assert [c.stage for c in calls] == ["extract", "extract", "continue", "extract"]
    assert [r["item"] for r in done.records] == ["Alpha", "Beta"]
    assert done.completeness["processing"] is True


def test_article_reads_all_pages_and_429_stops_immediately() -> None:
    pdf = _make_multipage_pdf([[f"Page {i} text"] for i in range(1, 5)])
    doc = index_pdf(pdf, ocr_words=False)
    schema = Schema.model_validate(
        {
            "recordDescription": "Doc",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_t", "name": "text", "type": "string"}],
        }
    )
    calls: list[CallSpec] = []

    def read_call(spec: CallSpec) -> ModelReply:
        calls.append(spec)
        return ModelReply(text='{"data": {"text": null}, "refs": []}', finish="stop")

    done = run_vision(doc, schema, read_call, VisionOptions(max_pages_per_window=1))
    assert [c.pages for c in calls] == [(1,), (2,), (3,), (4,)]
    assert done.incomplete_pages == []
    assert done.completeness["processing"] is True

    # HTTP 429 must halt immediately without retry.
    calls_429: list[CallSpec] = []

    def rate_limited_call(spec: CallSpec) -> ModelReply:
        calls_429.append(spec)
        return ModelReply(text="", http_status=429, error="Too Many Requests")

    done_429 = run_vision(doc, schema, rate_limited_call, VisionOptions(max_pages_per_window=1))
    assert len(calls_429) == 1
    assert done_429.completeness["rate_limited"] is True
    assert done_429.completeness["processing"] is False
    assert done_429.incomplete_pages == [1, 2, 3, 4]


def test_engine_review_regressions_arrays_nan_identity_continuations_and_stop() -> None:
    # 1. NaN/Infinity forbidden; strict RFC 8259.
    assert not parse_model_reply('{"data": {"x": NaN}}').ok
    assert not parse_model_reply('{"data": {"x": Infinity}}').ok
    # 2. Date day pattern forbids "010 marzo 2026".
    assert not printed_matches("2026-03-10", "010 marzo 2026", field_type="date")

    # 4. Repeated array items preserved across windows and link indices remapped accurately.
    pdf = _make_multipage_pdf([["Rome", "Paris"], ["Rome", "Oslo"]])
    doc = index_pdf(pdf, ocr_words=False)
    art_schema = Schema.model_validate(
        {
            "recordDescription": "Cities",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_cities", "name": "cities", "type": "array", "itemType": "string"}],
        }
    )
    replies = [
        ModelReply(
            text='{"data": {"cities": ["Rome", "Paris"]}, "refs": [["cities[0]", 1, 1, 1], ["cities[1]", 1, 2, 2]]}',
            finish="stop",
        ),
        ModelReply(
            text='{"data": {"cities": ["Rome", "Oslo"]}, "refs": [["cities[0]", 2, 1, 1], ["cities[1]", 2, 2, 2]]}',
            finish="stop",
        ),
    ]
    idx = 0

    def fake_arr(_spec: CallSpec) -> ModelReply:
        nonlocal idx
        out = replies[idx]
        idx += 1
        return out

    done_arr = run_vision(doc, art_schema, fake_arr, VisionOptions(max_pages_per_window=1))
    assert done_arr.records[0]["cities"] == ["Rome", "Paris", "Rome", "Oslo"]
    by_idx = {lk["path"][-1]: lk for lk in done_arr.links}
    assert by_idx[0]["page"] == 1 and by_idx[1]["page"] == 1
    assert by_idx[2]["page"] == 2 and by_idx[3]["page"] == 2

    # 5. Case variants of a declared identifier merge, keeping the first printed spelling.
    cat_schema = Schema.model_validate(
        {
            "recordDescription": "SKUs",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string", "recordIdentity": True},
                {"id": "f_file", "name": "file", "type": "string", "valueSource": "source-filename"},
            ],
        }
    )
    done_case = run_vision(
        doc,
        cat_schema,
        lambda _s: ModelReply(
            text='{"data": {"records": [{"sku": "A1"}, {"sku": "a1"}]}, "refs": []}',
            finish="stop",
        ),
        VisionOptions(max_pages_per_window=2),
        source_name="skus.pdf",
    )
    assert [r["sku"] for r in done_case.records] == ["A1"]
    assert done_case.disagreements == []

    # 6. Catalog with 0 records preserves document_values & filename.
    done_empty = run_vision(
        doc,
        cat_schema,
        lambda _s: ModelReply(text='{"data": {"records": []}, "refs": []}', finish="stop"),
        VisionOptions(max_pages_per_window=2),
        source_name="empty.pdf",
    )
    assert done_empty.records == []
    assert done_empty.document_values == {"file": "empty.pdf"}

    # 7. Unsatisfied more=true marks window incomplete.
    done_more = run_vision(
        doc,
        cat_schema,
        lambda _s: ModelReply(text='{"data": {"records": [{"sku": "A1"}]}, "refs": [], "more": true}', finish="stop"),
        VisionOptions(max_pages_per_window=2, max_continuations=0),
    )
    assert done_more.completeness["processing"] is False
    assert done_more.incomplete_pages == [1, 2]

    # 8. Cooperative stop does NOT set rate_limited=True; HTTP 429 marks all pages incomplete.
    done_stop = run_vision(
        doc,
        art_schema,
        lambda _s: ModelReply(text="", stopped=True, error="cooperative stop"),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_stop.completeness["stopped"] is True and done_stop.completeness["rate_limited"] is False

    done_429 = run_vision(
        doc,
        art_schema,
        lambda _s: ModelReply(text="", http_status=429, error="limit"),
        VisionOptions(),
    )
    assert done_429.incomplete_pages == [1, 2]
    assert done_429.completeness["rate_limited"] is True

    # 9. Truncated multi-page continuation must NOT re-extract fresh records (no duplicates).
    cont_calls = 0

    def fake_cont(spec: CallSpec) -> ModelReply:
        nonlocal cont_calls
        cont_calls += 1
        if cont_calls == 1:
            return ModelReply(
                text='{"data": {"records": [{"sku": "X"}]}, "refs": [], "more": true, "cursor": "X"}',
                finish="stop",
            )
        return ModelReply(text='{"data": {"records": [{"sku": "cut', finish="length")

    done_cont = run_vision(doc, cat_schema, fake_cont, VisionOptions(max_pages_per_window=2, max_continuations=1))
    assert cont_calls == 2
    assert [r["sku"] for r in done_cont.records] == ["X"]
    assert done_cont.completeness["processing"] is False


def test_round2_regressions_validation_conform_typed_array_refs_continuation_and_cli(tmp_path: Path) -> None:
    from unittest.mock import patch
    from kei_exp.kie.extract import run as extract_run

    pdf = _make_multipage_pdf([["Rome", "Paris", "Total: 10"]])
    doc = index_pdf(pdf, ocr_words=False)
    cat_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_name", "name": "name", "type": "string"},
                {"id": "f_status", "name": "status", "type": "string", "allowedValues": ["Yes", "No"]},
                {"id": "f_total", "name": "total", "type": "number"},
            ],
        }
    )

    # 1. Malformed Catalog replies ({} and non-object records) must fail incomplete.
    for bad_payload in ('{"data": {}}', '{"data": {"records": [42]}}'):
        done_bad = run_vision(doc, cat_schema, lambda _s, p=bad_payload: ModelReply(text=p, finish="stop"))
        assert done_bad.completeness["processing"] is False
        assert done_bad.incomplete_pages == [1]

    # 2. Invalid scalar types / disallowed enum values are stripped via _conform_typed_object, flagged in issues, and incomplete.
    done_typed = run_vision(
        doc,
        cat_schema,
        lambda _s: ModelReply(
            text='{"data": {"records": [{"name": "A", "status": "Maybe", "total": "12 EUR"}]}}',
            finish="stop",
        ),
    )
    assert done_typed.records == [{"name": "A", "status": None, "total": None}]
    assert done_typed.completeness["processing"] is False
    assert len(done_typed.issues) == 2

    # 3. Explicit empty Catalog {"records": []} stays valid & complete.
    done_empty = run_vision(doc, cat_schema, lambda _s: ModelReply(text='{"data": {"records": []}}', finish="stop"))
    assert done_empty.records == []
    assert done_empty.completeness["processing"] is True

    # 4. Article array conformance ["", "Rome", "Paris"] remaps surviving refs cleanly to indices 0 and 1.
    art_schema = Schema.model_validate(
        {
            "recordDescription": "Cities",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_cities", "name": "cities", "type": "array", "itemType": "string"},
                {"id": "f_total", "name": "total", "type": "number"},
            ],
        }
    )
    done_arr = run_vision(
        doc,
        art_schema,
        lambda _s: ModelReply(
            text=json.dumps(
                {
                    "data": {"cities": ["", "Rome", "Paris"], "total": 10},
                    "refs": [["cities[0]", 1, 3, 3], ["cities[1]", 1, 1, 1], ["cities[2]", 1, 2, 2]],
                }
            ),
            finish="stop",
        ),
    )
    assert done_arr.records[0]["cities"] == ["Rome", "Paris"]
    city_links = {lk["path"][-1]: lk for lk in done_arr.links if lk["path"][-2] == "cities"}
    assert city_links[0]["text"] == "Rome" and city_links[0]["boxes_pt"]
    assert city_links[1]["text"] == "Paris" and city_links[1]["boxes_pt"]

    # 5. Article continuation on truncated array reports actual target_path, count=2, and cursor="page-1-count-2".
    seen_specs: list[CallSpec] = []

    def fake_art_cont(spec: CallSpec) -> ModelReply:
        seen_specs.append(spec)
        if len(seen_specs) == 1:
            return ModelReply(text='{"data": {"cities": ["Rome", "Paris", "cu', finish="length")
        return ModelReply(text='{"data": {"cities": []}, "more": false}', finish="stop")

    run_vision(doc, art_schema, fake_art_cont, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert len(seen_specs) == 2
    assert "page-1-count-2" in seen_specs[1].user
    assert "Already extracted item count: 2" in seen_specs[1].system
    assert "Target path: cities" in seen_specs[1].system

    # 5b. Truncated Article with unread top-level `total`: omitting `total` stays incomplete;
    #     explicitly setting `total: null` marks the page complete; non-salvaged `more=true`
    #     continuation returning {} with more=false also completes.
    empty_cont_calls = 0

    def fake_art_missing_key(_spec: CallSpec) -> ModelReply:
        nonlocal empty_cont_calls
        empty_cont_calls += 1
        if empty_cont_calls == 1:
            return ModelReply(text='{"data": {"cities": ["Rome", "Paris", "cu', finish="length")
        return ModelReply(text='{"data": {}, "more": false}', finish="stop")

    done_missing = run_vision(doc, art_schema, fake_art_missing_key, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert empty_cont_calls == 2
    assert done_missing.records[0]["cities"] == ["Rome", "Paris"]
    assert done_missing.completeness["processing"] is False
    assert done_missing.incomplete_pages == [1]

    read_null_calls = 0

    def fake_art_null_key(spec: CallSpec) -> ModelReply:
        nonlocal read_null_calls
        read_null_calls += 1
        if read_null_calls == 1:
            return ModelReply(text='{"data": {"cities": ["Rome", "Paris", "cu', finish="length")
        assert "total" in spec.system
        return ModelReply(text='{"data": {"cities": [], "total": null}, "more": false}', finish="stop")

    done_null_key = run_vision(doc, art_schema, fake_art_null_key, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert read_null_calls == 2
    assert done_null_key.completeness["processing"] is True

    omitted_arr_calls = 0

    def fake_art_omitted_arr(spec: CallSpec) -> ModelReply:
        nonlocal omitted_arr_calls
        omitted_arr_calls += 1
        if omitted_arr_calls == 1:
            return ModelReply(text='{"data": {"cities": ["Rome", "Paris", "cu', finish="length")
        assert "total" in spec.system
        return ModelReply(text='{"data": {"total": null}, "more": false}', finish="stop")

    done_omitted_arr = run_vision(doc, art_schema, fake_art_omitted_arr, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert omitted_arr_calls == 2
    assert done_omitted_arr.completeness["processing"] is False

    more_empty_calls = 0

    def fake_art_more_empty(_spec: CallSpec) -> ModelReply:
        nonlocal more_empty_calls
        more_empty_calls += 1
        if more_empty_calls == 1:
            return ModelReply(text='{"data": {"cities": ["Rome", "Paris"], "total": 10}, "more": true}', finish="stop")
        return ModelReply(text='{"data": {"cities": []}, "more": false}', finish="stop")

    done_more_empty = run_vision(doc, art_schema, fake_art_more_empty, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert more_empty_calls == 2
    assert done_more_empty.completeness["processing"] is True

    # 6. CLI reads a PDF without an opt-in and follows the declared scope.
    schema_file = tmp_path / "schema.json"
    schema_file.write_text(
        json.dumps(
            {
                "recordDescription": "Cities",
                "recordScope": "document",
                "schemaNodes": [{"id": "f_cities", "name": "cities", "type": "array", "itemType": "string"}],
            }
        ),
        encoding="utf-8",
    )
    captured: dict = {}

    class _DummyChat:
        model = "dummy"

    dummy_router = type("R", (), {"fields": _DummyChat(), "reasoning": _DummyChat()})()
    with patch.object(extract_run, "chats_for", return_value=dummy_router), patch.object(
        extract_run.extraction_models, "admitted_article", return_value=None
    ), patch.object(extract_run, "extract", side_effect=lambda _d, req, _c: (captured.setdefault("req", req), {"ok": True})[1]):
        assert extract_run.main([str(tmp_path), str(schema_file)]) == 0
    assert captured["req"].options.reader == "vision-v1"
    assert captured["req"].record_scope == "document"


def test_round3_regressions_container_refs_decimal_window_counts_nested_budget_and_filename() -> None:
    pdf2 = _make_multipage_pdf([["Rome"], ["Rome"]])
    doc2 = index_pdf(pdf2, ocr_words=False)

    # 1. Object-array container refs on [null, {city: "Rome"}, {city: "Rome"}] remap onto survivors
    #    (page 2 and page 1); sole ref on dropped null element is discarded.
    obj_arr_schema = Schema.model_validate(
        {
            "recordDescription": "Places",
            "recordScope": "document",
            "schemaNodes": [
                {
                    "id": "f_items",
                    "name": "items",
                    "type": "array",
                    "children": [{"id": "f_city", "name": "city", "type": "string"}],
                }
            ],
        }
    )
    done_obj_arr = run_vision(
        doc2,
        obj_arr_schema,
        lambda _s: ModelReply(
            text=json.dumps(
                {
                    "data": {"items": [None, {"city": "Rome"}, {"city": "Rome"}]},
                    "refs": [["items[0]", 1, 1, 1], ["items[1]", 2, 1, 1], ["items[2]", 1, 1, 1]],
                }
            ),
            finish="stop",
        ),
        VisionOptions(max_pages_per_window=2),
    )
    assert done_obj_arr.records[0]["items"] == [{"city": "Rome"}, {"city": "Rome"}]
    by_item = {lk["path"][-2]: lk for lk in done_obj_arr.links if lk["path"][-1] == "city"}
    assert by_item[0]["page"] == 2 and by_item[1]["page"] == 1

    done_sole_dropped = run_vision(
        doc2,
        obj_arr_schema,
        lambda _s: ModelReply(
            text=json.dumps({"data": {"items": [None, {"city": "Rome"}]}, "refs": [["items[0]", 1, 1, 1]]}),
            finish="stop",
        ),
        VisionOptions(max_pages_per_window=2),
    )
    assert done_sole_dropped.records[0]["items"] == [{"city": "Rome"}]
    assert all(lk.get("boxes_pt") is None for lk in done_sole_dropped.links)

    # 2. Exact Decimal validation & merging: reject 1.00000000000000001 as integer; flag
    #    1.00000000000000001 vs 1.00000000000000002 as precision loss without silent merge to 1.0.
    int_schema = Schema.model_validate(
        {
            "recordDescription": "Count",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_n", "name": "n", "type": "integer"}],
        }
    )
    done_int = run_vision(
        doc2,
        int_schema,
        lambda _s: ModelReply(text='{"data": {"n": 1.00000000000000001}}', finish="stop"),
        VisionOptions(max_pages_per_window=2),
    )
    assert done_int.records[0]["n"] is None
    assert done_int.completeness["processing"] is False
    assert any(i["code"] == "invalid_field_value" for i in done_int.issues)

    num_schema = Schema.model_validate(
        {
            "recordDescription": "Num",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_x", "name": "x", "type": "number"}],
        }
    )
    num_replies = iter(
        [
            ModelReply(text='{"data": {"x": 1.00000000000000001}}', finish="stop"),
            ModelReply(text='{"data": {"x": 1.00000000000000002}}', finish="stop"),
        ]
    )
    done_num = run_vision(doc2, num_schema, lambda _s: next(num_replies), VisionOptions(max_pages_per_window=1))
    assert done_num.records[0]["x"] is None
    assert done_num.completeness["processing"] is False
    assert any(i["code"] == "numeric_precision_loss" for i in done_num.issues)
    assert done_num.disagreements == []

    # Distinct representable decimals produce a valid Value Disagreement.
    rep_replies = iter(
        [
            ModelReply(text='{"data": {"x": 1.25}}', finish="stop"),
            ModelReply(text='{"data": {"x": 1.50}}', finish="stop"),
        ]
    )
    done_rep = run_vision(doc2, num_schema, lambda _s: next(rep_replies), VisionOptions(max_pages_per_window=1))
    assert done_rep.records[0]["x"] is None
    assert len(done_rep.disagreements) == 1
    assert {a["value"] for a in done_rep.disagreements[0]["alternatives"]} == {1.25, 1.5}

    # 3. Two-window Catalog continuation uses window-local counts (NOT global 42).
    cat_schema = Schema.model_validate(
        {
            "recordDescription": "Rows",
            "recordScope": "records",
            "schemaNodes": [{"id": "f_k", "name": "k", "type": "string"}],
        }
    )
    cat_specs: list[CallSpec] = []

    def fake_cat_two_win(spec: CallSpec) -> ModelReply:
        cat_specs.append(spec)
        if spec.pages == (1,):
            recs = [{"k": f"R{i}"} for i in range(40)]
            return ModelReply(text=json.dumps({"data": {"records": recs}, "more": False}), finish="stop")
        if spec.pages == (2,) and spec.stage == "extract":
            return ModelReply(text='{"data": {"records": [{"k": "P2-1"}, {"k": "P2-2"}, {"k": "cut', finish="length")
        return ModelReply(text='{"data": {"records": []}, "more": false}', finish="stop")

    done_cat_win = run_vision(doc2, cat_schema, fake_cat_two_win, VisionOptions(max_pages_per_window=1, max_continuations=2))
    cont_spec = next(s for s in cat_specs if s.stage == "continue")
    assert "Already extracted item count: 2" in cont_spec.system
    assert "page-2-count-2" in cont_spec.user
    assert "P2-2" in cont_spec.user
    assert "42" not in cont_spec.system
    assert done_cat_win.completeness["processing"] is True

    # 4. Nested Article continuation tracks `sub.rows` across 2 successive continuations.
    nested_schema = Schema.model_validate(
        {
            "recordDescription": "Nested",
            "recordScope": "document",
            "schemaNodes": [
                {
                    "id": "f_sub",
                    "name": "sub",
                    "type": "object",
                    "children": [
                        {
                            "id": "f_rows",
                            "name": "rows",
                            "type": "array",
                            "children": [{"id": "f_v", "name": "v", "type": "string"}],
                        }
                    ],
                }
            ],
        }
    )
    nested_specs: list[CallSpec] = []
    nested_replies = iter(
        [
            ModelReply(text='{"data": {"sub": {"rows": [{"v": "a"}, {"v": "b"}]}}, "more": true}', finish="stop"),
            ModelReply(text='{"data": {"sub": {"rows": [{"v": "c"}]}}, "more": true}', finish="stop"),
            ModelReply(text='{"data": {"sub": {"rows": [{"v": "d"}]}}, "more": false}', finish="stop"),
        ]
    )

    def fake_nested(spec: CallSpec) -> ModelReply:
        nested_specs.append(spec)
        return next(nested_replies)

    done_nested = run_vision(doc2, nested_schema, fake_nested, VisionOptions(max_pages_per_window=2, max_continuations=3))
    assert len(nested_specs) == 3
    assert "Target path: sub.rows" in nested_specs[1].system and "Already extracted item count: 2" in nested_specs[1].system
    assert "Target path: sub.rows" in nested_specs[2].system and "Already extracted item count: 3" in nested_specs[2].system
    assert [r["v"] for r in done_nested.records[0]["sub"]["rows"]] == ["a", "b", "c", "d"]
    assert done_nested.completeness["processing"] is True

    # 5. Continuation exceeding budget_check is skipped safely, marking only that window incomplete.
    b_calls: list[CallSpec] = []

    def fake_budget_cont(spec: CallSpec) -> ModelReply:
        b_calls.append(spec)
        if spec.pages == (1,):
            return ModelReply(text='{"data": {"records": [{"k": "A"}]}, "more": true}', finish="stop")
        return ModelReply(text='{"data": {"records": [{"k": "B"}]}, "more": false}', finish="stop")

    done_b = run_vision(
        doc2,
        cat_schema,
        fake_budget_cont,
        VisionOptions(max_pages_per_window=1, max_continuations=2),
        budget_check=lambda spec: spec.stage != "continue",
    )
    assert [s.stage for s in b_calls] == ["extract", "extract"]
    assert done_b.incomplete_pages == [1]
    assert done_b.completeness["processing"] is False
    assert [r["k"] for r in done_b.records] == ["A", "B"]

    # 6. Filename-only Article schema resolves with 0 model calls and complete processing.
    fn_schema = Schema.model_validate(
        {
            "recordDescription": "Filename only",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_file", "name": "filename", "type": "string", "valueSource": "source-filename"}],
        }
    )
    fn_calls = 0

    def fail_if_called(_spec: CallSpec) -> ModelReply:
        nonlocal fn_calls
        fn_calls += 1
        raise AssertionError("filename-only Article must not call model")

    done_fn = run_vision(doc2, fn_schema, fail_if_called, source_name="only.pdf")
    assert fn_calls == 0
    assert done_fn.records == [{"filename": "only.pdf"}]
    assert done_fn.completeness["processing"] is True


def test_round4_regressions_salvage_missing_paths_lossy_decimal_bounds_and_budget() -> None:
    from kei_exp.kie.extract import retained
    from kei_exp.kie.vision.prompt import build_extract_prompt

    pdf = _make_multipage_pdf([["Total: 10", "Rome", "Paris"]])
    doc = index_pdf(pdf, ocr_words=False)

    # 1. Catalog truncated inside `document.batch` tracks `document.batch` in `missing_keys`;
    #    omitting `document` stays incomplete (and `retained.document_complete` is False),
    #    while explicit `document.batch: null` completes.
    cat_doc_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {
                    "id": "f_batch",
                    "name": "batch",
                    "type": "string",
                    "valueSource": "document",
                    "description": "Batch identifier from header",
                },
            ],
        }
    )
    # 9. Catalog prompt includes `document.*` field notes.
    sys_prompt, _ = build_extract_prompt(cat_doc_schema, doc, [1], scope="records")
    assert "document.batch: Batch identifier from header" in sys_prompt

    cat_seen: list[CallSpec] = []

    def fake_cat_doc_miss(spec: CallSpec) -> ModelReply:
        cat_seen.append(spec)
        if len(cat_seen) == 1:
            return ModelReply(
                text='{"data": {"records": [{"sku": "A1"}], "document": {"batch": "B-',
                finish="length",
            )
        return ModelReply(text='{"data": {"records": []}, "more": false}', finish="stop")

    done_cat_miss = run_vision(doc, cat_doc_schema, fake_cat_doc_miss, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert len(cat_seen) == 2
    assert "document.batch" in cat_seen[1].system
    assert done_cat_miss.completeness["processing"] is False
    assert done_cat_miss.incomplete_pages == [1]
    assert retained.document_complete({"completeness": done_cat_miss.completeness, "incomplete_pages": done_cat_miss.incomplete_pages}) is False

    cat_null_seen: list[CallSpec] = []

    def fake_cat_doc_null(spec: CallSpec) -> ModelReply:
        cat_null_seen.append(spec)
        if len(cat_null_seen) == 1:
            return ModelReply(
                text='{"data": {"records": [{"sku": "A1"}], "document": {"batch": "B-',
                finish="length",
            )
        return ModelReply(text='{"data": {"records": [], "document": {"batch": null}}, "more": false}', finish="stop")

    done_cat_null = run_vision(doc, cat_doc_schema, fake_cat_doc_null, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert len(cat_null_seen) == 2
    assert done_cat_null.completeness["processing"] is True

    # 2. Nested Article truncated inside `sub.rows` and inside nested scalar `sub.b`.
    nested_art_schema = Schema.model_validate(
        {
            "recordDescription": "Nested Article",
            "recordScope": "document",
            "schemaNodes": [
                {
                    "id": "f_sub",
                    "name": "sub",
                    "type": "object",
                    "children": [
                        {
                            "id": "f_rows",
                            "name": "rows",
                            "type": "array",
                            "children": [{"id": "f_v", "name": "v", "type": "string"}],
                        },
                        {"id": "f_total", "name": "total", "type": "integer"},
                    ],
                }
            ],
        }
    )
    nest_specs: list[CallSpec] = []

    def fake_nested_miss(spec: CallSpec) -> ModelReply:
        nest_specs.append(spec)
        if len(nest_specs) == 1:
            return ModelReply(text='{"data": {"sub": {"rows": [{"v": "a"}, {"v": "cu', finish="length")
        return ModelReply(text='{"data": {"sub": {"rows": [{"v": "b"}]}}, "more": false}', finish="stop")

    done_nested_miss = run_vision(doc, nested_art_schema, fake_nested_miss, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert "sub.total" in nest_specs[1].system
    assert done_nested_miss.records[0]["sub"]["total"] is None
    assert done_nested_miss.completeness["processing"] is False
    assert done_nested_miss.incomplete_pages == [1]

    nest_ok_replies = iter(
        [
            ModelReply(text='{"data": {"sub": {"rows": [{"v": "a"}, {"v": "cu', finish="length"),
            ModelReply(text='{"data": {"sub": {"rows": [{"v": "b"}], "total": null}}, "more": false}', finish="stop"),
        ]
    )
    done_nested_ok = run_vision(doc, nested_art_schema, lambda _s: next(nest_ok_replies), VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert done_nested_ok.completeness["processing"] is True

    nested_scalar_schema = Schema.model_validate(
        {
            "recordDescription": "Nested Scalar",
            "recordScope": "document",
            "schemaNodes": [
                {
                    "id": "f_sub",
                    "name": "sub",
                    "type": "object",
                    "children": [
                        {"id": "f_a", "name": "a", "type": "string"},
                        {"id": "f_b", "name": "b", "type": "string"},
                    ],
                }
            ],
        }
    )
    ns_specs: list[CallSpec] = []

    def fake_nested_scalar(spec: CallSpec) -> ModelReply:
        ns_specs.append(spec)
        if len(ns_specs) == 1:
            return ModelReply(text='{"data": {"sub": {"a": "Rome", "b": "cu', finish="length")
        return ModelReply(text='{"data": {}, "more": false}', finish="stop")

    done_ns = run_vision(doc, nested_scalar_schema, fake_nested_scalar, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert "sub.b" in ns_specs[1].system
    assert "sub.a" not in ns_specs[1].system
    assert done_ns.completeness["processing"] is False

    # 3. Subsequent continuation truncation tracks nested unread path without re-requesting read paths.
    nested_abc_schema = Schema.model_validate(
        {
            "recordDescription": "Nested ABC",
            "recordScope": "document",
            "schemaNodes": [
                {
                    "id": "f_sub",
                    "name": "sub",
                    "type": "object",
                    "children": [
                        {"id": "f_a", "name": "a", "type": "string"},
                        {"id": "f_b", "name": "b", "type": "string"},
                        {"id": "f_c", "name": "c", "type": "string"},
                    ],
                }
            ],
        }
    )
    cont_trunc_specs: list[CallSpec] = []

    def fake_cont_trunc(spec: CallSpec) -> ModelReply:
        cont_trunc_specs.append(spec)
        if len(cont_trunc_specs) == 1:
            return ModelReply(text='{"data": {"sub": {"a": "Rome"}}, "more": true}', finish="stop")
        if len(cont_trunc_specs) == 2:
            return ModelReply(text='{"data": {"sub": {"b": "Paris", "c": "cu', finish="length")
        return ModelReply(text='{"data": {}, "more": false}', finish="stop")

    done_ct = run_vision(doc, nested_abc_schema, fake_cont_trunc, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert len(cont_trunc_specs) == 3
    assert "sub.c" in cont_trunc_specs[2].system
    assert "sub.a" not in cont_trunc_specs[2].system
    assert "sub.b" not in cont_trunc_specs[2].system
    assert done_ct.completeness["processing"] is False

    # 4. Schema [a, b]: reply with completed `b` followed by truncated `a` must target `a`, NOT `b`.
    ab_schema = Schema.model_validate(
        {
            "recordDescription": "Two Arrays",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_a", "name": "a", "type": "array", "itemType": "string"},
                {"id": "f_b", "name": "b", "type": "array", "itemType": "string"},
            ],
        }
    )
    ab_specs: list[CallSpec] = []

    def fake_ab(spec: CallSpec) -> ModelReply:
        ab_specs.append(spec)
        if len(ab_specs) == 1:
            return ModelReply(text='{"data": {"b": ["B1", "B2"], "a": ["A1", "cu', finish="length")
        return ModelReply(text='{"data": {"a": []}, "more": false}', finish="stop")

    done_ab = run_vision(doc, ab_schema, fake_ab, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert "Target path: a" in ab_specs[1].system
    assert "Already extracted item count: 1" in ab_specs[1].system
    assert "A1" in ab_specs[1].user
    assert done_ab.completeness["processing"] is True

    # 5. Continuation returning only sibling scalars must NOT inflate target array count.
    scalar_cont_schema = Schema.model_validate(
        {
            "recordDescription": "Cities and Scalars",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_cities", "name": "cities", "type": "array", "itemType": "string"},
                {"id": "f_t", "name": "t", "type": "string"},
                {"id": "f_u", "name": "u", "type": "string"},
            ],
        }
    )
    sc_specs: list[CallSpec] = []

    def fake_scalar_cont(spec: CallSpec) -> ModelReply:
        sc_specs.append(spec)
        if len(sc_specs) == 1:
            return ModelReply(text='{"data": {"cities": ["Rome", "Paris"]}, "more": true}', finish="stop")
        if len(sc_specs) == 2:
            return ModelReply(text='{"data": {"t": "x", "u": "y"}, "more": true}', finish="stop")
        return ModelReply(text='{"data": {"cities": []}, "more": false}', finish="stop")

    run_vision(doc, scalar_cont_schema, fake_scalar_cont, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert "Target path: cities" in sc_specs[2].system
    assert "Already extracted item count: 2" in sc_specs[2].system
    assert "page-1-count-2" in sc_specs[2].user

    # 6. Single-window lossy Decimal suppresses value to None, prunes its link, records issue, and marks incomplete.
    num_schema = Schema.model_validate(
        {
            "recordDescription": "Lossy num",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_x", "name": "x", "type": "number"}],
        }
    )
    done_lossy = run_vision(
        doc,
        num_schema,
        lambda _s: ModelReply(
            text='{"data": {"x": 1.00000000000000001}, "refs": [["x", 1, 1, 1]]}',
            finish="stop",
        ),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_lossy.records[0]["x"] is None
    assert done_lossy.links == []
    assert any(i["code"] == "numeric_precision_loss" for i in done_lossy.issues)
    assert done_lossy.completeness["processing"] is False

    # 7. Oversized numbers 1e400, 1e5000, and 401-digit integer are rejected as invalid_field_value and JSON-safe.
    big_int = "9" * 401
    for raw_num in ("1e400", "1e5000", big_int):
        done_big = run_vision(
            doc,
            num_schema,
            lambda _s, n=raw_num: ModelReply(text=f'{{"data": {{"x": {n}}}}}', finish="stop"),
            VisionOptions(max_pages_per_window=1),
        )
        assert done_big.records[0]["x"] is None
        assert done_big.completeness["processing"] is False
        assert any(i["code"] == "invalid_field_value" for i in done_big.issues)
        json.dumps(done_big.records)

    # 8. Indivisible single-page extract failing budget_check skips cleanly with 0 model calls.
    called = 0

    def never_call(_spec: CallSpec) -> ModelReply:
        nonlocal called
        called += 1
        raise AssertionError("oversized single-page extract must not call model")

    done_over = run_vision(
        doc,
        num_schema,
        never_call,
        VisionOptions(max_pages_per_window=1),
        budget_check=lambda _spec: False,
    )
    assert called == 0
    assert done_over.incomplete_pages == [1]
    assert done_over.completeness["processing"] is False
    assert "extraction prompt exceeds served context budget" in done_over.calls[0]["error"]

    # 10. Direct output preserves explicit None keys inside array-of-objects items.
    arr_obj_schema = Schema.model_validate(
        {
            "recordDescription": "Places",
            "recordScope": "document",
            "schemaNodes": [
                {
                    "id": "f_places",
                    "name": "places",
                    "type": "array",
                    "children": [
                        {"id": "f_city", "name": "city", "type": "string"},
                        {"id": "f_zip", "name": "zip", "type": "string"},
                    ],
                }
            ],
        }
    )
    done_arr_obj = run_vision(
        doc,
        arr_obj_schema,
        lambda _s: ModelReply(text='{"data": {"places": [{"city": "Rome", "zip": null}]}}', finish="stop"),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_arr_obj.records[0]["places"] == [{"city": "Rome", "zip": None}]


def test_round5_regressions_catalog_doc_array_extreme_exp_recursion_array_pages_and_target_switch() -> None:
    from unittest.mock import patch
    from kei_exp.kie.extract import retained
    from kei_exp.kie.vision import page_index as page_index_mod

    pdf2 = _make_multipage_pdf([["Amount 10", "Header"], ["Amount 1.00000000000000001", "Footer"]])
    doc2 = index_pdf(pdf2, ocr_words=False)

    # 1. Catalog truncated nested document.d.ys array stays unread until continued.
    cat_doc_arr_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {
                    "id": "f_d",
                    "name": "d",
                    "type": "object",
                    "valueSource": "document",
                    "children": [
                        {"id": "f_x", "name": "x", "type": "string"},
                        {"id": "f_ys", "name": "ys", "type": "array", "itemType": "string"},
                    ],
                },
            ],
        }
    )
    miss_specs: list[CallSpec] = []

    def fake_cat_ys_miss(spec: CallSpec) -> ModelReply:
        miss_specs.append(spec)
        if len(miss_specs) == 1:
            return ModelReply(
                text='{"data": {"records": [{"sku": "A1"}], "document": {"d": {"x": "X", "ys": ["y1", "y2", "y3-cu',
                finish="length",
            )
        return ModelReply(text='{"data": {"records": []}, "more": false}', finish="stop")

    done_ys_miss = run_vision(doc2, cat_doc_arr_schema, fake_cat_ys_miss, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert "Target path: document.d.ys" in miss_specs[1].system
    assert "Already extracted item count: 2" in miss_specs[1].system
    assert "document.d.ys" in miss_specs[1].system
    assert done_ys_miss.completeness["processing"] is False
    assert done_ys_miss.incomplete_pages == [1, 2] or 1 in done_ys_miss.incomplete_pages
    assert retained.document_complete({"completeness": done_ys_miss.completeness, "incomplete_pages": done_ys_miss.incomplete_pages}) is False

    ok_calls = 0

    def fake_cat_ys_ok(spec: CallSpec) -> ModelReply:
        nonlocal ok_calls
        ok_calls += 1
        if spec.pages == (1,) and spec.stage == "extract":
            return ModelReply(
                text='{"data": {"records": [{"sku": "A1"}], "document": {"d": {"x": "X", "ys": ["y1", "y2", "y3-cu',
                finish="length",
            )
        if spec.pages == (1,) and spec.stage == "continue":
            return ModelReply(
                text='{"data": {"records": [], "document": {"d": {"ys": ["y3"]}}}, "more": false}',
                finish="stop",
            )
        return ModelReply(text='{"data": {"records": [], "document": {"d": null}}, "more": false}', finish="stop")

    done_ys_ok = run_vision(doc2, cat_doc_arr_schema, fake_cat_ys_ok, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert done_ys_ok.document_values["d"]["ys"] == ["y1", "y2", "y3"]
    assert done_ys_ok.completeness["processing"] is True

    # 2. Extreme exponents and deep nesting never raise in run_vision.
    num_schema = Schema.model_validate(
        {
            "recordDescription": "Num",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_x", "name": "x", "type": "number"}],
        }
    )
    for bad_text, fin in (
        ('{"data": {"x": 1e9999999999999999999999}}', "stop"),
        ('{"data": {"x": 1e1111111111111111111111', "length"),
        ("[" * 4000, "stop"),
    ):
        done_bad = run_vision(doc2, num_schema, lambda _s, t=bad_text, f=fin: ModelReply(text=t, finish=f), VisionOptions(max_pages_per_window=2))
        assert done_bad.completeness["processing"] is False
        assert done_bad.incomplete_pages == [1, 2]

    # 3. Lossy Decimal inside array-of-objects item on page 2 only marks page 2 (never page 1).
    items_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "document",
            "schemaNodes": [
                {
                    "id": "f_items",
                    "name": "items",
                    "type": "array",
                    "children": [{"id": "f_amount", "name": "amount", "type": "number"}],
                }
            ],
        }
    )
    done_lossy_item = run_vision(
        doc2,
        items_schema,
        lambda _s: ModelReply(
            text='{"data": {"items": [{"amount": 10}, {"amount": 1.00000000000000001}]}, "refs": [["items[0].amount", 1, 1, 1], ["items[1].amount", 2, 1, 1]]}',
            finish="stop",
        ),
        VisionOptions(max_pages_per_window=2),
    )
    assert done_lossy_item.records[0]["items"] == [{"amount": 10}, {"amount": None}]
    assert done_lossy_item.incomplete_pages == [2]
    lossy_issues = [i for i in done_lossy_item.issues if i["code"] == "numeric_precision_loss"]
    assert lossy_issues and lossy_issues[0]["pages"] == [2]
    assert all(lk["path"] != ["records", 0, "items", 1, "amount"] for lk in done_lossy_item.links)

    # 4. Article array target switch preserves per-target cumulative counts (a: 2 -> b -> a: 3)
    #    and never silently completes when an earlier truncated array `a` is omitted during `b`.
    ab_schema = Schema.model_validate(
        {
            "recordDescription": "Two Arrays",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_a", "name": "a", "type": "array", "itemType": "string"},
                {"id": "f_b", "name": "b", "type": "array", "itemType": "string"},
            ],
        }
    )
    sw_specs: list[CallSpec] = []

    def fake_switch(spec: CallSpec) -> ModelReply:
        sw_specs.append(spec)
        if len(sw_specs) == 1:
            return ModelReply(text='{"data": {"a": ["A1", "A2"], "b": ["B1", "cu', finish="length")
        if len(sw_specs) == 2:
            return ModelReply(text='{"data": {"b": ["B2"], "a": ["A3", "cu', finish="length")
        return ModelReply(text='{"data": {"a": []}, "more": false}', finish="stop")

    doc1 = index_pdf(_make_multipage_pdf([["A1", "B1"]]), ocr_words=False)
    done_sw = run_vision(doc1, ab_schema, fake_switch, VisionOptions(max_pages_per_window=1, max_continuations=3))
    assert "Target path: b" in sw_specs[1].system and "Already extracted item count: 1" in sw_specs[1].system
    assert "Target path: a" in sw_specs[2].system and "Already extracted item count: 3" in sw_specs[2].system
    assert done_sw.completeness["processing"] is True

    pend_specs: list[CallSpec] = []

    def fake_pending(spec: CallSpec) -> ModelReply:
        pend_specs.append(spec)
        if len(pend_specs) == 1:
            return ModelReply(text='{"data": {"a": ["A1", "cu', finish="length")
        if len(pend_specs) == 2:
            return ModelReply(text='{"data": {"b": ["B1", "cu', finish="length")
        if len(pend_specs) == 3:
            return ModelReply(text='{"data": {"b": ["B2"]}, "more": false}', finish="stop")
        return ModelReply(text='{"data": {"a": ["A2"]}, "more": false}', finish="stop")

    done_pend = run_vision(doc1, ab_schema, fake_pending, VisionOptions(max_pages_per_window=1, max_continuations=3))
    assert len(pend_specs) == 4
    assert "Target path: a" in pend_specs[3].system and "Already extracted item count: 1" in pend_specs[3].system
    assert done_pend.records[0]["a"] == ["A1", "A2"]
    assert done_pend.records[0]["b"] == ["B1", "B2"]
    assert done_pend.completeness["processing"] is True

    # 5. Unrenderable page 2 splits 2-page window, extracts page 1, and marks ONLY page 2 incomplete.
    orig_cap = page_index_mod._cap_render_scale

    def fail_page2(dw: float, dh: float, sc: float) -> float:
        if dw > 450.0:
            raise ValueError("simulated unrenderable page")
        return orig_cap(dw, dh, sc)

    writer = PdfWriter()
    font_dict = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    font_ref = writer._add_object(font_dict)
    p1 = writer.add_blank_page(width=400, height=300)
    p1[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})})
    c1 = StreamObject()
    c1._data = b"BT /F1 12 Tf 40 250 Td (PageOne 7) Tj ET\n"
    p1[NameObject("/Contents")] = writer._add_object(c1)
    p2 = writer.add_blank_page(width=500, height=300)
    p2[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref})})
    buf = io.BytesIO()
    writer.write(buf)
    doc_unr = index_pdf(buf.getvalue(), ocr_words=False)
    called_pages: list[tuple[int, ...]] = []
    with patch.object(page_index_mod, "_cap_render_scale", side_effect=fail_page2):
        done_unr = run_vision(
            doc_unr,
            num_schema,
            lambda s: (called_pages.append(s.pages), ModelReply(text='{"data": {"x": 7}}', finish="stop"))[1],
            VisionOptions(max_pages_per_window=2),
        )
    assert called_pages == [(1,)]
    assert done_unr.records[0]["x"] == 7
    assert done_unr.incomplete_pages == [2]
    assert done_unr.completeness["processing"] is False


def test_round6_regressions_pending_arrays_dotted_names_surrogates_and_catalog_more() -> None:
    from kei_exp.kie.extract import retained

    doc1 = index_pdf(_make_multipage_pdf([["A1", "B1"]]), ocr_words=False)

    # 1A. Article truncates `a` after A1, continuation returns only `b` with more=false -> stays incomplete.
    ab_schema = Schema.model_validate(
        {
            "recordDescription": "Two Arrays",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_a", "name": "a", "type": "array", "itemType": "string"},
                {"id": "f_b", "name": "b", "type": "array", "itemType": "string"},
            ],
        }
    )
    a_calls = 0

    def fake_art_omit_pending(_spec: CallSpec) -> ModelReply:
        nonlocal a_calls
        a_calls += 1
        if a_calls == 1:
            return ModelReply(text='{"data": {"a": ["A1", "cu', finish="length")
        return ModelReply(text='{"data": {"b": ["B1"]}, "more": false}', finish="stop")

    done_a_omit = run_vision(doc1, ab_schema, fake_art_omit_pending, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert done_a_omit.completeness["processing"] is False
    assert done_a_omit.incomplete_pages == [1]

    # 1B. Catalog truncates document.a -> continuation returns document.a=["A2"] with more=true ->
    #     next returns only {"records": []}, more=false -> stays incomplete and document_complete() is False.
    cat_ab_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {"id": "f_a", "name": "a", "type": "array", "itemType": "string", "valueSource": "document"},
                {"id": "f_b", "name": "b", "type": "array", "itemType": "string", "valueSource": "document"},
            ],
        }
    )
    b_calls = 0

    def fake_cat_more_then_empty(_spec: CallSpec) -> ModelReply:
        nonlocal b_calls
        b_calls += 1
        if b_calls == 1:
            return ModelReply(text='{"data": {"records": [{"sku": "1"}], "document": {"a": ["A1", "cu', finish="length")
        if b_calls == 2:
            return ModelReply(text='{"data": {"records": [], "document": {"a": ["A2"]}}, "more": true}', finish="stop")
        return ModelReply(text='{"data": {"records": []}, "more": false}', finish="stop")

    done_b_miss = run_vision(doc1, cat_ab_schema, fake_cat_more_then_empty, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert b_calls == 3
    assert done_b_miss.completeness["processing"] is False
    assert retained.document_complete({"completeness": done_b_miss.completeness, "incomplete_pages": done_b_miss.incomplete_pages}) is False

    # 1C. Closing two pending Catalog arrays in one more=false reply finishes immediately (zero redundant continuation).
    c_calls = 0

    def fake_cat_close_both(_spec: CallSpec) -> ModelReply:
        nonlocal c_calls
        c_calls += 1
        if c_calls == 1:
            return ModelReply(text='{"data": {"records": [{"sku": "1"}], "document": {"a": ["A1", "cu', finish="length")
        if c_calls == 2:
            return ModelReply(text='{"data": {"records": [], "document": {"b": ["B1", "cu', finish="length")
        return ModelReply(text='{"data": {"records": [], "document": {"a": ["A2"], "b": ["B2"]}}, "more": false}', finish="stop")

    done_c_ok = run_vision(doc1, cat_ab_schema, fake_cat_close_both, VisionOptions(max_pages_per_window=1, max_continuations=4))
    assert c_calls == 3
    assert done_c_ok.document_values["a"] == ["A1", "A2"]
    assert done_c_ok.document_values["b"] == ["B1", "B2"]
    assert done_c_ok.completeness["processing"] is True

    # 2. Literal dotted field name `a.b` in Catalog document array tracks unambiguously via tuple paths.
    dotted_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {"id": "f_ab", "name": "a.b", "type": "array", "itemType": "string", "valueSource": "document"},
            ],
        }
    )
    dot_specs: list[CallSpec] = []

    def fake_dot_miss(spec: CallSpec) -> ModelReply:
        dot_specs.append(spec)
        if len(dot_specs) == 1:
            return ModelReply(text='{"data": {"records": [{"sku": "1"}], "document": {"a.b": ["x", "cu', finish="length")
        return ModelReply(text='{"data": {"records": []}, "more": false}', finish="stop")

    done_dot_miss = run_vision(doc1, dotted_schema, fake_dot_miss, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert 'Target path: document["a.b"]' in dot_specs[1].system
    assert "Already extracted item count: 1" in dot_specs[1].system
    assert done_dot_miss.completeness["processing"] is False

    dot_ok_replies = iter(
        [
            ModelReply(text='{"data": {"records": [{"sku": "1"}], "document": {"a.b": ["x", "cu', finish="length"),
            ModelReply(text='{"data": {"records": [], "document": {"a.b": ["y"]}}, "more": false}', finish="stop"),
        ]
    )
    done_dot_ok = run_vision(doc1, dotted_schema, lambda _s: next(dot_ok_replies), VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert done_dot_ok.document_values["a.b"] == ["x", "y"]
    assert done_dot_ok.completeness["processing"] is True

    # 3. Catalog first extract with records=[] and document.authors + more=true targets document.authors (count=2);
    #    a document.a continuation returning records + more=true keeps document.a pending.
    cat_auth_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {"id": "f_authors", "name": "authors", "type": "array", "itemType": "string", "valueSource": "document"},
            ],
        }
    )
    auth_specs: list[CallSpec] = []

    def fake_auth_first_more(spec: CallSpec) -> ModelReply:
        auth_specs.append(spec)
        if len(auth_specs) == 1:
            return ModelReply(
                text='{"data": {"records": [], "document": {"authors": ["x", "y"]}}, "more": true, "cursor": "y"}',
                finish="stop",
            )
        return ModelReply(text='{"data": {"records": [], "document": {"authors": []}}, "more": false}', finish="stop")

    done_auth = run_vision(doc1, cat_auth_schema, fake_auth_first_more, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert "Target path: document.authors" in auth_specs[1].system
    assert "Already extracted item count: 2" in auth_specs[1].system
    assert done_auth.completeness["processing"] is True

    keep_calls = 0

    def fake_doc_a_switched_by_records(_spec: CallSpec) -> ModelReply:
        nonlocal keep_calls
        keep_calls += 1
        if keep_calls == 1:
            return ModelReply(text='{"data": {"records": [], "document": {"a": ["A1", "cu', finish="length")
        if keep_calls == 2:
            return ModelReply(text='{"data": {"records": [{"sku": "R1"}]}, "more": true}', finish="stop")
        return ModelReply(text='{"data": {"records": []}, "more": false}', finish="stop")

    done_keep = run_vision(doc1, cat_ab_schema, fake_doc_a_switched_by_records, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert done_keep.completeness["processing"] is False

    # 4. Unpaired UTF-16 surrogates rejected cleanly in parsed data, salvaged data, and cursor.
    str_schema = Schema.model_validate(
        {
            "recordDescription": "Str",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_s", "name": "s", "type": "string"}],
        }
    )
    for bad_reply, fin in (
        (r'{"data": {"s": "\ud800"}, "refs": []}', "stop"),
        (r'{"data": {"s": "\ud800", "x": "cu', "length"),
        (r'{"data": {"s": "ok"}, "more": true, "cursor": "\ud800"}', "stop"),
    ):
        done_surr = run_vision(doc1, str_schema, lambda _s, t=bad_reply, f=fin: ModelReply(text=t, finish=f), VisionOptions(max_pages_per_window=1))
        assert done_surr.completeness["processing"] is False
        assert done_surr.incomplete_pages == [1]


def test_round7_regressions_catalog_doc_switch_surrogate_salvage_closed_array_and_prompt_paths() -> None:
    from kei_exp.kie.extract import retained
    from kei_exp.kie.vision.prompt import _schema_notes_block, build_continue_prompt

    doc1 = index_pdf(_make_multipage_pdf([["A1", "B1"]]), ocr_words=False)

    # 1. Catalog 3-reply: document.a truncated -> document.a=[], document.b=["B1"] more=true ->
    #    document.a=[] omitting document.b stays incomplete and document_complete() is False.
    cat_ab_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {"id": "f_a", "name": "a", "type": "array", "itemType": "string", "valueSource": "document"},
                {"id": "f_b", "name": "b", "type": "array", "itemType": "string", "valueSource": "document"},
            ],
        }
    )
    sw_specs: list[CallSpec] = []

    def fake_cat_doc_switch(spec: CallSpec) -> ModelReply:
        sw_specs.append(spec)
        if len(sw_specs) == 1:
            return ModelReply(text='{"data": {"records": [], "document": {"a": ["A1", "cu', finish="length")
        if len(sw_specs) == 2:
            return ModelReply(
                text='{"data": {"records": [], "document": {"a": [], "b": ["B1"]}}, "more": true, "cursor": "B1"}',
                finish="stop",
            )
        return ModelReply(text='{"data": {"records": [], "document": {"a": []}}, "more": false}', finish="stop")

    done_cat_sw = run_vision(doc1, cat_ab_schema, fake_cat_doc_switch, VisionOptions(max_pages_per_window=1, max_continuations=2))
    assert "Target path: document.b" in sw_specs[2].system
    assert done_cat_sw.completeness["processing"] is False
    assert retained.document_complete({"completeness": done_cat_sw.completeness, "incomplete_pages": done_cat_sw.incomplete_pages}) is False

    # 2. Complete JSON envelope containing cursor="\ud800" with finish="length" must NOT be salvaged.
    str_schema = Schema.model_validate(
        {
            "recordDescription": "Str",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_s", "name": "s", "type": "string"}],
        }
    )
    bad_cursor_env = parse_model_reply(r'{"data": {"s": "ok"}, "refs": [], "more": true, "cursor": "\ud800"}', finish="length")
    assert bad_cursor_env.ok is False and bad_cursor_env.salvaged is False
    done_bad_cursor = run_vision(
        doc1,
        str_schema,
        lambda _s: ModelReply(text=r'{"data": {"s": "ok"}, "refs": [], "more": true, "cursor": "\ud800"}', finish="length"),
        VisionOptions(max_pages_per_window=1, max_continuations=2),
    )
    assert done_bad_cursor.completeness["processing"] is False
    assert done_bad_cursor.incomplete_pages == [1]

    # 3. Article continuation closing `a: []` cleanly and truncating scalar `s` does NOT re-pend `a`.
    as_schema = Schema.model_validate(
        {
            "recordDescription": "Array and Scalar",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_a", "name": "a", "type": "array", "itemType": "string"},
                {"id": "f_s", "name": "s", "type": "string"},
            ],
        }
    )
    as_calls = 0

    def fake_close_a_trunc_s(_spec: CallSpec) -> ModelReply:
        nonlocal as_calls
        as_calls += 1
        if as_calls == 1:
            return ModelReply(text='{"data": {"a": ["A1", "cu', finish="length")
        if as_calls == 2:
            return ModelReply(text='{"data": {"a": [], "s": "cu', finish="length")
        return ModelReply(text='{"data": {"s": "ok"}, "more": false}', finish="stop")

    done_as = run_vision(doc1, as_schema, fake_close_a_trunc_s, VisionOptions(max_pages_per_window=1, max_continuations=3))
    assert as_calls == 3
    assert done_as.records[0] == {"a": ["A1"], "s": "ok"}
    assert done_as.completeness["processing"] is True

    # 4. Field notes distinguish literal `"a.b"` from nested `a -> b`; Article array named `data` gets list hint;
    #    continuation prompt instructs not repeating sibling arrays.
    ambig_schema = Schema.model_validate(
        {
            "recordDescription": "Ambig",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_lit", "name": "a.b", "type": "string", "description": "Literal dotted field"},
                {
                    "id": "f_a",
                    "name": "a",
                    "type": "object",
                    "children": [{"id": "f_b", "name": "b", "type": "string", "description": "Nested field"}],
                },
            ],
        }
    )
    notes_txt = _schema_notes_block(ambig_schema, is_catalog=False)
    assert '- ["a.b"]: Literal dotted field' in notes_txt
    assert "- a.b: Nested field" in notes_txt

    data_arr_schema = Schema.model_validate(
        {
            "recordDescription": "Data Array",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_data", "name": "data", "type": "array", "itemType": "string"}],
        }
    )
    cont_specs: list[CallSpec] = []

    def fake_data_arr(spec: CallSpec) -> ModelReply:
        cont_specs.append(spec)
        if len(cont_specs) == 1:
            return ModelReply(text='{"data": {"data": ["d1"]}, "more": true}', finish="stop")
        return ModelReply(text='{"data": {"data": []}, "more": false}', finish="stop")

    done_data_arr = run_vision(doc1, data_arr_schema, fake_data_arr, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert "an empty list for `data`" in cont_specs[1].system
    assert "For any other array already returned" in cont_specs[1].system
    assert done_data_arr.completeness["processing"] is True

    sys_obj, _ = build_continue_prompt(
        str_schema, doc1, [1], cursor="c", target_path="data", existing_count=0, scope="document", is_array_target=False
    )
    assert "an empty object (or empty lists) for `data`" in sys_obj


def test_round8_regressions_whitespace_array_omitted_catalog_doc_and_pdfium_error() -> None:
    from unittest.mock import patch
    import pypdfium2 as pdfium
    from kei_exp.kie.extract import retained
    from kei_exp.kie.vision import page_index as page_index_mod

    doc1 = index_pdf(_make_multipage_pdf([["A1", "B1"]]), ocr_words=False)

    # 1. Whitespace-only string `"  "` on a truncated array must NOT coerce to null or close the array.
    cat_ab_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {"id": "f_a", "name": "a", "type": "array", "itemType": "string", "valueSource": "document"},
                {"id": "f_b", "name": "b", "type": "array", "itemType": "string", "valueSource": "document"},
            ],
        }
    )
    ws_calls = 0

    def fake_ws_close(_spec: CallSpec) -> ModelReply:
        nonlocal ws_calls
        ws_calls += 1
        if ws_calls == 1:
            return ModelReply(text='{"data": {"records": [], "document": {"a": ["A1", "cu', finish="length")
        return ModelReply(
            text='{"data": {"records": [], "document": {"a": "  ", "b": []}}, "more": false}',
            finish="stop",
        )

    done_ws = run_vision(doc1, cat_ab_schema, fake_ws_close, VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert any(i["code"] == "invalid_field_value" for i in done_ws.issues)
    assert done_ws.completeness["processing"] is False
    assert retained.document_complete({"completeness": done_ws.completeness, "incomplete_pages": done_ws.incomplete_pages}) is False

    # 2. Complete empty Catalog omitting required `document` stays incomplete; explicit null completes;
    #    empty Catalog without document_nodes still completes.
    done_omitted_doc = run_vision(
        doc1,
        cat_ab_schema,
        lambda _s: ModelReply(text='{"data": {"records": []}, "refs": [], "cursor": null, "more": false}', finish="stop"),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_omitted_doc.completeness["processing"] is False
    assert done_omitted_doc.incomplete_pages == [1]
    assert retained.document_complete({"completeness": done_omitted_doc.completeness, "incomplete_pages": done_omitted_doc.incomplete_pages}) is False

    done_explicit_null = run_vision(
        doc1,
        cat_ab_schema,
        lambda _s: ModelReply(text='{"data": {"records": [], "document": {"a": null, "b": null}}, "refs": [], "cursor": null, "more": false}', finish="stop"),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_explicit_null.completeness["processing"] is True

    cat_no_doc = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [{"id": "f_sku", "name": "sku", "type": "string"}],
        }
    )
    done_no_doc = run_vision(
        doc1,
        cat_no_doc,
        lambda _s: ModelReply(text='{"data": {"records": []}, "refs": [], "cursor": null, "more": false}', finish="stop"),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_no_doc.completeness["processing"] is True

    # 3. PdfiumError on page 2 during indexing (_render_grayscale) and extraction (render_page) isolates page 2.
    pdf2 = _make_multipage_pdf([["Amount 7"], ["Amount 8"]])
    orig_render = pdfium.PdfPage.render
    page_counter = {"n": 0}

    def fail_second_gray(self, *args, **kwargs):
        if kwargs.get("grayscale"):
            page_counter["n"] += 1
            raise pdfium.PdfiumError("simulated grayscale bitmap failure")
        return orig_render(self, *args, **kwargs)

    with patch.object(pdfium.PdfPage, "render", fail_second_gray):
        doc_gray_err = index_pdf(pdf2, ocr_words=True)
    assert doc_gray_err.num_pages == 2 and doc_gray_err.error is None

    doc_err = index_pdf(pdf2, ocr_words=False)
    num_schema = Schema.model_validate(
        {
            "recordDescription": "Num",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_x", "name": "x", "type": "integer"}],
        }
    )
    orig_render_page = doc_err.render_page

    def fail_page2_render(page_no: int, **kwargs):
        if page_no == 2:
            raise pdfium.PdfiumError("simulated color bitmap failure")
        return orig_render_page(page_no, **kwargs)

    called_pages: list[tuple[int, ...]] = []
    with patch.object(doc_err, "render_page", side_effect=fail_page2_render):
        done_pdfium_err = run_vision(
            doc_err,
            num_schema,
            lambda s: (called_pages.append(s.pages), ModelReply(text='{"data": {"x": 7}}', finish="stop"))[1],
            VisionOptions(max_pages_per_window=2),
        )
    assert called_pages == [(1,)]
    assert done_pdfium_err.records[0]["x"] == 7
    assert done_pdfium_err.incomplete_pages == [2]
    assert done_pdfium_err.completeness["processing"] is False


def test_round10_regressions_doc_array_children_null_items_article_doc_envelope_and_page_load() -> None:
    import re
    from unittest.mock import patch
    import pypdfium2 as pdfium
    from kei_exp.kie.extract import retained
    from kei_exp.kie.vision.reply import parse_model_reply

    doc1 = index_pdf(_make_multipage_pdf([["Alpha One", "Beta Two"]]), ocr_words=False)

    # 1. Catalog document object-array missing required child or containing [null] emits invalid_field_value,
    #    stays incomplete, and never closes or completes document.d.
    cat_doc_obj_arr = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {
                    "id": "f_d",
                    "name": "d",
                    "type": "array",
                    "valueSource": "document",
                    "children": [
                        {"id": "f_a", "name": "a", "type": "string"},
                        {"id": "f_b", "name": "b", "type": "string"},
                    ],
                },
            ],
        }
    )
    done_missing_child = run_vision(
        doc1,
        cat_doc_obj_arr,
        lambda _s: ModelReply(
            text='{"data":{"records":[],"document":{"d":[{"a":"A"}]}},"more":false}',
            finish="stop",
        ),
        VisionOptions(max_pages_per_window=1),
    )
    assert any(i["code"] == "invalid_field_value" for i in done_missing_child.issues)
    assert done_missing_child.completeness["processing"] is False
    assert done_missing_child.incomplete_pages == [1]
    assert (
        retained.document_complete(
            {"completeness": done_missing_child.completeness, "incomplete_pages": done_missing_child.incomplete_pages}
        )
        is False
    )

    for bad_cont in (
        '{"data":{"records":[],"document":{"d":[{"a":"A2"}]}},"more":false}',
        '{"data":{"records":[],"document":{"d":[null]}},"more":false}',
    ):
        seq = iter(
            [
                ModelReply(text='{"data":{"records":[],"document":{"d":[{"a":"A1","b":"B1"},{"a":"cu', finish="length"),
                ModelReply(text=bad_cont, finish="stop"),
                ModelReply(text='{"data":{"records":[],"document":{"d":[]}},"more":false}', finish="stop"),
            ]
        )
        done_bad_cont = run_vision(
            doc1,
            cat_doc_obj_arr,
            lambda _s: next(seq),
            VisionOptions(max_pages_per_window=1, max_continuations=2),
        )
        assert any(i["code"] == "invalid_field_value" for i in done_bad_cont.issues)
        assert done_bad_cont.completeness["processing"] is False
        assert done_bad_cont.incomplete_pages == [1]

    done_valid_child = run_vision(
        doc1,
        cat_doc_obj_arr,
        lambda _s: ModelReply(
            text='{"data":{"records":[],"document":{"d":[{"a":"A","b":null}]}},"more":false}',
            finish="stop",
        ),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_valid_child.completeness["processing"] is True
    assert done_valid_child.document_values["d"] == [{"a": "A", "b": None}]

    # 2. Article omitting valueSource="document" field stays incomplete; explicit null completes.
    art_doc_schema = Schema.model_validate(
        {
            "recordDescription": "Article",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_sku", "name": "sku", "type": "string"},
                {"id": "f_name", "name": "name", "type": "string", "valueSource": "document"},
            ],
        }
    )
    done_art_omitted = run_vision(
        doc1,
        art_doc_schema,
        lambda _s: ModelReply(text='{"data":{"sku":"S1"},"more":false}', finish="stop"),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_art_omitted.completeness["processing"] is False
    assert done_art_omitted.incomplete_pages == [1]

    done_art_null = run_vision(
        doc1,
        art_doc_schema,
        lambda _s: ModelReply(text='{"data":{"sku":"S1","name":null},"more":false}', finish="stop"),
        VisionOptions(max_pages_per_window=1),
    )
    assert done_art_null.completeness["processing"] is True

    # 3. Strict envelope typing rejects malformed refs/more/cursor instead of coercing.
    for bad_env in (
        '{"data":{"sku":"S1"},"more":"false"}',
        '{"data":{"sku":"S1"},"refs":"bad"}',
        '{"data":{"sku":"S1"},"cursor":123}',
    ):
        parsed = parse_model_reply(bad_env, expected_root="object", finish="stop")
        assert parsed.ok is False, bad_env
        done_bad_env = run_vision(
            doc1,
            art_doc_schema,
            lambda _s, payload=bad_env: ModelReply(text=payload, finish="stop"),
            VisionOptions(max_pages_per_window=1),
        )
        assert done_bad_env.completeness["processing"] is False
        assert done_bad_env.incomplete_pages == [1]

    # 4. Real 3-page PDF with middle /Kids entry replaced by `0 0 R` preserves physical numbering & isolates page 2.
    pdf3 = _make_multipage_pdf([["PageOne 11"], ["PageTwo 22"], ["PageThree 33"]])
    m_kids = re.search(rb"/Kids\s*\[\s*(\d+\s+0\s+R)\s+(\d+\s+0\s+R)\s+(\d+\s+0\s+R)\s*\]", pdf3)
    assert m_kids is not None
    null_mid = b"0 0 R".ljust(len(m_kids.group(2)), b" ")
    broken_pdf3 = pdf3[: m_kids.start(2)] + null_mid + pdf3[m_kids.end(2) :]
    doc3_broken = index_pdf(broken_pdf3, ocr_words=False)
    assert doc3_broken.error is None
    assert doc3_broken.num_pages == 3
    assert [p.page for p in doc3_broken.pages] == [1, 2, 3]
    assert doc3_broken.get_page(2).load_error is not None
    assert "PageOne" in doc3_broken.get_page(1).reading_order_text
    assert "PageThree" in doc3_broken.get_page(3).reading_order_text

    seen_pages_broken: list[tuple[int, ...]] = []
    num_schema = Schema.model_validate(
        {
            "recordDescription": "Num",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_x", "name": "x", "type": "integer"}],
        }
    )
    done_broken = run_vision(
        doc3_broken,
        num_schema,
        lambda s: (seen_pages_broken.append(s.pages), ModelReply(text='{"data":{"x":11}}', finish="stop"))[1],
        VisionOptions(max_pages_per_window=3),
    )
    assert seen_pages_broken == [(1,), (3,)]
    assert done_broken.records[0]["x"] == 11
    assert done_broken.incomplete_pages == [2]
    assert done_broken.completeness["processing"] is False

    # 5. Injected PdfiumError from get_textpage() on page 2 isolates page 2 without aborting index_pdf().
    orig_get_textpage = pdfium.PdfPage.get_textpage
    tp_calls = {"n": 0}

    def fail_second_textpage(self, *args, **kwargs):
        tp_calls["n"] += 1
        if tp_calls["n"] == 2:
            raise pdfium.PdfiumError("simulated textpage failure")
        return orig_get_textpage(self, *args, **kwargs)

    with patch.object(pdfium.PdfPage, "get_textpage", fail_second_textpage):
        doc3_tp_err = index_pdf(pdf3, ocr_words=False)
    assert doc3_tp_err.error is None
    assert doc3_tp_err.num_pages == 3
    assert doc3_tp_err.get_page(1).load_error is None
    assert doc3_tp_err.get_page(2).load_error is not None
    assert doc3_tp_err.get_page(3).load_error is None
    assert "PageThree" in doc3_tp_err.get_page(3).reading_order_text


def test_round11_bare_replies_without_data_rejected() -> None:
    from kei_exp.kie.vision.reply import parse_model_reply

    doc1 = index_pdf(_make_multipage_pdf([["Balance 100"]]), ocr_words=False)
    cat_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [{"id": "f_bal", "name": "balance", "type": "number"}],
        }
    )
    art_schema = Schema.model_validate(
        {
            "recordDescription": "Article",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_sku", "name": "sku", "type": "string"}],
        }
    )
    for payload, schema in (
        ('{"records":[{"balance":100}],"more":true,"cursor":"next"}', cat_schema),
        ('{"records":[{"balance":100}],"more":"false","refs":"bad","cursor":123}', cat_schema),
        ('{"sku":"S1","more":true}', art_schema),
    ):
        assert parse_model_reply(payload, expected_root="object", finish="stop").ok is False, payload
        assert parse_model_reply(payload, expected_root="object", finish="length").ok is False, payload
        done = run_vision(
            doc1,
            schema,
            lambda _s, p=payload: ModelReply(text=p, finish="stop"),
            VisionOptions(max_pages_per_window=1),
        )
        assert done.completeness["processing"] is False, payload
        assert done.completeness["processing"] is False, payload
        assert done.incomplete_pages == [1], payload


def test_round12_structural_salvage_and_rotated_upright_run_vision() -> None:
    import io
    from pypdf import PdfReader, PdfWriter
    from kei_exp.kie.vision.reply import parse_model_reply

    doc1 = index_pdf(_make_multipage_pdf([["Balance 100"]]), ocr_words=False)

    # 1. Truncated nested "data" and invalid completed top-level metadata before "data" must fail salvage.
    for payload in (
        '{"records":[{"data":{"records":[{"balance":100}],"document":{"amount":100}}}',
        '{"meta":{"data":{"total":7}},"total":1',
        '{"more":"false","refs":"bad","cursor":123,"data":{"records":[{"balance":100}],"document":{"amount":100}}',
    ):
        assert parse_model_reply(payload, expected_root="object", finish="length").ok is False, payload

    art_nested_schema = Schema.model_validate(
        {
            "recordDescription": "Nested",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_total", "name": "total", "type": "integer"},
                {
                    "id": "f_meta",
                    "name": "meta",
                    "type": "object",
                    "children": [
                        {
                            "id": "f_data",
                            "name": "data",
                            "type": "object",
                            "children": [{"id": "f_mt", "name": "total", "type": "integer"}],
                        }
                    ],
                },
            ],
        }
    )
    seq = iter(
        [
            ModelReply(text='{"meta":{"data":{"total":7}},"total":1', finish="length"),
            ModelReply(text='{"data":{"meta":null},"more":false}', finish="stop"),
        ]
    )
    done_nested = run_vision(
        doc1,
        art_nested_schema,
        lambda _s: next(seq),
        VisionOptions(max_pages_per_window=1, max_continuations=1),
    )
    assert done_nested.completeness["processing"] is False
    assert done_nested.incomplete_pages == [1]

    # 2. Rotated upright pages (90, 180, 270) through run_vision ground Acme & 4100.25 and abstain on items=1.
    base_pdf = _make_multipage_pdf([["Vendor: Acme", "Balance 4100.25"]])
    bal_schema = Schema.model_validate(
        {
            "recordDescription": "Bal",
            "recordScope": "document",
            "schemaNodes": [
                {"id": "f_vendor", "name": "vendor", "type": "string"},
                {"id": "f_balance", "name": "balance", "type": "number"},
                {"id": "f_items", "name": "items", "type": "integer"},
            ],
        }
    )
    for rot in (90, 180, 270):
        r = PdfReader(io.BytesIO(base_pdf))
        w = PdfWriter()
        pg = r.pages[0]
        pg.rotate(rot)
        pg.transfer_rotation_to_content()
        pg.rotate((-rot) % 360)
        w.add_page(pg)
        b = io.BytesIO()
        w.write(b)
        rot_doc = index_pdf(b.getvalue(), ocr_words=False)
        done_rot = run_vision(
            rot_doc,
            bal_schema,
            lambda _s: ModelReply(
                text='{"data":{"vendor":"Acme","balance":4100.25,"items":1},"refs":[["vendor",1,1,1],["balance",1,2,2],["items",1,2,2]],"more":false}',
                finish="stop",
            ),
            VisionOptions(max_pages_per_window=1),
        )
        assert done_rot.completeness["processing"] is True, rot
        by_f = {lk["path"][-1]: lk for lk in done_rot.links}
        assert by_f["vendor"].get("boxes_pt") and by_f["vendor"]["support"] == "literal", rot
        assert by_f["balance"].get("boxes_pt") and by_f["balance"]["support"] == "literal", rot
        assert not by_f["items"].get("boxes_pt") and by_f["items"]["support"] == "supporting", rot


def test_round13_eof_metadata_empty_data_dup_key_junk_and_direct_attempts(tmp_path: Path) -> None:
    from kei_exp.kie.extract import llm, run as extract_run
    from kei_exp.kie.passages import Evidence
    from kei_exp.kie.vision.reply import parse_model_reply

    # 1. EOF/mid-token invalid metadata, empty data, duplicate top-level data, and trailing junk all fail salvage.
    for bad in (
        '{"data":{"bal":99},"more":"false"',
        '{"data":{"bal":99},"cursor":123',
        '{"data":{"bal":99},"refs":"bad"',
        '{"data":{"bal":99},"more":"fa',
        '{"data":{}',
        '{"data":{"bal":99},"data":{"bal":1',
        '{"data":{"bal":99}} junk',
    ):
        assert parse_model_reply(bad, expected_root="object", finish="length").ok is False, bad

    doc1 = index_pdf(_make_multipage_pdf([["Balance 99"]]), ocr_words=False)
    bal_schema = Schema.model_validate(
        {
            "recordDescription": "Bal",
            "recordScope": "document",
            "schemaNodes": [{"id": "f_bal", "name": "bal", "type": "number"}],
        }
    )
    for bad in (
        '{"data":{"bal":99},"more":"false"',
        '{"data":{"bal":99},"cursor":123',
        '{"data":{"bal":99},"refs":"bad"',
    ):
        seq = iter([ModelReply(text=bad, finish="length"), ModelReply(text='{"data":{},"more":false}', finish="stop")])
        done = run_vision(doc1, bal_schema, lambda _s: next(seq), VisionOptions(max_pages_per_window=1, max_continuations=1))
        assert done.completeness["processing"] is False, bad
        assert done.incomplete_pages == [1], bad

    # 2. Direct-chat _dispatch_vision preserves refused retry attempts in `calls`.
    pdf_bytes = _make_multipage_pdf([["Vendor: Acme"]])
    (tmp_path / "input.pdf").write_bytes(pdf_bytes)
    req = extract_run.ExtractRequest.model_validate(
        {
            "schema": {
                "recordDescription": "V",
                "recordScope": "document",
                "schemaNodes": [{"id": "f_vendor", "name": "vendor", "type": "string"}],
            },
            "options": {"strategy": "article", "reader": "vision-v1"},
        }
    )

    class _RetryingChat:
        model = "fake-vision"

        def complete(self, *, system, user, schema, max_tokens=None, images=None):
            return llm.Reply(
                text='{"data":{"vendor":"Acme"},"refs":[["vendor",1,1,1]],"more":false}',
                input_tokens=20,
                output_tokens=10,
                finish="stop",
                seconds=0.1,
                attempts=("HTTP 400: json_schema unsupported",),
            )

    ev = Evidence(run_id="r13", generation="g13", digest="d" * 64, source_name="v.pdf", page_count=1, passages=())
    res = extract_run._dispatch_vision(tmp_path, ev, req, extract_run.Router(_RetryingChat(), _RetryingChat()))
    assert len(res["calls"]) == 2
    assert res["calls"][0]["ok"] is False and "json_schema unsupported" in res["calls"][0]["error"]
    assert res["calls"][1]["ok"] is True


def test_round14_duplicate_keys_and_strict_salvage_metadata() -> None:
    from kei_exp.kie.vision.reply import parse_model_reply

    # 1. Complete duplicate top-level and nested keys are rejected on both stop and length finishes.
    for dup in (
        '{"data":{"bal":99},"data":{"bal":1}}',
        '{"data":{"bal":99,"bal":1}}',
    ):
        for fin in ("stop", "length"):
            assert parse_model_reply(dup, expected_root="object", finish=fin).ok is False, (dup, fin)

    # 2. Corrupt truncated replies with finish="length" never salvage.
    for bad in (
        '{"data":{"records":[{"sku":"A1"}],"document":{"bal":99}},"more":foo',
        '{"data":{"records":[{"sku":"A1"}]},"more":falseQ',
        '{"data":{"records":[{"sku":"A1"}]},"more":nope',
        '{"data":{"records":[{"sku":"A1"}]},"more":nulx',
        '{"data":{"records":[{"sku":"A1"}]},"more":true false',
        '{"data":{"records":[{"sku":"A1"}]},"cursor":not',
        '{"data":{"records":[{"sku":"A1"}]},"refs":[wrong',
        '{"data":{"records":[{"sku":"A1"}]} garbage',
        '{"data":{"records":[{"sku":"A1"}]},"refs":[["records[0].sku",1]] xx',
        '{"data":{"records":[{"sku":"A1"}]},}',
    ):
        assert parse_model_reply(bad, expected_root="object", finish="length").ok is False, bad

    # 3. Genuine mid-token / EOF truncations with finish="length" still salvage cleanly.
    p_more = parse_model_reply('{"data":{"records":[{"sku":"A1"}]},"more":fa', expected_root="object", finish="length")
    assert p_more.ok is True and p_more.salvaged is True

    p_cur = parse_model_reply('{"data":{"records":[{"sku":"A1"}]},"cursor":"page-1-', expected_root="object", finish="length")
    assert p_cur.ok is True and p_cur.salvaged is True

    p_refs = parse_model_reply(
        '{"data":{"records":[{"sku":"A1"}]},"refs":[["records[0].sku",1],["records[1',
        expected_root="object",
        finish="length",
    )
    assert p_refs.ok is True and p_refs.salvaged is True
    assert p_refs.refs == [["records[0].sku", 1]]

    for num_trunc in ('{"data":{"a":1,"b":12.', '{"data":{"a":1,"b":12e-'):
        p_num = parse_model_reply(num_trunc, expected_root="object", finish="length")
        assert p_num.ok is True and p_num.salvaged is True and p_num.data == {"a": 1}, num_trunc

    p_refs2 = parse_model_reply(
        '{"data":{"records":[{"sku":"A1"}]},"refs":[["records[0].sku",1],["records[1",2',
        expected_root="object",
        finish="length",
    )
    assert p_refs2.ok is True and p_refs2.salvaged is True
    assert p_refs2.refs == [["records[0].sku", 1]]

    for bad_inner in (
        '{"data":{"records":[{"sku":"A1"}]},"refs":[["records[0].sku",1],["records[1",2 junk',
        '{"data":{"a":1,"b":foo',
    ):
        assert parse_model_reply(bad_inner, expected_root="object", finish="length").ok is False, bad_inner


def test_round15_strict_data_array_tails_number_tails_prefix_dups_and_leading_junk() -> None:
    from kei_exp.kie.vision.reply import parse_model_reply

    for bad in (
        '{"refs":[["records[0].sku",1,1,1]],"data":{"records":[{"sku":"ABC123"},wrong]}}',
        '{"data":{"a":1,"b":12.3.',
        '{"data":{"a":1,"b":1e4e-',
        '{"data":{"a":1},"refs":[{"k":1,"k":2',
        'junk {"data":{"a":1}}',
    ):
        assert parse_model_reply(bad, expected_root="object", finish="length").ok is False, bad

    doc = index_pdf(_make_multipage_pdf([["SKU ABC123"]]), ocr_words=False)
    cat_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [{"id": "f_sku", "name": "sku", "type": "string"}],
        }
    )
    seq = iter(
        [
            ModelReply(
                text='{"refs":[["records[0].sku",1,1,1]],"data":{"records":[{"sku":"ABC123"},wrong]}}',
                finish="length",
            ),
            ModelReply(text='{"data":{"records":[]}}', finish="stop"),
        ]
    )
    done = run_vision(doc, cat_schema, lambda _s: next(seq), VisionOptions(max_pages_per_window=1, max_continuations=1))
    assert done.completeness["processing"] is False
    assert done.records == []
    assert done.incomplete_pages == [1]


def test_round16_trailing_ws_non_json_ws_surrogate_dups_and_open_fence() -> None:
    from kei_exp.kie.vision.reply import parse_model_reply

    for bad in (
        '{"data":{"a":1,"b":12e- ',
        '{"data":{"a":1},"more":fa ',
        '{"data":{"a":1},"refs":[{"\\ud83d\\ude00":1,"\U0001f600":2',
        '{"data":{"a":1,"b":[1,\f2]}}junk',
        '{"data":{"a":1,"b":[1,\u00a02',
        '{"refs":[["records[0].sku",1,1,1]],"data":{"records":[{"sku":"ABC123"},12e- ',
    ):
        assert parse_model_reply(bad, expected_root="object", finish="length").ok is False, bad

    assert parse_model_reply('{"data":{"a":1}}\f', expected_root="object", finish="stop").ok is False

    fenced = parse_model_reply(
        '```json\n{"data":{"records":[{"sku":"A1"},{"sku":"cut',
        expected_root="object",
        finish="length",
    )
    assert fenced.ok is True and fenced.salvaged is True
    assert fenced.data == {"records": [{"sku": "A1"}]}

    for fin in ("stop", "length"):
        ok_ws = parse_model_reply('{"data":{"a":1}} ', expected_root="object", finish=fin)
        assert ok_ws.ok is True and ok_ws.salvaged is False and ok_ws.data == {"a": 1}, fin


def test_round17_closed_fence_and_discarded_surrogates() -> None:
    from kei_exp.kie.vision.reply import parse_model_reply

    for bad in (
        '```json\n{"data":{"a":1,"b":12e- \n```',
        '```json\n{"data":{"a":1,"b":12e-\n```',
        r'{"data":{"a":1},"refs":["\ud800"',
        r'{"data":{"a":1},"refs":[{"k":"\ud800\u00',
        r'{"data":{"a":1},"refs":[{"k":"\ud800\ud8',
        r'{"data":{"a":1,"b":"\ud800"',
    ):
        assert parse_model_reply(bad, expected_root="object", finish="length").ok is False, bad

    for fin in ("stop", "length"):
        ok_f = parse_model_reply('```json\n{"data":{"a":1}}\n```', expected_root="object", finish=fin)
        assert ok_f.ok is True and ok_f.salvaged is False and ok_f.data == {"a": 1}, fin

    ok_sur = parse_model_reply(r'{"data":{"a":1},"refs":[{"k":"\ud800\udc', expected_root="object", finish="length")
    assert ok_sur.ok is True and ok_sur.salvaged is True and ok_sur.data == {"a": 1}

    doc = index_pdf(_make_multipage_pdf([["SKU ABC123"]]), ocr_words=False)
    cat_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [{"id": "f_sku", "name": "sku", "type": "string"}],
        }
    )
    for bad_first in (
        '```json\n{"data":{"records":[{"sku":"ABC123"}],"b":12e- \n```',
        r'{"data":{"records":[{"sku":"ABC123"}]},"refs":["\ud800"',
    ):
        seq = iter([ModelReply(text=bad_first, finish="length"), ModelReply(text='{"data":{"records":[]}}', finish="stop")])
        done = run_vision(doc, cat_schema, lambda _s: next(seq), VisionOptions(max_pages_per_window=1, max_continuations=1))
        assert done.completeness["processing"] is False, bad_first
        assert done.records == [], bad_first
        assert done.incomplete_pages == [1], bad_first


def test_round18_impossible_prefixes_surrogates_and_linear_fence() -> None:
    import time
    from kei_exp.kie.vision.reply import parse_model_reply

    for bad in (
        r'{"data":{"a":1},"refs":["\udc',
        r'{"data":{"a":1},"refs":["\udf',
        r'{"data":{"a":1},"ref\u00F',
        r'{"data":{"a":1},"refs\u',
        '{"data":{"a":1},"refs\\',
        r'{"data":{"a":1},"ref\ud83d',
        r'{"data":{"a":1},"refs":[],"more":true,"cursor":"x",',
        r'{"data":{"a":1},"refs":[],"more":true,"cursor":"x", ',
        r'{"data":{"a":1},"cursor":"\ud800"',
    ):
        assert parse_model_reply(bad, expected_root="object", finish="length").ok is False, bad

    for good in (
        r'{"data":{"a":1},"ref\u007',
        '{"data":{"a":1},"ref\\',
        r'{"data":{"a":1},"refs":[],"more":true,"cursor":"x"',
    ):
        parsed = parse_model_reply(good, expected_root="object", finish="length")
        assert parsed.ok is True and parsed.salvaged is True and parsed.data == {"a": 1}, good

    doc = index_pdf(_make_multipage_pdf([["SKU ABC123"]]), ocr_words=False)
    cat_schema = Schema.model_validate(
        {
            "recordDescription": "Items",
            "recordScope": "records",
            "schemaNodes": [{"id": "f_sku", "name": "sku", "type": "string"}],
        }
    )
    for bad_first in (
        r'{"data":{"records":[{"sku":"ABC123"}]},"refs":["\udc',
        r'{"data":{"records":[{"sku":"ABC123"}]},"ref\u00F',
        r'{"data":{"records":[{"sku":"ABC123"}]},"refs":[],"more":true,"cursor":"x",',
    ):
        seq = iter([ModelReply(text=bad_first, finish="length"), ModelReply(text='{"data":{"records":[]}}', finish="stop")])
        done = run_vision(doc, cat_schema, lambda _s: next(seq), VisionOptions(max_pages_per_window=1, max_continuations=1))
        assert done.completeness["processing"] is False, bad_first
        assert done.records == [], bad_first
        assert done.incomplete_pages == [1], bad_first

    for prefix in ("```json\n", "```\n"):
        t0 = time.perf_counter()
        res = parse_model_reply(prefix + " " * 20000, expected_root="object", finish="length")
        elapsed = time.perf_counter() - t0
        assert res.ok is False
        assert elapsed < 0.1, (prefix, elapsed)


def test_repeated_paths_favor_the_precise_in_window_printing_regardless_of_ref_order():
    doc = index_pdf(_make_multipage_pdf([["Item A-07"], ["Continued A-07:", "Notes"]]), ocr_words=False)
    tree = Schema(recordDescription="Items", recordScope="records", schemaNodes=[
        {"id": "code", "name": "code", "type": "string", "recordIdentity": True},
    ])
    refs = [["records[0].code", 1, 1, 1], ['records[0]["code"]', 2, 1, 2], ["records[00].code", 2]]
    for order in (refs, list(reversed(refs))):
        raw = json.dumps({"data": {"records": [{"code": "A-07"}]}, "refs": order})
        result = run_vision(doc, tree, lambda _: ModelReply(raw, "stop"))
        assert len(result.links) == 1
        assert result.links[0]["page"] == 1 and result.links[0]["support"] == "literal"


def test_catalog_stops_on_a_repeated_cursor_but_keeps_distinct_occurrences():
    doc = index_pdf(_make_multipage_pdf([["Tag", "Tag", "Tag"]]), ocr_words=False)
    schema = Schema(recordDescription="Tags", recordScope="records",
                    schemaNodes=[{"id": "t", "name": "tag", "type": "string"}])

    def answer(line, cursor, more=True):
        return ModelReply(json.dumps({"data": {"records": [{"tag": "Tag"}]},
                                      "refs": [["records[0]", 1, line]], "cursor": cursor, "more": more}))

    first, second = answer(1, "same"), answer(2, "same")
    for chain, count in (([first, first], 1), ([first, answer(1, "changed")], 1), ([first, second, first], 2)):
        replies = iter(chain)
        done = run_vision(doc, schema, lambda _: next(replies))
        assert len(done.records) == count and len(done.calls) == len(chain)
        assert not done.completeness["processing"] and done.incomplete_pages == [1]
        assert done.issues == [{"code": "repeated_continuation", "pages": [1]}]

    replies = iter([first, second, answer(3, None, False)])
    done = run_vision(doc, schema, lambda _: next(replies))
    assert done.completeness["processing"] and len(done.records) == 3
    assert [s["line"] for s in done.record_scopes.values()] == [1, 2, 3]


def test_unchanged_list_cannot_advance_by_citing_unoffered_lines():
    from kei_exp.kie.vision.reply import checkpoint_text

    doc = index_pdf(_make_multipage_pdf([["Tag"], ["Tag", "Tag"]]), ocr_words=False)
    schema = Schema(recordDescription="Tags", recordScope="document", schemaNodes=[
        {"id": "t", "name": "tag.list", "type": "array", "itemType": "string"}])

    def send(spec):
        def answer(page, line, end=False):
            return json.dumps({"data": {"tag.list": ["Tag"]}, "refs": [['["tag.list"][0]', page, line]],
                               "more": not end})

        if spec.stage == "extract":
            return ModelReply(answer(2, 90))
        # A non-existent line can still cite the page. It cannot prove a second occurrence.
        def accepted(text):
            return checkpoint_text(text, "stop", spec.stage, spec.response_schema, len(spec.pages), spec.reply_policy)

        assert accepted(answer(2, 91)) is None
        assert accepted(answer(2, 1)) and accepted(answer(1, 90))
        return ModelReply(answer(2, 91))

    done = run_vision(doc, schema, send)
    assert done.records == [{"tag.list": ["Tag"]}]
    assert done.issues == [{"code": "repeated_continuation", "pages": [1, 2]}]


def test_final_list_repeating_a_prefix_warns_but_preserves_genuine_occurrences():
    doc = index_pdf(_make_multipage_pdf([["Alpha", "Alpha", "Beta"]]), ocr_words=False)
    schema = Schema(recordDescription="Names", recordScope="document",
                    schemaNodes=[{"id": "n", "name": "names", "type": "array", "itemType": "string"}])

    def answer(items, line, more=False):
        refs = [["names[0]", 1, line, line]] if line else []
        return ModelReply(json.dumps({"data": {"names": items}, "refs": refs, "more": more}))

    for final in (["Alpha"], ["Alpha", "Beta"]):
        for first, last in ((0, 0), (1, 1), (1, 2)):
            replies = iter([answer(["Alpha"], first, True), answer(final, last)])
            done = run_vision(doc, schema, lambda _: next(replies))
            assert done.completeness["processing"]
            assert done.records == [{"names": ["Alpha", *final]}]
            assert done.issues == ([{"code": "possible_repeated_prefix", "path": ["names"], "pages": [1]}]
                                   if first == last else [])


def test_article_list_uniqueness_is_explicit_and_compares_complete_items_across_windows():
    doc = index_pdf(_make_multipage_pdf([["Rome", "Alpha", "7"], ["Paris"], ["ROME", "Alpha", "8", "Oslo"]]),
                    ocr_words=False)
    fields = [
        {"id": "name", "name": "code", "type": "string"},
        {"id": "units", "name": "units", "type": "array", "itemType": "integer", "uniqueItems": True},
    ]
    for unique in (False, True):
        rule = {"uniqueItems": True} if unique else {}
        schema = Schema(recordDescription="Cities", recordScope="document", schemaNodes=[
            {"id": "list", "name": "cities", "type": "array", "itemType": "string",
             "description": "Only unique cities", **rule},
            {"id": "obs", "name": "rows", "type": "array", "children": fields, **rule},
            {"id": "raw", "name": "printed", "type": "array", "itemType": "verbatim-string",
             "valueSource": "document", **rule},
        ])

        def answer(spec):
            page, = spec.pages
            names = {1: ["Rome"], 2: ["Paris"], 3: ["ROME", "Oslo"]}[page]
            rows = {1: [{"code": "Alpha", "units": [7, 7]}], 2: [],
                    3: [{"code": "Alpha", "units": [7]}, {"code": "Alpha", "units": [8]}]}[page]
            refs = [[key, page] for key in ("cities", "rows", "printed")]
            return ModelReply(json.dumps({"data": {"cities": names, "rows": rows, "printed": names}, "refs": refs}))

        done = run_vision(doc, schema, answer, VisionOptions(max_pages_per_window=1), start_page=3)
        assert done.completeness["processing"]
        record, = done.records
        assert record["cities"] == (["Rome", "Paris", "Oslo"] if unique else ["Rome", "Paris", "ROME", "Oslo"])
        assert done.document_values["printed"] == ["Rome", "Paris", "ROME", "Oslo"]
        assert [item["units"] for item in record["rows"]] == ([[7], [8]] if unique else [[7], [7], [8]])
        cities = [(link["path"][-1], link["page"]) for link in done.links if "cities" in link["path"]]
        assert cities == ([(0, 1), (1, 2), (0, 3), (2, 3)] if unique else [(0, 1), (1, 2), (2, 3), (3, 3)])
        last = next(link for link in done.links if link["text"] == "8")
        assert last["path"] == ["records", 0, "rows", 1 if unique else 2, "units", 0]
        assert sum(link["text"] == "7" for link in done.links) == 1


def test_unique_article_items_preserve_lossy_readings_and_remap_nested_document_links():
    schema = Schema(recordDescription="Readings", recordScope="document", schemaNodes=[
        {"id": "l", "name": "rows", "type": "array", "uniqueItems": True, "valueSource": "document", "children": [
            {"id": "n", "name": "amount", "type": "number"},
            {"id": "c", "name": "codes", "type": "array", "itemType": "string", "uniqueItems": True},
        ]}
    ])
    doc = index_pdf(_make_multipage_pdf([["Alpha"], ["Beta", "Gamma"]]), ocr_words=False)

    def answer(spec):
        page, = spec.pages
        rows = ('[{"amount":1.00000000000000001,"codes":["Alpha"]},'
                '{"amount":1.00000000000000002,"codes":["Alpha"]},'
                '{"amount":null,"codes":["Alpha"]}]' if page == 1 else
                '[{"amount":null,"codes":["Alpha"]},{"amount":null,"codes":["Beta","Beta","Gamma"]}]')
        return ModelReply('{"data":{"rows":' + rows + '},"refs":[["rows",' + str(page) + ']]}')

    done = run_vision(doc, schema, answer, VisionOptions(max_pages_per_window=1))
    assert done.incomplete_pages == [1]
    assert [row["codes"] for row in done.document_values["rows"]] == [["Alpha"]] * 3 + [["Beta", "Gamma"]]
    gamma = next(link for link in done.links if link["text"] == "Gamma")
    assert gamma["path"] == ["document_values", "rows", 3, "codes", 1]


def test_article_uniqueness_requires_a_true_array_flag_and_never_changes_catalog():
    import pytest

    node = {"id": "c", "name": "cities", "type": "array", "itemType": "string"}
    for invalid in [dict(node, uniqueItems=value) for value in (None, False, 1, "true")] + [
        {"id": "c", "name": "code", "type": "string", "uniqueItems": True}
    ]:
        with pytest.raises(ValueError, match="uniqueItems"):
            Schema(recordDescription="Cities", schemaNodes=[invalid])

    schema = Schema(recordDescription="Rows", recordScope="records", schemaNodes=[dict(node, uniqueItems=True)])
    doc = index_pdf(_make_multipage_pdf([["Rome", "Rome"]]), ocr_words=False)
    done = run_vision(doc, schema, lambda _: ModelReply('{"data":{"records":[{"cities":["Rome","Rome"]}]}}'))
    assert done.records == [{"cities": ["Rome", "Rome"]}]


def test_repeated_truncated_article_does_not_duplicate_a_list():
    doc = index_pdf(_make_multipage_pdf([["Red", "Red"]]), ocr_words=False)
    schema = Schema(recordDescription="Colors", recordScope="document",
                    schemaNodes=[{"id": "c", "name": "colors", "type": "array", "itemType": "string"}])
    reply = ModelReply('{"data":{"colors":["Red","Red","cut', finish="length")
    done = run_vision(doc, schema, lambda _: reply)
    assert done.records == [{"colors": ["Red", "Red"]}]
    assert done.incomplete_pages == [1] and len(done.calls) == 2


def test_invalid_reply_diagnostics_never_reproduce_provider_controlled_fields():
    doc = index_pdf(_make_multipage_pdf([["Example"]]), ocr_words=False)
    schema = Schema(recordDescription="Title", recordScope="document",
                    schemaNodes=[{"id": "t", "name": "title", "type": "string"}])
    marker = "synthetic-private-excerpt"
    for reply in (
        ModelReply('{"data": {}, "synthetic-private-excerpt": 0}'),
        ModelReply('{"data": {"synthetic-private-excerpt": 1, "synthetic-private-excerpt": 2}}'),
        ModelReply('{"data": {"title": "Example"}}', finish=marker, input_tokens=marker, output_tokens=marker),
    ):
        result = run_vision(doc, schema, lambda _: reply)
        assert not result.completeness["processing"]
        assert result.records == [{"title": None}]
        assert marker not in repr(result)


def test_article_requires_explicit_nulls_for_absence_even_with_plain_json():
    doc = index_pdf(_make_multipage_pdf([["Alpha"]]), ocr_words=False)
    schema = Schema.model_validate({"recordDescription": "Report", "recordScope": "document",
                                    "schemaNodes": [{"id": name, "name": name, "type": "string"}
                                                    for name in ("first", "second")]})

    def read(data):
        return run_vision(doc, schema, lambda _: ModelReply(json.dumps(
            {"data": data, "refs": [["first", 1, 1, 1]], "more": False, "cursor": None}
        )))

    missing = read({"first": "Alpha"})
    assert missing.records == [{"first": "Alpha", "second": None}]
    assert missing.incomplete_pages == [1] and not missing.completeness["processing"]
    assert {"code": "missing_fields", "pages": [1], "count": 1} in missing.issues
    absent = read({"first": "Alpha", "second": None})
    assert absent.completeness["processing"] and not absent.incomplete_pages


def test_free_text_presentation_does_not_override_verbatim_or_label_semantics():
    tree = Schema(recordDescription="Book", recordScope="document", schemaNodes=[
        {"id": "t", "name": "title", "type": "string"},
        {"id": "q", "name": "quotation", "type": "verbatim-string"},
        {"id": "s", "name": "status", "type": "string", "allowedValues": ["X", "x"]},
        {"id": "u", "name": "unchecked", "type": "string", "evidencePolicy": "unverified"},
    ])
    doc = index_pdf(_make_multipage_pdf([["Annual Report", "Alpha"], ["ANNUAL REPORT", "Alpha"]]))
    texts = iter([("Annual Report", "X"), ("ANNUAL  REPORT", "x")])

    def send(spec):
        text, label = next(texts)
        return ModelReply(json.dumps({"data": {"title": text, "quotation": text, "status": label, "unchecked": "Alpha"},
                                      "refs": [["title", spec.pages[0]], ["unchecked", spec.pages[0]]]}))

    result = run_vision(doc, tree, send, VisionOptions(max_pages_per_window=1))
    assert result.records == [{"title": "Annual Report", "quotation": None, "status": None, "unchecked": "Alpha"}]
    assert sorted(d["path"] for d in result.disagreements) == [["q"], ["s"]]
    assert [link["path"][-1] for link in result.links] == ["title", "title"]


def test_catalog_free_text_uses_first_spelling_and_distinct_alternatives():
    from tests.test_vision_adoption import CATALOG

    doc = index_pdf(_make_multipage_pdf([["A Oslo"], ["A OSLO"], ["A Turin"], ["A TURIN"]]))
    texts = iter(["Oslo", "OSLO", "Turin", "TURIN"])
    result = run_vision(doc, Schema.model_validate(CATALOG), lambda _: ModelReply(json.dumps({
        "data": {"records": [{"code": "A", "label": next(texts)}]},
    })), VisionOptions(max_pages_per_window=1))
    assert result.records == [{"code": "A", "label": None}]
    assert result.disagreements[0]["alternatives"] == [
        {"value": "Oslo", "segments": ["p1", "p2"]}, {"value": "Turin", "segments": ["p3", "p4"]},
    ]


def test_an_unoffered_line_is_not_a_precise_anchor(monkeypatch):
    from kei_exp.kie.vision.protocol import PageIndex

    doc = index_pdf(_make_multipage_pdf([["Silver", "Silver"]]), ocr_words=False)
    tree = Schema(recordDescription="Medal", recordScope="document",
                  schemaNodes=[{"id": "m", "name": "metal", "type": "string"}])
    response = ModelReply('{"data":{"metal":"Silver"},"refs":[["metal",1,2,2]]}', finish="stop")
    assert run_vision(doc, tree, lambda _: response).links[0]["boxes_pt"]
    monkeypatch.setattr(PageIndex, "indexed_lines", lambda page, *args: page.lines[:1])
    done = run_vision(doc, tree, lambda _: response)
    assert done.records == [{"metal": "Silver"}]
    assert done.links[0]["page"] == 1 and not done.links[0].get("boxes_pt")
