"""Catalog verbatim fields are read from their selected, window-owned canonical ranges."""
from dataclasses import replace

import pytest

from kei_exp.kie.extract import unified
from kei_exp.kie.extract.llm import NuExtractChat, OpenAIChat
from kei_exp.kie.extract.models import as_router
from tests.helpers.extraction import CountingChat, WordCounter
from tests.test_unified_catalog import Model, candidate, evidence, passage, request, table_passage


class ScriptedInstruction(CountingChat, OpenAIChat):
    pass


class ScriptedTemplate(CountingChat, NuExtractChat):
    pass


def read(source, fields, answer, *, version=11, client=ScriptedInstruction, document=None):
    schema = {"recordDescription": "One numbered entry.", "schemaNodes": fields}
    chat = client(Model(source, entry=answer, document=document))
    result = unified.extract(None, source, request(schema, entry_version=version), as_router(chat), counter=WordCounter())
    return result, [c for c in chat.calls if c["system"].startswith("You extract structured data")]


def node(name, kind="verbatim-string", **extra):
    return {"id": name, "name": name, "type": kind, **extra}


def test_selects_an_exact_multiblock_value_and_keeps_normalized_and_derived_readings_distinct():
    source = evidence("1. Find. Weight: 1,25.", "  An  archived‐name\t", "second\u00a0line.  ")
    fields = [node("wording"), node("weight", "number"), node("interpretation", evidencePolicy="derived")]

    def answer(record, user, spec):
        assert spec["properties"]["wording"]["required"] == ["quote"]
        assert spec["properties"]["weight"]["required"] == spec["properties"]["interpretation"]["required"] == ["value", "quote"]
        assert "[@2 " in user and "[@3 " in user
        return {"wording": {"quote": "@2..3"}, "weight": candidate(1.25, "1,25"),
                "interpretation": candidate("Likely recycled", "1. Find.")}

    result, calls = read(source, fields, answer)
    assert len(calls) == 1
    row, = result["records"]
    assert row["wording"] == "  An  archived‐name\t\nsecond\u00a0line.  " and row["weight"] == 1.25
    links = {e["path"][-1]: e for e in result["evidence"]}
    assert links["wording"]["raw"] == row["wording"]
    assert [s["segment"] for s in links["wording"]["spans"]] == ["p2_s0", "p3_s0"]
    assert links["weight"]["raw"] == "1,25"
    assert "interpretation" not in links
    assert any(p["reason"] == "evidence_policy_derived" for p in result["proposed"])


def test_selects_intrablock_and_cell_boundaries_without_copying_the_value():
    table = replace(table_passage([["K-1", "Blue\u00a0cup,  likely  intact. Extra."]]), id="p1_s2", index=2)
    source = replace(evidence("1. Label."), passages=(passage("p1_s0", "1. Label."),
                     passage("p1_s1", "Before. Author  García\tLópez. After."), table))
    fields = [node("name"), node("parts", "array", children=[node("description")])]
    def answer(record, user, spec):
        assert "r0_c1" in user
        return {"name": {"quote": "@2|García|López"},
                "parts": [{"_item_text": "K-1", "description": {"quote": "@3/r0_c1|Blue|intact."}}]}
    result, _ = read(source, fields, answer)
    assert result["records"] == [{"name": "García\tLópez", "parts": [{"description": "Blue\u00a0cup,  likely  intact."}]}]
    by_field = {link["path"][-1]: link for link in result["evidence"]}
    assert by_field["description"]["cell"] == "r0_c1"
    for name in ("name", "description"):
        link = by_field[name]
        ref, = link["spans"]
        text = next(p.text for p in source.passages if p.id == ref["segment"])
        assert link["raw"] == text[ref["start"]:ref["end"]]


@pytest.mark.parametrize("pointer", ["@2", "@1|identical", "@1|unprinted", "invented"])
def test_a_selection_cannot_choose_another_record_an_ambiguous_occurrence_or_an_invented_literal(pointer):
    source = evidence("1. identical, identical.", "2. Other record.")
    def answer(record, user, spec):
        return {"text": {"quote": pointer} if "1. identical" in record else None}
    result, _ = read(source, [node("text")], answer)
    assert result["records"][0]["text"] is None and not result["evidence"]
    assert any(issue["code"] == "invalid_source_selection" for issue in result["issues"])


@pytest.mark.parametrize(("version", "client"), [(10, ScriptedInstruction), (11, ScriptedTemplate)])
def test_old_pins_and_non_instruction_adapters_keep_the_existing_reply_schema(version, client):
    def answer(record, user, spec):
        assert spec["properties"]["text"]["required"] == ["value", "quote"]
        assert "[@1 " not in user
        return {"text": candidate("Source", "Source")}
    result, _ = read(evidence("1. Source"), [node("text")], answer, version=version, client=client)
    assert result["records"] == [{"text": "Source"}]


def test_one_segment_shared_with_another_record_requires_a_bounded_selection():
    source = evidence("1. Find alpha.\n2. Find beta.")
    def answer(record, user, spec):
        return {"text": {"quote": "@1"} if "1. Find" in record else {"quote": "@1|beta"}}
    result, _ = read(source, [node("text")], answer)
    assert result["records"] == [{"text": None}, {"text": "beta"}]
    link, = result["evidence"]
    assert link["raw"] == "beta" and link["path"] == ["records", 1, "text"]


def test_repeated_unicode_is_addressed_by_code_point_offsets_in_a_cell():
    table = replace(table_passage([["C", "🚀×2 / 🚀×2"]]), id="p1_s1", index=1)
    source = replace(evidence("1. Find."), passages=(passage("p1_s0", "1. Find."), table))
    start = table.text.rindex("🚀×2")
    def answer(record, user, spec):
        return {"text": {"quote": f"@2/r0_c1[{start}:{start+3}]"}}
    result, _ = read(source, [node("text")], answer)
    assert result["records"] == [{"text": "🚀×2"}]
    assert result["evidence"][0]["spans"] == [{"segment": "p1_s1", "start": start, "end": start + 3}]


@pytest.mark.parametrize("next_key", ["", "A-2"])
def test_a_two_cell_pointer_is_checked_against_the_list_item_across_pages(next_key):
    first = replace(table_passage([["A-1", "Blue  glaze, "]]), id="p1_s1", index=1)
    second = replace(table_passage([[next_key, "flaked."]]), id="p2_s0", page=2)
    src = replace(evidence("1. Find.", second.text), passages=(passage("p1_s0", "1. Find."), first, second))
    fields = [node("parts", "array", children=[node("number", "string"), node("description")])]
    def answer(record, user, spec):
        return {"parts": [{"_item_text": "A-1", "number": candidate("A-1", "A-1"),
                           "description": {"quote": "@2/r0_c1..3/r0_c1"}}]}
    result, _ = read(src, fields, answer)
    expected = None if next_key else "Blue  glaze, \nflaked."
    assert result["records"][0]["parts"][0]["description"] == expected
    links = {e["path"][-1]: e for e in result["evidence"]}
    if next_key:
        assert "description" not in links
    else:
        assert links["description"]["raw"] == expected
        assert [s["segment"] for s in links["description"]["spans"]] == ["p1_s1", "p2_s0"]


def test_document_verbatim_selection_keeps_its_document_status_and_source_ranges():
    fields = [node("id", "string"), node("title", valueSource="document")]
    source = evidence("1. Record.", "  Title\u00a0of  survey ")
    result, _ = read(source, fields, lambda *args: {"id": candidate("1.", "1.")},
                     document=lambda shown: {"title": {"quote": "@2"}})
    assert result["records"][0]["title"] == source.passages[1].text
    saved, = result["document"]["candidates"]
    assert (saved["raw"], saved["reason"]) == (source.passages[1].text, "document_unverified")
    assert result["document"]["status"] == "unverified"


@pytest.mark.parametrize("as_cell", [False, True])
def test_long_text_anchors_require_a_shorter_boundary_or_address(as_cell):
    words = "a" * 97
    body = table_passage([["ID", words]]) if as_cell else passage("p1_s1", words)
    body = replace(body, id="p1_s1", index=1)
    source = replace(evidence("1. Find."), passages=(passage("p1_s0", "1. Find."), body))
    address = "@2/r0_c1" if as_cell else "@2"
    result, _ = read(source, [node("text")], lambda *args: {"text": {"quote": address + "|" + words}})
    assert result["records"] == [{"text": None}] and not result["evidence"]
    assert any(issue["code"] == "invalid_source_selection" for issue in result["issues"])


def test_an_enumerated_field_keeps_its_typed_channel_in_a_list_with_a_verbatim_field():
    fields = [node("items", "array", children=[node("color", "string", allowedValues=["red", "blue"]), node("quote")])]
    def answer(record, user, spec):
        children = spec["properties"]["items"]["items"]["properties"]
        assert children["color"]["properties"]["value"]["enum"] == ["red", "blue", None]
        assert children["quote"]["required"] == ["quote"]
        return {"items": [{"_item_text": "red", "color": candidate("red", "red"), "quote": {"quote": "@1|vase"}}]}
    result, _ = read(evidence("1. red vase"), fields, answer)
    assert result["records"] == [{"items": [{"color": "red", "quote": "vase"}]}]


def test_retained_values_and_replay_keep_original_spans_and_typed_values():
    from kei_exp.kie.extract import run
    from tests.test_durable_extraction import MemoryLease, final_snapshot, finish

    tree = {"recordDescription": "One numbered entry.", "schemaNodes": [node("wording"), node("weight", "number")]}
    source = evidence("1. Find, 1,25 kg.", "  Original  transcription.", "More\u00a0text. ")
    req = request(tree, entry_version=11)
    lease = MemoryLease(tree)
    def answer(*_):
        return {"wording": {"quote": "@2..3"}, "weight": candidate(1.25, "1,25")}

    chat = ScriptedInstruction(Model(source, entry=answer))

    def extract(router, counter):
        return run.dispatch(None, source, req, router, counter=counter)

    finish(lease, chat, extract)
    values = {row["path"][-1]: row for row in final_snapshot(lease)["values"]}
    text = "\n".join(p.text for p in source.passages[1:])
    assert values["wording"]["modelValue"] == text and values["weight"]["modelValue"] == 1.25
    assert {row["grounding"] for row in values.values()} == {"grounded"}
    assert values["weight"]["evidence"][0]["producer"]["raw"] == "1,25"
    producer = values["wording"]["evidence"][0]["producer"]
    assert producer["raw"] == text and [s["segment"] for s in producer["spans"]] == ["p2_s0", "p3_s0"]
    before = len(chat.calls)
    finish(lease, chat, extract)
    assert len(chat.calls) == before


def test_a_normalized_date_retains_its_two_representations_and_the_unverified_transformation():
    result, _ = read(evidence("1. Find. 19 ottobre 2003"), [node("date", "date"), node("text")],
                     lambda *_: {"date": candidate("2003-10-19", "19 ottobre 2003"), "text": {"quote": "@1|Find."}})
    proposal, = result["proposed"]
    assert (proposal["value"], proposal["raw"], proposal["reason"]) == ("2003-10-19", "19 ottobre 2003", "value_not_in_quote")
    link = next(each for each in result["evidence"] if each["path"][-1] == "date")
    assert not link["verbatim"] and link["raw"] == proposal["raw"] and link["spans"] == proposal["spans"]
