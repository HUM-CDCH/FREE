"""Archival Article fields retain canonical characters and their own occurrence on retries."""
from kei_exp.kie.extract import run
from kei_exp.kie.extract.llm import OpenAIChat
from kei_exp.kie.extract.models import Router
from kei_exp.kie.extract.source_batch import ArchiveWindows, archive_fields, source_preview
from kei_exp.kie.extract.contexts import Context
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages


class Instruct(CountingChat, OpenAIChat):
    pass


def request():
    return run.ExtractRequest(schema={"recordDescription": "Archive", "schemaNodes": [
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {"id": "a", "name": "items", "type": "array", "itemType": "verbatim-string"}]},
        options={"strategy": "article"})


def test_archive_dispatch_and_preview_preserve_every_selected_character():
    doc = evidence(passages(["  A\u00a0ligature \ufb01-", "\tline  ", "End"]))
    asked = request()
    fields = Instruct(lambda system, user, spec: {"title": "@1..2", "items": ["@3"]})
    reason = Instruct(lambda *_: {})
    result = run.dispatch(None, doc, asked, Router(fields, reason),
                          counter={k: WordCounter() for k in ("fields", "reasoning")})
    expected = doc.passages[0].text + "\n" + doc.passages[1].text
    assert result["records"] == [{"title": expected, "items": ["End"]}]
    assert len(fields.calls) == 1 and not reason.calls
    assert result["source_batch_version"] == 2
    link = next(link for link in result["evidence"] if link["path"][-1] == "title")
    assert link["location"]["raw"] == expected
    assert [(s["start"], s["end"]) for s in link["location"]["spans"]] == [(0, len(doc.passages[0].text)), (0, len(doc.passages[1].text))]
    nodes = asked.schema_.record_nodes
    preview = source_preview(nodes, lambda: doc, archive=archive_fields(nodes))
    values = {"title": "@1..2", "items": ["guess"]}
    assert preview({"values": values, "open": []})["values"] == {"title": expected, "items": [None]}
    assert preview({"values": values, "open": [["title"]]})["values"]["title"] is None


def test_window_abstains_on_unread_or_copied_values_and_keeps_moved_list_origins():
    doc = evidence(passages(["First", "Second", "Second"]))
    asked = request()
    nodes = asked.schema_.record_nodes
    windows = ArchiveWindows(doc, asked.schema_, archive_fields(nodes))
    group = Context(tuple(doc.passages[1:]))
    values, issues = windows.materialize({"title": "@1", "items": ["copy", "@3"]}, group)
    assert values == {"title": None, "items": ["Second"]}
    assert len(issues) == 2 and all(i.code == "invalid_source_selection" for i in issues)
    origins = [{"path": ["items", 4], "sources": [{"unit": 0, "path": ["items", 0]}]}]
    link, = windows.links(origins, [group])
    assert link.segment == doc.passages[2].id and link.path == ("records", 0, "items", 4)


def test_oversized_source_reads_addresses_in_the_offered_windows():
    doc = evidence(passages(["padding " * 2100, "  Archive\tentry  ", "more " * 2500]))
    fields = Instruct(lambda system, user, spec: {"title": "@2" if "@2 [page" in user else None,
                                                  "items": None})
    counter = WordCounter()
    counter.context_tokens = 8192
    reason = Instruct(lambda *_: {})
    result = run.dispatch(None, doc, request(), Router(fields, reason),
                          counter={k: counter for k in ("fields", "reasoning")})
    assert result["records"] == [{"title": doc.passages[1].text, "items": None}]
    assert len(result["contexts"]) > 1 and len(fields.calls) > 1
    link, = result["evidence"]
    assert link["segment"] == doc.passages[1].id and link["location"]["raw"] == doc.passages[1].text


def test_archival_table_cell_uses_measured_geometry_and_canonical_offsets():
    from dataclasses import replace
    from tests.test_extraction_rendering import table_passage

    passage = table_passage()
    cell = passage.table.cells[0].model_copy(update={"bbox_pt": (1, 2, 30, 40)})
    table = passage.table.model_copy(update={"cells": [cell, *passage.table.cells[1:]]})
    doc = evidence([replace(passage, table=table)])
    def reply(system, user, spec):
        assert f"{cell.cell_id}[{cell.start}:{cell.end}]" in user
        return {"title": f"@1/{cell.cell_id}", "items": None}
    result = run.dispatch(None, doc, request(), Router(Instruct(reply), Instruct(lambda *_: {})),
                          counter={k: WordCounter() for k in ("fields", "reasoning")})
    link, = result["evidence"]
    assert result["records"][0]["title"] == cell.text
    assert (link["cell"], link["precision"], link["bbox_pt"]) == (cell.cell_id, "cell", list(cell.bbox_pt))
    assert link["location"]["spans"] == [{"segment": passage.id, "start": cell.start, "end": cell.end}]


def test_a_mixed_ocr_range_keeps_both_printings_without_fine_geometry_for_an_entire_page():
    from dataclasses import replace
    asked = request()
    nodes = asked.schema_.record_nodes
    for first_extent in ("block", "input"):
        first = replace(passages(["Original  first "], page=1)[0], extent=first_extent, ocr=True)
        last = replace(passages(["  second page"], page=2)[0], extent="input", ocr=True)
        doc = evidence([first, last])
        coarse = first if first_extent == "input" else last
        expected_spans = [{"segment": p.id, "start": 0, "end": len(p.text)} for p in (first, last)]
        answer = {"title": "@1..2", "items": None}
        result = run.dispatch(None, doc, asked, Router(Instruct(lambda *_: answer), Instruct(lambda *_: {})),
                              counter={k: WordCounter() for k in ("fields", "reasoning")})
        assert result["records"] == [{"title": first.text + "\n" + last.text, "items": None}]
        link, = result["evidence"]
        assert (link["segment"], link["page"], link["bbox_pt"]) == (coarse.id, coarse.page, list(coarse.bbox_pt))
        assert link["precision"] == "input" and link.get("location") is None
        assert link["context"] == expected_spans
        windows = ArchiveWindows(doc, asked.schema_, archive_fields(nodes))
        value, issues = windows.materialize(answer, Context(doc.passages))
        assert not issues and value == result["records"][0]


def test_nested_invalid_selection_names_its_original_input_index_after_both_lists_compact():
    from kei_exp.kie.extract.schema import Schema
    schema = Schema.model_validate({"recordDescription": "Archive", "schemaNodes": [
        {"id": "g", "name": "groups", "type": "array", "children": [
            {"id": "a", "name": "items", "type": "array", "itemType": "verbatim-string"}]}]})
    doc = evidence(passages(["A", "B"]))
    group = Context(doc.passages)
    windows = ArchiveWindows(doc, schema, archive_fields(schema.record_nodes))
    value, issues = windows.materialize({"groups": [None, {"items": [None, "copied", "@2"]}]}, group)
    assert value == {"groups": [{"items": ["B"]}]}
    issue, = issues
    assert (issue.code, issue.path) == ("invalid_source_selection", ("records", 0, "groups", 1, "items", 1))
    path = ["groups", 0, "items", 0]
    link, = windows.links([{"path": path, "sources": [{"unit": 0, "path": path}]}], [group])
    assert link.segment == doc.passages[1].id and link.path == ("records", 0, *path)
