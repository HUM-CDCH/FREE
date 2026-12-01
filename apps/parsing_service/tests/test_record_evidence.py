"""Attribution context must be source-backed and must not make a wrong value acceptable."""
from dataclasses import replace

import pytest

from kei_exp.kie.extract import grounding, unified
from kei_exp.kie.extract.assembly import link_json
from kei_exp.kie.extract.discovery import Unit, Window
from kei_exp.kie.extract.models import as_router
from kei_exp.kie.extract.schema import Schema
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_extract_stages import passages
from tests.test_unified_catalog import candidate, evidence, extract, Model, PARTS, table_passage


AUTHORS = Schema.model_validate({"recordDescription": "authors", "schemaNodes": [
    {"id": "a", "name": "authors", "type": "array", "children": [
        {"id": "n", "name": "name", "type": "string"},
        {"id": "i", "name": "institution", "type": "string"}]}]})


def test_record_evidence_shares_the_source_and_reserves_the_complete_reply():
    import json
    fields = {"authors": [{"name": f"value{n}"} for n in range(96)]}
    source = passages([" ".join(author["name"] for author in fields["authors"])] + ["Other source"] * 1000)
    seen = []
    class Chat(CountingChat):
        def complete(self, **kwargs):
            seen.append(kwargs)
            return super().complete(**kwargs)
    def answer(system, user, reply_schema):
        return {key: [] if "items" in spec else "E1" for key, spec in reply_schema["properties"].items()}
    links, calls, issues = grounding.verify(source, fields, AUTHORS, Chat(answer), record=0,
                                            counter=WordCounter())
    assert len(calls) == len(seen) == 1 and len(links) == 96 and not issues
    properties = seen[0]["schema"]["properties"]
    assert list(properties)[:4] == ["G1", "C1", "G2", "C2"]  # an item's context is asked once, before its claims
    longest = {key: ["E1001"] * 2 if "items" in spec else "E1001" for key, spec in properties.items()}
    assert seen[0]["max_tokens"] >= len(json.dumps(longest).encode("utf-8")) > 2048


@pytest.mark.parametrize("page", [2, 1], ids=["page-end", "column-end"])
def test_a_word_split_by_a_hyphen_is_cited_whole_whichever_half_the_model_chooses(page):
    # I3: the first half names the sample, the second prints the value, on the next page or in the next column of
    # the same page, with page furniture between them.
    first = passages(["For Sample A, a sig-"])
    rest = [replace(each, id=f"q{n}") for n, each in enumerate(
        passages(["Running Header", "nificant yield of 20 fragments was recorded."], page=page))]
    rest[0] = replace(rest[0], label="PageHeader")
    schema = Schema.model_validate({"recordDescription": "One sample", "schemaNodes": [
        {"id": "y", "name": "yield", "type": "number"}]})
    whole = lambda passage: {"segment": passage.id, "start": 0, "end": len(passage.text)}
    seen = {}
    for chosen in ("E1", "E3"):
        links, _, issues = grounding.verify([*first, *rest], {"yield": 20}, schema,
                                            CountingChat(lambda *_, chosen=chosen: {"C1": chosen}), record=0,
                                            counter=WordCounter())
        assert not issues
        seen[chosen] = [(link.segment, link.verbatim, link.location and link.location["raw"], link.context)
                        for link in links]
    # Either choice stays primary, verbatim and located only where it prints the value; the other half is context.
    assert seen == {"E1": [(first[0].id, False, None, (whole(rest[1]),))],
                    "E3": [(rest[1].id, True, "20", (whole(first[0]),))]}


@pytest.mark.parametrize("label", ["Text", "ListItem"])
def test_a_page_end_never_moves_the_models_evidence_to_another_subject_on_the_next_page(label):
    # I1: the next page's first text of the same kind prints the value, but for Sample B; the model chose Sample A.
    schema = Schema.model_validate({"recordDescription": "One sample", "schemaNodes": [
        {"id": "f", "name": "fragments", "type": "number"}]})
    whole = lambda passage: {"segment": passage.id, "start": 0, "end": len(passage.text)}
    def grounded(end, start):
        first = [replace(passages([end])[0], label=label)]
        rest = passages(["Running Header", start], page=2)
        rest = [replace(rest[0], label="PageHeader"), replace(rest[1], label=label)]
        links, _, issues = grounding.verify([*first, *rest], {"fragments": 20}, schema,
                                            CountingChat(lambda *_: {"C1": "E1"}), record=0,
                                            counter=WordCounter())
        assert not issues
        return [(link.segment, link.verbatim, link.location, link.context) for link in links], first[0], rest[1]
    # A page end without a hyphen joins nothing: Sample B's sentence is neither primary nor context.
    links, first, _ = grounded("Sample A contained twenty fragments", "Sample B contained 20 fragments.")
    assert links == [(first.id, False, None, ())]
    # A hyphen joins the word's other half as context; the half printing the value still does not become primary.
    links, first, rest = grounded("Sample A contained twenty frag-", "ments; Sample B contained 20.")
    assert links == [(first.id, False, None, (whole(rest),))]


def test_a_word_break_never_crosses_content_or_a_heading_to_move_the_models_evidence():
    # Sample B's lower-case sentence prints the value, but Sample A's own text sits between: E1 stays primary.
    other = [replace(each, page=2) for each in passages(["DNA antibodies.", "Sample B", "there are 2 antibodies in Sample B."])]
    record = [*passages(["Sample A contains two anti-"]), *other]
    schema = Schema.model_validate({"recordDescription": "One sample", "schemaNodes": [
        {"id": "a", "name": "antibodies", "type": "number"}]})
    answer = lambda *_: {"C1": "E1"}
    links, _, issues = grounding.verify(record, {"antibodies": 2}, schema, CountingChat(answer), record=0,
                                        counter=WordCounter())
    assert not issues and [(link.segment, link.verbatim, link.location, link.context) for link in links] == [
        (record[0].id, False, None, ())]
    # A heading between the halves is not the word's end either, even in lower case.
    source = passages(["The RF group was signifi-", "foods", "cantly higher than the CF group (34.51)."])
    source[1] = replace(source[1], label="SectionHeader")
    cf = Schema.model_validate({"recordDescription": "One study", "schemaNodes": [
        {"id": "c", "name": "cf", "type": "number"}]})
    links, _, issues = grounding.verify(source, {"cf": 34.51}, cf, CountingChat(answer), record=0,
                                        counter=WordCounter())
    assert not issues and [(link.segment, link.context) for link in links] == [(source[0].id, ())]
    # Nor is the second half, chosen itself, joined back across a heading or other content to the hyphen before them.
    for between in ("SectionHeader", "Text"):
        source[1] = replace(source[1], label=between)
        links, _, issues = grounding.verify(source, {"cf": 34.51}, cf, CountingChat(lambda *_: {"C1": "E3"}),
                                            record=0, counter=WordCounter())
        assert not issues and [(link.segment, link.context) for link in links] == [(source[2].id, ())]


def test_a_cells_table_named_again_as_its_items_context_is_cited_once():
    table = table_passage([["Sample", "Yield"], ["A", "20"]])
    schema = Schema.model_validate({"recordDescription": "One study", "schemaNodes": [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "s", "name": "samples", "type": "array", "children": [
            {"id": "n", "name": "name", "type": "string"}, {"id": "y", "name": "yield", "type": "number"}]}]})
    # E1 is the whole table (offered for the title, which no cell prints), E4 and E5 the item's cells.
    reply = {"C1": "E1", "G1": ["E1"], "C2": "E4", "C3": "E5"}
    links, _, issues = grounding.verify([table], {"title": "Yields", "samples": [{"name": "A", "yield": 20}]},
                                        schema, CountingChat(lambda *_: reply), record=0, counter=WordCounter())
    whole = {"segment": table.id, "start": 0, "end": len(table.text)}
    assert not issues and [(link.cell, link.context) for link in links] == [
        (None, ()), ("r1_c0", (whole,)), ("r1_c1", (whole,))]


def test_article_retains_an_items_identity_evidence_on_its_claims_and_no_context_for_the_record_itself():
    source = passages(["Author A¹", "¹ Institute B, Country C"])
    fields = {"authors": [{"name": "Author A", "institution": "Institute B"}]}
    def answer(system, user, reply_schema):
        assert "attribute its claims to THIS list item" in system and 'G1 Within authors[0]: {"name": "Author A"' in user
        return {"G1": ["E1"], "C1": "E1", "C2": "E2"}
    links, _, issues = grounding.verify(source, fields, AUTHORS, CountingChat(answer), record=0,
                                        counter=WordCounter())
    # The item's context is kept on each claim it is not already the evidence of.
    assert not issues and [link_json(link).get("context") for link in links] == [
        None, [{"segment": source[0].id, "start": 0, "end": len(source[0].text)}]]
    assert links[1].location["raw"] == "Institute B"
    def record_only(system, user, reply_schema):
        assert list(reply_schema["properties"]) == ["C1"] and "G1" not in user
        return {"C1": "E1"}
    links, _, issues = grounding.verify(source, {"name": "Author A"}, Schema.model_validate({
        "recordDescription": "One author", "schemaNodes": [{"id": "n", "name": "name", "type": "string"}]}),
        CountingChat(record_only), record=0, counter=WordCounter())
    assert not issues and links[0].context == ()


def test_unanswered_record_claim_remains_incomplete():
    schema = Schema.model_validate({"recordDescription": "One record", "schemaNodes": [
        {"id": "n", "name": "name", "type": "string"}]})
    links, _, issues = grounding.verify(passages(["Name A"]), {"name": "Name A"}, schema,
                                       CountingChat(lambda *_: {}), record=0, counter=WordCounter())
    assert not links
    assert [(issue.code, issue.path) for issue in issues] == [("missing_claim", ("records", 0, "name"))]


@pytest.mark.parametrize("reply,reason", [
    ({"C1": "E2"}, "missing_claim"),
    ({"G1": "E1", "C1": "E2"}, "missing_claim"),
    ({"G1": ["E1"] * 3, "C1": "E2"}, "missing_claim"),
    ({"G1": ["E99"], "C1": "E2"}, "missing_claim"),
    ({"G1": ["E1"], "C1": "NONE"}, None),
])
def test_article_context_reply_distinguishes_incomplete_checks_from_rejections(reply, reason):
    from kei_exp.kie.extract.assembly import grounding_accounting
    path = ("records", 0, "authors", 0, "institution")
    links, _, issues = grounding.verify(
        passages(["Author A¹", "¹ Institute B"]), {"authors": [{"name": "Author A", "institution": "Institute B"}]},
        AUTHORS, CountingChat(lambda *_: reply), record=0, counter=WordCounter(),
        skip_paths=frozenset({("records", 0, "authors", 0, "name")}))
    assert not links
    result = grounding_accounting({path}, set(), issues)
    assert (result["not_completed"], result["unsupported"]) == ((1, 0) if reason else (0, 1))
    assert result["reasons"] == ({reason: 1} if reason else {})


def test_new_catalog_defaults_run_attachment_through_the_real_entry_path():
    source = evidence("Kreis Moor\n1. Adorf.")
    schema = {"recordDescription": "One numbered entry", "schemaNodes": [{"id": "r", "name": "region", "type": "string"}]}
    model = Model(source, entry=lambda *_: {"region": candidate("Moor", "Kreis Moor")})
    result, chat = extract(source, model, schema=schema, defaults=13)
    assert not any(call["stage"] == "verification" for call in result["calls"])
    assert result["records"] == [{"region": "Moor"}]
    assert result["evidence"][0]["context"] == result["discovery"]["entries"][0]["ranges"]
    assert result["evidence"][0]["linked_by"] == "lexical"


def record_runner(monkeypatch, source, reads, answer, *, headings=True, field="region", entries=()):
    schema = Schema.model_validate({"recordDescription": "One numbered entry", "schemaNodes": [
        {"id": "r", "name": field, "type": "string"}]})
    chat = as_router(CountingChat(answer))
    counters = dict.fromkeys(("fields", "reasoning"), WordCounter())
    effective = unified._execution(source, schema, unified.UnifiedOptions(defaults=13, headings=headings),
                                   chat, counters)["effective"]
    runner = unified._Run(schema, unified._Budget(chat, counters, effective["stages"]),
                         {p.id: p.text for p in source.passages}, effective, entries=entries)
    monkeypatch.setattr(runner, "_read", lambda *args, **kwargs: reads)
    return runner


@pytest.mark.parametrize("context", [False, True], ids=["no-admitted-heading", "admitted-heading"])
def test_other_records_cannot_supply_inherited_evidence_even_if_another_record_prints_it(monkeypatch, context):
    text = "Group North\n1. Owner lives in North.\n2. Second."
    start = text.index("2.")
    entry = {"ranges": [{"segment": "p1_s0", "start": start, "end": len(text)}],
             "context": [{"segment": "p1_s0", "start": 0, "end": 11}] if context else []}
    window = Window((Unit("p1_s0", start, len(text)),))
    seen = []
    runner = record_runner(monkeypatch, evidence(text), [(window, {"region": candidate("North", "Group North")})],
                           lambda *args: seen.append(args) or {})
    work = runner.entry(0, entry)
    found, = work.found
    assert work.record == {"region": "North"}
    # Without an admitted heading the quote is located nowhere it may be: a proposal for review without Evidence.
    assert not seen and found.kind == ("accepted" if context else "proposed")
    if context:  # linked at the admitted heading the entry quoted, never where the other record prints the value
        assert [(span.start, span.end) for span in found.spans] == [(6, 11)] and not found.alternatives


@pytest.mark.parametrize("quote", ["Lives in West", "nowhere printed"], ids=["local-beside", "alone"])
def test_a_value_cited_nowhere_stays_in_the_record_without_a_second_reading(monkeypatch, quote):
    text = "Group North\n1. Lives in West.\nContinued."
    start, middle = text.index("1."), text.index("Continued")
    entry = {"ranges": [{"segment": "p1_s0", "start": start, "end": len(text)}],
             "context": [{"segment": "p1_s0", "start": 0, "end": 11}]}
    # One record read in two windows; the second quotes the same field where it is printed nowhere.
    reads = [(Window((Unit("p1_s0", start, middle),)), {"region": candidate("West", quote)}),
             (Window((Unit("p1_s0", middle, len(text)),)), {"region": candidate("West", "nowhere printed")})]
    seen = []
    runner = record_runner(monkeypatch, evidence(text), reads, lambda *args: seen.append(args) or {})
    work = runner.entry(0, entry)
    assert not seen and work.record == {"region": "West"}
    assert {(found.kind, found.reason) for found in work.found} == {("proposed", "quote_not_in_source")} | (
        {("accepted", None)} if quote == "Lives in West" else set())


def test_following_shared_table_qualification_remains_available(monkeypatch):
    source = evidence("1. Sample.", "Units: metres")
    entry = {"ranges": [{"segment": "p1_s0", "start": 0, "end": 10}],
             "context": [{"segment": "p2_s0", "start": 0, "end": 13}]}
    window = Window((Unit("p1_s0", 0, 10),), heading=(Unit("p2_s0", 0, 13),))
    seen = []
    runner = record_runner(monkeypatch, source,
                           [(window, {"unit": candidate("metres", "Units: metres")})],
                           lambda *args: seen.append(args) or {}, field="unit")
    work = runner.entry(0, entry)
    assert not seen
    assert work.found[0].kind == "accepted" and work.found[0].value == "metres"


@pytest.mark.parametrize("headings", [False, True])
def test_child_keeps_only_its_parent_context_including_text_after_it(monkeypatch, headings):
    text = "Earlier unrelated West.\nGrave North.\n1. Bead.\nAll finds: gold."
    start, end = text.index("1."), text.index("\nAll")
    entry = {"ranges": [{"segment": "p1_s0", "start": start, "end": end}], "parent": 0,
             "context": [{"segment": "p1_s0", "start": text.index("Grave"), "end": start},
                         {"segment": "p1_s0", "start": end + 1, "end": len(text)}]}
    window = Window((Unit("p1_s0", start, end),),
                    heading=tuple(Unit(each["segment"], each["start"], each["end"]) for each in entry["context"]))
    seen = []
    runner = record_runner(monkeypatch, evidence(text),
                           [(window, {"material": candidate("gold", "All finds: gold")})],
                           lambda *args: seen.append(args) or {},
                           headings=headings, field="material")
    work = runner.entry(0, entry)
    assert not seen and work.record == {"material": "gold"} and work.found[0].kind == "accepted"


def test_disagreeing_inherited_values_reach_arbitration_with_their_source(monkeypatch):
    text = "Group North\nGroup South\n1. First part.\nContinued."
    start, middle = text.index("1."), text.index("Continued")
    entry = {"ranges": [{"segment": "p1_s0", "start": start, "end": len(text)}],
             "context": [{"segment": "p1_s0", "start": 0, "end": start}]}
    reads = [(Window((Unit("p1_s0", a, b),)), {"region": candidate(value, f"Group {value}")})
             for a, b, value in [(start, middle, "North"), (middle, len(text), "South")]]
    seen = []
    def answer(system, user, schema):
        seen.append(system)
        assert "choice" in schema["properties"]
        assert "Group North" in user and "Group South" in user
        return {"choice": "NONE"}
    runner = record_runner(monkeypatch, evidence(text), reads, answer)
    work = runner.entry(0, entry)
    assert len(seen) == 1 and work.contest[0]["outcome"] == "unresolved"
    assert not any(found.kind == "accepted" for found in work.found)


def test_local_table_values_keep_single_pass_outside_the_item_identity_cell():
    table = replace(table_passage([["A-1", "Skull"], ["A-2", "Tibia"]]), id="p1_s1", index=1)
    source = evidence("1. Remains.")
    source = replace(source, passages=(*source.passages, table))
    parts = [{"number": number, "description": description} for number, description in [("A-1", "Skull"), ("A-2", "Tibia")]]
    model = Model(source, entry=lambda *_: {"parts": [
        {"_item_text": row["number"], **{key: candidate(value, value) for key, value in row.items()}}
        for row in parts]})
    result, _ = extract(source, model, schema=PARTS)
    assert not any(call["stage"] == "verification" for call in result["calls"])
    assert result["records"] == [{"parts": parts}]
    descriptions = [link for link in result["evidence"] if link["path"][-1] == "description"]
    assert [link["cell"] for link in descriptions] == ["r0_c1", "r1_c1"]
    assert [link["item"] for link in descriptions] == [link["spans"] for link in result["evidence"] if link["path"][-1] == "number"]


def test_an_inherited_scalar_keeps_the_place_code_located_for_the_entrys_quote(monkeypatch):
    text = "Group North\n1. First part.\nThis record is North.\nUnadmitted North.\n2. Other record is North."
    start, middle, gap = (text.index(each) for each in ("1.", "This record", "Unadmitted"))
    heading = {"segment": "p1_s0", "start": 0, "end": len("Group North")}
    entry = {"ranges": [{"segment": "p1_s0", "start": start, "end": middle},
                        {"segment": "p1_s0", "start": middle, "end": gap}], "context": [heading]}
    reads = [(Window((Unit("p1_s0", start, middle),)), {"region": candidate("North", "Group North")}),
             (Window((Unit("p1_s0", middle, gap),)), {"region": None})]
    seen = []
    runner = record_runner(monkeypatch, evidence(text), reads, lambda *args: seen.append(args) or {}, entries=[entry])
    work = runner.entry(0, entry)
    found, = work.found
    assert not seen and work.record == {"region": "North"} and (found.kind, found.reason) == ("accepted", None)
    # The link stays on the admitted heading the entry quoted, wherever else the value prints.
    assert [(span.segment_id, span.start, span.end) for span in found.spans] == [("p1_s0", 6, 11)]
    assert (found.support, found.alternatives) == ("literal", [])


def test_a_value_cited_nowhere_is_not_read_again_because_another_window_inherits_the_field(monkeypatch):
    text = "Group North\n1. Lives somewhere.\nContinued."
    start, middle = text.index("1."), text.index("Continued")
    entry = {"ranges": [{"segment": "p1_s0", "start": start, "end": len(text)}],
             "context": [{"segment": "p1_s0", "start": 0, "end": 11}]}
    # One record read in two windows: the first inherits North from the heading, the second cites West nowhere.
    reads = [(Window((Unit("p1_s0", start, middle),)), {"region": candidate("North", "Group North")}),
             (Window((Unit("p1_s0", middle, len(text)),)), {"region": candidate("West", "nowhere printed")})]
    seen = []
    work = record_runner(monkeypatch, evidence(text), reads, lambda *args: seen.append(args) or {}).entry(0, entry)
    assert not seen and work.record == {"region": "North"}
    assert [(found.value, found.kind, found.reason) for found in work.found] == [
        ("North", "accepted", None), ("West", "proposed", "quote_not_in_source")]
