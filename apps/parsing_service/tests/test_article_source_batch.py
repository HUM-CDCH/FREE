"""Cold Article selections are attributed to their own source occurrences, including internal row boundaries."""
from dataclasses import replace

import pytest

from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.extract.source_batch import archive_fields, read_source_batch, select_pointer
from kei_exp.kie.extract.source_tools import SourceTools
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import evidence, passages

SCHEMA = Schema.model_validate({"recordDescription": "A museum ledger", "schemaNodes": [
    {"id": "t", "name": "title", "type": "string"},
    {"id": "e", "name": "entries", "type": "array", "children": [
        {"id": "v", "name": "description", "type": "string"},
        {"id": "n", "name": "number", "type": "integer"}]}]})


def test_batch_reads_real_source_and_preserves_two_locations_within_one_printed_block():
    raw = passages(["Museum archive. Museum | Ledger. Ledger desk.", "Inventory", "Copper jug. Tin cup.", "Inscribed clay", "tablet. Glass bead.",
                    *[f"Stamped object {i}." for i in range(10)]])
    doc = evidence([replace(p, label=("Text" if i == 4 else "List-item") if i >= 2 else "SectionHeader")
                    for i, p in enumerate(raw)])
    doc = replace(doc, withheld=(replace(raw[-1], index=99, id="p1_s99", text="", label="Picture"),))
    def reply(system, user, schema):
        if "Fragment " in user:
            assert "Fragment 5_0: tablet." in user
            return {"3_0": "new", "3_12": "new", "5_0": "continuation", "5_8": "new"}
        if "THIS BATCH:" in user:
            assert "Copper jug. Tin cup." in user and "Inscribed clay" in user
            return {"array": "entries", "number": "absent", "joins": [], "cuts": [
                {"row": 3, "before": "Tin cup."}, {"row": 5, "before": "Glass bead."}]}
        assert "Museum archive" in user
        return {"title": "@1|Museum | Ledger", "entries": "@rows"}
    counter = WordCounter()
    counter.context_tokens = 2500  # The root can fit its title and list marker with under 4,096 tokens remaining.
    root, links, sources, calls, issues = read_source_batch(doc, SCHEMA, CountingChat(reply),
                                                           {"fields": counter, "reasoning": counter})
    assert not issues and len(calls) == 3 and root["title"] == "Museum | Ledger"
    assert [row["description"] for row in root["entries"][:4]] == [
        "Copper jug.", "Tin cup.", "Inscribed clay tablet.", "Glass bead."]
    assert all(row["number"] is None for row in root["entries"])
    locations = {link.path: link.location["spans"] for link in links}
    assert locations["records", 0, "entries", 1, "description"] == [{"segment": raw[2].id, "start": 12, "end": 20}]
    assert sources["records", 0, "entries", 2] == {raw[3].id, raw[4].id}


def test_numbered_list_includes_shorter_runs_and_their_unlabelled_continuations():
    from kei_exp.kie.extract.source_batch import repeated_rows

    parts = [("SectionHeader", "Procedure"), ("List-item", "1. Assemble"), ("List-item", "2. Inspect"),
             ("SectionHeader", "Inventory"), ("List-item", "1. Woven"), ("Text", "basket."),
             ("SectionHeader", "Inventory continued"), *[("List-item", f"{i}. Vessel") for i in range(2, 15)]]
    raw = passages([text for _, text in parts])
    doc = evidence([replace(p, label=label) for p, (label, _) in zip(raw, parts)])
    assert [i for i, _ in repeated_rows(doc, SourceTools(doc))] == [5, 6, *range(8, len(raw) + 1)]
    # The same continuation after a real heading is outside the proposed run, so read the whole source.
    raw[5], raw[6] = replace(raw[5], label="SectionHeader"), replace(raw[6], label="Text")
    gap = evidence([replace(p, label=label) if i not in (5, 6) else p
                    for i, (p, (label, _)) in enumerate(zip(raw, parts))])
    assert repeated_rows(gap, SourceTools(gap)) == []


@pytest.mark.parametrize(("pointer", "canonical"), [
    ("@1|@1", "@1"), ("@1..3|@1..3", "@1..3"), ("@1|@3", "@1..3"),
    ("@1|@1..3", "@1..3"), ("@1..2|@1..3", "@1..3"),
    ("@1..3|@1|@3", "@1..3"), ("@1|@1|@3", "@1..3"),
])
def test_pointer_suffix_selects_same_text_and_spans_as_canonical_address(pointer, canonical):
    tools = SourceTools(evidence(passages(["First", "Second", "Third"])))
    assert select_pointer(pointer, tools, ()) == select_pointer(canonical, tools, ())


def test_archived_batch_keeps_raw_text_and_evidence_for_duplicate_address():
    schema = Schema.model_validate({"recordDescription": "Inventory", "schemaNodes": [
        {"id": "t", "name": "title", "type": "verbatim-string"}]})
    title = "Sample  inventory ."
    doc = evidence(passages([f"Body block {i}" for i in range(1, 28)] + [title]))
    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(
        doc, schema, CountingChat(lambda *_: {"title": "@28|@28"}),
        {"fields": counter, "reasoning": counter}, archive=archive_fields(schema.record_nodes))
    assert not issues and root == {"title": title}
    link, = links
    assert link.segment == doc.passages[27].id and link.verbatim


def test_literal_address_and_pipe_take_precedence_in_block_or_cell():
    from tests.test_extraction_rendering import table_passage

    tools = SourceTools(evidence(passages(["Code @1|@2 assigned"])))
    for literal in ("@1", "@1|@2"):
        assert select_pointer("@1|" + literal, tools, ())["value"] == literal
    table = table_passage()
    cell = table.table.cells[0]
    address = "@1/" + cell.cell_id
    tools = SourceTools(evidence([table]))
    selected = select_pointer(address + "|" + address, tools, (), raw=True)
    assert selected["value"] == cell.text and selected["cell"] == cell


@pytest.mark.parametrize(("pointer", "rows", "offered"), [
    ("@99|@99", (), None), ("@1|@99", (), None), ("@1|@3", {2}, None),
    ("@1|@3", (), {1, 3}), ("@3|@1", (), None), ("@1..3|@2", (), None),
    ("@1..2|@2..3", (), None), ("@1..2|@1|@3", (), None),
    ("@1..3|@1|Third", (), None), ("@1/r0_c1|@1/r0_c1", (), None),
])
def test_invalid_pointer_suffix_refuses_selection(pointer, rows, offered):
    tools = SourceTools(evidence(passages(["First", "Second", "Third"])))
    with pytest.raises(ValueError):
        select_pointer(pointer, tools, rows, raw=True, offered=offered)


@pytest.mark.parametrize("pointer", ["@17", "@99|@99"])
def test_unoffered_address_refuses_the_whole_projection(pointer):
    doc = evidence(passages(["Printed ledger"]))
    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(doc, SCHEMA,
        CountingChat(lambda *_: {"title": pointer, "entries": None}), {"fields": counter, "reasoning": counter})
    assert root is None and not links and issues[0].code == "source_batch_fallback"

def test_mixed_article_verifies_derived_premises_and_keeps_only_supported_occurrences():
    import json
    from kei_exp.kie.extract import run
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.models import Router

    class Instruct(CountingChat, OpenAIChat):
        pass

    schema = {"recordDescription": "Operational report", "schemaNodes": [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "g", "name": "groups", "type": "array", "evidencePolicy": "derived", "children": [
            {"id": "a", "name": "area", "type": "string", "evidencePolicy": "quoted"},
            {"id": "d", "name": "delta", "type": "integer", "description": "change in inventory"}]},
        {"id": "v", "name": "rates", "type": "array", "itemType": "number", "evidencePolicy": "derived"},
        {"id": "c", "name": "conclusion", "type": "string", "evidencePolicy": "derived"},
        {"id": "s", "name": "summary", "type": "string", "evidencePolicy": "derived"}]}
    doc = evidence(passages(["Annual inventory", "West", "Disclaimer. West previously held 20 items.", "West now holds 25 items. Notes follow.",
                             "East", "East reports incompatible figures for the same date."]))
    fields = Instruct(lambda system, user, spec: {
        "title": "@1", "groups": [" ", {"area": "@2", "delta": {"value": 5, "sources": [3, 4]}},
                                  {"area": "@5", "delta": {"value": 8, "sources": [5, 6]}}],
        "rates": [{"value": 1.0, "sources": []}, {"value": 25, "sources": [3, 4]}],
        "conclusion": {"value": "East gained five items", "sources": [3, 4]},
        "summary": {"value": "West gained five items", "sources": [3, 4]}})
    def verify(system, user, output):
        data = json.loads(user)
        if "Compare two independently written answers" in system:
            assert data["passages"] == {"3.2": "West previously held 20 items.", "4.1": "West now holds 25 items."}
            return {key: claim["proposed"].startswith("West") for key, claim in data["claims"].items()}
        assert "Answer each field question independently" in system
        if len(data["claims"]) > 3:
            from kei_exp.kie.extract.llm import Reply
            return Reply('{"0":', 10, 4, "length", 0)
        if data["claims"]["0"]["field"][0] == "groups":
            assert "West" in data["claims"]["0"]["item"][0]
        assert data["passages"]["3"] == "3.1 Disclaimer.\n3.2 West previously held 20 items."
        assert data["passages"]["4"] == "4.1 West now holds 25 items.\n4.2 Notes follow."
        assert all("value" not in claim and "proposed" not in claim for claim in data["claims"].values())
        read = {"groups": 5, "rates": 25, "conclusion": "The West inventory increased by 5.",
                "summary": "The West inventory increased by 5."}
        return {key: {"basis": "West moved from 20 to 25", "value": read[claim["field"][0]], "sources": ["3.2", "4.1"]}
                if claim["sources"] == [3, 4] else {"basis": "values conflict", "value": 99, "sources": ["5", "6"]}
                for key, claim in data["claims"].items()}
    reason = Instruct(verify)
    result = run.dispatch(None, doc, run.ExtractRequest(schema=schema, options=run.historical_options("article")),
                          Router(fields, reason), counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert result["records"] == [{"title": "Annual inventory", "groups": [{"area": "West", "delta": 5},
        {"area": "East", "delta": None}], "rates": [25], "conclusion": None, "summary": "West gained five items"}]
    by_path = {tuple(link["path"][2:]): link for link in result["evidence"]}
    assert by_path[("title",)]["verbatim"]
    for path in [("groups", 0, "delta"), ("rates", 0), ("summary",)]:
        link = by_path[path]
        assert link["segment"] == doc.passages[2].id and not link["verbatim"] and "location" not in link
        assert link["context"] == [
            {"segment": doc.passages[2].id, "start": len("Disclaimer. "), "end": len(doc.passages[2].text)},
            {"segment": doc.passages[3].id, "start": 0, "end": len("West now holds 25 items.")}]
    assert ("groups", 1, "delta") not in by_path and ("conclusion",) not in by_path
    assert len(fields.calls) == 1 and len(reason.calls) == 4
    failed = [c for c in result["calls"] if not c["ok"]]
    assert len(failed) == 1 and failed[0]["recovered"] and failed[0]["stage"] == "arbitration"
    assert result["completion"]["processing"]


def test_mixed_article_with_verbatim_duplicate_pointers_resolves_without_fallback():
    import json
    from kei_exp.kie.extract import run
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.models import Router

    class Instruct(CountingChat, OpenAIChat):
        pass

    schema = {"recordDescription": "Operational report", "schemaNodes": [
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {"id": "g", "name": "groups", "type": "array", "evidencePolicy": "derived", "children": [
            {"id": "a", "name": "area", "type": "string", "evidencePolicy": "quoted"},
            {"id": "d", "name": "delta", "type": "integer", "description": "change in inventory"}]},
        {"id": "s", "name": "summary", "type": "string", "evidencePolicy": "derived"}]}
    doc = evidence(passages(["Annual inventory", "West", "Disclaimer. West previously held 20 items.", "West now holds 25 items. Notes follow.",
                             "East", "East reports incompatible figures for the same date."]))
    fields = Instruct(lambda system, user, spec: {
        "title": "@1|@1",
        "groups": [{"area": "@2|@2", "delta": {"value": 5, "sources": [3, 4]}},
                   {"area": "@5", "delta": {"value": 8, "sources": [5, 6]}}],
        "summary": {"value": "West gained five items", "sources": [3, 4]}})

    def verify(system, user, output):
        data = json.loads(user)
        if "Compare two independently written answers" in system:
            return {key: claim["proposed"].startswith("West") for key, claim in data["claims"].items()}
        assert "Answer each field question independently" in system
        read = {"groups": 5, "summary": "The West inventory increased by 5."}
        return {key: {"basis": "West moved from 20 to 25", "value": read[claim["field"][0]], "sources": ["3.2", "4.1"]}
                if claim["sources"] == [3, 4] else {"basis": "values conflict", "value": 99, "sources": ["5", "6"]}
                for key, claim in data["claims"].items()}

    reason = Instruct(verify)
    result = run.dispatch(None, doc, run.ExtractRequest(schema=schema, options=run.historical_options("article")),
                          Router(fields, reason), counter={role: WordCounter() for role in ("fields", "reasoning")})
    assert result["records"] == [{"title": "Annual inventory", "groups": [{"area": "West", "delta": 5},
        {"area": "East", "delta": None}], "summary": "West gained five items"}]
    assert result["source_batch_version"] == 2
    assert all(issue["code"] != "source_batch_fallback" for issue in result["issues"])
    by_path = {tuple(link["path"][2:]): link for link in result["evidence"]}
    assert by_path[("title",)]["verbatim"]


def test_incomplete_source_falls_back_without_accepting_an_unchecked_derived_value():
    from kei_exp.kie.extract import run
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.models import Router

    class Instruct(CountingChat, OpenAIChat):
        pass

    schema = {"recordDescription": "Account", "schemaNodes": [
        {"id": "p", "name": "period", "type": "string"},
        {"id": "d", "name": "delta", "type": "integer", "evidencePolicy": "derived"}]}
    from kei_exp.kie.extract.models import admitted_article
    source = evidence(passages(["Q1"]))
    request = run.ExtractRequest(schema=schema, options=run.historical_options("article"))
    for adapter, doc in [(Instruct, replace(source, withheld=tuple(passages(["Missing source text"], 2)))),
                         (CountingChat, source)]:
        fields = adapter(lambda *_: {"period": "Q1", "delta": 19})
        reason = Instruct(lambda system, user, spec: {k: "E1" for k in spec["properties"]})
        assert admitted_article(request.options.article, request.schema_.record_nodes, fields, reason).reading == "source_spans"
        result = run.dispatch(None, doc, request, Router(fields, reason),
            counter={role: WordCounter() for role in ("fields", "reasoning")})
        assert result["records"] == [{"period": "Q1", "delta": None}]
        assert [link["path"] for link in result["evidence"]] == [["records", 0, "period"]]
        assert "derived_unavailable" in [issue["code"] for issue in result["issues"]]


def test_shared_single_role_requires_distinct_candidates_and_a_source_for_the_tie():
    schema = Schema.model_validate({"recordDescription": "A workshop register", "schemaNodes": [
        {"id": "c", "name": "chair", "type": "string", "description": "Name of the sole chair."},
        {"id": "o", "name": "office", "type": "string", "description": "The office of that chair."},
        {"id": "v", "name": "venue", "type": "string", "description": "Workshop venue."},
        {"id": "t", "name": "title", "type": "string", "description": "The title."}]})
    doc = evidence([*passages(["Register", "Kai and Lin", "Kai: East", "Lin: West"]),
                    *passages(["Kai and Lin share the chair equally.", "Appendix", "Venue: Museum"], page=2)])

    def reply(system, user, output):
        if "Missing: " not in system:
            return {"chair": "@2", "office": None, "venue": None, "title": "@1"}
        assert "@7 [page 2, Text] Venue: Museum" in user
        return {"groups": [{"subjects": [
            {"name": name, "values": [{"field": "chair", "source": "@2|" + name},
                                      {"field": "office", "source": office},
                                      {"field": "title", "source": title}]}
            for name, office, title in [("Kai", "@3|East", "@1"), ("Lin", "@4|West", "@6")]],
            "basis": "@5", "explanation": "The register appoints two equal chairs."},
            {"subjects": [{"name": "Workshop", "values": [{"field": "venue", "source": "@7|Museum"}]}],
             "basis": None, "explanation": "The venue is printed in the appendix."}]}

    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(doc, schema, CountingChat(reply),
                                                  {"fields": counter, "reasoning": counter})
    assert root == {"chair": None, "office": None, "venue": "Museum", "title": "Register"}
    assert {(link.path[-1], link.page) for link in links} == {("title", 1), ("venue", 2)}
    assert {(i.code, i.path[-1]) for i in issues} == {("ambiguous_scalar", "chair"), ("ambiguous_scalar", "office")}
    assert all("p2_s0[" in i.detail for i in issues)


def test_exact_single_block_and_cell_substrings_over_anchor_limit_are_accepted():
    from kei_exp.kie.extract.source_batch import ANCHOR_LIMIT
    from tests.test_extraction_rendering import table_passage

    long_title = "Long verbatim archival title " + ("word " * 25)
    assert len(long_title) > ANCHOR_LIMIT
    doc = evidence(passages([f"Title: {long_title} trailing", "Second block"]))
    tools = SourceTools(doc)
    # Legacy pointer policy (default allow_long_literal=False) keeps enforcing ANCHOR_LIMIT on replay.
    with pytest.raises(ValueError, match="short boundary anchors"):
        select_pointer(f"@1|{long_title}", tools, (), raw=True)
    with pytest.raises(ValueError):
        select_pointer(f"@1..2|{long_title}", tools, (), raw=True)

    # Article v2 policy (allow_long_literal=True) accepts unique exact single-block/cell substrings > ANCHOR_LIMIT.
    selected = select_pointer(f"@1|{long_title}", tools, (), raw=True, allow_long_literal=True)
    assert selected["value"] == long_title
    assert select_pointer(f"@1..2|{long_title}", tools, (), raw=True, allow_long_literal=True)["value"] == long_title
    piped_text = "Archival | section | entry " + ("detail " * 20)
    assert len(piped_text) > ANCHOR_LIMIT
    tools_piped = SourceTools(evidence(passages([f"Prefix {piped_text} suffix", "Second block"])))
    assert select_pointer(
        f"@1..2|{piped_text}", tools_piped, (), raw=True, allow_long_literal=True
    )["value"] == piped_text

    # Valid multi-block boundary anchors MUST take precedence over single-block literal recovery in both raw modes.
    tools_bounds = SourceTools(evidence(passages(["BEGIN a", "BEGIN|END", "z END"])))
    for raw in (True, False):
        for allow_long in (False, True):
            got = select_pointer("@1..3|BEGIN|END", tools_bounds, (), raw=raw, allow_long_literal=allow_long)
            assert got["raw"] == ["BEGIN a", "BEGIN|END", "z END"]

    # Ambiguous multi-block boundary anchors MUST propagate and never fall back to an inner literal,
    # even when the opposite endpoint anchor is absent or occurrences overlap.
    for blocks, pointer in (
        (["BEGIN a BEGIN", "BEGIN|END", "z END"], "@1..3|BEGIN|END"),
        (["BEGIN a", "BEGIN|END", "END z END"], "@1..3|BEGIN|END"),
        (["BEGIN BEGIN", "BEGIN|END", "absent"], "@1..3|BEGIN|END"),
        (["absent", "BEGIN|END", "END END"], "@1..3|BEGIN|END"),
        (["AAA", "AA|END", "absent"], "@1..3|AA|END"),
    ):
        tools_ambig = SourceTools(evidence(passages(blocks)))
        for raw in (True, False):
            with pytest.raises(ValueError, match="absent or ambiguous"):
                select_pointer(pointer, tools_ambig, (), raw=raw, allow_long_literal=True)

    # End-to-end dispatch: ambiguous multi-block anchor supplies no value and no Evidence.
    from kei_exp.kie.extract import run
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.models import Router

    class _Instruct(CountingChat, OpenAIChat):
        pass

    for blocks in (["BEGIN a BEGIN", "BEGIN|END", "z END"], ["BEGIN BEGIN", "BEGIN|END", "absent"]):
        ambig_doc = evidence(passages(blocks))
        ambig_schema = {"recordDescription": "Doc", "schemaNodes": [{"id": "t", "name": "title", "type": "verbatim-string"}]}
        ambig_res = run.dispatch(
            None, ambig_doc, run.ExtractRequest(schema=ambig_schema, options=run.historical_options("article")),
            Router(_Instruct(lambda *_: {"title": "@1..3|BEGIN|END"}), _Instruct(lambda *_: {})),
            counter={"fields": WordCounter(), "reasoning": WordCounter()},
        )
        assert ambig_res["records"] == [{"title": None}]
        assert ambig_res["evidence"] == []

    # Range-integrity failures (withheld gap, uncertain reading order, unreadable passage, table in range) must propagate.
    p1 = passages(["Alpha"])[0]
    p2_withheld = passages(["Withheld"], page=2)[0]
    p3 = passages(["Beta"], page=3)[0]
    gap_doc = replace(evidence([p1, p3]), withheld=(p2_withheld,), page_count=3)
    with pytest.raises(ValueError, match="missing or uncertain reading order|skips a whole intervening page"):
        select_pointer("@1..2|Alpha", SourceTools(gap_doc), (), raw=True, allow_long_literal=True)
    order_doc = replace(evidence(passages(["Alpha", "Beta"])), order_issues=("uncertain reading order",))
    with pytest.raises(ValueError, match="missing or uncertain reading order"):
        select_pointer("@1..2|Alpha", SourceTools(order_doc), (), raw=True, allow_long_literal=True)
    unreadable_doc = evidence([p1, replace(passages(["Beta"])[0], id="p1_s1", index=1, status="unreadable")])
    with pytest.raises(ValueError, match="unreadable"):
        select_pointer("@1..2|Alpha", SourceTools(unreadable_doc), (), raw=True, allow_long_literal=True)
    table_range_doc = evidence([p1, replace(table_passage(), id="p1_s1", index=1)])
    with pytest.raises(ValueError, match="canonical cell|table"):
        select_pointer("@1..2|Alpha", SourceTools(table_range_doc), (), raw=True, allow_long_literal=True)

    table = table_passage()
    long_cell = "Detailed cell text " + ("token " * 20)
    assert len(long_cell) > ANCHOR_LIMIT
    old_cell = table.table.cells[0]
    new_text = table.text.replace(old_cell.text, long_cell, 1)
    delta = len(long_cell) - len(old_cell.text)
    new_cells = [old_cell.model_copy(update={"text": long_cell, "end": old_cell.start + len(long_cell)})]
    for c in table.table.cells[1:]:
        new_cells.append(c.model_copy(update={"start": c.start + delta, "end": c.end + delta}))
    table2 = replace(table, text=new_text, table=table.table.model_copy(update={"cells": new_cells}))
    tools_tbl = SourceTools(evidence([table2]))
    with pytest.raises(ValueError, match="short boundary anchors"):
        select_pointer(f"@1/{old_cell.cell_id}|{long_cell}", tools_tbl, (), raw=True)
    selected_cell = select_pointer(
        f"@1/{old_cell.cell_id}|{long_cell}", tools_tbl, (), raw=True, allow_long_literal=True
    )
    assert selected_cell["value"] == long_cell and selected_cell["cell"].cell_id == old_cell.cell_id

    # Boundary anchors (prefix|suffix) and multi-block spans still enforce ANCHOR_LIMIT.
    with pytest.raises(ValueError, match="short boundary anchors"):
        select_pointer(f"@1|{long_title}|trailing", tools, (), raw=True, allow_long_literal=True)
    with pytest.raises(ValueError, match="short boundary anchors"):
        select_pointer(f"@1..2|{long_title}|Second", tools, (), raw=True, allow_long_literal=True)
    with pytest.raises(ValueError, match="short boundary anchors"):
        select_pointer(f"@1|{'absent ' * 20}", tools, (), raw=True, allow_long_literal=True)


def _table_doc_passage(pid: str, page: int, index: int, rows: list[list[str]], *, header_rows: int = 1):
    from kei_exp.kie.passages import Passage
    from kei_exp.pagefile import PageTable, TableCell

    lines, cells, offset = [], [], 0
    for r, vals in enumerate(rows):
        role = "column_header" if r < header_rows else "data"
        for c, val in enumerate(vals):
            cells.append(TableCell(
                cell_id=f"r{r}_c{c}", row=r, column=c, rowspan=1, colspan=1, role=role,
                text=val, start=offset, end=offset + len(val),
                bbox_pt=(10.0 + c * 90.0, 20.0 + r * 18.0, 90.0 + c * 90.0, 34.0 + r * 18.0),
            ))
            offset += len(val) + 1
        lines.append("\t".join(vals))
    return Passage(
        id=pid, page=page, index=index, text="\n".join(lines), label="Table",
        bbox_pt=(10.0, 20.0, 500.0, 220.0), extent="block",
        table=PageTable(rows=len(rows), columns=len(rows[0]), cells=cells, producer="docling"),
    )


def test_row_blocks_disabled_by_default_preserves_legacy_multi_column_rejection():
    from kei_exp.kie.extract.source_batch import list_shapes

    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "org", "name": "org", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "code", "type": "string"},
                {"id": "c2", "name": "desc", "type": "string"},
                {"id": "c3", "name": "qty", "type": "integer"},
            ]},
        ],
    })
    assert list_shapes(schema.record_nodes) == {}
    tbl = _table_doc_passage("p1_s1", 1, 1, [["Code", "Desc", "Qty"], ["A1", "Bolt", "4"]])
    doc = evidence([passages(["Org: Acme"])[0], tbl])
    seen_bodies = []

    def reply(system, user, spec):
        seen_bodies.append(user)
        return {"org": "@1|Acme", "items": [{"code": "A1", "desc": "Bolt", "qty": 4}]}

    counter = WordCounter()
    root, _, _, _, issues = read_source_batch(doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter})
    assert not issues
    assert root["org"] == "Acme"
    assert "Separately read table" not in seen_bodies[0]


def test_row_blocks_enabled_reads_multicolumn_table_with_nested_objects_duplicates_and_empty():
    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "org", "name": "org", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "code", "type": "string"},
                {"id": "c2", "name": "desc", "type": "string"},
                {"id": "c3", "name": "qty", "type": "integer"},
                {"id": "met", "name": "metrics", "type": "object", "children": [
                    {"id": "nv", "name": "net_value", "type": "number"},
                ]},
            ]},
        ],
    })
    hdr = passages(["Org: Acme Corp"])[0]
    tbl = _table_doc_passage("p1_s1", 1, 1, [
        ["Item ID", "Description", "Units", "Net Value"],
        ["A1", "Bolt", "4", "12.50"],
        ["A1", "Bolt", "4", "12.50"],  # duplicate row
    ])
    doc = evidence([hdr, tbl])

    def reply(system, user, spec):
        if "Map the columns" in system:
            return {"columns": {"code": ["C0"], "desc": ["C1"], "qty": ["C2"], "metrics.net_value": ["C3"]},
                    "key_columns": ["C0"]}
        if "Extract rows for array" in system:
            return {"rows": [
                {"__row_idx__": 0, "code": "A1", "desc": "Bolt", "qty": 4, "metrics": {"net_value": 12.5}},
                {"__row_idx__": 1, "code": "A1", "desc": "Bolt", "qty": 4, "metrics": {"net_value": 12.5}},
            ]}
        return {"org": "@1|Acme Corp", "items": "@rows"}

    counter = WordCounter()
    root, links, _, calls, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues and len(calls) == 3
    assert root["org"] == "Acme Corp"
    assert len(root["items"]) == 2
    assert root["items"][0] == root["items"][1] == {"code": "A1", "desc": "Bolt", "qty": 4, "metrics": {"net_value": 12.5}}
    by_path = {link.path: link for link in links}
    assert by_path[("records", 0, "items", 0, "metrics", "net_value")].cell == "r1_c3"
    assert by_path[("records", 0, "items", 1, "metrics", "net_value")].cell == "r2_c3"
    assert by_path[("records", 0, "items", 1, "metrics", "net_value")].precision == "cell"
    assert by_path[("records", 0, "items", 0, "metrics", "net_value")].verbatim is False  # "12.50" normalized to 12.5
    assert by_path[("records", 0, "items", 0, "code")].verbatim is True

    # Empty header-only table -> [] cleanly
    empty_tbl = _table_doc_passage("p1_s1", 1, 1, [["Item ID", "Description", "Units", "Net Value"]])
    empty_doc = evidence([hdr, empty_tbl])
    root_empty, _, _, calls_empty, issues_empty = read_source_batch(
        empty_doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues_empty and root_empty == {"org": "Acme Corp", "items": []} and len(calls_empty) == 2


def test_row_blocks_source_batch_preserves_row_index_field_and_accurate_verbatim():
    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "ri", "name": "row_index", "type": "integer"},
                {"id": "dt", "name": "posted_on", "type": "date"},
                {"id": "amt", "name": "amount", "type": "number"},
            ]},
        ],
    })
    tbl = _table_doc_passage("p1_s0", 1, 0, [
        ["Row #", "Posted", "Amount"],
        ["101", "April 22, 2026", "40"],
        ["102", "2026-04-23", "$1,200.50"],
    ])
    doc = evidence([tbl])

    def reply(system, user, spec):
        if "Map the columns" in system:
            return {"columns": {"row_index": ["C0"], "posted_on": ["C1"], "amount": ["C2"]}, "key_columns": ["C0"]}
        if "Extract rows for array" in system:
            assert "__row_idx__" in spec["properties"]["rows"]["items"]["properties"]
            return {"rows": [
                {"__row_idx__": 0, "row_index": 101, "posted_on": "2026-04-22", "amount": 40.0},
                {"__row_idx__": 1, "row_index": 102, "posted_on": "2026-04-23", "amount": 1200.5},
            ]}
        return {"items": "@rows"}

    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues
    assert root["items"][0]["row_index"] == 101
    assert root["items"][1]["row_index"] == 102
    by_path = {link.path: link for link in links}
    assert by_path[("records", 0, "items", 0, "row_index")].verbatim is True
    assert by_path[("records", 0, "items", 0, "posted_on")].verbatim is False  # spelled-out date normalized
    assert by_path[("records", 0, "items", 0, "amount")].verbatim is True       # "40" == "40"
    assert by_path[("records", 0, "items", 1, "posted_on")].verbatim is True
    assert by_path[("records", 0, "items", 1, "amount")].verbatim is False      # "$1,200.50" normalized to 1200.5


def test_row_blocks_fallback_reads_body_table_when_model_declines_rows():
    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "org", "name": "org", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "code", "type": "string"},
                {"id": "c2", "name": "qty", "type": "integer"},
            ]},
        ],
    })
    hdr = passages(["Org: Acme Corp"])[0]
    tbl = _table_doc_passage("p1_s1", 1, 1, [["Code", "Qty"], ["A1", "4"]])
    doc = evidence([hdr, tbl])
    seen_bodies = []

    def reply(system, user, spec):
        seen_bodies.append(user)
        if "Separately read table" in user:
            # Model declines "@rows" and returns null while table was excluded from first body pass
            return {"org": "@1|Acme Corp", "items": None}
        # Fallback body pass includes the full table so model can read it directly!
        assert "A1" in user and "Qty" in user
        return {"org": "@1|Acme Corp", "items": [{"code": "A1", "qty": 4}]}

    counter = WordCounter()
    root, _, _, calls, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert root == {"org": "Acme Corp", "items": [{"code": "A1", "qty": 4}]}
    assert len(calls) == 2
    assert not any(i.code == "table_unread" for i in issues)


def test_row_blocks_split_marks_parent_recovered_and_spatial_forms_preserves_at_blocks():
    from kei_exp.kie.extract.stages import SPATIAL_FORM_GUIDANCE

    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "org", "name": "org", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "code", "type": "string"},
                {"id": "c2", "name": "qty", "type": "integer"},
            ]},
        ],
    })
    hdr = passages(["Org: Acme Corp"])[0]
    tbl = _table_doc_passage("p1_s1", 1, 1, [
        ["Code", "Qty"],
        ["A1", "4"],
        ["A2", "7"],
    ])
    doc = evidence([hdr, tbl])
    seen = []

    def reply(system, user, spec):
        seen.append((system, user))
        if "Extract rows for array" in system:
            # First call receives both rows [R0] and [R1]; return a stub/invalid row so it splits into halves!
            if "[R0]" in user and "[R1]" in user:
                return {"rows": [{"__row_idx__": 0}, {"__row_idx__": 1}]}  # invalid stub triggers split!
            if "[R0]" in user:
                return {"rows": [{"__row_idx__": 0, "code": "A1", "qty": 4}]}
            return {"rows": [{"__row_idx__": 1, "code": "A2", "qty": 7}]}
        assert SPATIAL_FORM_GUIDANCE in system
        assert "@1 [" in user and "Separately read table" in user
        return {"org": "@1|Acme Corp", "items": "@rows"}

    counter = WordCounter()
    root, _, _, calls, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter},
        row_blocks=True, spatial_forms=True, expand_reply=True,
    )
    assert not issues
    assert root == {"org": "Acme Corp", "items": [{"code": "A1", "qty": 4}, {"code": "A2", "qty": 7}]}
    assert len(calls) == 4  # root + failed parent batch + left split + right split
    assert calls[1].recovered is True or calls[1].ok is True


def test_row_blocks_preserves_verbatim_string_quoted_guarantee():
    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "vendor", "type": "verbatim-string"},
                {"id": "c2", "name": "qty", "type": "integer"},
            ]},
        ],
    })
    tbl = _table_doc_passage("p1_s0", 1, 0, [
        ["Vendor", "Qty"],
        ["ACME SPA", "2"],
        ["BETA SRL", "5"],
    ])
    doc = evidence([tbl])

    def reply(system, user, spec):
        if "Extract rows for array" in system:
            return {"rows": [
                {"__row_idx__": 0, "vendor": "acme spa", "qty": 2},   # case-altered! must NOT be kept!
                {"__row_idx__": 1, "vendor": "BETA SRL", "qty": 5},   # exact case! kept with verbatim=True
            ]}
        return {"items": "@rows"}

    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert root["items"][0]["vendor"] is None
    assert root["items"][0]["qty"] == 2
    assert root["items"][1] == {"vendor": "BETA SRL", "qty": 5}
    assert any(i.code == "ungrounded_verbatim" for i in issues)
    by_path = {link.path: link for link in links}
    assert ("records", 0, "items", 0, "vendor") not in by_path
    assert by_path[("records", 0, "items", 1, "vendor")].verbatim is True


def test_row_blocks_preserves_trailing_grand_total_row_and_spatial_empty_trailing_col():
    from kei_exp.kie.extract.source_batch import render_block

    schema = Schema.model_validate({
        "recordDescription": "Invoice",
        "schemaNodes": [
            {"id": "gt", "name": "grand_total", "type": "number"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "item", "type": "string"},
                {"id": "c2", "name": "amount", "type": "number"},
            ]},
        ],
    })
    tbl = _table_doc_passage("p1_s0", 1, 0, [
        ["Item", "Amount"],
        ["Widget", "200"],
        ["Bolt", "300"],
        ["Grand Total", "500"],
    ])
    doc = evidence([tbl])

    # Verify spatial_forms preserves canonical TSV table text (`p.table is not None`) without inserting `|` pipes
    empty_trail = _table_doc_passage("p1_s9", 1, 9, [["A", "B", "C"], ["v1", "", ""]])
    rendered = render_block(1, empty_trail, spatial_forms=True)
    assert rendered == "@1 [page 1, Table] A\tB\tC\nv1\t\t"

    def reply(system, user, spec):
        if "Extract rows for array" in system:
            # Grand Total trailing row was trimmed from row-block input!
            assert "Grand Total" not in user
            return {"rows": [
                {"__row_idx__": 0, "item": "Widget", "amount": 200.0},
                {"__row_idx__": 1, "item": "Bolt", "amount": 300.0},
            ]}
        # Body MUST still see the table passage with Grand Total for root scalar grand_total!
        assert "Grand Total" in user
        return {"grand_total": 500.0, "items": "@rows"}

    counter = WordCounter()
    root, _, _, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues
    assert root == {"grand_total": 500.0, "items": [{"item": "Widget", "amount": 200.0}, {"item": "Bolt", "amount": 300.0}]}


def test_row_blocks_preserves_completed_rows_on_cooperative_stop():
    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "code", "type": "string"},
                {"id": "c2", "name": "qty", "type": "integer"},
            ]},
        ],
    })
    rows = [["Code", "Qty"], *[[f"C-{i}", str(i)] for i in range(60)]]
    tbl = _table_doc_passage("p1_s0", 1, 0, rows)
    doc = evidence([tbl])
    stop_now = False

    def reply(system, user, spec):
        nonlocal stop_now
        if "Extract rows for array" in system:
            # Extract whatever batch was sent, then trigger cooperative stop before batch 2!
            import re
            ids = [int(m) for m in re.findall(r"\[R(\d+)\]", user)]
            stop_now = True
            return {"rows": [{"__row_idx__": i, "code": f"C-{i}", "qty": i} for i in ids]}
        return {"items": "@rows"}

    counter = WordCounter()
    root, _, _, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter},
        row_blocks=True, should_stop=lambda: stop_now,
    )
    assert root is not None
    assert 0 < len(root["items"]) < 60
    assert any(i.code == "deadline_partial" for i in issues)


def test_row_blocks_maps_multiple_tables_1to1_and_spatial_cells_true_and_stop_before_arbitration():
    from kei_exp.kie.extract.stages import SPATIAL_FORM_GUIDANCE
    from kei_exp.kie.passages import Passage

    schema = Schema.model_validate({
        "recordDescription": "Orders and payments",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "orders", "name": "orders", "type": "array", "children": [
                {"id": "oid", "name": "order_id", "type": "string"},
                {"id": "otot", "name": "order_total", "type": "number"},
            ]},
            {"id": "payments", "name": "payments", "type": "array", "children": [
                {"id": "pid", "name": "payment_id", "type": "string"},
                {"id": "pmeth", "name": "method", "type": "string"},
            ]},
        ],
    })
    hdr = Passage(id="p1_s0", page=1, index=0, text="Title: Q4 Ledger", label="Text",
                  bbox_pt=(10.0, 10.0, 150.0, 22.0), extent="block")
    t_orders = _table_doc_passage("p1_s1", 1, 1, [["Order ID", "Order Total"], ["ORD-1", "100"]])
    t_payments = _table_doc_passage("p1_s2", 1, 2, [["Payment ID", "Method"], ["PAY-1", "WIRE"]])
    doc = evidence([hdr, t_orders, t_payments])

    seen_row_batches = []

    def reply(system, user, spec):
        if "Extract rows for array" in system:
            seen_row_batches.append((system, user))
            if "orders" in system:
                assert "ORD-1" in user and "PAY-1" not in user
                return {"rows": [{"__row_idx__": 0, "order_id": "ORD-1", "order_total": 100.0}]}
            assert "PAY-1" in user and "ORD-1" not in user
            return {"rows": [{"__row_idx__": 0, "payment_id": "PAY-1", "method": "WIRE"}]}
        return {"title": "@1|Q4 Ledger", "orders": "@rows", "payments": "@rows"}

    counter = WordCounter()
    root, _, _, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues
    assert root == {
        "title": "Q4 Ledger",
        "orders": [{"order_id": "ORD-1", "order_total": 100.0}],
        "payments": [{"payment_id": "PAY-1", "method": "WIRE"}],
    }
    assert len(seen_row_batches) == 2

    # #14: spatial_forms=True with cells=True (archive) renders BOTH spatial table layout AND cell addresses,
    # AND bands adjacent same-Y short passages together while keeping @N IDs!
    p_lbl = Passage(id="p1_s0", page=1, index=0, text="Account:", label="Text",
                    bbox_pt=(10.0, 10.0, 80.0, 22.0), extent="block")
    p_val = Passage(id="p1_s1", page=1, index=1, text="ACC-99", label="Text",
                    bbox_pt=(90.0, 10.0, 160.0, 22.0), extent="block")
    t_empty_col = _table_doc_passage("p1_s2", 1, 2, [["Code", "Amount", "Note"], ["X1", "50", ""]])
    doc_sp = evidence([p_lbl, p_val, t_empty_col])
    sp_schema = Schema.model_validate({
        "recordDescription": "Spatial archive",
        "schemaNodes": [{"id": "acct", "name": "account", "type": "verbatim-string"}],
    })
    seen_bodies = []

    def reply_sp(system, user, spec):
        seen_bodies.append((system, user))
        return {"account": "@2|ACC-99"}

    root_sp, _, _, _, issues_sp = read_source_batch(
        doc_sp, sp_schema, CountingChat(reply_sp), {"fields": counter, "reasoning": counter},
        archive={("account",)}, spatial_forms=True,
    )
    assert not issues_sp and root_sp == {"account": "ACC-99"}
    assert SPATIAL_FORM_GUIDANCE in seen_bodies[0][0]
    assert "@1 [page 1, Text] Account: | @2 [page 1, Text] ACC-99" in seen_bodies[0][1]
    assert "cells " in seen_bodies[0][1] and "X1\t50\t" in seen_bodies[0][1]
    assert "| X1 | 50 |" not in seen_bodies[0][1]

    # #10: stop_requested before check_missing_text skips arbitration and records deadline_partial!
    arb_schema = Schema.model_validate({
        "recordDescription": "Missing text check",
        "schemaNodes": [
            {"id": "a", "name": "alpha", "type": "string"},
            {"id": "b", "name": "beta", "type": "string"},
        ],
    })
    arb_doc = evidence([p_lbl, p_val])
    arb_stop = False

    def reply_arb(system, user, spec):
        nonlocal arb_stop
        if "Resolve the relationships" in system:
            raise AssertionError("Arbitration must not run after should_stop is True!")
        arb_stop = True
        return {"alpha": "@1|Account:", "beta": None}

    _, _, _, _, arb_issues = read_source_batch(
        arb_doc, arb_schema, CountingChat(reply_arb), {"fields": counter, "reasoning": counter},
        should_stop=lambda: arb_stop,
    )
    assert any(i.code == "deadline_partial" for i in arb_issues)


def test_spatial_forms_preserves_table_tsv_while_banding_non_table_forms():
    from kei_exp.kie.extract.llm import OpenAIChat
    from kei_exp.kie.extract.run import ExtractRequest, Options, dispatch
    from kei_exp.kie.extract.stages import SPATIAL_FORM_GUIDANCE
    from kei_exp.kie.passages import Passage
    from tests.test_unified_catalog import as_router

    class _InstrChat(CountingChat, OpenAIChat):
        def __init__(self, script):
            CountingChat.__init__(self, script)

    p_lbl = Passage(id="p1_s0", page=1, index=0, text="Form Code:", label="Text",
                    bbox_pt=(10.0, 10.0, 90.0, 22.0), extent="block")
    p_val = Passage(id="p1_s1", page=1, index=1, text="TREAS-A1-01", label="Text",
                    bbox_pt=(100.0, 10.0, 200.0, 22.0), extent="block")
    tbl = _table_doc_passage("p1_s2", 1, 2, [
        ["Code", "Category", "Item", "Ref", "Amount"],
        ["TREAS-A1-01", "Schedule", "Item", "1.1", "125.0"],
    ])
    doc = evidence([p_lbl, p_val, tbl])
    schema = {
        "recordDescription": "Treasury schedule",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "fc", "name": "form_code", "type": "string"},
            {"id": "desc", "name": "line_desc", "type": "verbatim-string"},
        ],
    }
    seen_users = []

    def reply(system, user, spec):
        seen_users.append((system, user))
        if "Ground every claim" in system:
            return {"C1": "E1", "C2": "E3"}
        return {"form_code": "@2|TREAS-A1-01", "line_desc": "@3/r1_c1"}

    req = ExtractRequest.model_validate({
        "schema": schema,
        "options": Options(
            strategy="article",
            article={"reading": "source_spans", "context": "full", "grounding": "semantic", "form_layout": "spatial"},
        ),
    })
    counter = WordCounter()
    res = dispatch(None, doc, req, as_router(_InstrChat(reply)), counter={"fields": counter, "reasoning": counter})
    assert res["records"][0]["form_code"] == "TREAS-A1-01"
    assert res["records"][0]["line_desc"] == "Schedule"
    body_system, body_user = seen_users[0]
    assert SPATIAL_FORM_GUIDANCE in body_system
    # Adjacent non-table form passages band together via spatial_source:
    assert "@1 [page 1, Text] Form Code: | @2 [page 1, Text] TREAS-A1-01" in body_user
    # Docling table passage keeps canonical TSV text (`\t`), never pipe-delimited Markdown:
    assert "TREAS-A1-01\tSchedule\tItem\t1.1\t125.0" in body_user
    assert "| TREAS-A1-01 | Schedule |" not in body_user


def test_row_blocks_source_batch_declines_interrupted_tables_so_all_passages_remain():
    from kei_exp.kie.passages import Passage

    schema = Schema.model_validate({
        "recordDescription": "Schedule",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "row_id", "type": "string"},
                {"id": "c2", "name": "desc", "type": "string"},
            ]},
        ],
    })
    t1 = _table_doc_passage("p1_s0", 1, 0, [["Row ID", "Desc"], ["RC-0014", "Item 14"]])
    t2 = _table_doc_passage("p2_s0", 2, 0, [["Row ID", "Desc"], ["", "Continued Part-B"]])
    for dropped_label in ("Text", "PageFooter"):
        frag = Passage(id="p1_s1", page=1, index=1, text="RC-0015\nDropped Part-A", label=dropped_label,
                       bbox_pt=(10.0, 230.0, 400.0, 250.0), extent="block")
        doc = evidence([t1, frag, t2])
        seen_users = []

        def reply(system, user, spec):
            if "Map the columns" in system or "Extract rows for array" in system:
                raise AssertionError("Interrupted tables must decline row_blocks cleanly!")
            seen_users.append(user)
            return {"items": [
                {"row_id": "RC-0014", "desc": "Item 14"},
                {"row_id": "RC-0015", "desc": "Dropped Part-A Continued Part-B"},
            ]}

        counter = WordCounter()
        root, _, _, calls, issues = read_source_batch(
            doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
        )
        assert not issues and len(calls) == 1
        assert "Separately read table" not in seen_users[0]
        assert "RC-0014" in seen_users[0] and "RC-0015" in seen_users[0] and "Continued Part-B" in seen_users[0]
        assert [row["row_id"] for row in root["items"]] == ["RC-0014", "RC-0015"]


def test_round5_preserves_total_energy_and_sum_41_rows_and_partial_second_table_on_stop():
    from kei_exp.kie.extract import discovery
    from kei_exp.kie.extract.source_batch import _trim_trailing_summary_rows

    # Genuine rows starting with "Total ..." or "Sum ..." MUST NOT be trimmed!
    t_real = _table_doc_passage("p1_s0", 1, 0, [
        ["Item", "Metric", "Value"],
        ["Widget", "10", "50"],
        ["Total Energy", "100", "kWh"],
        ["Sum 41", "Album", "12.99"],
    ])
    an_real = discovery.extract_regular_tables(evidence([t_real]))
    assert an_real is not None
    trimmed_real, s_pids_real = _trim_trailing_summary_rows(an_real)
    assert trimmed_real is not None
    assert len(trimmed_real.raw_rows) == 3 and not s_pids_real

    # Actual trailing summary row IS trimmed when first cell is standalone label & trailing cells are numeric/empty
    t_sum = _table_doc_passage("p1_s1", 1, 1, [
        ["Item", "Amount"],
        ["Widget", "200"],
        ["Grand Total:", "$200.00"],
    ])
    an_sum = discovery.extract_regular_tables(evidence([t_sum]))
    assert an_sum is not None
    trimmed_sum, s_pids_sum = _trim_trailing_summary_rows(an_sum)
    assert trimmed_sum is not None
    assert len(trimmed_sum.raw_rows) == 1 and s_pids_sum == {"p1_s1"}

    # #10: When cooperative TimeoutError hits on 2nd table ("payments"), completed 1st table ("orders") MUST survive!
    schema = Schema.model_validate({
        "recordDescription": "Orders and payments",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "orders", "name": "orders", "type": "array", "children": [
                {"id": "oid", "name": "order_id", "type": "string"},
                {"id": "otot", "name": "order_total", "type": "number"},
            ]},
            {"id": "payments", "name": "payments", "type": "array", "children": [
                {"id": "pid", "name": "payment_id", "type": "string"},
                {"id": "pmeth", "name": "method", "type": "string"},
            ]},
        ],
    })
    hdr = passages(["Title: Q4 Ledger"])[0]
    t_orders = _table_doc_passage("p1_s1", 1, 1, [["Order ID", "Order Total"], ["ORD-1", "100"]])
    t_payments = _table_doc_passage("p1_s2", 1, 2, [["Payment ID", "Method"], ["PAY-1", "WIRE"]])
    doc = evidence([hdr, t_orders, t_payments])
    stop_after_orders = False

    def reply(system, user, spec):
        nonlocal stop_after_orders
        if "Extract rows for array" in system:
            if "orders" in system:
                stop_after_orders = True
                return {"rows": [{"__row_idx__": 0, "order_id": "ORD-1", "order_total": 100.0}]}
            raise AssertionError("payments batch must not run after should_stop is True")
        return {"title": "@1|Q4 Ledger", "orders": "@rows", "payments": "@rows"}

    counter = WordCounter()
    root, links, segments, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter},
        row_blocks=True, should_stop=lambda: stop_after_orders,
    )
    assert root is not None
    assert root["title"] == "Q4 Ledger"
    assert root["orders"] == [{"order_id": "ORD-1", "order_total": 100.0}]
    assert root["payments"] is None
    assert ("records", 0, "orders", 0) in segments
    assert any(l.path == ("records", 0, "orders", 0, "order_id") for l in links)
    assert any(i.code == "deadline_partial" for i in issues)
    assert any(i.code == "table_unread" for i in issues)


def _assert_kei_evidence_ts_valid(link_json: dict) -> None:
    """Validate serialized Article Link against packages/extraction/src/kei-evidence.ts:59-72 rules."""
    loc = link_json.get("location")
    if loc is None:
        return
    spans = loc["spans"]
    assert len(spans) >= 1 and isinstance(loc["raw"], str) and len(loc["raw"]) >= 1
    if len(spans) > 1:
        assert link_json["verbatim"] is True
        assert link_json.get("cell") is None
        assert link_json.get("precision") != "input"

    def _ordered_non_overlapping(span_seq):
        prev = None
        for sp in span_seq:
            assert 0 <= sp["start"] < sp["end"]
            page_s, idx_s = sp["segment"][1:].split("_s")
            key = (int(page_s), int(idx_s))
            if prev is not None:
                assert key > prev[0] or (key == prev[0] and sp["start"] >= prev[1])
            prev = (key, sp["end"])

    _ordered_non_overlapping(spans)
    assert any(sp["segment"] == link_json["segment"] for sp in spans)
    for alt in loc.get("alternatives") or ():
        assert len(alt) >= 1
        _ordered_non_overlapping(alt)


def test_round6_article_row_block_links_satisfy_kei_evidence_ts_single_span_rules():
    from kei_exp.kie.extract.assembly import link_json

    schema = Schema.model_validate({
        "recordDescription": "Cross-page schedule",
        "schemaNodes": [
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "row_id", "type": "string"},
                {"id": "c2", "name": "description", "type": "string"},
            ]},
        ],
    })
    t1 = _table_doc_passage("p1_s0", 1, 0, [
        ["Row ID", "Description"],
        ["RC-14", "Component Spec 14"],
    ])
    t2 = _table_doc_passage("p2_s0", 2, 0, [
        ["Row ID", "Description"],
        ["", "Continued Part-B"],
    ])
    doc = evidence([t1, t2])

    def reply(system, user, spec):
        if "Decide whether Row 2" in system:
            return {"B0": "continuation"}
        if "Extract rows for array" in system:
            return {"rows": [{"__row_idx__": 0, "row_id": "RC-14", "description": "Component Spec 14 Continued Part-B"}]}
        return {"items": "@rows"}

    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues
    assert root["items"][0]["description"] == "Component Spec 14 Continued Part-B"
    for link in links:
        _assert_kei_evidence_ts_valid(link_json(link))
    links_by_path = {l.path: link_json(l) for l in links}
    assert ("records", 0, "items", 0, "row_id") in links_by_path
    # #7: Multi-segment non-verbatim continuation MUST omit truncated Link so article.ground_records verifies it cleanly!
    assert ("records", 0, "items", 0, "description") not in links_by_path

    # True segment-precision verbatim link without cell bbox (`cell=None, is_verbatim=True, precision="segment"`)
    # still emits valid location.spans passing kei-evidence.ts:59-72!
    from dataclasses import replace as _replace
    t1_nobox = _replace(t1, table=t1.table.model_copy(update={"cells": [c.model_copy(update={"bbox_pt": None}) for c in t1.table.cells]}))
    t2_nobox = _replace(t2, table=t2.table.model_copy(update={"cells": [c.model_copy(update={"bbox_pt": None}) for c in t2.table.cells]}))
    root_v, links_v, _, _, issues_v = read_source_batch(
        evidence([t1_nobox, t2_nobox]), schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues_v and root_v["items"][0]["description"] == "Component Spec 14 Continued Part-B"
    row_link_v = next(link_json(l) for l in links_v if l.path == ("records", 0, "items", 0, "row_id"))
    assert row_link_v["verbatim"] is True and row_link_v["cell"] is None and row_link_v["precision"] == "segment"
    assert len(row_link_v["location"]["spans"]) == 1
    for link in links_v:
        _assert_kei_evidence_ts_valid(link_json(link))


def test_round7_scalar_recovery_required_row_keys_and_partial_split_preservation():
    schema = Schema.model_validate({
        "recordDescription": "Invoice schedule",
        "schemaNodes": [
            {"id": "inv", "name": "invoice_id", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "row_id", "type": "string"},
                {"id": "c2", "name": "amount", "type": "number"},
            ]},
        ],
    })
    # invoice_id "INV-99" appears ONLY inside the @rows table passage (`p1_s1`), NOT in `p1_s0`!
    hdr = passages(["Schedule Header Note"])[0]
    tbl = _table_doc_passage("p1_s1", 1, 1, [
        ["Row ID", "Amount", "Note"],
        ["R-1", "10", "INV-99"],
        ["R-2", "20", "ok"],
    ])
    doc = evidence([hdr, tbl])
    rec_calls = []

    def reply(system, user, spec):
        if "Extract rows for array" in system:
            # #13: First batch omits required key "amount" -> must fail validation & trigger binary split!
            if "[R0]" in user and "[R1]" in user:
                return {"rows": [
                    {"__row_idx__": 0, "row_id": "R-1"},
                    {"__row_idx__": 1, "row_id": "R-2", "amount": 20.0},
                ]}
            if "[R0]" in user:
                return {"rows": [{"__row_idx__": 0, "row_id": "R-1", "amount": 10.0}]}
            return {"rows": [{"__row_idx__": 1, "row_id": "R-2", "amount": 20.0}]}
        rec_calls.append((user, list((spec.get("properties") or {}).keys())))
        if "INV-99" in user:
            return {"invoice_id": "@2/r1_c2"}
        return {"invoice_id": None, "items": "@rows"}

    counter = WordCounter()
    root, links, _, _, issues = read_source_batch(
        doc, schema, CountingChat(reply), {"fields": counter, "reasoning": counter}, row_blocks=True,
    )
    assert not issues
    assert root == {
        "invoice_id": "INV-99",
        "items": [{"row_id": "R-1", "amount": 10.0}, {"row_id": "R-2", "amount": 20.0}],
    }
    assert len(rec_calls) == 2 and rec_calls[1][1] == ["invoice_id"]
    assert any(l.path == ("records", 0, "invoice_id") and l.cell == "r1_c2" for l in links)

    # #14: Binary split where left half succeeds and right half hits TimeoutError MUST preserve left rows!
    tbl_split = _table_doc_passage("p1_s1", 1, 1, [
        ["Row ID", "Amount"],
        ["R-1", "10"],
        ["R-2", "20"],
    ])
    doc_split = evidence([hdr, tbl_split])
    stop_after_left = False

    def reply_split(system, user, spec):
        nonlocal stop_after_left
        if "Extract rows for array" in system:
            if "[R0]" in user and "[R1]" in user:
                return {"rows": [{"__row_idx__": 0}]}  # force split into [R0] | [R1]
            if "[R0]" in user:
                stop_after_left = True
                return {"rows": [{"__row_idx__": 0, "row_id": "R-1", "amount": 10.0}]}
            raise AssertionError("Right half must not run after stop")
        return {"invoice_id": "INV-HEADER", "items": "@rows"}

    root_s, _, _, _, issues_s = read_source_batch(
        doc_split, schema, CountingChat(reply_split), {"fields": counter, "reasoning": counter},
        row_blocks=True, should_stop=lambda: stop_after_left,
    )
    assert root_s is not None
    assert root_s["items"] == [{"row_id": "R-1", "amount": 10.0}]
    assert any(i.code == "deadline_partial" for i in issues_s)


def test_p3_row_blocks_parallel_parity_splits_multitable_gate_and_contiguous_prefix():
    import re
    import threading
    import time
    from kei_exp.kie.extract.llm import OpenAIChat, Reply
    from kei_exp.kie.extract.models import Router
    from kei_exp.kie.extract.run import ExtractRequest, dispatch
    from kei_exp.kie.extract.scheduler import LocalCallScheduler

    class _InstrChat(CountingChat, OpenAIChat):
        def __init__(self, script):
            CountingChat.__init__(self, script)

    # 1) Multi-batch row_blocks chunks=1 vs chunks=4 parity + verified concurrency + out-of-order latency
    schema = {
        "recordDescription": "Big schedule",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "items", "name": "items", "type": "array", "children": [
                {"id": "c1", "name": "code", "type": "string"},
                {"id": "c2", "name": "qty", "type": "integer"},
            ]},
        ],
    }
    hdr = passages(["Title: Big Ledger"])[0]
    rows_data = [["Code", "Qty"], *[[f"C-{i:03d}", str(i + 1)] for i in range(120)]]
    tbl = _table_doc_passage("p1_s1", 1, 1, rows_data)
    doc = evidence([hdr, tbl])

    lock = threading.Lock()
    active_rb = 0
    peak_rb = 0

    def make_reply(*, delayed: bool):
        def _reply(system, user, spec):
            nonlocal active_rb, peak_rb
            if "Extract rows for array" in system:
                ids = [int(m) for m in re.findall(r"\[R(\d+)\]", user)]
                if delayed:
                    with lock:
                        active_rb += 1
                        peak_rb = max(peak_rb, active_rb)
                    try:
                        # Reverse latency so later batches finish earlier
                        time.sleep(0.04 if ids[0] < 40 else 0.01)
                    finally:
                        with lock:
                            active_rb -= 1
                return {"rows": [{"__row_idx__": i, "code": f"C-{i:03d}", "qty": i + 1} for i in ids]}
            if "Ground every claim" in system:
                return {k: "E1" for k in spec["properties"]}
            return {"title": "Big Ledger", "items": "@rows"}
        return _reply

    req = ExtractRequest.model_validate({
        "schema": schema,
        "options": {"strategy": "article", "article": {
            "grounding": "semantic", "reading": "source_spans", "document_overflow": "batches",
            "batches_version": 2, "row_blocks": "auto",
        }},
    })
    c1 = WordCounter()
    res1 = dispatch(None, doc, req, _InstrChat(make_reply(delayed=False)), counter={"fields": c1, "reasoning": c1}, chunks=1)
    c4 = WordCounter()
    res4 = dispatch(None, doc, req, _InstrChat(make_reply(delayed=True)), counter={"fields": c4, "reasoning": c4}, chunks=4)

    assert peak_rb >= 2
    assert res1["records"] == res4["records"]
    assert len(res4["records"][0]["items"]) == 120
    assert res1["evidence"] == res4["evidence"]
    assert res1["issues"] == res4["issues"]
    assert res1["fingerprint"] == res4["fingerprint"]
    assert [(c["stage"], c["ok"], c["input_tokens"]) for c in res1["calls"]] == [
        (c["stage"], c["ok"], c["input_tokens"]) for c in res4["calls"]
    ]

    # 2) Concurrent run_sub split (both halves captured concurrently + recovered=True only when both succeed)
    split_tbl = _table_doc_passage("p1_s1", 1, 1, [["Code", "Qty"], ["A1", "1"], ["A2", "2"]])
    split_doc = evidence([hdr, split_tbl])
    split_active = 0
    split_peak = 0

    def split_reply(system, user, spec):
        nonlocal split_active, split_peak
        if "Extract rows for array" in system:
            ids = [int(m) for m in re.findall(r"\[R(\d+)\]", user)]
            if len(ids) == 2:
                return Reply('{"rows": [', 10, 50, "length", 0.01)  # ok=False truncated -> split & recovered=True
            with lock:
                split_active += 1
                split_peak = max(split_peak, split_active)
            try:
                time.sleep(0.04)
            finally:
                with lock:
                    split_active -= 1
            i = ids[0]
            return {"rows": [{"__row_idx__": i, "code": f"A{i + 1}", "qty": i + 1}]}
        return {"title": "Big Ledger", "items": "@rows"}

    res_split = dispatch(
        None, split_doc, req, _InstrChat(split_reply),
        counter={"fields": WordCounter(), "reasoning": WordCounter()}, chunks=2,
    )
    assert split_peak == 2
    assert res_split["records"][0]["items"] == [{"code": "A1", "qty": 1}, {"code": "A2", "qty": 2}]
    rb_calls = [c for c in res_split["calls"] if c["stage"] == "record"]
    assert any(c.get("recovered") is True for c in rb_calls)

    # 3) Non-recoverable ValueError in left split half while right half is captured/in-flight:
    #    drains cleanly, retains deterministic (parent, left, right) calls without recovered=True, and falls back.
    right_drained = threading.Event()

    def failing_half_reply(system, user, spec):
        if "Extract rows for array" in system:
            ids = [int(m) for m in re.findall(r"\[R(\d+)\]", user)]
            if len(ids) == 2:
                return {"rows": [{"__row_idx__": 0}]}  # split into left=[0], right=[1]
            if ids == [0]:
                return {"rows": []}  # non-recoverable at leaf size 1 -> ValueError
            time.sleep(0.06)
            right_drained.set()
            return {"rows": [{"__row_idx__": 1, "code": "A2", "qty": 2}]}
        if "Separately read table" in user:
            return {"title": "Big Ledger", "items": "@rows"}
        return {"title": "Big Ledger", "items": [{"code": "A1", "qty": 1}, {"code": "A2", "qty": 2}]}

    sched_fail = LocalCallScheduler(chunks=2)
    fail_calls_seen = []
    fail_root, _, _, fail_calls, _ = sched_fail.run(
        lambda: read_source_batch(
            split_doc, Schema.model_validate(schema), Router(_InstrChat(failing_half_reply), _InstrChat(failing_half_reply), scheduler=sched_fail),
            {"fields": WordCounter(), "reasoning": WordCounter()}, row_blocks=True,
        )
    )
    assert right_drained.is_set()
    assert fail_root == {"title": "Big Ledger", "items": [{"code": "A1", "qty": 1}, {"code": "A2", "qty": 2}]}
    # Parent failed split call must NOT be marked recovered=True, and both left + right calls retained deterministically
    parent_and_children = [c for c in fail_calls if c.stage == "record"]
    # body (excluded) + parent split (not ok, not recovered) + left (ok=True JSON but invalid rows) + right (ok=True) + fallback body
    assert parent_and_children[1].recovered is False
    assert len(parent_and_children) == 5

    # 4) Multi-table fallback_reason gate: table 1 failure must NOT admit any row_blocks calls on table 2!
    mt_schema = Schema.model_validate({
        "recordDescription": "Orders and payments",
        "schemaNodes": [
            {"id": "title", "name": "title", "type": "string"},
            {"id": "orders", "name": "orders", "type": "array", "children": [
                {"id": "oid", "name": "order_id", "type": "string"},
                {"id": "otot", "name": "order_total", "type": "number"},
            ]},
            {"id": "payments", "name": "payments", "type": "array", "children": [
                {"id": "pid", "name": "payment_id", "type": "string"},
                {"id": "pmeth", "name": "method", "type": "string"},
            ]},
        ],
    })
    t_orders = _table_doc_passage("p1_s1", 1, 1, [["Order ID", "Order Total"], ["ORD-1", "100"]])
    t_payments = _table_doc_passage("p1_s2", 1, 2, [["Payment ID", "Method"], ["PAY-1", "WIRE"]])
    mt_doc = evidence([passages(["Title: Ledger"])[0], t_orders, t_payments])
    table2_touched = False

    def mt_reply(system, user, spec):
        nonlocal table2_touched
        if "Extract rows for array 'orders'" in system:
            return {"rows": []}  # force orders row_blocks fallback
        if "payments" in system and ("Map the columns" in system or "Extract rows for array 'payments'" in system):
            table2_touched = True
            return {}
        if "Separately read table" in user:
            return {"title": "Ledger", "orders": "@rows", "payments": "@rows"}
        return {
            "title": "Ledger",
            "orders": [{"order_id": "ORD-1", "order_total": 100.0}],
            "payments": [{"payment_id": "PAY-1", "method": "WIRE"}],
        }

    sched_mt = LocalCallScheduler(chunks=4)
    mt_root, _, _, _, _ = sched_mt.run(
        lambda: read_source_batch(
            mt_doc, mt_schema, Router(_InstrChat(mt_reply), _InstrChat(mt_reply), scheduler=sched_mt),
            {"fields": WordCounter(), "reasoning": WordCounter()}, row_blocks=True,
        )
    )
    assert not table2_touched
    assert mt_root["payments"] == [{"payment_id": "PAY-1", "method": "WIRE"}]

    # 5) Contiguous prefix emission under deadline_partial:
    #    With 3 batches (B0, B1, B2) at chunks=2: B0 is slow and splits into [0..19] | [20..39].
    #    B1 ([40..79]) finishes fast, [0..19] finishes and trips stop_3b -> [20..39] fails & cannot split further.
    #    Result MUST emit ONLY the contiguous prefix [0..19] (20 items), NEVER sparse [40..79] across the gap!
    rows_3b = [["Code", "Qty"], *[[f"C-{i:03d}", str(i + 1)] for i in range(90)]]
    tbl_3b = _table_doc_passage("p1_s1", 1, 1, rows_3b)
    doc_3b = evidence([hdr, tbl_3b])
    stop_3b = False

    def prefix_reply(system, user, spec):
        nonlocal stop_3b
        if "Extract rows for array" in system:
            ids = [int(m) for m in re.findall(r"\[R(\d+)\]", user)]
            if ids[0] == 0 and len(ids) > 20:
                time.sleep(0.05)
                return {"rows": []}  # force B0 split into [0..19] | [20..39]
            if ids[0] == 0 and len(ids) <= 20:
                stop_3b = True  # trip stop after B0's left half [0..19] completes
                return {"rows": [{"__row_idx__": i, "code": f"C-{i:03d}", "qty": i + 1} for i in ids]}
            if ids[0] == 20:
                time.sleep(0.04)
                return {"rows": []}  # [20..39] fails while stop_3b is True -> cannot split further -> gap at [20..39]
            # B1 ([40..79]) finishes fast
            return {"rows": [{"__row_idx__": i, "code": f"C-{i:03d}", "qty": i + 1} for i in ids]}
        return {"title": "Big Ledger", "items": "@rows"}

    res_prefix = dispatch(
        None, doc_3b, req, _InstrChat(prefix_reply),
        counter={"fields": WordCounter(), "reasoning": WordCounter()},
        chunks=2, should_stop=lambda: stop_3b,
    )
    items_out = res_prefix["records"][0]["items"]
    # Emitted items MUST be ONLY the contiguous prefix [0..19] (never sparse B1 [40..79])!
    assert [item["code"] for item in items_out] == [f"C-{i:03d}" for i in range(20)]
    assert any(i["code"] == "deadline_partial" for i in res_prefix["issues"])
    assert any(i["code"] == "table_unread" for i in res_prefix["issues"])

    # 6) Single-batch run_sub split where left completes & trips should_stop and right returns invalid rows:
    #    must raise _PartialRowBatchTimeout preserving left's contiguous prefix instead of _SubBatchError!
    rows_single = [["Code", "Qty"], *[[f"S-{i:02d}", str(i + 1)] for i in range(4)]]
    tbl_single = _table_doc_passage("p1_s1", 1, 1, rows_single)
    doc_single = evidence([hdr, tbl_single])
    stop_single = False

    def single_batch_split_reply(system, user, spec):
        nonlocal stop_single
        if "Extract rows for array" in system:
            ids = [int(m) for m in re.findall(r"\[R(\d+)\]", user)]
            if len(ids) == 4:
                return {"rows": []}  # single top-level batch B0 splits into [0,1] | [2,3]
            if ids == [0, 1]:
                stop_single = True
                return {"rows": [{"__row_idx__": i, "code": f"S-{i:02d}", "qty": i + 1} for i in ids]}
            if ids == [2, 3]:
                time.sleep(0.03)
                return {"rows": []}  # invalid reply after stop_single=True -> must NOT discard left half!
        return {"title": "Single Batch", "items": "@rows"}

    res_single = dispatch(
        None, doc_single, req, _InstrChat(single_batch_split_reply),
        counter={"fields": WordCounter(), "reasoning": WordCounter()},
        chunks=2, should_stop=lambda: stop_single,
    )
    assert [item["code"] for item in res_single["records"][0]["items"]] == ["S-00", "S-01"]
    assert any(i["code"] == "deadline_partial" for i in res_single["issues"])
