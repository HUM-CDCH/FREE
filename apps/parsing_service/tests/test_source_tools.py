"""The model's source commands resolve to the original page and cell offsets."""
import json
from dataclasses import replace

from experiments.source_tools.__main__ import find
from experiments.source_tools.source import SourceTools
from tests.helpers.chat import FakeChat
from tests.test_extract_stages import evidence, passages
from tests.test_extraction_rendering import table_passage


def test_citation_continues_across_page_furniture_with_both_printed_ranges():
    opening, page_number, journal = passages(["References: Alda 2001. A study", "7", "Journal of Archives"])
    header, continuation = passages(["Winter issue", "of seals. Following entry."], page=2)
    source = replace(evidence([opening, replace(page_number, label="PageFooter"),
                               replace(journal, label="PageFooter"), replace(header, label="PageHeader"),
                               continuation]), page_count=2)
    tools = SourceTools(source)
    raw = ["Alda 2001. A study", "of seals."]
    spans = [{"segment": opening.id, "start": len("References: "), "end": len(opening.text)},
             {"segment": continuation.id, "start": 0, "end": len(raw[1])}]

    [hit] = tools.call({"op": "grep", "text": " ".join(raw)})["matches"]
    assert hit["spans"] == spans
    selected = tools.call({"op": "extract", "first": opening.id, "last": continuation.id,
                           "prefix": "Alda", "suffix": "seals."})
    assert selected["spans"] == spans and selected["raw"] == raw
    assert selected["value"] == " ".join(raw)
    assert selected["excluded"] == [page_number.id, journal.id, header.id]

    [third_page] = passages([continuation.text], page=3)
    interrupted = SourceTools(replace(evidence([opening, replace(header, label="PageHeader"), third_page]),
                                      page_count=3))
    assert interrupted.call({"op": "grep", "text": " ".join(raw)})["matches"] == []
    assert "error" in interrupted.call({"op": "extract", "first": opening.id, "last": third_page.id})


def test_repeated_unspaced_text_keeps_every_occurrence_and_the_reader_resumes_at_a_code_point():
    [body] = passages(["🏺" + "北京出土。" * 18 + "甲" * 1300])
    tools = SourceTools(evidence([body]))
    query = {"op": "grep", "text": "北京"}
    first = tools.call(query)
    assert 0 < len(first["matches"]) < 18 and first["nextCursor"] is not None
    rest = tools.call({**query, "cursor": first["nextCursor"]})
    assert rest["nextCursor"] is None
    positions = [hit["spans"] for hit in [*first["matches"], *rest["matches"]]]
    assert positions == [[{"segment": body.id, "start": 1 + 5 * n, "end": 3 + 5 * n}] for n in range(18)]
    assert "error" in tools.call({"op": "extract", "first": body.id, "prefix": "北京", "suffix": "出土"})

    [chosen] = positions[-1]
    bounded = {"op": "extract", "first": body.id, "start": chosen["start"], "end": chosen["end"]}
    assert tools.call(bounded)["spans"] == [chosen]
    assert "error" in tools.call({**bounded, "prefix": "上海"})

    page = tools.call({"op": "read", "segment": body.id})
    following = tools.call({"op": "read", "segment": body.id, "offset": page["nextOffset"]})
    assert len(page["text"]) == page["nextOffset"] < len(body.text)
    assert following["start"] == page["end"] and following["nextOffset"] is None
    assert page["text"] + following["text"] == body.text

    [left] = passages(["北京"])
    heading, right = passages(["第2页", "学术"], page=2)
    tools = SourceTools(replace(evidence([left, replace(heading, label="PageHeader"), right]), page_count=2))
    [hit] = tools.call({"op": "grep", "text": "北京学术", "join": "tight"})["matches"]
    selected = tools.call({"op": "extract", "first": left.id, "last": right.id, "join": "tight"})
    assert selected["spans"] == hit["spans"] == [{"segment": left.id, "start": 0, "end": 2},
                                                {"segment": right.id, "start": 0, "end": 2}]
    assert selected["raw"] == ["北京", "学术"] and selected["value"] == "北京学术"
    assert selected["excluded"] == [heading.id]
    from kei_exp.kie.extract.source_batch import select_pointer
    assert select_pointer("@1..3", tools, set())["value"] == "北京学术"
    latin = SourceTools(evidence(passages(["Annual", "Report"])))
    assert select_pointer("@1..2", latin, set())["value"] == "Annual Report"

    [long_text] = passages(["ß" + "x" * 32766 + "e\u0301ﬃX"])
    [across_chunk] = SourceTools(evidence([long_text])).call({"op": "grep", "text": "ÉffiX"})["matches"]
    assert across_chunk["spans"] == [{"segment": long_text.id, "start": 32767, "end": 32771}]


def test_table_read_addresses_a_cell_without_collecting_the_neighbouring_row_or_caption():
    table = table_passage()
    tools = SourceTools(evidence([table]))
    read = tools.call({"op": "read", "segment": table.id})
    cell = next(cell for cell in read["cells"] if cell["id"] == "r2_c0")
    selected = tools.call({"op": "extract", "first": table.id, "cell": cell["id"]})
    assert (cell["row"], cell["column"]) == (2, 0)
    start = table.text.index("37")
    assert table.text[cell["start"]:cell["end"]] == selected["value"] == "37"
    assert selected["raw"] == ["37"]
    assert selected["spans"] == [{"segment": table.id, "start": start, "end": start + 2}]
    assert "error" in tools.call({"op": "extract", "first": table.id, "cell": "r9_c0"})

    [caption] = tools.call({"op": "grep", "text": "conditions"})["matches"]
    [part] = caption["spans"]
    result = tools.call({"op": "extract", "first": table.id, "start": part["start"], "end": part["end"]})
    assert result["spans"] == [part] and result["value"] == "conditions"

    coarse = SourceTools(evidence([replace(table, table=None, ocr=True)]))
    assert coarse.call({"op": "read", "segment": table.id})["cells"] == []
    [match] = coarse.call({"op": "grep", "text": "37"})["matches"]
    [part] = match["spans"]
    for selection in ({"text": "37"}, {"start": part["start"], "end": part["end"]}):
        read = coarse.call({"op": "extract", "first": table.id, **selection})
        assert read["value"] == "37" and read["spans"] == [part]
    assert "error" in coarse.call({"op": "extract", "first": table.id, "cell": "r2_c0"})


def test_agent_uses_the_offsets_returned_by_grep_to_select_only_the_printed_value():
    def model(_system, user, _schema):
        turns = json.loads(user)["observations"]
        if not turns:
            return {"op": "grep", "text": "B-17"}
        if turns[-1]["action"]["op"] == "extract":
            assert turns[-1]["result"]["first"] == "B-17"
            return {"op": "accept", "text": "B-17"}
        [match] = turns[-1]["result"]["matches"]
        [span] = match["spans"]
        return {"op": "extract", "first": span["segment"], "start": span["start"], "end": span["end"]}

    result = find(evidence(passages(["Storage box B-17."])), "Which storage box is listed?", FakeChat(model))
    assert result["status"] == "selected" and result["value"] == "B-17"
    assert result["spans"] == [{"segment": "p1_s0", "start": 12, "end": 16}]
    assert [step["action"]["op"] for step in result["steps"]] == ["grep", "extract", "accept"]


def test_repeated_header_parts_can_be_read_and_explicitly_included_at_the_page_break():
    pages = []
    for page, body in [(1, "Reading"), (2, "continues.")]:
        title, note, content = passages(["Annual Report", "Archives", body], page=page)
        pages.extend([replace(title, label="PageHeader", bbox_pt=(0, 0, 50, 9), page_height_pt=200),
                      replace(note, bbox_pt=(55, 0, 70, 9), page_height_pt=200),
                      replace(content, bbox_pt=(0, 51, 100, 65), page_height_pt=200)])
    [body_copy] = passages(["Archives"], page=3)
    source = replace(evidence([*pages, replace(body_copy, bbox_pt=(0, 51, 100, 65), page_height_pt=200)]),
                     page_count=3)
    tools = SourceTools(source)
    assert tools.call({"op": "read", "segment": "p2_s1"})["inferredFurniture"]
    assert not tools.call({"op": "read", "segment": body_copy.id})["runningFurniture"]
    query = {"op": "extract", "first": "p1_s2", "last": "p2_s2"}
    assert tools.call(query)["value"] == "Reading continues."
    kept = tools.call({**query, "segments": ["p1_s2", "p2_s1", "p2_s2"]})
    assert kept["raw"] == ["Reading", "Archives", "continues."] and kept["excluded"] == ["p2_s0"]
