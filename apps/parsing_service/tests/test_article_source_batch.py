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
    result = run.dispatch(None, doc, run.ExtractRequest(schema=schema, options={"strategy": "article"}),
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
    result = run.dispatch(None, doc, run.ExtractRequest(schema=schema, options={"strategy": "article"}),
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
    request = run.ExtractRequest(schema=schema, options={"strategy": "article"})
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
