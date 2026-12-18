"""Structural prompts retain source text, merged headers and counted execution boundaries."""
from dataclasses import replace
from html.parser import HTMLParser
import re
from xml.etree import ElementTree

import pytest

from kei_exp.kie.extract import assembly, run
from kei_exp.kie.extract.method import ArticleOptions
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.rendering import structured_source
from kei_exp.kie.extract.stages import extract_record
from kei_exp.pagefile import PageTable, TableCell
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import SCHEMA, evidence, passages


def table_passage():
    text = " Table 1 & conditions\nGroup α\t\nA\tB\t\n37\t42\t\n* in water.\n"
    cells = []
    for row, column, value, role, span in [
        (0, 0, "Group α", "column_header", 2),
        (1, 0, "A", "column_header", 1), (1, 1, "B", "column_header", 1),
        (2, 0, "37", "data", 1), (2, 1, "42", None, 1),
    ]:
        start = text.index(value)
        cells.append(TableCell(cell_id=f"r{row}_c{column}", row=row, column=column,
                               rowspan=1, colspan=span, role=role, text=value,
                               start=start, end=start + len(value), bbox_pt=None))
    return replace(passages([text])[0], label="Table", table=PageTable(
        rows=3, columns=2, cells=cells, producer="docling"))


def test_rendering_roundtrips_exact_source_and_exposes_merged_header_without_inferred_geometry():
    passage = table_passage()
    block = ElementTree.fromstring(structured_source([passage]))
    assert "".join(block.itertext()) == passage.text
    assert block.attrib == {"id": "p1_s0", "label": "Table", "page": "1"}
    header = block.find("table/cell")
    assert header.attrib == {"id": "r0_c0", "row": "0", "column": "0", "rowspan": "1",
                             "colspan": "2", "role": "column_header"}
    assert header.text == "Group α"
    assert [(c.attrib["row"], c.attrib["column"], c.text) for c in block.findall("table/cell")][-2:] == [
        ("2", "0", "37"), ("2", "1", "42")]
    assert "role" not in block.findall("table/cell")[-1].attrib
    assert "bbox" not in structured_source([passage])


def test_block_labels_and_literal_markup_survive_without_inventing_table_cells():
    text = '  <cell>not markup</cell> & "quoted"\n'
    source = [replace(passages([text])[0], label='SectionHeader'),
              replace(passages(["OCR table text"], page=2)[0], label="Table")]
    blocks = ElementTree.fromstring("<source>" + structured_source(source) + "</source>")
    assert [b.attrib["label"] for b in blocks] == ["SectionHeader", "Table"]
    assert ["".join(b.itertext()) for b in blocks] == [text, "OCR table text"]
    assert blocks.findall(".//cell") == []


def test_canonical_control_characters_and_literal_entities_are_not_normalized():
    class TextReader(HTMLParser):
        def handle_data(self, data):
            recovered.append(data)

    recovered = []
    text = "Keywords Collagen \x01 Sturgeon\r\nLiteral &#1; &lt;cell&gt;"
    reader = TextReader()
    reader.feed(structured_source(passages([text])))
    reader.close()
    assert "".join(recovered) == text


def test_inconsistent_cell_text_is_refused_instead_of_rewriting_evidence():
    passage = table_passage()
    passage.table.cells[0] = passage.table.cells[0].model_copy(update={"text": "invented"})
    with pytest.raises(ValueError, match="canonical text"):
        structured_source([passage])


@pytest.mark.parametrize("context", ["full", "bounded"])
def test_all_upstream_stages_receive_and_count_structured_input(monkeypatch, context):
    source = [table_passage()]
    monkeypatch.setattr(run, "load", lambda _: evidence(source))
    fields = CountingChat(lambda *_: {"year": 1842, "title": "Table report"})
    reasoning = CountingChat(lambda *_: pytest.fail("the document root takes no inventory; grounding is off"))
    method = {"context": context, "rendering": "structured", "grounding": "off"}
    request = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": method})
    result = run.extract(None, request, Router(fields, reasoning),
                         counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert len(fields.calls) == 2 and not reasoning.calls  # the document's fields, then the root's value call
    for call in fields.calls:
        assert '<block id="p1_s0" label="Table" page="1">' in call["user"]
        assert 'colspan="2" role="column_header">Group α' in call["user"]
    assert all(c["input_tokens"] == c["counted_input_tokens"] for c in result["calls"])
    assert result["records"][0]["year"] == 1842
    assert result["rendering_version"] == 1 and result["options"]["article"]["rendering"] == "structured"
    assert result["contexts"] == [{"primary": ["p1_s0"], "overlap": []}]


def test_plain_reference_request_and_serialization_are_preserved():
    source = passages([" Heading\n", "42\t37"])
    assert "rendering" not in ArticleOptions().model_dump()
    base = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {}})
    structured = run.ExtractRequest(schema=SCHEMA, options={"strategy": "article", "article": {
        "rendering": "structured"}})
    assert assembly.fingerprint({"generation": "g", "digest": "d"}, base, {}) != assembly.fingerprint(
        {"generation": "g", "digest": "d"}, structured, {})


def test_structural_overhead_is_admitted_or_refused_without_sending_a_clipped_table():
    source = [table_passage()]

    class RenderingCounter:
        context_tokens = 8192

        def request_tokens(self, system, user, schema=None):
            return 8192 if "<cell " in user else 100

    chat = CountingChat(lambda *_: {})
    _, calls, issues = extract_record(source, SCHEMA, chat, record=0,
                                      counter=RenderingCounter(), structured=True)
    assert not chat.calls
    assert not calls[0].ok and calls[0].counted_input_tokens == 8192
    assert issues[0].code == "call_failed"


def test_spatial_form_rendering_preserves_horizontal_bands_checkboxes_and_empty_cells(monkeypatch):
    from kei_exp.kie.extract.rendering import spatial_source
    from kei_exp.kie.passages import Passage

    p_label = Passage(id="p1_s0", page=1, index=0, text="Taxpayer Name:", label="Text",
                      bbox_pt=(40.0, 100.0, 150.0, 114.0), extent="block")
    p_val = Passage(id="p1_s1", page=1, index=1, text="Ada Lovelace", label="Text",
                    bbox_pt=(160.0, 100.0, 300.0, 114.0), extent="block")
    p_chk = Passage(id="p1_s2", page=1, index=2, text="[x] Exempt  [ ] Non-Exempt", label="Text",
                    bbox_pt=(320.0, 101.0, 500.0, 115.0), extent="block")
    tbl_text = "Item\tBlank\tAmount\nRow1\t\t0.00\n"
    cells = [
        TableCell(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, role="column_header",
                  text="Item", start=0, end=4, bbox_pt=None),
        TableCell(cell_id="r0_c1", row=0, column=1, rowspan=1, colspan=1, role="column_header",
                  text="Blank", start=5, end=10, bbox_pt=None),
        TableCell(cell_id="r0_c2", row=0, column=2, rowspan=1, colspan=1, role="column_header",
                  text="Amount", start=11, end=17, bbox_pt=None),
        TableCell(cell_id="r1_c0", row=1, column=0, rowspan=1, colspan=1, role="data",
                  text="Row1", start=18, end=22, bbox_pt=None),
        TableCell(cell_id="r1_c2", row=1, column=2, rowspan=1, colspan=1, role="data",
                  text="0.00", start=24, end=28, bbox_pt=None),
    ]
    p_tbl = Passage(id="p1_s3", page=1, index=3, text=tbl_text, label="Table",
                    bbox_pt=(40.0, 130.0, 500.0, 200.0), extent="block",
                    table=PageTable(rows=2, columns=3, cells=cells, producer="docling"))

    rendered = spatial_source([p_label, p_val, p_chk, p_tbl])
    assert "Taxpayer Name: | Ada Lovelace | [x] Exempt  [ ] Non-Exempt" in rendered
    assert "| Item | Blank | Amount |" in rendered
    assert "| Row1 |  | 0.00 |" in rendered

    # #31: Trailing empty columns (`table.columns=4` with cells only in col 0..2) are preserved.
    p_trailing = Passage(
        id="p1_s4", page=1, index=4, text=tbl_text, label="Table",
        bbox_pt=(40.0, 210.0, 500.0, 260.0), extent="block",
        table=PageTable(rows=2, columns=4, cells=cells, producer="docling"),
    )
    rendered_trailing = spatial_source([p_trailing])
    assert "| Item | Blank | Amount |  |" in rendered_trailing
    assert "| Row1 |  | 0.00 |  |" in rendered_trailing

    monkeypatch.setattr(run, "load", lambda _: evidence([p_label, p_val, p_chk, p_tbl]))
    fields = CountingChat(lambda *_: {"year": 0, "title": "Form 1"})
    reasoning = CountingChat(lambda *_: {})
    request = run.ExtractRequest(
        schema=SCHEMA,
        options={"strategy": "article", "article": {"grounding": "off", "form_layout": "spatial"}},
    )
    result = run.extract(None, request, Router(fields, reasoning),
                         counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert result["form_layout_version"] == 1
    assert result["records"][0]["year"] == 0
    assert any("Taxpayer Name: | Ada Lovelace" in call["user"] for call in fields.calls)
    assert any("return 0 (never null)" in call["system"] for call in fields.calls)


def test_spatial_form_layout_grounds_checkbox_booleans_or_marks_ungrounded(monkeypatch):
    from kei_exp.kie.extract.schema import Schema
    from kei_exp.kie.passages import Passage

    bool_schema = Schema.model_validate({
        "recordDescription": "Checkbox form",
        "schemaNodes": [
            {"id": "ex", "name": "is_exempt", "type": "boolean"},
            {"id": "ag", "name": "has_agreed", "type": "boolean"},
        ],
    })
    p_box = Passage(id="p1_s0", page=1, index=0, text="[x] Exempt   [ ] Agreed", label="Text",
                    bbox_pt=(10.0, 10.0, 200.0, 25.0), extent="block")
    monkeypatch.setattr(run, "load", lambda _: evidence([p_box]))

    def chat_reply(system, user, spec):
        if "B1" in spec["properties"]:
            return {"B1": "E1", "B2": "NONE"}
        return {"is_exempt": True, "has_agreed": False}

    req = run.ExtractRequest(
        schema=bool_schema,
        options={"strategy": "article", "article": {"context": "bounded", "context_tokens": 8192,
                                                    "grounding": "semantic", "form_layout": "spatial"}},
    )
    res = run.extract(None, req, Router(CountingChat(chat_reply), CountingChat(chat_reply)),
                      counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert res["records"] == [{"is_exempt": True, "has_agreed": False}]
    assert [link["path"] for link in res["evidence"]] == [["records", 0, "is_exempt"]]
    assert res["ungrounded"] == [["records", 0, "has_agreed"]]
    assert res["grounding"]["supported"] == 1 and res["grounding"]["unsupported"] == 1


def test_spatial_multi_item_boolean_attribution_and_malformed_reply_guard():
    from kei_exp.kie.extract import article, run
    from kei_exp.kie.extract.method import LimitedCounter
    from tests.helpers.extraction import CountingChat, WordCounter
    from tests.test_extract_stages import evidence, passages

    schema = {
        "recordScope": "document",
        "recordDescription": "Item checkboxes",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "n", "name": "name", "type": "string"},
                {"id": "c", "name": "checked", "type": "boolean"},
            ]},
        ],
    }
    p0 = passages(["Row Alpha checked [x]"])[0]
    p1 = replace(passages(["Row Beta checked [x]"])[0], page=2, index=0, id="p2_s0")
    doc = evidence([p0, p1])

    seen_bool_users = []

    def script(system, user, reply_schema):
        if "items" in reply_schema.get("properties", {}):
            return {"items": [{"name": "Row Alpha", "checked": True}, {"name": "Row Beta", "checked": True}]}
        if "boolean/checkbox" in system:
            seen_bool_users.append(user)
            shown = dict(re.findall(r"^(E\d+): ([^\n]+)$", user, re.MULTILINE))
            out = {}
            cur_item_name = ""
            for line in user.splitlines():
                if line.startswith("Within "):
                    cur_item_name = "Row Alpha" if "Row Alpha" in line else ("Row Beta" if "Row Beta" in line else "")
                m = re.match(r"^(B\d+) \([^\n]*\):", line)
                if m:
                    cid = m.group(1)
                    enum = [e for e in reply_schema["properties"][cid]["enum"] if e != "NONE"]
                    out[cid] = next((e for e in enum if cur_item_name and cur_item_name in shown.get(e, "")), enum[0] if enum else "NONE")
            return out
        # Grounding for item name scalars
        claims = re.findall(r"^(C\d+) \([^\n]*\): ([^\n]+)$", user, re.MULTILINE)
        shown = re.findall(r"^(E\d+): ([^\n]+)$", user, re.MULTILINE)
        groups = {g: [] for g, spec in reply_schema["properties"].items() if "items" in spec}
        return groups | {
            cid: next((lbl for lbl, txt in shown if val in txt and lbl in reply_schema["properties"][cid]["enum"]), "NONE")
            for cid, val in claims
        }

    req_full = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"form_layout": "spatial", "context": "full", "grounding": "semantic"}},
    })
    res = run.dispatch(None, doc, req_full, CountingChat(script), counter={"fields": LimitedCounter(WordCounter(), 8192), "reasoning": LimitedCounter(WordCounter(), 8192)})
    assert res["completion"]["processing"] is True
    assert res["completion"]["grounding"] == "complete"
    assert not res["ungrounded"]
    assert any("items[0].checked" in u and "items[1].checked" in u for u in seen_bool_users)
    assert any("Within items[0]:" in u and "Row Alpha" in u for u in seen_bool_users)
    assert any("Within items[1]:" in u and "Row Beta" in u for u in seen_bool_users)
    bool_links = {tuple(l["path"]): l["segment"] for l in res["evidence"] if l["path"][-1] == "checked"}
    assert bool_links == {("records", 0, "items", 0, "checked"): "p1_s0", ("records", 0, "items", 1, "checked"): "p2_s0"}

    # #30: Malformed non-string (dict) answer for boolean grounding claim does not raise TypeError
    def malformed_script(system, user, reply_schema):
        if "boolean/checkbox" in system:
            return {k: {"bad": "unhashable"} for k in reply_schema["properties"]}
        return script(system, user, reply_schema)

    res_bad = run.dispatch(None, doc, req_full, CountingChat(malformed_script), counter={"fields": LimitedCounter(WordCounter(), 8192), "reasoning": LimitedCounter(WordCounter(), 8192)})
    assert any(i["code"] == "unknown_label" for i in res_bad["issues"])


def test_row_blocks_version_is_emitted_top_level_when_row_blocks_auto_enabled():
    from kei_exp.kie.extract import run
    from kei_exp.kie.extract.method import LimitedCounter
    from tests.helpers.extraction import CountingChat, WordCounter
    from tests.test_extract_stages import evidence, passages

    schema = {
        "recordScope": "document",
        "recordDescription": "Simple form",
        "schemaNodes": [{"id": "title", "name": "title", "type": "string"}],
    }
    doc = evidence(passages(["Quarterly Report"]))
    req = run.ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {"row_blocks": "auto", "grounding": "off"}},
    })
    res = run.dispatch(None, doc, req, CountingChat(lambda *_: {"title": "Quarterly Report"}),
                       counter={"fields": LimitedCounter(WordCounter(), 8192), "reasoning": LimitedCounter(WordCounter(), 8192)})
    assert res["row_blocks_version"] == 1
